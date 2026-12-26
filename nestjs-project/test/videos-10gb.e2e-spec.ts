import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { StorageService } from '../src/storage/storage.service';
import { createChannelOwner } from '../src/test/channel-owner';
import { generateSampleVideo } from '../src/test/sample-video';
import { putPresignedPart } from '../src/test/upload-client';
import { Video } from '../src/videos/entities/video.entity';

/**
 * Opt-in load test of the "upload de até 10GB" deliverable (phase-03-videos/TD-02, TD-09).
 * Run with: docker compose exec -e RUN_10GB_TEST=1 nestjs-api npm run test:e2e -- test/videos-10gb
 *
 * Uploads exactly VIDEO_MAX_SIZE_BYTES (10 GiB) through the real flow — presigned
 * multipart PUTs straight to MinIO, completion, real video-worker processing —
 * then verifies a range read beyond 4 GiB and a byte-exact (SHA-256) download.
 * Parts are generated in memory (a real MP4 followed by zero padding), so no
 * 10 GiB file is written to disk; only MinIO stores the object, and it is
 * deleted at the end.
 */

const TEN_GIB = 10 * 1024 * 1024 * 1024;
const run = process.env.RUN_10GB_TEST === '1' ? describe : describe.skip;

jest.setTimeout(60 * 60 * 1000);

run('10 GiB upload (e2e, opt-in, real infrastructure)', () => {
  let app: INestApplication<App>;
  let baseUrl: string;
  let dataSource: DataSource;
  let storage: StorageService;
  let token: string;
  let header: Buffer;
  let zeros: Buffer;
  let partSize: number;
  let videoId: string | undefined;

  /** Content of part n (1-based): MP4 header bytes first, zeros afterwards. */
  function part(n: number, count: number): Buffer {
    const size = n === count ? TEN_GIB - (count - 1) * partSize : partSize;
    if (n !== 1) return zeros.subarray(0, size);
    const first = Buffer.alloc(size);
    header.copy(first);
    return first;
  }

  beforeAll(async () => {
    const moduleFixture = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(
      new DomainExceptionFilter(),
      new ValidationExceptionFilter(),
    );
    await app.listen(0);
    const server = app.getHttpServer() as unknown as Server;
    const { port } = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;

    dataSource = app.get(DataSource);
    storage = app.get(StorageService);
    const { user } = await createChannelOwner(dataSource);
    token = await app
      .get(JwtService)
      .signAsync({ sub: user.id, email: user.email });
    header = await generateSampleVideo({ durationSeconds: 3 });
  });

  afterAll(async () => {
    if (videoId) {
      const video = await dataSource
        .getRepository(Video)
        .findOneBy({ id: videoId });
      if (video) {
        await storage.deleteObject(video.storage_key);
        if (video.thumbnail_key)
          await storage.deleteObject(video.thumbnail_key);
        await dataSource.getRepository(Video).delete(video.id);
      }
    }
    await app.close();
  });

  it('should upload, process, range-read and download exactly 10 GiB', async () => {
    const started = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: '10 GiB upload',
        filename: 'ten-gib.mp4',
        content_type: 'video/mp4',
        size_bytes: TEN_GIB,
      })
      .expect(201);
    const upload = (
      started.body as {
        upload: {
          part_size_bytes: number;
          part_count: number;
          parts: { part_number: number; url: string }[];
        };
      }
    ).upload;
    videoId = (started.body as { video: { id: string } }).video.id;
    const slug = (started.body as { video: { slug: string } }).video.slug;
    partSize = upload.part_size_bytes;
    zeros = Buffer.alloc(partSize);

    const uploadStart = Date.now();
    const uploadHash = createHash('sha256');
    const parts: { part_number: number; etag: string }[] = [];
    for (const p of upload.parts) {
      const body = part(p.part_number, upload.part_count);
      uploadHash.update(body);
      parts.push({
        part_number: p.part_number,
        etag: await putPresignedPart(p.url, body),
      });
    }
    const uploadSeconds = (Date.now() - uploadStart) / 1000;

    const completed = await request(app.getHttpServer())
      .post(`/videos/${videoId}/upload-completion`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts })
      .expect(202);
    expect(completed.body.size_bytes).toBe(TEN_GIB);

    let video: { status: string; duration_seconds: number | null } = {
      status: 'processing',
      duration_seconds: null,
    };
    const deadline = Date.now() + 10 * 60 * 1000;
    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}`)
        .expect(200);
      video = res.body;
      if (video.status !== 'processing') break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(video.status).toBe('ready');
    expect(video.duration_seconds).toBeCloseTo(3, 0);

    const offset = 5 * 1024 * 1024 * 1024; // beyond 4 GiB
    const ranged = await fetch(`${baseUrl}/videos/${slug}/stream`, {
      headers: { Range: `bytes=${offset}-${offset + 1023}` },
    });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('content-range')).toBe(
      `bytes ${offset}-${offset + 1023}/${TEN_GIB}`,
    );
    expect(Buffer.from(await ranged.arrayBuffer()).length).toBe(1024);

    const downloadStart = Date.now();
    const download = await fetch(`${baseUrl}/videos/${slug}/download`);
    expect(download.status).toBe(200);
    const downloadHash = createHash('sha256');
    let downloaded = 0;
    for await (const chunk of download.body as unknown as AsyncIterable<Uint8Array>) {
      downloadHash.update(chunk);
      downloaded += chunk.length;
    }
    const downloadSeconds = (Date.now() - downloadStart) / 1000;

    expect(downloaded).toBe(TEN_GIB);
    expect(downloadHash.digest('hex')).toBe(uploadHash.digest('hex'));

    console.log(
      `10 GiB: ${upload.part_count} parts, upload ${uploadSeconds.toFixed(1)}s, ` +
        `download ${downloadSeconds.toFixed(1)}s, API RSS ${(process.memoryUsage().rss / 1024 / 1024).toFixed(0)} MiB`,
    );
  });
});
