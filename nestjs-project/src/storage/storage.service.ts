import { Inject, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateBucketCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
  UploadPartCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Readable } from 'node:stream';
import storageConfig from '../config/storage.config';
import {
  InvalidMultipartUploadError,
  StorageObjectNotFoundError,
  StorageRangeNotSatisfiableError,
} from './storage.exceptions';

export interface PresignedPart {
  partNumber: number;
  url: string;
}

export interface CompletedPart {
  partNumber: number;
  etag: string;
}

export interface StorageObjectHead {
  contentLength: number;
  contentType: string | undefined;
}

export interface StorageObjectStream {
  body: Readable;
  contentLength: number;
  contentRange: string | undefined;
  contentType: string | undefined;
}

const NOT_FOUND_ERRORS = new Set(['NotFound', 'NoSuchKey', 'NoSuchBucket']);
const INVALID_MULTIPART_ERRORS = new Set([
  'InvalidPart',
  'InvalidPartOrder',
  'NoSuchUpload',
  'EntityTooSmall',
  'MalformedXML',
]);
const BUCKET_EXISTS_ERRORS = new Set([
  'BucketAlreadyOwnedByYou',
  'BucketAlreadyExists',
]);

function s3ErrorName(err: unknown): string | undefined {
  return err instanceof S3ServiceException ? err.name : undefined;
}

@Injectable()
export class StorageService implements OnModuleInit {
  private readonly logger = new Logger(StorageService.name);
  /** Server-side operations, inside the Compose network (S3_ENDPOINT). */
  private readonly client: S3Client;
  /** Signs URLs handed to external clients (S3_PUBLIC_ENDPOINT). */
  private readonly publicClient: S3Client;
  private readonly bucket: string;

  constructor(
    @Inject(storageConfig.KEY)
    config: ConfigType<typeof storageConfig>,
  ) {
    const base = {
      region: config.region,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.accessKey,
        secretAccessKey: config.secretKey,
      },
    };
    this.client = new S3Client({ ...base, endpoint: config.endpoint });
    this.publicClient = new S3Client({
      ...base,
      endpoint: config.publicEndpoint,
    });
    this.bucket = config.bucket;
  }

  async onModuleInit(): Promise<void> {
    await this.ensureBucket();
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      return;
    } catch (err) {
      if (!NOT_FOUND_ERRORS.has(s3ErrorName(err) ?? '')) throw err;
    }
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      this.logger.log(`Created bucket ${this.bucket}`);
    } catch (err) {
      // Another process (API or worker) created it concurrently.
      if (!BUCKET_EXISTS_ERRORS.has(s3ErrorName(err) ?? '')) throw err;
    }
  }

  async createMultipartUpload(
    key: string,
    contentType: string,
  ): Promise<string> {
    const out = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        ContentType: contentType,
      }),
    );
    if (!out.UploadId) {
      throw new InvalidMultipartUploadError('storage returned no UploadId');
    }
    return out.UploadId;
  }

  async presignUploadParts(
    key: string,
    uploadId: string,
    partCount: number,
    expiresIn: number,
  ): Promise<PresignedPart[]> {
    const parts: PresignedPart[] = [];
    for (let partNumber = 1; partNumber <= partCount; partNumber++) {
      const url = await getSignedUrl(
        this.publicClient,
        new UploadPartCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          PartNumber: partNumber,
        }),
        { expiresIn },
      );
      parts.push({ partNumber, url });
    }
    return parts;
  }

  async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: CompletedPart[],
  ): Promise<void> {
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    try {
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: key,
          UploadId: uploadId,
          MultipartUpload: {
            Parts: sorted.map((p) => ({
              PartNumber: p.partNumber,
              ETag: p.etag,
            })),
          },
        }),
      );
    } catch (err) {
      const name = s3ErrorName(err);
      if (name && INVALID_MULTIPART_ERRORS.has(name)) {
        throw new InvalidMultipartUploadError(name);
      }
      throw err;
    }
  }

  async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    await this.client.send(
      new AbortMultipartUploadCommand({
        Bucket: this.bucket,
        Key: key,
        UploadId: uploadId,
      }),
    );
  }

  async headObject(key: string): Promise<StorageObjectHead> {
    try {
      const out = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return {
        contentLength: out.ContentLength ?? 0,
        contentType: out.ContentType,
      };
    } catch (err) {
      if (NOT_FOUND_ERRORS.has(s3ErrorName(err) ?? '')) {
        throw new StorageObjectNotFoundError(key);
      }
      throw err;
    }
  }

  /** Streams an object (optionally a single byte range) without buffering. */
  async getObject(
    key: string,
    range?: { start: number; end: number },
  ): Promise<StorageObjectStream> {
    try {
      const out = await this.client.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Range: range ? `bytes=${range.start}-${range.end}` : undefined,
        }),
      );
      return {
        body: out.Body as Readable,
        contentLength: out.ContentLength ?? 0,
        contentRange: out.ContentRange,
        contentType: out.ContentType,
      };
    } catch (err) {
      const name = s3ErrorName(err) ?? '';
      if (NOT_FOUND_ERRORS.has(name)) throw new StorageObjectNotFoundError(key);
      if (name === 'InvalidRange') {
        throw new StorageRangeNotSatisfiableError(key);
      }
      throw err;
    }
  }

  async putObject(
    key: string,
    body: Buffer,
    contentType: string,
  ): Promise<void> {
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: body,
        ContentType: contentType,
      }),
    );
  }

  async deleteObject(key: string): Promise<void> {
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
    );
  }

  /** Short-lived GET URL on the internal endpoint, used by the worker's FFmpeg. */
  async presignGetObject(key: string, expiresIn: number): Promise<string> {
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      { expiresIn },
    );
  }
}
