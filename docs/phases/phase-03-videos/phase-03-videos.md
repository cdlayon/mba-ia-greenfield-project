---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-04-08T14:58:57-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-26T12:05:00-03:00"
  docs/phases/phase-03-videos/context.md: "2026-12-26T12:05:00-03:00"
  docs/phases/phase-03-videos/validation.md: "2026-12-26T12:10:00-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-05-12T13:36:17-03:00"
---

# Phase 03 — Upload e Processamento de Vídeos

## Objective

Deliver large-file video ingestion and processing: a channel owner starts an upload (the video is pre-registered as a `draft` with a unique URL slug), sends up to 10 GiB **directly to S3-compatible object storage** through presigned multipart part URLs, and completes it; the API enqueues a BullMQ job and a separate FFmpeg **video worker** extracts duration/metadata and a thumbnail, moving the video to `ready` (or `failed`). Anyone can then read the video, play it through HTTP Range streaming (`206 Partial Content`) and download it. New infrastructure — MinIO, Redis and the `video-worker` container — starts with the backend via Docker Compose.

---

## Step Implementations

### SI-03.1 — Baseline Definition-of-Done Fixes

**Description:** Bring the Phases 01–02 baseline back to a green Definition of Done before adding Phase 03 code (context.md → `## Baseline Findings`, validation IC-1): lint must pass, the unit/integration run must exit by itself, and the migration test must not depend on a virgin database.

**Technical actions:**

