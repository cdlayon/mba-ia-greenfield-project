import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import type { Queue } from 'bullmq';
import { randomUUID } from 'node:crypto';
import { DataSource, QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import appConfig from '../config/app.config';
import videoConfig from '../config/video.config';
import { InvalidMultipartUploadError } from '../storage/storage.exceptions';
import { videoSourceKey } from '../storage/storage.keys';
import { StorageService } from '../storage/storage.service';
import { CompleteUploadDto } from './dto/complete-upload.dto';
import { CreateVideoDto } from './dto/create-video.dto';
import { InitiateUploadResponseDto } from './dto/initiate-upload-response.dto';
import { VideoResponseDto } from './dto/video-response.dto';
import { Video } from './entities/video.entity';
import type { ProcessVideoJobData } from './video-processing.job';
import { toVideoResponse } from './video-response.mapper';
import { generateVideoSlug } from './video-slug.util';
import {
  PROCESS_VIDEO_JOB,
  PROCESSING_BACKOFF_DELAY_MS,
  VIDEO_PROCESSING_QUEUE,
  VIDEO_SLUG_MAX_ATTEMPTS,
} from './videos.constants';
import {
  ChannelNotFoundException,
  InvalidUploadPartsException,
  InvalidVideoStatusException,
  VideoAccessDeniedException,
  VideoNotFoundException,
  VideoTooLargeException,
} from './videos.exceptions';
import { VideoStatus } from './video-status.enum';

const PG_UNIQUE_VIOLATION = '23505';

function isUniqueViolationOn(err: unknown, column: string): boolean {
  if (!(err instanceof QueryFailedError)) return false;
  const { code, detail } = err as QueryFailedError & {
    code?: unknown;
    detail?: unknown;
  };
  return (
    code === PG_UNIQUE_VIOLATION &&
    typeof detail === 'string' &&
    detail.includes(`(${column})`)
  );
}

@Injectable()
export class VideosService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly channelsService: ChannelsService,
    private readonly storageService: StorageService,
    @Inject(videoConfig.KEY)
    private readonly config: ConfigType<typeof videoConfig>,
    @Inject(appConfig.KEY)
    private readonly app: ConfigType<typeof appConfig>,
    private readonly dataSource: DataSource,
    @InjectQueue(VIDEO_PROCESSING_QUEUE)
    private readonly processingQueue: Queue<ProcessVideoJobData>,
  ) {}

  /**
   * Completes the direct-to-storage upload, then moves the video
   * draft → processing and enqueues `process-video` atomically (TD-02, TD-08).
   */
  async completeUpload(
    userId: string,
    videoId: string,
    dto: CompleteUploadDto,
  ): Promise<VideoResponseDto> {
    const video = await this.videoRepository.findOne({
      where: { id: videoId },
      relations: ['channel'],
    });
    if (!video) throw new VideoNotFoundException();
    if (video.channel.user_id !== userId) {
      throw new VideoAccessDeniedException();
    }
    if (video.status !== VideoStatus.DRAFT || !video.upload_id) {
      throw new InvalidVideoStatusException(video.status, VideoStatus.DRAFT);
    }

    try {
      await this.storageService.completeMultipartUpload(
        video.storage_key,
        video.upload_id,
        dto.parts.map((p) => ({ partNumber: p.part_number, etag: p.etag })),
      );
    } catch (err) {
      if (err instanceof InvalidMultipartUploadError) {
        throw new InvalidUploadPartsException();
      }
      throw err;
    }

    // The declared size is only a hint; the stored object is the truth.
    const { contentLength } = await this.storageService.headObject(
      video.storage_key,
    );
    if (contentLength > this.config.maxSizeBytes) {
      await this.storageService.deleteObject(video.storage_key);
      await this.videoRepository.update(
        { id: video.id, status: VideoStatus.DRAFT },
        {
          status: VideoStatus.FAILED,
          size_bytes: contentLength,
          upload_id: null,
          processing_error: `Uploaded file exceeds ${this.config.maxSizeBytes} bytes`,
        },
      );
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }

    await this.dataSource.transaction(async (manager) => {
      const result = await manager.update(
        Video,
        { id: video.id, status: VideoStatus.DRAFT },
        {
          status: VideoStatus.PROCESSING,
          size_bytes: contentLength,
          upload_id: null,
        },
      );
      if (!result.affected) {
        throw new InvalidVideoStatusException(
          VideoStatus.PROCESSING,
          VideoStatus.DRAFT,
        );
      }
      // Inside the callback: if the enqueue fails, the status update rolls back.
      await this.processingQueue.add(
        PROCESS_VIDEO_JOB,
        { videoId: video.id },
        {
          jobId: video.id,
          attempts: this.config.processingAttempts,
          backoff: { type: 'exponential', delay: PROCESSING_BACKOFF_DELAY_MS },
          removeOnComplete: true,
          removeOnFail: true,
        },
      );
    });

    const updated = await this.videoRepository.findOneByOrFail({
      id: video.id,
    });
    return toVideoResponse(updated, this.app.url);
  }

  /**
   * Pre-registers the video as `draft` and opens a direct-to-storage multipart
   * upload (phase-03-videos/TD-02, TD-06, TD-08, TD-09). No video bytes reach the API.
   */
  async initiateUpload(
    userId: string,
    dto: CreateVideoDto,
  ): Promise<InitiateUploadResponseDto> {
    const channel = await this.channelsService.findByUserId(userId);
    if (!channel) throw new ChannelNotFoundException();
    if (dto.size_bytes > this.config.maxSizeBytes) {
      throw new VideoTooLargeException(this.config.maxSizeBytes);
    }

    const id = randomUUID();
    const storageKey = videoSourceKey(id);
    const uploadId = await this.storageService.createMultipartUpload(
      storageKey,
      dto.content_type,
    );

    let video: Video;
    try {
      video = await this.saveDraftWithUniqueSlug({
        id,
        channel_id: channel.id,
        title: dto.title,
        original_filename: dto.filename,
        content_type: dto.content_type,
        size_bytes: dto.size_bytes,
        storage_key: storageKey,
        upload_id: uploadId,
        status: VideoStatus.DRAFT,
      });
    } catch (err) {
      // Compensation: no orphan multipart upload when the draft is not persisted.
      await this.storageService.abortMultipartUpload(storageKey, uploadId);
      throw err;
    }

    const partSize = this.config.uploadPartSizeBytes;
    const partCount = Math.max(1, Math.ceil(dto.size_bytes / partSize));
    const expiresIn = this.config.uploadUrlExpirationSeconds;
    const parts = await this.storageService.presignUploadParts(
      storageKey,
      uploadId,
      partCount,
      expiresIn,
    );

    return {
      video: toVideoResponse(video, this.app.url),
      upload: {
        upload_id: uploadId,
        part_size_bytes: partSize,
        part_count: partCount,
        expires_at: new Date(Date.now() + expiresIn * 1000),
        parts: parts.map((p) => ({ part_number: p.partNumber, url: p.url })),
      },
    };
  }

  /** Pre-check + unique-violation retry, same pattern as ChannelsService (TD-06). */
  private async saveDraftWithUniqueSlug(
    fields: Omit<Partial<Video>, 'slug'>,
  ): Promise<Video> {
    for (let attempt = 0; attempt < VIDEO_SLUG_MAX_ATTEMPTS; attempt++) {
      const slug = generateVideoSlug();
      const taken = await this.videoRepository.exists({ where: { slug } });
      if (taken) continue;
      try {
        return await this.videoRepository.save(
          this.videoRepository.create({ ...fields, slug }),
        );
      } catch (err) {
        if (!isUniqueViolationOn(err, 'slug')) throw err;
      }
    }
    throw new Error('Could not generate a unique video slug');
  }
}
