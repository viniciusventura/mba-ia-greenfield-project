import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  InvalidPartNumberException,
  ProcessingUnavailableException,
  UnsupportedVideoFormatException,
  UploadExpiredException,
  UploadIncompleteException,
  UploadLimitReachedException,
  UploadNotOpenException,
  UploadSizeMismatchException,
  VideoNotFailedException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoNotRetryableException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService } from '../storage/storage.service';
import type { StartUploadDto } from './dto/start-upload.dto';
import { Video, VideoFailureType, VideoStatus } from './entities/video.entity';
import { DraftRemovalService } from './draft-removal.service';
import { VideosService } from './videos.service';

const PUBLIC_NAME = 'PyuMHnpNTpucVQ0fanuMnQ';
const MIB = 1024 * 1024;
const TEN_GIB = 10 * 1024 * MIB;

describe('VideosService', () => {
  let service: VideosService;

  const manager = {
    findOneOrFail: jest.fn(),
    countBy: jest.fn(),
    create: jest.fn((_entity: unknown, data: unknown) => data),
    save: jest.fn((video: unknown) => Promise.resolve(video)),
    delete: jest.fn(),
  };
  const storage = {
    createUpload: jest.fn(),
    abortUpload: jest.fn(),
    signPartUrl: jest.fn(),
    listParts: jest.fn(),
    deleteObject: jest.fn(),
    completeUpload: jest.fn(),
    getObjectSize: jest.fn(),
    signPublicReadUrl: jest.fn(),
  };
  const queue = { publish: jest.fn(), hasPendingJob: jest.fn() };
  const query = {
    addSelect: jest.fn().mockReturnThis(),
    innerJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    getOne: jest.fn(),
  };
  const videoRepository = {
    createQueryBuilder: () => query,
    update: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    manager.findOneOrFail.mockResolvedValue({ id: 'channel-1' });
    manager.countBy.mockResolvedValue(0);
    storage.createUpload.mockResolvedValue('upload-1');
    storage.abortUpload.mockResolvedValue(undefined);
    storage.completeUpload.mockResolvedValue(undefined);
    queue.publish.mockResolvedValue(undefined);
    queue.hasPendingJob.mockResolvedValue(false);
    manager.delete.mockResolvedValue({ affected: 1 });
    videoRepository.update.mockResolvedValue({ affected: 1 });

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        DraftRemovalService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        {
          provide: DataSource,
          useValue: {
            transaction: (work: (m: typeof manager) => unknown) =>
              work(manager),
          },
        },
        { provide: StorageService, useValue: storage },
        { provide: VideoQueueService, useValue: queue },
        {
          provide: videosConfig.KEY,
          useValue: {
            maxSizeBytes: TEN_GIB,
            partSizeBytes: 64 * MIB,
            maxOpenUploads: 3,
            partUrlExpirationSeconds: 3600,
            playbackUrlExpirationHours: 48,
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

    expect(manager.save).not.toHaveBeenCalled();
    expect(storage.abortUpload).toHaveBeenCalledTimes(1);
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
      ['signParts', () => service.signParts('user-1', PUBLIC_NAME, [1])],
      [
        'getUploadProgress',
        () => service.getUploadProgress('user-1', PUBLIC_NAME),
      ],
      ['cancelUpload', () => service.cancelUpload('user-1', PUBLIC_NAME)],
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

    it('should sign each part with its exact size', async () => {
      givenVideo({ size_bytes: 64 * MIB + 1000 });

      await service.signParts('user-1', PUBLIC_NAME, [1, 2]);

      const sizes = storage.signPartUrl.mock.calls.map(
        (call: unknown[]) => call[3],
      );
      expect(sizes).toEqual([64 * MIB, 1000]);
    });

    it('should not query the database for a malformed name', async () => {
      await expect(service.getUploadProgress('user-1', '\0')).rejects.toThrow(
        VideoNotFoundException,
      );

      expect(query.getOne).not.toHaveBeenCalled();
    });

    it('should sign up to the last part, and no further', async () => {
      givenVideo();
      storage.signPartUrl.mockResolvedValue('http://signed');

      const response = await service.signParts('user-1', PUBLIC_NAME, [1, 10]);

      expect(response.parts.map((part) => part.part_number)).toEqual([1, 10]);
      await expect(
        service.signParts('user-1', PUBLIC_NAME, [1, 11]),
      ).rejects.toThrow(InvalidPartNumberException);
    });

    it('should report every part as received when the file is already joined', async () => {
      givenVideo({ size_bytes: 3 * 64 * MIB });
      storage.listParts.mockRejectedValue(new UploadExpiredException());
      storage.getObjectSize.mockResolvedValue(3 * 64 * MIB);

      const progress = await service.getUploadProgress('user-1', PUBLIC_NAME);

      expect(progress.uploaded_parts).toEqual([1, 2, 3]);
    });

    it('should report the upload as expired when there is no file', async () => {
      givenVideo();
      storage.listParts.mockRejectedValue(new UploadExpiredException());
      storage.getObjectSize.mockResolvedValue(null);

      await expect(
        service.getUploadProgress('user-1', PUBLIC_NAME),
      ).rejects.toThrow(UploadExpiredException);
    });

    it('should remove the draft even if the storage already dropped the upload', async () => {
      givenVideo();
      storage.abortUpload.mockRejectedValue(new UploadExpiredException());

      await service.cancelUpload('user-1', PUBLIC_NAME);

      // The video last: without it, a draft kept by an error could not go on.
      expect(storage.deleteObject.mock.calls).toEqual([
        ['video-1/thumbnails/default.jpg'],
        ['video-1/videos/original'],
      ]);
      expect(manager.delete).toHaveBeenCalledTimes(1);
    });

    it('should keep the video when its thumbnail cannot be removed', async () => {
      givenVideo();
      storage.abortUpload.mockResolvedValue(undefined);
      storage.deleteObject.mockRejectedValueOnce(new Error('no storage'));

      await expect(service.cancelUpload('user-1', PUBLIC_NAME)).rejects.toThrow(
        'no storage',
      );

      expect(storage.deleteObject).not.toHaveBeenCalledWith(
        'video-1/videos/original',
      );
    });

    it('should report a video cancelled meanwhile as not found', async () => {
      givenVideo();
      query.getOne
        .mockResolvedValueOnce(await query.getOne())
        .mockResolvedValue(null);
      manager.delete.mockResolvedValue({ affected: 0 });

      await expect(service.cancelUpload('user-1', PUBLIC_NAME)).rejects.toThrow(
        VideoNotFoundException,
      );
    });

    it('should keep the file when the upload was completed meanwhile', async () => {
      givenVideo();
      storage.abortUpload.mockRejectedValue(new UploadExpiredException());
      manager.delete.mockResolvedValue({ affected: 0 });

      await expect(service.cancelUpload('user-1', PUBLIC_NAME)).rejects.toThrow(
        UploadNotOpenException,
      );

      expect(storage.deleteObject).not.toHaveBeenCalled();
    });

    describe('playback', () => {
      const calls: [string, () => Promise<unknown>, string | undefined][] = [
        [
          'getStreamUrl',
          () => service.getStreamUrl('user-1', PUBLIC_NAME),
          undefined,
        ],
        [
          'getDownloadUrl',
          () => service.getDownloadUrl('user-1', PUBLIC_NAME),
          'férias.mp4',
        ],
      ];

      afterEach(() => {
        jest.useRealTimers();
      });

      it.each(calls)(
        '%s should sign for 48 hours, with the real type of the video',
        async (_name, call, downloadFilename) => {
          jest.useFakeTimers({ now: new Date('2026-12-23T12:00:00Z') });
          storage.signPublicReadUrl.mockResolvedValue('http://signed');
          givenVideo({
            status: VideoStatus.READY,
            mime_type: 'video/webm',
            original_filename: 'férias.mp4',
          });

          await expect(call()).resolves.toEqual({
            url: 'http://signed',
            expires_at: '2026-12-25T12:00:00.000Z',
          });

          expect(storage.signPublicReadUrl).toHaveBeenCalledWith(
            'video-1/videos/original',
            48 * 60 * 60,
            { contentType: 'video/webm', downloadFilename },
          );
        },
      );

      it.each(
        calls.flatMap(([name, call]) =>
          [VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED].map(
            (status) => [name, status, call] as const,
          ),
        ),
      )('%s should fail when the video is %s', async (_name, status, call) => {
        givenVideo({ status });

        await expect(call()).rejects.toThrow(VideoNotReadyException);

        expect(storage.signPublicReadUrl).not.toHaveBeenCalled();
      });

      it('should not ask to wait for a video that failed', async () => {
        givenVideo({ status: VideoStatus.FAILED });

        await expect(calls[0][1]()).rejects.toThrow('could not be processed');
      });
    });

    describe('getVideo', () => {
      const get = () => service.getVideo('user-1', PUBLIC_NAME);
      const created_at = new Date('2026-12-23T12:00:00Z');
      let logWarning: jest.SpyInstance;

      beforeEach(() => {
        logWarning = jest
          .spyOn(Logger.prototype, 'warn')
          .mockImplementation(() => {});
        storage.signPublicReadUrl.mockResolvedValue('http://signed');
        queue.hasPendingJob.mockResolvedValue(true);
      });

      it('should fail when the video is not found', async () => {
        query.getOne.mockResolvedValue(null);

        await expect(get()).rejects.toThrow(VideoNotFoundException);
      });

      it('should sign the thumbnail for 48 hours when it is ready', async () => {
        givenVideo({
          status: VideoStatus.READY,
          thumbnail_key: 'video-1/thumbnails/default.jpg',
          created_at,
        });

        const video = await get();

        expect(video).toMatchObject({
          thumbnail_url: 'http://signed',
          failure: null,
          created_at: '2026-12-23T12:00:00.000Z',
        });
        expect(storage.signPublicReadUrl).toHaveBeenCalledWith(
          'video-1/thumbnails/default.jpg',
          48 * 60 * 60,
        );
      });

      it.each([
        [VideoFailureType.SYSTEM, true],
        [VideoFailureType.FILE, false],
      ])(
        'should tell whether a failure of type %s can be retried: %s',
        async (failure_type, can_retry) => {
          givenVideo({
            status: VideoStatus.FAILED,
            failure_type,
            failure_reason: 'The reason',
            created_at,
          });

          const video = await get();

          expect(video.failure).toEqual({ reason: 'The reason', can_retry });
          expect(video.thumbnail_url).toBeNull();
        },
      );

      it.each([VideoStatus.DRAFT, VideoStatus.READY, VideoStatus.FAILED])(
        'should not look at the queue when the video is %s',
        async (status) => {
          givenVideo({ status, thumbnail_key: null, created_at });

          await get();

          expect(queue.hasPendingJob).not.toHaveBeenCalled();
        },
      );

      it('should publish again only when the job is missing', async () => {
        givenVideo({ status: VideoStatus.PROCESSING, created_at });

        await get();
        expect(queue.publish).not.toHaveBeenCalled();
        expect(logWarning).not.toHaveBeenCalled();

        queue.hasPendingJob.mockResolvedValue(false);
        await get();
        expect(queue.publish).toHaveBeenCalledWith('video-1');
        expect(logWarning).toHaveBeenCalledWith(
          'Video video-1 had no job and was published again',
        );
      });

      it('should still answer when the queue is down', async () => {
        givenVideo({ status: VideoStatus.PROCESSING, created_at });
        queue.hasPendingJob.mockRejectedValue(
          new ProcessingUnavailableException(),
        );

        await expect(get()).resolves.toMatchObject({
          status: VideoStatus.PROCESSING,
        });
        expect(logWarning).toHaveBeenCalledWith(
          'Could not check the job of video video-1',
        );
      });

      it('should not hide an unexpected error', async () => {
        givenVideo({ status: VideoStatus.PROCESSING, created_at });
        queue.hasPendingJob.mockRejectedValue(new Error('a bug'));

        await expect(get()).rejects.toThrow('a bug');
      });
    });

    describe('completeUpload', () => {
      const complete = () => service.completeUpload('user-1', PUBLIC_NAME);

      function givenParts(sizes: number[]): void {
        storage.listParts.mockResolvedValue(
          sizes.map((sizeBytes, index) => ({
            partNumber: index + 1,
            etag: `etag-${index + 1}`,
            sizeBytes,
          })),
        );
      }

      beforeEach(() => {
        // Two parts, the last one with 1000 bytes.
        givenVideo({ public_name: PUBLIC_NAME, size_bytes: 64 * MIB + 1000 });
        givenParts([64 * MIB, 1000]);
      });

      it('should join the parts, and only then publish', async () => {
        await expect(complete()).resolves.toEqual({
          public_name: PUBLIC_NAME,
          status: VideoStatus.PROCESSING,
        });

        expect(videoRepository.update).toHaveBeenCalledTimes(1);
        const order = [
          storage.completeUpload,
          videoRepository.update,
          queue.publish,
        ].map((mock) => mock.mock.invocationCallOrder[0]);
        expect(order).toEqual([...order].sort((a, b) => a - b));
      });

      it.each([
        ['no part arrived', [], UploadIncompleteException],
        ['a part is missing', [64 * MIB], UploadIncompleteException],
        ['the file is smaller', [64 * MIB, 999], UploadSizeMismatchException],
        ['the file is larger', [64 * MIB, 1001], UploadSizeMismatchException],
        [
          'the sum matches, but the file was cut in the wrong place',
          [1000, 64 * MIB],
          UploadSizeMismatchException,
        ],
      ])('should change nothing when %s', async (_case, sizes, exception) => {
        givenParts(sizes);

        await expect(complete()).rejects.toThrow(exception);

        expect(storage.completeUpload).not.toHaveBeenCalled();
        expect(videoRepository.update).not.toHaveBeenCalled();
        expect(queue.publish).not.toHaveBeenCalled();
      });

      it('should go on when the parts were already joined', async () => {
        storage.listParts.mockRejectedValue(new UploadExpiredException());
        storage.getObjectSize.mockResolvedValue(64 * MIB + 1000);

        await complete();

        expect(queue.publish).toHaveBeenCalledWith('video-1');
      });

      it('should fail when the upload expired without being joined', async () => {
        storage.listParts.mockRejectedValue(new UploadExpiredException());
        storage.getObjectSize.mockResolvedValue(null);

        await expect(complete()).rejects.toThrow(UploadExpiredException);

        expect(videoRepository.update).not.toHaveBeenCalled();
      });

      it('should return to draft, with its upload, when the queue is down', async () => {
        queue.publish.mockRejectedValue(new ProcessingUnavailableException());

        await expect(complete()).rejects.toThrow(
          ProcessingUnavailableException,
        );

        expect(videoRepository.update).toHaveBeenLastCalledWith(
          { id: 'video-1', status: VideoStatus.PROCESSING },
          { status: VideoStatus.DRAFT, upload_id: 'upload-1' },
        );
      });

      it('should succeed when another call managed to publish the job', async () => {
        queue.publish.mockRejectedValue(new ProcessingUnavailableException());
        queue.hasPendingJob.mockResolvedValue(true);

        await expect(complete()).resolves.toMatchObject({
          status: VideoStatus.PROCESSING,
        });

        expect(videoRepository.update).toHaveBeenCalledTimes(1);
      });

      it('should keep the original error when it cannot return to draft', async () => {
        const logError = jest
          .spyOn(Logger.prototype, 'error')
          .mockImplementation(() => {});
        queue.publish.mockRejectedValue(new ProcessingUnavailableException());
        queue.hasPendingJob.mockRejectedValue(
          new ProcessingUnavailableException(),
        );
        videoRepository.update
          .mockResolvedValueOnce({ affected: 1 })
          .mockRejectedValueOnce(new Error('no database'));

        await expect(complete()).rejects.toThrow(
          ProcessingUnavailableException,
        );

        expect(logError).toHaveBeenCalledWith(
          'Could not restore video video-1',
          expect.any(Error),
        );
      });

      it('should only publish again when it is already processing', async () => {
        givenVideo({ status: VideoStatus.PROCESSING, upload_id: null });

        await complete();

        expect(queue.publish).toHaveBeenCalledWith('video-1');
        expect(storage.listParts).not.toHaveBeenCalled();
        expect(videoRepository.update).not.toHaveBeenCalled();
      });

      it('should keep it processing when publishing again fails', async () => {
        givenVideo({ status: VideoStatus.PROCESSING, upload_id: null });
        queue.publish.mockRejectedValue(new ProcessingUnavailableException());

        await expect(complete()).rejects.toThrow(
          ProcessingUnavailableException,
        );

        // A job may already be running.
        expect(videoRepository.update).not.toHaveBeenCalled();
      });

      it.each([VideoStatus.READY, VideoStatus.FAILED])(
        'should fail when the video is %s',
        async (status) => {
          givenVideo({ status, upload_id: null });

          await expect(complete()).rejects.toThrow(UploadNotOpenException);

          expect(queue.publish).not.toHaveBeenCalled();
        },
      );

      it('should remove the joined file when the video was cancelled meanwhile', async () => {
        videoRepository.update.mockResolvedValue({ affected: 0 });
        query.getOne
          .mockResolvedValueOnce(await query.getOne())
          .mockResolvedValue(null);

        await expect(complete()).rejects.toThrow(VideoNotFoundException);

        expect(storage.deleteObject).toHaveBeenCalledWith(
          'video-1/videos/original',
        );
        expect(queue.publish).not.toHaveBeenCalled();
      });
    });

    describe('retryProcessing', () => {
      const retry = () => service.retryProcessing('user-1', PUBLIC_NAME);
      const failure = {
        status: VideoStatus.FAILED,
        failure_type: VideoFailureType.SYSTEM,
        failure_reason: 'The reason',
      };

      beforeEach(() => {
        givenVideo({ ...failure, public_name: PUBLIC_NAME, upload_id: null });
      });

      it('should clear the failure, and only then publish', async () => {
        await expect(retry()).resolves.toEqual({
          public_name: PUBLIC_NAME,
          status: VideoStatus.PROCESSING,
        });

        expect(videoRepository.update).toHaveBeenCalledTimes(1);
        expect(videoRepository.update).toHaveBeenCalledWith(
          { id: 'video-1', status: VideoStatus.FAILED },
          {
            status: VideoStatus.PROCESSING,
            failure_type: null,
            failure_reason: null,
          },
        );
        expect(queue.publish.mock.invocationCallOrder[0]).toBeGreaterThan(
          videoRepository.update.mock.invocationCallOrder[0],
        );
      });

      it('should refuse when the problem is in the file', async () => {
        givenVideo({ ...failure, failure_type: VideoFailureType.FILE });

        await expect(retry()).rejects.toThrow(VideoNotRetryableException);

        expect(videoRepository.update).not.toHaveBeenCalled();
        expect(queue.publish).not.toHaveBeenCalled();
      });

      it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.READY])(
        'should refuse when the video is %s',
        async (status) => {
          givenVideo({ status });

          await expect(retry()).rejects.toThrow(VideoNotFailedException);

          expect(videoRepository.update).not.toHaveBeenCalled();
          expect(queue.publish).not.toHaveBeenCalled();
        },
      );

      it('should not publish when another call got there first', async () => {
        videoRepository.update.mockResolvedValue({ affected: 0 });

        await expect(retry()).rejects.toThrow(VideoNotFailedException);

        expect(queue.publish).not.toHaveBeenCalled();
      });

      it('should restore the original failure when the queue is down', async () => {
        queue.publish.mockRejectedValue(new ProcessingUnavailableException());

        await expect(retry()).rejects.toThrow(ProcessingUnavailableException);

        expect(videoRepository.update).toHaveBeenLastCalledWith(
          { id: 'video-1', status: VideoStatus.PROCESSING },
          failure,
        );
      });
    });
  });
});
