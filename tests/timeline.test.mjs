import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VisualDirectorAgent } from '../app/src/agents/visual-director.mjs';
import { splitSemanticBeats } from '../app/src/agents/semantic-beat-splitter.mjs';
import { atomicWriteJson, readJson } from '../app/src/core/fs.mjs';

function timedWords(text, durationMs) {
  const tokens = text.split(/\s+/);
  return tokens.map((word, index) => ({
    index,
    text: word,
    startMs: Math.round(index * durationMs / tokens.length),
    endMs: Math.round((index + 0.82) * durationMs / tokens.length),
    pauseAfterMs: Math.round(0.18 * durationMs / tokens.length),
    sentenceEnd: word.endsWith('.'),
    clauseEnd: /[,;:]$/.test(word),
  }));
}

test('a 50-second narration with 18 semantic changes produces 18 timestamp-aligned beats', () => {
  const sentences = Array.from({ length: 18 }, (_, index) => `Meaning ${index + 1} introduces a distinct visible historical event.`);
  const words = timedWords(sentences.join(' '), 50_000);
  const beats = splitSemanticBeats(words, 50_000);
  assert.equal(beats.length, 18);
  assert.equal(beats[0].startMs, 0);
  assert.equal(beats.at(-1).endMs, 50_000);
  assert.ok(beats.every(beat => beat.boundaryReason === 'sentence-end'));
  for (let index = 1; index < beats.length; index += 1) assert.equal(beats[index].startMs, beats[index - 1].endMs);
});

test('visual director uses one spoken-word opening boundary instead of the old six-second timer', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-timeline-'));
  try {
    const artifacts = path.join(root, 'artifacts');
    await mkdir(path.join(artifacts, 'timings'), { recursive: true });
    const text = 'A continuous explanation without punctuation keeps developing one visual idea across the narration';
    const duration = 18_700;
    const words = timedWords(text, duration);
    await atomicWriteJson(path.join(artifacts, 'timings', 'word-timings.json'), { audioDurationMs: duration, source: 'test-real-timestamps', words });
    const output = await new VisualDirectorAgent().run({
      paths: { artifacts },
      project: { metadata: {} },
      config: { timing: {} },
    });
    assert.equal(output.artifacts[0].id, 'scene.manifest');
    const manifest = await readJson(path.join(artifacts, 'scenes', 'scene-manifest.json'));
    assert.equal(manifest.scenes.length, 2);
    assert.equal(manifest.scenes[0].startMs, 0);
    assert.equal(manifest.scenes.at(-1).endMs, duration);
    assert.equal(manifest.scenes[0].media_type, 'VIDEO');
    assert.equal(manifest.scenes[0].boundaryReason, 'opening-video-boundary');
    assert.ok(manifest.scenes[0].endMs >= 8_800 && manifest.scenes[0].endMs <= 11_200);
    assert.notEqual(manifest.scenes[0].endMs, 6000);
    assert.equal(manifest.invariants.fixedDurationPrimary, false);
    for (const field of ['start', 'end', 'narration', 'media_type', 'motion_score', 'importance_score', 'visual_subject', 'focus_target', 'suggested_motion', 'prompt', 'asset_path', 'qa_status', 'scene_status']) {
      assert.ok(Object.hasOwn(manifest.scenes[0], field), `missing canonical field ${field}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('visual director routes action to Flow video and geography to Flow image assets', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-media-routing-'));
  try {
    const artifacts = path.join(root, 'artifacts');
    await atomicWriteJson(path.join(artifacts, 'beats', 'semantic-beats.json'), {
      audioDurationMs: 7000,
      timingSource: 'faster-whisper-word-alignment',
      beats: [
        { id: 'beat-001', index: 0, startWord: 0, endWord: 5, startMs: 0, endMs: 4000, narration: 'Chiến hạm Pháp đồng loạt nã pháo.', boundaryReason: 'sentence-end' },
        { id: 'beat-002', index: 1, startWord: 6, endWord: 12, startMs: 4000, endMs: 7000, narration: 'Bản đồ cho thấy tuyến đường tiến vào Đà Nẵng.', boundaryReason: 'sentence-end' },
      ],
    });
    await new VisualDirectorAgent().run({ paths: { artifacts }, project: { metadata: {} }, config: { timing: {} } });
    const manifest = await readJson(path.join(artifacts, 'scenes', 'scene-manifest.json'));
    assert.equal(manifest.scenes[0].media_type, 'VIDEO');
    assert.equal(manifest.scenes[1].media_type, 'MAP');
    assert.equal(manifest.scenes[0].generation_mode, 'FLOW_VIDEO');
    assert.ok(manifest.scenes[0].asset_path.endsWith('.mp4'));
    assert.equal(manifest.scenes[1].generation_mode, 'FLOW_IMAGE');
    assert.ok(manifest.scenes[1].asset_path.endsWith('.png'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
