import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getQueueToken } from '@nestjs/bullmq';
import { type INestApplication, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import request from 'supertest';
import type { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { QUEUES } from '../src/queue/queue.constants';
import { StorageService } from '../src/storage/storage.service';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { cleanVideoStorage } from '../src/test/open-uploads';
import { UsersService } from '../src/users/users.service';
import type { VideoResponseDto } from '../src/videos/dto/video-response.dto';
import { VideoStatus } from '../src/videos/entities/video.entity';
import { WorkerModule } from '../src/worker.module';
import { createApp } from './create-app';

const run = promisify(execFile);
// The smallest the storage accepts, so a small video still has several parts.
const PART_SIZE = 5 * 1024 * 1024;

jest.setTimeout(60_000);

describe('Video flow (e2e)', () => {
  const configuredPartSize = process.env.VIDEO_PART_SIZE_BYTES;
  let app: INestApplication<App>;
  let worker: TestingModule;
  let dataSource: DataSource;
  let storage: StorageService;
  let queue: Queue;
  let token: string;
  let file: Buffer;

  beforeAll(async () => {
    process.env.VIDEO_PART_SIZE_BYTES = String(PART_SIZE);
    file = await generateVideo();
    app = await createApp();
    dataSource = app.get(DataSource);
    storage = app.get(StorageService, { strict: false });
    queue = app.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), {
      strict: false,
    });
    await queue.obliterate({ force: true });
    await cleanAllTables(dataSource);

    // The same module as the worker container, on the queue of the tests.
    worker = await Test.createTestingModule({
      imports: [WorkerModule],
    }).compile();
    await worker.init();

    const user = await app
      .get(UsersService, { strict: false })
      .createUserWithChannel('maria@example.com', 'hashed');
    token = await app
      .get(JwtService, { strict: false })
      .signAsync({ sub: user.id, email: user.email });
  });

  afterAll(async () => {
    await worker?.close();
    await cleanVideoStorage(dataSource, storage);
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
    await app.close();
    if (configuredPartSize === undefined) {
      delete process.env.VIDEO_PART_SIZE_BYTES;
    } else {
      process.env.VIDEO_PART_SIZE_BYTES = configuredPartSize;
    }
  });

  /** Noise barely compresses, so a short video is large enough. */
  async function generateVideo(): Promise<Buffer> {
    const folder = await mkdtemp(join(tmpdir(), 'flow-'));
    try {
      const path = join(folder, 'video.mp4');
      await run('ffmpeg', [
        ...['-nostdin', '-v', 'error', '-f', 'lavfi'],
        ...['-i', 'testsrc=s=640x360:r=30:d=4,noise=alls=60:allf=t'],
        ...['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '12'],
        ...['-pix_fmt', 'yuv420p', path],
      ]);
      return await readFile(path);
    } finally {
      await rm(folder, { recursive: true });
    }
  }

  async function call<T>(
    method: 'get' | 'post',
    path: string,
    status: number,
    body?: object,
  ): Promise<T> {
    const res = await request(app.getHttpServer())
      [method](path)
      .set('Authorization', `Bearer ${token}`)
      .send(body)
      .expect(status);
    return res.body as T;
  }

  async function sendParts(
    publicName: string,
    partNumbers: number[],
  ): Promise<void> {
    const { parts } = await call<{
      parts: { part_number: number; url: string }[];
    }>('post', `/videos/${publicName}/upload/part-urls`, 200, {
      part_numbers: partNumbers,
    });
    for (const { part_number, url } of parts) {
      const start = (part_number - 1) * PART_SIZE;
      const response = await fetch(url, {
        method: 'PUT',
        body: new Uint8Array(file.subarray(start, start + PART_SIZE)),
      });
      expect(response.status).toBe(200);
    }
  }

  async function waitForProcessing(
    publicName: string,
  ): Promise<VideoResponseDto> {
    for (;;) {
      const video = await call<VideoResponseDto>(
        'get',
        `/videos/${publicName}`,
        200,
      );
      if (video.status !== VideoStatus.PROCESSING) {
        return video;
      }
      // Slow enough for the limit of 60 calls per minute.
      await new Promise((resolve) => setTimeout(resolve, 1100));
    }
  }

  async function download(url: string, headers = {}): Promise<Buffer> {
    const response = await fetch(url, { headers });
    expect(response.ok).toBe(true);
    return Buffer.from(await response.arrayBuffer());
  }

  it('should take a video from the first part to the download, even interrupted', async () => {
    // Start
    const started = await call<{
      public_name: string;
      status: string;
      part_size: number;
      part_count: number;
    }>('post', '/videos', 201, {
      file_name: 'viagem praia.mp4',
      file_size: file.length,
      mime_type: 'video/mp4',
    });
    const { public_name: publicName, part_count: partCount } = started;
    expect(started.status).toBe('draft');
    expect(started.part_size).toBe(PART_SIZE);
    expect(partCount).toBe(Math.ceil(file.length / PART_SIZE));
    expect(partCount).toBeGreaterThanOrEqual(3);

    // Interrupted after two parts, one of them out of order
    await sendParts(publicName, [partCount, 1]);
    await call('post', `/videos/${publicName}/upload/complete`, 409);

    // Resumed: the API tells what has arrived, and only the rest is sent
    const progress = await call<{ uploaded_parts: number[] }>(
      'get',
      `/videos/${publicName}/upload`,
      200,
    );
    expect(progress.uploaded_parts).toEqual([1, partCount]);
    const missing = Array.from(
      { length: partCount },
      (_, index) => index + 1,
    ).filter((part) => !progress.uploaded_parts.includes(part));
    await sendParts(publicName, missing);

    // Completed and processed by the worker
    const completed = await call<{ status: string }>(
      'post',
      `/videos/${publicName}/upload/complete`,
      202,
    );
    expect(completed.status).toBe('processing');
    const video = await waitForProcessing(publicName);
    expect(video).toMatchObject({
      public_name: publicName,
      title: 'viagem praia',
      status: 'ready',
      mime_type: 'video/mp4',
      size_bytes: file.length,
      duration_seconds: 4,
      width: 640,
      height: 360,
      metadata: { container: 'mp4', video_codec: 'h264', frame_rate: 30 },
      failure: null,
    });
    const thumbnail = await download(video.thumbnail_url!);
    expect(thumbnail.subarray(0, 3).toString('hex')).toBe('ffd8ff'); // JPEG

    // Watched from the middle
    const stream = await call<{ url: string }>(
      'get',
      `/videos/${publicName}/stream-url`,
      200,
    );
    const middle = Math.floor(file.length / 2);
    const stretch = await download(stream.url, {
      Range: `bytes=${middle}-${middle + 999}`,
    });
    expect(stretch.equals(file.subarray(middle, middle + 1000))).toBe(true);

    // Downloaded
    const { url } = await call<{ url: string }>(
      'get',
      `/videos/${publicName}/download-url`,
      200,
    );
    const downloaded = await download(url);
    expect(downloaded.equals(file)).toBe(true);
  });

  it('should make a video ready after a failure of ours, without sending it again', async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    const { public_name: publicName, part_count: partCount } = await call<{
      public_name: string;
      part_count: number;
    }>('post', '/videos', 201, {
      file_name: 'viagem.mp4',
      file_size: file.length,
      mime_type: 'video/mp4',
    });
    await sendParts(
      publicName,
      Array.from({ length: partCount }, (_, index) => index + 1),
    );
    // The worker cannot reach the storage in any of its attempts.
    const outage = jest
      .spyOn(
        worker.get(StorageService, { strict: false }),
        'signInternalReadUrl',
      )
      .mockResolvedValue('http://127.0.0.1:1/video');

    await call('post', `/videos/${publicName}/upload/complete`, 202);
    // Without the pauses between the attempts.
    const hurry = setInterval(() => void queue.promoteJobs(), 100);
    const failed = await waitForProcessing(publicName);
    clearInterval(hurry);

    expect(outage).toHaveBeenCalledTimes(3);
    expect(failed).toMatchObject({
      status: 'failed',
      failure: {
        reason: 'Processing failed due to an internal error',
        can_retry: true,
      },
    });

    outage.mockRestore();
    await call('post', `/videos/${publicName}/retry`, 202);

    expect(await waitForProcessing(publicName)).toMatchObject({
      status: 'ready',
      failure: null,
    });
    jest.restoreAllMocks();
  });
});
