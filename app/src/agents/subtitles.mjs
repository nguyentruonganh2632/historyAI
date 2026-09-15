import path from 'node:path';
import { atomicWriteFile, atomicWriteJson, readJson } from '../core/fs.mjs';

function timestamp(ms, separator = ',') {
  const safe = Math.max(0, Math.round(ms));
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.floor((safe % 3_600_000) / 60_000);
  const seconds = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}${separator}${String(millis).padStart(3, '0')}`;
}

function wrapText(text, maxCharactersPerLine, maxLines) {
  const words = text.split(/\s+/u);
  if (maxLines === 1 || text.length <= maxCharactersPerLine) return text;
  let best = null;
  for (let index = 1; index < words.length; index += 1) {
    const left = words.slice(0, index).join(' '); const right = words.slice(index).join(' ');
    if (left.length <= maxCharactersPerLine && right.length <= maxCharactersPerLine) {
      const score = Math.abs(left.length - right.length);
      if (!best || score < best.score) best = { score, text: `${left}\n${right}` };
    }
  }
  return best?.text || text;
}

export function buildCues(words, durationMs, settings = {}) {
  const cues = [];
  let bucket = [];
  const maximumText = Number(settings.maxCharactersPerLine || 42) * Number(settings.maxLines || 2);
  const push = () => {
    if (!bucket.length) return;
    cues.push({ startMs: bucket[0].startMs, endMs: Math.min(durationMs, Math.max(bucket.at(-1).endMs, bucket[0].startMs + 450)), text: wrapText(bucket.map(item => item.text).join(' '), Number(settings.maxCharactersPerLine || 42), Number(settings.maxLines || 2)) });
    bucket = [];
  };
  for (const word of words) {
    if (bucket.length && [...bucket.map(item => item.text), word.text].join(' ').length > maximumText) push();
    bucket.push(word);
    const elapsed = bucket.at(-1).endMs - bucket[0].startMs;
    const characters = bucket.map(item => item.text).join(' ').length;
    if (word.sentenceEnd || bucket.length >= 12 || characters >= maximumText || elapsed >= 4200) {
      push();
    }
  }
  if (bucket.length) {
    push();
  }
  const minimumCueMs = Number(settings.minimumCueMs || 700);
  for (let index = 0; index < cues.length; index += 1) cues[index].endMs = Math.min(index + 1 < cues.length ? cues[index + 1].startMs : durationMs, Math.max(cues[index].endMs, cues[index].startMs + minimumCueMs));
  if (cues.length) cues.at(-1).endMs = durationMs;
  return cues;
}

export class SubtitleAgent {
  constructor() {
    this.id = 'subtitles';
    this.version = '2.0.0';
  }

  async run(context) {
    const timing = await readJson(path.join(context.paths.artifacts, 'timings', 'word-timings.json'));
    const settings = context.config.subtitles || {};
    const enabled = settings.enabled !== false;
    const cues = enabled ? buildCues(timing.words, timing.audioDurationMs, settings) : [];
    const srt = cues.map((cue, index) => [
      String(index + 1),
      `${timestamp(cue.startMs)} --> ${timestamp(cue.endMs)}`,
      cue.text,
      '',
    ].join('\n')).join('\n');
    const vtt = `WEBVTT\n\n${cues.map((cue) => [
      `${timestamp(cue.startMs, '.')} --> ${timestamp(cue.endMs, '.')}`,
      cue.text,
      '',
    ].join('\n')).join('\n')}`;
    const srtPath = path.join(context.paths.artifacts, 'subtitles', 'narration.srt');
    const vttPath = path.join(context.paths.artifacts, 'subtitles', 'narration.vtt');
    const manifestPath = path.join(context.paths.artifacts, 'subtitles', 'subtitle-manifest.json');
    await atomicWriteFile(srtPath, srt);
    await atomicWriteFile(vttPath, vtt);
    await atomicWriteJson(manifestPath, { schemaVersion: 1, enabled, source: 'canonical-narration-aligned-to-real-timestamps', audioDurationMs: timing.audioDurationMs, maxCharactersPerLine: Number(settings.maxCharactersPerLine || 42), maxLines: Number(settings.maxLines || 2), minimumCueMs: Number(settings.minimumCueMs || 700), safeMarginPercent: Number(settings.safeMarginPercent || 5), cues });
    return {
      artifacts: [
        { id: 'subtitles.srt', kind: 'subtitles-srt', path: srtPath },
        { id: 'subtitles.vtt', kind: 'subtitles-vtt', path: vttPath },
        { id: 'subtitles.manifest', kind: 'subtitle-manifest', path: manifestPath },
      ],
    };
  }
}
