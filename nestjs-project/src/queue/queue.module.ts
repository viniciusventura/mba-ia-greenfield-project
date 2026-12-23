import { BullModule } from '@nestjs/bullmq';
import { Module } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import queueConfig from '../config/queue.config';
import { QUEUES } from './queue.constants';
import { VideoQueueService } from './video-queue.service';

@Module({
  imports: [
    BullModule.forRootAsync({
      inject: [queueConfig.KEY],
      useFactory: (config: ConfigType<typeof queueConfig>) => ({
        connection: { host: config.host, port: config.port },
        prefix: config.prefix,
      }),
    }),
    BullModule.registerQueue(
      { name: QUEUES.VIDEO_PROCESSING },
      { name: QUEUES.VIDEO_MAINTENANCE },
    ),
  ],
  providers: [VideoQueueService],
  exports: [BullModule, VideoQueueService],
})
export class QueueModule {}
