> Part of the `testing-guide-nestjs-project` skill (see `../SKILL.md`).

# External System Strategies

How each external system is handled in tests. These strategies were confirmed with the team.

---

## PostgreSQL — Real (Docker)

**Strategy:** Real database via the Docker `db` service (already in `compose.yaml`).

**Connection config for tests:**
```typescript
{
  type: 'postgres',
  host: process.env.DB_HOST ?? 'localhost',
  port: Number(process.env.DB_PORT ?? 5432),
  username: process.env.DB_USERNAME ?? 'streamtube',
  password: process.env.DB_PASSWORD ?? 'streamtube',
  database: process.env.DB_NAME ?? 'streamtube',
  synchronize: true, // auto-create tables in test setup
}
```

**Test isolation:**
- Use `dataSource.query('DELETE FROM "table_name"')` to clean tables between tests
- Do NOT use `repository.delete({})` — throws `Empty criteria(s) are not allowed`
- Alternative: `repository.clear()` (truncates the table)
- For complex foreign key chains, delete in reverse dependency order or use `TRUNCATE ... CASCADE`
- Use `beforeEach` for cleanup to ensure each test starts with a clean state

**Entity setup:**
- Use `synchronize: true` in test DataSource to auto-create tables from entities
- For integration tests, import only the entities needed by the test — not all entities
- For E2E tests, import `AppModule` which includes all entities via their domain modules

---

## Object Storage — Real MinIO (Docker)

**Strategy:** the real MinIO of `compose.yaml`, in a bucket of its own. There is no local filesystem adapter: signed URLs, parts and `Range` only exist in a real S3 storage.

**Isolation:**
- `src/test/setup-env.ts` sets `STORAGE_BUCKET=streamtube-test` and points the public endpoint to `minio:9000`, since the suites run inside the container
- Use a random key per test and delete what was created. `cleanVideoStorage()` (`src/test/open-uploads.ts`) discards everything the videos of a test left, including open uploads. Call it before cleaning the tables
- The database is the one used in development. With the worker container running, a purge test may rarely fail when it crosses the full hour: the real purge removes the same drafts. Run it again
- Only the last part of an upload may be smaller than 5 MiB

**Integration test** (see `src/storage/storage.service.integration-spec.ts`):
```typescript
module = await Test.createTestingModule({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, load: [storageConfig] }),
    StorageModule,
  ],
}).compile();
await module.init(); // creates the bucket

const url = await service.signPartUrl(key, uploadId, 1, body.length, 60);
const response = await fetch(url, { method: 'PUT', body });
expect(response.status).toBe(200);
```

**Unavailable storage:** override `storageConfig.KEY` with an address that does not answer, or `jest.spyOn` the `StorageService` in e2e tests.

---

## Message Queue — Real BullMQ and Redis (Docker)

**Strategy:** the real Redis of `compose.yaml`, under a prefix of its own.

**Isolation:**
- `src/test/setup-env.ts` sets `QUEUE_PREFIX=streamtube-test`, so the worker container never picks up a job published by a test
- Clean with `await queue.obliterate({ force: true })`

**Publisher tests:** assert the job in the queue (`src/queue/video-queue.service.integration-spec.ts`):
```typescript
const queue = module.get<Queue>(getQueueToken(QUEUES.VIDEO_PROCESSING), { strict: false });
await service.publish(videoId);
expect(await queue.getJob(videoId)).toBeDefined(); // the job id is the video id
```

**Consumer tests:** import `VideoProcessingModule` and call `module.init()`: the test itself becomes the worker. Publish a job and wait for the video to leave `processing` (`src/videos/processing/video.processor.integration-spec.ts`). For the whole flow, start `WorkerModule` next to the API (`test/videos-flow.e2e-spec.ts`).

**Unavailable Redis:** `startRedisProxy()` (`src/test/redis-proxy.ts`) puts in front of Redis a proxy that the test can stop and start.

---

## FFmpeg — Real

Installed in the image of `nestjs-api` for the tests. Generate small videos with `-f lavfi` instead of committing files, and raise the limit with `jest.setTimeout(30000)` in the suites that do so.

---

## Email — Mailpit (Real SMTP Capture)

**Strategy:** Mailpit — a local SMTP server that captures all emails for inspection via its API. No emails are actually delivered.

**Setup:**
- Add Mailpit to `compose.yaml`:
```yaml
mailpit:
  image: axllent/mailpit
  ports:
    - "1025:1025"   # SMTP
    - "8025:8025"   # Web UI / API
```

**NestJS configuration:**
```typescript
// In mail module or config
{
  transport: {
    host: process.env.MAIL_HOST ?? 'mailpit',
    port: Number(process.env.MAIL_PORT ?? 1025),
  },
}
```

**Integration test:**
```typescript
describe('MailService (integration)', () => {
  beforeEach(async () => {
    // Clear all captured emails via Mailpit API
    await fetch('http://mailpit:8025/api/v1/messages', { method: 'DELETE' });
  });

  it('should send confirmation email', async () => {
    await mailService.sendConfirmation('user@test.com', 'token-123');

    // Query Mailpit API for captured emails
    const response = await fetch('http://mailpit:8025/api/v1/messages');
    const data = await response.json();

    expect(data.messages).toHaveLength(1);
    expect(data.messages[0].To[0].Address).toBe('user@test.com');
    expect(data.messages[0].Subject).toContain('confirm');
  });
});
```

**Key points:**
- Mailpit captures ALL emails — no mocking, no side effects
- Use Mailpit's REST API (`http://mailpit:8025/api/v1/messages`) to inspect sent emails
- Clear captured emails in `beforeEach` to ensure test isolation
- Web UI at `http://localhost:8025` for manual debugging
- Tests the full SMTP transport path — if the SMTP config is wrong, the test fails
