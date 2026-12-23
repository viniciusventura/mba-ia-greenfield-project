import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  UnsupportedVideoFormatException,
  UploadLimitReachedException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import type { StartUploadResponseDto } from './dto/start-upload-response.dto';
import type { StartUploadDto } from './dto/start-upload.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { toPublicName } from './public-name.util';
import { ACCEPTED_MIME_TYPES } from './videos.constants';

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  /** Creates the draft and opens the upload in the storage. */
  async startUpload(
    userId: string,
    dto: StartUploadDto,
  ): Promise<StartUploadResponseDto> {
    if (!ACCEPTED_MIME_TYPES.includes(dto.mime_type)) {
      throw new UnsupportedVideoFormatException();
    }
    if (dto.file_size > this.config.maxSizeBytes) {
      throw new VideoTooLargeException();
    }

    const id = randomUUID();
    const storageKey = `${id}/videos/original`;
    let uploadId: string | undefined;

    try {
      const video = await this.dataSource.transaction(async (manager) => {
        const channel = await this.lockChannel(manager, userId);
        await this.assertUploadSlot(manager, channel.id);

        uploadId = await this.storageService.createUpload(
          storageKey,
          dto.mime_type,
        );
        return manager.save(
          manager.create(Video, {
            id,
            public_name: toPublicName(id),
            channel_id: channel.id,
            title: dto.title ?? withoutExtension(dto.file_name),
            original_filename: dto.file_name,
            mime_type: dto.mime_type,
            size_bytes: dto.file_size,
            status: VideoStatus.DRAFT,
            storage_key: storageKey,
            upload_id: uploadId,
            part_size_bytes: this.config.partSizeBytes,
          }),
        );
      });

      return {
        public_name: video.public_name,
        title: video.title,
        status: video.status,
        part_size: video.part_size_bytes,
        part_count: Math.ceil(video.size_bytes / video.part_size_bytes),
      };
    } catch (error) {
      if (uploadId !== undefined) {
        await this.discardUpload(storageKey, uploadId);
      }
      throw error;
    }
  }

  /**
   * Makes simultaneous requests of the same person wait for each other, so all
   * of them see the drafts created by the previous one.
   */
  private async lockChannel(
    manager: EntityManager,
    userId: string,
  ): Promise<Channel> {
    return manager.findOneOrFail(Channel, {
      where: { user_id: userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  private async assertUploadSlot(
    manager: EntityManager,
    channelId: string,
  ): Promise<void> {
    const openUploads = await manager.countBy(Video, {
      channel_id: channelId,
      status: VideoStatus.DRAFT,
    });
    if (openUploads >= this.config.maxOpenUploads) {
      throw new UploadLimitReachedException();
    }
  }

  /** Undoes the upload of a draft that was not saved, keeping the original error. */
  private async discardUpload(key: string, uploadId: string): Promise<void> {
    try {
      await this.storageService.abortUpload(key, uploadId);
    } catch (error) {
      this.logger.error(`Could not discard the upload of ${key}`, error);
    }
  }
}

function withoutExtension(fileName: string): string {
  // Keeps names that are only an extension, such as ".mp4".
  return fileName.replace(/(?<=.)\.[^.]+$/, '').trim();
}
