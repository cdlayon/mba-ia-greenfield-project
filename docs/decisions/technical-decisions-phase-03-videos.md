---
scope_type: phase
related_phases: [3]
status: decided
date: 2026-12-26
scope_description: "Backend foundation for video upload and processing: job queue technology, 10GB direct-to-storage upload protocol, object-storage layout, video worker runtime, FFmpeg metadata/thumbnail extraction, unique video URL, streaming/download delivery, video status lifecycle with failure handling, upload limits, and infra-backed testing strategy."
---

# Technical Decisions — Phase 03: Upload e Processamento de Vídeos

_Subprojects in scope:_

- `nestjs-project/` — backend that delivers the videos module (upload initiation/completion, read, stream, download, thumbnail), the video worker (queue consumer running FFmpeg), and the new Compose infrastructure (object storage, queue broker, worker container).
- `next-frontend/` — Frontend out of scope for this phase (assignment: "a interface de vídeo não faz parte do escopo desta fase"). No open decision in this document. Cross-layer contracts below (upload handshake, stream URL) are designed so a browser client can consume them later without backend changes.

_Inherited constraints (not reopened):_ NestJS 11 + TypeORM 0.3 + PostgreSQL 17 (Phase 01); `@nestjs/config` + `registerAs` namespaces + Joi validation (phase-01/TD-01..TD-04); global `JwtAuthGuard` with `@Public()` opt-out (phase-02-auth/TD-02); domain exception filter with `{ statusCode, error, message }` (phase-02-auth/TD-07); class-validator DTOs (phase-02-auth/TD-06). Object storage is fixed by `docs/project-plan.md` / `CLAUDE.md` as **S3-compatible (MinIO locally, S3 in production)** — this document decides _how_ to use it, not _which_ storage.

