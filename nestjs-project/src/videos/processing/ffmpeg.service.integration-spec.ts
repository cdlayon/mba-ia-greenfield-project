import { randomBytes, randomUUID } from 'node:crypto';
import { unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSampleVideo } from '../../test/sample-video';
import { FfmpegService } from './ffmpeg.service';

describe('FfmpegService (integration, real ffmpeg/ffprobe)', () => {
  const ffmpeg = new FfmpegService();
  let samplePath: string;
  let garbagePath: string;

  beforeAll(async () => {
    samplePath = join(tmpdir(), `ffmpeg-spec-${randomUUID()}.mp4`);
    garbagePath = join(tmpdir(), `ffmpeg-spec-${randomUUID()}.mp4`);
    await writeFile(
      samplePath,
      await generateSampleVideo({ durationSeconds: 3 }),
    );
    await writeFile(garbagePath, randomBytes(4096));
  }, 30_000);

  afterAll(async () => {
    await unlink(samplePath);
    await unlink(garbagePath);
  });

  it('should extract duration and technical metadata', async () => {
    const result = await ffmpeg.probe(samplePath);

    expect(result.hasVideoStream).toBe(true);
    expect(result.durationSeconds).toBeCloseTo(3, 0);
    expect(result.metadata).toMatchObject({
      width: 320,
      height: 240,
      video_codec: 'h264',
      audio_codec: 'aac',
      frame_rate: 25,
    });
    expect(result.metadata.format_name).toContain('mp4');
    expect(result.metadata.bit_rate).toBeGreaterThan(0);
  });

  it('should extract a JPEG frame', async () => {
    const frame = await ffmpeg.extractFrame(samplePath, 1);

    expect(frame.length).toBeGreaterThan(0);
    expect(frame.subarray(0, 2).toString('hex')).toBe('ffd8'); // JPEG SOI
  });

  it('should reject a file that is not a video', async () => {
    await expect(ffmpeg.probe(garbagePath)).rejects.toThrow();
  });
});