- `eslint.config.mjs`: add a config block for test files (`**/*.spec.ts`, `**/*.integration-spec.ts`, `test/**/*.ts`) turning off `@typescript-eslint/no-unsafe-member-access`, `no-unsafe-assignment`, `no-unsafe-return`, `no-unsafe-call` and `unbound-method` — supertest `res.body` is `any` and `expect(mock.method)` is the canonical Jest pattern that `unbound-method` misreports. Production code keeps the full `recommendedTypeChecked` rule set.
- Fix the remaining non-test lint errors in place (typed narrowing instead of `any` in `src/channels/channels.service.ts`'s `isPgUniqueViolationOnColumn`; `Function` type in `src/test/create-test-data-source.ts`; `require-await` / `no-unused-vars` occurrences reported by eslint).
- `src/database/migrations.integration-spec.ts`: drop the PostgreSQL enum types together with the tables in `beforeAll` (`DROP TYPE IF EXISTS ... CASCADE`) so the spec is independent of the DB state.
- Locate and close the open handle that keeps `jest --runInBand` alive after the summary (`--detectOpenHandles`), without `--forceExit`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/database/migrations.integration-spec.ts` | Integration | Passes on an already-migrated database |

**Dependencies:** None

**Acceptance criteria:**

- `npm run lint` exits 0
- `npm test -- --runInBand` exits by itself with all suites green, twice in a row on the same database
- `npx tsc --noEmit` exits 0 and `npm run test:e2e` stays 52/52

---

### SI-03.2 — Dependencies, Configuration Namespaces and Compose Infrastructure

**Description:** Install the Phase 03 libraries, add FFmpeg to the dev image, add MinIO (object storage) and Redis (queue broker) to Compose, and create the `storage`, `queue` and `video` config namespaces following the Phase 01 `registerAs` + Joi pattern.

**Technical actions:**

- Install `@nestjs/bullmq@^11.0.5`, `bullmq@^5.81.6`, `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x` (phase-03-videos/TD-01, TD-02).
- `Dockerfile.dev`: install `ffmpeg` (provides `ffmpeg` and `ffprobe`) — used by the worker (TD-04/TD-05) and by integration tests that generate a sample video (TD-10).
- `compose.yaml`: add `minio` (`minio/minio`, `server /data --console-address :9001`, ports 9000/9001, `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD`, healthcheck `mc ready local`, named volume) and `redis` (`redis:7-alpine`, `--appendonly yes`, healthcheck `redis-cli ping`, named volume); `nestjs-api` depends on both being healthy (TD-01, TD-03).
- `src/config/storage.config.ts` — `registerAs('storage')`: `S3_ENDPOINT` (default `http://minio:9000`), `S3_PUBLIC_ENDPOINT` (default `http://minio:9000`), `S3_REGION` (default `us-east-1`), `S3_ACCESS_KEY`, `S3_SECRET_KEY` (required), `S3_BUCKET` (default `streamtube-videos`) (TD-03).
- `src/config/queue.config.ts` — `registerAs('queue')`: `REDIS_HOST` (default `redis`), `REDIS_PORT` (default `6379`) (TD-01).
- `src/config/video.config.ts` — `registerAs('video')`: `VIDEO_MAX_SIZE_BYTES` (default `10737418240`), `VIDEO_UPLOAD_PART_SIZE_BYTES` (default `104857600`, min 5 MiB), `VIDEO_UPLOAD_URL_EXPIRATION_SECONDS` (default `21600`), `VIDEO_PROCESSING_ATTEMPTS` (default `3`) (TD-08, TD-09).
- Extend `env.validation.ts` and `.env.example` with every key above.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/config/env.validation.integration-spec.ts` | Integration | New keys get their defaults; missing `S3_ACCESS_KEY`/`S3_SECRET_KEY` fails validation; part size below 5 MiB is rejected |

**Dependencies:** SI-03.1

**Acceptance criteria:**

- `docker compose up -d` starts `db`, `mailpit`, `minio`, `redis`, `nestjs-api`; `docker compose ps` shows `minio` and `redis` healthy
- `ffprobe -version` and `ffmpeg -version` succeed inside `nestjs-api`
- App configuration fails fast when `S3_ACCESS_KEY` is missing

---

### SI-03.3 — Object Storage Service

**Description:** Encapsulate every S3/MinIO operation in a `StorageModule` so videos (API) and processing (worker) never talk to the SDK directly. Implements the bucket/key layout and the internal/public endpoint split (TD-03), presigned multipart (TD-02) and ranged reads (TD-07).

**Technical actions:**

- `src/storage/storage.module.ts` — provides and exports `StorageService`.
- `src/storage/storage.service.ts` — two `S3Client` instances (`forcePathStyle: true`): internal (`S3_ENDPOINT`) for server-side calls and presigning used by the worker, public (`S3_PUBLIC_ENDPOINT`) for presigning URLs returned to clients. `onModuleInit` → `ensureBucket()` (HeadBucket → CreateBucket; `BucketAlreadyOwnedByYou`/`BucketAlreadyExists` are success). Methods: `createMultipartUpload(key, contentType)`, `presignUploadParts(key, uploadId, partCount, expiresIn)`, `completeMultipartUpload(key, uploadId, parts)`, `abortMultipartUpload(key, uploadId)`, `headObject(key)`, `getObject(key, range?)` (returns `{ body: Readable, contentLength, contentRange, contentType }`), `putObject(key, body, contentType)`, `deleteObject(key)`, `presignGetObject(key, expiresIn)` (internal endpoint).
- `src/storage/storage.keys.ts` — `videoSourceKey(id) = videos/{id}/source`, `videoThumbnailKey(id) = videos/{id}/thumbnail.jpg`.
- `src/storage/storage.exceptions.ts` — `StorageObjectNotFoundError`, `InvalidMultipartUploadError` (S3 `InvalidPart`/`InvalidPartOrder`/`NoSuchUpload`) mapped from SDK errors so callers never inspect SDK error names.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/storage/storage.service.integration-spec.ts` | Integration (real MinIO) | `ensureBucket` is idempotent; multipart flow with presigned part URLs uploaded via `fetch` and completed with ETags produces the object; invalid ETag → `InvalidMultipartUploadError`; ranged `getObject` returns the exact bytes and `ContentRange`; `putObject`/`headObject`/`deleteObject`; missing key → `StorageObjectNotFoundError` |
| `src/storage/storage.keys.spec.ts` | Unit | Key layout |

**Dependencies:** SI-03.2

**Acceptance criteria:**

- Parts PUT directly to the presigned URLs (no API involvement) assemble into one object whose `ContentLength` equals the sum of parts
- The bucket is created at boot when missing and boot does not fail when it exists

---

### SI-03.4 — Video Entity, Migration and Channel Relation

**Description:** Create the `videos` table owned by a channel, with status lifecycle, storage keys, duration/metadata and the unique slug (Data Model below). Add the inverse relation on `Channel` and the channel lookup needed by uploads (validation DG-1).

**Technical actions:**

- `src/videos/video-status.enum.ts` — `VideoStatus { DRAFT='draft', PROCESSING='processing', READY='ready', FAILED='failed' }` (TD-08).
- `src/videos/entities/video.entity.ts` — `@Entity('videos')` per the Data Model; `size_bytes` `bigint` with a number transformer; `@ManyToOne(() => Channel, (c) => c.videos, { onDelete: 'CASCADE' })` + `@JoinColumn({ name: 'channel_id' })`; `@Index()` on `channel_id`; `slug` unique.
- `src/channels/entities/channel.entity.ts` — add `@OneToMany(() => Video, (v) => v.channel) videos` (no column change).
- `src/channels/channels.service.ts` — add `findByUserId(userId): Promise<Channel | null>`.
- Generate the migration with the CLI (`npm run migration:generate -- src/database/migrations/CreateVideos`) and review it.
- `src/test/create-test-data-source.ts` — `cleanAllTables` deletes `videos` first.
- `src/database/migrations.integration-spec.ts` — include `CreateVideos`; drop `videos` + `videos_status_enum`; assert 3 migrations / 5 tables; revert of the last migration removes `videos`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/entities/video.entity.integration-spec.ts` | Integration | Defaults (`status = draft`), unique slug, enum rejects unknown status, `size_bytes` round-trips as number > 2³¹, cascade delete with channel, `metadata` jsonb |
| `src/database/migrations.integration-spec.ts` | Integration | Apply/revert including `CreateVideos` |
| `src/channels/channels.service.integration-spec.ts` | Integration | `findByUserId` returns the user's channel or `null` |

**Dependencies:** SI-03.1, SI-03.2

**Acceptance criteria:**

- `npm run migration:run` creates `videos` with FK to `channels` and the `videos_status_enum` type
- Inserting two videos with the same slug fails with a unique violation
- Deleting a channel deletes its videos

---

### SI-03.5 — Queue Module and Upload Initiation (Draft Pre-registration)

**Description:** Register BullMQ and implement `POST /videos`: validates the declared file, pre-registers the video as `draft` with a unique slug, creates the S3 multipart upload and returns the presigned part URLs (TD-02, TD-06, TD-08, TD-09).

**Technical actions:**

- `src/queue/queue.module.ts` — `BullModule.forRootAsync` with `connection` from `queueConfig` (host `redis`).
- `src/videos/videos.constants.ts` — `VIDEO_PROCESSING_QUEUE = 'video-processing'`, `PROCESS_VIDEO_JOB = 'process-video'`, `ALLOWED_VIDEO_CONTENT_TYPES`, `VIDEO_SLUG_LENGTH = 11`, `VIDEO_SLUG_MAX_ATTEMPTS = 5`, `MIN_UPLOAD_PART_SIZE_BYTES`.
- `src/videos/video-slug.util.ts` — `generateVideoSlug()` = `randomBytes(8).toString('base64url')`.
- `src/videos/dto/create-video.dto.ts` — `title` (string, 1–100), `filename` (string, 1–255), `content_type` (`@IsIn(ALLOWED_VIDEO_CONTENT_TYPES)`), `size_bytes` (int ≥ 1).
- `src/videos/dto/video-response.dto.ts`, `src/videos/dto/initiate-upload-response.dto.ts` — response DTOs with `@ApiProperty`.
- `src/videos/videos.exceptions.ts` — domain exceptions from the Error Catalog.
- `src/videos/videos.service.ts` — `initiateUpload(userId, dto)`: resolve channel (`ChannelsService.findByUserId`, else `CHANNEL_NOT_FOUND`); reject `size_bytes > VIDEO_MAX_SIZE_BYTES` (`VIDEO_TOO_LARGE`); pre-generate the video id (`randomUUID`) and storage key; pick a free slug (pre-check + unique-violation retry, max 5); `createMultipartUpload`; save the row as `draft` with `upload_id`; on insert failure abort the multipart upload (compensation); presign `ceil(size/partSize)` part URLs; return `{ video, upload }`.
- `src/videos/videos.controller.ts` — `@Post()` `201`, `@ApiBearerAuth('access-token')`.
- `src/videos/videos.module.ts` — imports `TypeOrmModule.forFeature([Video])`, `ChannelsModule`, `StorageModule`, `BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE })`; registered in `AppModule` together with `QueueModule`. **No processor** in this module (TD-04).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/video-slug.util.spec.ts` | Unit | 11 chars, base64url alphabet, randomness |
| `src/videos/videos.service.spec.ts` | Unit | Too large → `VIDEO_TOO_LARGE`; no channel → `CHANNEL_NOT_FOUND`; slug collision retried; part count = ceil(size/partSize); multipart aborted when insert fails |
| `src/videos/videos.service.integration-spec.ts` | Integration (DB + MinIO) | Draft row persisted with channel, slug, storage key, upload id; returned URLs accept a PUT |
| `test/videos.e2e-spec.ts` | E2E | `POST /videos` 201 shape; 401 without token; 400 on unsupported content type / missing title; 413 above 10 GiB |

