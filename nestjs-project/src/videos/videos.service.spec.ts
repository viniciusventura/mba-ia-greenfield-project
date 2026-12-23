import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import {
  InvalidPartNumberException,
  UnsupportedVideoFormatException,
  UploadExpiredException,
  UploadLimitReachedException,
  UploadNotOpenException,
  VideoNotFoundException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import type { StartUploadDto } from './dto/start-upload.dto';
import { type Video, VideoStatus } from './entities/video.entity';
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
  const storage = {
    createUpload: jest.fn(),
    abortUpload: jest.fn(),
    signPartUrl: jest.fn(),
    listParts: jest.fn(),
    deleteObject: jest.fn(),
  };
  const query = {
    addSelect: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
  };
  const videoRepository = {
    createQueryBuilder: () => query,
    delete: jest.fn(),
  };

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
            getRepository: () => videoRepository,
          },
        },
        { provide: StorageService, useValue: storage },
        {
          provide: videosConfig.KEY,
          useValue: {
            maxSizeBytes: TEN_GIB,
            partSizeBytes: 64 * MIB,
            maxOpenUploads: 3,
            partUrlExpirationSeconds: 3600,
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

  describe('with an existing video', () => {
    function givenVideo(overrides: Partial<Video> = {}): void {
      query.getOne.mockResolvedValue({
        id: 'video-1',
        status: VideoStatus.DRAFT,
        storage_key: 'video-1/videos/original',
        upload_id: 'upload-1',
        size_bytes: 640 * MIB,
        part_size_bytes: 64 * MIB,
        ...overrides,
      });
    }

    const operations: [string, () => Promise<unknown>][] = [
      ['signParts', () => service.signParts('user-1', 'name', [1])],
      ['getUploadProgress', () => service.getUploadProgress('user-1', 'name')],
      ['cancelUpload', () => service.cancelUpload('user-1', 'name')],
    ];

    it.each(operations)(
      '%s should fail when the video is not found',
      async (_name, operation) => {
        query.getOne.mockResolvedValue(null);

        await expect(operation()).rejects.toThrow(VideoNotFoundException);
      },
    );

    it.each(
      operations.flatMap(([name, operation]) =>
        [VideoStatus.PROCESSING, VideoStatus.READY, VideoStatus.FAILED].map(
          (status) => [name, status, operation] as const,
        ),
      ),
    )(
      '%s should fail when the video is %s',
      async (_name, status, operation) => {
        givenVideo({ status, upload_id: null });

        await expect(operation()).rejects.toThrow(UploadNotOpenException);
        expect(storage.abortUpload).not.toHaveBeenCalled();
      },
    );

    it('should sign up to the last part, and no further', async () => {
      givenVideo();
      storage.signPartUrl.mockResolvedValue('http://signed');

      const response = await service.signParts('user-1', 'name', [1, 10]);

      expect(response.parts.map((part) => part.part_number)).toEqual([1, 10]);
      await expect(
        service.signParts('user-1', 'name', [1, 11]),
      ).rejects.toThrow(InvalidPartNumberException);
    });

    it('should remove the draft even if the storage already dropped the upload', async () => {
      givenVideo();
      storage.abortUpload.mockRejectedValue(new UploadExpiredException());

      await service.cancelUpload('user-1', 'name');

      expect(storage.deleteObject).toHaveBeenCalledWith(
        'video-1/videos/original',
      );
      expect(videoRepository.delete).toHaveBeenCalledTimes(1);
    });

    it('should keep the draft when the storage is unavailable', async () => {
      givenVideo();
      storage.abortUpload.mockRejectedValue(new Error('storage is down'));

      await expect(service.cancelUpload('user-1', 'name')).rejects.toThrow(
        'storage is down',
      );

      expect(videoRepository.delete).not.toHaveBeenCalled();
    });
  });
});
