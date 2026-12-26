---
libs:
  "@nestjs/bullmq":
    version: "^11.0.5"
    source: "https://docs.bullmq.io/guide/nestjs ; https://docs.nestjs.com/techniques/queues"
    fetched_at: "2026-12-26T11:30:00-03:00"
  bullmq:
    version: "^5.81.6"
    source: "https://docs.bullmq.io/guide/retrying-failing-jobs ; https://docs.bullmq.io/patterns/stop-retrying-jobs"
    fetched_at: "2026-12-26T11:30:00-03:00"
  "@aws-sdk/client-s3":
    version: "^3.x"
    source: "https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html ; https://docs.aws.amazon.com/AWSJavaScriptSDK/v3/latest/client/s3/"
    fetched_at: "2026-12-26T11:30:00-03:00"
  "@aws-sdk/s3-request-presigner":
    version: "^3.x"
    source: "https://github.com/aws/aws-sdk-js-v3/blob/main/packages/s3-request-presigner/README.md"
    fetched_at: "2026-12-26T11:35:00-03:00"
  ffmpeg:
    version: "Debian bookworm/trixie package (installed in Dockerfile.dev)"
    source: "https://ffmpeg.org/ffprobe.html ; https://ffmpeg.org/ffmpeg.html"
    fetched_at: "2026-12-26T11:35:00-03:00"
sources_mtime:
  docs/decisions/technical-decisions-phase-03-videos.md: "2026-12-26T12:05:00-03:00"
---

# phase-03-videos — Library References

Distilled docs for the libraries fixed in this phase. **Lookup method:** this phase was conducted with Kiro (see `.kiro/`); the context7 MCP server is configured in `.kiro/settings/mcp.json`, but it was not reachable from the session that produced this file, so the official documentation was fetched directly from the primary sources listed in the frontmatter, and versions were pinned against the npm registry queried **inside the `nestjs-api` container** (`npm view <pkg> version|peerDependencies`). After `npm install`, the API shapes below were cross-checked against the installed type definitions (`node_modules/**/dist-types`/`*.d.ts`) during implementation.

Version compatibility check (2026-12-26):

| Package | Pinned | Why this major |
|---------|--------|----------------|
| `@nestjs/bullmq` | `^11.0.5` | `peerDependencies`: `@nestjs/common ^10 \|\| ^11`, `bullmq ^3..^6` — matches installed NestJS `^11.0.1`. `12.x` targets NestJS 12 (`^10\|\|^11\|\|^12`) but the 11.x line is the one aligned with the project's major. |
| `bullmq` | `^5.81.6` | Latest 5.x; 6.x is a new major released after the Nest 11 line — staying on 5 avoids an unverified major. |
| `@aws-sdk/client-s3` / `@aws-sdk/s3-request-presigner` | `^3.x` (same minor for both) | Modular AWS SDK v3; both packages must share the same version. |

Installed versions after `npm install` (SI-03.2, `package-lock.json`): `@nestjs/bullmq@11.0.5`, `bullmq@5.81.6`, `@aws-sdk/client-s3@3.1197.0`, `@aws-sdk/s3-request-presigner@3.1197.0`. System: `ffmpeg`/`ffprobe` 5.1.9 (Debian bookworm, `Dockerfile.dev`). Infra images: `cgr.dev/chainguard/minio:latest` (MinIO RELEASE.2026-12-21 — `minio/minio` is no longer pullable from Docker Hub), `redis:7-alpine`.

## @nestjs/bullmq + bullmq

### Root connection and queue registration

```typescript
import { BullModule } from '@nestjs/bullmq';

BullModule.forRootAsync({
  inject: [queueConfig.KEY],
  useFactory: (cfg: ConfigType<typeof queueConfig>) => ({
    connection: { host: cfg.redisHost, port: cfg.redisPort }, // host = 'redis' (Compose service)
  }),
});

BullModule.registerQueue({ name: VIDEO_PROCESSING_QUEUE });
```

### Producer (API side)

