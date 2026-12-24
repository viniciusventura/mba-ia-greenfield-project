import {
  InjectQueue,
  OnWorkerEvent,
  Processor,
  WorkerHost,
} from '@nestjs/bullmq';
import { Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job, Queue } from 'bullmq';
import { JOBS, QUEUES } from '../../queue/queue.constants';
import { UploadPurgeService } from './upload-purge.service';

const EVERY_HOUR = '0 * * * *';

@Processor(QUEUES.VIDEO_MAINTENANCE)
export class UploadPurgeProcessor
  extends WorkerHost
  implements OnApplicationBootstrap
{
  private readonly logger = new Logger(UploadPurgeProcessor.name);

  constructor(
    private readonly uploadPurgeService: UploadPurgeService,
    @InjectQueue(QUEUES.VIDEO_MAINTENANCE) private readonly queue: Queue,
  ) {
    super();
  }

  /** The fixed id keeps a single schedule, however many times a worker starts. */
  async onApplicationBootstrap(): Promise<void> {
    await this.queue.upsertJobScheduler(
      JOBS.PURGE_ABANDONED_UPLOADS,
      { pattern: EVERY_HOUR },
      {
        name: JOBS.PURGE_ABANDONED_UPLOADS,
        opts: { removeOnComplete: true, removeOnFail: { count: 24 } },
      },
    );
  }

  async process(): Promise<void> {
    await this.uploadPurgeService.purge();
  }

  @OnWorkerEvent('failed')
  onFailed(_job: Job | undefined, error: Error): void {
    this.logger.error('The purge failed and will run again next hour', error);
  }
}
