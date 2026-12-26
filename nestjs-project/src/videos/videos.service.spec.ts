import { getQueueToken } from '@nestjs/bullmq';
import { Readable } from 'node:stream';
import { Test } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, QueryFailedError } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import appConfig from '../config/app.config';
import videoConfig from '../config/video.config';
import { InvalidMultipartUploadError } from '../storage/storage.exceptions';
import { StorageService } from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { Video } from './entities/video.entity';
import { PROCESS_VIDEO_JOB, VIDEO_PROCESSING_QUEUE } from './videos.constants';
import {
  ChannelNotFoundException,
  InvalidUploadPartsException,
  InvalidVideoStatusException,
  RangeNotSatisfiableException,
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoNotReadyException,
  VideoTooLargeException,
} from './videos.exceptions';
import { VideosService } from './videos.service';
import { VideoStatus } from './video-status.enum';

const MiB = 1024 * 1024;
const CONFIG = {
  maxSizeBytes: 10 * 1024 * MiB,
  uploadPartSizeBytes: 100 * MiB,
  uploadUrlExpirationSeconds: 3600,
  processingAttempts: 3,
};

function uniqueViolation(column: string): QueryFailedError {
  const err = new QueryFailedError('INSERT', [], new Error('dup')) as any;
  err.code = '23505';
  err.detail = `Key (${column})=(x) already exists.`;
  return err;
}

