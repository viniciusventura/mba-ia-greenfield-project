import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { QueueModule } from '../queue/queue.module';
import { StorageModule } from '../storage/storage.module';
import { DraftRemovalService } from './draft-removal.service';
import { Video } from './entities/video.entity';
import { VideosController } from './videos.controller';
import { VideosService } from './videos.service';

@Module({
  imports: [TypeOrmModule.forFeature([Video]), StorageModule, QueueModule],
  controllers: [VideosController],
  providers: [VideosService, DraftRemovalService],
})
export class VideosModule {}
