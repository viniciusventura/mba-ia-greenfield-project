import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, type SelectQueryBuilder } from 'typeorm';
import { UploadExpiredException } from '../../common/exceptions/domain.exception';
import videosConfig from '../../config/videos.config';
import { StorageService } from '../../storage/storage.service';
import { DraftRemovalService } from '../draft-removal.service';
import { Video, VideoFailureType, VideoStatus } from '../entities/video.entity';

const BATCH_SIZE = 100;
const HOUR_MS = 60 * 60 * 1000;

/** Frees the storage from uploads left halfway and from files that were refused. */
@Injectable()
export class UploadPurgeService {
  private readonly logger = new Logger(UploadPurgeService.name);

  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly draftRemovalService: DraftRemovalService,
    @Inject(videosConfig.KEY)
    private readonly config: ConfigType<typeof videosConfig>,
  ) {}

  async purge(): Promise<void> {
    const drafts = await this.purgeEach(
      () => this.findOldDrafts(),
      (video) => this.removeIfAbandoned(video),
    );
    const files = await this.purgeEach(
      () => this.findRefusedVideos(),
      (video) => this.removeFile(video),
    );
    if (drafts + files > 0) {
      this.logger.log(
        `Removed ${drafts} abandoned uploads and ${files} refused files`,
      );
    }
  }

  /** Only candidates: a slow upload may be old and still receiving parts. */
  private findOldDrafts(): SelectQueryBuilder<Video> {
    return this.videoRepository
      .createQueryBuilder('video')
      .addSelect('video.upload_id')
      .where('video.status = :status', { status: VideoStatus.DRAFT })
      .andWhere(isOlderThan('video.created_at'), this.limit);
  }

  /** The update that recorded the failure was the last one of these videos. */
  private findRefusedVideos(): SelectQueryBuilder<Video> {
    return this.videoRepository
      .createQueryBuilder('video')
      .where('video.status = :status', { status: VideoStatus.FAILED })
      .andWhere('video.failure_type = :type', { type: VideoFailureType.FILE })
      .andWhere('video.file_removed_at IS NULL')
      .andWhere(isOlderThan('video.updated_at'), this.limit);
  }

  private get limit(): { hours: number } {
    return { hours: this.config.abandonedUploadHours };
  }

  private async removeIfAbandoned(video: Video): Promise<boolean> {
    if (await this.isReceivingParts(video)) {
      return false;
    }
    return this.draftRemovalService.remove(video);
  }

  /** Whether the last part arrived within the limit. */
  private async isReceivingParts({
    storage_key,
    upload_id,
  }: Video): Promise<boolean> {
    if (upload_id === null) {
      return false;
    }
    try {
      const parts = await this.storageService.listParts(storage_key, upload_id);
      const oldest = Date.now() - this.config.abandonedUploadHours * HOUR_MS;
      return parts.some(({ receivedAt }) => receivedAt.getTime() > oldest);
    } catch (error) {
      if (error instanceof UploadExpiredException) {
        return false;
      }
      throw error;
    }
  }

  /** The row stays, so the owner can still see why the video was refused. */
  private async removeFile(video: Video): Promise<boolean> {
    await this.storageService.deleteObject(video.storage_key);
    await this.videoRepository.update(video.id, {
      file_removed_at: () => 'now()',
    });
    return true;
  }

  /** Goes on after a failure: what was left is tried again in the next hour. */
  private async purgeEach(
    find: () => SelectQueryBuilder<Video>,
    purge: (video: Video) => Promise<boolean>,
  ): Promise<number> {
    let purged = 0;
    let videos: Video[];
    let lastId: string | undefined;
    do {
      const query = find().orderBy('video.id').take(BATCH_SIZE);
      if (lastId) {
        // Instead of the first ones again, which may be the ones that failed.
        query.andWhere('video.id > :lastId', { lastId });
      }
      videos = await query.getMany();
      for (const video of videos) {
        try {
          purged += (await purge(video)) ? 1 : 0;
        } catch (error) {
          this.logger.error(`Could not purge video ${video.id}`, error);
        }
      }
      lastId = videos.at(-1)?.id;
    } while (videos.length === BATCH_SIZE);
    return purged;
  }
}

/** Compared in the database, whose clock also wrote the dates. */
function isOlderThan(column: string): string {
  return `${column} < now() - make_interval(hours => :hours)`;
}
