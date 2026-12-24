import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { MediaFileError } from '../../media/media-file.error';
import { MEDIA_FILE_PROBLEMS } from '../../media/media.constants';
import { MediaService } from '../../media/media.service';
import { StorageService } from '../../storage/storage.service';
import { Video, VideoFailureType, VideoStatus } from '../entities/video.entity';
import { VideoProcessingService } from './video-processing.service';

const VIDEO_ID = '6f0d8c1e-3b7a-4a52-9f7e-0c5b8a1d2e3f';
const THUMBNAIL_KEY = `${VIDEO_ID}/thumbnails/default.jpg`;

describe('VideoProcessingService', () => {
  const repository = {
    findOneBy: jest.fn(),
    update: jest.fn(),
    existsBy: jest.fn(),
  };
  const storage = {
    signInternalReadUrl: jest.fn(),
    putObject: jest.fn(),
    deleteObject: jest.fn(),
  };
  const media = { inspect: jest.fn(), captureThumbnail: jest.fn() };
  const info = {
    duration_seconds: 4,
    width: 640,
    height: 360,
    metadata: { container: 'webm' },
  };
  const image = Buffer.from('image');
  let service: VideoProcessingService;

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    repository.findOneBy.mockResolvedValue({
      id: VIDEO_ID,
      status: VideoStatus.PROCESSING,
      storage_key: `${VIDEO_ID}/videos/original`,
    });
    repository.update.mockResolvedValue({ affected: 1 });
    storage.signInternalReadUrl.mockResolvedValue('http://storage/video');
    media.inspect.mockResolvedValue(info);
    media.captureThumbnail.mockResolvedValue(image);

    const module = await Test.createTestingModule({
      providers: [
        VideoProcessingService,
        { provide: getRepositoryToken(Video), useValue: repository },
        { provide: StorageService, useValue: storage },
        { provide: MediaService, useValue: media },
      ],
    }).compile();
    service = module.get(VideoProcessingService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should save everything at once, only if still processing', async () => {
    await service.process(VIDEO_ID);

    expect(storage.putObject).toHaveBeenCalledWith(
      THUMBNAIL_KEY,
      image,
      'image/jpeg',
    );
    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(
      { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      {
        ...info,
        mime_type: 'video/webm',
        thumbnail_key: THUMBNAIL_KEY,
        status: VideoStatus.READY,
      },
    );
  });

  it.each([
    ['was removed', null],
    ['is a draft again', { status: VideoStatus.DRAFT }],
    ['is ready', { status: VideoStatus.READY }],
    ['has failed', { status: VideoStatus.FAILED }],
  ])('should do nothing when the video %s', async (_case, video) => {
    repository.findOneBy.mockResolvedValue(video);

    await service.process(VIDEO_ID);

    expect(media.inspect).not.toHaveBeenCalled();
    expect(repository.update).not.toHaveBeenCalled();
  });

  it('should remove the thumbnail an earlier attempt left of a removed video', async () => {
    repository.findOneBy.mockResolvedValue(null);

    await service.process(VIDEO_ID);

    expect(storage.deleteObject).toHaveBeenCalledWith(THUMBNAIL_KEY);
  });

  it.each([
    ['inspecting', media.inspect],
    ['capturing the thumbnail', media.captureThumbnail],
  ])('should blame the file when %s finds a problem', async (_case, step) => {
    step.mockRejectedValue(new MediaFileError(MEDIA_FILE_PROBLEMS.UNUSABLE));

    await service.process(VIDEO_ID);

    expect(storage.putObject).not.toHaveBeenCalled();
    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(
      { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        failure_type: VideoFailureType.FILE,
        failure_reason: MEDIA_FILE_PROBLEMS.UNUSABLE,
      },
    );
  });

  it.each([
    ['reading the video', media.inspect],
    ['storing the thumbnail', storage.putObject],
  ])('should keep the status when %s fails', async (_case, step) => {
    step.mockRejectedValue(new Error('no storage'));

    await expect(service.process(VIDEO_ID)).rejects.toThrow('no storage');

    expect(repository.update).not.toHaveBeenCalled();
  });

  it.each([
    ['remove', 'was removed', false, 1],
    ['keep', 'was processed by another job', true, 0],
  ])(
    'should %s the thumbnail when the video %s meanwhile',
    async (_action, _case, exists, removals) => {
      repository.update.mockResolvedValue({ affected: 0 });
      repository.existsBy.mockResolvedValue(exists);

      await service.process(VIDEO_ID);

      expect(storage.deleteObject).toHaveBeenCalledTimes(removals);
    },
  );

  it('should record a problem of ours when giving up', async () => {
    await service.giveUp(VIDEO_ID);

    expect(repository.update).toHaveBeenCalledWith(
      { id: VIDEO_ID, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        failure_type: VideoFailureType.SYSTEM,
        failure_reason: 'Processing failed due to an internal error',
      },
    );
  });
});
