import { getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { Global, Module } from '@nestjs/common';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { QUEUES } from '../queue/queue.constants';
import { Video } from './entities/video.entity';
import { VideosController } from './videos.controller';
import { VideosModule } from './videos.module';

@Global()
@Module({
  providers: [{ provide: DataSource, useValue: {} }],
  exports: [DataSource],
})
class FakeDatabaseModule {}

describe('VideosModule', () => {
  it('should compile with the controller and its dependencies', async () => {
    const module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [queueConfig, storageConfig, videosConfig],
        }),
        FakeDatabaseModule,
        VideosModule,
      ],
    })
      .overrideProvider(getRepositoryToken(Video))
      .useValue({})
      // Real queues open a connection as soon as they are created.
      .overrideProvider(getQueueToken(QUEUES.VIDEO_PROCESSING))
      .useValue({})
      .overrideProvider(getQueueToken(QUEUES.VIDEO_MAINTENANCE))
      .useValue({})
      .compile();

    expect(module.get(VideosController)).toBeInstanceOf(VideosController);
  });
});
