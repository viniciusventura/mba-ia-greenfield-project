import { Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import videosConfig from '../../config/videos.config';
import { StorageService } from '../../storage/storage.service';
import { DraftRemovalService } from '../draft-removal.service';
import { Video } from '../entities/video.entity';
import { UploadPurgeService } from './upload-purge.service';

describe('UploadPurgeService', () => {
  const query = {
    addSelect: jest.fn(),
    where: jest.fn(),
    andWhere: jest.fn(),
    orderBy: jest.fn(),
    take: jest.fn(),
    getMany: jest.fn(),
  };
  const repository = { createQueryBuilder: () => query, update: jest.fn() };
  const storage = { deleteObject: jest.fn(), listParts: jest.fn() };
  const draftRemoval = { remove: jest.fn() };
  let logError: jest.SpyInstance;
  let service: UploadPurgeService;

  beforeEach(async () => {
    jest.resetAllMocks();
    jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    logError = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => {});
    const { addSelect, where, andWhere, orderBy, take } = query;
    for (const method of [addSelect, where, andWhere, orderBy, take]) {
      method.mockReturnValue(query);
    }
    query.getMany.mockResolvedValue([]);
    storage.listParts.mockResolvedValue([]);
    draftRemoval.remove.mockResolvedValue(true);

    const module = await Test.createTestingModule({
      providers: [
        UploadPurgeService,
        { provide: getRepositoryToken(Video), useValue: repository },
        { provide: StorageService, useValue: storage },
        { provide: DraftRemovalService, useValue: draftRemoval },
        { provide: videosConfig.KEY, useValue: { abandonedUploadHours: 48 } },
      ],
    }).compile();
    service = module.get(UploadPurgeService);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  const createVideos = (count: number, prefix = 'video') =>
    Array.from({ length: count }, (_, index) => ({
      id: `${prefix}-${index}`,
      storage_key: `${prefix}-${index}/videos/original`,
      upload_id: `upload-${index}`,
    }));

  it('should keep a draft when it cannot tell when the last part arrived', async () => {
    query.getMany.mockResolvedValueOnce(createVideos(2));
    storage.listParts.mockRejectedValueOnce(new Error('no storage'));

    await service.purge();

    expect(draftRemoval.remove.mock.calls).toEqual([
      [expect.objectContaining({ id: 'video-1' })],
    ]);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('should go on with the others when a draft cannot be removed', async () => {
    query.getMany.mockResolvedValueOnce(createVideos(3));
    draftRemoval.remove
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('no storage'));

    await service.purge();

    expect(draftRemoval.remove).toHaveBeenCalledTimes(3);
    expect(logError).toHaveBeenCalledTimes(1);
  });

  it('should reach the next batch even if a whole one fails', async () => {
    query.getMany
      .mockResolvedValueOnce(createVideos(100))
      .mockResolvedValueOnce(createVideos(1, 'other'));
    draftRemoval.remove.mockRejectedValue(new Error('no storage'));

    await service.purge();

    expect(query.andWhere).toHaveBeenCalledWith('video.id > :lastId', {
      lastId: 'video-99',
    });
    expect(draftRemoval.remove).toHaveBeenCalledTimes(101);
  });

  it('should not record as removed a refused file that is still there', async () => {
    query.getMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(createVideos(2));
    storage.deleteObject.mockRejectedValueOnce(new Error('no storage'));

    await service.purge();

    expect(repository.update).toHaveBeenCalledTimes(1);
    expect(repository.update).toHaveBeenCalledWith(
      'video-1',
      expect.anything(),
    );
  });
});
