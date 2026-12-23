import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { Channel } from '../channels/entities/channel.entity';
import { UploadExpiredException } from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import videosConfig from '../config/videos.config';
import { StorageService } from '../storage/storage.service';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { abortOpenUploads } from '../test/open-uploads';
import { User } from '../users/entities/user.entity';
import { Video, VideoStatus } from './entities/video.entity';
import { VideosModule } from './videos.module';
import { VideosService } from './videos.service';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];

describe('VideosService (integration)', () => {
  let module: TestingModule;
  let service: VideosService;
  let storage: StorageService;
  let dataSource: DataSource;
  let channel: Channel;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [storageConfig, videosConfig],
        }),
        TypeOrmModule.forRoot(createTestDataSource(ALL_ENTITIES).options),
        VideosModule,
      ],
    }).compile();
    await module.init();
    service = module.get(VideosService);
    storage = module.get(StorageService, { strict: false });
    dataSource = module.get(DataSource);
  });

  afterAll(async () => {
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    const user = await dataSource
      .getRepository(User)
      .save({ email: 'maria@example.com', password: 'hashed' });
    channel = await dataSource
      .getRepository(Channel)
      .save({ name: 'Maria', nickname: 'maria', user_id: user.id });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await abortOpenUploads(dataSource, storage);
    await cleanAllTables(dataSource);
  });

  it('should save the draft and open its upload in the storage', async () => {
    const response = await service.startUpload(channel.user_id, {
      file_name: 'viagem praia.mp4',
      file_size: 1000,
      mime_type: 'video/mp4',
    });

    const video = await dataSource
      .getRepository(Video)
      .createQueryBuilder('video')
      .addSelect('video.upload_id')
      .where('video.public_name = :name', { name: response.public_name })
      .getOneOrFail();
    expect(video).toMatchObject({
      channel_id: channel.id,
      title: 'viagem praia',
      original_filename: 'viagem praia.mp4',
      mime_type: 'video/mp4',
      size_bytes: 1000,
      status: VideoStatus.DRAFT,
      storage_key: `${video.id}/videos/original`,
    });
    expect(
      await storage.listParts(video.storage_key, video.upload_id!),
    ).toEqual([]);
  });

  it('should leave nothing in the storage when the draft cannot be saved', async () => {
    const createUpload = jest.spyOn(storage, 'createUpload');

    await expect(
      service.startUpload(channel.user_id, {
        file_name: 'a'.repeat(300), // longer than the column
        file_size: 1000,
        mime_type: 'video/mp4',
      }),
    ).rejects.toThrow('value too long');

    const [key] = createUpload.mock.calls[0];
    const uploadId = (await createUpload.mock.results[0].value) as string;
    await expect(storage.listParts(key, uploadId)).rejects.toThrow(
      UploadExpiredException,
    );
    expect(await dataSource.getRepository(Video).count()).toBe(0);
  });

  it('should count only drafts, and only those of the same person', async () => {
    const start = () =>
      service.startUpload(channel.user_id, {
        file_name: 'video.mp4',
        file_size: 1000,
        mime_type: 'video/mp4',
      });
    const drafts = [await start(), await start(), await start()];
    await expect(start()).rejects.toMatchObject({
      errorCode: 'UPLOAD_LIMIT_REACHED',
    });

    const other = await dataSource
      .getRepository(User)
      .save({ email: 'joao@example.com', password: 'hashed' });
    await dataSource
      .getRepository(Channel)
      .save({ name: 'Joao', nickname: 'joao', user_id: other.id });
    await expect(
      service.startUpload(other.id, {
        file_name: 'video.mp4',
        file_size: 1000,
        mime_type: 'video/mp4',
      }),
    ).resolves.toBeDefined();

    await dataSource
      .getRepository(Video)
      .update(
        { public_name: drafts[0].public_name },
        { status: VideoStatus.PROCESSING },
      );
    await expect(start()).resolves.toBeDefined();
  });
});
