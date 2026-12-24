import { Test } from '@nestjs/testing';
import { MediaFileError } from './media-file.error';
import { MediaService, type VideoMetadata } from './media.service';

const mockRunProgram = jest.fn();

jest.mock('node:child_process', () => ({
  // `promisify` uses this symbol, as the real `execFile` does.
  execFile: Object.assign(() => {}, {
    [Symbol.for('nodejs.util.promisify.custom')]: (...args: unknown[]) =>
      mockRunProgram(...args) as unknown,
  }),
}));

const URL = 'http://storage/video?signature=secret';
const INVALID_DATA = -1094995529;

describe('MediaService', () => {
  let service: MediaService;

  beforeEach(async () => {
    mockRunProgram.mockReset();
    const module = await Test.createTestingModule({
      providers: [MediaService],
    }).compile();
    service = module.get(MediaService);
    givenHeader('\0\0\0\x20ftypisom');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function givenHeader(content: string): void {
    jest
      .spyOn(global, 'fetch')
      .mockImplementation(() =>
        Promise.resolve(
          new Response(Buffer.from(content, 'latin1'), { status: 206 }),
        ),
      );
  }

  function output(stdout: unknown) {
    const text = typeof stdout === 'string' ? stdout : JSON.stringify(stdout);
    return { stdout: Buffer.from(text), stderr: Buffer.from('') };
  }

  const videoStream = {
    codec_type: 'video',
    codec_name: 'h264',
    width: 1920,
    height: 1080,
    avg_frame_rate: '30000/1001',
  };
  const audioStream = { codec_type: 'audio', codec_name: 'aac' };
  const format = { duration: '200.5', bit_rate: '800000' };

  /** Answers with the details, or with the time of the last frames. */
  function givenProbe(
    streams: unknown[],
    details: unknown = format,
    lastFrames = output('199.1\n200.4\n200.2\n'),
  ): void {
    mockRunProgram.mockImplementation((_program: string, args: string[]) =>
      Promise.resolve(
        args.includes('-read_intervals')
          ? lastFrames
          : output({ format: details, streams }),
      ),
    );
  }

  describe('inspect', () => {
    it('should read the details of the video', async () => {
      givenProbe([audioStream, videoStream]);

      await expect(service.inspect(URL)).resolves.toEqual({
        duration_seconds: 200.5,
        width: 1920,
        height: 1080,
        metadata: {
          container: 'mp4',
          video_codec: 'h264',
          audio_codec: 'aac',
          frame_rate: 29.97,
          bit_rate: 800000,
        },
      });
    });

    it('should leave empty what the file does not tell', async () => {
      givenProbe([{ ...videoStream, avg_frame_rate: '0/0' }], {
        duration: '200.5',
      });

      const { metadata } = await service.inspect(URL);

      expect(metadata).toMatchObject({
        audio_codec: null,
        frame_rate: null,
        bit_rate: null,
      });
    });

    it.each([
      [90, 1080, 1920],
      [-90, 1080, 1920],
      [180, 1920, 1080],
      [0, 1920, 1080],
    ])(
      'should give the size as seen with a rotation of %d',
      async (rotation, width, height) => {
        givenProbe([{ ...videoStream, side_data_list: [{ rotation }] }]);

        await expect(service.inspect(URL)).resolves.toMatchObject({
          width,
          height,
        });
      },
    );

    it('should measure the duration when a WebM does not tell it', async () => {
      givenHeader('\x1a\x45\xdf\xa3\x9f\x42\x82\x84webm');
      givenProbe([videoStream], {});

      await expect(service.inspect(URL)).resolves.toMatchObject({
        duration_seconds: 200.4,
      });
    });

    it.each([
      ['a MOV', '\0\0\0\x14ftypqt  '],
      ['an MKV', '\x1a\x45\xdf\xa3\x9f\x42\x82\x88matroska'],
      ['an AVI', 'RIFF\0\0\0\0AVI '],
      ['a text', 'hi'],
    ])('should refuse %s without running FFmpeg', async (_case, header) => {
      givenHeader(header);

      await expect(service.inspect(URL)).rejects.toMatchObject({
        reason: 'The file is not a valid MP4 or WebM video',
      });
      expect(mockRunProgram).not.toHaveBeenCalled();
    });

    it.each([
      ['only has sound', [audioStream]],
      [
        'is a song with a cover',
        [audioStream, { ...videoStream, disposition: { attached_pic: 1 } }],
      ],
    ])('should refuse a file that %s', async (_case, streams) => {
      givenProbe(streams);

      await expect(service.inspect(URL)).rejects.toMatchObject({
        reason: 'The file is corrupted or has no video',
      });
    });

    it.each(['h264', 'hevc', 'vp8', 'vp9', 'av1'])(
      'should accept a video in %s',
      async (codec_name) => {
        givenProbe([{ ...videoStream, codec_name }]);

        await expect(service.inspect(URL)).resolves.toMatchObject({
          metadata: { video_codec: codec_name },
        });
      },
    );

    it.each([
      ['an old codec', 'mpeg4'],
      ['a codec that FFmpeg does not know', undefined],
    ])('should refuse a video in %s', async (_case, codec_name) => {
      givenProbe([{ ...videoStream, codec_name }]);

      await expect(service.inspect(URL)).rejects.toMatchObject({
        reason:
          'The video uses a codec that browsers cannot play. Convert it to H.264 and upload it again',
      });
    });

    it('should refuse a file that FFmpeg does not understand', async () => {
      mockRunProgram.mockRejectedValue({
        ...output({ error: { code: INVALID_DATA, string: 'Invalid data' } }),
        code: 1,
      });

      await expect(service.inspect(URL)).rejects.toThrow(MediaFileError);
    });

    it.each([
      ['the end of the file is missing', '', ''],
      ['the end of the file is incomplete', '199.1\n', 'partial file'],
    ])('should refuse an MP4 when %s', async (_case, times, stderr) => {
      givenProbe([videoStream], format, {
        ...output(times),
        stderr: Buffer.from(stderr),
      });

      await expect(service.inspect(URL)).rejects.toThrow(MediaFileError);
    });

    it('should accept a file that only looked corrupted in the first read', async () => {
      givenProbe([videoStream]);
      mockRunProgram.mockRejectedValueOnce({
        ...output({ error: { code: INVALID_DATA, string: 'Invalid data' } }),
        code: 1,
      });

      await expect(service.inspect(URL)).resolves.toMatchObject({
        duration_seconds: 200.5,
      });
    });

    it('should not blame the file when the storage stops answering', async () => {
      const failure = Object.assign(new Error(), {
        ...output({ error: { code: INVALID_DATA, string: 'Invalid data' } }),
        code: 1,
      });
      mockRunProgram.mockImplementation(() => {
        jest.spyOn(global, 'fetch').mockRejectedValue(new Error('no storage'));
        return Promise.reject(failure);
      });

      await expect(service.inspect(URL)).rejects.toThrow('no storage');
    });
  });

  it('should protect the server from the files of strangers', async () => {
    process.env.MEDIA_TEST_SECRET = 'secret';
    givenProbe([videoStream]);
    const info = await service.inspect(URL);
    mockRunProgram.mockResolvedValue(output('image'));
    await service.captureThumbnail(URL, info);
    delete process.env.MEDIA_TEST_SECRET;

    const calls = mockRunProgram.mock.calls as [
      string,
      string[],
      { env: object },
    ][];
    expect(calls).toHaveLength(3);
    for (const [, args, options] of calls) {
      const valueOf = (name: string) => args[args.indexOf(name) + 1];
      expect(valueOf('-format_whitelist')).toBe('mov');
      expect(valueOf('-protocol_whitelist')).toBe('http,https,tcp,tls');
      expect(args.indexOf('-protocol_whitelist')).toBeLessThan(
        args.indexOf('-i'),
      );
      expect(Object.keys(options.env)).toEqual(['PATH']);
    }
  });

  describe('captureThumbnail', () => {
    const info = {
      duration_seconds: 60,
      width: 640,
      height: 360,
      metadata: { container: 'mp4' } as VideoMetadata,
    };
    const positions = () =>
      mockRunProgram.mock.calls.map(([, args]: [string, string[]]) =>
        Number(args[args.indexOf('-ss') + 1]),
      );

    it('should take the frame at 10% of the video, in a single read', async () => {
      mockRunProgram.mockResolvedValue(output('image'));

      const image = await service.captureThumbnail(URL, info);

      expect(image.toString()).toBe('image');
      expect(positions()).toEqual([6]);
    });

    it('should take the first frame when there is none at 10%', async () => {
      mockRunProgram
        .mockResolvedValueOnce(output(''))
        .mockResolvedValueOnce(output('image'));

      const image = await service.captureThumbnail(URL, info);

      expect(image.toString()).toBe('image');
      expect(positions()).toEqual([6, 0]);
    });

    it('should accept a file whose frames were only missing in the first read', async () => {
      mockRunProgram
        .mockResolvedValueOnce(output(''))
        .mockResolvedValueOnce(output(''))
        .mockResolvedValue(output('image'));

      const image = await service.captureThumbnail(URL, info);

      expect(image.toString()).toBe('image');
      expect(positions()).toEqual([6, 0, 6]);
    });

    it('should refuse a file without any frame', async () => {
      mockRunProgram.mockResolvedValue(output(''));

      await expect(service.captureThumbnail(URL, info)).rejects.toThrow(
        MediaFileError,
      );
    });
  });

  describe('problems that are ours', () => {
    it.each([
      ['FFmpeg is missing', { code: 'ENOENT' }],
      ['FFmpeg takes too long', { code: null, killed: true }],
      ['FFmpeg is stopped', { code: null, killed: false, signal: 'SIGKILL' }],
      [
        'the read fails',
        {
          code: 1,
          ...output({ error: { code: -5, string: 'Input/output error' } }),
        },
      ],
    ])('should not blame the file when %s', async (_case, failure) => {
      mockRunProgram.mockRejectedValue(failure);

      const error: unknown = await service
        .inspect(URL)
        .catch((reason: unknown) => reason);

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(MediaFileError);
    });

    it.each([
      ['timeout', { code: null, killed: true, signal: 'SIGKILL' }],
      ['SIGSEGV', { code: null, killed: false, signal: 'SIGSEGV' }],
      ['ENOENT', { code: 'ENOENT' }],
    ])('should tell %s as the reason', async (reason, failure) => {
      mockRunProgram.mockRejectedValue(failure);

      await expect(service.inspect(URL)).rejects.toThrow(
        `ffprobe did not finish (${reason})`,
      );
    });

    it('should not reveal the signed URL in the error', async () => {
      mockRunProgram.mockRejectedValue({
        ...output({ error: { code: -5, string: 'Input/output error' } }),
        stderr: Buffer.from(`${URL}: Input/output error`),
        code: 1,
      });

      await expect(service.inspect(URL)).rejects.toThrow(
        'Could not read the video: <url>: Input/output error',
      );
    });
  });
});
