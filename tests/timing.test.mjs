import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { TimingAgent, timingFromAlignment } from '../app/src/agents/timing.mjs';
import { atomicWriteFile, atomicWriteJson, readJson } from '../app/src/core/fs.mjs';
import { writeSyntheticNarration } from '../app/src/media/wav.mjs';

test('timing collapses repeated SAPI events and rescales to the WAV master clock', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-timing-'));
  try {
    const artifacts = path.join(root, 'artifacts');
    await mkdir(path.join(artifacts, 'scripts'), { recursive: true });
    await mkdir(path.join(artifacts, 'audio'), { recursive: true });
    await mkdir(path.join(artifacts, 'timings'), { recursive: true });
    const text = 'On July 16, 1969 Apollo launched.';
    await atomicWriteFile(path.join(artifacts, 'scripts', 'narration.txt'), text);
    await writeSyntheticNarration(path.join(artifacts, 'audio', 'narration.wav'), 6000);
    await atomicWriteJson(path.join(artifacts, 'audio', 'native-marks.json'), {
      marks: [
        { text: 'On', audioPositionMs: 100, charStart: 0, charLength: 2 },
        { text: 'July 16, 1969', audioPositionMs: 500, charStart: 3, charLength: 13 },
        { text: 'July 16, 1969', audioPositionMs: 1500, charStart: 3, charLength: 13 },
        { text: 'Apollo', audioPositionMs: 5000, charStart: 17, charLength: 6 },
        { text: 'launched', audioPositionMs: 7000, charStart: 24, charLength: 8 },
      ],
    });
    await new TimingAgent().run({ paths: { artifacts } });
    const timing = await readJson(path.join(artifacts, 'timings', 'word-timings.json'));
    assert.equal(timing.words.length, 4);
    assert.equal(timing.words[1].text, 'July 16, 1969');
    assert.equal(timing.words.at(-1).text, 'launched.');
    assert.equal(timing.words[0].startMs, 0);
    assert.equal(timing.words.at(-1).endMs, 6000);
    assert.ok(timing.words.every((word) => word.startMs < word.endMs && word.endMs <= 6000));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('faster-whisper words anchor the authoritative script to real spoken timestamps and pauses', () => {
  const text = 'Xin chào thế giới. Sau đó đoàn quân tiến vào thành.';
  const recognized = ['Xin', 'chào', 'thế', 'giới.', 'Sau', 'đó', 'đoàn', 'quân', 'tiến', 'vào', 'thành.'].map((word, index) => ({
    text: word,
    startMs: index * 410,
    endMs: index * 410 + 260,
    probability: 0.95,
  }));
  recognized[4].startMs += 500;
  recognized[4].endMs += 500;
  for (let index = 5; index < recognized.length; index += 1) {
    recognized[index].startMs += 500;
    recognized[index].endMs += 500;
  }
  const aligned = timingFromAlignment(text, { words: recognized }, 5000);
  assert.ok(aligned.coverage > 0.9);
  assert.equal(aligned.words.map(word => word.text).join(' '), text);
  assert.ok(aligned.words[3].pauseAfterMs >= 500);
  assert.equal(aligned.words[0].startMs, 0);
  assert.equal(aligned.words.at(-1).endMs, 5000);
});