```typescript
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';

constructor(@InjectQueue(VIDEO_PROCESSING_QUEUE) private readonly queue: Queue) {}

await this.queue.add(PROCESS_VIDEO_JOB, { videoId }, {
  jobId: videoId,                       // dedup: one live job per video
  attempts: 3,
  backoff: { type: 'exponential', delay: 5000 }, // 5s, 10s
  removeOnComplete: true,
  removeOnFail: true,
});
```

Exponential backoff waits `2^(attempts-1) * delay` ms between attempts. Without `attempts` a failed job is not retried.

### Consumer (worker side)

```typescript
import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';

@Processor(VIDEO_PROCESSING_QUEUE)
export class VideoProcessor extends WorkerHost {
  async process(job: Job<ProcessVideoJobData>): Promise<void> { /* ... */ }
}
```

- Throwing `UnrecoverableError` moves the job straight to the failed set, ignoring `attempts`.
- Exceptions thrown by a processor **must be `Error` instances**.
- `job.attemptsStarted` is incremented every time the job becomes active; `job.attemptsMade` after each failure. The final attempt is the one where `job.attemptsStarted >= job.opts.attempts`.
- A processor class is only instantiated in the module that lists it in `providers` — the API module registers the queue (producer) but **not** the processor; the processor lives in `WorkerModule` only.

## @aws-sdk/client-s3 + @aws-sdk/s3-request-presigner

### Client for MinIO

```typescript
new S3Client({
  endpoint: 'http://minio:9000',  // S3_ENDPOINT (internal) or S3_PUBLIC_ENDPOINT (presigning client)
  region: 'us-east-1',
  forcePathStyle: true,            // MinIO serves buckets as path segments
  credentials: { accessKeyId, secretAccessKey },
});
```

### Multipart upload with presigned part URLs

```typescript
const { UploadId } = await s3.send(new CreateMultipartUploadCommand({ Bucket, Key, ContentType }));

const url = await getSignedUrl(
  presignClient,
  new UploadPartCommand({ Bucket, Key, UploadId, PartNumber }),
  { expiresIn: 21600 },            // default 900s when omitted
);
// client: PUT <url> with the part bytes → response header ETag

await s3.send(new CompleteMultipartUploadCommand({
  Bucket, Key, UploadId,
  MultipartUpload: { Parts: [{ PartNumber, ETag }] },  // ascending PartNumber
}));
```

S3 limits (`qfacts`): max 10,000 parts; part size 5 MiB–5 GiB, **no minimum for the last part**; max object 48.8 TiB.

### Range reads

```typescript
const out = await s3.send(new GetObjectCommand({ Bucket, Key, Range: 'bytes=0-1023' }));
out.Body;          // Node Readable (SdkStreamMixin) — pipe, do not buffer
out.ContentRange;  // 'bytes 0-1023/12345' when a Range was sent
out.ContentLength;
```

An unsatisfiable range raises an S3 error named `InvalidRange` (HTTP 416).

### Other operations used

`HeadBucketCommand` / `CreateBucketCommand` (idempotent bootstrap; `BucketAlreadyOwnedByYou` is a valid outcome), `HeadObjectCommand` (`ContentLength` after completion), `PutObjectCommand` (thumbnail), `DeleteObjectCommand` (oversize cleanup), `AbortMultipartUploadCommand`.

## FFmpeg / ffprobe (system binaries)

```bash
# Metadata as JSON (reads only what it needs over HTTP range requests)
ffprobe -v error -print_format json -show_format -show_streams "<presigned-url>"

# One JPEG frame to stdout
ffmpeg -v error -ss <seconds> -i "<presigned-url>" -frames:v 1 -vf "scale='min(1280,iw)':-2" -f image2 -c:v mjpeg pipe:1

# Sample video for tests (no binary fixture in git)
ffmpeg -v error -f lavfi -i testsrc=duration=3:size=320x240:rate=25 -f lavfi -i sine=frequency=440:duration=3 \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest -movflags +faststart out.mp4
```

Invoked with Node `child_process.execFile` (argument array, no shell → no injection), `encoding: 'buffer'` for the frame and a `maxBuffer` large enough for a 1280px JPEG.
