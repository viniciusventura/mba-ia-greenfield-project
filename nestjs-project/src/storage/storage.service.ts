import { setTimeout as sleep } from 'node:timers/promises';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  type ServiceInputTypes,
  type ServiceOutputTypes,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import {
  Inject,
  Injectable,
  Logger,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  StorageUnavailableException,
  UploadExpiredException,
} from '../common/exceptions/domain.exception';
import storageConfig from '../config/storage.config';
import { attachmentDisposition } from './content-disposition.util';
import {
  BUCKET_SETUP,
  STORAGE_INTERNAL_CLIENT,
  STORAGE_PUBLIC_CLIENT,
  STORAGE_TIMEOUT_MS,
} from './storage.constants';

type StorageCommand<
  Input extends ServiceInputTypes,
  Output extends ServiceOutputTypes,
> = Parameters<typeof S3Client.prototype.send<Input, Output>>[0];

export interface UploadedPart {
  partNumber: number;
  etag: string;
  sizeBytes: number;
  receivedAt: Date;
}

/** The only place that talks to the storage; other modules never use the SDK. */
@Injectable()
export class StorageService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StorageService.name);
  private readonly bucket: string;

  constructor(
    @Inject(STORAGE_INTERNAL_CLIENT) private readonly client: S3Client,
    @Inject(STORAGE_PUBLIC_CLIENT) private readonly publicClient: S3Client,
    @Inject(storageConfig.KEY) config: ConfigType<typeof storageConfig>,
  ) {
    this.bucket = config.bucket;
  }

  async onModuleInit(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.ensureBucket();
        return;
      } catch (error) {
        // A refusal (e.g. wrong credentials) will not fix itself; an outage may.
        if (isRefusal(error) || attempt >= BUCKET_SETUP.ATTEMPTS) {
          throw error;
        }
        this.logger.warn(
          `Storage is not ready (attempt ${attempt}/${BUCKET_SETUP.ATTEMPTS}), trying again`,
        );
        await sleep(BUCKET_SETUP.DELAY_MS);
      }
    }
  }

  onModuleDestroy(): void {
    this.client.destroy();
    this.publicClient.destroy();
  }

  /** Starts a multipart upload and returns its id. */
  async createUpload(key: string, contentType: string): Promise<string> {
    const { UploadId } = await this.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!UploadId) {
      throw new Error('Storage did not return an upload id');
    }
    return UploadId;
  }

  /**
   * URL the client uses to send one part directly to the storage, which refuses
   * any other size: otherwise the limit of the file could be ignored.
   */
  async signPartUrl(
    key: string,
    uploadId: string,
    partNumber: number,
    sizeBytes: number,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.publicClient,
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
        PartNumber: partNumber,
        ContentLength: sizeBytes,
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  /** Parts already received, in order. */
  async listParts(key: string, uploadId: string): Promise<UploadedPart[]> {
    return this.translateMissingUpload(async () => {
      const parts: UploadedPart[] = [];
      // The SDK paginator ignores IsTruncated and never stops with MinIO, which
      // sends the marker "0" on the last page.
      let marker: string | undefined;
      let hasMore = true;
      while (hasMore) {
        const page = await this.send(
          new ListPartsCommand({
            Bucket: this.bucket,
            Key: key,
            UploadId: uploadId,
            PartNumberMarker: marker,
          }),
        );
        for (const part of page.Parts ?? []) {
          parts.push({
            partNumber: part.PartNumber!,
            etag: part.ETag!,
            sizeBytes: part.Size!,
            receivedAt: part.LastModified!,
          });
        }
        marker = page.NextPartNumberMarker;
        hasMore = page.IsTruncated === true;
      }
      return parts;
    });
  }

  /** Joins the parts into the final file. */
  async completeUpload(
    key: string,
    uploadId: string,
    parts: Pick<UploadedPart, 'partNumber' | 'etag'>[],
  ): Promise<void> {
    await this.translateMissingUpload(() =>
      this.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: parts.map(({ partNumber, etag }) => ({
              PartNumber: partNumber,
              ETag: etag,
            })),
          },
        }),
        STORAGE_TIMEOUT_MS.JOIN,
      ),
    );
  }

  /** Cancels the upload and discards the parts already received. */
  async abortUpload(key: string, uploadId: string): Promise<void> {
    await this.translateMissingUpload(() =>
      this.send(
        new AbortMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
        }),
      ),
    );
  }

  /** Size of a stored file, or `null` when it does not exist. */
  async getObjectSize(key: string): Promise<number | null> {
    try {
      const { ContentLength } = await this.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return ContentLength ?? null;
    } catch (error) {
      if (isNotFound(error)) {
        return null;
      }
      throw error;
    }
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  /** Removes a file. Removing one that does not exist is not an error. */
  async deleteObject(key: string): Promise<void> {
    await this.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }

  /** Read URL for the worker, which reaches the storage from inside the network. */
  async signInternalReadUrl(
    key: string,
    expiresInSeconds: number,
  ): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn: expiresInSeconds },
    );
  }

  /**
   * Read URL for clients. With `downloadFilename`, the browser saves instead of
   * playing. `contentType` replaces the one given when the file was stored.
   */
  async signPublicReadUrl(
    key: string,
    expiresInSeconds: number,
    {
      contentType,
      downloadFilename,
    }: { contentType?: string; downloadFilename?: string } = {},
  ): Promise<string> {
    return getSignedUrl(
      this.publicClient,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentType: contentType,
        ...(downloadFilename !== undefined && {
          ResponseContentDisposition: attachmentDisposition(downloadFilename),
        }),
      }),
      { expiresIn: expiresInSeconds },
    );
  }

  /** Buckets are private unless a policy says otherwise, and none is set here. */
  private async ensureBucket(): Promise<void> {
    try {
      await this.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
      await this.createBucket();
    }
  }

  private async createBucket(): Promise<void> {
    try {
      await this.send(new CreateBucketCommand({ Bucket: this.bucket }));
      this.logger.log(`Bucket "${this.bucket}" created`);
    } catch (error) {
      // The API and the worker may start together; the other one got here first.
      if (
        error instanceof S3ServiceException &&
        error.name === 'BucketAlreadyOwnedByYou'
      ) {
        return;
      }
      throw error;
    }
  }

  /**
   * A storage that accepts the connection and never answers would hold the
   * request forever, so every call has a limit.
   */
  private async send<
    Input extends ServiceInputTypes,
    Output extends ServiceOutputTypes,
  >(
    command: StorageCommand<Input, Output>,
    timeoutMs: number = STORAGE_TIMEOUT_MS.DEFAULT,
  ): Promise<Output> {
    try {
      return await this.client.send(command, {
        abortSignal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (!isOutage(error)) {
        throw error;
      }
      this.logger.error('Storage is unavailable', error);
      throw new StorageUnavailableException();
    }
  }

  private async translateMissingUpload<T>(
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof S3ServiceException &&
        error.name === 'NoSuchUpload'
      ) {
        throw new UploadExpiredException();
      }
      throw error;
    }
  }
}

/** No answer, or an internal error of the storage; a refusal is not an outage. */
function isOutage(error: unknown): boolean {
  return !(
    error instanceof S3ServiceException &&
    (error.$metadata.httpStatusCode ?? 500) < 500
  );
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof S3ServiceException &&
    error.$metadata.httpStatusCode === 404
  );
}

function isRefusal(error: unknown): boolean {
  const status =
    error instanceof S3ServiceException
      ? error.$metadata.httpStatusCode
      : undefined;
  return status !== undefined && status >= 400 && status < 500;
}
