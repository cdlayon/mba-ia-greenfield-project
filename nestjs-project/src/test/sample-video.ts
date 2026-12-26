import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface SampleVideoOptions {
  durationSeconds?: number;
  width?: number;
  height?: number;
  /** Video bitrate, e.g. '8M' to produce a file larger than one 5 MiB part. */
  videoBitrate?: string;
}

/**
 * Generates a real H.264/AAC MP4 with FFmpeg's lavfi test sources, so no
 * binary fixtures are committed (phase-03-videos/TD-10).
 */
export async function generateSampleVideo(
  options: SampleVideoOptions = {},
): Promise<Buffer> {
  const {
    durationSeconds = 3,
    width = 320,
    height = 240,
    videoBitrate,
  } = options;
  const output = join(tmpdir(), `sample-${randomUUID()}.mp4`);
  const bitrateArgs = videoBitrate
    ? [
        '-b:v',
        videoBitrate,
        '-minrate',
        videoBitrate,
        '-maxrate',
        videoBitrate,
        '-bufsize',
        videoBitrate,
      ]
    : [];
  await execFileAsync('ffmpeg', [
    '-v',
    'error',
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${durationSeconds}:size=${width}x${height}:rate=25`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:duration=${durationSeconds}`,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
    ...bitrateArgs,
    '-c:a',
    'aac',
    '-shortest',
    '-movflags',
    '+faststart',
    '-y',
    output,
  ]);
  try {
    return await readFile(output);
  } finally {
    await unlink(output);
  }
}
