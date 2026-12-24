import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import queueConfig from '../config/queue.config';
import { QUEUES } from './queue.constants';
import { QueueModule } from './queue.module';
import { VideoQueueService } from './video-queue.service';

describe('QueueModule', () => {
  it('should compile with both queues and VideoQueueService', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [queueConfig] }),
        QueueModule,
      ],
    })
      // Real queues open a connection as soon as they are created.
      .overrideProvider(getQueueToken(QUEUES.VIDEO_PROCESSING))
      .useValue({})
      .overrideProvider(getQueueToken(QUEUES.VIDEO_MAINTENANCE))
      .useValue({})
      .compile();

    expect(module.get(VideoQueueService)).toBeInstanceOf(VideoQueueService);
  });
});
