// Queue contract (Events/Messages — phase-03-videos/TD-01, TD-08)
export const VIDEO_PROCESSING_QUEUE = 'video-processing' as const;
export const PROCESS_VIDEO_JOB = 'process-video' as const;
export const PROCESSING_BACKOFF_DELAY_MS = 5000 as const;

// Upload policy (phase-03-videos/TD-09)
export const ALLOWED_VIDEO_CONTENT_TYPES = [
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'video/x-matroska',
  'video/x-msvideo',
  'video/mpeg',
] as const;

// Unique URL identifier (phase-03-videos/TD-06)
export const VIDEO_SLUG_LENGTH = 11 as const;
export const VIDEO_SLUG_MAX_ATTEMPTS = 5 as const;

export const THUMBNAIL_CONTENT_TYPE = 'image/jpeg' as const;
