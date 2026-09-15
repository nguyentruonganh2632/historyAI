import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TimingAgent } from '../app/src/agents/timing.mjs';
import { atomicWriteFile, atomicWriteJson, readJson } from '../app/src/core/fs.mjs';
import { writeSyntheticNarration } from '../app/src/media/wav.mjs';

const TEXT = 'One two three four five six seven eight nine ten eleven twelve.';

async function runWithMarks(marks) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-timing-fallback-'));
  const artifacts = path.join(root, 'artifacts');
  await mkdir(path.join(artifacts, 'scripts'), { recursive: true });
  await mkdir(path.join(artifacts, 'audio'), { recursive: true });
  await mkdir(path.join(artifacts, 'timings'), { recursive: true });
  await atomicWriteFile(path.join(artifacts, 'scripts', 'narration.txt'), TEXT);
  await writeSyntheticNarration(path.join(artifacts, 'audio', 'narration.wav'), 6000);
  await atomicWriteJson(path.join(artifacts, 'audio', 'native-marks.json'), { marks });
  await new TimingAgent().run({ paths: { artifacts } });
  return { root, timing: await readJson(path.join(artifacts, 'timings', 'word-timings.json')) };
}

test('invalid or incomplete native marks fall back to full-script estimated timing', async (t) => {
  const cases = {
    partial: [
      { text: 'One', audioPositionMs: 0, charStart: 0, charLength: 3 },
      { text: 'two', audioPositionMs: 500, charStart: 4, charLength: 3 },
    ],
    'duplicate audio clock': [
      { text: 'One', audioPositionMs: 0, charStart: 0, charLength: 3 },
      { text: 'two', audioPositionMs: 0, charStart: 4, charLength: 3 },
      { text: 'twelve', audioPositionMs: 5500, charStart: 56, charLength: 7 },
    ],
    'reversed source span': [
      { text: 'two', audioPositionMs: 100, charStart: 4, charLength: 3 },
      { text: 'One', audioPositionMs: 500, charStart: 0, charLength: 3 },
      { text: 'twelve', audioPositionMs: 5500, charStart: 56, charLength: 7 },
    ],
    'implausible native clock': [
      { text: 'One', audioPositionMs: 0, charStart: 0, charLength: 3 },
      { text: 'two', audioPositionMs: 40_000, charStart: 4, charLength: 3 },
      { text: 'three', audioPositionMs: 80_000, charStart: 8, charLength: 5 },
      { text: 'four', audioPositionMs: 120_000, charStart: 14, charLength: 4 },
      { text: 'five', audioPositionMs: 160_000, charStart: 19, charLength: 4 },
      { text: 'twelve', audioPositionMs: 200_000, charStart: 56, charLength: 7 },
    ],
  };
  for (const [name, marks] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { root, timing } = await runWithMarks(marks);
      try {
        assert.equal(timing.source, 'duration-weighted-estimate');
        assert.equal(timing.words.length, 12);
        assert.equal(timing.words[0].startMs, 0);
        assert.equal(timing.words.at(-1).endMs, 6000);
        assert.ok(timing.words.every((word) => word.startMs < word.endMs));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});
