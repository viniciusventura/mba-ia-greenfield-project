/**
 * Runs before every suite, after `dotenv/config`.
 *
 * Suites use the real Redis and MinIO, but in a space of their own: the worker
 * container never picks up a job published by a test, and tests never delete
 * files that belong to development.
 */
process.env.QUEUE_PREFIX = 'streamtube-test';
process.env.STORAGE_BUCKET = 'streamtube-test';

// Suites run inside the container, where the public address is unreachable.
process.env.STORAGE_PUBLIC_ENDPOINT =
  process.env.STORAGE_ENDPOINT || 'http://minio:9000';