describe('VideosService', () => {
  let service: VideosService;
  const videoRepository = {
    exists: jest.fn(),
    create: jest.fn((v: Partial<Video>) => v),
    save: jest.fn(),
    findOne: jest.fn(),
    findOneByOrFail: jest.fn(),
    update: jest.fn(),
  };
  const channelsService = { findByUserId: jest.fn() };
  const storageService = {
    createMultipartUpload: jest.fn(),
    abortMultipartUpload: jest.fn(),
    presignUploadParts: jest.fn(),
    completeMultipartUpload: jest.fn(),
    headObject: jest.fn(),
    deleteObject: jest.fn(),
    getObject: jest.fn(),
  };
  const manager = { update: jest.fn() };
  const dataSource = {
    transaction: jest.fn((cb: (m: typeof manager) => Promise<unknown>) =>
      cb(manager),
    ),
  };
  const queue = { add: jest.fn() };

  const dto: CreateVideoDto = {
    title: 'My video',
    filename: 'clip.mp4',
    content_type: 'video/mp4',
    size_bytes: 250 * MiB,
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    channelsService.findByUserId.mockResolvedValue({ id: 'channel-1' });
    storageService.createMultipartUpload.mockResolvedValue('upload-1');
    storageService.presignUploadParts.mockImplementation(
      (_key: string, _id: string, count: number) =>
        Promise.resolve(
          Array.from({ length: count }, (_, i) => ({
            partNumber: i + 1,
            url: `http://minio:9000/part/${i + 1}`,
          })),
        ),
    );
    videoRepository.exists.mockResolvedValue(false);
    videoRepository.save.mockImplementation((v: Partial<Video>) =>
      Promise.resolve({ ...v, created_at: new Date(), updated_at: new Date() }),
    );

    const module = await Test.createTestingModule({
      providers: [
        VideosService,
        { provide: getRepositoryToken(Video), useValue: videoRepository },
        { provide: ChannelsService, useValue: channelsService },
        { provide: StorageService, useValue: storageService },
        { provide: videoConfig.KEY, useValue: CONFIG },
        { provide: appConfig.KEY, useValue: { url: 'http://api.test' } },
        { provide: DataSource, useValue: dataSource },
        { provide: getQueueToken(VIDEO_PROCESSING_QUEUE), useValue: queue },
      ],
    }).compile();
    service = module.get(VideosService);
  });

  describe('initiateUpload', () => {
    it('should pre-register a draft and return one presigned URL per part', async () => {
      const result = await service.initiateUpload('user-1', dto);

      const saved = videoRepository.save.mock.calls[0][0] as Video;
      expect(saved.status).toBe(VideoStatus.DRAFT);
      expect(saved.channel_id).toBe('channel-1');
      expect(saved.storage_key).toBe(`videos/${saved.id}/source`);
      expect(saved.upload_id).toBe('upload-1');
      expect(saved.slug).toMatch(/^[A-Za-z0-9_-]{11}$/);
      expect(result.upload.part_count).toBe(3); // ceil(250 / 100)
      expect(result.upload.parts).toHaveLength(3);
      expect(result.upload.part_size_bytes).toBe(100 * MiB);
      expect(result.video.url).toBe(`http://api.test/videos/${saved.slug}`);
      expect(result.video.thumbnail_url).toBeNull();
    });

    it('should accept exactly the maximum size', async () => {
      await expect(
        service.initiateUpload('user-1', {
          ...dto,
          size_bytes: CONFIG.maxSizeBytes,
        }),
      ).resolves.toBeDefined();
    });

    it('should reject a declared size above the maximum', async () => {
      await expect(
        service.initiateUpload('user-1', {
          ...dto,
          size_bytes: CONFIG.maxSizeBytes + 1,
        }),
      ).rejects.toBeInstanceOf(VideoTooLargeException);
      expect(storageService.createMultipartUpload).not.toHaveBeenCalled();
    });

    it('should reject a user without a channel', async () => {
      channelsService.findByUserId.mockResolvedValue(null);

      await expect(
        service.initiateUpload('user-1', dto),
      ).rejects.toBeInstanceOf(ChannelNotFoundException);
    });

    it('should retry with a new slug when the pre-check finds a collision', async () => {
      videoRepository.exists
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(false);

      await service.initiateUpload('user-1', dto);

      expect(videoRepository.exists).toHaveBeenCalledTimes(2);
      expect(videoRepository.save).toHaveBeenCalledTimes(1);
    });

    it('should retry when the insert hits a concurrent slug unique violation', async () => {
      videoRepository.save.mockRejectedValueOnce(uniqueViolation('slug'));

      await service.initiateUpload('user-1', dto);

      expect(videoRepository.save).toHaveBeenCalledTimes(2);
    });

    it('should abort the multipart upload when the draft cannot be saved', async () => {
      videoRepository.save.mockRejectedValue(new Error('db down'));

      await expect(service.initiateUpload('user-1', dto)).rejects.toThrow(
        'db down',
      );
      expect(storageService.abortMultipartUpload).toHaveBeenCalledWith(
        expect.stringMatching(/^videos\/.+\/source$/),
        'upload-1',
      );
    });
  });

  describe('completeUpload', () => {
    const completeDto: CompleteUploadDto = {
      parts: [
        { part_number: 2, etag: '"b"' },
        { part_number: 1, etag: '"a"' },
      ],
    };
    const draft = (overrides: Partial<Video> = {}): Partial<Video> => ({
      id: 'video-1',
      slug: 'abcdefghijk',
      status: VideoStatus.DRAFT,
      storage_key: 'videos/video-1/source',
      upload_id: 'upload-1',
      channel: { user_id: 'user-1' } as Video['channel'],
      ...overrides,
    });

    beforeEach(() => {
      videoRepository.findOne.mockResolvedValue(draft());
      storageService.headObject.mockResolvedValue({ contentLength: 2048 });
      manager.update.mockResolvedValue({ affected: 1 });
      videoRepository.findOneByOrFail.mockResolvedValue({
        ...draft(),
        status: VideoStatus.PROCESSING,
      });
    });

    it('should complete the multipart upload, move to processing and enqueue the job', async () => {
      const result = await service.completeUpload(
        'user-1',
        'video-1',
        completeDto,
      );

      expect(storageService.completeMultipartUpload).toHaveBeenCalledWith(
        'videos/video-1/source',
        'upload-1',
        [
          { partNumber: 2, etag: '"b"' },
          { partNumber: 1, etag: '"a"' },
        ],
      );
      expect(manager.update).toHaveBeenCalledWith(
        Video,
        { id: 'video-1', status: VideoStatus.DRAFT },
        {
          status: VideoStatus.PROCESSING,
          size_bytes: 2048,
          upload_id: null,
        },
      );
      expect(queue.add).toHaveBeenCalledWith(
        PROCESS_VIDEO_JOB,
        { videoId: 'video-1' },
        expect.objectContaining({
          jobId: 'video-1',
          attempts: 3,
          backoff: { type: 'exponential', delay: 5000 },
          removeOnComplete: true,
          removeOnFail: true,
        }),
      );
      expect(result.status).toBe(VideoStatus.PROCESSING);
    });

    it('should throw VideoNotFoundException for an unknown video', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(
        service.completeUpload('user-1', 'nope', completeDto),
      ).rejects.toBeInstanceOf(VideoNotFoundException);
    });

    it("should throw VideoAccessDeniedException for another user's video", async () => {
      await expect(
        service.completeUpload('intruder', 'video-1', completeDto),
      ).rejects.toBeInstanceOf(VideoAccessDeniedException);
      expect(storageService.completeMultipartUpload).not.toHaveBeenCalled();
    });

    it('should throw InvalidVideoStatusException when the video is not a draft', async () => {
      videoRepository.findOne.mockResolvedValue(
        draft({ status: VideoStatus.PROCESSING, upload_id: null }),
      );

      await expect(
        service.completeUpload('user-1', 'video-1', completeDto),
      ).rejects.toBeInstanceOf(InvalidVideoStatusException);
    });

    it('should map rejected parts to InvalidUploadPartsException', async () => {
      storageService.completeMultipartUpload.mockRejectedValueOnce(
        new InvalidMultipartUploadError('InvalidPart'),
      );

      await expect(
        service.completeUpload('user-1', 'video-1', completeDto),
      ).rejects.toBeInstanceOf(InvalidUploadPartsException);
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should mark the video failed and delete the object when it exceeds the limit', async () => {
      storageService.headObject.mockResolvedValue({
        contentLength: CONFIG.maxSizeBytes + 1,
      });

      await expect(
        service.completeUpload('user-1', 'video-1', completeDto),
      ).rejects.toBeInstanceOf(VideoTooLargeException);
      expect(storageService.deleteObject).toHaveBeenCalledWith(
        'videos/video-1/source',
      );
      expect(videoRepository.update).toHaveBeenCalledWith(
        { id: 'video-1', status: VideoStatus.DRAFT },
        expect.objectContaining({ status: VideoStatus.FAILED }),
      );
      expect(queue.add).not.toHaveBeenCalled();
    });

    it('should propagate an enqueue failure so the transaction rolls back', async () => {
      queue.add.mockRejectedValueOnce(new Error('redis down'));

      await expect(
        service.completeUpload('user-1', 'video-1', completeDto),
      ).rejects.toThrow('redis down');
    });

    it('should reject a concurrent completion that lost the conditional update (race)', async () => {
      manager.update.mockResolvedValue({ affected: 0 });

      await expect(
        service.completeUpload('user-1', 'video-1', completeDto),
      ).rejects.toBeInstanceOf(InvalidVideoStatusException);
      expect(queue.add).not.toHaveBeenCalled();
    });
  });

  describe('read, stream, download and thumbnail', () => {
    const ready: Partial<Video> = {
      id: 'video-1',
      slug: 'abcdefghijk',
      status: VideoStatus.READY,
      storage_key: 'videos/video-1/source',
      thumbnail_key: 'videos/video-1/thumbnail.jpg',
      content_type: 'video/mp4',
      original_filename: 'clip.mp4',
      size_bytes: 1000,
    };
    const body = Readable.from([Buffer.from('x')]);

    beforeEach(() => {
      storageService.getObject.mockResolvedValue({
        body,
        contentLength: 100,
        contentRange: 'bytes 0-99/1000',
        contentType: 'video/mp4',
      });
    });

    it('should return any status on read (uploader follows processing)', async () => {
      videoRepository.findOne.mockResolvedValue({
        ...ready,
        status: VideoStatus.PROCESSING,
      });

      const result = await service.findBySlug('abcdefghijk');

      expect(result.status).toBe(VideoStatus.PROCESSING);
      expect(result.thumbnail_url).toBeNull();
    });

    it('should throw VideoNotFoundException for an unknown slug', async () => {
      videoRepository.findOne.mockResolvedValue(null);

      await expect(service.findBySlug('missing')).rejects.toBeInstanceOf(
        VideoNotFoundException,
      );
    });

    it('should forward a parsed byte range to storage', async () => {
      videoRepository.findOne.mockResolvedValue(ready);

      const content = await service.openStream('abcdefghijk', 'bytes=0-99');

      expect(storageService.getObject).toHaveBeenCalledWith(
        'videos/video-1/source',
        { start: 0, end: 99 },
      );
      expect(content.contentRange).toBe('bytes 0-99/1000');
    });

    it('should stream the full object without a Range header', async () => {
      videoRepository.findOne.mockResolvedValue(ready);

      const content = await service.openStream('abcdefghijk', undefined);

      expect(storageService.getObject).toHaveBeenCalledWith(
        'videos/video-1/source',
        undefined,
      );
      expect(content.contentRange).toBeUndefined();
    });

    it('should throw RangeNotSatisfiableException for a start beyond the size', async () => {
      videoRepository.findOne.mockResolvedValue(ready);

      await expect(
        service.openStream('abcdefghijk', 'bytes=5000-'),
      ).rejects.toBeInstanceOf(RangeNotSatisfiableException);
      expect(storageService.getObject).not.toHaveBeenCalled();
    });

    it('should refuse to deliver bytes of a video that is not ready', async () => {
      videoRepository.findOne.mockResolvedValue({
        ...ready,
        status: VideoStatus.PROCESSING,
      });

      await expect(
        service.openStream('abcdefghijk', undefined),
      ).rejects.toBeInstanceOf(VideoNotReadyException);
      await expect(service.openDownload('abcdefghijk')).rejects.toBeInstanceOf(
        VideoNotReadyException,
      );
      await expect(service.openThumbnail('abcdefghijk')).rejects.toBeInstanceOf(
        VideoNotReadyException,
      );
    });

    it('should open the thumbnail object', async () => {
      videoRepository.findOne.mockResolvedValue(ready);

      await service.openThumbnail('abcdefghijk');

      expect(storageService.getObject).toHaveBeenCalledWith(
        'videos/video-1/thumbnail.jpg',
        undefined,
      );
    });
  });
});
