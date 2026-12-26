import type { Readable } from 'node:stream';

// Test helpers that play the role of an upload client talking directly to
// object storage through presigned URLs (phase-03-videos/TD-02).

/** PUTs one part to a presigned URL and returns the ETag header. */
export async function putPresignedPart(
  url: string,
  body: Buffer,
): Promise<string> {
  const res = await fetch(url, { method: 'PUT', body: Uint8Array.from(body) });
  if (res.status !== 200) {
    throw new Error(`Part upload failed with HTTP ${res.status}`);
  }
  const etag = res.headers.get('etag');
  if (!etag) throw new Error('Part upload returned no ETag');
  return etag;
}

/** Splits a file into parts and uploads each one to its presigned URL. */
export async function uploadFileInParts(
  file: Buffer,
  partSize: number,
  parts: { part_number: number; url: string }[],
): Promise<{ part_number: number; etag: string }[]> {
  const uploaded: { part_number: number; etag: string }[] = [];
  for (const part of parts) {
    const start = (part.part_number - 1) * partSize;
    const chunk = file.subarray(start, Math.min(start + partSize, file.length));
    uploaded.push({
      part_number: part.part_number,
      etag: await putPresignedPart(part.url, chunk),
    });
  }
  return uploaded;
}

export async function readStream(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}
