// Object key layout inside the single private bucket (phase-03-videos/TD-03).
// Keys derive from the immutable video UUID, so they never collide.

export function videoSourceKey(videoId: string): string {
  return `videos/${videoId}/source`;
}

export function videoThumbnailKey(videoId: string): string {
  return `videos/${videoId}/thumbnail.jpg`;
}