**Dependencies:** SI-03.3, SI-03.4

**Acceptance criteria:**

- `POST /videos` with a valid body returns 201, the DB holds a `draft` video linked to the user's channel, and the response carries `ceil(size_bytes / part_size_bytes)` presigned URLs on the storage host (not the API)
- Two initiations never share a slug
- A 10 GiB declaration is accepted; 10 GiB + 1 byte returns `413 VIDEO_TOO_LARGE`

---

### SI-03.6 — Upload Completion and Job Enqueue

**Description:** Implement `POST /videos/:id/upload-completion`: the owner sends the part ETags, the API completes the multipart upload, verifies the real object size, moves the video to `processing` and enqueues the processing job atomically (TD-02, TD-08, Events/Messages).

**Technical actions:**

- `src/videos/dto/complete-upload.dto.ts` — `parts: UploadedPartDto[]` (`@ValidateNested`, `@ArrayMinSize(1)`, `@Type`), `UploadedPartDto { part_number: int 1–10000, etag: string }`.
- `VideosService.completeUpload(userId, videoId, dto)`: video by id (else `VIDEO_NOT_FOUND`); owner check via `channel.user_id` (else `VIDEO_ACCESS_DENIED`); `status` must be `draft` (else `INVALID_VIDEO_STATUS`); `completeMultipartUpload` (sorted parts; `InvalidMultipartUploadError` → `INVALID_UPLOAD_PARTS`); `headObject` real size; if above max → delete object, set `failed` with reason, throw `VIDEO_TOO_LARGE`; then `dataSource.transaction`: conditional update `draft → processing` (+ `size_bytes`, `upload_id = null`) and `queue.add(PROCESS_VIDEO_JOB, { videoId }, { jobId: videoId, attempts, backoff: exponential 5000, removeOnComplete, removeOnFail })` inside the callback — an enqueue failure rolls back the status.
- Controller `@Post(':id/upload-completion')`, `@HttpCode(202)`, `ParseUUIDPipe`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/videos.service.spec.ts` | Unit | Not found / not owner / wrong status; invalid parts mapped; enqueue options; enqueue failure propagates (transaction rollback) |
| `src/videos/videos.service.integration-spec.ts` | Integration (DB + MinIO + Redis, isolated BullMQ `prefix`) | After real part upload + completion the row is `processing`, `size_bytes` equals the object size and a job with `jobId = videoId` exists in Redis |
| `test/videos.e2e-spec.ts` | E2E | 202 with `status: processing`; 403 for another user's video; 404 unknown id; 409 on second completion; 400 on bad ETag |

**Dependencies:** SI-03.5

**Acceptance criteria:**

- Completing an upload returns 202 and the video is `processing` in the DB with exactly one job enqueued
- Completing someone else's video returns 403 `VIDEO_ACCESS_DENIED`; completing twice returns 409 `INVALID_VIDEO_STATUS`

---

### SI-03.7 — Video Worker: Metadata Extraction and Thumbnail

**Description:** Create the separate worker process (`src/worker.ts`) and its Compose service. The worker consumes `video-processing` jobs, runs `ffprobe`/`ffmpeg` over a short-lived presigned URL, stores the thumbnail and moves the video to `ready`, or to `failed` after the last attempt / on a permanent error (TD-04, TD-05, TD-08).

**Technical actions:**

- `src/database/typeorm-options.ts` — shared `TypeOrmModuleOptions` factory used by `AppModule` and `WorkerModule` (no duplicated connection config).
- `src/videos/processing/ffmpeg.service.ts` — `probe(input): Promise<VideoProbeResult>` (`ffprobe -v error -print_format json -show_format -show_streams`), `extractFrame(input, seconds): Promise<Buffer>` (`ffmpeg -ss … -frames:v 1 -vf scale='min(1280,iw)':-2 -f image2 -c:v mjpeg pipe:1`) via `execFile` (argument array, no shell).
- `src/videos/processing/video-processing.errors.ts` — `PermanentProcessingError` (+ `VideoNotFoundForProcessingError`, `InvalidVideoFileError`) and `VideoNotYetProcessableError` (transient).
- `src/videos/processing/video-processing.service.ts` — `process(videoId)`: missing → permanent; `ready`/`failed` → `'skipped'`; `draft` → transient; presign GET (internal endpoint, 1h); probe; no video stream → permanent `InvalidVideoFileError`; thumbnail at `min(duration × 0.1, 10)` s → `putObject(videoThumbnailKey(id), jpeg, 'image/jpeg')`; conditional update `processing → ready` with `duration_seconds`, `metadata` (`format_name`, `bit_rate`, `width`, `height`, `video_codec`, `audio_codec`, `frame_rate`), `thumbnail_key`, `processed_at`. `markFailed(videoId, reason)` — conditional `processing → failed` with `processing_error`.
- `src/videos/processing/video.processor.ts` — `@Processor(VIDEO_PROCESSING_QUEUE)` `extends WorkerHost`; on error: final when permanent or `job.attemptsStarted >= job.opts.attempts` → `markFailed`; permanent → throw `UnrecoverableError`, else rethrow (BullMQ retries); logs with Nest `Logger`.
- `src/videos/processing/video-processing.module.ts` — `TypeOrmModule.forFeature([Video])`, `ChannelsModule`, `StorageModule`, `BullModule.registerQueue`; providers: processor, service, ffmpeg.
- `src/worker.module.ts` + `src/worker.ts` — `ConfigModule` (same namespaces + Joi), `TypeOrmModule.forRootAsync`, `QueueModule`, `VideoProcessingModule`; `NestFactory.createApplicationContext`, `enableShutdownHooks()`.
- `package.json` — `start:worker` (`ts-node` with CommonJS compiler options, same approach as the `seed` script).
- `compose.yaml` — `video-worker` service: same build/bind-mount, `command: npm run start:worker`, `depends_on` db/redis/minio healthy, `restart: unless-stopped`.

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/processing/ffmpeg.service.integration-spec.ts` | Integration (real FFmpeg) | Probe of a generated sample (`ffmpeg -f lavfi`) returns duration ≈ 3s, 320×240, h264/aac; frame extraction returns a JPEG (SOI `FFD8`); probe of a non-video file rejects |
| `src/videos/processing/video-processing.service.integration-spec.ts` | Integration (DB + MinIO + FFmpeg) | Sample uploaded → `process` sets `ready`, duration, metadata, thumbnail object exists; garbage file → `InvalidVideoFileError`; `draft` → transient error; `ready` → skipped; `markFailed` only from `processing` |
| `src/videos/processing/video.processor.spec.ts` | Unit | Success path; transient error on non-final attempt rethrown without `markFailed`; final attempt marks failed; permanent error marks failed and throws `UnrecoverableError` |

