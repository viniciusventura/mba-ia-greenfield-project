import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import { MediaFileError } from './media-file.error';
import {
  MEDIA_FILE_PROBLEMS,
  MEDIA_PROGRAMS,
  MEDIA_TIMEOUT_MS,
  PLAYABLE_CODECS,
  THUMBNAIL,
} from './media.constants';

const execFileAsync = promisify(execFile);

type Container = 'mp4' | 'webm';

/** FFmpeg treats MP4 and MOV, and WebM and MKV, as the same format. */
const DEMUXERS: Record<Container, string> = { mp4: 'mov', webm: 'matroska' };

/** AVERROR_INVALIDDATA, the code FFmpeg gives to a file it cannot understand. */
const INVALID_DATA = -1094995529;

const HEADER_BYTES = 64;
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

export interface VideoMetadata {
  container: string;
  video_codec: string;
  audio_codec: string | null;
  frame_rate: number | null;
  bit_rate: number | null;
}

export interface MediaInfo {
  duration_seconds: number;
  width: number;
  height: number;
  metadata: VideoMetadata;
}

interface ProbeStream {
  codec_type: string;
  /** Absent when FFmpeg does not know the codec. */
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
  disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[];
}

interface ProbeOutput {
  error?: { code: number; string: string };
  format?: { duration?: string; bit_rate?: string };
  streams?: ProbeStream[];
}

interface ProgramResult {
  succeeded: boolean;
  stdout: Buffer;
  stderr: string;
}

/**
 * Reads videos by URL: FFmpeg fetches only the stretches it needs, and nothing
 * is written to the disk.
 */
@Injectable()
export class MediaService {
  /** Extracts the details of a video, or fails with `MediaFileError`. */
  inspect(url: string): Promise<MediaInfo> {
    return confirmRefusal(() => this.readInfo(url));
  }

  /** Takes the thumbnail, as a JPEG, from a video already inspected. */
  captureThumbnail(url: string, info: MediaInfo): Promise<Buffer> {
    return confirmRefusal(() => this.readThumbnail(url, info));
  }

  private async readInfo(url: string): Promise<MediaInfo> {
    const container = await this.identify(url);
    const { format, streams } = await this.probe(url, container);

    const video = streams?.find(
      // The cover of a song is also reported as a video.
      ({ codec_type, disposition }) =>
        codec_type === 'video' && !disposition?.attached_pic,
    );
    if (!video?.width || !video.height) {
      return this.rejectFile(url);
    }
    const { codec_name: videoCodec } = video;
    if (!videoCodec || !PLAYABLE_CODECS.includes(videoCodec)) {
      throw new MediaFileError(MEDIA_FILE_PROBLEMS.UNPLAYABLE);
    }

    const rotated = video.side_data_list?.some(
      ({ rotation }) => Math.abs(rotation ?? 0) % 180 === 90,
    );
    const audio = streams?.find(({ codec_type }) => codec_type === 'audio');
    return {
      duration_seconds: await this.findDuration(
        url,
        container,
        Number(format?.duration),
      ),
      // As people see it: phones record upright videos lying down.
      width: rotated ? video.height : video.width,
      height: rotated ? video.width : video.height,
      metadata: {
        container,
        video_codec: videoCodec,
        audio_codec: audio?.codec_name ?? null,
        frame_rate: parseFrameRate(video.avg_frame_rate),
        bit_rate: Number(format?.bit_rate) || null,
      },
    };
  }

  private async readThumbnail(
    url: string,
    { duration_seconds, metadata }: MediaInfo,
  ): Promise<Buffer> {
    const container = metadata.container as Container;
    const position = duration_seconds * THUMBNAIL.POSITION;
    return (
      (await this.captureFrame(url, container, position)) ??
      // The picture may end long before the sound, as in a song with a single image.
      (await this.captureFrame(url, container, 0)) ??
      this.rejectFile(url)
    );
  }

  /** The first frame from the given second on, or `null` when there is none. */
  private async captureFrame(
    url: string,
    container: Container,
    second: number,
  ): Promise<Buffer | null> {
    const { succeeded, stdout, stderr } = await this.run(
      MEDIA_PROGRAMS.CONVERT,
      [
        '-nostdin',
        ...['-ss', String(second)],
        ...inputOptions(container),
        ...['-i', url],
        ...['-map', '0:V:0', '-frames:v', '1'],
        ...['-vf', `scale='min(${THUMBNAIL.MAX_WIDTH},iw)':-2`],
        ...['-c:v', 'mjpeg', '-pix_fmt', 'yuvj420p'],
        ...['-f', 'image2pipe', 'pipe:1'],
      ],
      url,
    );
    if (succeeded) {
      return stdout.length > 0 ? stdout : null;
    }
    if (stderr.includes('Invalid data found')) {
      return this.rejectFile(url);
    }
    throw new Error(`Could not capture the thumbnail: ${stderr}`);
  }

  /** Looks at the content, because the name and the declared type can lie. */
  private async identify(url: string): Promise<Container> {
    const header = await this.readHeader(url);

    const isMp4 = header.toString('latin1', 4, 8) === 'ftyp';
    const isQuickTime = header.toString('latin1', 8, 12) === 'qt  ';
    if (isMp4 && !isQuickTime) {
      return 'mp4';
    }
    const isMatroska = header.readUInt32BE() === 0x1a45dfa3;
    if (isMatroska && header.includes('webm')) {
      return 'webm';
    }
    throw new MediaFileError(MEDIA_FILE_PROBLEMS.UNSUPPORTED);
  }

