import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Job, JobsOptions, Queue } from 'bullmq';
import { ProcessingUnavailableException } from '../common/exceptions/domain.exception';
import {
  JOBS,
  type ProcessVideoJobData,
  QUEUE_TIMEOUT_MS,
  QUEUES,
} from './queue.constants';

const JOB_OPTIONS: JobsOptions = {
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 },
  // The result lives in the database; failed jobs stay for a while to be inspected.
  removeOnComplete: true,
  removeOnFail: { age: 7 * 24 * 60 * 60 },
};

@Injectable()
export class VideoQueueService {
  private readonly logger = new Logger(VideoQueueService.name);

  constructor(
    @InjectQueue(QUEUES.VIDEO_PROCESSING)
    private readonly queue: Queue<ProcessVideoJobData>,
  ) {}

  /** Asks for a video to be processed. Does nothing if it is already waiting or running. */
  async publish(videoId: string): Promise<void> {
    await this.run(async (signal) => {
      const existing = await this.queue.getJob(videoId);
      if (existing) {
        if (await isPending(existing)) {
          return;
        }
        // BullMQ ignores a new job while a finished one holds the same id.
        signal.throwIfAborted();
        try {
          await existing.remove();
        } catch (error) {
          // Another call may have published it meanwhile, and it is already
          // running: BullMQ refuses to remove a job in use.
          const current = await this.queue.getJob(videoId);
          if (current && (await isPending(current))) {
            return;
          }
          throw error;
        }
      }
      signal.throwIfAborted();
      await this.queue.add(
        JOBS.PROCESS_VIDEO,
        { videoId },
        { ...JOB_OPTIONS, jobId: videoId },
      );
    });
  }

  /** Whether the video has a job waiting or running. */
  async hasPendingJob(videoId: string): Promise<boolean> {
    return this.run(async () => {
      const job = await this.queue.getJob(videoId);
      return job !== undefined && (await isPending(job));
    });
  }

  /**
   * Without Redis, BullMQ waits forever. A worker should wait, but a request
   * should not, so the limit is applied here and not in the shared connection.
   *
   * Commands held during an outage run on reconnection. The operation checks the
   * signal before writing, so it does not go on after the caller got the error.
   * Only a write already sent when the connection drops may still take effect.
   */
  private async run<T>(
    operation: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const { signal } = controller;
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason as Error));
    });
    const timer = setTimeout(
      () =>
        controller.abort(
          new Error(`No answer from Redis in ${QUEUE_TIMEOUT_MS}ms`),
        ),
      QUEUE_TIMEOUT_MS,
    );

    const attempt = async (): Promise<T> => {
      const client = await this.queue.backend.client;
      if (client.status !== 'ready') {
        throw new Error('Redis is not connected');
      }
      return operation(signal);
    };

    try {
      return await Promise.race([attempt(), aborted]);
    } catch (error) {
      this.logger.error('Processing queue is unavailable', error);
      throw new ProcessingUnavailableException();
    } finally {
      clearTimeout(timer);
    }
  }
}

async function isPending(job: Job): Promise<boolean> {
  const state = await job.getState();
  return state !== 'completed' && state !== 'failed' && state !== 'unknown';
}
