import { Inject, Injectable } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { randomUUID } from 'node:crypto';
import { QueryFailedError, Repository } from 'typeorm';
import { ChannelsService } from '../channels/channels.service';
import appConfig from '../config/app.config';
import videoConfig from '../config/video.config';
import { videoSourceKey } from '../storage/storage.keys';
import { StorageService } from '../storage/storage.service';
import { CreateVideoDto } from './dto/create-video.dto';
import { InitiateUploadResponseDto } from './dto/initiate-upload-response.dto';
import { Video } from './entities/video.entity';
import { toVideoResponse } from './video-response.mapper';
import { generateVideoSlug } from './video-slug.util';
import { VIDEO_SLUG_MAX_ATTEMPTS } from './videos.constants';
import {
  ChannelNotFoundException,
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
  ) {}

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
