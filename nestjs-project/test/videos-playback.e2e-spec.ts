import { randomBytes, randomUUID } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { Channel } from '../src/channels/entities/channel.entity';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { UsersService } from '../src/users/users.service';
import { Video, VideoStatus } from '../src/videos/entities/video.entity';
import { toPublicName } from '../src/videos/public-name.util';
import { createApp } from './create-app';

const ROUTES = ['stream-url', 'download-url'];
const HOUR_MS = 60 * 60 * 1000;

describe('Video playback (e2e)', () => {
  const content = randomBytes(5000);
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let storage: StorageService;
  let userId: string;
  let token: string;
  let video: Video;

  beforeAll(async () => {
    app = await createApp();
    dataSource = app.get(DataSource);
    storage = app.get(StorageService, { strict: false });
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    ({ userId, token } = await createUser('maria@example.com'));
    video = await givenVideo();
    await storage.putObject(video.storage_key, content, 'video/mp4');
  });

  afterEach(async () => {
    await storage.deleteObject(video.storage_key);
    await cleanAllTables(dataSource);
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

  async function givenVideo(): Promise<Video> {
    const id = randomUUID();
    const channel = await dataSource
      .getRepository(Channel)
      .findOneByOrFail({ user_id: userId });
    return dataSource.getRepository(Video).save({
      id,
      public_name: toPublicName(id),
      channel_id: channel.id,
      title: 'Férias na praia',
      original_filename: 'Férias na praia.mp4',
      // As the worker leaves a WebM that was sent as an MP4.
      mime_type: 'video/webm',
      size_bytes: content.length,
      part_size_bytes: content.length,
      storage_key: `${id}/videos/original`,
      status: VideoStatus.READY,
    });
  }

  function get(route: string, accessToken = token): request.Test {
    return request(app.getHttpServer())
      .get(`/videos/${video.public_name}/${route}`)
      .set('Authorization', `Bearer ${accessToken}`);
  }

  async function getUrl(route: string): Promise<string> {
    const res = await get(route).expect(200);
    return (res.body as { url: string }).url;
  }

  it('should watch only the requested stretch, with the real type', async () => {
    const url = await getUrl('stream-url');

    const response = await fetch(url, {
      headers: { Range: 'bytes=1000-1999' },
    });

    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 1000-1999/5000');
    expect(response.headers.get('content-type')).toBe('video/webm');
    expect(response.headers.get('content-disposition')).toBeNull();
    const stretch = Buffer.from(await response.arrayBuffer());
    expect(stretch.equals(content.subarray(1000, 2000))).toBe(true);
  });

  it('should download the same file, with the original name', async () => {
    const url = await getUrl('download-url');

    const response = await fetch(url);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe(
      `attachment; filename="Ferias na praia.mp4"; filename*=UTF-8''F%C3%A9rias%20na%20praia.mp4`,
    );
    const file = Buffer.from(await response.arrayBuffer());
    expect(file.equals(content)).toBe(true);
  });

  describe.each(ROUTES)('GET /videos/:publicName/%s', (route) => {
    it('should tell that the URL lasts 48 hours', async () => {
      const before = Date.now();

      const res = await get(route).expect(200);

      const body = res.body as { url: string; expires_at: string };
      expect(Object.keys(body).sort()).toEqual(['expires_at', 'url']);
      const expiresIn = Date.parse(body.expires_at) - before;
      expect(expiresIn).toBeGreaterThanOrEqual(48 * HOUR_MS);
      expect(expiresIn).toBeLessThan(48 * HOUR_MS + 10_000);
      expect(new URL(body.url).searchParams.get('X-Amz-Expires')).toBe(
        String(48 * 60 * 60),
      );
    });

    it('should give a URL that cannot be changed', async () => {
      const url = new URL(await getUrl(route));
      const signature = url.searchParams.get('X-Amz-Signature')!;
      const changed = signature.replace(/.$/, (last) =>
        last === '0' ? '1' : '0',
      );
      url.searchParams.set('X-Amz-Signature', changed);

      const response = await fetch(url);

      expect(response.status).toBe(403);
    });

    it.each([VideoStatus.DRAFT, VideoStatus.PROCESSING, VideoStatus.FAILED])(
      'should return 409 when the video is %s',
      async (status) => {
        await dataSource.getRepository(Video).update(video.id, { status });

        const res = await get(route).expect(409);

        expect(res.body).toMatchObject({ error: 'VIDEO_NOT_READY' });
      },
    );

    it('should return 404 for the video of someone else', async () => {
      const other = await createUser('joao@example.com');

      const res = await get(route, other.token).expect(404);

      expect(res.body).toMatchObject({ error: 'VIDEO_NOT_FOUND' });
    });

    it('should return 401 without a token', async () => {
      await request(app.getHttpServer())
        .get(`/videos/${video.public_name}/${route}`)
        .expect(401);
    });
  });
});
