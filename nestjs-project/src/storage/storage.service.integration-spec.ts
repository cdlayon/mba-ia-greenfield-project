import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { randomBytes, randomUUID } from 'node:crypto';
import storageConfig from '../config/storage.config';
import {
  putPresignedPart as putPart,
  readStream as readAll,
} from '../test/upload-client';
import {
  InvalidMultipartUploadError,
  StorageObjectNotFoundError,
} from './storage.exceptions';
import { StorageModule } from './storage.module';
import { StorageService } from './storage.service';

const MIN_PART_SIZE = 5 * 1024 * 1024;

describe('StorageService (integration, real MinIO)', () => {
  let module: TestingModule;
  let storage: StorageService;
  const createdKeys: string[] = [];

  const newKey = (): string => {
    const key = `test/${randomUUID()}/object`;
    createdKeys.push(key);
    return key;
  };

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        StorageModule,
      ],
    }).compile();
    await module.init(); // runs onModuleInit → ensureBucket
    storage = module.get(StorageService);
  });

  afterAll(async () => {
    for (const key of createdKeys) {
      await storage.deleteObject(key);
    }
    await module.close();
  });

  it('should be idempotent when ensuring the bucket exists', async () => {
    await expect(storage.ensureBucket()).resolves.toBeUndefined();
    await expect(storage.ensureBucket()).resolves.toBeUndefined();
  });

  it('should assemble an object from parts PUT directly to presigned URLs', async () => {
    const key = newKey();
    const part1 = randomBytes(MIN_PART_SIZE);
    const part2 = randomBytes(1024);
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');

    const urls = await storage.presignUploadParts(key, uploadId, 2, 600);
    expect(urls.map((u) => u.partNumber)).toEqual([1, 2]);
    expect(new URL(urls[0].url).host).toBe('minio:9000');

    const etag1 = await putPart(urls[0].url, part1);
    const etag2 = await putPart(urls[1].url, part2);
    await storage.completeMultipartUpload(key, uploadId, [
      { partNumber: 2, etag: etag2 },
      { partNumber: 1, etag: etag1 },
    ]);

    const head = await storage.headObject(key);
    expect(head.contentLength).toBe(part1.length + part2.length);
    expect(head.contentType).toBe('video/mp4');
  });

  it('should reject completion with an invalid ETag', async () => {
    const key = newKey();
    const uploadId = await storage.createMultipartUpload(key, 'video/mp4');
    const [part] = await storage.presignUploadParts(key, uploadId, 1, 600);
    await putPart(part.url, randomBytes(128));

    await expect(
      storage.completeMultipartUpload(key, uploadId, [
        { partNumber: 1, etag: '"00000000000000000000000000000000"' },
      ]),
    ).rejects.toBeInstanceOf(InvalidMultipartUploadError);

    await storage.abortMultipartUpload(key, uploadId);
  });

  it('should return exactly the requested byte range', async () => {
    const key = newKey();
    const content = randomBytes(4096);
    await storage.putObject(key, content, 'application/octet-stream');

    const out = await storage.getObject(key, { start: 100, end: 199 });
    const bytes = await readAll(out.body);

    expect(out.contentLength).toBe(100);
    expect(out.contentRange).toBe(`bytes 100-199/${content.length}`);
    expect(bytes.equals(content.subarray(100, 200))).toBe(true);
  });

  it('should stream the full object when no range is given', async () => {
    const key = newKey();
    const content = randomBytes(2048);
    await storage.putObject(key, content, 'image/jpeg');

    const out = await storage.getObject(key);
    const bytes = await readAll(out.body);

    expect(out.contentType).toBe('image/jpeg');
    expect(bytes.equals(content)).toBe(true);
  });

  it('should produce a presigned GET URL readable inside the network', async () => {
    const key = newKey();
    const content = randomBytes(512);
    await storage.putObject(key, content, 'application/octet-stream');

    const url = await storage.presignGetObject(key, 60);
    const res = await fetch(url);

    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(content)).toBe(true);
  });

  it('should raise StorageObjectNotFoundError for a missing key', async () => {
    const key = `test/${randomUUID()}/missing`;
    await expect(storage.headObject(key)).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
    await expect(storage.getObject(key)).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });

  it('should delete an object', async () => {
    const key = `test/${randomUUID()}/to-delete`;
    await storage.putObject(key, randomBytes(16), 'application/octet-stream');

    await storage.deleteObject(key);

    await expect(storage.headObject(key)).rejects.toBeInstanceOf(
      StorageObjectNotFoundError,
    );
  });
});
