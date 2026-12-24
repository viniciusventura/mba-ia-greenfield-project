import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, type EntityManager, Repository } from 'typeorm';
import { Channel } from '../channels/entities/channel.entity';
import {
  InvalidPartNumberException,
  ProcessingUnavailableException,
  UnsupportedVideoFormatException,
  UploadExpiredException,
  UploadIncompleteException,
  UploadLimitReachedException,
  UploadNotOpenException,
  UploadSizeMismatchException,
  VideoNotFailedException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoNotRetryableException,
  VideoTooLargeException,
} from '../common/exceptions/domain.exception';
import videosConfig from '../config/videos.config';
import { VideoQueueService } from '../queue/video-queue.service';
import { StorageService, type UploadedPart } from '../storage/storage.service';
import { DraftRemovalService } from './draft-removal.service';
import type { PlaybackUrlResponseDto } from './dto/playback-url-response.dto';
import type { VideoProcessingResponseDto } from './dto/video-processing-response.dto';
import type { StartUploadResponseDto } from './dto/start-upload-response.dto';
import type { StartUploadDto } from './dto/start-upload.dto';
import type { SignPartsResponseDto } from './dto/sign-parts-response.dto';
import type { UploadProgressResponseDto } from './dto/upload-progress-response.dto';
import type { VideoResponseDto } from './dto/video-response.dto';
import { Video, VideoFailureType, VideoStatus } from './entities/video.entity';
import { isPublicName, toPublicName } from './public-name.util';
import { ACCEPTED_MIME_TYPES } from './videos.constants';

type OpenUpload = Video & { upload_id: string };

type PreviousState = Partial<
  Pick<Video, 'status' | 'upload_id' | 'failure_type' | 'failure_reason'>
>;

@Injectable()
export class VideosService {
  private readonly logger = new Logger(VideosService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
    private readonly videoQueueService: VideoQueueService,
    private readonly draftRemovalService: DraftRemovalService,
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
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }

    const id = randomUUID();
    const storageKey = `${id}/videos/original`;
    // Before the transaction, so a slow storage never holds the database.
    const uploadId = await this.storageService.createUpload(
      storageKey,
      dto.mime_type,
    );

    try {
      const video = await this.dataSource.transaction(async (manager) => {
        const channel = await this.lockChannel(manager, userId);
        await this.assertUploadSlot(manager, channel.id);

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
      await this.discardUpload(storageKey, uploadId);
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
          partSize(video, partNumber),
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
    return {
      part_size: video.part_size_bytes,
      part_count: partCount(video),
      uploaded_parts: await this.findUploadedParts(video),
    };
  }

  /**
   * Joins the parts and asks for the video to be processed. Safe to repeat: each
   * call goes on from where the previous one stopped, with a single job.
   */
  async completeUpload(
    userId: string,
    publicName: string,
  ): Promise<VideoProcessingResponseDto> {
    const video = await this.findOwnVideo(userId, publicName);

    if (video.status === VideoStatus.PROCESSING) {
      await this.videoQueueService.publish(video.id);
    } else {
      assertOpenUpload(video);
      await this.joinParts(video);
      if (!(await this.markAsProcessing(video))) {
        return this.completeAfterChange(userId, publicName, video.storage_key);
      }
      // Without a job, back to draft, so the completion can be repeated.
      await this.publishOrRestore(video.id, {
        status: VideoStatus.DRAFT,
        upload_id: video.upload_id,
      });
    }
    return { public_name: video.public_name, status: VideoStatus.PROCESSING };
  }

  /** Processes again a video that failed because of us; the file is already here. */
  async retryProcessing(
    userId: string,
    publicName: string,
  ): Promise<VideoProcessingResponseDto> {
    const video = await this.findOwnVideo(userId, publicName);
    if (video.status !== VideoStatus.FAILED) {
      throw new VideoNotFailedException();
    }
    if (video.failure_type !== VideoFailureType.SYSTEM) {
      throw new VideoNotRetryableException();
    }

    const { affected } = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.FAILED },
      {
        status: VideoStatus.PROCESSING,
        failure_type: null,
        failure_reason: null,
      },
    );
    if (!affected) {
      // Another call got here first.
      throw new VideoNotFailedException();
    }
    await this.publishOrRestore(video.id, {
      status: VideoStatus.FAILED,
      failure_type: video.failure_type,
      failure_reason: video.failure_reason,
    });
    return { public_name: video.public_name, status: VideoStatus.PROCESSING };
  }

