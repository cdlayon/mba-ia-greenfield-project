import { ConfigModule } from '@nestjs/config';
import { Test, TestingModule } from '@nestjs/testing';
import { TypeOrmModule } from '@nestjs/typeorm';
import { randomBytes, randomUUID } from 'node:crypto';
import { DataSource, Repository } from 'typeorm';
import { RefreshToken } from '../../auth/entities/refresh-token.entity';
import { VerificationToken } from '../../auth/entities/verification-token.entity';
import { Channel } from '../../channels/entities/channel.entity';
import storageConfig from '../../config/storage.config';
import { StorageObjectNotFoundError } from '../../storage/storage.exceptions';
import { videoSourceKey } from '../../storage/storage.keys';
import { StorageModule } from '../../storage/storage.module';
import { StorageService } from '../../storage/storage.service';
import { createChannelOwner } from '../../test/channel-owner';
import {
  cleanAllTables,
  createTestDataSource,
} from '../../test/create-test-data-source';
import { generateSampleVideo } from '../../test/sample-video';
import { readStream } from '../../test/upload-client';
import { User } from '../../users/entities/user.entity';
import { Video } from '../entities/video.entity';
import { VideoStatus } from '../video-status.enum';
import { FfmpegService } from './ffmpeg.service';
import {
  InvalidVideoFileError,
  VideoNotFoundForProcessingError,
  VideoNotYetProcessableError,
} from './video-processing.errors';
import { VideoProcessingService } from './video-processing.service';

const ALL_ENTITIES = [User, Channel, RefreshToken, VerificationToken, Video];

describe('VideoProcessingService (integration: DB + MinIO + FFmpeg)', () => {
  let module: TestingModule;
  let service: VideoProcessingService;
  let storage: StorageService;
  let dataSource: DataSource;
  let videos: Repository<Video>;
  let sample: Buffer;
  const keys: string[] = [];

  async function createVideo(
    status: VideoStatus,
    content?: Buffer,
  ): Promise<Video> {
    const { channel } = await createChannelOwner(dataSource);
    const id = randomUUID();
    const storageKey = videoSourceKey(id);
    if (content) {
      await storage.putObject(storageKey, content, 'video/mp4');
      keys.push(storageKey, `videos/${id}/thumbnail.jpg`);
    }
    return videos.save(
      videos.create({
        id,
        channel_id: channel.id,
        title: 'Processing test',
        slug: randomBytes(8).toString('base64url'),
        status,
        original_filename: 'sample.mp4',
        content_type: 'video/mp4',
        size_bytes: content?.length ?? 1,
        storage_key: storageKey,
      }),
    );
  }

  beforeAll(async () => {
    module = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
        TypeOrmModule.forRoot(
          createTestDataSource(ALL_ENTITIES, { synchronize: false }).options,
        ),
        TypeOrmModule.forFeature([Video]),
        StorageModule,
      ],
      providers: [VideoProcessingService, FfmpegService],
    }).compile();
    await module.init();

    service = module.get(VideoProcessingService);
    storage = module.get(StorageService);
    dataSource = module.get(DataSource);
    videos = dataSource.getRepository(Video);
    sample = await generateSampleVideo({ durationSeconds: 3 });
  }, 30_000);

  afterAll(async () => {
    for (const key of keys) await storage.deleteObject(key);
    await module.close();
  });

  beforeEach(async () => {
    await cleanAllTables(dataSource);
  });

  it('should extract duration, metadata and thumbnail and set ready', async () => {
    const video = await createVideo(VideoStatus.PROCESSING, sample);

    await expect(service.process(video.id)).resolves.toBe('processed');

    const row = await videos.findOneByOrFail({ id: video.id });
    expect(row.status).toBe(VideoStatus.READY);
    expect(row.duration_seconds).toBeCloseTo(3, 0);
    expect(row.metadata).toMatchObject({
      width: 320,
      height: 240,
      video_codec: 'h264',
    });
    expect(row.thumbnail_key).toBe(`videos/${video.id}/thumbnail.jpg`);
    expect(row.processed_at).toBeInstanceOf(Date);

    const thumb = await storage.getObject(row.thumbnail_key!);
    expect(thumb.contentType).toBe('image/jpeg');
    const bytes = await readStream(thumb.body);
    expect(bytes.subarray(0, 2).toString('hex')).toBe('ffd8');
  }, 30_000);

  it('should reject a corrupt file as InvalidVideoFileError (permanent)', async () => {
    const video = await createVideo(VideoStatus.PROCESSING, randomBytes(8192));

    await expect(service.process(video.id)).rejects.toBeInstanceOf(
      InvalidVideoFileError,
    );
    const row = await videos.findOneByOrFail({ id: video.id });
    expect(row.status).toBe(VideoStatus.PROCESSING); // failure is decided by the processor
    await expect(
      storage.headObject(`videos/${video.id}/thumbnail.jpg`),
    ).rejects.toBeInstanceOf(StorageObjectNotFoundError);
  });

  it('should raise a transient error while the video is still a draft', async () => {
    const video = await createVideo(VideoStatus.DRAFT);

    await expect(service.process(video.id)).rejects.toBeInstanceOf(
      VideoNotYetProcessableError,
    );
  });

  it('should skip videos already ready or failed (idempotent redelivery)', async () => {
    const ready = await createVideo(VideoStatus.READY);
    const failed = await createVideo(VideoStatus.FAILED);

    await expect(service.process(ready.id)).resolves.toBe('skipped');
    await expect(service.process(failed.id)).resolves.toBe('skipped');
  });

  it('should raise a permanent error for a video that no longer exists', async () => {
    await expect(service.process(randomUUID())).rejects.toBeInstanceOf(
      VideoNotFoundForProcessingError,
    );
  });

  it('should mark failed only from processing and persist the reason', async () => {
    const processing = await createVideo(VideoStatus.PROCESSING);
    const ready = await createVideo(VideoStatus.READY);

    await expect(service.markFailed(processing.id, 'boom')).resolves.toBe(true);
    await expect(service.markFailed(ready.id, 'boom')).resolves.toBe(false);

    const failedRow = await videos.findOneByOrFail({ id: processing.id });
    expect(failedRow.status).toBe(VideoStatus.FAILED);
    expect(failedRow.processing_error).toBe('boom');
    const readyRow = await videos.findOneByOrFail({ id: ready.id });
    expect(readyRow.status).toBe(VideoStatus.READY);
  });
});
