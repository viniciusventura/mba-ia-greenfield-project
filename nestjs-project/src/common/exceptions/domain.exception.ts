export abstract class DomainException extends Error {
  constructor(
    public readonly errorCode: string,
    public readonly httpStatus: number,
    message: string,
  ) {
    super(message);
    this.name = this.constructor.name;
  }
}

export class EmailAlreadyExistsException extends DomainException {
  constructor() {
    super('EMAIL_ALREADY_EXISTS', 409, 'Email is already registered');
  }
}

export class InvalidCredentialsException extends DomainException {
  constructor() {
    super('INVALID_CREDENTIALS', 401, 'Invalid email or password');
  }
}

export class EmailNotConfirmedException extends DomainException {
  constructor() {
    super('EMAIL_NOT_CONFIRMED', 403, 'Email address has not been confirmed');
  }
}

export class InvalidTokenException extends DomainException {
  constructor() {
    super('INVALID_TOKEN', 401, 'Token is invalid');
  }
}

export class TokenExpiredException extends DomainException {
  constructor() {
    super('TOKEN_EXPIRED', 401, 'Token has expired');
  }
}

export class TokenReuseDetectedException extends DomainException {
  constructor() {
    super(
      'TOKEN_REUSE_DETECTED',
      401,
      'Token reuse detected — all sessions revoked',
    );
  }
}

export class UploadExpiredException extends DomainException {
  constructor() {
    super(
      'UPLOAD_EXPIRED',
      410,
      'Upload has expired because it was inactive for too long. Please start again',
    );
  }
}

export class StorageUnavailableException extends DomainException {
  constructor() {
    super(
      'STORAGE_UNAVAILABLE',
      503,
      'Video storage is temporarily unavailable. Please try again in a few minutes',
    );
  }
}

export class ProcessingUnavailableException extends DomainException {
  constructor() {
    super(
      'PROCESSING_UNAVAILABLE',
      503,
      'The file was received, but processing is temporarily unavailable. Please try again in a few minutes',
    );
  }
}

export class VideoNotFoundException extends DomainException {
  constructor() {
    super('VIDEO_NOT_FOUND', 404, 'Video not found');
  }
}

export class UnsupportedVideoFormatException extends DomainException {
  constructor() {
    super(
      'UNSUPPORTED_VIDEO_FORMAT',
      415,
      'Unsupported format. Please upload an MP4 or WebM video',
    );
  }
}

export class VideoTooLargeException extends DomainException {
  constructor(maxSizeBytes: number) {
    const maxSizeGb = Number((maxSizeBytes / 1024 ** 3).toFixed(1));
    super(
      'VIDEO_TOO_LARGE',
      413,
      `Video is too large. The maximum size is ${maxSizeGb}GB`,
    );
  }
}

export class UploadLimitReachedException extends DomainException {
  constructor() {
    super('UPLOAD_LIMIT_REACHED', 409, 'Upload limit reached, please wait');
  }
}

export class UploadNotOpenException extends DomainException {
  constructor() {
    super('UPLOAD_NOT_OPEN', 409, 'This upload has already been completed');
  }
}

export class InvalidPartNumberException extends DomainException {
  constructor() {
    super('INVALID_PART_NUMBER', 400, 'Part number is out of range');
  }
}

export class UploadIncompleteException extends DomainException {
  constructor() {
    super(
      'UPLOAD_INCOMPLETE',
      409,
      'Upload could not be completed because some of the file did not arrive. Resume the upload to send the rest',
    );
  }
}

export class UploadSizeMismatchException extends DomainException {
  constructor() {
    super(
      'UPLOAD_SIZE_MISMATCH',
      409,
      'The uploaded file is different from the one selected at the start. Please start again',
    );
  }
}

export class VideoNotReadyException extends DomainException {
  constructor(hasFailed: boolean) {
    super(
      'VIDEO_NOT_READY',
      409,
      hasFailed
        ? 'This video could not be processed, so it cannot be watched or downloaded'
        : 'This video is not ready yet',
    );
  }
}

export class VideoNotRetryableException extends DomainException {
  constructor() {
    super(
      'VIDEO_NOT_RETRYABLE',
      409,
      'This video cannot be processed again because the problem is in the file. Please upload another file',
    );
  }
}

export class VideoNotFailedException extends DomainException {
  constructor() {
    super(
      'VIDEO_NOT_FAILED',
      409,
      'This video has not failed, so there is nothing to try again',
    );
  }
}
