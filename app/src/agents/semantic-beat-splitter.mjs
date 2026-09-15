import path from 'node:path';
import { atomicWriteJson, readJson } from '../core/fs.mjs';
import { excerptFromWords } from '../core/text.mjs';

const SEMANTIC_STARTERS = new Set([
  'nhưng', 'sau', 'khi', 'đến', 'cuối', 'đầu', 'ngay', 'lúc', 'trong', 'từ', 'và',
  'however', 'then', 'after', 'when', 'before', 'meanwhile', 'finally', 'later', 'at', 'by',
]);

function normalized(word) {
  return String(word || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/gi, '').toLowerCase();
}

function makeUnit(words, startWord, endWord, reason) {
  return {
    id: `unit-${String(startWord + 1).padStart(4, '0')}`,
    startWord,
    endWord,
    startMs: words[startWord].startMs,
    endMs: words[endWord].endMs,
    durationMs: words[endWord].endMs - words[startWord].startMs,
    narration: excerptFromWords(words, startWord, endWord),
    boundaryReason: reason,
    pauseAfterMs: words[endWord].pauseAfterMs || 0,
  };
}

export function splitSemanticBeats(words, audioDurationMs, config = {}) {
  if (!words.length) return [];
  const pauseBoundaryMs = config.pauseBoundaryMs ?? 320;
  const minimumSemanticBeatMs = config.minimumSemanticBeatMs ?? 900;
  const minimumClauseBeatMs = config.minimumClauseBeatMs ?? 1100;
  const maximumShortMergeMs = config.maximumShortMergeMs ?? 5000;
  const units = [];
  let startWord = 0;
  for (let index = 0; index < words.length; index += 1) {
    const elapsed = words[index].endMs - words[startWord].startMs;
    const nextStartsMeaning = index + 1 < words.length
      && SEMANTIC_STARTERS.has(normalized(words[index + 1].text))
      && elapsed >= minimumSemanticBeatMs;
    let reason = null;
    if (words[index].sentenceEnd) reason = 'sentence-end';
    else if ((words[index].pauseAfterMs || 0) >= pauseBoundaryMs) reason = 'spoken-pause';
    else if (words[index].clauseEnd && elapsed >= minimumClauseBeatMs) reason = 'clause-end';
    else if (nextStartsMeaning) reason = 'semantic-transition';
    if (reason) {
      units.push(makeUnit(words, startWord, index, reason));
      startWord = index + 1;
    }
  }
  if (startWord < words.length) units.push(makeUnit(words, startWord, words.length - 1, 'narration-end'));

  // Merge only fragments too short to carry an independent visual idea. Long spoken ideas stay
  // long instead of being cut at an arbitrary timer.
  const beats = [];
  for (const unit of units) {
    const previous = beats.at(-1);
    if (unit.durationMs < minimumSemanticBeatMs && previous && previous.durationMs + unit.durationMs <= maximumShortMergeMs) {
      previous.endWord = unit.endWord;
      previous.endMs = unit.endMs;
      previous.durationMs = previous.endMs - previous.startMs;
      previous.narration = `${previous.narration} ${unit.narration}`;
      previous.boundaryReason = unit.boundaryReason;
      previous.pauseAfterMs = unit.pauseAfterMs;
    } else beats.push({ ...unit });
  }
  beats[0].startMs = 0;
  for (let index = 1; index < beats.length; index += 1) beats[index].startMs = beats[index - 1].endMs;
  beats.at(-1).endMs = audioDurationMs;
  for (const beat of beats) beat.durationMs = beat.endMs - beat.startMs;
  return beats.map((beat, index) => ({ ...beat, id: `beat-${String(index + 1).padStart(3, '0')}`, index }));
}

export class SemanticBeatSplitterAgent {
  constructor() { this.id = 'beats'; this.version = '1.0.0'; }

  async run(context) {
    const timing = await readJson(path.join(context.paths.artifacts, 'timings', 'word-timings.json'));
    const beats = splitSemanticBeats(timing.words, timing.audioDurationMs, context.config.timing);
    const outputPath = path.join(context.paths.artifacts, 'beats', 'semantic-beats.json');
    await atomicWriteJson(outputPath, {
      schemaVersion: 1,
      audioMaster: true,
      audioDurationMs: timing.audioDurationMs,
      timingSource: timing.source,
      segmentation: 'timestamp-aligned-semantic-boundaries',
      fixedDurationPrimary: false,
      beatCount: beats.length,
      beats,
    });
    return { artifacts: [{ id: 'beats.semantic', kind: 'semantic-visual-beats', path: outputPath }] };
  }
}
