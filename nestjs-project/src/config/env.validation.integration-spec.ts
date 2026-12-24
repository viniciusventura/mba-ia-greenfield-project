import { envValidationSchema } from './env.validation';
import queueConfig from './queue.config';
import storageConfig from './storage.config';
import videosConfig from './videos.config';

const requiredEnv = {
  DB_USERNAME: 'user',
  DB_PASSWORD: 'pass',
  DB_NAME: 'db',
  JWT_SECRET: 'secret',
  JWT_REFRESH_SECRET: 'refresh-secret',
  STORAGE_ACCESS_KEY: 'access',
  STORAGE_SECRET_KEY: 'storage-secret',
};

const validate = (env: Record<string, string>) =>
  envValidationSchema.validate(
    { ...requiredEnv, ...env },
    { allowUnknown: true, abortEarly: false },
  );

describe('envValidationSchema — SWAGGER_ENABLED', () => {
  it('should reject SWAGGER_ENABLED with an invalid value', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'invalid' });
    expect(error).toBeDefined();
    expect(error!.message).toContain('SWAGGER_ENABLED');
  });

  it('should accept SWAGGER_ENABLED=true', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'true' });
    expect(error).toBeUndefined();
  });

  it('should accept SWAGGER_ENABLED=false', () => {
    const { error } = validate({ SWAGGER_ENABLED: 'false' });
    expect(error).toBeUndefined();
  });

  it('should apply default false when SWAGGER_ENABLED is not set', () => {
    const result = validate({});
    const value = result.value as Record<string, unknown>;
    expect(result.error).toBeUndefined();
    expect(value.SWAGGER_ENABLED).toBe('false');
  });
});

describe('envValidationSchema — storage, queue and videos', () => {
  it.each(['STORAGE_ACCESS_KEY', 'STORAGE_SECRET_KEY'])(
    'should name %s in the error when it is missing',
    (key) => {
      const env: Record<string, string> = { ...requiredEnv };
      delete env[key];

      const { error } = envValidationSchema.validate(env, {
        allowUnknown: true,
        abortEarly: false,
      });

      expect(error?.message).toContain(key);
    },
  );

  it('should apply the limits decided for the phase when nothing is set', () => {
    const result = validate({});

    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      VIDEO_MAX_SIZE_BYTES: 10 * 1024 ** 3,
      VIDEO_PART_SIZE_BYTES: 64 * 1024 ** 2,
      VIDEO_MAX_OPEN_UPLOADS: 3,
      VIDEO_REQUESTS_PER_MINUTE: 60,
      VIDEO_PART_URL_EXPIRATION_SECONDS: 3600,
      VIDEO_PLAYBACK_URL_EXPIRATION_HOURS: 48,
      VIDEO_ABANDONED_UPLOAD_HOURS: 48,
    });
  });

  it.each([
    ['VIDEO_PART_SIZE_BYTES', '5242879'],
    ['VIDEO_PART_SIZE_BYTES', '2147483648'],
    ['STORAGE_ENDPOINT', 'minio:9000'],
    ['STORAGE_PUBLIC_ENDPOINT', 'localhost:9000'],
    ['VIDEO_PLAYBACK_URL_EXPIRATION_HOURS', '169'],
    ['VIDEO_MAX_OPEN_UPLOADS', '0'],
  ])('should reject %s=%s', (key, value) => {
    const { error } = validate({ [key]: value });
    expect(error?.message).toContain(key);
  });

  it('should refuse sizes that lead to more parts than S3 accepts', () => {
    const sizes = (partSize: number) => ({
      VIDEO_MAX_SIZE_BYTES: String(partSize * 10_000),
      VIDEO_PART_SIZE_BYTES: String(5 * 1024 ** 2),
    });

    expect(validate(sizes(5 * 1024 ** 2)).error).toBeUndefined();
    expect(validate(sizes(5 * 1024 ** 2 + 1)).error?.message).toContain(
      'VIDEO_PART_SIZE_BYTES is too small',
    );
  });

  it('should use the same limits in the validation and in the configuration', () => {
    const names = Object.keys(process.env).filter((name) =>
      name.startsWith('VIDEO_'),
    );
    const configured = Object.fromEntries(
      names.map((name) => [name, process.env[name]]),
    );
    names.forEach((name) => delete process.env[name]);

    const config = videosConfig();

    Object.assign(process.env, configured);
    const value = validate({}).value as Record<string, number>;
    expect(config).toEqual({
      maxSizeBytes: value.VIDEO_MAX_SIZE_BYTES,
      partSizeBytes: value.VIDEO_PART_SIZE_BYTES,
      maxOpenUploads: value.VIDEO_MAX_OPEN_UPLOADS,
      requestsPerMinute: value.VIDEO_REQUESTS_PER_MINUTE,
      partUrlExpirationSeconds: value.VIDEO_PART_URL_EXPIRATION_SECONDS,
      playbackUrlExpirationHours: value.VIDEO_PLAYBACK_URL_EXPIRATION_HOURS,
      abandonedUploadHours: value.VIDEO_ABANDONED_UPLOAD_HOURS,
    });
  });
});

describe('Test environment isolation', () => {
  it('should point suites at their own queue and bucket', () => {
    expect(queueConfig().prefix).toBe('streamtube-test');
    expect(storageConfig().bucket).toBe('streamtube-test');
    expect(storageConfig().publicEndpoint).toBe(storageConfig().endpoint);
  });
});
