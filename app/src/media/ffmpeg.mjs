import ffmpegPath from 'ffmpeg-static';
import { runProcess } from '../core/process.mjs';
import { HistoryAIError } from '../core/errors.mjs';

export { ffmpegPath };

export async function runFfmpeg(args, options = {}) {
  const result = await runProcess(ffmpegPath, args, {
    ...options,
    timeoutMs: options.timeoutMs || 900_000,
    errorCode: 'FFMPEG_FAILED',
  });
  if (result.code !== 0) {
    throw new HistoryAIError(`FFmpeg failed with exit code ${result.code}: ${result.stderr.slice(-3000)}`, {
      code: 'FFMPEG_FAILED', details: { exitCode: result.code },
    });
  }
  return result;
}

export async function probeMedia(target) {
  // Reuse the exact renderer binary instead of shipping an unrelated, stale
  // ffprobe build. FFmpeg prints deterministic stream metadata before its
  // expected "no output file" exit; the full decode pass remains authoritative.
  const result = await runProcess(ffmpegPath, ['-hide_banner', '-i', target], {
    timeoutMs: 120_000,
    errorCode: 'MEDIA_PROBE_FAILED',
  });
  const output = result.stderr;
  const durationMatch = output.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/u);
  if (!durationMatch) {
    throw new HistoryAIError(`FFmpeg could not read media metadata: ${output.slice(-2000)}`, {
      code: 'MEDIA_PROBE_FAILED',
    });
  }
  const durationSeconds = Number(durationMatch[1]) * 3600
    + Number(durationMatch[2]) * 60
    + Number(durationMatch[3]);
  const streams = [];
  for (const line of output.split(/\r?\n/u).filter((value) => /Stream #/u.test(value))) {
    if (line.includes('Video:')) {
      const codec = line.match(/Video:\s*([^\s,]+)/u)?.[1] || 'unknown';
      const details = line.match(/,\s*([a-zA-Z0-9_]+)(?:\([^)]*\))?,\s*(\d+)x(\d+)/u);
      streams.push({
        codec_type: 'video', codec_name: codec,
        pix_fmt: details?.[1] || null,
        width: details ? Number(details[2]) : null,
        height: details ? Number(details[3]) : null,
        fps: Number(line.match(/,\s*(\d+(?:\.\d+)?)\s*fps\b/u)?.[1] || 0) || null,
      });
    } else if (line.includes('Audio:')) {
      streams.push({ codec_type: 'audio', codec_name: line.match(/Audio:\s*([^\s,]+)/u)?.[1] || 'unknown' });
    } else if (line.includes('Subtitle:')) {
      streams.push({ codec_type: 'subtitle', codec_name: line.match(/Subtitle:\s*([^\s,]+)/u)?.[1] || 'unknown' });
    }
  }
  return { format: { duration: String(durationSeconds) }, streams };
}
