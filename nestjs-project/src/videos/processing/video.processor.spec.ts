import { Test } from '@nestjs/testing';
import { Job, UnrecoverableError } from 'bullmq';
import type { ProcessVideoJobData } from '../video-processing.job';
import {
  InvalidVideoFileError,
  VideoNotYetProcessableError,
} from './video-processing.errors';
import { VideoProcessingService } from './video-processing.service';
import {
  describeFfmpegError,
  thumbnailOffsetSeconds,
} from './video-processing.service';
import { VideoProcessor } from './video.processor';

function makeJob(
  attemptsStarted: number,
  attempts = 3,
): Job<ProcessVideoJobData> {
  return {
    data: { videoId: 'video-1' },
    attemptsStarted,
    opts: { attempts },
  } as unknown as Job<ProcessVideoJobData>;
}

describe('VideoProcessor', () => {
  let processor: VideoProcessor;
  const processingService = {
    process: jest.fn(),
    markFailed: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module = await Test.createTestingModule({
      providers: [
        VideoProcessor,
        { provide: VideoProcessingService, useValue: processingService },
      ],
    }).compile();
    processor = module.get(VideoProcessor);
  });

  it('should process the video referenced by the job', async () => {
    processingService.process.mockResolvedValue('processed');

    await processor.process(makeJob(1));

    expect(processingService.process).toHaveBeenCalledWith('video-1');
    expect(processingService.markFailed).not.toHaveBeenCalled();
  });

  it('should rethrow a transient error without failing the video before the last attempt', async () => {
    const error = new VideoNotYetProcessableError('video-1');
    processingService.process.mockRejectedValue(error);

    await expect(processor.process(makeJob(1))).rejects.toBe(error);
    expect(processingService.markFailed).not.toHaveBeenCalled();
  });

  it('should mark the video failed on the last attempt and rethrow', async () => {
    const error = new Error('storage timeout');
    processingService.process.mockRejectedValue(error);

    await expect(processor.process(makeJob(3))).rejects.toBe(error);
    expect(processingService.markFailed).toHaveBeenCalledWith(
      'video-1',
      'storage timeout',
    );
  });

  it('should fail immediately with UnrecoverableError on a permanent error', async () => {
    processingService.process.mockRejectedValue(
      new InvalidVideoFileError('no video stream found'),
    );

    await expect(processor.process(makeJob(1))).rejects.toBeInstanceOf(
      UnrecoverableError,
    );
    expect(processingService.markFailed).toHaveBeenCalledWith(
      'video-1',
      'Invalid video file: no video stream found',
    );
  });
});

describe('describeFfmpegError', () => {
  it('should keep the ffmpeg diagnostic but never the presigned URL', () => {
    const err = Object.assign(
      new Error(
        'Command failed: ffprobe http://minio:9000/x?X-Amz-Signature=secret',
      ),
      {
        stderr:
          'http://minio:9000/b/k?X-Amz-Signature=secret: Invalid data found when processing input\n',
      },
    );

    const text = describeFfmpegError(err);

    expect(text).toBe('<source>: Invalid data found when processing input');
    expect(text).not.toContain('Signature');
  });
});

describe('thumbnailOffsetSeconds', () => {
  it('should pick 10% of the duration', () => {
    expect(thumbnailOffsetSeconds(30)).toBe(3);
  });

  it('should cap the offset at 10 seconds', () => {
    expect(thumbnailOffsetSeconds(3600)).toBe(10);
  });

  it('should use the first frame when the duration is unknown', () => {
    expect(thumbnailOffsetSeconds(null)).toBe(0);
    expect(thumbnailOffsetSeconds(0)).toBe(0);
  });
});
