import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Channel } from './channels/entities/channel.entity';
import databaseConfig from './config/database.config';
import { envValidationSchema } from './config/env.validation';
import queueConfig from './config/queue.config';
import storageConfig from './config/storage.config';
import videosConfig from './config/videos.config';
import { DatabaseModule } from './database/database.module';
import { User } from './users/entities/user.entity';
import { VideoMaintenanceModule } from './videos/maintenance/video-maintenance.module';
import { VideoProcessingModule } from './videos/processing/video-processing.module';

/** Consumes the queues. It shares the code of the API, but has no routes. */
@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      load: [databaseConfig, queueConfig, storageConfig, videosConfig],
      validationSchema: envValidationSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    DatabaseModule,
    // Not used here, but a video refers to its channel, and a channel to its
    // user. In the API, their own modules register them.
    TypeOrmModule.forFeature([Channel, User]),
    VideoProcessingModule,
    VideoMaintenanceModule,
  ],
})
export class WorkerModule {}
