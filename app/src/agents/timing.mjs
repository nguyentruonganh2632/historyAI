import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, readJson } from '../core/fs.mjs';
import { tokenizeWithOffsets } from '../core/text.mjs';
import { readWavInfo } from '../media/wav.mjs';
import { HistoryAIError } from '../core/errors.mjs';

function normalizedToken(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function lcsAnchors(source, recognized) {
  const rows = Array.from({ length: source.length + 1 }, () => new Uint16Array(recognized.length + 1));
  for (let i = 1; i <= source.length; i += 1) {
    for (let j = 1; j <= recognized.length; j += 1) {
      rows[i][j] = source[i - 1] && source[i - 1] === recognized[j - 1]
        ? rows[i - 1][j - 1] + 1
        : Math.max(rows[i - 1][j], rows[i][j - 1]);
    }
  }
  const anchors = new Map();
  let i = source.length; let j = recognized.length;
  while (i > 0 && j > 0) {
    if (source[i - 1] && source[i - 1] === recognized[j - 1]) {
      anchors.set(i - 1, j - 1); i -= 1; j -= 1;
    } else if (rows[i - 1][j] >= rows[i][j - 1]) i -= 1;
    else j -= 1;
  }
  return anchors;
}

export function timingFromAlignment(text, alignment, durationMs) {
  const source = tokenizeWithOffsets(text);
  const recognized = (alignment.words || []).filter(word => Number.isFinite(word.startMs) && Number.isFinite(word.endMs) && word.endMs > word.startMs);
  if (!source.length || !recognized.length) return null;
  const anchors = lcsAnchors(source.map(word => normalizedToken(word.text)), recognized.map(word => normalizedToken(word.text)));
  const coverage = anchors.size / source.length;
  if (coverage < 0.35) return null;
  const words = source.map((token, index) => {
    const recognizedIndex = anchors.get(index);
    if (recognizedIndex !== undefined) {
      const match = recognized[recognizedIndex];
      return { ...token, startMs: match.startMs, endMs: match.endMs, confidence: match.probability ?? 0.8, alignment: 'recognized-anchor' };
    }
    let previous = index - 1; while (previous >= 0 && !anchors.has(previous)) previous -= 1;
    let next = index + 1; while (next < source.length && !anchors.has(next)) next += 1;
    const leftMs = previous >= 0 ? recognized[anchors.get(previous)].endMs : 0;
    const rightMs = next < source.length ? recognized[anchors.get(next)].startMs : durationMs;
    const position = index - previous;
    const slots = next - previous;
    const startMs = Math.round(leftMs + (rightMs - leftMs) * ((position - 1) / slots));
    const endMs = Math.round(leftMs + (rightMs - leftMs) * (position / slots));
    return { ...token, startMs, endMs, confidence: 0.55, alignment: 'interpolated-between-anchors' };
  });
  let cursor = 0;
  for (const word of words) {
    word.startMs = Math.max(cursor, Math.min(durationMs - 1, word.startMs));
    word.endMs = Math.max(word.startMs + 1, Math.min(durationMs, word.endMs));
    cursor = word.endMs;
  }
  words[0].startMs = 0;
  words.at(-1).endMs = durationMs;
  for (let index = 0; index < words.length; index += 1) {
    words[index].pauseAfterMs = index + 1 < words.length ? Math.max(0, words[index + 1].startMs - words[index].endMs) : 0;
  }
  return { words, coverage };
}

function sentenceTimings(words, durationMs) {
  const sentences = []; let bucket = [];
  for (const word of words) {
    bucket.push(word);
    if (word.sentenceEnd) {
      sentences.push({ index: sentences.length, text: bucket.map(item => item.text).join(' '), startMs: bucket[0].startMs, endMs: bucket.at(-1).endMs });
      bucket = [];
    }
  }
  if (bucket.length) sentences.push({ index: sentences.length, text: bucket.map(item => item.text).join(' '), startMs: bucket[0].startMs, endMs: durationMs });
  return sentences;
}

function timingFromNative(text, nativeMarks, durationMs) {
  const rawMarks = (nativeMarks.marks || []).filter((mark) => (
    Number.isFinite(mark.audioPositionMs)
    && Number.isFinite(mark.charStart)
    && Number.isFinite(mark.charLength)
    && mark.audioPositionMs >= 0
    && mark.charStart >= 0
    && mark.charLength > 0
    && mark.charStart + mark.charLength <= text.length
  ));
  // SAPI can emit several SpeakProgress events for one written token (notably
  // dates and alphanumeric terms). Collapse identical source spans so the
  // narration text is never duplicated in downstream storyboards/subtitles.
  const marks = [];
  for (const mark of rawMarks) {
    const existing = marks.at(-1);
    if (existing && existing.charStart === mark.charStart) {
      existing.charLength = Math.max(existing.charLength || 0, mark.charLength || 0);
      continue;
    }
    marks.push({ ...mark });
  }
  const sourceTokens = tokenizeWithOffsets(text);
  if (marks.length < Math.max(3, Math.floor(sourceTokens.length * 0.5))) return null;
  const firstTextOffset = text.search(/\S/u);
  const coveredThrough = marks.at(-1).charStart + marks.at(-1).charLength;
  if (marks[0].charStart > Math.max(0, firstTextOffset) + 2 || coveredThrough / text.length < 0.8) return null;
  for (let index = 1; index < marks.length; index += 1) {
    if (marks[index].charStart <= marks[index - 1].charStart
      || marks[index].audioPositionMs <= marks[index - 1].audioPositionMs) return null;
  }
  const gaps = marks.slice(1)
    .map((mark, index) => mark.audioPositionMs - marks[index].audioPositionMs)
    .filter((gap) => gap > 0)
    .sort((a, b) => a - b);
  const medianGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 300;
  const projectedNativeEnd = marks.at(-1).audioPositionMs + medianGap;
  // Some Windows voices report SpeakProgress offsets in their engine clock,
  // which can differ from the sample clock of the saved WAV. Normalize all
  // marks to the probed WAV duration; the WAV remains authoritative.
  const nativeScale = projectedNativeEnd > 0 ? durationMs / projectedNativeEnd : 1;
  if (!Number.isFinite(nativeScale) || nativeScale < 0.25 || nativeScale > 4) return null;
  return marks.map((mark, index) => {
    const startMs = Math.max(0, Math.min(durationMs, Math.round(mark.audioPositionMs * nativeScale)));
    const nextStart = index + 1 < marks.length
      ? Math.round(marks[index + 1].audioPositionMs * nativeScale)
      : durationMs;
    const charStart = Number.isFinite(mark.charStart) ? mark.charStart : 0;
    const charEnd = charStart + (Number.isFinite(mark.charLength) ? mark.charLength : String(mark.text).length);
    const nextCharStart = index + 1 < marks.length ? marks[index + 1].charStart : text.length;
    const between = text.slice(charStart, nextCharStart);
    const tail = text.slice(charEnd, nextCharStart);
    const punctuation = tail.match(/[,;:.!?…]+/u)?.[0] || '';
    return {
      index,
      text: `${text.slice(charStart, charEnd) || String(mark.text)}${punctuation}`,
      startMs,
      endMs: Math.max(startMs + 1, Math.min(durationMs, nextStart)),
      charStart,
      charEnd,
      sentenceEnd: /[.!?…]/u.test(between),
      clauseEnd: /[,;:]/u.test(between),
      confidence: Math.abs(nativeScale - 1) < 0.05 ? 0.96 : 0.82,
    };
  });
}

function estimatedTiming(text, durationMs) {
  const tokens = tokenizeWithOffsets(text);
  const weights = tokens.map((token) => Math.max(1, token.text.replace(/\W/gu, '').length ** 0.45));
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  let elapsed = 0;
  return tokens.map((token, index) => {
    const startMs = Math.round(elapsed);
    elapsed += durationMs * (weights[index] / totalWeight);
    return {
      ...token,
      startMs,
      endMs: index === tokens.length - 1 ? durationMs : Math.round(elapsed),
      confidence: 0.45,
    };
  });
}

export class TimingAgent {
  constructor() {
    this.id = 'timing';
    this.version = '2.0.0';
  }

  async run(context) {
    const text = (await readFile(path.join(context.paths.artifacts, 'scripts', 'narration.txt'), 'utf8')).trim();
    const nativeMarks = await readJson(path.join(context.paths.artifacts, 'audio', 'native-marks.json'));
    const wav = await readWavInfo(path.join(context.paths.artifacts, 'audio', 'narration.wav'));
    const native = timingFromNative(text, nativeMarks, wav.durationMs);
    let aligned = null;
    let alignment = null;
    const requiresAlignment = ['vieneu-turbo', 'imported-audio'].includes(context.providers?.tts?.id);
    if (requiresAlignment && context.providers?.alignment) {
      const alignmentPath = path.join(context.paths.artifacts, 'timings', 'faster-whisper.json');
      alignment = await context.providers.alignment.align({
        audioPath: path.join(context.paths.artifacts, 'audio', 'narration.wav'),
        outputPath: alignmentPath,
        language: context.config.language,
        transcriptPath: path.join(context.paths.artifacts, 'scripts', 'narration.txt'),
      });
      aligned = timingFromAlignment(text, alignment, wav.durationMs);
      if (!aligned) throw new HistoryAIError('Faster-whisper không khớp đủ lời đọc với kịch bản để tạo timestamp tin cậy.', { code: 'ALIGNMENT_LOW_COVERAGE' });
    }
    const words = aligned?.words || native || estimatedTiming(text, wav.durationMs);
    if (words.length) {
      words[0].startMs = 0;
      words.at(-1).endMs = wav.durationMs;
    }
    const outputPath = path.join(context.paths.artifacts, 'timings', 'word-timings.json');
    await atomicWriteJson(outputPath, {
      schemaVersion: 1,
      audioDurationMs: wav.durationMs,
      source: aligned ? 'faster-whisper-word-alignment' : native ? 'native-speech-marks' : 'duration-weighted-estimate',
      alignmentModel: alignment?.model || null,
      alignmentCoverage: aligned?.coverage ?? null,
      audioMaster: true,
      words,
      sentences: sentenceTimings(words, wav.durationMs),
      pauses: words.slice(0, -1).map((word, index) => ({ afterWordIndex: index, startMs: word.endMs, endMs: words[index + 1].startMs, durationMs: word.pauseAfterMs || 0 })).filter(pause => pause.durationMs >= 120),
    });
    const artifacts = [{ id: 'timing.words', kind: 'word-timing', path: outputPath }];
    if (alignment) artifacts.push({ id: 'timing.alignment', kind: 'speech-alignment', path: path.join(context.paths.artifacts, 'timings', 'faster-whisper.json') });
    return { provider: aligned ? 'faster-whisper' : native ? 'native-speech-marks' : 'duration-weighted-estimate', artifacts };
  }
}
