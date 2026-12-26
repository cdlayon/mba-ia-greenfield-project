---
kind: phase
name: phase-03-videos
sources_mtime:
  docs/project-plan.md: "2026-04-08T14:58:57-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-26T11:40:00-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-05-12T12:23:19-03:00"
  docs/decisions/technical-decisions-phase-01-configuracao-base.md: "2026-05-12T12:21:12-03:00"
  docs/phases/phase-02-auth/phase-02-auth.md: "2026-05-12T13:36:17-03:00"
---

# phase-03-videos — Context

## Scope

**Phase name:** Fase 03 — Upload e Processamento de Vídeos

**Capabilities**

- Serviço de armazenamento de arquivos (vídeos e thumbnails)
- Serviço de processamento em segundo plano (filas)
- Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance
- Pré-cadastro automático do vídeo como rascunho ao iniciar o upload
- Processamento automático do vídeo após upload (extração de duração e metadados)
- Geração automática de thumbnail a partir de um frame do vídeo
- URL única por vídeo, sem conflito com outros vídeos
- Reprodução via streaming (sem necessidade de download completo)
- Download do vídeo pelo usuário

**Out of scope:** Edição de informações do vídeo, categorias, visibilidade (público/unlisted), fluxo de publicação e painel do canal (Fase 04); interface de vídeo no `next-frontend/`.

**Deliverables:** upload de até 10GB funcional, processamento automático do vídeo, streaming funcionando, URLs únicas geradas.

**Affected subprojects:** `nestjs-project/`

**Deferred subprojects:** `next-frontend/` — the video UI is explicitly out of scope for this phase; the backend contracts (TD-02, TD-06, TD-07) are browser-consumable for a later frontend slice.

