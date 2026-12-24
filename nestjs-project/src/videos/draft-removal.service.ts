import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { UploadExpiredException } from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from './entities/video.entity';
import { thumbnailKey } from './videos.constants';

/** Removes a draft and all it left in the storage, by request or when abandoned. */
@Injectable()
export class DraftRemovalService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly storageService: StorageService,
  ) {}

  /** Returns false, keeping the file, when the video is no longer a draft. */
  async remove(
    video: Pick<Video, 'id' | 'storage_key' | 'upload_id'>,
  ): Promise<boolean> {
    await this.abortUpload(video);

    return this.dataSource.transaction(async (manager) => {
      const { affected } = await manager.delete(Video, {
        id: video.id,
        status: VideoStatus.DRAFT,
      });
      if (!affected) {
        return false;
      }
      // A completion that did not finish may have left files, and the storage
      // accepts an abort even then. The row is held meanwhile, so no other
      // completion can start using them. The video goes last: if the image cannot
      // be removed, the draft is kept with its file.
      await this.storageService.deleteObject(thumbnailKey(video.id));
      await this.storageService.deleteObject(video.storage_key);
      return true;
    });
  }

  private async abortUpload({
    storage_key,
    upload_id,
  }: Pick<Video, 'storage_key' | 'upload_id'>): Promise<void> {
    if (upload_id === null) {
      return;
    }
    try {
      await this.storageService.abortUpload(storage_key, upload_id);
    } catch (error) {
      if (!(error instanceof UploadExpiredException)) {
        throw error;
      }
    }
  }
}
