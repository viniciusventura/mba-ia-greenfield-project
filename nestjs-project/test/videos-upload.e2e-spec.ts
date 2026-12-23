import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { Queue } from 'bullmq';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { StorageUnavailableException } from '../src/common/exceptions/domain.exception';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import queueConfig from '../src/config/queue.config';
import { QUEUES } from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { abortOpenUploads, cleanVideoStorage } from '../src/test/open-uploads';
import { startRedisProxy } from '../src/test/redis-proxy';
import { UsersService } from '../src/users/users.service';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';

const MIB = 1024 * 1024;
const TEN_GIB = 10 * 1024 * MIB;

async function createApp(
  redis: { host?: string; port?: number } = {},
): Promise<INestApplication<App>> {
  const moduleFixture = await Test.createTestingModule({
    imports: [AppModule],
  })
    .overrideProvider(queueConfig.KEY)
    .useValue({ ...queueConfig(), ...redis })
    .compile();

  const app = moduleFixture.createNestApplication<INestApplication<App>>();
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );
  app.useGlobalFilters(
    new DomainExceptionFilter(),
    new ValidationExceptionFilter(),
  );
  return app.init();
}

describe('Video upload (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let queue: Queue;
  let throttlerStorage: ThrottlerStorageService;
  let token: string;

  beforeAll(async () => {
    app = await createApp();

    dataSource = app.get(DataSource);
    storage = app.get(StorageService, { strict: false });
    queue = app.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), {
      strict: false,
    });
    throttlerStorage = app.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
    token = await createAccessToken('maria@example.com');
  });

  afterEach(async () => {
    await cleanVideoStorage(dataSource, storage);
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
  });

  async function createAccessToken(email: string): Promise<string> {
    const user = await app
      .get(UsersService, { strict: false })
      .createUserWithChannel(email, 'hashed');
    return app
      .get(JwtService, { strict: false })
      .signAsync({ sub: user.id, email });
  }

  function startUpload(body: Record<string, unknown> = {}): request.Test {
    return request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        file_name: 'viagem praia.mp4',
        file_size: 640 * MIB,
        mime_type: 'video/mp4',
        ...body,
      });
  }

  describe('POST /videos', () => {
    it('should create the draft and tell how to split the file', async () => {
      const res = await startUpload().expect(201);

      expect(res.body).toEqual({
        public_name: expect.stringMatching(/^[\w-]{22}$/) as string,
        title: 'viagem praia',
        status: 'draft',
        part_size: 67108864,
        part_count: 10,
      });
    });

    it('should use the title when it is given', async () => {
      const res = await startUpload({ title: '  Férias 2026 ' }).expect(201);

      expect((res.body as { title: string }).title).toBe('Férias 2026');
    });

    it('should return 401 without a token', async () => {
      await request(app.getHttpServer()).post('/videos').send({}).expect(401);
    });

    it.each([
      ['without a file name', { file_name: undefined }],
      ['with a blank file name', { file_name: '   ' }],
      ['with a null character in the file name', { file_name: 'a\0.mp4' }],
      ['with a null character in the title', { title: 'a\0' }],
      ['with an empty file', { file_size: 0 }],
      ['with a fractional size', { file_size: 1.5 }],
      ['with a size that is not a number', { file_size: '640' }],
      ['with a title over 255 characters', { title: 'a'.repeat(256) }],
      ['with an unknown field', { channel_id: 'other' }],
    ])('should return 400 %s', async (_case, body) => {
      const res = await startUpload(body).expect(400);

      expect(res.body).toMatchObject({ error: 'VALIDATION_ERROR' });
      expect(await dataSource.getRepository(Video).count()).toBe(0);
    });

    it.each(['video/quicktime', 'video/x-msvideo'])(
      'should return 415 for %s',
      async (mimeType) => {
        const res = await startUpload({ mime_type: mimeType }).expect(415);

        expect(res.body).toEqual({
          statusCode: 415,
          error: 'UNSUPPORTED_VIDEO_FORMAT',
          message: 'Unsupported format. Please upload an MP4 or WebM video',
        });
      },
    );

    it('should accept exactly 10 GiB and return 413 for one byte more', async () => {
      await startUpload({ file_size: TEN_GIB }).expect(201);

      const res = await startUpload({ file_size: TEN_GIB + 1 }).expect(413);

      expect(res.body).toMatchObject({ error: 'VIDEO_TOO_LARGE' });
    });

    it('should return 503 when the storage is unavailable', async () => {
      jest
        .spyOn(storage, 'createUpload')
        .mockRejectedValueOnce(new StorageUnavailableException());

      const res = await startUpload().expect(503);

      expect(res.body).toEqual({
        statusCode: 503,
        error: 'STORAGE_UNAVAILABLE',
        message:
          'Video storage is temporarily unavailable. Please try again in a few minutes',
      });
      expect(await dataSource.getRepository(Video).count()).toBe(0);
    });

    it('should create only 3 out of 5 simultaneous requests', async () => {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => startUpload()),
      );

      expect(responses.map((res) => res.status).sort()).toEqual([
        201, 201, 201, 409, 409,
      ]);
      expect(responses.find((res) => res.status === 409)?.body).toEqual({
        statusCode: 409,
        error: 'UPLOAD_LIMIT_REACHED',
        message: 'Upload limit reached, please wait',
      });
      expect(await dataSource.getRepository(Video).count()).toBe(3);
    });
  });

  describe('with an upload in progress', () => {
    const PARTS = [new Uint8Array(64 * MIB), new Uint8Array(1000)];
    const FILE_SIZE = 64 * MIB + 1000;
    let publicName: string;

    beforeEach(async () => {
      const res = await startUpload({ file_size: FILE_SIZE }).expect(201);
      publicName = (res.body as { public_name: string }).public_name;
    });

    function call(
      method: 'get' | 'post' | 'delete',
      path: string,
      accessToken = token,
    ): request.Test {
      return request(app.getHttpServer())
        [method](`/videos/${publicName}/upload${path}`)
        .set('Authorization', `Bearer ${accessToken}`);
    }

    async function sendPart(
      partNumber: number,
      body: string | Uint8Array<ArrayBuffer> = PARTS[partNumber - 1],
    ): Promise<void> {
      const res = await call('post', '/part-urls')
        .send({ part_numbers: [partNumber] })
        .expect(200);
      const [{ url }] = (res.body as { parts: { url: string }[] }).parts;
      const response = await fetch(url, { method: 'PUT', body });
      expect(response.status).toBe(200);
    }

    async function setStatus(status: VideoStatus): Promise<void> {
      await dataSource
        .getRepository(Video)
        .update({ public_name: publicName }, { status });
    }

    describe('POST /videos/:publicName/upload/part-urls', () => {
      it('should return URLs that accept the parts without a token', async () => {
        const before = Date.now();

        const res = await call('post', '/part-urls')
          .send({ part_numbers: [1, 2] })
          .expect(200);

        const body = res.body as {
          parts: { part_number: number; url: string }[];
          expires_at: string;
        };
        expect(body.parts.map((part) => part.part_number)).toEqual([1, 2]);
        const validity = new Date(body.expires_at).getTime() - before;
        expect(validity).toBeGreaterThanOrEqual(3600 * 1000);
        expect(validity).toBeLessThan(3610 * 1000);
        for (const { part_number, url } of body.parts) {
          const sent = await fetch(url, {
            method: 'PUT',
            body: PARTS[part_number - 1],
          });
          expect(sent.status).toBe(200);
        }
      });

      it('should return URLs that refuse more than the declared size', async () => {
        const res = await call('post', '/part-urls')
          .send({ part_numbers: [2] })
          .expect(200);

        const [{ url }] = (res.body as { parts: { url: string }[] }).parts;
        const sent = await fetch(url, {
          method: 'PUT',
          body: new Uint8Array(1001),
        });

        expect(sent.status).toBe(403);
      });

      it('should return 400 for a part above the last one', async () => {
        const res = await call('post', '/part-urls')
          .send({ part_numbers: [3] })
          .expect(400);

        expect(res.body).toMatchObject({ error: 'INVALID_PART_NUMBER' });
      });

      it.each([
        ['an empty list', []],
        ['more than 100 parts', Array.from({ length: 101 }, (_, i) => i + 1)],
        ['a repeated part', [1, 1]],
        ['part zero', [0]],
        ['something that is not a number', ['1']],
        ['something that is not a list', 1],
      ])('should return 400 for %s', async (_case, partNumbers) => {
        const res = await call('post', '/part-urls')
          .send({ part_numbers: partNumbers })
          .expect(400);

        expect(res.body).toMatchObject({ error: 'VALIDATION_ERROR' });
      });
    });

    describe('GET /videos/:publicName/upload', () => {
      it('should list only the parts already received', async () => {
        await sendPart(1);

        const res = await call('get', '').expect(200);

        expect(res.body).toEqual({
          part_size: 64 * MIB,
          part_count: 2,
          uploaded_parts: [1],
        });
      });

      it('should return 410 when the storage has dropped the upload', async () => {
        await abortOpenUploads(dataSource, storage);

        const res = await call('get', '').expect(410);

        expect(res.body).toMatchObject({ error: 'UPLOAD_EXPIRED' });
      });
    });

    describe('POST /videos/:publicName/upload/complete', () => {
      it('should ask to resume when a part is missing, and then complete', async () => {
        await sendPart(1);

        const refused = await call('post', '/complete').expect(409);
        expect(refused.body).toMatchObject({ error: 'UPLOAD_INCOMPLETE' });
        const progress = await call('get', '').expect(200);
        expect(progress.body).toMatchObject({ uploaded_parts: [1] });
        expect(await queue.getJobCountByTypes('waiting')).toBe(0);

        await sendPart(2);
        for (let i = 0; i < 2; i++) {
          const res = await call('post', '/complete').expect(202);
          expect(res.body).toEqual({
            public_name: publicName,
            status: 'processing',
          });
        }

        const video = await dataSource
          .getRepository(Video)
          .findOneByOrFail({ public_name: publicName });
        expect(await storage.getObjectSize(video.storage_key)).toBe(FILE_SIZE);
        expect(await queue.getJobCountByTypes('waiting')).toBe(1);
        expect((await queue.getJob(video.id))?.data).toEqual({
          videoId: video.id,
        });
      });

      it('should return 409 when the file has another size', async () => {
        await sendPart(1);
        await sendPart(2);
        // The URLs already refuse another size, so the difference is forced here.
        await dataSource
          .getRepository(Video)
          .update({ public_name: publicName }, { size_bytes: FILE_SIZE - 1 });

        const res = await call('post', '/complete').expect(409);

        expect(res.body).toMatchObject({ error: 'UPLOAD_SIZE_MISMATCH' });
        expect(await queue.getJobCountByTypes('waiting')).toBe(0);
      });

      it('should return 503 while the queue is down, and complete once it is back', async () => {
        jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
        // BullMQ prints connection errors that nobody listens to.
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await sendPart(1);
        await sendPart(2);
        const proxy = await startRedisProxy();
        const offlineApp = await createApp({
          host: '127.0.0.1',
          port: proxy.port,
        });
        try {
          await proxy.stop();

          const res = await request(offlineApp.getHttpServer())
            .post(`/videos/${publicName}/upload/complete`)
            .set('Authorization', `Bearer ${token}`)
            .expect(503);

          expect(res.body).toEqual({
            statusCode: 503,
            error: 'PROCESSING_UNAVAILABLE',
            message:
              'The file was received, but processing is temporarily unavailable. Please try again in a few minutes',
          });
          // The file has arrived, so there is nothing to send again.
          const progress = await call('get', '').expect(200);
          expect(progress.body).toMatchObject({ uploaded_parts: [1, 2] });
          await call('post', '/complete').expect(202);
        } finally {
          await offlineApp.close();
          await proxy.stop();
          jest.restoreAllMocks();
        }
      }, 20000);

      it('should free the slot of the completed video', async () => {
        const small = await startUpload({ file_size: 7 }).expect(201);
        await startUpload().expect(201);
        await startUpload().expect(409);
        publicName = (small.body as { public_name: string }).public_name;
        await sendPart(1, '7 bytes');

        await call('post', '/complete').expect(202);

        await startUpload().expect(201);
      });

      it.each([VideoStatus.READY, VideoStatus.FAILED])(
        'should return 409 when the video is %s',
        async (status) => {
          await setStatus(status);

          const res = await call('post', '/complete').expect(409);

          expect(res.body).toMatchObject({ error: 'UPLOAD_NOT_OPEN' });
          await setStatus(VideoStatus.DRAFT); // lets the cleanup find it
        },
      );

      it('should return 410 when the storage has dropped the upload', async () => {
        await abortOpenUploads(dataSource, storage);

        const res = await call('post', '/complete').expect(410);

        expect(res.body).toMatchObject({ error: 'UPLOAD_EXPIRED' });
      });

      it('should return 404 for the video of someone else', async () => {
        const otherToken = await createAccessToken('joao@example.com');

        const res = await call('post', '/complete', otherToken).expect(404);

        expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
      });

      it('should return 401 without a token', async () => {
        await request(app.getHttpServer())
          .post(`/videos/${publicName}/upload/complete`)
          .expect(401);
      });
    });

    describe('DELETE /videos/:publicName/upload', () => {
      it('should discard the upload and free the slot', async () => {
        await sendPart(1);
        await startUpload().expect(201);
        await startUpload().expect(201);
        await startUpload().expect(409);
        const { storage_key, upload_id } = await dataSource
          .getRepository(Video)
          .findOneOrFail({
            select: { id: true, storage_key: true, upload_id: true },
            where: { public_name: publicName },
          });

        await call('delete', '').expect(204);

        await call('get', '').expect(404);
        await expect(
          storage.listParts(storage_key, upload_id!),
        ).rejects.toMatchObject({ errorCode: 'UPLOAD_EXPIRED' });
        await startUpload().expect(201);
      });

      it('should remove the draft when the storage has dropped the upload', async () => {
        await abortOpenUploads(dataSource, storage);

        await call('delete', '').expect(204);

        expect(await dataSource.getRepository(Video).count()).toBe(0);
      });
    });

    describe.each([
      ['post', '/part-urls'],
      ['get', ''],
      ['delete', ''],
    ] as const)('%s /upload%s', (method, path) => {
      const body = { part_numbers: [1] };

      it('should return 404 for the video of someone else', async () => {
        const otherToken = await createAccessToken('joao@example.com');

        const res = await call(method, path, otherToken).send(body).expect(404);

        expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
        expect(await dataSource.getRepository(Video).count()).toBe(1);
      });

      it('should return 409 once the upload is completed', async () => {
        await setStatus(VideoStatus.PROCESSING);

        const res = await call(method, path).send(body).expect(409);

        expect(res.body).toMatchObject({ error: 'UPLOAD_NOT_OPEN' });
        await setStatus(VideoStatus.DRAFT); // lets the cleanup find it
      });

      it('should return 404 for a malformed name', async () => {
        const res = await request(app.getHttpServer())
          [method](`/videos/%00/upload${path}`)
          .set('Authorization', `Bearer ${token}`)
          .send(body)
          .expect(404);

        expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
      });

      it('should return 401 without a token', async () => {
        await request(app.getHttpServer())
          [method](`/videos/${publicName}/upload${path}`)
          .expect(401);
      });
    });
  });

  describe('rate limit', () => {
    it('should accept 60 calls per minute, and block the next one', async () => {
      for (let i = 0; i < 60; i++) {
        await startUpload({ mime_type: 'video/quicktime' }).expect(415);
      }

      await startUpload({ mime_type: 'video/quicktime' }).expect(429);
    });

    it('should keep the login limited to 10 calls per minute', async () => {
      const login = () =>
        request(app.getHttpServer())
          .post('/auth/login')
          .send({ email: 'nobody@example.com', password: 'password123' });
      for (let i = 0; i < 10; i++) {
        await login().expect(401);
      }

      await login().expect(429);
    });
  });
});
