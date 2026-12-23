import { randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { User } from '../../users/entities/user.entity';
import { toPublicName } from '../public-name.util';
import { Video, VideoFailureType, VideoStatus } from './video.entity';

const ALL_ENTITIES = [User, Channel, Video, RefreshToken, VerificationToken];
const TEN_GIB = 10737418240;

describe('Video entity (integration)', () => {
  let dataSource: DataSource;
  let videoRepository: Repository<Video>;
  let channel: Channel;

  beforeAll(async () => {
    dataSource = createTestDataSource(ALL_ENTITIES);
    await dataSource.initialize();
    videoRepository = dataSource.getRepository(Video);
  });

  afterAll(async () => {
    await cleanAllTables(dataSource);
    await dataSource.destroy();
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

  function buildVideo(overrides: Partial<Video> = {}): Video {
    const id = randomUUID();
    return videoRepository.create({
      id,
      public_name: toPublicName(id),
      channel_id: channel.id,
      title: 'ferias',
      original_filename: 'ferias.mp4',
      mime_type: 'video/mp4',
      size_bytes: 1024,
      storage_key: `${id}/videos/original`,
      part_size_bytes: 67108864,
      ...overrides,
    });
  }

  it('should keep the id set by the application and start as draft', async () => {
    const video = buildVideo();

    await videoRepository.save(video);

    const found = await videoRepository.findOneByOrFail({ id: video.id });
    expect(found.public_name).toBe(toPublicName(found.id));
    expect(found.status).toBe(VideoStatus.DRAFT);
    expect(found.duration_seconds).toBeNull();
    expect(found.failure_type).toBeNull();
    expect(found.created_at).toBeInstanceOf(Date);
  });

  it('should read size_bytes as a number, up to 10 GiB', async () => {
    const video = await videoRepository.save(
      buildVideo({ size_bytes: TEN_GIB }),
    );

    const found = await videoRepository.findOneByOrFail({ id: video.id });

    expect(found.size_bytes).toBe(TEN_GIB);
  });

  it('should store the processing result and the failure details', async () => {
    const metadata = {
      container: 'mp4',
      video_codec: 'h264',
      audio_codec: null,
      frame_rate: 29.97,
      bit_rate: 800000,
    };
    const video = await videoRepository.save(
      buildVideo({
        status: VideoStatus.FAILED,
        duration_seconds: 200.5,
        metadata,
        failure_type: VideoFailureType.FILE,
        failure_reason: 'O arquivo está corrompido.',
      }),
    );

    const found = await videoRepository.findOneByOrFail({ id: video.id });

    expect(found).toMatchObject({
      status: VideoStatus.FAILED,
      duration_seconds: 200.5,
      metadata,
      failure_type: VideoFailureType.FILE,
      failure_reason: 'O arquivo está corrompido.',
    });
  });

  it('should reject two videos with the same public_name', async () => {
    const first = await videoRepository.save(buildVideo());

    await expect(
      videoRepository.save(buildVideo({ public_name: first.public_name })),
    ).rejects.toMatchObject({ code: '23505' });
  });

  it('should reject a video whose channel does not exist', async () => {
    await expect(
      videoRepository.save(buildVideo({ channel_id: randomUUID() })),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('should hide upload_id unless it is explicitly selected', async () => {
    const video = await videoRepository.save(
      buildVideo({ upload_id: 'multipart-upload-id' }),
    );

    const found = await videoRepository.findOneByOrFail({ id: video.id });
    const withUploadId = await videoRepository
      .createQueryBuilder('video')
      .addSelect('video.upload_id')
      .where('video.id = :id', { id: video.id })
      .getOneOrFail();

    expect(found.upload_id).toBeUndefined();
    expect(withUploadId.upload_id).toBe('multipart-upload-id');
  });

  it('should load the relation from both sides', async () => {
    const video = await videoRepository.save(buildVideo());

    const foundVideo = await videoRepository.findOneOrFail({
      where: { id: video.id },
      relations: ['channel'],
    });
    const foundChannel = await dataSource
      .getRepository(Channel)
      .findOneOrFail({ where: { id: channel.id }, relations: ['videos'] });

    expect(foundVideo.channel.nickname).toBe('maria');
    expect(foundChannel.videos.map((v) => v.id)).toEqual([video.id]);
  });
});
