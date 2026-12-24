import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import type { Job } from 'bullmq';
import { type ProcessVideoJobData, QUEUES } from '../../queue/queue.constants';
import { VideoProcessingService } from './video-processing.service';

@Processor(QUEUES.VIDEO_PROCESSING)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(private readonly processingService: VideoProcessingService) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    await this.processingService.process(job.data.videoId);
  }

  /**
   * Called after each failed attempt, and also when the queue gives up on a job
   * whose worker stopped in the middle, which `process` would never know.
   */
  @OnWorkerEvent('failed')
  async onFailed(
    job: Job<ProcessVideoJobData> | undefined,
    error: Error,
  ): Promise<void> {
    if (!job) {
      this.logger.error('A job that no longer exists failed', error);
      return;
    }
    const { videoId } = job.data;
    this.logger.error(
      `Attempt ${job.attemptsMade} to process video ${videoId} failed`,
      error,
    );
    // Only set when there will be no other attempt.
    if (job.finishedOn === undefined) {
      return;
    }
    try {
      await this.processingService.giveUp(videoId);
    } catch (failure) {
      // Nobody waits for an event, so throwing would stop the worker. The video
      // stays in `processing` without a job, and the next query publishes it.
      this.logger.error(`Could not give up on video ${videoId}`, failure);
    }
  }
}
