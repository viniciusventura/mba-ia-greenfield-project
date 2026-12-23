import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { Channel } from '../src/channels/entities/channel.entity';
import { QUEUES } from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { startRedisProxy, waitForQueues } from '../src/test/redis-proxy';
import { UsersService } from '../src/users/users.service';
import {
  Video,
  VideoFailureType,
  VideoStatus,
} from '../src/videos/entities/video.entity';
import { toPublicName } from '../src/videos/public-name.util';
import { createApp } from './create-app';

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let queue: Queue;
  let userId: string;
  let token: string;

  beforeAll(async () => {
    app = await createApp();
    dataSource = app.get(DataSource);
    storage = app.get(StorageService, { strict: false });
    queue = app.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), {
      strict: false,
    });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    app.get<ThrottlerStorageService>(ThrottlerStorage).storage.clear();
    ({ userId, token } = await createUser('maria@example.com'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
  });

  async function createUser(
    email: string,
  ): Promise<{ userId: string; token: string }> {
    const user = await app
      .get(UsersService, { strict: false })
      .createUserWithChannel(email, 'hashed');
    const accessToken = await app
      .get(JwtService, { strict: false })
      .signAsync({ sub: user.id, email });
    return { userId: user.id, token: accessToken };
  }

  async function givenVideo(overrides: Partial<Video> = {}): Promise<Video> {
    const id = randomUUID();
    const channel = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: userId });
    return dataSource.getRepository(Video).save({
      id,
      public_name: toPublicName(id),
      channel_id: channel.id,
      title: 'viagem praia',
      original_filename: 'viagem praia.mp4',
      mime_type: 'video/mp4',
      size_bytes: 1000,
      part_size_bytes: 1000,
      storage_key: `${id}/videos/original`,
      upload_id: 'upload-id',
      status: VideoStatus.DRAFT,
      ...overrides,
    });
  }

  describe('GET /videos/:publicName', () => {
    function get(
      publicName: string,
      accessToken = token,
      target = app,
    ): request.Test {
      return request(target.getHttpServer())
        .get(`/videos/${publicName}`)
        .set('Authorization', `Bearer ${accessToken}`);
    }

    it('should return only the public data, empty before the processing', async () => {
      const video = await givenVideo();

      const res = await get(video.public_name).expect(200);

      // The exact shape also proves that no internal field is exposed.
      expect(res.body).toEqual({
        public_name: video.public_name,
        title: 'viagem praia',
        status: 'draft',
        mime_type: 'video/mp4',
        size_bytes: 1000,
        duration_seconds: null,
        width: null,
        height: null,
        metadata: null,
        thumbnail_url: null,
        failure: null,
        created_at: video.created_at.toISOString(),
      });
    });

    it('should return the details and a working thumbnail when ready', async () => {
      const metadata = {
        container: 'mp4',
        video_codec: 'h264',
        audio_codec: null,
        frame_rate: 29.97,
        bit_rate: 800000,
      };
      const thumbnailKey = `${randomUUID()}/thumbnails/default.jpg`;
      await storage.putObject(thumbnailKey, Buffer.from('image'), 'image/jpeg');
      const video = await givenVideo({
        status: VideoStatus.READY,
        thumbnail_key: thumbnailKey,
        duration_seconds: 200.5,
        width: 1920,
        height: 1080,
        metadata,
      });

      const res = await get(video.public_name).expect(200);

      const body = res.body as { thumbnail_url: string };
      expect(body).toMatchObject({
        status: 'ready',
        duration_seconds: 200.5,
        width: 1920,
        height: 1080,
        metadata,
        failure: null,
      });
      const image = await fetch(body.thumbnail_url);
      expect(image.headers.get('content-type')).toBe('image/jpeg');
      expect(await image.text()).toBe('image');
      await storage.deleteObject(thumbnailKey);
    });

    it.each([
      [VideoFailureType.SYSTEM, true],
      [VideoFailureType.FILE, false],
    ])(
      'should explain a failure of type %s (can retry: %s)',
      async (failureType, canRetry) => {
        const video = await givenVideo({
          status: VideoStatus.FAILED,
          failure_type: failureType,
          failure_reason: 'The reason',
        });

        const res = await get(video.public_name).expect(200);

        expect(res.body).toMatchObject({
          status: 'failed',
          failure: { reason: 'The reason', can_retry: canRetry },
        });
      },
    );

    it('should bring back a lost job, only once', async () => {
      jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
      const video = await givenVideo({ status: VideoStatus.PROCESSING });

      await get(video.public_name).expect(200);
      await get(video.public_name).expect(200);

      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
      expect((await queue.getJob(video.id))?.data).toEqual({
        videoId: video.id,
      });
    });

    it('should still answer while the queue is down', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      // BullMQ prints connection errors that nobody listens to.
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const video = await givenVideo({ status: VideoStatus.PROCESSING });
      const proxy = await startRedisProxy();
      const offlineApp = await createApp({
        host: '127.0.0.1',
        port: proxy.port,
      });
      try {
        await proxy.stop();

        const res = await get(video.public_name, token, offlineApp).expect(200);

        expect(res.body).toMatchObject({ status: 'processing' });
      } finally {
        await proxy.start();
        await waitForQueues(offlineApp);
        await offlineApp.close();
        await proxy.stop();
      }
    }, 20000);

    it('should return 404 for the video of someone else', async () => {
      const video = await givenVideo();
      const other = await createUser('joao@example.com');

      const res = await get(video.public_name, other.token).expect(404);

      expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
    });

    it('should return 404 for a video that does not exist', async () => {
      const res = await get(toPublicName(randomUUID())).expect(404);

      expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
    });

    it('should return 401 without a token', async () => {
      const video = await givenVideo();

      await request(app.getHttpServer())
        .get(`/videos/${video.public_name}`)
        .expect(401);
    });
  });

  describe('POST /videos/:publicName/retry', () => {
    const failure = {
      status: VideoStatus.FAILED,
      failure_type: VideoFailureType.SYSTEM,
      failure_reason: 'Processing failed due to an internal error',
    };

    function retry(
      publicName: string,
      accessToken = token,
      target = app,
    ): request.Test {
      return request(target.getHttpServer())
        .post(`/videos/${publicName}/retry`)
        .set('Authorization', `Bearer ${accessToken}`);
    }

    const find = (id: string) =>
      dataSource.getRepository(Video).findOneByOrFail({ id });

    it('should ask for the processing again, without the old failure', async () => {
      const video = await givenVideo(failure);

      const res = await retry(video.public_name).expect(202);

      expect(res.body).toEqual({
        public_name: video.public_name,
        status: 'processing',
      });
      expect(await find(video.id)).toMatchObject({
        status: VideoStatus.PROCESSING,
        failure_type: null,
        failure_reason: null,
      });
      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
    });

    it('should accept only one of two simultaneous calls', async () => {
      const video = await givenVideo(failure);

      const responses = await Promise.all([
        retry(video.public_name),
        retry(video.public_name),
      ]);

      expect(responses.map(({ status }) => status).sort()).toEqual([202, 409]);
      expect(await queue.getJobCountByTypes('waiting')).toBe(1);
    });

    it('should return 409 when the problem is in the file', async () => {
      const video = await givenVideo({
        ...failure,
        failure_type: VideoFailureType.FILE,
      });

      const res = await retry(video.public_name).expect(409);

      expect(res.body).toMatchObject({ error: 'VIDEO_NOT_RETRYABLE' });
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.READY])(
      'should return 409 when the video is %s',
      async (status) => {
        const video = await givenVideo({ status });

        const res = await retry(video.public_name).expect(409);

        expect(res.body).toEqual({
          statusCode: 409,
          error: 'VIDEO_NOT_FAILED',
          message:
            'This video has not failed, so there is nothing to try again',
        });
      },
    );

    it('should return 503 and keep the failure while the queue is down', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      // BullMQ prints connection errors that nobody listens to.
      jest.spyOn(console, 'error').mockImplementation(() => {});
      const video = await givenVideo(failure);
      const proxy = await startRedisProxy();
      const offlineApp = await createApp({
        host: '127.0.0.1',
        port: proxy.port,
      });
      try {
        await proxy.stop();

        const res = await retry(video.public_name, token, offlineApp).expect(
          503,
        );

        expect(res.body).toMatchObject({ error: 'PROCESSING_UNAVAILABLE' });
        expect(await find(video.id)).toMatchObject(failure);
      } finally {
        await proxy.start();
        await waitForQueues(offlineApp);
        await offlineApp.close();
        await proxy.stop();
      }
    }, 20000);

    it('should return 404 for the video of someone else', async () => {
      const video = await givenVideo(failure);
      const other = await createUser('joao@example.com');

      const res = await retry(video.public_name, other.token).expect(404);

      expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
    });

    it('should return 401 without a token', async () => {
      const video = await givenVideo(failure);

      await request(app.getHttpServer())
        .post(`/videos/${video.public_name}/retry`)
        .expect(401);
    });
  });
});
