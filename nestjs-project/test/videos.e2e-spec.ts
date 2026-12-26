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
      const { title: _title, ...withoutTitle } = validBody;

      const res = await request(app.getHttpServer())
        .post('/videos')
        .set('Authorization', `Bearer ${token}`)
        .send(withoutTitle)
        .expect(400);

      expect(res.body.error).toBe('VALIDATION_ERROR');
    });
  });
});
