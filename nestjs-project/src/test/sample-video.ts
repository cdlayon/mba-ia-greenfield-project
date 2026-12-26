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
  /**
   * Adds per-frame random noise encoded at high quality, so the file is
   * barely compressible — used to produce samples larger than one 5 MiB part.
   */
  highEntropy?: boolean;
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
    highEntropy = false,
  } = options;
  const output = join(tmpdir(), `sample-${randomUUID()}.mp4`);
  const entropyArgs = highEntropy
    ? ['-vf', 'noise=alls=100:allf=t+u', '-qp', '12']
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
    ...entropyArgs,
    '-c:v',
    'libx264',
    '-pix_fmt',
    'yuv420p',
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