**Sequencing notes:** Depends on Fase 01 (configuração base) and Fase 02 (auth, users, channels — a video belongs to a channel; uploads require the authenticated user's channel).

**Neighbors (for boundary detection only):** Fase 02 — Cadastro, Login e Gerenciamento de Conta (prior), Fase 04 — Gerenciamento de Vídeos e Canal (next).

## Decisions Index

| Ref | Source | Scope | Topic | Status | Decision | Libraries |
|-----|--------|-------|-------|--------|----------|-----------|
| phase-03-videos/TD-01 | technical-decisions-phase-03-videos.md | Backend | Job Queue Technology | decided | A (BullMQ + Redis) | @nestjs/bullmq@^11.0.5, bullmq@^5.81.x |
| phase-03-videos/TD-02 | technical-decisions-phase-03-videos.md | Cross-layer | Upload Protocol for Files up to 10GB | decided | C (S3 multipart, presigned part URLs) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-03 | technical-decisions-phase-03-videos.md | Backend | Object Storage Layout and Endpoint Strategy | decided | A (single private bucket, per-video prefix, internal/public endpoints) | @aws-sdk/client-s3@^3.x, @aws-sdk/s3-request-presigner@^3.x |
| phase-03-videos/TD-04 | technical-decisions-phase-03-videos.md | Repo-wide | Video Worker Runtime | decided | A (same codebase, `src/worker.ts`, `video-worker` container) | — |
| phase-03-videos/TD-05 | technical-decisions-phase-03-videos.md | Backend | Metadata Extraction and Thumbnail Generation | decided | A (ffprobe/ffmpeg via execFile over presigned URL) | — |
| phase-03-videos/TD-06 | technical-decisions-phase-03-videos.md | Cross-layer | Unique Video URL Identifier | decided | B (11-char base64url slug) | — |
| phase-03-videos/TD-07 | technical-decisions-phase-03-videos.md | Cross-layer | Streaming and Download Delivery | decided | A (API range proxy, 206) | @aws-sdk/client-s3@^3.x |
| phase-03-videos/TD-08 | technical-decisions-phase-03-videos.md | Backend | Video Status Lifecycle and Failure Handling | decided | A (status enum + retries + terminal failed) | bullmq@^5.81.x |
| phase-03-videos/TD-09 | technical-decisions-phase-03-videos.md | Cross-layer | Upload Limits and Policies | decided | A (10 GiB / 100 MiB parts / 6h / MIME allowlist) | — |
| phase-03-videos/TD-10 | technical-decisions-phase-03-videos.md | Backend | Testing Strategy for Storage, Queue and Worker | decided | A (real Compose services + generated sample) | — |

_Source files:_

- `docs/decisions/technical-decisions-phase-03-videos.md`

## Capability Coverage

| Capability | Covered by |
|------------|------------|
| Serviço de armazenamento de arquivos (vídeos e thumbnails) | phase-03-videos/TD-03, phase-03-videos/TD-10 |
| Serviço de processamento em segundo plano (filas) | phase-03-videos/TD-01, phase-03-videos/TD-10 |
| Upload de vídeos com suporte a arquivos de até 10GB sem impacto na performance | phase-03-videos/TD-02, phase-03-videos/TD-09 |
| Pré-cadastro automático do vídeo como rascunho ao iniciar o upload | phase-03-videos/TD-08 |
| Processamento automático do vídeo após upload (extração de duração e metadados) | phase-03-videos/TD-04, phase-03-videos/TD-05, phase-03-videos/TD-08, phase-03-videos/TD-10 |
| Geração automática de thumbnail a partir de um frame do vídeo | phase-03-videos/TD-05 |
| URL única por vídeo, sem conflito com outros vídeos | phase-03-videos/TD-06 |
| Reprodução via streaming (sem necessidade de download completo) | phase-03-videos/TD-07 |
| Download do vídeo pelo usuário | phase-03-videos/TD-07 |

## Decisions Detail

### phase-03-videos/TD-01

**Recommendation:** Option A (BullMQ + Redis) — official NestJS 11 integration, native retries/backoff/dedup that map onto TD-08, a single small Redis container matching the "Message Queue" box in the architecture diagram, same TypeScript codebase for producer and consumer.

**Libraries:** `@nestjs/bullmq@^11.0.5`, `bullmq@^5.81.x`

### phase-03-videos/TD-02

**Recommendation:** Option C (S3 multipart with presigned part URLs) — the API never carries the 10GB payload; native to S3/MinIO; part-level retry.

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-03

**Recommendation:** Option A — single private bucket `streamtube-videos`, keys `videos/{id}/source` and `videos/{id}/thumbnail.jpg`, `S3_ENDPOINT` (internal) + `S3_PUBLIC_ENDPOINT` (presigning), idempotent bucket creation at boot.

**Revisions:** `S3_PUBLIC_ENDPOINT` defaults to `http://minio:9000` (host-side dev clients resolve `minio` to the published port); abandoned multipart uploads are left to the storage lifecycle policy and the video stays `draft` (draft management is Fase 04).

**Libraries:** `@aws-sdk/client-s3@^3.x`, `@aws-sdk/s3-request-presigner@^3.x`

### phase-03-videos/TD-04

**Recommendation:** Option A — shared `nestjs-project/` codebase, `src/worker.ts` entrypoint with `NestFactory.createApplicationContext`, dedicated `video-worker` Compose service, FFmpeg installed in `Dockerfile.dev`.

**Libraries:** —

### phase-03-videos/TD-05

**Recommendation:** Option A — `ffprobe -print_format json -show_format -show_streams` and `ffmpeg -ss <t> -frames:v 1` via `execFile` over a short-lived presigned GET URL; frame at 10% of duration capped at 10s; JPEG max width 1280px.

**Libraries:** —

### phase-03-videos/TD-06

**Recommendation:** Option B — 11-char base64url slug from `crypto.randomBytes(8)`, `UNIQUE` constraint, pre-check + retry up to 5 attempts.

**Libraries:** —

### phase-03-videos/TD-07

**Recommendation:** Option A — `GET /videos/{slug}/stream` forwards a single byte range to S3 and returns `206` with `Content-Range`/`Accept-Ranges`; `200` without `Range`; `416` for unsatisfiable ranges; `GET /videos/{slug}/download` streams as attachment.

**Revisions:** read endpoints are `@Public()` and `@SkipThrottle()` (anonymous viewing per `CLAUDE.md`; the inherited 10 req/min throttler would break seeking/polling); stream/download/thumbnail require `status = ready` (`409 VIDEO_NOT_READY`); upload endpoints are authenticated + owner-only and keep the inherited throttle.

**Libraries:** `@aws-sdk/client-s3@^3.x`

### phase-03-videos/TD-08

**Recommendation:** Option A — `draft` → `processing` → `ready` | `failed`; conditional status update + enqueue inside the same transaction callback; 3 attempts with exponential backoff 5000ms; `UnrecoverableError` for permanent failures; `processing_error` persisted; idempotent processing (`jobId = videoId`).

**Revisions:** worker by status — `processing` → process; `ready`/`failed` → skip; `draft` → retryable error (status commit not yet visible); missing video → `UnrecoverableError`. Terminal `failed` is written only with a conditional `WHERE status = 'processing'`. Jobs are removed on completion/failure (`removeOnComplete`/`removeOnFail`) so a retried completion is not swallowed by `jobId` dedup; the failure reason lives in `videos.processing_error`. `VIDEO_PROCESSING_ATTEMPTS` (default 3) is env-configurable.

**Libraries:** `bullmq@^5.81.x`

### phase-03-videos/TD-09

**Recommendation:** Option A — `VIDEO_MAX_SIZE_BYTES=10737418240`, `VIDEO_UPLOAD_PART_SIZE_BYTES=104857600`, `VIDEO_UPLOAD_URL_EXPIRATION_SECONDS=21600`, MIME allowlist (`video/mp4`, `video/quicktime`, `video/webm`, `video/x-matroska`, `video/x-msvideo`, `video/mpeg`).

**Libraries:** —

### phase-03-videos/TD-10

**Recommendation:** Option A — real `minio`/`redis` services and real FFmpeg in integration specs; sample video generated with `ffmpeg -f lavfi`; processing service integration-tested directly; e2e drives the full HTTP flow and waits for the real `video-worker` container.

**Libraries:** —

## Inherited Decisions Detail

### phase-01-configuracao-base/TD-01 … TD-04

**Recommendation:** `@nestjs/config` with namespaced `registerAs` factories (one file per domain in `src/config/`), Joi `validationSchema`, typed injection via `ConfigType<typeof xConfig>`, and the same factory reused as a plain function by non-DI contexts (`data-source.ts`).

**Libraries:** `@nestjs/config@^4.x`, `joi`

### phase-02-auth/TD-02

**Recommendation (as implemented):** custom `JwtAuthGuard` registered as global `APP_GUARD`; every route is protected unless decorated with `@Public()`; `@CurrentUser()` yields `JwtPayload { sub, email }`.

**Libraries:** `@nestjs/jwt@^11.0.0`

### phase-02-auth/TD-06

**Recommendation:** class-validator + class-transformer DTOs with global `ValidationPipe({ whitelist, forbidNonWhitelisted, transform })`.

**Libraries:** `class-validator@^0.14.x`, `class-transformer@^0.5.x`

### phase-02-auth/TD-07

**Recommendation:** domain exceptions (`DomainException` subclasses with `errorCode`/`httpStatus`) mapped by the global `DomainExceptionFilter` to `{ statusCode, error, message }`; services never throw Nest HTTP exceptions.

**Libraries:** —

### phase-02-auth/TD-08

**Recommendation:** `@nestjs/throttler` registered as global `APP_GUARD` (10 req/min). Applies to every controller registered in the app, including the new videos controller.

**Libraries:** `@nestjs/throttler@^6.x`

## Inherited Conventions

- Config namespaces via `registerAs` in `src/config/`, Joi schema in `src/config/env.validation.ts`, `.env.example` updated with every new key. _(from phase 01)_
- `TypeOrmModule.forRootAsync` with `autoLoadEntities: true`, `synchronize: false`; schema changes only through CLI-generated migrations. _(from phase 01)_
- Services own business logic and throw `DomainException` subclasses; controllers are thin (`.claude/rules/nestjs-layer-separation.md`, `nestjs-services.md`). _(from phase 02)_
- Error envelope `{ statusCode, error, message }` documented in OpenAPI through `ApiErrorEnvelope`. _(from phase 02)_
- Every entity registered in `TypeOrmModule.forFeature` of its owning module; `ChannelsModule` owns `Channel` and exports `ChannelsService`. _(from phase 02, SI-02.15)_
- Docker Compose service names as hosts (`db`, `mailpit`, …) — never `localhost`. _(from CLAUDE.md)_
- Integration/e2e suites share one database and run `--runInBand`; tests clean tables through `cleanAllTables` in `src/test/create-test-data-source.ts`. _(from phase 02)_
- Migration test (`src/database/migrations.integration-spec.ts`) imports migration classes explicitly and restores the schema in `afterAll`. _(from phase 02, SI-02.16)_

## Inherited Deferred Capabilities

_No inherited deferred capabilities._ (Phase 02 deferred its screens to `phase-02-auth-frontend`, already delivered.)

## Non-UI / Deferred Capabilities

| Capability | Status | Rationale | TD refs |
|------------|--------|-----------|---------|
| _(video UI in `next-frontend/`)_ | deferred | Not a Phase 03 capability bullet; the assignment states the video interface is out of scope. Contracts are browser-consumable. | phase-03-videos/TD-02, phase-03-videos/TD-07 |

## Baseline Findings (pre-existing, must be fixed for the Definition of Done)

Recorded while confirming the baseline suite on 2026-12-26 (Phases 01–02, unmodified fork):

| Finding | Evidence | Impact on this phase |
|---------|----------|----------------------|
| `src/database/migrations.integration-spec.ts` drops tables but not the `verification_tokens_type_enum` type → fails on any already-migrated DB | `QueryFailedError: type "verification_tokens_type_enum" already exists` | Spec must change anyway to include `CreateVideos` and its enum |
| `npm test` does not exit after all suites finish (open handle) | Jest prints the summary and keeps running; `--detectOpenHandles` points at the mailer adapter import | Full-suite DoD command hangs |
| `npm run lint` fails with 150 errors (mostly `no-unsafe-*` / `unbound-method` in test files; 6 in `channels.service.ts`) | `eslint` JSON report | DoD item 4 fails before any Phase 03 change |

**Resolution (IC-1):** the baseline fixes are planned as the first SI of this phase (they are prerequisites for the Definition of Done and the migration spec must change for `CreateVideos` anyway).

## Cross-module Dependencies

- `ChannelsService` (Fase 02) exposes only `createChannel`. Uploads must resolve the authenticated user's channel → add `findByUserId(userId)` to `ChannelsService` (Channel ownership stays in `ChannelsModule`, per SI-02.15). _(resolves DG-1)_
- `Channel` entity gains the inverse `@OneToMany(() => Video, (v) => v.channel)` side (entity rule: define both sides); no schema change on `channels`.

## Testing Requirements

Refer to the `testing-guide-nestjs-project` skill for layer requirements per artifact type. Phase 03 adds a new storage service (integration against MinIO), a queue producer and processor (unit + integration against Redis/FFmpeg), a new entity and migration (integration), controllers with streaming responses (e2e via supertest), and the first end-to-end flow involving the real `video-worker` container (TD-10).