**Dependencies:** SI-03.6

**Acceptance criteria:**

- `docker compose up -d` starts `video-worker`; its logs show the processor connected to Redis
- Completing an upload of a real video leads to `status = ready` with `duration_seconds`, `metadata` and a thumbnail object, without any API involvement
- A corrupt upload ends as `failed` with `processing_error` set and is not retried

---

### SI-03.8 — Read, Streaming, Download and Thumbnail Endpoints

**Description:** Public endpoints that expose the unique URL and deliver bytes through the API range proxy (TD-06, TD-07).

**Technical actions:**

- `src/videos/byte-range.util.ts` — `parseByteRange(header, size)` → `{ start, end }` | `null` (absent / multi-range / malformed → full content) | `'unsatisfiable'`; supports `bytes=a-b`, `bytes=a-`, `bytes=-n`.
- `VideosService`: `findBySlug(slug)` (any status, else `VIDEO_NOT_FOUND`); `openStream(slug, rangeHeader)` (requires `ready`, else `VIDEO_NOT_READY`; unsatisfiable → `RANGE_NOT_SATISFIABLE`); `openDownload(slug)`; `openThumbnail(slug)`. Each returns `{ stream, contentType, contentLength, contentRange?, size, filename }`.
- Controller (all `@Public()` + `@SkipThrottle()`, no `@ApiBearerAuth`): `GET /videos/:slug` (`VideoResponseDto`), `GET /videos/:slug/stream` (`@Res({ passthrough: true })` → `206` + `Content-Range` when ranged, `200` otherwise, `Accept-Ranges: bytes`, returns `StreamableFile`), `GET /videos/:slug/download` (`Content-Disposition: attachment; filename="…"`), `GET /videos/:slug/thumbnail` (`image/jpeg`).
- `VideoResponseDto` exposes `url` (`{APP_URL}/videos/{slug}`), `stream_url`, `download_url`, `thumbnail_url` (null until ready).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `src/videos/byte-range.util.spec.ts` | Unit | All range forms, clamping of `end`, suffix larger than size, malformed/multi-range, unsatisfiable |
| `src/videos/videos.service.spec.ts` | Unit | Not ready → `VIDEO_NOT_READY`; range passed to storage; unsatisfiable → `RANGE_NOT_SATISFIABLE` |
| `test/videos.e2e-spec.ts` | E2E | Read returns status + URLs anonymously; stream `Range: bytes=0-99` → 206, `Content-Range: bytes 0-99/<size>`, 100 bytes equal to the source; no Range → 200 full; out-of-range → 416; download → attachment with full bytes; thumbnail → `image/jpeg`; not-ready → 409; unknown slug → 404 |

