// Worker-side errors (not HTTP). The processor maps them onto BullMQ semantics:
// permanent → UnrecoverableError (no retry) + `failed`; transient → retried.

export abstract class PermanentProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class VideoNotFoundForProcessingError extends PermanentProcessingError {
  constructor(videoId: string) {
    super(`Video ${videoId} does not exist`);
  }
}

export class InvalidVideoFileError extends PermanentProcessingError {
  constructor(reason: string) {
    super(`Invalid video file: ${reason}`);
  }
}

/** The job arrived before the `processing` status commit became visible. */
export class VideoNotYetProcessableError extends Error {
  constructor(videoId: string) {
    super(`Video ${videoId} is still a draft`);
    this.name = 'VideoNotYetProcessableError';
  }
}
