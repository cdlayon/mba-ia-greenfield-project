import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { RefreshToken } from '../auth/entities/refresh-token.entity';
import { VerificationToken } from '../auth/entities/verification-token.entity';
import { ChannelsModule } from '../channels/channels.module';
import { Channel } from '../channels/entities/channel.entity';
import appConfig from '../config/app.config';
import queueConfig from '../config/queue.config';
import storageConfig from '../config/storage.config';
import videoConfig from '../config/video.config';
import { StorageModule } from '../storage/storage.module';
import { StorageService } from '../storage/storage.service';
import { createChannelOwner } from '../test/channel-owner';
import {
  cleanAllTables,
  createTestDataSource,
} from '../test/create-test-data-source';
import { putPresignedPart } from '../test/upload-client';
import { User } from '../users/entities/user.entity';
import { Video } from './entities/video.entity';
import { VIDEO_PROCESSING_QUEUE } from './videos.constants';
import { VideosService } from './videos.service';
import { VideoStatus } from './video-status.enum';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];
const MiB = 1024 * 1024;

describe('VideosService (integration: DB + MinIO + Redis)', () => {
  let module: TestingModule;
  let service: VideosService;
  let dataSource: DataSource;
  let storage: StorageService;
  let queue: Queue;
  // Isolated BullMQ prefix: the running video-worker container must not
  // consume the jobs enqueued by this suite.
  const queuePrefix = `test-${randomUUID()}`;

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          load: [appConfig, storageConfig, queueConfig, videoConfig],
        }),
        TypeOrmModule.forRoot(
          createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        ),
        TypeOrmModule.forFeature([Video]),
        BullModule.forRoot({
          connection: {
            host: process.env.REDIS_HOST ?? 'redis',
            port: Number(process.env.REDIS_PORT ?? 6379),
          },
          prefix: queuePrefix,
        }),
        BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE }),
        ChannelsModule,
        StorageModule,
      ],
      providers: [VideosService],
    }).compile();
    await module.init();

    service = module.get(VideosService);
    dataSource = module.get(DataSource);
    storage = module.get(StorageService);
    queue = module.get<Queue>(getQueueToken(VIDEO_PROCESSING_QUEUE));
  });

  afterAll(async () => {
    await queue.obliterate({ force: true });
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  describe('initiateUpload', () => {
    it('should persist a draft linked to the channel and open a real multipart upload', async () => {
      const { user, channel } = await createChannelOwner(dataSource);

      const result = await service.initiateUpload(user.id, {
        title: 'Integration video',
        filename: 'video.mp4',
        content_type: 'video/mp4',
        size_bytes: 6 * MiB,
      });

      const row = await dataSource
        .getRepository(Video)
        .findOneByOrFail({ id: result.video.id });
      expect(row.status).toBe(VideoStatus.DRAFT);
      expect(row.channel_id).toBe(channel.id);
      expect(row.slug).toBe(result.video.slug);
      expect(row.storage_key).toBe(`videos/${row.id}/source`);
      expect(row.upload_id).toBe(result.upload.upload_id);
      expect(result.upload.parts).toHaveLength(1); // 6 MiB < 100 MiB part size

      const url = new URL(result.upload.parts[0].url);
      expect(url.host).toBe('minio:9000');
      await expect(
        putPresignedPart(result.upload.parts[0].url, randomBytes(1024)),
      ).resolves.toMatch(/^".+"$/);

      await storage.abortMultipartUpload(row.storage_key, row.upload_id!);
    });

    it('should give two uploads different slugs', async () => {
      const { user } = await createChannelOwner(dataSource);
      const body = {
        title: 'Same title',
        filename: 'a.mp4',
        content_type: 'video/mp4',
        size_bytes: 1024,
      };

      const a = await service.initiateUpload(user.id, body);
      const b = await service.initiateUpload(user.id, body);

      expect(a.video.slug).not.toBe(b.video.slug);
    });
  });
});
