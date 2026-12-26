import { randomBytes, randomUUID } from 'node:crypto';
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
import { StorageService } from '../src/storage/storage.service';
import { createChannelOwner } from '../src/test/channel-owner';
import { cleanAllTables } from '../src/test/create-test-data-source';
import { uploadFileInParts } from '../src/test/upload-client';
import { Video } from '../src/videos/entities/video.entity';
import { VideoStatus } from '../src/videos/video-status.enum';

const TEN_GIB = 10 * 1024 * 1024 * 1024;

describe('Videos (e2e)', () => {
  let app: INestApplication<App>;
  let dataSource: DataSource;
  let jwtService: JwtService;
  let throttlerStorage: ThrottlerStorageService;
  let storage: StorageService;

  async function ownerToken(): Promise<{ token: string; channelId: string }> {
    const { user, channel } = await createChannelOwner(dataSource);
    const token = await jwtService.signAsync({
      sub: user.id,
      email: user.email,
    });
    return { token, channelId: channel.id };
  }

  const validBody = {
    title: 'E2E video',
    filename: 'clip.mp4',
    content_type: 'video/mp4',
    size_bytes: 1024,
  };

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
    await app.init();

    dataSource = moduleFixture.get(DataSource);
    jwtService = moduleFixture.get(JwtService);
    throttlerStorage =
      moduleFixture.get<ThrottlerStorageService>(ThrottlerStorage);
    storage = moduleFixture.get(StorageService);
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
    throttlerStorage.storage.clear();
  });

  describe('POST /videos (start upload)', () => {
    it('should create a draft and return presigned part URLs on the storage host', async () => {
      const { token, channelId } = await ownerToken();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send(validBody)
        .expect(201);

      expect(res.body.video).toMatchObject({
        title: 'E2E video',
        status: 'draft',
        size_bytes: 1024,
        thumbnail_url: null,
      });
      expect(res.body.video.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(res.body.video.url).toContain(`/videos/${res.body.video.slug}`);
      expect(res.body.upload.part_count).toBe(1);
      expect(
        new URL((res.body as UploadSession).upload.parts[0].url).host,
      ).toBe('minio:9000');

      const row = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: res.body.video.id });
      expect(row.status).toBe(VideoStatus.DRAFT);
      expect(row.channel_id).toBe(channelId);
    });

    it('should accept a 10 GiB declaration without receiving any file bytes', async () => {
      const { token } = await ownerToken();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validBody, size_bytes: TEN_GIB })
        .expect(201);

      expect(res.body.upload.part_count).toBe(103); // ceil(10 GiB / 100 MiB)
      expect(res.body.upload.parts).toHaveLength(103);
    });

    it('should return 413 VIDEO_TOO_LARGE above 10 GiB', async () => {
      const { token } = await ownerToken();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validBody, size_bytes: TEN_GIB + 1 })
        .expect(413);

      expect(res.body.error).toBe('VIDEO_TOO_LARGE');
    });

    it('should return 401 without an access token', async () => {
      await request(app.getHttpServer())
        .post('/videos')
        .send(validBody)
        .expect(401);
    });

    it('should return 400 for an unsupported content type', async () => {
      const { token } = await ownerToken();

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validBody, content_type: 'application/pdf' })
        .expect(400);

      expect(res.body.error).toBe('VALIDATION_ERROR');
    });

    it('should return 400 when the title is missing', async () => {
      const { token } = await ownerToken();
      const withoutTitle: Partial<typeof validBody> = { ...validBody };
      delete withoutTitle.title;

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send(withoutTitle)
        .expect(400);

      expect(res.body.error).toBe('VALIDATION_ERROR');
    });
  });

  describe('POST /videos/:id/upload-completion', () => {
    async function startAndUpload(token: string, file: Buffer) {
      const started = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send({ ...validBody, size_bytes: file.length })
        .expect(201);
      const parts = await uploadFileInParts(
        file,
        (started.body as UploadSession).upload.part_size_bytes,
        (started.body as UploadSession).upload.parts,
      );
      return { videoId: started.body.video.id as string, parts };
    }

    it('should return 202 and move the video to processing', async () => {
      const { token } = await ownerToken();
      const { videoId, parts } = await startAndUpload(token, randomBytes(4096));

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-completion`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts })
        .expect(202);

      expect(res.body.status).toBe('processing');
      expect(res.body.size_bytes).toBe(4096);
    });

    it("should return 403 when completing another user's video", async () => {
      const owner = await ownerToken();
      const intruder = await ownerToken();
      const { videoId, parts } = await startAndUpload(
        owner.token,
        randomBytes(1024),
      );

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-completion`)
        .set('Authorization', `Bearer ${intruder.token}`)
        .send({ parts })
        .expect(403);

      expect(res.body.error).toBe('VIDEO_ACCESS_DENIED');
    });

    it('should return 404 for an unknown video id', async () => {
      const { token } = await ownerToken();

      const res = await request(app.getHttpServer())
        .post(`/videos/${randomUUID()}/upload-completion`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ part_number: 1, etag: '"x"' }] })
        .expect(404);

      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('should return 409 when the upload was already completed', async () => {
      const { token } = await ownerToken();
      const { videoId, parts } = await startAndUpload(token, randomBytes(1024));
      await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-completion`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts })
        .expect(202);

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-completion`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts })
        .expect(409);

      expect(res.body.error).toBe('INVALID_VIDEO_STATUS');
    });

    it('should return 400 INVALID_UPLOAD_PARTS for a wrong ETag', async () => {
      const { token } = await ownerToken();
      const { videoId } = await startAndUpload(token, randomBytes(1024));

      const res = await request(app.getHttpServer())
        .post(`/videos/${videoId}/upload-completion`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          parts: [
            { part_number: 1, etag: '"00000000000000000000000000000000"' },
          ],
        })
        .expect(400);

      expect(res.body.error).toBe('INVALID_UPLOAD_PARTS');
    });

    it('should return 400 for a malformed id or empty parts list', async () => {
      const { token } = await ownerToken();

      await request(app.getHttpServer())
        .post('/videos/not-a-uuid/upload-completion')
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [{ part_number: 1, etag: '"x"' }] })
        .expect(400);
      await request(app.getHttpServer())
        .post(`/videos/${randomUUID()}/upload-completion`)
        .set('Authorization', `Bearer ${token}`)
        .send({ parts: [] })
        .expect(400);
    });
  });

  describe('public read, stream, download and thumbnail', () => {
    let source: Buffer;
    let thumbnail: Buffer;

    async function seedVideo(status: VideoStatus): Promise<Video> {
      const { channel } = await createChannelOwner(dataSource);
      const id = randomUUID();
      const video = dataSource.getRepository(Video).create({
        id,
        channel_id: channel.id,
        title: 'Seeded',
        slug: randomBytes(8).toString('base64url'),
        status,
        original_filename: 'my clip.mp4',
        content_type: 'video/mp4',
        size_bytes: source.length,
        storage_key: `videos/${id}/source`,
        thumbnail_key:
          status === VideoStatus.READY ? `videos/${id}/thumbnail.jpg` : null,
        duration_seconds: status === VideoStatus.READY ? 3 : null,
      });
      await storage.putObject(video.storage_key, source, 'video/mp4');
      if (video.thumbnail_key) {
        await storage.putObject(video.thumbnail_key, thumbnail, 'image/jpeg');
      }
      return dataSource.getRepository(Video).save(video);
    }

    beforeAll(() => {
      source = randomBytes(64 * 1024);
      thumbnail = Buffer.concat([
        Buffer.from('ffd8ffe0', 'hex'),
        randomBytes(512),
      ]);
    });

    it('should read a video anonymously by its unique URL', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}`)
        .expect(200);

      expect(res.body).toMatchObject({
        id: video.id,
        slug: video.slug,
        status: 'ready',
        duration_seconds: 3,
      });
      expect(res.body.stream_url).toMatch(
        new RegExp(`/videos/${video.slug}/stream$`),
      );
      expect(res.body.thumbnail_url).toMatch(
        new RegExp(`/videos/${video.slug}/thumbnail$`),
      );
      expect(res.body).not.toHaveProperty('storage_key');
      expect(res.body).not.toHaveProperty('upload_id');
    });

    it('should return 404 for an unknown slug', async () => {
      const res = await request(app.getHttpServer())
        .get('/videos/doesNotExis')
        .expect(404);

      expect(res.body.error).toBe('VIDEO_NOT_FOUND');
    });

    it('should stream a byte range with 206 Partial Content', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}/stream`)
        .set('Range', 'bytes=0-99')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);

      expect(res.headers['content-range']).toBe(`bytes 0-99/${source.length}`);
      expect(res.headers['accept-ranges']).toBe('bytes');
      expect(res.headers['content-type']).toContain('video/mp4');
      expect(res.headers['content-length']).toBe('100');
      expect((res.body as Buffer).equals(source.subarray(0, 100))).toBe(true);
    });

    it('should serve a seek in the middle of the file', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}/stream`)
        .set('Range', 'bytes=32768-')
        .buffer(true)
        .parse(binaryParser)
        .expect(206);

      expect(res.headers['content-range']).toBe(
        `bytes 32768-${source.length - 1}/${source.length}`,
      );
      expect((res.body as Buffer).equals(source.subarray(32768))).toBe(true);
    });

    it('should stream the whole file with 200 when no Range is sent', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}/stream`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect(res.headers['accept-ranges']).toBe('bytes');
      expect((res.body as Buffer).equals(source)).toBe(true);
    });

    it('should return 416 for a range beyond the end of the file', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}/stream`)
        .set('Range', `bytes=${source.length}-`)
        .expect(416);

      expect(res.body.error).toBe('RANGE_NOT_SATISFIABLE');
    });

    it('should download the original file as an attachment', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}/download`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect(res.headers['content-disposition']).toBe(
        'attachment; filename="my%20clip.mp4"',
      );
      expect((res.body as Buffer).equals(source)).toBe(true);
    });

    it('should serve the thumbnail as image/jpeg', async () => {
      const video = await seedVideo(VideoStatus.READY);

      const res = await request(app.getHttpServer())
        .get(`/videos/${video.slug}/thumbnail`)
        .buffer(true)
        .parse(binaryParser)
        .expect(200);

      expect(res.headers['content-type']).toContain('image/jpeg');
      expect((res.body as Buffer).equals(thumbnail)).toBe(true);
    });

    it('should return 409 VIDEO_NOT_READY while the video is processing', async () => {
      const video = await seedVideo(VideoStatus.PROCESSING);

      for (const path of ['stream', 'download', 'thumbnail']) {
        const res = await request(app.getHttpServer())
          .get(`/videos/${video.slug}/${path}`)
          .expect(409);
        expect(res.body.error).toBe('VIDEO_NOT_READY');
      }
    });

    it('should not rate-limit read endpoints (players issue many range requests)', async () => {
      const video = await seedVideo(VideoStatus.READY);

      for (let i = 0; i < 15; i++) {
        await request(app.getHttpServer())
          .get(`/videos/${video.slug}/stream`)
          .set('Range', `bytes=${i}-${i}`)
          .expect(206);
      }
    });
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
