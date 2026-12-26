import type { VideoResponseDto } from './dto/video-response.dto';
import type { Video } from './entities/video.entity';
import { VideoStatus } from './video-status.enum';

/** Entity → API contract. Internal fields (storage keys, upload id) never leave the API. */
export function toVideoResponse(
  video: Video,
  appUrl: string,
): VideoResponseDto {
  const url = `${appUrl.replace(/\/$/, '')}/videos/${video.slug}`;
  return {
    id: video.id,
    slug: video.slug,
    title: video.title,
    status: video.status,
    original_filename: video.original_filename,
    content_type: video.content_type,
    size_bytes: video.size_bytes,
    duration_seconds: video.duration_seconds,
    metadata: video.metadata,
    processing_error: video.processing_error,
    url,
    stream_url: `${url}/stream`,
    download_url: `${url}/download`,
    thumbnail_url:
      video.status === VideoStatus.READY && video.thumbnail_key
        ? `${url}/thumbnail`
        : null,
    created_at: video.created_at,
    updated_at: video.updated_at,
  };
}
