export const MEDIA_PROGRAMS = {
  PROBE: 'ffprobe',
  CONVERT: 'ffmpeg',
} as const;

/** What the owner of the video sees when the problem is in the file. */
export const MEDIA_FILE_PROBLEMS = {
  UNSUPPORTED: 'The file is not a valid MP4 or WebM video',
  UNPLAYABLE:
    'The video uses a codec that browsers cannot play. Convert it to H.264 and upload it again',
  UNUSABLE: 'The file is corrupted or has no video',
} as const;

/**
 * As FFmpeg calls them. H.265 (`hevc`) depends on the device, but it is what many
 * phones record, so it is accepted; the codec is part of the metadata.
 */
export const PLAYABLE_CODECS: readonly string[] = [
  'h264',
  'hevc',
  'vp8',
  'vp9',
  'av1',
];

export const THUMBNAIL = { POSITION: 0.1, MAX_WIDTH: 1280 } as const;

export const MEDIA_TIMEOUT_MS = {
  /** A single request, or a silence of the storage in the middle of a read. */
  STORAGE: 15_000,
  /** A whole program; a WebM without an index is read until the end. */
  PROGRAM: 5 * 60_000,
} as const;
