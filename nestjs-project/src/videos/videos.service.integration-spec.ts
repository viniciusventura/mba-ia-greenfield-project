import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import {
  StorageUnavailableException,
  UploadExpiredException,
} from '../common/exceptions/domain.exception';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { QUEUES } from '../queue/queue.constants';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { cleanVideoStorage } from '../test/open-uploads';
import { startRedisProxy, waitForQueues } from '../test/redis-proxy';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

async function createModule(
  redis: { host?: string; port?: number } = {},
): Promise<TestingModule> {
  const module = await Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({
        isGlobal: true,
        load: [queueConfig, storageConfig, videosConfig],
      }),
      TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
      VideosModule,
    ],
  })
    .overrideProvider(queueConfig.KEY)
    .useValue({ ...queueConfig(), ...redis })
    .compile();
  return module.init();
}

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let queue: Queue;
  let dataSource: DataSource;
  let channel: Channel;

  beforeAll(async () => {
    module = await createModule();
    service = module.get(VideosService);
    storage = module.get(StorageService, { strict: false });
    queue = module.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), {
      strict: false,
    });
    dataSource = module.get(DataSource);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await queue.obliterate({ force: true });
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'maria@example.com', password: 'hashed' });
    channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'Maria', nickname: 'maria', user_id: user.id });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanVideoStorage(dataSource, storage);
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
  });

  it('should save the draft and open its upload in the storage', async () => {
    const response = await service.startUpload(channel.user_id, {
      file_name: 'viagem praia.mp4',
      file_size: 1000,
      mime_type: 'video/mp4',
    });

    const video = await dataSource
      .getRepository(Video)
      .createQueryBuilder('video')
      .addSelect('video.upload_id')
      .where('video.public_name = :name', { name: response.public_name })
      .getOneOrFail();
    expect(video).toMatchObject({
      channel_id: channel.id,
      title: 'viagem praia',
      original_filename: 'viagem praia.mp4',
      mime_type: 'video/mp4',
      size_bytes: 1000,
      status: VideoStatus.DRAFT,
      storage_key: `${video.id}/videos/original`,
    });
    expect(
      await storage.listParts(video.storage_key, video.upload_id!),
    ).toEqual([]);
  });

  it('should leave nothing in the storage when the draft cannot be saved', async () => {
    const createUpload = jest.spyOn(storage, 'createUpload');

    await expect(
      service.startUpload(channel.user_id, {
        file_name: 'a'.repeat(300), // longer than the column
        file_size: 1000,
        mime_type: 'video/mp4',
      }),
    ).rejects.toThrow('value too long');

    const [key] = createUpload.mock.calls[0];
    const uploadId = (await createUpload.mock.results[0].value) as string;
    await expect(storage.listParts(key, uploadId)).rejects.toThrow(
      UploadExpiredException,
    );
    expect(await dataSource.getRepository(Video).count()).toBe(0);
  });

  it('should leave the database free while the storage does not answer', async () => {
    const draft = await service.startUpload(channel.user_id, {
      file_name: 'video.mp4',
      file_size: 1000,
      mime_type: 'video/mp4',
    });
    let release = () => {};
    const stuck = new Promise<never>((_, reject) => {
      release = () => reject(new StorageUnavailableException());
    });
    jest.spyOn(storage, 'createUpload').mockReturnValue(stuck);
    jest.spyOn(storage, 'abortUpload').mockReturnValue(stuck);
    // More of each than the connections in the pool (10).
    const requests = Array.from({ length: 12 }, () => [
      service.startUpload(channel.user_id, {
        file_name: 'video.mp4',
        file_size: 1000,
        mime_type: 'video/mp4',
      }),
      service.cancelUpload(channel.user_id, draft.public_name),
    ]).flat();
    const outcomes = Promise.allSettled(requests);
    await new Promise((resolve) => setTimeout(resolve, 300));

    const answer = await Promise.race([
      dataSource.getRepository(User).count(),
      new Promise((resolve) => setTimeout(() => resolve('stuck'), 1000)),
    ]);

    release();
    expect(answer).toBe(1);
    expect((await outcomes).map(({ status }) => status)).toEqual(
      Array(24).fill('rejected'),
    );
    expect(await dataSource.getRepository(Video).count()).toBe(1);
    jest.restoreAllMocks(); // lets the cleanup reach the storage
  });

  it('should count only drafts, and only those of the same person', async () => {
    const start = () =>
      service.startUpload(channel.user_id, {
        file_name: 'video.mp4',
        file_size: 1000,
        mime_type: 'video/mp4',
      });
    const drafts = [await start(), await start(), await start()];
    await expect(start()).rejects.toMatchObject({
      errorCode: 'UPLOAD_LIMIT_REACHED',
    });

    const other = await dataSource
      .getRepository(User)
      .save({ email: 'joao@example.com', password: 'hashed' });
    await dataSource
      .getRepository(Channel)
      .save({ name: 'Joao', nickname: 'joao', user_id: other.id });
    await expect(
      service.startUpload(other.id, {
        file_name: 'video.mp4',
        file_size: 1000,
        mime_type: 'video/mp4',
      }),
    ).resolves.toBeDefined();

    await dataSource
      .getRepository(Video)
      .update(
        { public_name: drafts[0].public_name },
        { status: VideoStatus.PROCESSING },
      );
    await expect(start()).resolves.toBeDefined();
  });

  describe('completing an upload', () => {
    let video: Video;

    beforeEach(async () => {
      const { public_name } = await service.startUpload(channel.user_id, {
        file_name: 'video.mp4',
        file_size: 1000,
        mime_type: 'video/mp4',
      });
      const { parts } = await service.signParts(
        channel.user_id,
        public_name,
        [1],
      );
      await fetch(parts[0].url, { method: 'PUT', body: 'a'.repeat(1000) });
      video = await findVideo(public_name);
    });

    function findVideo(publicName: string): Promise<Video> {
      return dataSource
        .getRepository(Video)
        .createQueryBuilder('video')
        .addSelect('video.upload_id')
        .where('video.public_name = :publicName', { publicName })
        .getOneOrFail();
    }

    const complete = (target = service) =>
      target.completeUpload(channel.user_id, video.public_name);

    it('should store the file, change the status and publish the job', async () => {
      await complete();

      expect(await findVideo(video.public_name)).toMatchObject({
        status: VideoStatus.PROCESSING,
        upload_id: null,
      });
      expect(await storage.getObjectSize(video.storage_key)).toBe(1000);
      expect(await queue.getJob(video.id)).toBeDefined();
    });

    it('should accept simultaneous calls and leave a single job', async () => {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => complete()),
      );

      expect(responses.map(({ status }) => status)).toEqual(
        Array(5).fill(VideoStatus.PROCESSING),
      );
      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
      expect((await findVideo(video.public_name)).status).toBe(
        VideoStatus.PROCESSING,
      );
    });

    it('should recreate a lost job when the video is consulted, only once', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      await complete();
      await (await queue.getJob(video.id))!.remove();
      expect(await queue.getJobCountByTypes('waiting')).toBe(0);

      const consult = () =>
        service.getVideo(channel.user_id, video.public_name);
      await consult();
      await consult();

      expect(await queue.getJob(video.id)).toBeDefined();
      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
    });

    it('should recreate a lost job from simultaneous consultations', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      await complete();
      await (await queue.getJob(video.id))!.remove();

      await Promise.all(
        Array.from({ length: 5 }, () =>
          service.getVideo(channel.user_id, video.public_name),
        ),
      );

      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
    });

    it('should go on after a crash between joining and saving', async () => {
      const parts = await storage.listParts(
        video.storage_key,
        video.upload_id!,
      );
      await storage.completeUpload(video.storage_key, video.upload_id!, parts);

      await complete();

      expect(await queue.getJob(video.id)).toBeDefined();
    });

    it('should never process a video whose file was cancelled', async () => {
      for (let round = 0; round < 10; round++) {
        await Promise.allSettled([
          complete(),
          service.cancelUpload(channel.user_id, video.public_name),
        ]);

        const saved = await dataSource
          .getRepository(Video)
          .findOneBy({ id: video.id });
        const size = await storage.getObjectSize(video.storage_key);
        // Either completed, with its file, or cancelled, with nothing left.
        expect([saved?.status, size]).toEqual(
          saved ? [VideoStatus.PROCESSING, 1000] : [undefined, null],
        );

        await cleanVideoStorage(dataSource, storage);
        await dataSource.getRepository(Video).delete({ id: video.id });
        const next = await service.startUpload(channel.user_id, {
          file_name: 'video.mp4',
          file_size: 1000,
          mime_type: 'video/mp4',
        });
        const { parts } = await service.signParts(
          channel.user_id,
          next.public_name,
          [1],
        );
        await fetch(parts[0].url, { method: 'PUT', body: 'a'.repeat(1000) });
        video = await findVideo(next.public_name);
      }
    });

    it('should leave no file when a completion that did not finish is cancelled', async () => {
      const { storage_key: key, upload_id: uploadId } = video;
      const parts = await storage.listParts(key, uploadId!);
      await storage.completeUpload(key, uploadId!, parts);

      await service.cancelUpload(channel.user_id, video.public_name);

      expect(await storage.getObjectSize(key)).toBeNull();
    });

    it('should keep the draft when it cannot be cancelled in the storage', async () => {
      jest
        .spyOn(storage, 'abortUpload')
        .mockRejectedValueOnce(new Error('storage is down'));

      await expect(
        service.cancelUpload(channel.user_id, video.public_name),
      ).rejects.toThrow('storage is down');

      expect((await findVideo(video.public_name)).status).toBe(
        VideoStatus.DRAFT,
      );
    });

    it('should complete without a new upload once Redis is back', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      // BullMQ prints connection errors that nobody listens to.
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const proxy = await startRedisProxy();
      const proxied = await createModule({
        host: '127.0.0.1',
        port: proxy.port,
      });
      try {
        const proxiedService = proxied.get(VideosService);
        await proxy.stop();

        await expect(complete(proxiedService)).rejects.toMatchObject({
          errorCode: 'PROCESSING_UNAVAILABLE',
        });
        expect(await findVideo(video.public_name)).toMatchObject({
          status: VideoStatus.DRAFT,
          upload_id: video.upload_id,
        });

        await proxy.start();
        await waitForQueues(proxied);
        await complete(proxiedService);

        expect(await queue.getJob(video.id)).toBeDefined();
        expect((await findVideo(video.public_name)).status).toBe(
          VideoStatus.PROCESSING,
        );
      } finally {
        await proxied.close();
        await proxy.stop();
      }
    }, 20000);
  });
});
