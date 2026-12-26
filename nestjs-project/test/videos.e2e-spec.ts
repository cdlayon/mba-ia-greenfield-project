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
      expect(new URL(res.body.upload.parts[0].url).host).toBe('minio:9000');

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
        started.body.upload.part_size_bytes,
        started.body.upload.parts,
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
});
