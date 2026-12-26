import { randomBytes } from 'node:crypto';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import request from 'supertest';
import { App } from 'supertest/types';
import { DataSource } from 'typeorm';
import { AppModule } from '../src/app.module';
import { DomainExceptionFilter } from '../src/common/filters/domain-exception.filter';
import { ValidationExceptionFilter } from '../src/common/filters/validation-exception.filter';
import { createChannelOwner } from '../src/test/channel-owner';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { generateSampleVideo } from '../src/test/sample-video';
import { uploadFileInParts } from '../src/test/upload-client';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/video-status.enum';

/**
 * Full Phase 03 flow against the real Compose stack (phase-03-videos/TD-10):
 * client â†’ presigned multipart upload straight to MinIO â†’ completion â†’
 * BullMQ job on Redis â†’ the REAL `video-worker` container (FFmpeg) â†’
 * status ready/failed in Postgres â†’ range streaming, download, thumbnail.
 * Requires `docker compose up -d` (including video-worker).
 */

const MIN_PART_SIZE = 5 * 1024 * 1024;
const POLL_INTERVAL_MS = 500;
const POLL_TIMEOUT_MS = 90_000;

jest.setTimeout(180_000);

describe('Video upload â†’ processing â†’ streaming (e2e, real worker)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let throttlerStorage: ThrottlerStorageService;
  const originalPartSize = process.env.VIDEO_UPLOAD_PART_SIZE_BYTES;

  async function ownerToken(): Promise<string> {
    const { user } = await createChannelOwner(dataSource);
    return jwtService.signAsync({ sub: user.id, email: user.email });
  }

  async function uploadAndComplete(
    token: string,
    file: Buffer,
  ): Promise<{ slug: string; id: string; partCount: number }> {
    const started = await request(app.getHttpServer())
      .post('/videos')
      .set('Authorization', `Bearer ${token}`)
      .send({
        title: 'Full flow',
        filename: 'sample.mp4',
        content_type: 'video/mp4',
        size_bytes: file.length,
      })
      .expect(201);
    expect(started.body.video.status).toBe('draft');

    const parts = await uploadFileInParts(
      file,
      (started.body as UploadSession).upload.part_size_bytes,
      (started.body as UploadSession).upload.parts,
    );
    const completed = await request(app.getHttpServer())
      .post(`/videos/${started.body.video.id}/upload-completion`)
      .set('Authorization', `Bearer ${token}`)
      .send({ parts })
      .expect(202);
    expect(completed.body.status).toBe('processing');

    return {
      slug: started.body.video.slug,
      id: started.body.video.id,
      partCount: started.body.upload.part_count,
    };
  }

  async function waitForTerminalStatus(slug: string): Promise<any> {
    const deadline = Date.now() + POLL_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const res = await request(app.getHttpServer())
        .get(`/videos/${slug}`)
        .expect(200);
      if (res.body.status === 'ready' || res.body.status === 'failed') {
        return res.body;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    throw new Error(
      `Video ${slug} did not finish processing â€” is the video-worker container running?`,
    );
  }

  beforeAll(async () => {
    // Part size only affects presigning in this in-process API (not the worker):
    // the minimum S3 part size makes a small sample span several parts.
    process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = String(MIN_PART_SIZE);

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
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    jwtService = moduleFixture.get(JwtService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
  });

  afterAll(async () => {
    await app.close();
    if (originalPartSize === undefined) {
      delete process.env.VIDEO_UPLOAD_PART_SIZE_BYTES;
    } else {
      process.env.VIDEO_UPLOAD_PART_SIZE_BYTES = originalPartSize;
    }
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  it('should upload in parts, process with the worker and stream/download the result', async () => {
    const sample = await generateSampleVideo({
      durationSeconds: 4,
      width: 640,
      height: 360,
      highEntropy: true,
    });
    expect(sample.length).toBeGreaterThan(MIN_PART_SIZE);
    const token = await ownerToken();

    const { slug, id, partCount } = await uploadAndComplete(token, sample);
    expect(partCount).toBeGreaterThanOrEqual(2);

    const video = await waitForTerminalStatus(slug);
    expect(video.status).toBe('ready');
    expect(video.processing_error).toBeNull();
    expect(video.size_bytes).toBe(sample.length);
    expect(video.duration_seconds).toBeCloseTo(4, 0);
    expect(video.metadata).toMatchObject({
      width: 640,
      height: 360,
      video_codec: 'h264',
      audio_codec: 'aac',
    });
    expect(video.thumbnail_url).toMatch(
      new RegExp(`/videos/${slug}/thumbnail$`),
    );

    const row = await dataSource.getRepository(Video).findOneByOrFail({ id });
    expect(row.status).toBe(VideoStatus.READY);
    expect(row.processed_at).toBeInstanceOf(Date);

    const ranged = await request(app.getHttpServer())
      .get(`/videos/${slug}/stream`)
      .set('Range', 'bytes=0-1023')
      .buffer(true)
      .parse(binaryParser)
      .expect(206);
    expect(ranged.headers['content-range']).toBe(
      `bytes 0-1023/${sample.length}`,
    );
    expect((ranged.body as Buffer).equals(sample.subarray(0, 1024))).toBe(true);

    const downloaded = await request(app.getHttpServer())
      .get(`/videos/${slug}/download`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect((downloaded.body as Buffer).equals(sample)).toBe(true);

    const thumb = await request(app.getHttpServer())
      .get(`/videos/${slug}/thumbnail`)
      .buffer(true)
      .parse(binaryParser)
      .expect(200);
    expect(thumb.headers['content-type']).toContain('image/jpeg');
    expect((thumb.body as Buffer).subarray(0, 2).toString('hex')).toBe('ffd8');
  });

  it('should end a corrupt upload as failed with the reason, without retries', async () => {
    const token = await ownerToken();

    const { slug } = await uploadAndComplete(token, randomBytes(64 * 1024));

    const video = await waitForTerminalStatus(slug);
    expect(video.status).toBe('failed');
    expect(video.processing_error).toContain('Invalid video file');
    expect(video.processing_error).not.toContain('X-Amz-Signature');
    expect(video.thumbnail_url).toBeNull();

    await request(app.getHttpServer())
      .get(`/videos/${slug}/stream`)
      .expect(409);
  });
});

/** Shape of the POST /videos response used by the upload client. */
interface UploadSession {
  upload: {
    part_size_bytes: number;
    parts: { part_number: number; url: string }[];
  };
}

/** Collects a binary response body into a Buffer (superagent parser signature). */
function binaryParser(
  res: any,
  callback: (err: Error | null, body: any) => void,
): void {
  const chunks: Buffer[] = [];
  res.on('data', (chunk: Buffer) => chunks.push(chunk));
  res.on('end', () => callback(null, Buffer.concat(chunks)));
}
