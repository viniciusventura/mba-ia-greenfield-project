import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline, Readable } from 'node:stream';
import { promisify } from 'node:util';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import storageConfig from '../config/storage.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { MediaFileError } from './media-file.error';
import { MediaModule } from './media.module';
import { MediaService } from './media.service';

const run = promisify(execFile);

const UNSUPPORTED = 'The file is not a valid MP4 or WebM video';
const UNUSABLE = 'The file is corrupted or has no video';

const UNPLAYABLE =
  'The video uses a codec that browsers cannot play. Convert it to H.264 and upload it again';

const PIECE = 16 * 1024;

const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'];
const VP8 = ['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8'];

// Creating and reading videos takes longer on a busy machine.
jest.setTimeout(30000);

describe('MediaService (integration)', () => {
  let module: TestingModule;
  let service: MediaService;
  let storage: StorageService;
  let folder: string;
  const keys: string[] = [];

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
        MediaModule,
      ],
    }).compile();
    await module.init();
    service = module.get(MediaService);
    storage = module.get(StorageService);
    folder = await mkdtemp(join(tmpdir(), 'media-'));
    await generate('normal.mp4', [...picture(4), ...sound(4), ...H264]);
  });

  afterAll(async () => {
    await Promise.all(keys.map((key) => storage.deleteObject(key)));
    await rm(folder, { recursive: true });
    await module.close();
  });

  const picture = (seconds: number, size = '640x360') => [
    ...['-f', 'lavfi', '-i', `testsrc=s=${size}:r=30:d=${seconds}`],
  ];
  const sound = (seconds: number) => [
    ...['-f', 'lavfi', '-i', `sine=d=${seconds}`],
  ];

  async function generate(name: string, args: string[]): Promise<Buffer> {
    const path = join(folder, name);
    await run('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args, path]);
    return readFile(path);
  }

  /** The same content of the normal video, in another format. */
  function convert(name: string, args: string[] = []): Promise<Buffer> {
    const source = join(folder, 'normal.mp4');
    return generate(name, ['-i', source, '-c', 'copy', ...args]);
  }

  /** Stored as an MP4, whatever it is, as an upload would be. */
  async function store(content: Buffer): Promise<string> {
    const key = `${randomUUID()}/videos/original`;
    keys.push(key);
    await storage.putObject(key, content, 'video/mp4');
    return storage.signInternalReadUrl(key, 60);
  }

  async function sizeOf(image: Buffer): Promise<string> {
    const path = join(folder, 'thumbnail.jpg');
    await writeFile(path, image);
    const { stdout } = await run('ffprobe', [
      ...['-v', 'error', '-show_entries', 'stream=codec_name,width,height'],
      ...['-of', 'csv=p=0', path],
    ]);
    return stdout.trim();
  }

  async function inspectAndCapture(content: Buffer) {
    const url = await store(content);
    const info = await service.inspect(url);
    const image = await service.captureThumbnail(url, info);
    return { info, thumbnail: await sizeOf(image) };
  }

  describe('valid videos', () => {
    it('should read an MP4', async () => {
      const content = await readFile(join(folder, 'normal.mp4'));

      const { info, thumbnail } = await inspectAndCapture(content);

      expect(info.duration_seconds).toBeCloseTo(4, 1);
      expect(info).toMatchObject({
        width: 640,
        height: 360,
        metadata: {
          container: 'mp4',
          video_codec: 'h264',
          audio_codec: 'aac',
          frame_rate: 30,
        },
      });
      expect(info.metadata.bit_rate).toBeGreaterThan(0);
      expect(thumbnail).toBe('mjpeg,640,360');
    });

    it('should read a WebM', async () => {
      const content = await generate('normal.webm', [...picture(2), ...VP8]);

      const { info, thumbnail } = await inspectAndCapture(content);

      expect(info.duration_seconds).toBeCloseTo(2, 1);
      expect(info).toMatchObject({
        width: 640,
        height: 360,
        metadata: { container: 'webm', video_codec: 'vp8', audio_codec: null },
      });
      expect(thumbnail).toBe('mjpeg,640,360');
    });

    it('should measure a WebM recorded by a browser, which has no duration', async () => {
      const content = await generate('recorded.webm', [
        ...[...picture(2), ...VP8, '-live', '1'],
      ]);

      const { info } = await inspectAndCapture(content);

      expect(info.duration_seconds).toBeCloseTo(2, 0);
    });

    it('should capture the thumbnail of a video of 0.3 second', async () => {
      const content = await generate('short.mp4', [...picture(0.3), ...H264]);

      const { info, thumbnail } = await inspectAndCapture(content);

      expect(info.duration_seconds).toBeCloseTo(0.3, 1);
      expect(thumbnail).toBe('mjpeg,640,360');
    });

    it.each([
      [
        'has a sound much longer than the picture',
        [...picture(2), ...sound(60)],
      ],
      ['has a single frame', [...picture(1), '-frames:v', '1']],
    ])(
      'should use the first frame when the video %s',
      async (_case, source) => {
        const content = await generate('early.mp4', [...source, ...H264]);

        const { thumbnail } = await inspectAndCapture(content);

        expect(thumbnail).toBe('mjpeg,640,360');
      },
    );

    it('should turn a video recorded with the phone upright', async () => {
      const content = await convert('upright.mp4', [
        ...['-metadata:s:v:0', 'rotate=90'],
      ]);

      const { info, thumbnail } = await inspectAndCapture(content);

      expect(info).toMatchObject({ width: 360, height: 640 });
      expect(thumbnail).toBe('mjpeg,360,640');
    });

    it('should limit the width of the thumbnail to 1280', async () => {
      const content = await generate('large.mp4', [
        ...[...picture(0.5, '1920x1080'), ...H264],
      ]);

      const { info, thumbnail } = await inspectAndCapture(content);

      expect(info.width).toBe(1920);
      expect(thumbnail).toBe('mjpeg,1280,720');
    });
  });

  describe('unusable files', () => {
    const half = (content: Buffer) =>
      content.subarray(0, Math.floor(content.length / 2));

    it.each<[string, string, () => Promise<Buffer>]>([
      ['a MOV renamed to MP4', UNSUPPORTED, () => convert('video.mov')],
      ['an AVI renamed to MP4', UNSUPPORTED, () => convert('video.avi')],
      ['an MKV renamed to WebM', UNSUPPORTED, () => convert('video.mkv')],
      ['a text', UNSUPPORTED, () => Promise.resolve(Buffer.from('a text'))],
      [
        'a playlist that points to a file of the server',
        UNSUPPORTED,
        () =>
          Promise.resolve(
            Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n'),
          ),
      ],
      [
        'an MP4 cut in half',
        UNUSABLE,
        async () => half(await convert('whole.mp4')),
      ],
      [
        'an MP4 cut in half, with its index at the start',
        UNUSABLE,
        async () =>
          half(await convert('indexed.mp4', ['-movflags', '+faststart'])),
      ],
      [
        'a WebM without any frame',
        UNUSABLE,
        async () =>
          (await generate('empty.webm', [...picture(1), ...VP8])).subarray(
            0,
            400,
          ),
      ],
      [
        'an MP4 in an old codec',
        UNPLAYABLE,
        () => generate('old.mp4', [...picture(1), '-c:v', 'mpeg4']),
      ],
      [
        'an MP4 in an unknown codec',
        UNPLAYABLE,
        async () => {
          const content = await convert('unknown.mp4');
          content.write(
            'zzzz',
            content.indexOf('avc1', content.indexOf('stsd')),
          );
          return content;
        },
      ],
      [
        'a file that only has sound',
        UNUSABLE,
        () => convert('sound.mp4', ['-vn']),
      ],
    ])('should refuse %s', async (_case, reason, create) => {
      const url = await store(await create());

      const error: unknown = await service
        .inspect(url)
        .catch((failure: unknown) => failure);

      expect(error).toBeInstanceOf(MediaFileError);
      expect(error).toMatchObject({ reason });
    });
  });

  describe('problems that are ours', () => {
    it.each([
      ['nobody answers', () => Promise.resolve('http://127.0.0.1:1/video')],
      [
        'the link is not accepted',
        async () => (await store(Buffer.from('video'))).split('?')[0],
      ],
    ])('should not blame the file when %s', async (_case, createUrl) => {
      const error: unknown = await service
        .inspect(await createUrl())
        .catch((failure: unknown) => failure);

      expect(error).toHaveProperty('message');
      expect(error).not.toBeInstanceOf(MediaFileError);
    });

    it.each(['cut', 'refused'] as const)(
      'should not blame the file when any one of the reads is %s',
      async (failure) => {
        const content = await generate('noisy.mp4', [
          ...[...picture(20), '-vf', 'noise=alls=40:allf=t'],
          ...[...H264, '-g', '60'],
        ]);
        let reads = 0;
        let failing = -1;
        const server = createServer((request, response) => {
          const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '');
          const start = Number(range?.[1] ?? 0);
          const end = range?.[2] ? Number(range[2]) : content.length - 1;
          const isFailing = reads++ === failing;
          if (isFailing && failure === 'refused') {
            response.writeHead(503).end();
            return;
          }
          const body = content.subarray(start, end + 1);
          response.writeHead(206, {
            'Accept-Ranges': 'bytes',
            'Content-Length': body.length,
            'Content-Range': `bytes ${start}-${end}/${content.length}`,
          });
          if (isFailing) {
            response.write(body.subarray(0, body.length / 2), () =>
              response.destroy(),
            );
            return;
          }
          response.end(body);
        }).listen(0, '127.0.0.1');
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        const url = `http://127.0.0.1:${port}/video`;
        const examine = async () =>
          service.captureThumbnail(url, await service.inspect(url));

        await examine();
        const total = reads;
        const blamed: number[] = [];
        for (failing = 0; failing < total; failing++) {
          reads = 0;
          await examine().catch((error: unknown) => {
            if (error instanceof MediaFileError) {
              blamed.push(failing);
            }
          });
        }

        server.closeAllConnections();
        server.close();
        await once(server, 'close');
        expect(total).toBeGreaterThan(3);
        expect(blamed).toEqual([]);
      },
    );
  });

  it('should fetch only a small part of a large file', async () => {
    // About 200 MB in a few seconds, because noise does not compress. What is
    // fetched, about 40 MB, does not depend on the size of the file.
    const content = await generate('noise.mp4', [
      ...[...picture(20), '-vf', 'noise=alls=100:allf=t'],
      ...[...H264, '-crf', '5', '-g', '15'],
    ]);
    let sent = 0;
    const server = createServer((request, response) => {
      const range = /bytes=(\d+)-(\d*)/.exec(request.headers.range ?? '');
      const start = Number(range?.[1] ?? 0);
      const end = range?.[2] ? Number(range[2]) : content.length - 1;
      response.writeHead(206, {
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Range': `bytes ${start}-${end}/${content.length}`,
      });
      // In small pieces, to stop as soon as the client has enough.
      function* pieces() {
        for (let at = start; at <= end; at += PIECE) {
          const piece = content.subarray(at, Math.min(at + PIECE, end + 1));
          sent += piece.length;
          yield piece;
        }
      }
      pipeline(Readable.from(pieces()), response, () => {});
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const url = `http://127.0.0.1:${port}/video`;

    const info = await service.inspect(url);
    await service.captureThumbnail(url, info);

    server.closeAllConnections();
    server.close();
    await once(server, 'close');
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(content.length / 2);
  });
});
