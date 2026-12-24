import type { MEDIA_FILE_PROBLEMS } from './media.constants';

type Reason = (typeof MEDIA_FILE_PROBLEMS)[keyof typeof MEDIA_FILE_PROBLEMS];

/**
 * The file itself is unusable, so trying again is pointless. Any other error
 * from the media service is a problem of ours, and may go away.
 */
export class MediaFileError extends Error {
  constructor(public readonly reason: Reason) {
    super(reason);
    this.name = MediaFileError.name;
  }
}
