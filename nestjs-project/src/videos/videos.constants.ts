export const ACCEPTED_MIME_TYPES: readonly string[] = [
  'video/mp4',
  'video/webm',
];

/** Always the same for a video, so processing it again replaces the image. */
export function thumbnailKey(videoId: string): string {
  return `${videoId}/thumbnails/default.jpg`;
}

/** Longer than the worker can take to read a video, even with all time limits reached. */
export const PROCESSING_READ_URL_SECONDS = 60 * 60;

/** What the owner of the video sees when the problem is ours. */
export const SYSTEM_FAILURE_REASON =
  'Processing failed due to an internal error';