_Research sources:_ installed manifest `nestjs-project/package.json` (NestJS `^11.0.1`, TypeORM `^0.3.28`, Node 25 in `Dockerfile.dev`); npm registry metadata queried inside the `nestjs-api` container on 2026-12-26 (`@nestjs/bullmq@11.0.5` peer `@nestjs/common ^10||^11`, `bullmq@5.81.6`, `@aws-sdk/client-s3@3.x`, `@aws-sdk/s3-request-presigner@3.x`); official docs — BullMQ NestJS guide (https://docs.bullmq.io/guide/nestjs), BullMQ retries (https://docs.bullmq.io/guide/retrying-failing-jobs), Amazon S3 multipart limits (https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html), RFC 9110 §14 (Range requests / 206), FFmpeg/ffprobe documentation (https://ffmpeg.org/ffprobe.html). Details pinned per library in `docs/phases/phase-03-videos/library-refs.md`.

---

## TD-01: Job Queue Technology

**Scope:** Backend

**Capability:** Serviço de processamento em segundo plano (filas)

**Context:** `docs/project-plan.md` and `CLAUDE.md` list the Message Queue as "TBD". It is the main open stack decision of the phase: the API must publish a "process this video" job when an upload completes, and a separate Video Worker must consume it with retries. The choice drives a new Compose service, a new dependency set, and the worker programming model.

**Options:**

### Option A: BullMQ + Redis (`@nestjs/bullmq`)
- Jobs are stored in Redis; the API registers a `Queue` and calls `queue.add()`; the worker registers a `@Processor()` class extending `WorkerHost`. Retries/backoff, delayed jobs, deduplication by `jobId` and `UnrecoverableError` are built in.
- **Pros:** Official NestJS integration maintained by the Nest team (`@nestjs/bullmq@11` matches NestJS 11). Retry with exponential backoff is a job option (`attempts`, `backoff`). Redis is a single lightweight container (`redis:7-alpine`). Same TypeScript codebase for producer and consumer. Large adoption, good docs.
- **Cons:** Adds Redis as new infra. Redis persistence must be configured (AOF) if jobs must survive a broker restart. Not a general-purpose message bus (no fan-out routing like AMQP exchanges).

### Option B: RabbitMQ (AMQP) via `@nestjs/microservices` or `@golevelup/nestjs-rabbitmq`
- A broker with exchanges/queues; the worker is a microservice consuming messages with manual ack.
- **Pros:** Mature broker, rich routing, durable queues, language-agnostic consumers.
- **Cons:** Retry with backoff is not native — requires dead-letter exchanges + TTL queues or the delayed-message plugin. Heavier container and management. The Nest microservices transport is request/response-oriented; job semantics (attempts, progress, failed set) must be hand-built.

### Option C: pg-boss (PostgreSQL-backed queue)
- Jobs stored in a Postgres schema using `SKIP LOCKED`; no new infra.
- **Pros:** Zero new services — reuses PostgreSQL 17. Transactional enqueue in the same DB transaction as the status update (no dual-write).
- **Cons:** No official NestJS module; polling-based; adds write load to the primary DB that also serves the API; smaller community. Diverges from the architecture diagram, which shows the queue as a separate container.

### Option D: Amazon SQS (LocalStack locally)
- Managed queue in production, emulated by LocalStack in dev.
- **Pros:** Fully managed in AWS, pairs with S3.
- **Cons:** LocalStack is a heavy emulator; visibility-timeout based retries; vendor lock-in; no Nest-native processor model.

**Recommendation:** **Option A (BullMQ + Redis)** — official NestJS 11 integration, native retries/backoff/dedup that map directly onto TD-08's failure policy, a single small Redis container that matches the "Message Queue" box in `docs/diagrams/software-arch.mermaid`, and the same TypeScript codebase for API (producer) and worker (consumer).

**Decision:** A (BullMQ + Redis via `@nestjs/bullmq`)

**Libraries:** `@nestjs/bullmq@^11.0.5`, `bullmq@^5.81.x`

---

## TD-02: Upload Protocol for Files up to 10GB

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** A 10GB body must not flow through the NestJS process (memory, event-loop pressure, request timeouts, single-instance bandwidth). The handshake is cross-layer: the backend defines it now; a browser/CLI client executes it. The protocol also determines how the "draft pre-registration" (TD-08) is triggered.

**Options:**

### Option A: Multipart/form-data through the API (Multer streaming to S3)
- Client posts the file to the API; the API streams it to S3 (`@aws-sdk/lib-storage`).
- **Pros:** Simplest client; API sees every byte (can validate).
- **Cons:** All 10GB pass through the API — bandwidth and connection held for the whole upload; no resume; a single failure restarts the whole file. Violates "sem impacto na performance" and the assignment's explicit warning.

### Option B: tus resumable protocol (tus server in front of S3)
- A tus server (e.g., `@tus/server` + `@tus/s3-store`) receives chunks with `PATCH` and offsets; resumable.
- **Pros:** Resumable by design; mature client libs (tus-js-client).
- **Cons:** The chunks still traverse a Node server (the API or a new service) — the load moves but does not disappear. Extra protocol and service to operate.

### Option C: S3 Multipart Upload with presigned part URLs (direct-to-storage)
- API creates the video draft and an S3 multipart upload (`CreateMultipartUpload`), returns one presigned `PUT` URL per part. The client uploads parts **directly to MinIO/S3** (in parallel, retrying individual parts) and then calls the API to complete (`CompleteMultipartUpload` with the part ETags).
- **Pros:** Zero video bytes through the API — the API only handles two small JSON requests. Parts can be retried/parallelised independently. S3 supports up to 10,000 parts of 5MiB–5GiB (object up to 48.8TiB), comfortably covering 10GB. Native in S3 and MinIO; no extra service.
- **Cons:** Client must split the file and collect ETags (more client logic). Presigned URLs embed the storage host, so the storage endpoint must be reachable by the client (see TD-03). Abandoned multipart uploads need a lifecycle/abort policy.

### Option D: Single presigned PUT
- One presigned URL for the whole object.
- **Pros:** Simplest direct-to-storage flow.
- **Cons:** S3 single PUT is limited to 5GB — cannot satisfy 10GB. No partial retry.

**Recommendation:** **Option C (S3 multipart with presigned part URLs)** — it is the only option where the API never carries the 10GB payload, it is native to S3/MinIO (no extra service), and part-level retry gives resilience for large files.

**Decision:** C (S3 multipart upload with presigned part URLs, direct client → storage)

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

---

## TD-03: Object Storage Layout and Endpoint Strategy

**Scope:** Backend

**Capability:** Serviço de armazenamento de arquivos (vídeos e thumbnails)

**Context:** Storage is S3-compatible (MinIO in Docker). We must decide bucket/key organisation, access policy, and how presigned URLs work given that containers reach MinIO at `minio:9000` (Compose service name — `CLAUDE.md` forbids `localhost` between services) while external clients may reach it through another host. These keys are shared by `compose.yaml`, `.env.example`, the Joi schema and both API and worker.

**Options:**

### Option A: Single private bucket, per-video key prefix, separate internal/public endpoints
- One bucket `streamtube-videos`, private. Keys: `videos/{videoId}/source` (original file) and `videos/{videoId}/thumbnail.jpg`. Server-side operations use `S3_ENDPOINT` (internal, `http://minio:9000`); presigned URLs for clients are signed against `S3_PUBLIC_ENDPOINT` (defaults to the same internal host in dev; set to the public host/CDN in production). The bucket is created idempotently at boot.
- **Pros:** All artefacts of a video live under one prefix (simple cleanup, simple IAM policy). Keys derive from the immutable UUID, so they never collide. Private bucket — reads go through the API (TD-07). The endpoint split is the only way presigned URLs stay valid for both container and external clients.
- **Cons:** Two endpoint variables to configure; in dev, host-side clients must resolve `minio` (or set `S3_PUBLIC_ENDPOINT`).

### Option B: Separate buckets for videos and thumbnails
- `videos` and `thumbnails` buckets, possibly thumbnails public-read.
- **Pros:** Different policies/lifecycles per artefact type.
- **Cons:** Two buckets to provision and keep consistent; cleanup of a video spans buckets; public-read thumbnails bypass any future visibility rules (Phase 04 "unlisted").

### Option C: Public-read bucket with predictable keys
- **Pros:** Clients read directly with plain URLs.
- **Cons:** Anyone can enumerate/download originals; incompatible with drafts and future visibility rules.

**Recommendation:** **Option A** — one private bucket with UUID-derived keys is the smallest consistent layout, and the internal/public endpoint split is required for presigned URLs to work under Compose networking.

**Decision:** A (single private bucket `streamtube-videos`; keys `videos/{id}/source` and `videos/{id}/thumbnail.jpg`; `S3_ENDPOINT` internal + `S3_PUBLIC_ENDPOINT` for presigning; idempotent bucket creation at boot)

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

**Revisions:**
- 2026-12-26 — (plan-resolve, AMB-2) `S3_PUBLIC_ENDPOINT` defaults to `http://minio:9000` (Compose service name, per `CLAUDE.md` networking rule) so presigned URLs work for in-network clients (tests, worker). Host-side clients in dev resolve `minio` to the published port (e.g., `curl --resolve minio:9000:127.0.0.1`); production sets the public S3/CDN host. MinIO credentials: `S3_ACCESS_KEY`/`S3_SECRET_KEY` mirror `MINIO_ROOT_USER`/`MINIO_ROOT_PASSWORD` in `compose.yaml` (dev only).
- 2026-12-26 — (implement, SI-03.2) MinIO image: `minio/minio` is no longer published on Docker Hub (pull denied) and `quay.io/minio/minio` was unavailable; Compose uses `cgr.dev/chainguard/minio:latest` (MinIO server RELEASE.2026-12-21, same S3 API). Healthcheck uses bash `/dev/tcp` against `/minio/health/live` because the image has no curl/grep. Decision (S3-compatible, private bucket, key layout) unchanged.
- 2026-12-26 — (plan-resolve, MD-1) Abandoned multipart uploads: the video stays `draft` and the incomplete upload is left to the storage lifecycle policy (`AbortIncompleteMultipartUpload`, configured per environment). No cleanup endpoint/job in this phase — draft management belongs to Fase 04 ("Fluxo de rascunho → publicação").

---

## TD-04: Video Worker Runtime

**Scope:** Repo-wide

**Capability:** Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The architecture diagram defines a separate "Video Worker (FFmpeg)" container. We must decide where its code lives and how it is started, so that CPU-heavy FFmpeg work never runs inside the API process.

**Options:**

### Option A: Same NestJS codebase, separate entrypoint and container
- `src/worker.ts` boots `NestFactory.createApplicationContext(WorkerModule)` (no HTTP server). A `video-worker` Compose service runs this entrypoint from the same image/bind mount as `nestjs-api`, with FFmpeg installed in the image.
- **Pros:** Reuses entities, config namespaces, storage service and migrations — no duplicated models. Separate process/container, so FFmpeg load is isolated from the API and the worker scales independently (`docker compose up --scale video-worker=N`).
- **Cons:** Worker image carries API dependencies; a shared codebase requires discipline to keep the API from registering the processor.

### Option B: Separate subproject (`video-worker/`) with its own package.json
- **Pros:** Minimal worker image, independent deploys.
- **Cons:** Duplicates entity definitions/DB access or requires a shared package (monorepo tooling not present). More scaffolding for the same behaviour.

### Option C: In-process worker inside the API
- **Pros:** Simplest wiring.
- **Cons:** FFmpeg and job processing compete with HTTP traffic in the same process — contradicts the diagram and "sem travar o sistema".

**Recommendation:** **Option A** — a separate container satisfies the isolation requirement while the shared codebase avoids duplicating the `Video` entity and storage access.

**Decision:** A (shared `nestjs-project/` codebase, `src/worker.ts` entrypoint, dedicated `video-worker` Compose service; FFmpeg installed in `Dockerfile.dev`)

**Libraries:** — (FFmpeg/ffprobe system binaries from the Debian `ffmpeg` package)

---

## TD-05: Metadata Extraction and Thumbnail Generation

**Scope:** Backend

**Capability:** Transversal — covers: Processamento automático do vídeo após upload (extração de duração e metadados); Geração automática de thumbnail a partir de um frame do vídeo

**Context:** The worker must obtain duration and technical metadata and produce a thumbnail from a frame, for files up to 10GB, without exhausting disk or memory.

**Options:**

### Option A: ffprobe/ffmpeg CLI via `child_process.execFile`, reading the object through a presigned GET URL
- `ffprobe -v error -print_format json -show_format -show_streams <url>` returns JSON metadata; `ffmpeg -ss <t> -i <url> -frames:v 1 -vf scale=... -f image2 -c:v mjpeg pipe:1` returns one JPEG frame on stdout. FFmpeg's HTTP protocol issues range requests, so only the container index and the needed frame are read — the 10GB file is never downloaded.
- **Pros:** No temp disk usage; constant memory; no wrapper library to maintain; `execFile` (no shell) avoids injection since arguments are passed as an array.
- **Cons:** Requires FFmpeg in the image; parsing ffprobe JSON is our responsibility.

### Option B: `fluent-ffmpeg` wrapper
- **Pros:** Fluent API.
- **Cons:** The project was archived/deprecated by its maintainers (2025); adds a dependency for two commands.

### Option C: Download the whole object to a temp file, then run FFmpeg locally
- **Pros:** Works with any input, including non-seekable containers.
- **Cons:** Up to 10GB of temp disk per job and full transfer time before any work starts.

**Recommendation:** **Option A** — two well-defined CLI calls over a presigned URL keep the worker stateless and constant-memory for any file size.

**Decision:** A (ffprobe + ffmpeg via `execFile` over a short-lived presigned GET URL; thumbnail frame at 10% of duration capped at 10s; JPEG, max width 1280px)

**Libraries:** —

---

## TD-06: Unique Video URL Identifier

**Scope:** Cross-layer

**Capability:** URL única por vídeo, sem conflito com outros vídeos

**Context:** Each video needs a public, stable, non-conflicting identifier for its URL. The identifier is part of the API contract consumed by the future frontend (`/videos/{slug}`), so it is cross-layer.

**Options:**

### Option A: Expose the UUID primary key
- **Pros:** Already unique; no extra column.
- **Cons:** 36-char URLs; leaks the internal key; couples the public URL to the DB identity.

### Option B: Random 11-char base64url slug (YouTube-style), unique column + pre-check
- `crypto.randomBytes(8).toString('base64url')` → 11 chars (64 bits of entropy). Stored in `videos.slug` with a unique constraint; generation retries on the (astronomically rare) collision, following the pre-check pattern of `ChannelsService`.
- **Pros:** Short, URL-safe, non-enumerable, independent of title changes (Phase 04 edits title). DB unique constraint is the hard guarantee.
- **Cons:** Extra column and index.

### Option C: Title-derived slug + suffix
- **Pros:** Human-readable.
- **Cons:** Title is editable in Phase 04 (URL would change or drift); requires transliteration; collisions frequent.

### Option D: Hashids of a sequence
- **Pros:** Short, unique.
- **Cons:** Reversible/enumerable with the salt; requires a sequence column; adds a dependency.

**Recommendation:** **Option B** — short, non-enumerable and stable across title edits, with uniqueness enforced by the database.

**Decision:** B (11-char base64url slug, `UNIQUE` constraint, pre-check + retry up to 5 attempts)

**Libraries:** — (Node `crypto`)

---

## TD-07: Streaming and Download Delivery

**Scope:** Cross-layer

**Capability:** Transversal — covers: Reprodução via streaming (sem necessidade de download completo); Download do vídeo pelo usuário

**Context:** Viewers must start playback without downloading the whole file and must be able to download it. The bucket is private (TD-03). The contract (URLs, status codes, headers) is consumed by an HTML5 `<video>` element in the future frontend.

**Options:**

### Option A: API proxies byte ranges from S3 (HTTP Range → 206 Partial Content)
- `GET /videos/{slug}/stream` forwards a single `Range: bytes=start-end` header to S3 `GetObject` and pipes the returned stream with `206`, `Content-Range`, `Accept-Ranges: bytes`, `Content-Length`. Without `Range` it returns `200` with the full stream. `GET /videos/{slug}/download` streams the object with `Content-Disposition: attachment`.
- **Pros:** Standard RFC 9110 range semantics understood by every browser/player (seek = new range request). Private bucket stays private; future access rules (Phase 04 visibility) apply in one place. Works with internal Compose networking. Node streams pipe without buffering, so memory stays constant.
- **Cons:** Playback bandwidth passes through the API (acceptable at this stage; mitigated in production by a CDN or by switching to Option B).

### Option B: 302 redirect to a presigned GET URL
- **Pros:** Bytes served by storage/CDN, not the API; S3 handles Range natively.
- **Cons:** URL is bearer-like until it expires; depends on `S3_PUBLIC_ENDPOINT` being reachable by the player; harder to enforce future visibility rules.

### Option C: HLS/DASH adaptive streaming (transcode to segments)
- **Pros:** Adaptive bitrate, best UX at scale.
- **Cons:** Transcoding is a large additional processing pipeline not requested by the phase (the capability asks for playback without full download, which Range already satisfies).

**Recommendation:** **Option A** — satisfies "sem necessidade de download completo" with standard 206 semantics, keeps the bucket private, and keeps all access control in the API; Option B remains a drop-in production optimisation.

**Decision:** A (API range proxy: `206 Partial Content` for single byte ranges, `200` full stream otherwise, `416` for unsatisfiable ranges; download as attachment through the same proxy)

**Libraries:** `@aws-sdk/client-s3@^3.x`

**Revisions:**
- 2026-12-26 — (plan-resolve, AMB-1) Read endpoints (`GET /videos/{slug}`, `/stream`, `/download`, `/thumbnail`) are `@Public()` — `CLAUDE.md` project overview: "Anonymous users can watch freely". Stream/download/thumbnail require `status = ready` (`409 VIDEO_NOT_READY` otherwise); metadata read returns any status so the uploader can follow processing. Upload endpoints require authentication and channel ownership.
- 2026-12-26 — (plan-resolve, ICC-1) Inherited global `ThrottlerGuard` (phase-02-auth/TD-08, 10 req/min) would break playback (each seek is a new range request) and status polling. Read endpoints are decorated with `@SkipThrottle()`; upload endpoints keep the inherited limit.

---

## TD-08: Video Status Lifecycle and Failure Handling

**Scope:** Backend

**Capability:** Transversal — covers: Pré-cadastro automático do vídeo como rascunho ao iniciar o upload; Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The video row must exist as soon as the upload starts (draft pre-registration), reflect processing, and end in a terminal state visible in the database, including when processing fails.

**Options:**

### Option A: Status enum on `videos` + BullMQ retries + terminal `failed`
- `status` enum `draft → processing → ready | failed`. Row created as `draft` when the upload is initiated; moved to `processing` atomically when the upload is completed (conditional update `WHERE status = 'draft'`) and the job is enqueued inside the same DB transaction callback (enqueue failure rolls the status back). The worker retries transient errors (3 attempts, exponential backoff 5s); permanent errors (`UnrecoverableError`: video missing, no video stream) and the last failed attempt set `failed` + `processing_error`. Processing is idempotent (same keys overwritten; jobs deduplicated by `jobId = videoId`; a job for a video not in `processing` is skipped).
- **Pros:** Single source of truth in Postgres; minimal schema; failure reason queryable; aligned with TD-01 primitives.
- **Cons:** No per-attempt history (only BullMQ keeps it transiently).

### Option B: Separate `video_processing_jobs` table with attempt history
- **Pros:** Full audit trail.
- **Cons:** Extra entity and writes with no capability requiring history.

### Option C: Derive status from the queue state only
- **Pros:** No status column.
- **Cons:** Status lost when jobs are removed; DB does not reflect lifecycle (assignment requires it "refletido no banco").

**Recommendation:** **Option A** — minimal, DB-backed lifecycle with retries delegated to BullMQ and a queryable failure reason.

**Decision:** A (`draft` → `processing` → `ready` | `failed`; 3 attempts, exponential backoff 5000ms; `UnrecoverableError` for permanent failures; `processing_error` persisted)

**Libraries:** `bullmq@^5.81.x`

**Revisions:**
- 2026-12-26 — (plan-resolve, AMB-3) Worker behaviour by current status: `processing` → process; `ready`/`failed` → skip (idempotent no-op, job completes); `draft` → throw a retryable error (the enqueue happens inside the transaction callback, so the job can be picked up before the status commit becomes visible). Missing video → `UnrecoverableError`. Terminal `failed` is written only with a conditional `WHERE status = 'processing'`. Jobs use `removeOnComplete`/`removeOnFail` so a retried completion is not swallowed by `jobId` dedup (the failure reason is persisted in `videos.processing_error`). `VIDEO_PROCESSING_ATTEMPTS` (default 3) is env-configurable.

---

## TD-09: Upload Limits and Policies

**Scope:** Cross-layer

**Capability:** Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance

**Context:** The handshake (TD-02) needs concrete limits shared by the DTO validation, the response contract (part size/count), the Joi env schema and `.env.example`.

**Options:**

### Option A: Server-defined fixed part size (100 MiB), 10 GiB max, 6h URL expiry, video MIME allowlist
- Max size `10737418240` bytes (10 GiB) validated on initiation (declared size) and re-checked on completion (`HeadObject`; oversize objects are deleted and the video marked `failed`). Part size `104857600` (100 MiB) → at most 103 parts for 10 GiB (S3 limit 10,000; min part 5 MiB). Presigned part URLs valid for `21600`s (6h). Accepted MIME: `video/mp4`, `video/quicktime`, `video/webm`, `video/x-matroska`, `video/x-msvideo`, `video/mpeg`.
- **Pros:** Client gets every URL in one response; limits are env-configurable; predictable part count.
- **Cons:** Fixed part size is not optimal for every connection.

### Option B: Client-chosen part size
- **Pros:** Client can tune for its network.
- **Cons:** More validation surface (5 MiB–5 GiB, ≤10,000 parts) for little gain.

**Recommendation:** **Option A** — simple, env-configurable limits well inside S3 constraints.

**Decision:** A (`VIDEO_MAX_SIZE_BYTES=10737418240`, `VIDEO_UPLOAD_PART_SIZE_BYTES=104857600`, `VIDEO_UPLOAD_URL_EXPIRATION_SECONDS=21600`, MIME allowlist above)

**Libraries:** —

---

## TD-10: Testing Strategy for Storage, Queue and Worker

**Scope:** Backend

**Capability:** Transversal — covers: Serviço de armazenamento de arquivos (vídeos e thumbnails); Serviço de processamento em segundo plano (filas); Processamento automático do vídeo após upload (extração de duração e metadados)

**Context:** The assignment requires real infra to be exercised ("não simule o que dá para rodar de verdade"). We must decide how unit/integration/e2e tests touch MinIO, Redis and FFmpeg.

**Options:**

### Option A: Real Compose services (MinIO, Redis, worker container) + generated sample video
- Integration specs use the real `minio` and `redis` services and real FFmpeg (installed in the test container) with a sample video generated on the fly by `ffmpeg -f lavfi` (no binary fixtures in git). The processing service is integration-tested by calling it directly (no competing in-test BullMQ worker). The e2e spec drives the full flow over HTTP: initiate → PUT parts to the presigned URLs → complete → poll until the **real `video-worker` container** marks the video `ready` → stream with `Range` (206) → download → thumbnail. Unit specs mock collaborators only.
- **Pros:** Exercises the real protocol end to end; no extra tooling.
- **Cons:** E2E depends on the worker container being up; slower than mocks.

### Option B: Testcontainers
- **Pros:** Hermetic per-suite infra.
- **Cons:** Requires Docker-in-Docker from inside the `nestjs-api` container; not used by the project so far.

### Option C: Mock S3/queue (aws-sdk-client-mock, in-memory queue)
- **Pros:** Fast.
- **Cons:** Does not validate presigning, multipart, range semantics or FFmpeg — exactly what the assignment requires to be real.

**Recommendation:** **Option A** — consistent with how Phases 01–02 test against the Compose `db`/`mailpit` services, and it validates the real protocol.

**Decision:** A (real Compose services; sample video generated with `ffmpeg -f lavfi`; e2e waits on the real worker container)

**Libraries:** —

---

## Decisions Summary

| ID | Scope | Decision | Recommendation | Choice |
|----|-------|----------|---------------|--------|
| TD-01 | Backend | Job queue technology | BullMQ + Redis | A |
| TD-02 | Cross-layer | Upload protocol for 10GB | S3 multipart with presigned part URLs | C |
| TD-03 | Backend | Object storage layout & endpoints | Single private bucket, per-video prefix, internal/public endpoints | A |
| TD-04 | Repo-wide | Video worker runtime | Same codebase, separate entrypoint/container | A |
| TD-05 | Backend | Metadata & thumbnail extraction | ffprobe/ffmpeg CLI over presigned URL | A |
| TD-06 | Cross-layer | Unique video URL | 11-char base64url slug | B |
| TD-07 | Cross-layer | Streaming & download | API range proxy (206) | A |
| TD-08 | Backend | Status lifecycle & failure | Status enum + BullMQ retries + terminal failed | A |
| TD-09 | Cross-layer | Upload limits & policies | 10 GiB / 100 MiB parts / 6h / MIME allowlist | A |
| TD-10 | Backend | Testing strategy for infra | Real Compose services + generated sample | A |
