#!/usr/bin/env node
/**
 * Does what the browser will do: splits a local video, sends the parts straight
 * to the storage, resumes if it was interrupted and follows the processing.
 *
 *   node scripts/upload-video.mjs <file.mp4|file.webm>
 *
 * Runs on the host, not in the container: the signed URLs point to this machine.
 * Needs Node 20 or later and no packages.
 */
import { open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';

const API_URL = process.env.STREAMTUBE_API_URL ?? 'http://localhost:3000';
// Same account as in api.http.
const EMAIL = process.env.STREAMTUBE_EMAIL ?? 'user@example.com';
const PASSWORD = process.env.STREAMTUBE_PASSWORD ?? 'password123';

// Remembers the uploads in progress, as a browser would do in localStorage.
const STATE_PATH = join(tmpdir(), 'streamtube-uploads.json');
const MIME_TYPES = { '.mp4': 'video/mp4', '.webm': 'video/webm' };
const PARTS_AT_ONCE = 3;
// Few at a time, so the URLs do not expire while waiting for their turn.
const URLS_PER_CALL = 12;
const PART_ATTEMPTS = 5;
const POLL_INTERVAL_MS = 2000;
const API_TIMEOUT_MS = 120_000;
// Without any progress. A slow connection that keeps moving is never cut.
const PART_STALL_MS = 30_000;
const PIECE_BYTES = 256 * 1024;

/** A problem to explain to the user, without a stack trace. */
class UploadError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

let accessToken;

async function login() {
  const response = await send('POST', '/auth/login', {
    email: EMAIL,
    password: PASSWORD,
  });
  const body = await readBody(response);
  if (!response.ok) {
    throw new UploadError(
      `Could not log in as ${EMAIL}: ${body.message}.\n` +
        'Register and confirm the account first (requests 1 and 2 of api.http), or set ' +
        'STREAMTUBE_EMAIL and STREAMTUBE_PASSWORD to use another one.',
      body.error,
    );
  }
  accessToken = body.access_token;
}

/** Calls the API, waiting when it asks to slow down. */
async function send(method, path, body) {
  for (;;) {
    let response;
    try {
      response = await fetch(API_URL + path, {
        method,
        headers: {
          ...(body && { 'content-type': 'application/json' }),
          ...(accessToken && { authorization: `Bearer ${accessToken}` }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
    } catch (error) {
      throw new UploadError(
        `The API did not answer at ${API_URL} (${reasonOf(error)}). ` +
          'Check that it is running, then run the same command again.',
      );
    }
    if (response.status !== 429) {
      return response;
    }
    await response.arrayBuffer();
    await sleep((Number(response.headers.get('retry-after')) || 5) * 1000);
  }
}

/** Calls a protected route. A long upload outlives the token, so it is renewed. */
async function api(method, path, body) {
  let response = await send(method, path, body);
  if (response.status === 401) {
    accessToken = undefined;
    await login();
    response = await send(method, path, body);
  }
  const data = await readBody(response);
  if (!response.ok) {
    throw new UploadError(
      [data?.message].flat().join('; ') || `HTTP ${response.status}`,
      data?.error,
    );
  }
  return data;
}

async function readBody(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    throw new UploadError(
      `${API_URL} answered something that is not from the API (HTTP ${response.status}). ` +
        'Check STREAMTUBE_API_URL.',
    );
  }
}

async function readState() {
  try {
    return JSON.parse(await readFile(STATE_PATH, 'utf8'));
  } catch {
    return {};
  }
}

async function remember(key, publicName) {
  const state = await readState();
  // JSON leaves out what is undefined, so this also forgets.
  // Replaced at once, so an interruption never leaves half a file.
  const newPath = `${STATE_PATH}.${process.pid}`;
  await writeFile(newPath, JSON.stringify({ ...state, [key]: publicName }));
  await rename(newPath, STATE_PATH);
}

/** Finds the video this file was sent to, whatever its status, or starts a new one. */
async function openUpload(file) {
  const publicName = (await readState())[file.key];
  if (publicName) {
    const video = await findVideo(publicName);
    if (video?.status === 'draft') {
      try {
        const progress = await api('GET', `/videos/${publicName}/upload`);
        console.log(
          `Resuming ${publicName}: ${progress.uploaded_parts.length} of ` +
            `${progress.part_count} parts are already there.`,
        );
        return { publicName, ...progress };
      } catch (error) {
        if (error.code !== 'UPLOAD_EXPIRED') {
          throw error;
        }
        console.log('The previous upload has expired. Starting again.');
        await api('DELETE', `/videos/${publicName}/upload`);
      }
    } else if (video) {
      return { publicName, received: true, canRetry: video.failure?.can_retry };
    }
  }

  const started = await api('POST', '/videos', {
    file_name: file.name,
    file_size: file.size,
    // The API decides what it accepts.
    mime_type:
      MIME_TYPES[extname(file.name).toLowerCase()] ??
      'application/octet-stream',
  });
  await remember(file.key, started.public_name);
  console.log(
    `Started ${started.public_name}: ${started.part_count} part(s) of up to ` +
      `${megabytes(started.part_size)}.`,
  );
  return { publicName: started.public_name, ...started, uploaded_parts: [] };
}

async function findVideo(publicName) {
  try {
    return await api('GET', `/videos/${publicName}`);
  } catch (error) {
    if (error.code === 'VIDEO_NOT_FOUND') {
      return undefined;
    }
    throw error;
  }
}

async function sendParts(file, upload) {
  const received = new Set(upload.uploaded_parts);
  const missing = Array.from(
    { length: upload.part_count },
    (_, index) => index + 1,
  ).filter((partNumber) => !received.has(partNumber));
  let done = received.size;

  const handle = await open(file.path);
  try {
    while (missing.length > 0) {
      const { parts } = await signParts(
        upload.publicName,
        missing.splice(0, URLS_PER_CALL),
      );
      // Waits for all of them: the file is closed only when nobody reads it.
      const results = await Promise.allSettled(
        Array.from({ length: PARTS_AT_ONCE }, async () => {
          for (let part = parts.shift(); part; part = parts.shift()) {
            try {
              await sendPart(handle, file, upload, part);
            } catch (error) {
              parts.length = 0;
              throw error;
            }
            done += 1;
            console.log(
              `  part ${part.part_number} sent, ${done} of ${upload.part_count} ` +
                `(${Math.floor((done / upload.part_count) * 100)}%)`,
            );
          }
        }),
      );
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) {
        throw failure.reason;
      }
    }
  } finally {
    await handle.close();
  }
}

function signParts(publicName, partNumbers) {
  return api('POST', `/videos/${publicName}/upload/part-urls`, {
    part_numbers: partNumbers,
  });
}

/** Sends one part, trying again when the network or the storage fails. */
async function sendPart(handle, file, upload, part) {
  const start = (part.part_number - 1) * upload.part_size;
  const length = Math.min(upload.part_size, file.size - start);
  const content = await readStretch(handle, start, length);
  let { url } = part;

  for (let attempt = 1; ; attempt += 1) {
    let problem;
    let refused = false;
    try {
      const status = await put(url, content);
      if (status === 200) {
        return;
      }
      refused = status === 403;
      problem = refused
        ? 'the storage refused it: the URL has expired, or the part does not have the expected size'
        : `the storage answered ${status}`;
    } catch (error) {
      problem = reasonOf(error);
    }
    if (attempt === PART_ATTEMPTS) {
      throw new UploadError(
        `Part ${part.part_number} could not be sent: ${problem}. ` +
          'The parts already sent are safe; run the same command again to send the rest.',
      );
    }
    console.log(
      `  part ${part.part_number} failed (${problem}), trying again...`,
    );
    await sleep(1000 * 2 ** (attempt - 1));
    if (refused) {
      // After the wait, so the new URL is used at once.
      const signed = await signParts(upload.publicName, [part.part_number]);
      url = signed.parts[0].url;
    }
  }
}

/**
 * Not `fetch`, which waits for minutes on a dead connection. Here the storage
 * accepts or refuses the part before its bytes are sent ("100-continue"), and
 * they go in small pieces, so that a stall can be told from a slow connection.
 */
function put(url, content) {
  return new Promise((resolve, reject) => {
    const { request } = url.startsWith('https:') ? https : http;
    const req = request(url, {
      method: 'PUT',
      headers: {
        'content-length': content.length,
        expect: '100-continue',
      },
      agent: false,
      timeout: PART_STALL_MS,
    });
    req.on('continue', () => {
      Readable.from(pieces(content)).pipe(req);
    });
    req.on('response', (response) => {
      resolve(response.statusCode);
      response.resume();
      if (response.statusCode !== 200) {
        req.destroy();
      }
    });
    req.on('timeout', () => {
      req.destroy(new Error(`no progress for ${PART_STALL_MS / 1000} seconds`));
    });
    req.on('error', reject);
    req.flushHeaders();
  });
}

function* pieces(content) {
  for (let start = 0; start < content.length; start += PIECE_BYTES) {
    yield content.subarray(start, start + PIECE_BYTES);
  }
}

/** Reads only one part, so the memory in use does not depend on the file size. */
async function readStretch(handle, start, length) {
  const content = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(
      content,
      filled,
      length - filled,
      start + filled,
    );
    if (bytesRead === 0) {
      throw new UploadError('The file became smaller during the upload.');
    }
    filled += bytesRead;
  }
  return content;
}

async function followProcessing(publicName) {
  let lastStatus;
  for (;;) {
    const video = await api('GET', `/videos/${publicName}`);
    if (video.status !== lastStatus) {
      console.log(`Status: ${video.status}`);
      lastStatus = video.status;
    }
    if (video.status !== 'processing') {
      return video;
    }
    await sleep(POLL_INTERVAL_MS);
  }
}

async function main() {
  const [path] = process.argv.slice(2);
  if (!path) {
    throw new UploadError(
      'Usage: node scripts/upload-video.mjs <file.mp4|file.webm>',
    );
  }
  const file = await describeFile(path);
  console.log(`${file.name}, ${megabytes(file.size)}`);

  await login();
  const upload = await openUpload(file);
  const { publicName } = upload;
  if (upload.canRetry) {
    console.log(`Processing ${publicName} again, without sending the file.`);
    await api('POST', `/videos/${publicName}/retry`);
  } else if (upload.received) {
    console.log(`${publicName} has already been sent.`);
  } else {
    await sendParts(file, upload);
    try {
      await api('POST', `/videos/${publicName}/upload/complete`);
    } catch (error) {
      if (error.code === 'UPLOAD_SIZE_MISMATCH') {
        // Of no use any more, and it would count as an upload in progress.
        await api('DELETE', `/videos/${publicName}/upload`);
        await remember(file.key, undefined);
      }
      throw error;
    }
    console.log('File received.');
  }

  const video = await followProcessing(publicName);
  if (video.status === 'failed') {
    if (video.failure.can_retry) {
      throw new UploadError(
        `${video.failure.reason}. Run the same command to try again, without sending the file.`,
      );
    }
    await remember(file.key, undefined);
    throw new UploadError(video.failure.reason);
  }

  const watch = await api('GET', `/videos/${publicName}/stream-url`);
  const download = await api('GET', `/videos/${publicName}/download-url`);
  console.log(
    [
      '',
      `${video.title}: ${video.duration_seconds} s, ${video.width}x${video.height}`,
      `The links work until ${new Date(watch.expires_at).toLocaleString()}.`,
      '',
      `Watch:\n${watch.url}`,
      '',
      `Download:\n${download.url}`,
      '',
      `Thumbnail:\n${video.thumbnail_url}`,
    ].join('\n'),
  );
  // Only now: if interrupted before, the next run gives the links.
  await remember(file.key, undefined);
}

async function describeFile(path) {
  const fullPath = resolve(path);
  let stats;
  try {
    stats = await stat(fullPath);
  } catch {
    throw new UploadError(`File not found: ${fullPath}`);
  }
  if (!stats.isFile()) {
    throw new UploadError(`Not a file: ${fullPath}`);
  }
  return {
    path: fullPath,
    name: basename(fullPath),
    size: stats.size,
    // A file changed since then is another file, and never resumes the old one.
    key: [API_URL, EMAIL, fullPath, stats.size, stats.mtimeMs].join('|'),
  };
}

function megabytes(bytes) {
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function reasonOf(error) {
  if (error.name === 'TimeoutError') {
    return `no answer in ${API_TIMEOUT_MS / 1000} seconds`;
  }
  return (
    error.code ?? error.cause?.code ?? error.cause?.message ?? error.message
  );
}

process.on('SIGINT', () => {
  console.log('\nInterrupted. Run the same command again to continue.');
  process.exit(130);
});

try {
  await main();
} catch (error) {
  if (!(error instanceof UploadError)) {
    throw error;
  }
  console.error(`\n${error.message}`);
  process.exitCode = 1;
}
