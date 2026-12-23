export const QUEUES = {
  VIDEO_PROCESSING: 'video-processing',
  VIDEO_MAINTENANCE: 'video-maintenance',
} as const;

export const JOBS = {
  PROCESS_VIDEO: 'process-video',
  PURGE_ABANDONED_UPLOADS: 'purge-abandoned-uploads',
} as const;

/** How long a request waits for Redis before giving up. */
export const QUEUE_TIMEOUT_MS = 3000;

export interface ProcessVideoJobData {
  videoId: string;
}
