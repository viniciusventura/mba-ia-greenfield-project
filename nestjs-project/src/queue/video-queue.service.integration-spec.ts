import { randomUUID } from 'node:crypto';
import { type AddressInfo, connect, createServer, type Socket } from 'node:net';
import { getQueueToken } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { Queue, UnrecoverableError, Worker } from 'bullmq';
import queueConfig from '../config/queue.config';
import {
  JOBS,
  type ProcessVideoJobData,
  QUEUE_TIMEOUT_MS,
  QUEUES,
} from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';

type VideoQueue = Queue<ProcessVideoJobData>;

const { host, port, prefix } = queueConfig();

async function createModule(
  overrides: { host?: string; port?: number } = {},
): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, load: [queueConfig] }),
      QueueModule,
    ],
  })
    .overrideProvider(queueConfig.KEY)
    .useValue({ ...queueConfig(), ...overrides })
    .compile();
}

describe('VideoQueueService (integration)', () => {
  let module: TestingModule;
  let service: VideoQueueService;
  let queue: VideoQueue;
  let videoId: string;

  beforeAll(async () => {
    module = await createModule();
    service = module.get(VideoQueueService);
    queue = module.get<VideoQueue>(getQueueToken(QUEUES.VIDEO_PROCESSING));
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await queue.obliterate({ force: true });
    videoId = randomUUID();
  });

  /** Runs the next job with a worker of the tests and waits for its outcome. */
  async function runNextJob(process: () => Promise<void>): Promise<void> {
    const worker = new Worker<ProcessVideoJobData>(queue.name, process, {
      connection: { host, port },
      prefix,
    });
    try {
      await new Promise<void>((resolve) => {
        worker.once('completed', () => resolve());
        worker.once('failed', () => resolve());
      });
    } finally {
      await worker.close();
    }
  }

  it('should publish a job identified by the video, with 3 attempts', async () => {
    await service.publish(videoId);

    const job = await queue.getJob(videoId);
    expect(job).toMatchObject({
      name: JOBS.PROCESS_VIDEO,
      data: { videoId },
      opts: { attempts: 3, backoff: { type: 'exponential' } },
    });
    expect(await service.hasPendingJob(videoId)).toBe(true);
  });

  it('should keep a single job when the same video is published twice', async () => {
    await service.publish(videoId);
    await service.publish(videoId);

    expect(await queue.getJobCountByTypes('waiting')).toBe(1);
  });

  it('should not touch a job that is already running', async () => {
    await service.publish(videoId);

    await runNextJob(async () => {
      await service.publish(videoId);
      expect(await service.hasPendingJob(videoId)).toBe(true);
      expect(await queue.getJobCountByTypes('waiting')).toBe(0);
    });

    expect(await queue.getJobCountByTypes('failed')).toBe(0);
  });

  it('should accept the video again after its job succeeds', async () => {
    await service.publish(videoId);
    await runNextJob(async () => {});
    expect(await service.hasPendingJob(videoId)).toBe(false);

    await service.publish(videoId);

    expect(await service.hasPendingJob(videoId)).toBe(true);
  });

  it('should accept the video again after its job fails', async () => {
    await service.publish(videoId);
    await runNextJob(() => Promise.reject(new UnrecoverableError('broken')));
    expect(await (await queue.getJob(videoId))?.getState()).toBe('failed');
    expect(await service.hasPendingJob(videoId)).toBe(false);

    await service.publish(videoId);

    expect(await service.hasPendingJob(videoId)).toBe(true);
    expect(await queue.getJobCountByTypes('failed')).toBe(0);
  });

  it('should report no pending job for a video never published', async () => {
    expect(await service.hasPendingJob(videoId)).toBe(false);
  });

  it('should not show jobs of the tests in the application queue', async () => {
    await service.publish(videoId);
    const applicationQueue = new Queue(queue.name, {
      connection: { host, port },
      prefix: 'streamtube',
      skipMetasUpdate: true,
    });

    const job = await applicationQueue.getJob(videoId);

    expect(prefix).not.toBe('streamtube');
    expect(job).toBeUndefined();
    await applicationQueue.close();
  });

  describe('when Redis is down', () => {
    const LIMIT_MS = QUEUE_TIMEOUT_MS + 1000;

    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      // BullMQ prints connection errors that nobody listens to.
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    async function expectUnavailable(
      operation: () => Promise<unknown>,
    ): Promise<void> {
      const startedAt = Date.now();
      await expect(operation()).rejects.toMatchObject({
        errorCode: 'PROCESSING_UNAVAILABLE',
        httpStatus: 503,
      });
      expect(Date.now() - startedAt).toBeLessThan(LIMIT_MS);
    }

    it('should fail in a few seconds if it was never reachable', async () => {
      const offline = await createModule({ host: '127.0.0.1', port: 1 });

      await expectUnavailable(() =>
        offline.get(VideoQueueService).publish(videoId),
      );

      await offline.close();
    });

    it('should fail if it goes down later, recover, and leave no late job', async () => {
      const proxy = await startRedisProxy();
      const proxied = await createModule({
        host: '127.0.0.1',
        port: proxy.port,
      });
      const proxiedService = proxied.get(VideoQueueService);
      expect(await proxiedService.hasPendingJob(videoId)).toBe(false);

      await proxy.stop();
      await expectUnavailable(() => proxiedService.publish(videoId));
      await expectUnavailable(() => proxiedService.hasPendingJob(videoId));

      await proxy.start();
      const client = await proxied.get<VideoQueue>(
        getQueueToken(QUEUES.VIDEO_PROCESSING),
      ).backend.client;
      while (client.status !== 'ready') {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(await queue.getJob(videoId)).toBeUndefined();
      await proxiedService.publish(videoId);
      expect(await service.hasPendingJob(videoId)).toBe(true);

      await proxied.close();
      await proxy.stop();
    }, 20000);
  });
});

/** Forwards to the real Redis, and can be taken down without affecting it. */
async function startRedisProxy(): Promise<{
  port: number;
  start: () => Promise<void>;
  stop: () => Promise<void>;
}> {
  const sockets = new Set<Socket>();
  const server = createServer((inbound) => {
    const outbound = connect(port, host);
    for (const socket of [inbound, outbound]) {
      sockets.add(socket);
      socket.on('error', () => socket.destroy());
      socket.on('close', () => {
        sockets.delete(socket);
        inbound.destroy();
        outbound.destroy();
      });
    }
    inbound.pipe(outbound).pipe(inbound);
  });
  const listen = (listenPort: number) =>
    new Promise<void>((resolve) =>
      server.listen(listenPort, '127.0.0.1', resolve),
    );

  await listen(0);
  const proxyPort = (server.address() as AddressInfo).port;
  return {
    port: proxyPort,
    start: () => listen(proxyPort),
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        sockets.forEach((socket) => socket.destroy());
      }),
  };
}
