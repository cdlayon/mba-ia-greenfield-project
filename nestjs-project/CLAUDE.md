# CLAUDE.md

## Environment Startup Verification

**Default behavior:** starting the environment means starting **only infrastructure services** (database, mail, etc.) — **never** start the NestJS application server unless the user explicitly asks to run/serve the project (e.g., "rode o projeto", "suba o servidor", "run the app").

After starting infrastructure, always confirm the containers are up before proceeding:

```bash
docker compose ps   # all services must show status "running"
```

Then verify each infrastructure service is actually ready to accept connections — not just running:

- **PostgreSQL:** `docker compose exec db pg_isready -U streamtube` — expect `accepting connections`
- **MinIO / Redis:** `docker compose ps` must show `minio` and `redis` as `(healthy)` (Compose healthchecks: MinIO `/minio/health/live`, `redis-cli ping`)
- **Video worker:** `docker compose logs video-worker` — expect `Video worker started — consuming "video-processing"`

The `video-worker` service is infrastructure (it is the queue consumer, not the HTTP server) and starts with `docker compose up -d`. It needs `node_modules` installed (`docker compose exec nestjs-api npm install`) and the migrations applied; it restarts automatically (`restart: unless-stopped`) until both are in place.

Only start the NestJS dev server (`npm run start:dev`) when the user **explicitly** asks to run the application — never as part of "start the environment".

## Development Environment

This project runs inside Docker. Always use the container for development:

```bash
# Start containers
docker compose up -d

# Install dependencies (first time only)
docker compose exec nestjs-api npm install

# Run the dev server (watch mode)
docker compose exec nestjs-api npm run start:dev
```

Services:
- `nestjs-api` — NestJS API, port `3000` (image `Dockerfile.dev`, includes `ffmpeg`/`ffprobe`)
- `db` — PostgreSQL 17, port `5432`, database `streamtube`, user/password `streamtube`
- `mailpit` — SMTP `1025`, Web UI `8025`
- `minio` — S3-compatible object storage (`cgr.dev/chainguard/minio`), API `9000`, console `9001`, credentials `S3_ACCESS_KEY`/`S3_SECRET_KEY`, private bucket `streamtube-videos` (created at boot by `StorageService`)
- `redis` — Redis 7 (AOF on), port `6379`, BullMQ broker
- `video-worker` — same image/code as the API, runs `npm run start:worker` (`src/worker.ts`); consumes the `video-processing` queue. Scale with `docker compose up -d --scale video-worker=N`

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

**Strict rule:** every `npm`, `npx`, `node`, `tsc`, and test command runs **inside the container**, never on the host. Running on the host causes env-var divergence (`DB_HOST` resolves to `localhost` instead of the Compose service), uses a different Node version, and produces results that do not reflect what runs in CI/prod.

### Container-only commands (always prefix with `docker compose exec nestjs-api`)

```bash
npm run start:dev                        # Dev server with hot-reload
npm run build                            # Compile to dist/
npm run start:prod                       # Run compiled build

npm run start:worker                     # Video worker (normally run by the `video-worker` service)
npm run openapi:export                   # Regenerate openapi.json after endpoint/DTO changes

npm test                                 # Unit tests
npm run test:watch                       # Unit tests in watch mode
npm run test:cov                         # Coverage report
npm run test:e2e                         # End-to-end tests (script already passes --runInBand)

npx tsc --noEmit                         # Type-check (required before declaring a task done)
npm run lint                             # ESLint with auto-fix
npm run format                           # Prettier formatting
```

### Host-only commands (Docker / connectivity probes)

```bash
docker compose ps
docker compose logs nestjs-api
docker compose exec db pg_isready -U streamtube
curl http://localhost:3000
```

### Test execution

Integration and e2e suites share a single test database. They **must** be run with `--runInBand`:

```bash
docker compose exec nestjs-api npm test -- --runInBand
docker compose exec nestjs-api npm run test:e2e   # already configured
```

Parallel execution causes FK violations, deadlocks, and cross-suite contamination because suites truncate or seed shared tables concurrently.

Phase 03 tests use the real infrastructure, never mocks of it:

