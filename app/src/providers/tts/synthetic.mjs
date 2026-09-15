import { readFile } from 'node:fs/promises';
import { atomicWriteJson } from '../../core/fs.mjs';
import { tokenizeWithOffsets } from '../../core/text.mjs';
import { writeSyntheticNarration } from '../../media/wav.mjs';

export class SyntheticTtsProvider {
  constructor(config = {}) {
    this.id = 'synthetic-test-tone';
    this.config = config;
  }

  async synthesize({ textPath, audioPath, marksPath }) {
    const text = await readFile(textPath, 'utf8');
    const words = tokenizeWithOffsets(text);
    const wordsPerMinute = this.config.wordsPerMinute || 142;
    const durationMs = Math.max(3000, Math.round((words.length / wordsPerMinute) * 60_000));
    const step = durationMs / Math.max(1, words.length);
    const marks = words.map((word, index) => ({
      text: word.text,
      audioPositionMs: Math.round(index * step),
      charStart: word.charStart,
      charLength: word.charEnd - word.charStart,
    }));
    await writeSyntheticNarration(audioPath, durationMs);
    await atomicWriteJson(marksPath, { provider: this.id, voice: 'test-tone', culture: 'und', marks });
    return { audioPath, marksPath };
  }
}
