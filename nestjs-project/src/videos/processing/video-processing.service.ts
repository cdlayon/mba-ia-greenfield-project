import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { videoThumbnailKey } from '../../storage/storage.keys';
import { StorageService } from '../../storage/storage.service';
import { Video } from '../entities/video.entity';
import { THUMBNAIL_CONTENT_TYPE } from '../videos.constants';
import { VideoStatus } from '../video-status.enum';
import { FfmpegService, type VideoProbeResult } from './ffmpeg.service';
import {
  InvalidVideoFileError,
  VideoNotFoundForProcessingError,
  VideoNotYetProcessableError,
} from './video-processing.errors';

const SOURCE_URL_TTL_SECONDS = 3600;
const THUMBNAIL_POSITION_RATIO = 0.1;
const THUMBNAIL_MAX_OFFSET_SECONDS = 10;
const PROCESSING_ERROR_MAX_LENGTH = 1000;

export type ProcessingOutcome = 'processed' | 'skipped';

/**
 * FFmpeg's own diagnostic (stderr) without any URL: the input is a presigned
 * URL whose signature must not leak into `videos.processing_error` or logs.
 */
export function describeFfmpegError(err: unknown): string {
  const stderr =
    typeof err === 'object' && err !== null && 'stderr' in err
      ? String((err as { stderr: unknown }).stderr)
      : '';
  const raw =
    stderr.trim() || (err instanceof Error ? err.message : String(err));
  const lastLine = raw.split('\n').filter(Boolean).pop() ?? 'unknown error';
  // Lazy match up to ": " (ffmpeg's "<input>: <message>" format), whitespace or end.
  return lastLine.replace(/https?:\/\/\S+?(?=:\s|\s|$)/g, '<source>');
}

/** Frame at 10% of the duration, capped at 10s (phase-03-videos/TD-05). */
export function thumbnailOffsetSeconds(durationSeconds: number | null): number {
  if (!durationSeconds || durationSeconds <= 0) return 0;
  return Math.min(
    durationSeconds * THUMBNAIL_POSITION_RATIO,
    THUMBNAIL_MAX_OFFSET_SECONDS,
  );
}

@Injectable()
export class VideoProcessingService {
  constructor(
    @InjectRepository(Video)
    private readonly videoRepository: Repository<Video>,
    private readonly storageService: StorageService,
    private readonly ffmpegService: FfmpegService,
  ) {}

  /**
   * Extracts duration/metadata and a thumbnail and moves the video
   * processing → ready. Idempotent: ready/failed videos are skipped (TD-08).
   */
  async process(videoId: string): Promise<ProcessingOutcome> {
    const video = await this.videoRepository.findOneBy({ id: videoId });
    if (!video) throw new VideoNotFoundForProcessingError(videoId);
    if (
      video.status === VideoStatus.READY ||
      video.status === VideoStatus.FAILED
    ) {
      return 'skipped';
    }
    if (video.status === VideoStatus.DRAFT) {
      throw new VideoNotYetProcessableError(videoId);
    }

    const sourceUrl = await this.storageService.presignGetObject(
      video.storage_key,
      SOURCE_URL_TTL_SECONDS,
    );
    const probe = await this.probeOrReject(sourceUrl);
    const thumbnail = await this.extractThumbnail(
      sourceUrl,
      probe.durationSeconds,
    );
    const thumbnailKey = videoThumbnailKey(video.id);
    await this.storageService.putObject(
      thumbnailKey,
      thumbnail,
      THUMBNAIL_CONTENT_TYPE,
    );

    const result = await this.videoRepository.update(
      { id: video.id, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.READY,
        duration_seconds: probe.durationSeconds,
        metadata: probe.metadata,
        thumbnail_key: thumbnailKey,
        processed_at: new Date(),
        processing_error: null,
      },
    );
    return result.affected ? 'processed' : 'skipped';
  }

  /** Terminal failure; only a video still in `processing` can fail. */
  async markFailed(videoId: string, reason: string): Promise<boolean> {
    const result = await this.videoRepository.update(
      { id: videoId, status: VideoStatus.PROCESSING },
      {
        status: VideoStatus.FAILED,
        processing_error: reason.slice(0, PROCESSING_ERROR_MAX_LENGTH),
      },
    );
    return Boolean(result.affected);
  }

  private async probeOrReject(sourceUrl: string): Promise<VideoProbeResult> {
    let probe: VideoProbeResult;
    try {
      probe = await this.ffmpegService.probe(sourceUrl);
    } catch (err) {
      throw new InvalidVideoFileError(
        `ffprobe could not read the file (${describeFfmpegError(err)})`,
      );
    }
    if (!probe.hasVideoStream) {
      throw new InvalidVideoFileError('no video stream found');
    }
    return probe;
  }

  private async extractThumbnail(
    sourceUrl: string,
    durationSeconds: number | null,
  ): Promise<Buffer> {
    const offset = thumbnailOffsetSeconds(durationSeconds);
    let frame = await this.ffmpegService.extractFrame(sourceUrl, offset);
    if (frame.length === 0 && offset > 0) {
      // Seeking past the last decodable frame yields nothing — fall back to the start.
      frame = await this.ffmpegService.extractFrame(sourceUrl, 0);
    }
    if (frame.length === 0) {
      throw new InvalidVideoFileError('no frame could be decoded');
    }
    return frame;
  }
}