  /** Discards the parts already sent and removes the draft. */
  async cancelUpload(userId: string, publicName: string): Promise<void> {
    const video = await this.findOpenUpload(userId, publicName);
    if (!(await this.draftRemovalService.remove(video))) {
      // Another call cancelled it, which this search reports, or completed it.
      await this.findOwnVideo(userId, publicName);
      throw new UploadNotOpenException();
    }
  }

  /** Tells the status and the data of the video, as far as they are known. */
  async getVideo(
    userId: string,
    publicName: string,
  ): Promise<VideoResponseDto> {
    const video = await this.findOwnVideo(userId, publicName);
    if (video.status === VideoStatus.PROCESSING) {
      await this.recoverLostJob(video.id);
    }
    return {
      public_name: video.public_name,
      title: video.title,
      status: video.status,
      mime_type: video.mime_type,
      size_bytes: video.size_bytes,
      duration_seconds: video.duration_seconds,
      width: video.width,
      height: video.height,
      metadata: video.metadata,
      thumbnail_url: await this.signThumbnail(video),
      failure: failureOf(video),
      created_at: video.created_at.toISOString(),
    };
  }

  /**
   * The API may stop after changing the status and before publishing the job.
   * Without the queue the answer is still right, so the next call tries again.
   */
  private async recoverLostJob(videoId: string): Promise<void> {
    try {
      if (await this.videoQueueService.hasPendingJob(videoId)) {
        return;
      }
      await this.videoQueueService.publish(videoId);
      this.logger.warn(`Video ${videoId} had no job and was published again`);
    } catch (error) {
      if (!(error instanceof ProcessingUnavailableException)) {
        throw error;
      }
      // The queue service has already logged the cause.
      this.logger.warn(`Could not check the job of video ${videoId}`);
    }
  }

  private async signThumbnail(video: Video): Promise<string | null> {
    if (video.status !== VideoStatus.READY || video.thumbnail_key === null) {
      return null;
    }
    return this.storageService.signPublicReadUrl(
      video.thumbnail_key,
      this.playbackSeconds,
    );
  }

  /** URL the player uses; the storage delivers only the stretches it asks for. */
  async getStreamUrl(
    userId: string,
    publicName: string,
  ): Promise<PlaybackUrlResponseDto> {
    const video = await this.findReadyVideo(userId, publicName);
    return this.signPlayback(video);
  }

  /** URL that saves the file under the name it had when it was sent. */
  async getDownloadUrl(
    userId: string,
    publicName: string,
  ): Promise<PlaybackUrlResponseDto> {
    const video = await this.findReadyVideo(userId, publicName);
    return this.signPlayback(video, video.original_filename);
  }

  private async signPlayback(
    video: Video,
    downloadFilename?: string,
  ): Promise<PlaybackUrlResponseDto> {
    const expiresAt = new Date(Date.now() + this.playbackSeconds * 1000);
    const url = await this.storageService.signPublicReadUrl(
      video.storage_key,
      this.playbackSeconds,
      // The type found in the content; the one stored came from the client.
      { contentType: video.mime_type, downloadFilename },
    );
    return { url, expires_at: expiresAt.toISOString() };
  }

  private async findReadyVideo(
    userId: string,
    publicName: string,
  ): Promise<Video> {
    const video = await this.findOwnVideo(userId, publicName);
    if (video.status !== VideoStatus.READY) {
      throw new VideoNotReadyException(video.status === VideoStatus.FAILED);
    }
    return video;
  }

  private get playbackSeconds(): number {
    return this.config.playbackUrlExpirationHours * 60 * 60;
  }

  /** Another call completed or cancelled the upload meanwhile: looks again. */
  private async completeAfterChange(
    userId: string,
    publicName: string,
    storageKey: string,
  ): Promise<VideoProcessingResponseDto> {
    try {
      return await this.completeUpload(userId, publicName);
    } catch (error) {
      if (error instanceof VideoNotFoundException) {
        // The storage accepts a cancellation while it joins the parts, and
        // still creates the file, which nobody else would remove.
        await this.storageService.deleteObject(storageKey);
      }
      throw error;
    }
  }

