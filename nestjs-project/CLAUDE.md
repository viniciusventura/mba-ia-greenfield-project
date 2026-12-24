# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, storage, queue, worker) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **Redis:** `docker compose exec redis redis-cli ping` — expect `PONG`
- **MinIO:** `docker compose exec minio mc ready local` — expect `The cluster 'local' is ready`
- **Worker:** `docker compose logs worker` — expect `Waiting for videos to process`

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Settings (first time only)
cp .env.example .env

# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Create the tables (first time, and after pulling new migrations)
docker compose exec nestjs-api npm run migration:run

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000`
- `worker` — processes the videos (`src/worker.ts`), no port. **The code is inside the image**: after changing anything it uses, run `docker compose up -d --build worker`
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `minio` — object storage (S3), port `9000`, console on `9001`, user/password `streamtube`
- `redis` — Redis 8, holds the queues, no port on the host
- `mailpit` — captures the e-mails, UI on `8025`

The MinIO image is `cgr.dev/chainguard/minio:latest`, tested with `RELEASE.2026-12-21T00-09-29Z` (`sha256:bfa661bc333439608b9b8c84e97db9c9129345c03f200de971f75ab80f97f01b`). Do not switch to `minio/minio` (no longer published) or to the official AIStor image (refuses S3 operations without an individual license).

All verification and teardown commands run on the **host machine**:

```bash
# Verify NestJS is running (expect 200 + "Hello World!")
curl http://localhost:3000

# Verify PostgreSQL is ready (runs inside the db container)
docker compose exec db pg_isready -U streamtube

# Check container logs
docker compose logs nestjs-api
docker compose logs db

# Tear down the entire environment
docker compose down
```

## Commands

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. The only exception is `scripts/upload-video.mjs` (see below). Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm test                                 # Unit and integration tests
npm run test:watch                       # The same, in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (always with --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting

npm run migration:run                    # Apply the migrations
npm run openapi:export                   # Update openapi.json (after changing a route or DTO)
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000

# Sends a local video as the browser would and follows it until `ready`.
# On the host because the signed URLs point to it. Needs the API running and a confirmed account.
node scripts/upload-video.mjs path/to/video.mp4
```

### Test execution

Integration and e2e suites share a single database, **the same one used in development: they delete its users and videos**. Queues and storage are separate (`streamtube-test` prefix and bucket, set in `src/test/setup-env.ts`). So the suites **must** run serially. Both Jest configs set `maxWorkers: 1`, which makes this the default; `--runInBand` is equivalent:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, storage, queue, FFmpeg and modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config", ".../src/test/setup-env.ts"]` — the second one gives the tests their own queue prefix and bucket. Without the first, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.
- `testTimeout: 60000` — on Docker Desktop for Windows, loading the modules from the shared folder for the first suite takes longer than the 5 s Jest gives by default, and all its tests would fail.

Do not add new test-file suffixes; if a new test type is needed, update the regex deliberately.

## Environment File Conventions

`.env` is parsed by both Docker Compose and `dotenv` — values containing shell-special characters (`<`, `>`, `|`, `&`, spaces) **must be quoted** or rewritten:

```dotenv
# Wrong — the unquoted angle brackets are shell redirection syntax and break parsing
MAIL_FROM=StreamTube <noreply@streamtube.local>

# Right — quote the value
MAIL_FROM="StreamTube <noreply@streamtube.local>"
```

Whenever possible, prefer storing only the bare address in `.env` and composing display names in code (e.g., in `mail.config.ts`) so the file stays shell-safe.

## Build Assets

`tsc` (and therefore `nest build`) only emits compiled `.ts` files to `dist/`. Any non-TypeScript runtime asset — Handlebars templates (`.hbs`), JSON fixtures, static config files, etc. — must be declared in `nest-cli.json` under `compilerOptions.assets` (with `watchAssets: true` for dev). Without that, the file exists in `src/` but is missing in `dist/` and runtime fails only after build.

## Architecture

NestJS with standard module structure. Source lives in `src/`, compiled output in `dist/`.

- Each domain feature gets its own module (e.g., `UsersModule`, `VideosModule`) registered in `AppModule`
- Controllers handle HTTP routing; Services hold business logic; both are scoped to their module

### Videos (phase 03)

| Path | Responsibility |
|---|---|
| `src/videos/` | `VideosModule`: routes, upload, status, playback. Entity `Video` (table `videos`), owned by a channel |
| `src/videos/processing/` | Worker only: `VideoProcessor` (queue consumer) and `VideoProcessingService` |
| `src/videos/maintenance/` | Worker only: hourly purge of abandoned uploads (48 h since the last part) and refused files |
| `src/storage/` | `StorageService`: the only code that talks to MinIO/S3 (AWS SDK v3) |
| `src/queue/` | BullMQ connection, queue and job names, `VideoQueueService` (publishes jobs) |
| `src/media/` | `MediaService`: FFmpeg/ffprobe, metadata and thumbnail |
| `src/worker.ts`, `src/worker.module.ts` | Entry point of the worker container |

Endpoints, all protected by the access token and restricted to the owner of the video:

| Route | Purpose |
|---|---|
| `POST /videos` | Start an upload; creates the draft |
| `POST /videos/:publicName/upload/part-urls` | Sign the URLs of the parts |
| `GET /videos/:publicName/upload` | Parts already received, to resume |
| `POST /videos/:publicName/upload/complete` | Join the parts and publish the job |
| `DELETE /videos/:publicName/upload` | Cancel the upload |
| `GET /videos/:publicName` | Data and status |
| `POST /videos/:publicName/retry` | Process again after a failure of the system |
| `GET /videos/:publicName/stream-url` | Signed URL to watch (accepts `Range`) |
| `GET /videos/:publicName/download-url` | Signed URL to download |

What must keep holding when this code changes:

- **The file never goes through the API.** Up to 10 GiB, sent in 64 MiB parts straight to the storage with signed URLs. The worker also reads only the stretches it needs, by URL.
- **Status:** `draft` → `processing` → `ready` or `failed`. `failure_type` is `system` (can be retried) or `file` (cannot).
- **The job id is the video id**, so a video is never queued twice. Completing an upload is safe to repeat, and `GET /videos/:publicName` publishes a lost job again.
- **Never import `VideoProcessingModule` or `VideoMaintenanceModule` outside `WorkerModule`:** importing them is enough to start consuming the queues.
- **Storage keys:** `{id}/videos/original` and `{id}/thumbnails/default.jpg`, in a single private bucket.
- **Outside, a video is identified by `public_name`** (its id in base64url), never by the id.
- **Limits** (size, open uploads, expirations) come from the `VIDEO_*` variables, documented in `.env.example` and validated in `src/config/env.validation.ts`.

The reasons are in `docs/decisions/technical-decisions-phase-03-videos.md`, and the full contracts in `docs/phases/phase-03-videos/phase-03-videos.md`.

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
