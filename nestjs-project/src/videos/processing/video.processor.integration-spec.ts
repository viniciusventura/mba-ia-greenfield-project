import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { DataSource, type Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import queueConfig from '../../config/queue.config';
import storageConfig from '../../config/storage.config';
import { QUEUES } from '../../queue/queue.constants';
import { VideoQueueService } from '../../queue/video-queue.service';
import { StorageService } from '../../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { Video, VideoFailureType, VideoStatus } from '../entities/video.entity';
import { toPublicName } from '../public-name.util';
import { VideoProcessingModule } from './video-processing.module';
import { VideoProcessingService } from './video-processing.service';

const run = promisify(execFile);

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];
const UNREACHABLE = 'http://127.0.0.1:1/video';

// Creating and reading videos takes longer on a busy machine.
jest.setTimeout(30000);

describe('VideoProcessor (integration)', () => {
  let module: TestingModule;
  let storage: StorageService;
  let processing: VideoProcessingService;
  let videoQueue: VideoQueueService;
  let queue: Queue;
  let videos: Repository<Video>;
  let dataSource: DataSource;
  let channel: Channel;
  let content: Buffer;
  let webm: Buffer;
  let ids: string[];

  beforeAll(async () => {
    const folder = await mkdtemp(join(tmpdir(), 'processing-'));
    const path = join(folder, 'video.mp4');
    await run('ffmpeg', [
      ...['-nostdin', '-v', 'error'],
      ...['-f', 'lavfi', '-i', 'testsrc=s=640x360:r=30:d=2'],
      ...['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p'],
      path,
    ]);
    content = await readFile(path);
    const webmPath = join(folder, 'video.webm');
    await run('ffmpeg', [
      ...['-nostdin', '-v', 'error', '-i', path],
      ...['-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8'],
      webmPath,
    ]);
    webm = await readFile(webmPath);
    await rm(folder, { recursive: true });

    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig, storageConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideoProcessingModule,
      ],
    }).compile();
    // Starts the worker, which consumes only the queue of the tests.
    await module.init();
    storage = module.get(StorageService, { strict: false });
    processing = module.get(VideoProcessingService, { strict: false });
    videoQueue = module.get(VideoQueueService, { strict: false });
    queue = module.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), {
      strict: false,
    });
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    ids = [];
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
    await Promise.all(
      ids.flatMap((id) => [
        storage.deleteObject(`${id}/videos/original`),
        storage.deleteObject(thumbnailKey(id)),
      ]),
    );
    await cleanAllTables(dataSource);
    await queue.obliterate({ force: true });
  });

  const thumbnailKey = (id: string) => `${id}/thumbnails/default.jpg`;

  /** A video as it is right after its upload is completed. */
  async function createVideo(file: Buffer): Promise<string> {
    const id = randomUUID();
    ids.push(id);
    const storageKey = `${id}/videos/original`;
    await storage.putObject(storageKey, file, 'video/mp4');
    await videos.save({
      id,
      public_name: toPublicName(id),
      channel_id: channel.id,
      title: 'Viagem',
      original_filename: 'viagem.mp4',
      mime_type: 'video/mp4',
      size_bytes: file.length,
      status: VideoStatus.PROCESSING,
      storage_key: storageKey,
      part_size_bytes: 1000,
    });
    return id;
  }

  /** Publishes the job and waits for its end, without the pauses between attempts. */
  async function runJob(videoId: string): Promise<void> {
    await videoQueue.publish(videoId);
    while (await videoQueue.hasPendingJob(videoId)) {
      await queue.promoteJobs();
      await sleep(50);
    }
  }

  /** The failure is recorded a moment after the job ends. */
  async function waitForFailure(videoId: string): Promise<Video> {
    for (;;) {
      const video = await videos.findOneByOrFail({ id: videoId });
      if (video.status === VideoStatus.FAILED) {
        return video;
      }
      await sleep(50);
    }
  }

  async function readObject(key: string): Promise<Buffer> {
    const response = await fetch(await storage.signInternalReadUrl(key, 60));
    expect(response.status).toBe(200);
    return Buffer.from(await response.arrayBuffer());
  }

  it('should make a valid video ready, with its data and thumbnail', async () => {
    const id = await createVideo(content);

    await runJob(id);

    const video = await videos.findOneByOrFail({ id });
    expect(video).toMatchObject({
      status: VideoStatus.READY,
      width: 640,
      height: 360,
      thumbnail_key: thumbnailKey(id),
      failure_type: null,
      failure_reason: null,
      metadata: { container: 'mp4', video_codec: 'h264', audio_codec: null },
    });
    expect(video.duration_seconds).toBeCloseTo(2, 1);
    const image = await readObject(thumbnailKey(id));
    expect(image.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });

  it('should correct the type of a WebM renamed to MP4', async () => {
    const id = await createVideo(webm);
    expect(await videos.findOneByOrFail({ id })).toMatchObject({
      mime_type: 'video/mp4',
    });

    await runJob(id);

    expect(await videos.findOneByOrFail({ id })).toMatchObject({
      status: VideoStatus.READY,
      mime_type: 'video/webm',
      metadata: { container: 'webm' },
    });
  });

  it('should blame a file that is not a video, in a single attempt', async () => {
    const process = jest.spyOn(processing, 'process');
    const id = await createVideo(Buffer.from('a text renamed to mp4'));

    await runJob(id);

    expect(process).toHaveBeenCalledTimes(1);
    expect(await videos.findOneByOrFail({ id })).toMatchObject({
      status: VideoStatus.FAILED,
      failure_type: VideoFailureType.FILE,
      failure_reason: 'The file is not a valid MP4 or WebM video',
      thumbnail_key: null,
    });
  });

  it('should give up only after the third attempt when the storage is down', async () => {
    const statuses: (VideoStatus | undefined)[] = [];
    const id = await createVideo(content);
    const sign = jest
      .spyOn(storage, 'signInternalReadUrl')
      .mockImplementation(async () => {
        statuses.push((await videos.findOneBy({ id }))?.status);
        return UNREACHABLE;
      });

    await runJob(id);

    expect(await waitForFailure(id)).toMatchObject({
      failure_type: VideoFailureType.SYSTEM,
      failure_reason: 'Processing failed due to an internal error',
    });
    expect(sign).toHaveBeenCalledTimes(3);
    expect(statuses).toEqual(Array(3).fill(VideoStatus.PROCESSING));
  });

  it('should make the video ready when the storage is back on the third attempt', async () => {
    const id = await createVideo(content);
    const sign = jest
      .spyOn(storage, 'signInternalReadUrl')
      .mockResolvedValueOnce(UNREACHABLE)
      .mockResolvedValueOnce(UNREACHABLE);

    await runJob(id);

    expect(sign).toHaveBeenCalledTimes(3);
    expect(await videos.findOneByOrFail({ id })).toMatchObject({
      status: VideoStatus.READY,
      failure_type: null,
    });
  });

  it('should leave the same result when the video is processed twice', async () => {
    const id = await createVideo(content);
    const putObject = jest.spyOn(storage, 'putObject');

    // At the same time, as when the queue delivers the same job again.
    await Promise.all([processing.process(id), processing.process(id)]);
    const first = await videos.findOneByOrFail({ id });
    await runJob(id);

    expect(first.status).toBe(VideoStatus.READY);
    expect(await videos.findOneByOrFail({ id })).toEqual(first);
    expect(new Set(putObject.mock.calls.map(([key]) => key))).toEqual(
      new Set([thumbnailKey(id)]),
    );
  });

  it('should end without error the job of a video that was removed', async () => {
    const id = randomUUID();

    await runJob(id);

    expect(await queue.getJobCountByTypes('failed')).toBe(0);
  });

  it('should leave no thumbnail when the video is removed meanwhile', async () => {
    const id = await createVideo(content);
    const putObject = storage.putObject.bind(
      storage,
    ) as StorageService['putObject'];
    jest.spyOn(storage, 'putObject').mockImplementation(async (...args) => {
      await putObject(...args);
      await videos.delete({ id });
    });

    await runJob(id);

    expect(await storage.getObjectSize(thumbnailKey(id))).toBeNull();
    expect(await queue.getJobCountByTypes('failed')).toBe(0);
  });
});
