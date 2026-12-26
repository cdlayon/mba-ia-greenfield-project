import { DomainException } from '../common/exceptions/domain.exception';

// Error Catalog — docs/phases/phase-03-videos/phase-03-videos.md

export class ChannelNotFoundException extends DomainException {
  constructor() {
    super('CHANNEL_NOT_FOUND', 404, 'The authenticated user has no channel');
  }
}

export class VideoTooLargeException extends DomainException {
  constructor(maxBytes: number) {
    super(
      'VIDEO_TOO_LARGE',
      413,
      `Video exceeds the maximum size of ${maxBytes} bytes`,
    );
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class VideoAccessDeniedException extends DomainException {
  constructor() {
    super('VIDEO_ACCESS_DENIED', 403, 'Video does not belong to your channel');
  }
}

export class InvalidVideoStatusException extends DomainException {
  constructor(current: string, expected: string) {
    super(
      'INVALID_VIDEO_STATUS',
      409,
      `Video is '${current}', expected '${expected}'`,
    );
  }
}

export class InvalidUploadPartsException extends DomainException {
  constructor() {
    super(
      'INVALID_UPLOAD_PARTS',
      400,
      'Uploaded parts were rejected by storage',
    );
  }
}

export class VideoNotReadyException extends DomainException {
  constructor() {
    super('VIDEO_NOT_READY', 409, 'Video is not ready yet');
  }
}

export class RangeNotSatisfiableException extends DomainException {
  constructor() {
    super('RANGE_NOT_SATISFIABLE', 416, 'Requested range not satisfiable');
  }
}
