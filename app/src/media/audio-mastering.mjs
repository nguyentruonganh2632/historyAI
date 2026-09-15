import path from 'node:path';
import { atomicWriteJson, ensureDir, exists, resolveInside } from '../core/fs.mjs';
import { HistoryAIError } from '../core/errors.mjs';
import { probeMedia, runFfmpeg } from './ffmpeg.mjs';

function parseLoudness(stderr) {
  const blocks = [...String(stderr).matchAll(/\{[\s\S]*?"input_i"[\s\S]*?\}/gu)];
  if (!blocks.length) return null;
  try {
    const value = JSON.parse(blocks.at(-1)[0]);
    return { integratedLufs: Number(value.input_i), truePeakDb: Number(value.input_tp), loudnessRange: Number(value.input_lra), threshold: Number(value.input_thresh) };
  } catch { return null; }
}

async function analyzeNarration(inputPath) {
  const result = await runFfmpeg(['-hide_banner', '-i', inputPath, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-']);
  return parseLoudness(result.stderr);
}

function sourcePath(projectDir, configured) {
  if (!configured) return null;
  return path.isAbsolute(configured) ? resolveInside(projectDir, path.relative(projectDir, configured)) : resolveInside(projectDir, configured);
}

export async function masterProjectAudio(context, durationMs) {
  const settings = context.config.audio || {};
  const narrationPath = path.join(context.paths.artifacts, 'audio', 'narration.wav');
  if (!await exists(narrationPath)) throw new HistoryAIError('Narration audio is missing.', { code: 'NARRATION_AUDIO_MISSING' });
  const analysis = await analyzeNarration(narrationPath);
  const outputPath = path.join(context.paths.artifacts, 'audio', 'mastered.wav');
  const reportPath = path.join(context.paths.artifacts, 'audio', 'mastering-report.json');
  await ensureDir(path.dirname(outputPath));
  const targetLufs = Number(settings.targetLufs ?? -16);
  const peakDb = Number(settings.peakLimitDb ?? -1.5);
  const needsNormalization = !analysis || !Number.isFinite(analysis.integratedLufs) || Math.abs(analysis.integratedLufs - targetLufs) > Number(settings.normalizationToleranceLufs ?? 1.5) || analysis.truePeakDb > peakDb;
  const inputs = ['-y', '-i', narrationPath];
  const musicPath = settings.musicEnabled ? sourcePath(context.paths.projectDir, settings.musicPath) : null;
  if (musicPath && !await exists(musicPath)) throw new HistoryAIError('Configured background music does not exist.', { code: 'MUSIC_ASSET_MISSING' });
  if (musicPath) inputs.push('-stream_loop', '-1', '-i', musicPath);
  const validSfx = [];
  for (const event of settings.sfxEvents || []) {
    const target = sourcePath(context.paths.projectDir, event.asset);
    if (target && await exists(target) && Number.isFinite(Number(event.start)) && Number(event.start) >= 0) {
      inputs.push('-i', target); validSfx.push({ ...event, target, inputIndex: inputs.filter(value => value === '-i').length - 1 });
    }
  }
  const durationSeconds = durationMs / 1000;
  const narrationFilter = needsNormalization ? `loudnorm=I=${targetLufs}:TP=${peakDb}:LRA=11` : `alimiter=limit=${Math.pow(10, peakDb / 20).toFixed(6)}`;
  const filters = [`[0:a]${narrationFilter},atrim=0:${durationSeconds.toFixed(3)},asetpts=PTS-STARTPTS[narrbase]`];
  const mixLabels = [];
  if (musicPath && settings.duckingEnabled !== false) {
    filters.push('[narrbase]asplit=2[narr][side]'); mixLabels.push('[narr]');
  } else mixLabels.push('[narrbase]');
  if (musicPath) {
    const gain = Number(settings.musicGainDb ?? -15);
    const fadeIn = Math.max(0, Number(settings.fadeInSeconds ?? 2));
    const fadeOut = Math.max(0, Number(settings.fadeOutSeconds ?? 3));
    filters.push(`[1:a]volume=${gain}dB,atrim=0:${durationSeconds.toFixed(3)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${fadeIn},afade=t=out:st=${Math.max(0, durationSeconds - fadeOut).toFixed(3)}:d=${fadeOut}[musicbase]`);
    if (settings.duckingEnabled !== false) {
      const strength = Math.min(20, Math.max(1, Number(settings.duckingStrength ?? 8)));
      filters.push(`[musicbase][side]sidechaincompress=threshold=0.03:ratio=${strength}:attack=80:release=650[ducked]`); mixLabels.push('[ducked]');
    } else mixLabels.push('[musicbase]');
  }
  for (const event of validSfx) {
    const delay = Math.round(Number(event.start) * 1000); const gain = Number(event.gain_db ?? -8);
    const label = `sfx${event.inputIndex}`;
    filters.push(`[${event.inputIndex}:a]volume=${gain}dB,adelay=${delay}|${delay},atrim=0:${durationSeconds.toFixed(3)}[${label}]`); mixLabels.push(`[${label}]`);
  }
  filters.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:duration=longest:dropout_transition=2,atrim=0:${durationSeconds.toFixed(3)},alimiter=limit=${Math.pow(10, peakDb / 20).toFixed(6)}[master]`);
  await runFfmpeg([...inputs, '-filter_complex', filters.join(';'), '-map', '[master]', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', outputPath], { cwd: context.paths.projectDir });
  const outputProbe = await probeMedia(outputPath);
  const report = {
    schemaVersion: 1, status: 'PASS', narrationAuthoritative: true, targetLufs, peakLimitDb: peakDb,
    sourceAnalysis: analysis, normalizationApplied: needsNormalization,
    music: { enabled: Boolean(musicPath), path: settings.musicPath || '', gainDb: Number(settings.musicGainDb ?? -15), duckingEnabled: Boolean(musicPath && settings.duckingEnabled !== false), duckingStrength: Number(settings.duckingStrength ?? 8), fadeInSeconds: Number(settings.fadeInSeconds ?? 2), fadeOutSeconds: Number(settings.fadeOutSeconds ?? 3) },
    sfxEvents: validSfx.map(({ asset, start, gain_db }) => ({ asset, start, gain_db })),
    durationMs: Math.round(Number(outputProbe.format.duration) * 1000), output: 'artifacts/audio/mastered.wav',
  };
  await atomicWriteJson(reportPath, report);
  return { outputPath, reportPath, report };
}
