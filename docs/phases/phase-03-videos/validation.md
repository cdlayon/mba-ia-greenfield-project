---
kind: phase
name: phase-03-videos
status: clean
issue_count: 0
sources_mtime:
  docs/phases/phase-03-videos/context.md: "2026-12-26T12:05:00-03:00"
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-26T12:05:00-03:00"
  docs/project-plan.md: "2026-04-08T14:58:57-03:00"
  docs/decisions/technical-decisions-phase-02-auth.md: "2026-05-12T12:23:19-03:00"
issues:
  - id: IC-1
    status: resolved
    summary: "Baseline suite violates the Definition of Done before any Phase 03 change (lint 150 errors; npm test does not exit; migrations spec fails on a migrated DB)"
    resolved_by: clarification
  - id: AMB-1
    status: resolved
    summary: "phase-03-videos/TD-07 does not state who may call stream/download/read endpoints, nor which video statuses they accept"
    resolved_by: phase-03-videos/TD-07
  - id: AMB-2
    status: resolved
    summary: "phase-03-videos/TD-03 leaves the default of S3_PUBLIC_ENDPOINT undefined (internal service name vs localhost) for presigned URLs"
    resolved_by: phase-03-videos/TD-03
  - id: AMB-3
    status: resolved
    summary: "phase-03-videos/TD-08 enqueues inside the transaction callback but does not define worker behaviour when the job arrives before the 'processing' commit is visible (or when jobId dedup meets a retried completion)"
    resolved_by: phase-03-videos/TD-08
  - id: MD-1
    status: resolved
    summary: "No decision on abandoned multipart uploads (draft rows and incomplete uploads never completed)"
    resolved_by: phase-03-videos/TD-03
  - id: DG-1
    status: resolved
    summary: "Upload needs the authenticated user's channel, but ChannelsService (Fase 02) exposes only createChannel"
    resolved_by: clarification
  - id: ICC-1
    status: resolved
    summary: "Inherited global ThrottlerGuard (phase-02-auth/TD-08, 10 req/min) conflicts with range-based streaming (TD-07) and status polling"
    resolved_by: phase-03-videos/TD-07
advisories: []
---

# phase-03-videos — Validation

## Findings

### Inconsistencies

_None._

### Ambiguities

_None._

### Missing Decisions

_None._ Capability coverage gate: all 9 capability bullets map to ≥1 TD (see `context.md` → `## Capability Coverage`).

### Dependency Gaps

_None._

### Inherited Constraint Conflicts

_None._

### Unresolved Open Questions

_None._ All 10 TDs are `decided`.

### UI Coverage Gaps

_None._ (`next-frontend/` deferred — no UI inventory in this phase.)

## Resolved Issues

Validation ran twice. Run 1 (status `dirty`, 7 issues) → `plan-resolve` → Run 2 (status `clean`).

| ID | Category | Summary | Resolution |
|----|----------|---------|------------|
| IC-1 | Inconsistency | Baseline suite violates the DoD (lint 150 errors; `npm test` hangs on open handle; `migrations.integration-spec.ts` fails on a migrated DB because it does not drop `verification_tokens_type_enum`) | Clarification recorded in `context.md` → `## Baseline Findings`; fixes planned as SI-03.1 (prerequisite of every other SI) |
| AMB-1 | Ambiguity | Access rules of read/stream/download endpoints undefined | TD-07 Revision: read endpoints `@Public()`; stream/download/thumbnail require `ready` (`409 VIDEO_NOT_READY`); upload endpoints authenticated + owner-only |
| AMB-2 | Ambiguity | `S3_PUBLIC_ENDPOINT` default undefined | TD-03 Revision: default `http://minio:9000` (Compose service name); host-side dev clients resolve `minio`; production sets the public host |
| AMB-3 | Ambiguity | Worker behaviour when job precedes status commit; dedup vs retried completion | TD-08 Revision: `draft` → retryable error; `ready`/`failed` → skip; conditional terminal update; `removeOnComplete`/`removeOnFail` |
| MD-1 | Missing Decision | Abandoned multipart uploads | TD-03 Revision: storage lifecycle `AbortIncompleteMultipartUpload`; video stays `draft`; draft management deferred to Fase 04 |
| DG-1 | Dependency Gap | No way to resolve the user's channel from `ChannelsService` | Clarification in `context.md` → `## Cross-module Dependencies`: add `ChannelsService.findByUserId` (planned in SI-03.3) |
| ICC-1 | Inherited Constraint Conflict | Global throttler (10 req/min) vs range streaming/polling | TD-07 Revision: `@SkipThrottle()` on read endpoints; upload endpoints keep the inherited limit |
