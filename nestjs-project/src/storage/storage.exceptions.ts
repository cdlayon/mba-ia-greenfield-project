// Storage-level errors. Callers (videos, processing) translate them into
// their own domain exceptions — no caller inspects AWS SDK error names.

export class StorageObjectNotFoundError extends Error {
  constructor(public readonly key: string) {
    super(`Storage object not found: ${key}`);
    this.name = 'StorageObjectNotFoundError';
  }
}

export class InvalidMultipartUploadError extends Error {
  constructor(reason: string) {
    super(`Invalid multipart upload: ${reason}`);
    this.name = 'InvalidMultipartUploadError';
  }
}

export class StorageRangeNotSatisfiableError extends Error {
  constructor(public readonly key: string) {
    super(`Requested range not satisfiable for ${key}`);
    this.name = 'StorageRangeNotSatisfiableError';
  }
}
