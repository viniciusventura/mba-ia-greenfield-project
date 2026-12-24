import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { MediaFileError } from '../../media/media-file.error';
import { MediaService } from '../../media/media.service';
import { StorageService } from '../../storage/storage.service';
import { Video, VideoFailureType, VideoStatus } from '../entities/video.entity';
import {
  PROCESSING_READ_URL_SECONDS,
  SYSTEM_FAILURE_REASON,
  thumbnailKey,
} from '../videos.constants';

/**
 * Takes a video from `processing` to `ready` or `failed`. The same job can be
 * delivered more than once, so every change checks the status first.
 */
@Injectable()
export class VideoProcessingService {
  private readonly logger = new Logger(VideoProcessingService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly mediaService: MediaService,
  ) {}

  /** Fails only with problems that are ours, which are worth another attempt. */
  async process(videoId: string): Promise<void> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) {
      // An earlier attempt may have stored the image and failed to remove it.
      await this.storageService.deleteObject(thumbnailKey(videoId));
    }
    if (video?.status !== VideoStatus.PROCESSING) {
      this.logger.warn(`Video ${videoId} is not waiting to be processed`);
      return;
    }

    try {
      await this.extract(video);
    } catch (error) {
      if (!(error instanceof MediaFileError)) {
        throw error;
      }
      await this.markAsFailed(videoId, VideoFailureType.FILE, error.reason);
    }
  }

  /** Records that the attempts are over, for a problem that is ours. */
  async giveUp(videoId: string): Promise<void> {
    await this.markAsFailed(
      videoId,
      VideoFailureType.SYSTEM,
      SYSTEM_FAILURE_REASON,
    );
  }

  private async extract(video: Video): Promise<void> {
    const url = await this.storageService.signInternalReadUrl(
      video.storage_key,
      PROCESSING_READ_URL_SECONDS,
    );
    const info = await this.mediaService.inspect(url);
    const thumbnail = await this.mediaService.captureThumbnail(url, info);

    const imageKey = thumbnailKey(video.id);
    await this.storageService.putObject(imageKey, thumbnail, 'image/jpeg');

    const { affected } = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.PROCESSING },
      {
        ...info,
        // The declared type comes from the name of the file, which may be wrong.
        mime_type: `video/${info.metadata.container}`,
        thumbnail_key: imageKey,
        status: VideoStatus.READY,
      },
    );
    if (!affected && !(await this.videoRepository.existsBy({ id: video.id }))) {
      // Removed meanwhile, and nobody else would remove the image.
      await this.storageService.deleteObject(imageKey);
    }
  }

  private async markAsFailed(
    videoId: string,
    type: VideoFailureType,
    reason: string,
  ): Promise<void> {
    const { affected } = await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        failure_type: type,
        failure_reason: reason,
      },
    );
    if (affected) {
      this.logger.warn(`Video ${videoId} failed (${type}): ${reason}`);
    }
  }
}
