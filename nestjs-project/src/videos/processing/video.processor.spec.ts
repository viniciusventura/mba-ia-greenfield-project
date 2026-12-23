import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Job } from 'bullmq';
import type { ProcessVideoJobData } from '../../queue/queue.constants';
import { VideoProcessingService } from './video-processing.service';
import { VideoProcessor } from './video.processor';

describe('VideoProcessor', () => {
  const processingService = { process: jest.fn(), giveUp: jest.fn() };
  const failure = new Error('no storage');
  let logError: jest.SpyInstance;
  let processor: VideoProcessor;

  beforeEach(async () => {
    jest.resetAllMocks();
    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessor,
        { provide: VideoProcessingService, useValue: processingService },
      ],
    }).compile();
    processor = module.get(VideoProcessor);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function createJob(details: Partial<Job>): Job<ProcessVideoJobData> {
    return {
      data: { videoId: 'video-id' },
      ...details,
    } as Job<ProcessVideoJobData>;
  }

  it('should not give up while there are attempts left', async () => {
    await processor.onFailed(createJob({ attemptsMade: 1 }), failure);

    expect(processingService.giveUp).not.toHaveBeenCalled();
  });

  it.each([
    ['the attempts are over', 3],
    ['the queue ends a job whose worker keeps stopping', 1],
  ])('should give up when %s', async (_case, attemptsMade) => {
    const job = createJob({ attemptsMade, finishedOn: Date.now() });

    await processor.onFailed(job, failure);

    expect(processingService.giveUp).toHaveBeenCalledWith('video-id');
  });

  it('should not stop the worker when giving up fails', async () => {
    const outage = new Error('no database');
    processingService.giveUp.mockRejectedValue(outage);
    const job = createJob({ attemptsMade: 3, finishedOn: Date.now() });

    await expect(processor.onFailed(job, failure)).resolves.toBeUndefined();

    expect(logError).toHaveBeenCalledWith(
      'Could not give up on video video-id',
      outage,
    );
  });

  it('should only log when the job no longer exists', async () => {
    await processor.onFailed(undefined, failure);

    expect(logError).toHaveBeenCalledTimes(1);
    expect(processingService.giveUp).not.toHaveBeenCalled();
  });
});