**Dependencies:** SI-03.7

**Acceptance criteria:**

- A player can seek: each `Range` request returns only the requested bytes with `206`
- Download returns the original file byte-for-byte with `Content-Disposition: attachment`
- Endpoints work without authentication and are not rate-limited

---

### SI-03.9 — End-to-end Flow, OpenAPI Export and Documentation

**Description:** Prove the whole phase against the real Compose stack (TD-10) and update the contract and AI documentation.

**Technical actions:**

- `test/videos.e2e-spec.ts` — full flow: register channel owner → `POST /videos` with a generated sample → PUT every part to the presigned URLs → `POST /videos/:id/upload-completion` → poll `GET /videos/:slug` until the **real `video-worker` container** sets `ready` → assert duration/metadata/thumbnail → stream (206) → download; failure flow with a corrupt file ending in `failed`.
- Multi-part path: the e2e suite sets `VIDEO_UPLOAD_PART_SIZE_BYTES` to the 5 MiB minimum for its in-process API (part size only affects presigning, not the worker) and uploads a generated sample larger than 5 MiB, so the real flow assembles ≥ 2 parts.
- Regenerate `nestjs-project/openapi.json` (`npm run openapi:export`); extend `openapi-export.integration-spec.ts` to assert the `/videos` paths and their security requirements.
- Update root `CLAUDE.md` (queue = BullMQ/Redis, videos module) and `nestjs-project/CLAUDE.md` (new services, worker, storage, endpoints, env keys, verification commands).

