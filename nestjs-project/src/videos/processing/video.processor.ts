import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job, UnrecoverableError } from 'bullmq';
import type { ProcessVideoJobData } from '../video-processing.job';
import { VIDEO_PROCESSING_QUEUE } from '../videos.constants';
import { PermanentProcessingError } from './video-processing.errors';
import { VideoProcessingService } from './video-processing.service';

/**
 * Consumer of the `video-processing` queue — runs only in the video-worker
 * container (phase-03-videos/TD-04). Failure policy per TD-08.
 */
@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  private readonly logger = new Logger(VideoProcessor.name);

  constructor(private readonly processingService: VideoProcessingService) {
    super();
  }

  async process(job: Job<ProcessVideoJobData>): Promise<void> {
    const { videoId } = job.data;
    try {
      const outcome = await this.processingService.process(videoId);
      this.logger.log(`Video ${videoId}: ${outcome}`);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      const permanent = error instanceof PermanentProcessingError;
      const lastAttempt = job.attemptsStarted >= (job.opts.attempts ?? 1);

      if (permanent || lastAttempt) {
        await this.processingService.markFailed(videoId, error.message);
        this.logger.error(`Video ${videoId} failed: ${error.message}`);
      } else {
        this.logger.warn(
          `Video ${videoId} attempt ${job.attemptsStarted} failed, will retry: ${error.message}`,
        );
      }

      // Background context: the error is rethrown to BullMQ (never swallowed),
      // which owns retries; UnrecoverableError skips the remaining attempts.
      if (permanent) throw new UnrecoverableError(error.message);
      throw error;
    }
  }
}
