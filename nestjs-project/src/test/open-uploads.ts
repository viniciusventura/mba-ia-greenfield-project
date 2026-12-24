import { DataSource } from 'typeorm';
import { UploadExpiredException } from '../common/exceptions/domain.exception';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';

/** Discards everything the videos of a test left in the storage. Call before cleaning the tables. */
export async function cleanVideoStorage(
  dataSource: DataSource,
  storageService: StorageService,
): Promise<void> {
  await abortOpenUploads(dataSource, storageService);
  const videos = await dataSource.getRepository(Video).find();
  await Promise.all(
    videos
      .flatMap((video) => [video.storage_key, video.thumbnail_key])
      .filter((key) => key !== null)
      .map((key) => storageService.deleteObject(key)),
  );
}

/** Discards what the drafts of a test left open in the storage. */
export async function abortOpenUploads(
  dataSource: DataSource,
  storageService: StorageService,
): Promise<void> {
  const drafts = await dataSource.getRepository(Video).find({
    select: { storage_key: true, upload_id: true },
    where: { status: VideoStatus.DRAFT },
  });
  await Promise.all(
    drafts.map(async (draft) => {
      try {
        await storageService.abortUpload(draft.storage_key, draft.upload_id!);
      } catch (error) {
        // The test itself may have discarded it.
        if (!(error instanceof UploadExpiredException)) {
          throw error;
        }
      }
    }),
  );
}
