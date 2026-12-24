import { randomUUID } from 'node:crypto';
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
import { UploadExpiredException } from '../../common/exceptions/domain.exception';
import queueConfig from '../../config/queue.config';
import storageConfig from '../../config/storage.config';
import videosConfig from '../../config/videos.config';
import { JOBS, QUEUES } from '../../queue/queue.constants';
import { StorageService } from '../../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { cleanVideoStorage } from '../../test/open-uploads';
import { User } from '../../users/entities/user.entity';
import { Video, VideoFailureType, VideoStatus } from '../entities/video.entity';
import { toPublicName } from '../public-name.util';
import { UploadPurgeProcessor } from './upload-purge.processor';
import { UploadPurgeService } from './upload-purge.service';
import { VideoMaintenanceModule } from './video-maintenance.module';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

describe('Upload purge (integration)', () => {
  let module: TestingModule;
  let storage: StorageService;
  let purge: UploadPurgeService;
  let queue: Queue;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let channel: Channel;
  /** Hours since the last part of each upload; the storage knows only the present. */
  let lastPartHoursAgo: Map<string, number>;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig, storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideoMaintenanceModule,
      ],
    }).compile();
    await module.init();
    storage = module.get(StorageService, { strict: false });
    purge = module.get(UploadPurgeService, { strict: false });
    queue = module.get<Queue>(getQueueToken(QUEUES.VIDEO_MAINTENANCE), {
      strict: false,
    });
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    lastPartHoursAgo = new Map();
    const listParts = storage.listParts.bind(
      storage,
    ) as StorageService['listParts'];
    jest.spyOn(storage, 'listParts').mockImplementation(async (key, id) =>
      (await listParts(key, id)).map((part) => ({
        ...part,
        receivedAt: new Date(
          part.receivedAt.getTime() -
            (lastPartHoursAgo.get(key) ?? 0) * 60 * 60 * 1000,
        ),
      })),
    );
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
  });

  async function saveVideo(
    hoursAgo: number,
    details: Partial<Video>,
  ): Promise<Video> {
    const id = details.id ?? randomUUID();
    await videos.save({
      id,
      public_name: toPublicName(id),
      channel_id: channel.id,
      title: 'Viagem',
      original_filename: 'viagem.mp4',
      mime_type: 'video/mp4',
      size_bytes: 1000,
      storage_key: `${id}/videos/original`,
      part_size_bytes: 1000,
      ...details,
    });
    await dataSource.query(
      `UPDATE videos SET created_at = now() - make_interval(hours => $2),
         updated_at = now() - make_interval(hours => $2) WHERE id = $1`,
      [id, hoursAgo],
    );
    return videos.findOneByOrFail({ id });
  }

  /** A draft with one part already in the storage, sent at the start by default. */
  async function givenDraft(hoursAgo: number, partHoursAgo = hoursAgo) {
    const id = randomUUID();
    const key = `${id}/videos/original`;
    const uploadId = await storage.createUpload(key, 'video/mp4');
    const url = await storage.signPartUrl(key, uploadId, 1, 1000, 60);
    const sent = await fetch(url, { method: 'PUT', body: Buffer.alloc(1000) });
    expect(sent.status).toBe(200);
    lastPartHoursAgo.set(key, partHoursAgo);
    await saveVideo(hoursAgo, { id, upload_id: uploadId });
    return { id, key, uploadId };
  }

  async function givenFile(
    hoursAgo: number,
    details: Partial<Video>,
  ): Promise<Video> {
    const video = await saveVideo(hoursAgo, details);
    await storage.putObject(video.storage_key, Buffer.alloc(1000), 'video/mp4');
    return video;
  }

  it('should remove a draft of 49 hours with its parts, and keep one of 47', async () => {
    const old = await givenDraft(49);
    const recent = await givenDraft(47);

    await purge.purge();

    expect(await videos.existsBy({ id: old.id })).toBe(false);
    await expect(storage.listParts(old.key, old.uploadId)).rejects.toThrow(
      UploadExpiredException,
    );
    expect(await videos.existsBy({ id: recent.id })).toBe(true);
    expect(await storage.listParts(recent.key, recent.uploadId)).toHaveLength(
      1,
    );
  });

  it('should count from the last part, and not from the start', async () => {
    const slow = await givenDraft(200, 47);
    const stopped = await givenDraft(200, 49);

    await purge.purge();

    expect(await videos.existsBy({ id: slow.id })).toBe(true);
    expect(await storage.listParts(slow.key, slow.uploadId)).toHaveLength(1);
    expect(await videos.existsBy({ id: stopped.id })).toBe(false);
  });

  it('should remove an old draft that never received a part', async () => {
    const id = randomUUID();
    const key = `${id}/videos/original`;
    const uploadId = await storage.createUpload(key, 'video/mp4');
    await saveVideo(49, { id, upload_id: uploadId });

    await purge.purge();

    expect(await videos.existsBy({ id })).toBe(false);
  });

  it('should remove a draft whose upload the storage already dropped', async () => {
    const { id, key, uploadId } = await givenDraft(49);
    await storage.abortUpload(key, uploadId);

    await purge.purge();

    expect(await videos.existsBy({ id })).toBe(false);
  });

  it('should remove the file left by a completion that did not finish', async () => {
    const { id, key, uploadId } = await givenDraft(49);
    await storage.completeUpload(
      key,
      uploadId,
      await storage.listParts(key, uploadId),
    );

    await purge.purge();

    expect(await videos.existsBy({ id })).toBe(false);
    expect(await storage.getObjectSize(key)).toBeNull();
  });

  it('should remove the first and the third drafts when the second fails', async () => {
    const drafts = [
      await givenDraft(49),
      await givenDraft(49),
      await givenDraft(49),
    ].sort((a, b) => (a.id < b.id ? -1 : 1));
    const abortUpload = storage.abortUpload.bind(
      storage,
    ) as StorageService['abortUpload'];
    jest
      .spyOn(storage, 'abortUpload')
      .mockImplementation((key, uploadId) =>
        key === drafts[1].key
          ? Promise.reject(new Error('no storage'))
          : abortUpload(key, uploadId),
      );

    await purge.purge();

    const left = await videos.find();
    expect(left.map(({ id }) => id)).toEqual([drafts[1].id]);
  });

  it('should keep a video completed while the purge was running', async () => {
    const { id, key, uploadId } = await givenDraft(49);
    const abortUpload = storage.abortUpload.bind(
      storage,
    ) as StorageService['abortUpload'];
    jest.spyOn(storage, 'abortUpload').mockImplementation(async (...args) => {
      const parts = await storage.listParts(key, uploadId);
      await storage.completeUpload(key, uploadId, parts);
      await videos.update(id, { status: VideoStatus.PROCESSING });
      await abortUpload(...args);
    });

    await purge.purge();

    expect(await videos.existsBy({ id })).toBe(true);
    expect(await storage.getObjectSize(key)).toBe(1000);
  });

  it.each([
    ['processing', { status: VideoStatus.PROCESSING }],
    ['ready', { status: VideoStatus.READY }],
    [
      'failed because of us',
      { status: VideoStatus.FAILED, failure_type: VideoFailureType.SYSTEM },
    ],
  ])('should never touch a video that is %s', async (_case, details) => {
    const video = await givenFile(1000, details);

    await purge.purge();

    expect(await videos.findOneByOrFail({ id: video.id })).toEqual(video);
    expect(await storage.getObjectSize(video.storage_key)).toBe(1000);
  });

  it('should remove only the file of a video refused 49 hours ago, once', async () => {
    const refused = {
      status: VideoStatus.FAILED,
      failure_type: VideoFailureType.FILE,
      failure_reason: 'The file is corrupted or has no video',
    };
    const old = await givenFile(49, refused);
    const recent = await givenFile(47, refused);
    const deleteObject = jest.spyOn(storage, 'deleteObject');

    await purge.purge();
    await dataSource.query(
      `UPDATE videos SET updated_at = now() - interval '49 hours' WHERE id = $1`,
      [old.id],
    );
    await purge.purge();

    expect(deleteObject).toHaveBeenCalledTimes(1);
    expect(await storage.getObjectSize(old.storage_key)).toBeNull();
    const kept = await videos.findOneByOrFail({ id: old.id });
    expect(kept).toMatchObject(refused);
    expect(kept.file_removed_at).toBeInstanceOf(Date);
    expect(await storage.getObjectSize(recent.storage_key)).toBe(1000);
    expect(await videos.findOneByOrFail({ id: recent.id })).toEqual(recent);
  });

  it('should keep a single schedule, every hour, when the worker starts again', async () => {
    await module
      .get(UploadPurgeProcessor, { strict: false })
      .onApplicationBootstrap();

    const schedules = await queue.getJobSchedulers();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({
      key: JOBS.PURGE_ABANDONED_UPLOADS,
      pattern: '0 * * * *',
    });
    expect(await queue.getJobCountByTypes('delayed')).toBe(1);
  });

  it('should purge when the scheduled time comes', async () => {
    const { id } = await givenDraft(49);

    await queue.promoteJobs();
    while (await videos.existsBy({ id })) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const [schedule] = await queue.getJobSchedulers();
    expect(schedule.next).toBeGreaterThan(Date.now());
  });
});