**Tests:**

| File | Layer | Verifies |
|------|-------|----------|
| `test/videos.e2e-spec.ts` | E2E | Full upload → processing → streaming → download flow with the real worker; failure flow |
| `src/openapi-export.integration-spec.ts` | Integration | `/videos` paths exported; `POST /videos` requires `access-token`; read endpoints do not |

**Dependencies:** SI-03.8

**Acceptance criteria:**

- The full flow passes with `npm run test:e2e` while the `video-worker` container is running
- `openapi.json` lists every `/videos` endpoint
- Definition of Done: `npm test -- --runInBand`, `npm run test:e2e`, `npx tsc --noEmit` and `npm run lint` all pass

---

## Technical Specifications

### Data Model

#### Video

| Field | Type | Constraints | Notes |
|-------|------|-------------|-------|
| id | uuid | PK, generated in code (`randomUUID`) before insert | Needed to build the storage key before the row exists |
| channel_id | uuid | FK → channels.id, not null, `ON DELETE CASCADE`, indexed | Owner (phase-03-videos/TD-03) |
| title | varchar(100) | not null | Editable in Fase 04 |
| slug | varchar(11) | unique, not null | Public URL id, base64url (TD-06) |
| status | enum `videos_status_enum` | not null, default `draft`, values `draft`, `processing`, `ready`, `failed` | TD-08 |
| original_filename | varchar(255) | not null | Used in `Content-Disposition` |
| content_type | varchar(100) | not null | Allowlist (TD-09) |
| size_bytes | bigint | not null | Declared at initiation, replaced by the real object size at completion; number transformer |
| storage_key | varchar(255) | not null | `videos/{id}/source` (TD-03) |
| upload_id | varchar(1024) | nullable | S3 multipart upload id while `draft`; cleared on completion |
| thumbnail_key | varchar(255) | nullable | `videos/{id}/thumbnail.jpg`, set when `ready` |
| duration_seconds | double precision | nullable | From ffprobe `format.duration` (TD-05) |
| metadata | jsonb | nullable | `format_name`, `bit_rate`, `width`, `height`, `video_codec`, `audio_codec`, `frame_rate` |
| processing_error | text | nullable | Reason of the terminal `failed` state |
| processed_at | timestamp | nullable | When `ready` |
| created_at | timestamp | not null, auto | `@CreateDateColumn` |
| updated_at | timestamp | not null, auto | `@UpdateDateColumn` |

**Relations:** `Channel` has many `Video` (one-to-many; `Video.channel` many-to-one, owning side `channel_id`).
**Indexes:** unique on `slug`; index on `channel_id`.

**Status lifecycle (TD-08):**

```
draft ──(POST /videos/:id/upload-completion)──▶ processing ──(worker ok)──▶ ready
  │                                                  └──(permanent error | last attempt)──▶ failed
  └──(object larger than VIDEO_MAX_SIZE_BYTES at completion)──▶ failed
```

#### Object storage layout (TD-03)

| Bucket | Key | Content |
|--------|-----|---------|
| `streamtube-videos` (private) | `videos/{videoId}/source` | Original upload (multipart) |
| `streamtube-videos` | `videos/{videoId}/thumbnail.jpg` | JPEG frame, max width 1280px |

---

### API Contracts

#### POST /videos (SI-03.5)

