import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { QueueModule } from '../../queue/queue.module';
import { StorageModule } from '../../storage/storage.module';
import { DraftRemovalService } from '../draft-removal.service';
import { Video } from '../entities/video.entity';
import { UploadPurgeProcessor } from './upload-purge.processor';
import { UploadPurgeService } from './upload-purge.service';

/** Importing it schedules and runs the purge, so it belongs only to the worker. */
@Module({
  imports: [TypeOrmModule.forFeature([Video]), StorageModule, QueueModule],
  providers: [DraftRemovalService, UploadPurgeService, UploadPurgeProcessor],
})
export class VideoMaintenanceModule {}
