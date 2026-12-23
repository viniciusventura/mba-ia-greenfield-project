import { registerAs } from '@nestjs/config';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

export default registerAs('videos', () => ({
  maxSizeBytes: parseInt(process.env.VIDEO_MAX_SIZE_BYTES || `${10 * GIB}`, 10),
  partSizeBytes: parseInt(
    process.env.VIDEO_PART_SIZE_BYTES || `${64 * MIB}`,
    10,
  ),
  maxOpenUploads: parseInt(process.env.VIDEO_MAX_OPEN_UPLOADS || '3', 10),
  requestsPerMinute: parseInt(
    process.env.VIDEO_REQUESTS_PER_MINUTE || '60',
    10,
  ),
  partUrlExpirationSeconds: parseInt(
    process.env.VIDEO_PART_URL_EXPIRATION_SECONDS || '3600',
    10,
  ),
  playbackUrlExpirationHours: parseInt(
    process.env.VIDEO_PLAYBACK_URL_EXPIRATION_HOURS || '48',
    10,
  ),
  abandonedUploadHours: parseInt(
    process.env.VIDEO_ABANDONED_UPLOAD_HOURS || '48',
    10,
  ),
}));
