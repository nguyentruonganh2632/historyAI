import { runFfmpeg } from './ffmpeg.mjs';

function intervals(stderr, startPattern, endPattern, type) {
  const starts = [...stderr.matchAll(startPattern)].map(match => Number(match[1]));
  const ends = [...stderr.matchAll(endPattern)].map(match => Number(match[1]));
  return starts.map((start, index) => ({ type, start, end: ends[index] ?? start }));
}

export async function analyzeFinalVideo(videoPath, config = {}) {
  const blackDuration = Number(config.blackDurationSeconds ?? 0.12);
  const freezeDuration = Number(config.freezeDurationSeconds ?? 2.5);
  const result = await runFfmpeg(['-hide_banner', '-i', videoPath, '-vf', `blackdetect=d=${blackDuration}:pix_th=${Number(config.blackPixelThreshold ?? 0.03)},freezedetect=n=${Number(config.freezeNoiseThresholdDb ?? -50)}dB:d=${freezeDuration}`, '-an', '-f', 'null', '-']);
  const black = intervals(result.stderr, /black_start:([0-9.]+)/gu, /black_end:([0-9.]+)/gu, 'BLACK_FRAME');
  const frozen = intervals(result.stderr, /freeze_start:\s*([0-9.]+)/gu, /freeze_end:\s*([0-9.]+)/gu, 'FROZEN_VIDEO');
  return { blackIntervals: black, freezeIntervals: frozen, status: black.length ? 'REVIEW_REQUIRED' : frozen.length ? 'REVIEW_REQUIRED' : 'PASS' };
}