- Storage/queue/FFmpeg integration specs need the `minio` and `redis` services and the `ffmpeg` binary of the `nestjs-api` image. Sample videos are generated on the fly (`src/test/sample-video.ts`) — no binary fixtures in git.
- `src/videos/videos.service.integration-spec.ts` registers BullMQ with a random `prefix`, so the running `video-worker` does not consume its jobs.
- `test/videos-processing.e2e-spec.ts` drives the full flow and **waits for the real `video-worker` container** to set `ready`/`failed` — it fails with an explicit message if the worker is not running.
- `cleanAllTables` (`src/test/create-test-data-source.ts`) deletes `videos` first (FK to `channels`).
- `test/videos-10gb.e2e-spec.ts` is an **opt-in** load test (skipped by default) that uploads exactly 10 GiB through the real flow: `docker compose exec -e RUN_10GB_TEST=1 nestjs-api npm run test:e2e -- test/videos-10gb`. Needs ~11 GB free disk for MinIO; never run two copies at once. MinIO frees deleted data from `/data/.minio.sys/tmp` asynchronously (`docker compose restart minio` reclaims it immediately).

During active development, run only the tests related to the file being changed (`npm test -- path/to/file.spec.ts`). Before declaring a task done, run the full suite — see the global `CLAUDE.md` → "Definition of Done (Technical)".

## Long-running Processes

Commands that never exit (dev server, watch modes) must be run in background in the Bash tool — otherwise the agent blocks indefinitely waiting for the process to return.

This applies to: `start:dev`, `start:prod`, `test:watch`, and any other persistent process.

## Test Type Selection

Choose the suffix by what the test really does, not by where the code under test lives. The suffix is a contract that drives Jest config (`testRegex`, parallelism), CI steps, and reader expectations.

| Suffix                  | Purpose                                                              | DB / external I/O | Location                     |
|-------------------------|----------------------------------------------------------------------|-------------------|------------------------------|
| `*.spec.ts`             | **Unit** — pure logic, all collaborators mocked                      | Forbidden         | Next to the source file      |
| `*.integration-spec.ts` | **Integration** — exercises real DB, real repositories, real modules | Required          | Next to the source file      |
| `*.e2e-spec.ts`         | **End-to-end** — full HTTP cycle via `supertest`                     | Required          | `nestjs-project/test/`       |

A test that constructs a `TypeOrmModule.forRoot`, opens a connection, or hits the `db` service **must** be `*.integration-spec.ts`, never `*.spec.ts`. A test that boots the full Nest application and makes HTTP calls **must** be `*.e2e-spec.ts`.

Conventions for **how to write** each kind of test (mocking patterns, AAA structure, override strategies for global guards, etc.) live in `.claude/rules/nestjs-testing.md` and load when you edit a test file.

## Jest Configuration

These settings are required in `package.json` (jest config) and `test/jest-e2e.json` for the project's tests to work correctly:

- `setupFiles: ["dotenv/config"]` — without this, `.env` is not loaded inside the Jest process. `DB_HOST`, `JWT_SECRET`, etc. fall back to undefined or to the host's `localhost`, breaking container-to-container DNS.
- `testRegex: '.*\\.(spec|integration-spec)\\.ts$'` — covers both unit (`*.spec.ts`) and integration (`*.integration-spec.ts`) suffixes.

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
- Two entrypoints share the codebase: `src/main.ts` (HTTP API, `AppModule`) and `src/worker.ts` (video worker, `WorkerModule`, no HTTP server). Both build their TypeORM connection with `src/database/typeorm-options.ts`.

## Videos, Storage and Queue (Phase 03)

Plan: `docs/phases/phase-03-videos/phase-03-videos.md` · Decisions: `docs/decisions/technical-decisions-phase-03-videos.md` · Library notes: `docs/phases/phase-03-videos/library-refs.md`.

