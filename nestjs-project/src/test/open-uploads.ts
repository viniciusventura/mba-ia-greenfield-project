import { DataSource } from 'typeorm';
import { StorageService } from '../storage/storage.service';
import { Video, VideoStatus } from '../videos/entities/video.entity';

/** Discards what the drafts of a test left in the storage. Call before cleaning the tables. */
export async function abortOpenUploads(
  dataSource: DataSource,
  storageService: StorageService,
): Promise<void> {
  const drafts = await dataSource.getRepository(Video).find({
    select: { storage_key: true, upload_id: true },
    where: { status: VideoStatus.DRAFT },
  });
  await Promise.all(
    drafts.map((draft) =>
      storageService.abortUpload(draft.storage_key, draft.upload_id!),
    ),
  );
}
