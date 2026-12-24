import { randomUUID } from 'node:crypto';
import { getQueueToken } from '@nestjs/bullmq';
import { Test, type TestingModule } from '@nestjs/testing';
import type { Queue } from 'bullmq';
import { DataSource } from 'typeorm';
import { AppModule } from './app.module';
import { QUEUES } from './queue/queue.constants';
import { VideoQueueService } from './queue/video-queue.service';
import { StorageService } from './storage/storage.service';
import { UploadPurgeProcessor } from './videos/maintenance/upload-purge.processor';
import { VideoProcessingService } from './videos/processing/video-processing.service';
import { VideoProcessor } from './videos/processing/video.processor';
import { WorkerModule } from './worker.module';

describe('WorkerModule (integration)', () => {
  let module: TestingModule | undefined;

  async function start(root: typeof WorkerModule | typeof AppModule) {
    module = await Test.createTestingModule({ imports: [root] }).compile();
    await module.init();
    const queue = module.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), {
      strict: false,
    });
    await queue.obliterate({ force: true });
    return { module, queue };
  }

  afterEach(async () => {
    jest.restoreAllMocks();
    await module?.close();
    module = undefined;
  });

  it('should finish the current video before closing its connections', async () => {
    const { module: worker } = await start(WorkerModule);
    const storage = worker.get(StorageService, { strict: false });
    const dataSource = worker.get(DataSource);
    const events: string[] = [];
    let finish = () => {};
    const mayFinish = new Promise<void>((resolve) => (finish = resolve));
    const started = new Promise<void>((resolve) => {
      jest
        .spyOn(worker.get(VideoProcessingService, { strict: false }), 'process')
        .mockImplementation(async (videoId) => {
          resolve();
          await mayFinish;
          await storage.getObjectSize(videoId);
          await dataSource.query('SELECT 1');
          events.push('processed');
        });
    });
    await worker
      .get(VideoQueueService, { strict: false })
      .publish(randomUUID());
    await started;

    const closed = worker.close().then(() => events.push('closed'));
    // Enough for the connections to be closed, if nothing held them.
    await new Promise((resolve) => setTimeout(resolve, 500));
    finish();
    await closed;
    module = undefined;

    expect(events).toEqual(['processed', 'closed']);
  });

  it('should be the only one to consume the queues, and not the API', async () => {
    const { module: api, queue } = await start(AppModule);

    expect(() => api.get(VideoProcessor, { strict: false })).toThrow();
    expect(() => api.get(UploadPurgeProcessor, { strict: false })).toThrow();

    await queue.obliterate({ force: true });
  });
});
