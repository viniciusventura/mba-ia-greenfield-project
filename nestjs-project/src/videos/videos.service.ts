import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { DataSource, type EntityManager } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  InvalidPartNumberException,
  UnsupportedVideoFormatException,
  UploadExpiredException,
  UploadLimitReachedException,
  UploadNotOpenException,
  VideoNotFoundException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import type { StartUploadResponseDto } from './dto/start-upload-response.dto';
import type { StartUploadDto } from './dto/start-upload.dto';
import type { SignPartsResponseDto } from './dto/sign-parts-response.dto';
import type { UploadProgressResponseDto } from './dto/upload-progress-response.dto';
import { Video, VideoStatus } from './entities/video.entity';
import { toPublicName } from './public-name.util';
import { ACCEPTED_MIME_TYPES } from './videos.constants';

type OpenUpload = Video & { upload_id: string };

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
        part_count: partCount(video),
      };
    } catch (error) {
      if (uploadId !== undefined) {
        await this.discardUpload(storageKey, uploadId);
      }
      throw error;
    }
  }

  /** Signs the URLs the client uses to send the parts straight to the storage. */
  async signParts(
    userId: string,
    publicName: string,
    partNumbers: number[],
  ): Promise<SignPartsResponseDto> {
    const video = await this.findOpenUpload(userId, publicName);
    const lastPart = partCount(video);
    if (partNumbers.some((partNumber) => partNumber > lastPart)) {
      throw new InvalidPartNumberException();
    }

    const expiresIn = this.config.partUrlExpirationSeconds;
    const expiresAt = new Date(Date.now() + expiresIn * 1000);
    const parts = await Promise.all(
      partNumbers.map(async (partNumber) => ({
        part_number: partNumber,
        url: await this.storageService.signPartUrl(
          video.storage_key,
          video.upload_id,
          partNumber,
          expiresIn,
        ),
      })),
    );
    return { parts, expires_at: expiresAt.toISOString() };
  }

  /** Tells which parts have arrived, so the client can send only the others. */
  async getUploadProgress(
    userId: string,
    publicName: string,
  ): Promise<UploadProgressResponseDto> {
    const video = await this.findOpenUpload(userId, publicName);
    const parts = await this.storageService.listParts(
      video.storage_key,
      video.upload_id,
    );
    return {
      part_size: video.part_size_bytes,
      part_count: partCount(video),
      uploaded_parts: parts.map((part) => part.partNumber),
    };
  }

  /** Discards the parts already sent and removes the draft. */
  async cancelUpload(userId: string, publicName: string): Promise<void> {
    const video = await this.findOpenUpload(userId, publicName);
    try {
      await this.storageService.abortUpload(video.storage_key, video.upload_id);
    } catch (error) {
      if (!(error instanceof UploadExpiredException)) {
        throw error;
      }
      // Already gone from the storage: either discarded, or joined by a
      // completion that did not finish. The draft must not keep the slot.
      await this.storageService.deleteObject(video.storage_key);
    }
    await this.dataSource
      .getRepository(Video)
      .delete({ id: video.id, status: VideoStatus.DRAFT });
  }

  private async findOpenUpload(
    userId: string,
    publicName: string,
  ): Promise<OpenUpload> {
    const video = await this.findOwnVideo(userId, publicName);
    if (video.status !== VideoStatus.DRAFT || video.upload_id === null) {
      throw new UploadNotOpenException();
    }
    return video as OpenUpload;
  }

  /** A video of someone else is reported as not found, so its existence is not revealed. */
  private async findOwnVideo(
    userId: string,
    publicName: string,
  ): Promise<Video> {
    const video = await this.dataSource
      .getRepository(Video)
      .createQueryBuilder('video')
      .addSelect('video.upload_id')
      .innerJoin('video.channel', 'channel')
      .where('video.public_name = :publicName', { publicName })
      .andWhere('channel.user_id = :userId', { userId })
      .getOne();
    if (!video) {
      throw new VideoNotFoundException();
    }
    return video;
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

function partCount(video: Video): number {
  return Math.ceil(video.size_bytes / video.part_size_bytes);
}

function withoutExtension(fileName: string): string {
  // Keeps names that are only an extension, such as ".mp4".
  return fileName.replace(/(?<=.)\.[^.]+$/, '').trim();
}
