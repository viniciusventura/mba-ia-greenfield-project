import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import {
  DeleteBucketCommand,
  ListPartsCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Logger } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { UploadExpiredException } from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import {
  STORAGE_INTERNAL_CLIENT,
  STORAGE_TIMEOUT_MS,
} from './storage.constants';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const MIB = 1024 * 1024;
const FIRST_PART_SIZE = 5 * MIB; // smallest size S3 accepts for a part that is not the last
const EXPIRES_IN = 60;

type StorageConfig = ReturnType<typeof storageConfig>;

async function createModule(
  overrides: Partial<StorageConfig> = {},
): Promise<TestingModule> {
  return Test.createTestingModule({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
      StorageModule,
    ],
  })
    .overrideProvider(storageConfig.KEY)
    .useValue({ ...storageConfig(), ...overrides })
    .compile();
}

describe('StorageService (integration)', () => {
  let module: TestingModule;
  let service: StorageService;
  let client: S3Client;
  let key: string;
  const usedKeys: string[] = [];

  beforeAll(async () => {
    module = await createModule();
    await module.init();
    service = module.get(StorageService);
    client = module.get(STORAGE_INTERNAL_CLIENT);
  });

  afterAll(async () => {
    await Promise.all(usedKeys.map((used) => service.deleteObject(used)));
    await module.close();
  });

  beforeEach(() => {
    key = `${randomUUID()}/videos/original`;
    usedKeys.push(key);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function sendPart(
    uploadId: string,
    partNumber: number,
    body: Buffer,
  ): Promise<void> {
    const url = await service.signPartUrl(
      key,
      uploadId,
      partNumber,
      body.length,
      EXPIRES_IN,
    );
    const response = await fetch(url, {
      method: 'PUT',
      body: new Uint8Array(body),
    });
    expect(response.status).toBe(200);
  }

  async function read(url: string, headers?: HeadersInit): Promise<Buffer> {
    const response = await fetch(url, { headers });
    return Buffer.from(await response.arrayBuffer());
  }

  describe('multipart upload', () => {
    it('should store the original content when sent in two parts', async () => {
      const content = randomBytes(FIRST_PART_SIZE + 1234);
      const uploadId = await service.createUpload(key, 'video/mp4');
      await sendPart(uploadId, 1, content.subarray(0, FIRST_PART_SIZE));
      await sendPart(uploadId, 2, content.subarray(FIRST_PART_SIZE));

      const parts = await service.listParts(key, uploadId);
      await service.completeUpload(key, uploadId, parts);

      expect(parts.map((p) => [p.partNumber, p.sizeBytes])).toEqual([
        [1, FIRST_PART_SIZE],
        [2, 1234],
      ]);
      expect(await service.getObjectSize(key)).toBe(content.length);
      const stored = await read(
        await service.signInternalReadUrl(key, EXPIRES_IN),
      );
      expect(stored.equals(content)).toBe(true);
    });

    it('should refuse a part of another size', async () => {
      const uploadId = await service.createUpload(key, 'video/mp4');
      const url = await service.signPartUrl(key, uploadId, 1, 1000, EXPIRES_IN);

      for (const size of [999, 1001]) {
        const response = await fetch(url, {
          method: 'PUT',
          body: new Uint8Array(size),
        });
        expect(response.status).toBe(403);
      }

      expect(await service.listParts(key, uploadId)).toEqual([]);
      await service.abortUpload(key, uploadId);
    });

    it('should list only the parts already received', async () => {
      const uploadId = await service.createUpload(key, 'video/mp4');
      expect(await service.listParts(key, uploadId)).toEqual([]);

      await sendPart(uploadId, 1, Buffer.from('part one'));

      const parts = await service.listParts(key, uploadId);
      expect(parts.map((p) => p.partNumber)).toEqual([1]);
      expect(Math.abs(Date.now() - parts[0].receivedAt.getTime())).toBeLessThan(
        60_000,
      );
      await service.abortUpload(key, uploadId);
    });

    it('should list parts across all pages', async () => {
      const uploadId = await service.createUpload(key, 'video/mp4');
      for (const partNumber of [1, 2, 3]) {
        await sendPart(uploadId, partNumber, Buffer.from(`${partNumber}`));
      }
      const pageSizes = forceOnePartPerPage();

      const parts = await service.listParts(key, uploadId);

      expect(pageSizes()).toBe(3);
      expect(parts.map((p) => p.partNumber)).toEqual([1, 2, 3]);
      await service.abortUpload(key, uploadId);
    });

    it('should fail with UPLOAD_EXPIRED after the upload is cancelled', async () => {
      const uploadId = await service.createUpload(key, 'video/mp4');
      await sendPart(uploadId, 1, Buffer.from('part one'));
      const parts = await service.listParts(key, uploadId);

      await service.abortUpload(key, uploadId);

      await expect(service.listParts(key, uploadId)).rejects.toThrow(
        UploadExpiredException,
      );
      await expect(
        service.completeUpload(key, uploadId, parts),
      ).rejects.toMatchObject({ errorCode: 'UPLOAD_EXPIRED', httpStatus: 410 });
      expect(await service.getObjectSize(key)).toBeNull();
    });

    /** Shrinks the pages of the real storage; returns how many were requested. */
    function forceOnePartPerPage(): () => number {
      const send = client.send.bind(client) as (c: unknown) => Promise<unknown>;
      let pages = 0;
      jest.spyOn(client, 'send').mockImplementation(((command: unknown) => {
        if (command instanceof ListPartsCommand) {
          command.input.MaxParts = 1;
          pages++;
        }
        return send(command);
      }) as never);
      return () => pages;
    }
  });

  describe('stored files', () => {
    it('should return only the requested range', async () => {
      const content = randomBytes(5000);
      await service.putObject(key, content, 'video/mp4');
      const url = await service.signPublicReadUrl(key, EXPIRES_IN);

      const response = await fetch(url, {
        headers: { Range: 'bytes=1000-1999' },
      });

      expect(response.status).toBe(206);
      expect(response.headers.get('content-type')).toBe('video/mp4');
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.equals(content.subarray(1000, 2000))).toBe(true);
    });

    it('should refuse access without a signature', async () => {
      await service.putObject(key, Buffer.from('private'), 'video/mp4');
      const url = await service.signPublicReadUrl(key, EXPIRES_IN);

      const response = await fetch(url.split('?')[0]);

      expect(response.status).toBe(403);
    });

    it('should deliver the given type instead of the stored one', async () => {
      await service.putObject(key, Buffer.from('video'), 'video/mp4');
      const url = await service.signPublicReadUrl(key, EXPIRES_IN, {
        contentType: 'video/webm',
      });

      const response = await fetch(url);

      expect(response.headers.get('content-type')).toBe('video/webm');
    });

    it('should download with the original filename', async () => {
      await service.putObject(key, Buffer.from('video'), 'video/mp4');
      const url = await service.signPublicReadUrl(key, EXPIRES_IN, {
        downloadFilename: 'Férias na praia.mp4',
      });

      const response = await fetch(url);

      expect(response.status).toBe(200);
      const header = response.headers.get('content-disposition') ?? '';
      expect(header).toMatch(/^attachment;/);
      expect(decodeURIComponent(header.split("filename*=UTF-8''")[1])).toBe(
        'Férias na praia.mp4',
      );
    });

    it('should delete a file, and accept deleting a missing one', async () => {
      await service.putObject(key, Buffer.from('video'), 'video/mp4');

      await service.deleteObject(key);
      await service.deleteObject(key);

      expect(await service.getObjectSize(key)).toBeNull();
    });
  });

  it('should sign client URLs with the public address and worker URLs with the internal one', async () => {
    const other = await createModule({
      publicEndpoint: 'http://localhost:9000',
    });
    const otherService = other.get(StorageService);

    const urls = await Promise.all([
      otherService.signPartUrl(key, 'upload-id', 1, 1000, EXPIRES_IN),
      otherService.signPublicReadUrl(key, EXPIRES_IN),
      otherService.signInternalReadUrl(key, EXPIRES_IN),
    ]);

    expect(urls.map((url) => new URL(url).origin)).toEqual([
      'http://localhost:9000',
      'http://localhost:9000',
      new URL(storageConfig().endpoint).origin,
    ]);
    await other.close();
  });

  describe('when the storage is out', () => {
    beforeEach(() => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
    });

    it('should give up in a few seconds when it accepts the call and never answers', async () => {
      const server = createServer(() => {}).listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const other = await createModule({
        endpoint: `http://127.0.0.1:${port}`,
      });
      const startedAt = Date.now();

      await expect(
        other.get(StorageService).createUpload(key, 'video/mp4'),
      ).rejects.toMatchObject({
        errorCode: 'STORAGE_UNAVAILABLE',
        httpStatus: 503,
      });

      expect(Date.now() - startedAt).toBeLessThan(
        STORAGE_TIMEOUT_MS.DEFAULT + 1000,
      );
      await other.close();
      server.close();
    }, 10000);

    it('should fail when it refuses the connection', async () => {
      const other = await createModule({ endpoint: 'http://127.0.0.1:1' });

      await expect(
        other.get(StorageService).createUpload(key, 'video/mp4'),
      ).rejects.toMatchObject({ errorCode: 'STORAGE_UNAVAILABLE' });

      await other.close();
    });
  });

  it('should give more time to join the parts of a large file', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    const uploadId = await service.createUpload(key, 'video/mp4');
    await sendPart(uploadId, 1, Buffer.from('part one'));
    const parts = await service.listParts(key, uploadId);
    timeout.mockClear();

    await service.completeUpload(key, uploadId, parts);

    expect(timeout.mock.calls).toEqual([[60_000]]);
  });

  describe('bucket setup', () => {
    it('should create the bucket when it does not exist, without public access', async () => {
      const log = jest
        .spyOn(Logger.prototype, 'log')
        .mockImplementation(() => {});
      const bucket = `streamtube-test-${randomUUID()}`;
      const other = await createModule({ bucket });
      const otherService = other.get(StorageService);

      await otherService.onModuleInit();
      await otherService.onModuleInit();

      const created = log.mock.calls.filter(
        ([message]) => message === `Bucket "${bucket}" created`,
      );
      expect(created).toHaveLength(1);
      await otherService.putObject('file', Buffer.from('file'), 'text/plain');
      const url = await otherService.signInternalReadUrl('file', EXPIRES_IN);
      expect((await fetch(url)).status).toBe(200);
      expect((await fetch(url.split('?')[0])).status).toBe(403);

      await otherService.deleteObject('file');
      await client.send(new DeleteBucketCommand({ Bucket: bucket }));
      await other.close();
    });

    it('should keep the files when the application starts again', async () => {
      await service.putObject(key, Buffer.from('kept'), 'video/mp4');

      await service.onModuleInit();

      expect(await service.getObjectSize(key)).toBe(4);
    });

    it('should try again while the storage is starting', async () => {
      jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
      const send = jest
        .spyOn(client, 'send')
        .mockImplementationOnce((() =>
          Promise.reject(new Error('connect ECONNREFUSED'))) as never);

      await service.onModuleInit();

      expect(send).toHaveBeenCalledTimes(2);
    });

    it('should fail right away when the credentials are wrong', async () => {
      const other = await createModule({ secretKey: 'wrong-secret' });
      const send = jest.spyOn(
        other.get<S3Client>(STORAGE_INTERNAL_CLIENT),
        'send',
      );

      await expect(
        other.get(StorageService).onModuleInit(),
      ).rejects.toMatchObject({ $metadata: { httpStatusCode: 403 } });

      expect(send).toHaveBeenCalledTimes(1);
    });
  });
});
