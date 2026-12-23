import * as Joi from 'joi';

export const envValidationSchema = Joi.object({
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),
  PORT: Joi.number().port().default(3000),
  DB_HOST: Joi.string().default('localhost'),
  DB_PORT: Joi.number().default(5432),
  DB_USERNAME: Joi.string().required(),
  DB_PASSWORD: Joi.string().required(),
  DB_NAME: Joi.string().required(),
  JWT_SECRET: Joi.string().required(),
  JWT_REFRESH_SECRET: Joi.string().required(),
  JWT_ACCESS_EXPIRATION: Joi.string().default('15m'),
  JWT_REFRESH_EXPIRATION: Joi.string().default('7d'),
  CONFIRMATION_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  PASSWORD_RESET_TOKEN_EXPIRATION_HOURS: Joi.number().default(1),
  APP_URL: Joi.string().uri().default('http://localhost:3000'),
  MAIL_HOST: Joi.string().default('mailpit'),
  MAIL_PORT: Joi.number().default(1025),
  MAIL_FROM: Joi.string().default('"StreamTube" <noreply@streamtube.com>'),
  STORAGE_ENDPOINT: Joi.string().uri().default('http://minio:9000'),
  STORAGE_PUBLIC_ENDPOINT: Joi.string().uri(),
  STORAGE_REGION: Joi.string().default('us-east-1'),
  STORAGE_ACCESS_KEY: Joi.string().required(),
  STORAGE_SECRET_KEY: Joi.string().required(),
  STORAGE_BUCKET: Joi.string().default('streamtube'),
  REDIS_HOST: Joi.string().default('redis'),
  REDIS_PORT: Joi.number().port().default(6379),
  QUEUE_PREFIX: Joi.string().default('streamtube'),
  VIDEO_MAX_SIZE_BYTES: Joi.number().integer().positive().default(10737418240),
  // S3 rejects parts smaller than 5 MiB or larger than 5 GiB
  VIDEO_PART_SIZE_BYTES: Joi.number()
    .integer()
    .min(5242880)
    .max(5368709120)
    .default(67108864),
  VIDEO_MAX_OPEN_UPLOADS: Joi.number().integer().positive().default(3),
  VIDEO_REQUESTS_PER_MINUTE: Joi.number().integer().positive().default(60),
  VIDEO_PART_URL_EXPIRATION_SECONDS: Joi.number()
    .integer()
    .positive()
    .max(604800)
    .default(3600),
  // S3 presigned URLs last 7 days at most
  VIDEO_PLAYBACK_URL_EXPIRATION_HOURS: Joi.number()
    .integer()
    .positive()
    .max(168)
    .default(48),
  VIDEO_ABANDONED_UPLOAD_HOURS: Joi.number().integer().positive().default(48),
  SWAGGER_ENABLED: Joi.string().valid('true', 'false').default('false'),
});