**Request headers:** `Authorization: Bearer <access_token>`, `Content-Type: application/json`

**Request body:**
- title: string, required — 1–100 chars
- filename: string, required — 1–255 chars
- content_type: string, required — one of `video/mp4`, `video/quicktime`, `video/webm`, `video/x-matroska`, `video/x-msvideo`, `video/mpeg`
- size_bytes: integer, required — ≥ 1, ≤ `VIDEO_MAX_SIZE_BYTES` (10737418240)

**Response 201:**
- video: `VideoResponse` (status `draft`)
- upload.upload_id: string
- upload.part_size_bytes: integer
- upload.part_count: integer
- upload.expires_at: string (ISO date)
- upload.parts: `[{ part_number: integer, url: string }]` — presigned `PUT` URLs on the storage host

**Error responses:** 400 `VALIDATION_ERROR`; 401; 404 `CHANNEL_NOT_FOUND`; 413 `VIDEO_TOO_LARGE`; 429 (inherited throttler)

**Client protocol (TD-02):** split the file into `part_size_bytes` chunks (last part may be smaller), `PUT` chunk *n* to `parts[n-1].url` **directly to storage**, keep each response `ETag` header, then call the completion endpoint.

#### POST /videos/:id/upload-completion (SI-03.6)

**Request headers:** `Authorization: Bearer <access_token>`, `Content-Type: application/json`

**Path:** id — uuid

**Request body:**
- parts: array, required, ≥ 1 — `{ part_number: integer 1–10000, etag: string }`

**Response 202:** `VideoResponse` (status `processing`)

**Error responses:** 400 `VALIDATION_ERROR` | `INVALID_UPLOAD_PARTS`; 401; 403 `VIDEO_ACCESS_DENIED`; 404 `VIDEO_NOT_FOUND`; 409 `INVALID_VIDEO_STATUS`; 413 `VIDEO_TOO_LARGE`

#### GET /videos/:slug (SI-03.8)

**Response 200:** `VideoResponse`
**Error responses:** 404 `VIDEO_NOT_FOUND`

`VideoResponse`: `id`, `slug`, `title`, `status`, `original_filename`, `content_type`, `size_bytes`, `duration_seconds` (nullable), `metadata` (nullable object), `processing_error` (nullable), `url`, `stream_url`, `download_url`, `thumbnail_url` (nullable until `ready`), `created_at`, `updated_at`.

#### GET /videos/:slug/stream (SI-03.8)

**Request headers:** `Range: bytes=<start>-<end>` (optional; also `bytes=<start>-` and `bytes=-<suffix>`)

**Response 206:** body = requested bytes; headers `Content-Range: bytes <start>-<end>/<size>`, `Content-Length`, `Content-Type` (video content type), `Accept-Ranges: bytes`
**Response 200:** full body (no/ignored `Range`), `Accept-Ranges: bytes`
**Error responses:** 404 `VIDEO_NOT_FOUND`; 409 `VIDEO_NOT_READY`; 416 `RANGE_NOT_SATISFIABLE`

#### GET /videos/:slug/download (SI-03.8)

**Response 200:** full body; headers `Content-Disposition: attachment; filename="<original_filename>"`, `Content-Length`, `Content-Type`
**Error responses:** 404 `VIDEO_NOT_FOUND`; 409 `VIDEO_NOT_READY`

#### GET /videos/:slug/thumbnail (SI-03.8)

**Response 200:** `image/jpeg`
**Error responses:** 404 `VIDEO_NOT_FOUND`; 409 `VIDEO_NOT_READY`

---

### Authorization Matrix

| Endpoint | Anonymous | Authenticated | Owner (channel of the video) | Throttled |
|----------|-----------|---------------|------------------------------|-----------|
| POST /videos | ✗ | ✓ (creates in own channel) | — | ✓ (inherited 10/min) |
| POST /videos/:id/upload-completion | ✗ | ✗ (403) | ✓ | ✓ |
| GET /videos/:slug | ✓ | ✓ | ✓ | ✗ (`@SkipThrottle`) |
| GET /videos/:slug/stream | ✓ | ✓ | ✓ | ✗ |
| GET /videos/:slug/download | ✓ | ✓ | ✓ | ✗ |
| GET /videos/:slug/thumbnail | ✓ | ✓ | ✓ | ✗ |

Object storage is private; clients only receive presigned **upload part** URLs (6h) — reads always go through the API (TD-07).

---

### Error Catalog

Error response format inherited from Phase 02: `{ statusCode, error, message }`.