  private async findUploadedParts(video: OpenUpload): Promise<number[]> {
    try {
      const parts = await this.storageService.listParts(
        video.storage_key,
        video.upload_id,
      );
      return parts.map((part) => part.partNumber);
    } catch (error) {
      if (!(await this.wasAlreadyJoined(video, error))) {
        throw error;
      }
      // Nothing is left to send: the client only has to complete it again.
      return Array.from({ length: partCount(video) }, (_, index) => index + 1);
    }
  }

  private async joinParts(video: OpenUpload): Promise<void> {
    try {
      const parts = await this.storageService.listParts(
        video.storage_key,
        video.upload_id,
      );
      assertAllParts(video, parts);
      await this.storageService.completeUpload(
        video.storage_key,
        video.upload_id,
        parts,
      );
    } catch (error) {
      if (!(await this.wasAlreadyJoined(video, error))) {
        throw error;
      }
    }
  }

  /**
   * The storage also forgets the upload once the parts are joined, so the final
   * file tells an earlier completion from an expired upload.
   */
  private async wasAlreadyJoined(
    video: OpenUpload,
    error: unknown,
  ): Promise<boolean> {
    return (
      error instanceof UploadExpiredException &&
      (await this.storageService.getObjectSize(video.storage_key)) !== null
    );
  }

  /** Returns false when the video is no longer a draft. */
  private async markAsProcessing(video: OpenUpload): Promise<boolean> {
    const { affected } = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.DRAFT },
      { status: VideoStatus.PROCESSING, upload_id: null },
    );
    return affected === 1;
  }

  /** Publishes the job or, without the queue, takes the video back to where it was. */
  private async publishOrRestore(
    videoId: string,
    previous: PreviousState,
  ): Promise<void> {
    try {
      await this.videoQueueService.publish(videoId);
    } catch (error) {
      if (await this.hasJob(videoId)) {
        return;
      }
      await this.restore(videoId, previous);
      throw error;
    }
  }

  /** Whether another call, or this one before failing, managed to publish the job. */
  private async hasJob(videoId: string): Promise<boolean> {
    try {
      return await this.videoQueueService.hasPendingJob(videoId);
    } catch {
      return false;
    }
  }

  /** If it fails, the video stays in `processing` and the next query publishes its job. */
  private async restore(
    videoId: string,
    previous: PreviousState,
  ): Promise<void> {
    try {
      await this.videoRepository.update(
        { id: videoId, status: VideoStatus.PROCESSING },
        previous,
      );
    } catch (error) {
      this.logger.error(`Could not restore video ${videoId}`, error);
    }
  }

  private async findOpenUpload(
    userId: string,
    publicName: string,
  ): Promise<OpenUpload> {
    const video = await this.findOwnVideo(userId, publicName);
    assertOpenUpload(video);
    return video;
  }

  /** A video of someone else is reported as not found, so its existence is not revealed. */
  private async findOwnVideo(
    userId: string,
    publicName: string,
  ): Promise<Video> {
    if (!isPublicName(publicName)) {
      throw new VideoNotFoundException();
    }
    const video = await this.videoRepository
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

function assertOpenUpload(video: Video): asserts video is OpenUpload {
  if (video.status !== VideoStatus.DRAFT || video.upload_id === null) {
    throw new UploadNotOpenException();
  }
}

function assertAllParts(video: Video, parts: UploadedPart[]): void {
  const count = partCount(video);
  if (parts.length < count) {
    throw new UploadIncompleteException();
  }
  // Checking each part, and not only the sum, also catches parts cut in the
  // wrong place, which the storage would refuse to join.
  const matches = parts.every(
    ({ partNumber, sizeBytes }) => sizeBytes === partSize(video, partNumber),
  );
  if (!matches) {
    throw new UploadSizeMismatchException();
  }
}

function failureOf(video: Video): VideoResponseDto['failure'] {
  if (video.status !== VideoStatus.FAILED) {
    return null;
  }
  return {
    reason: video.failure_reason ?? '',
    can_retry: video.failure_type === VideoFailureType.SYSTEM,
  };
}

/** Every part has the same size, except the last one, which has what is left. */
function partSize(video: Video, partNumber: number): number {
  const sentBefore = (partNumber - 1) * video.part_size_bytes;
  return Math.min(video.part_size_bytes, video.size_bytes - sentBefore);
}

function partCount(video: Video): number {
  return Math.ceil(video.size_bytes / video.part_size_bytes);
}

function withoutExtension(fileName: string): string {
  // Keeps names that are only an extension, such as ".mp4".
  return fileName.replace(/(?<=.)\.[^.]+$/, '').trim();
}
