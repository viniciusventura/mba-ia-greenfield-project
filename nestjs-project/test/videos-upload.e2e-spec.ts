import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { abortOpenUploads } from '../src/test/open-uploads';
import { UsersService } from '../src/users/users.service';
import { Video } from '../src/videos/entities/video.entity';

const MIB = 1024 * 1024;
const TEN_GIB = 10 * 1024 * MIB;

describe('Video upload (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let throttlerStorage: ThrottlerStorageService;
  let token: string;

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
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
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    storage = moduleFixture.get(StorageService, { strict: false });
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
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
    await abortOpenUploads(dataSource, storage);
    await cleanAllTables(dataSource);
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
