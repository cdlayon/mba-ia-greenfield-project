import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { VideoMetadata } from '../entities/video.entity';

const execFileAsync = promisify(execFile);
const PROBE_MAX_BUFFER = 10 * 1024 * 1024;
const FRAME_MAX_BUFFER = 32 * 1024 * 1024;
export const THUMBNAIL_MAX_WIDTH = 1280;

interface FfprobeStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  avg_frame_rate?: string;
}

interface FfprobeOutput {
  streams?: FfprobeStream[];
  format?: { duration?: string; format_name?: string; bit_rate?: string };
}

export interface VideoProbeResult {
  hasVideoStream: boolean;
  durationSeconds: number | null;
  metadata: VideoMetadata;
}

function parseFrameRate(value: string | undefined): number | null {
  if (!value) return null;
  const [num, den] = value.split('/').map(Number);
  if (!num || !den) return null;
  return Math.round((num / den) * 1000) / 1000;
}

function toNumberOrNull(value: string | undefined): number | null {
  if (value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Thin wrapper over the ffprobe/ffmpeg binaries (phase-03-videos/TD-05).
 * `execFile` passes arguments as an array (no shell), so inputs cannot inject commands.
 * Inputs may be local paths or presigned HTTP URLs — FFmpeg reads them with range requests.
 */
@Injectable()
export class FfmpegService {
  async probe(input: string): Promise<VideoProbeResult> {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v',
        'error',
        '-print_format',
        'json',
        '-show_format',
        '-show_streams',
        input,
      ],
      { maxBuffer: PROBE_MAX_BUFFER },
    );
    const output = JSON.parse(stdout) as FfprobeOutput;
    const streams = output.streams ?? [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');

    return {
      hasVideoStream: Boolean(video),
      durationSeconds: toNumberOrNull(output.format?.duration),
      metadata: {
        format_name: output.format?.format_name ?? null,
        bit_rate: toNumberOrNull(output.format?.bit_rate),
        width: video?.width ?? null,
        height: video?.height ?? null,
        video_codec: video?.codec_name ?? null,
        audio_codec: audio?.codec_name ?? null,
        frame_rate: parseFrameRate(video?.avg_frame_rate),
      },
    };
  }

  /** Extracts one JPEG frame at `seconds` (scaled to max 1280px wide). */
  async extractFrame(input: string, seconds: number): Promise<Buffer> {
    const { stdout } = await execFileAsync(
      'ffmpeg',
      [
        '-v',
        'error',
        '-ss',
        seconds.toFixed(3),
        '-i',
        input,
        '-frames:v',
        '1',
        '-vf',
        `scale='min(${THUMBNAIL_MAX_WIDTH},iw)':-2`,
        '-f',
        'image2',
        '-c:v',
        'mjpeg',
        'pipe:1',
      ],
      { encoding: 'buffer', maxBuffer: FRAME_MAX_BUFFER },
    );
    return stdout;
  }
}