  private async readHeader(url: string): Promise<Buffer> {
    const response = await fetch(url, {
      headers: { Range: `bytes=0-${HEADER_BYTES - 1}` },
      signal: AbortSignal.timeout(MEDIA_TIMEOUT_MS.STORAGE),
    });
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new Error(`The storage answered ${response.status}`);
    }
    // Filled up, so that a file of a few bytes can be examined like the others.
    const header = Buffer.alloc(HEADER_BYTES);
    Buffer.from(await response.arrayBuffer()).copy(header);
    return header;
  }

  private async probe(url: string, container: Container): Promise<ProbeOutput> {
    const { stdout, stderr } = await this.run(
      MEDIA_PROGRAMS.PROBE,
      [
        ...['-of', 'json', '-show_error', '-show_format', '-show_streams'],
        ...inputOptions(container),
        ...['-i', url],
      ],
      url,
    );
    const output = JSON.parse(stdout.toString() || '{}') as ProbeOutput;
    // A WebM that ends before its first frame is reported as a read error.
    const isCutShort =
      output.error !== undefined && stderr.includes('File ended prematurely');
    if (output.error?.code === INVALID_DATA || isCutShort) {
      return this.rejectFile(url);
    }
    if (output.error || !output.format) {
      throw new Error(`Could not read the video: ${stderr}`);
    }
    return output;
  }

  private async findDuration(
    url: string,
    container: Container,
    declared: number,
  ): Promise<number> {
    const isDeclared = declared > 0;
    if (isDeclared && container === 'webm') {
      return declared;
    }
    // The header of an MP4 may be whole while the end is missing. And a WebM
    // recorded by a browser does not tell how long it is.
    const lastTime = await this.findLastFrameTime(url, container);
    const duration = isDeclared ? declared : lastTime;
    if (lastTime === null || !duration) {
      return this.rejectFile(url);
    }
    return duration;
  }

  /** Time of the last frame, or `null` when the end of the file is missing. */
  private async findLastFrameTime(
    url: string,
    container: Container,
  ): Promise<number | null> {
    const { succeeded, stdout, stderr } = await this.run(
      MEDIA_PROGRAMS.PROBE,
      [
        ...['-select_streams', 'V:0', '-show_entries', 'packet=pts_time'],
        // Far beyond the end, which makes it start at the last key frame.
        ...['-read_intervals', '999999%', '-of', 'csv=p=0'],
        ...inputOptions(container),
        ...['-i', url],
      ],
      url,
    );
    if (!succeeded) {
      throw new Error(`Could not read the end of the video: ${stderr}`);
    }
    // Told when the last key frame is there, but not all that follows it.
    if (stderr.includes('partial file')) {
      return null;
    }
    const times = stdout
      .toString()
      .split('\n')
      .map((line) => parseFloat(line))
      .filter((time) => !Number.isNaN(time));
    return times.length > 0 ? times.reduce((a, b) => Math.max(a, b)) : null;
  }

  /**
   * Makes sure that the storage is still answering before blaming the file.
   */
  private async rejectFile(url: string): Promise<never> {
    await this.readHeader(url);
    throw new MediaFileError(MEDIA_FILE_PROBLEMS.UNUSABLE);
  }

  private async run(
    program: string,
    args: string[],
    url: string,
  ): Promise<ProgramResult> {
    // The signed URL gives access to the video, so it must not reach the log.
    const clean = (text: string) => text.replaceAll(url, '<url>').trim();
    try {
      const { stdout, stderr } = await execFileAsync(
        program,
        ['-v', 'error', ...args],
        {
          encoding: 'buffer',
          // It reads files from strangers, so it gets none of our credentials.
          env: { PATH: process.env.PATH },
          timeout: MEDIA_TIMEOUT_MS.PROGRAM,
          killSignal: 'SIGKILL',
          maxBuffer: MAX_OUTPUT_BYTES,
        },
      );
      return { succeeded: true, stdout, stderr: clean(stderr.toString()) };
    } catch (error) {
      const { code, killed, signal, stdout, stderr } = error as {
        code?: number | string | null;
        killed?: boolean;
        signal?: string | null;
        stdout: Buffer;
        stderr: Buffer;
      };
      // A number is the exit code; otherwise it did not start or was stopped.
      if (typeof code === 'number') {
        return { succeeded: false, stdout, stderr: clean(stderr.toString()) };
      }
      const reason = killed ? 'timeout' : (code ?? signal);
      throw new Error(`${program} did not finish (${reason})`);
    }
  }
}

/**
 * A read cut short by the storage looks like a corrupted file, and refusing a
 * file is final. So it is only refused when a second read, from the start,
 * finds a problem too.
 */
async function confirmRefusal<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof MediaFileError)) {
      throw error;
    }
    return read();
  }
}

/** Only the expected format, and only over HTTP: a playlist disguised as a video could point anywhere. */
function inputOptions(container: Container): string[] {
  return [
    ...['-format_whitelist', DEMUXERS[container]],
    ...['-protocol_whitelist', 'http,https,tcp,tls'],
    ...['-rw_timeout', String(MEDIA_TIMEOUT_MS.STORAGE * 1000)],
  ];
}

/** Turns "30000/1001" into 29.97. */
function parseFrameRate(value: string | undefined): number | null {
  const [frames, seconds] = (value ?? '').split('/').map(Number);
  const rate = frames / seconds;
  return Number.isFinite(rate) && rate > 0
    ? Math.round(rate * 100) / 100
    : null;
}