| Path | Responsibility |
|------|----------------|
| `src/storage/` | `StorageModule`/`StorageService` — the only place that talks to the AWS SDK (S3/MinIO): bucket bootstrap, presigned multipart upload, ranged reads, thumbnail put, presigned GET for the worker. Keys in `storage.keys.ts` (`videos/{id}/source`, `videos/{id}/thumbnail.jpg`). SDK errors are mapped to `storage.exceptions.ts`. |
| `src/queue/queue.module.ts` | `BullModule.forRootAsync` connection to `redis` (shared by API and worker). |
| `src/videos/` | `VideosModule` (API side, **producer only**): `VideosController`, `VideosService`, `Video` entity, DTOs, domain exceptions (`videos.exceptions.ts`), slug generator, Range parser (`byte-range.util.ts`). |
| `src/videos/processing/` | `VideoProcessingModule` (worker side, **consumer**): `VideoProcessor` (`@Processor('video-processing')`), `VideoProcessingService`, `FfmpegService` (ffprobe/ffmpeg via `execFile`). Imported only by `WorkerModule`. |
| `src/database/migrations/1798295789706-CreateVideos.ts` | `videos` table + `videos_status_enum`, FK `channel_id → channels.id ON DELETE CASCADE`. |

Endpoints:

| Method & path | Auth | Result |
|---------------|------|--------|
| `POST /videos` | Bearer | 201 — draft + presigned part URLs (`{ video, upload: { upload_id, part_size_bytes, part_count, expires_at, parts[] } }`) |
| `POST /videos/:id/upload-completion` | Bearer, channel owner | 202 — `processing`, job enqueued |
| `GET /videos/:slug` | Public | 200 — video, status, `url`, `stream_url`, `download_url`, `thumbnail_url` |
| `GET /videos/:slug/stream` | Public | 206 with `Range`, 200 without; 416 unsatisfiable |
| `GET /videos/:slug/download` | Public | 200 attachment |
| `GET /videos/:slug/thumbnail` | Public | 200 `image/jpeg` |

Read endpoints are `@Public()` + `@SkipThrottle()` (seeking issues many Range requests); bytes are served only when `status = ready` (409 `VIDEO_NOT_READY` otherwise). Upload endpoints keep the global throttler.

Rules that keep this working:

- **Never** accept video bytes in the API — uploads go client → storage through presigned URLs.
- **Never** register `VideoProcessor` in `VideosModule`/`AppModule`; the API must not consume the queue.
- The `process-video` job (`{ videoId }`, `jobId = videoId`, 3 attempts, exponential backoff 5s) is enqueued **inside** the transaction that moves `draft → processing`. The worker is idempotent: it skips `ready`/`failed`, retries while the row is still `draft`, and writes terminal states with conditional updates (`WHERE status = 'processing'`).
- Permanent processing errors extend `PermanentProcessingError` → `UnrecoverableError` (no retry). `processing_error` must never contain presigned URLs (`describeFfmpegError`).
- Hosts: `S3_ENDPOINT=http://minio:9000` (server side) and `S3_PUBLIC_ENDPOINT` (host signed into URLs returned to clients; `http://minio:9000` in Compose, the public S3/CDN host in production). Host-side tools in dev must resolve `minio` to the published port (e.g. `curl --resolve minio:9000:127.0.0.1 "<url>"`).
- Env keys (validated in `src/config/env.validation.ts`, documented in `.env.example`): `S3_ENDPOINT`, `S3_PUBLIC_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET`, `REDIS_HOST`, `REDIS_PORT`, `VIDEO_MAX_SIZE_BYTES` (10 GiB), `VIDEO_UPLOAD_PART_SIZE_BYTES` (100 MiB, min 5 MiB), `VIDEO_UPLOAD_URL_EXPIRATION_SECONDS` (6h), `VIDEO_PROCESSING_ATTEMPTS` (3).

## Code Conventions

- **TypeScript:** `nodenext` module resolution, `ES2023` target, `strictNullChecks` on, `noImplicitAny` off
- **Decorators:** `emitDecoratorMetadata` + `experimentalDecorators` enabled — required for NestJS DI
- **Prettier:** single quotes, trailing commas everywhere
- **ESLint:** `no-explicit-any` allowed; `no-floating-promises` and `no-unsafe-argument` are warnings

## REST Conventions

This is a RESTful API. All endpoints must follow standard REST conventions — correct HTTP methods, proper status codes, plural resource nouns, and consistent URL structure. Details are enforced via rules on controller files.
