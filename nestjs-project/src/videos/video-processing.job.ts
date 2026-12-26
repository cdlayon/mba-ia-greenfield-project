// Payload of the `process-video` job on the `video-processing` queue
// (Events/Messages — docs/phases/phase-03-videos/phase-03-videos.md).
export interface ProcessVideoJobData {
  videoId: string;
}
