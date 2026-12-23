import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import {
  UnsupportedVideoFormatException,
  UploadLimitReachedException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import type { StartUploadDto } from './dto/start-upload.dto';
import { VideosService } from './videos.service';

const MIB = 1024 * 1024;
const TEN_GIB = 10 * 1024 * MIB;

describe('VideosService', () => {
  let service: VideosService;

  const manager = {
    findOneOrFail: jest.fn(),
    countBy: jest.fn(),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    save: jest.fn((video: unknown) => Promise.resolve(video)),
  };
  const storage = { createUpload: jest.fn(), abortUpload: jest.fn() };

  beforeEach(async () => {
    jest.clearAllMocks();
    manager.findOneOrFail.mockResolvedValue({ id: 'channel-1' });
    manager.countBy.mockResolvedValue(0);
    storage.createUpload.mockResolvedValue('upload-1');
    storage.abortUpload.mockResolvedValue(undefined);

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        {
          provide: DataSource,
          useValue: {
            transaction: (work: (m: typeof manager) => unknown) =>
              work(manager),
          },
        },
        { provide: StorageService, useValue: storage },
        {
          provide: videosConfig.KEY,
          useValue: {
            maxSizeBytes: TEN_GIB,
            partSizeBytes: 64 * MIB,
            maxOpenUploads: 3,
          },
        },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  function start(overrides: Partial<StartUploadDto> = {}) {
    return service.startUpload('user-1', {
      file_name: 'viagem praia.mp4',
      file_size: 640 * MIB,
      mime_type: 'video/mp4',
      ...overrides,
    });
  }

  describe('format and size', () => {
    it.each(['video/mp4', 'video/webm'])('should accept %s', async (type) => {
      await expect(start({ mime_type: type })).resolves.toBeDefined();
    });

    it.each(['video/quicktime', 'video/x-msvideo', 'image/png', ''])(
      'should reject "%s" without touching the storage',
      async (type) => {
        await expect(start({ mime_type: type })).rejects.toThrow(
          UnsupportedVideoFormatException,
        );
        expect(storage.createUpload).not.toHaveBeenCalled();
      },
    );

    it('should accept exactly 10 GiB and reject one byte more', async () => {
      await expect(start({ file_size: TEN_GIB })).resolves.toBeDefined();
      await expect(start({ file_size: TEN_GIB + 1 })).rejects.toThrow(
        VideoTooLargeException,
      );
    });
  });

  describe('title', () => {
    it.each([
      ['viagem praia.mp4', 'viagem praia'],
      ['viagem.2024.final.mp4', 'viagem.2024.final'],
      ['praia .mp4', 'praia'],
      ['sem extensao', 'sem extensao'],
      ['.mp4', '.mp4'],
    ])('should turn "%s" into "%s"', async (fileName, title) => {
      expect((await start({ file_name: fileName })).title).toBe(title);
    });

    it('should prefer the title given by the user', async () => {
      expect((await start({ title: 'Minha viagem' })).title).toBe(
        'Minha viagem',
      );
    });
  });

  describe('part count', () => {
    it.each([
      [1, 1],
      [64 * MIB, 1],
      [64 * MIB + 1, 2],
      [640 * MIB, 10],
      [TEN_GIB, 160],
    ])('should split %d bytes into %d part(s)', async (size, count) => {
      expect(await start({ file_size: size })).toMatchObject({
        part_size: 64 * MIB,
        part_count: count,
      });
    });
  });

  it('should reject a new upload when 3 are open', async () => {
    manager.countBy.mockResolvedValue(3);

    await expect(start()).rejects.toThrow(UploadLimitReachedException);

    expect(storage.createUpload).not.toHaveBeenCalled();
    expect(storage.abortUpload).not.toHaveBeenCalled();
  });

  it('should keep the original error when the upload cannot be discarded', async () => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    manager.save.mockRejectedValueOnce(new Error('database is down'));
    storage.abortUpload.mockRejectedValue(new Error('storage is down'));

    await expect(start()).rejects.toThrow('database is down');

    expect(storage.abortUpload).toHaveBeenCalledTimes(1);
  });
});