| errorCode | HTTP | Trigger |
|-----------|------|---------|
| CHANNEL_NOT_FOUND | 404 | `POST /videos` by a user without a channel |
| VIDEO_TOO_LARGE | 413 | Declared `size_bytes` > `VIDEO_MAX_SIZE_BYTES`, or uploaded object larger than the limit at completion (video set to `failed`) |
| VIDEO_NOT_FOUND | 404 | Unknown video id (completion) or slug (read/stream/download/thumbnail) |
| VIDEO_ACCESS_DENIED | 403 | Completion of a video whose channel is not the caller's |
| INVALID_VIDEO_STATUS | 409 | Completion when the video is not `draft` |
| INVALID_UPLOAD_PARTS | 400 | Storage rejects the part list (wrong ETag, missing part, unknown upload) |
| VIDEO_NOT_READY | 409 | Stream/download/thumbnail when status ≠ `ready` |
| RANGE_NOT_SATISFIABLE | 416 | `Range` start beyond the object size |
| VALIDATION_ERROR | 400 | DTO validation (inherited) |

Worker-side (not HTTP; persisted in `videos.processing_error`): `InvalidVideoFileError` (no video stream / ffprobe failure — permanent), `VideoNotFoundForProcessingError` (permanent), `VideoNotYetProcessableError` (transient, retried).

---

### Events/Messages

#### video-processing / process-video

**Payload:**
```json
{ "videoId": "uuid" }
```
**Queue:** BullMQ queue `video-processing` on Redis (`redis:6379`), job name `process-video`, `jobId = videoId` (per `phase-03-videos/TD-01`)
**Producer:** `VideosService.completeUpload` (per `phase-03-videos/TD-08`) — enqueued inside the DB transaction that moves the video `draft → processing`
**Consumer:** `VideoProcessor` in the `video-worker` container → `VideoProcessingService.process` (per `phase-03-videos/TD-04`, `TD-05`)
**Trigger:** successful `POST /videos/:id/upload-completion`
**Job options:** `attempts = VIDEO_PROCESSING_ATTEMPTS` (3), `backoff: { type: 'exponential', delay: 5000 }`, `removeOnComplete: true`, `removeOnFail: true`
**Delivery semantics:** at-least-once — the consumer is idempotent (skips `ready`/`failed`, overwrites the same thumbnail key, conditional status updates) (per `phase-03-videos/TD-08`)
**Outcomes:** `ready` (duration, metadata, thumbnail) | `failed` (`processing_error`) after a permanent error (`UnrecoverableError`) or the last attempt

---

## Dependency Map

```
SI-03.1 (no deps)
└── SI-03.2
    ├── SI-03.3
    └── SI-03.4 (also SI-03.1)

SI-03.3 + SI-03.4
└── SI-03.5
    └── SI-03.6
        └── SI-03.7
            └── SI-03.8
                └── SI-03.9
```

Linearized implementation order: SI-03.1 → SI-03.2 → SI-03.3, SI-03.4 (parallel) → SI-03.5 → SI-03.6 → SI-03.7 → SI-03.8 → SI-03.9

## Deliverables

- [ ] Baseline Definition of Done restored (lint, self-exiting test run, DB-independent migration spec)
- [ ] MinIO (object storage), Redis (queue broker) and `video-worker` (FFmpeg) services start with `docker compose up -d`
- [ ] `storage`, `queue` and `video` config namespaces validated by Joi; `.env.example` updated
- [ ] `StorageService` with private bucket, per-video key layout, presigned multipart and ranged reads
- [ ] `videos` table (migration `CreateVideos`) linked to `channels`, status enum `draft/processing/ready/failed`
- [ ] Upload up to 10 GiB directly to storage via presigned multipart URLs — no video bytes through the API
- [ ] Video pre-registered as `draft` with a unique 11-char slug when the upload starts
- [ ] Upload completion enqueues `process-video` atomically with the `draft → processing` transition
- [ ] Worker extracts duration + metadata (ffprobe) and generates a thumbnail (ffmpeg), sets `ready`; permanent/last-attempt failures set `failed` with reason
- [ ] Public read endpoint with unique URL; streaming with `206 Partial Content`; download as attachment; thumbnail
- [ ] `openapi.json` regenerated with `/videos` endpoints
- [ ] `CLAUDE.md` (root and `nestjs-project/`) updated with videos, queue/worker and storage
- [ ] All SI tests pass (`docker compose exec nestjs-api npm test -- --runInBand`)
- [ ] E2E tests pass (`docker compose exec nestjs-api npm run test:e2e`)
- [ ] Type check passes (`docker compose exec nestjs-api npx tsc --noEmit`)
- [ ] Lint passes (`docker compose exec nestjs-api npm run lint`)
