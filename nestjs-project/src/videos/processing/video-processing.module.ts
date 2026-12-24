import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MediaModule } from '../../media/media.module';
import { QueueModule } from '../../queue/queue.module';
import { StorageModule } from '../../storage/storage.module';
import { Video } from '../entities/video.entity';
import { VideoProcessingService } from './video-processing.service';
import { VideoProcessor } from './video.processor';

/** Importing it starts consuming the queue, so it belongs only to the worker. */
@Module({
  imports: [
    TypeOrmModule.forFeature([Video]),
    StorageModule,
    QueueModule,
    MediaModule,
  ],
  providers: [VideoProcessingService, VideoProcessor],
})
export class VideoProcessingModule {}
