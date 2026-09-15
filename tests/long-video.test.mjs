import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { Director } from '../app/src/core/director.mjs';
import { readJson, ROOT_DIR } from '../app/src/core/fs.mjs';

test('ten-minute audio-master video renders with adaptive scene count and resumes unchanged', { timeout: 300000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-long-'));
  await mkdir(path.join(root, 'config'));
  await copyFile(path.join(ROOT_DIR, 'config/default.json'), path.join(root, 'config/default.json'));
  const store = new ProjectStore(root);
  const script = 'Historians study the records carefully. Evidence provides context, while uncertain details require further research. '.repeat(102);
  const p = await store.create({ title: 'Ten-minute technical validation', script, config: { providers: { tts: 'synthetic', visual: 'local-card' }, tts: { wordsPerMinute: script.trim().split(/\s+/).length / 10 }, visual: { width: 640, height: 360 }, qa: { minimumWidth: 600, minimumHeight: 330 }, render: { imageMotion: false, width: 640, height: 360, fps: 24, preset: 'ultrafast', crf: 28 } } });
  try {
    const first = await new Director(store).run(p.project.id);
    assert.equal(first.status, 'completed');
    const storyboard = await readJson(path.join(p.paths.artifacts, 'scenes/scene-manifest.json'));
    assert.equal(storyboard.audioDurationMs, 600000);
    assert.ok(storyboard.scenes.length >= 250 && storyboard.scenes.length <= 320);
    assert.equal(storyboard.scenes.at(-1).endMs, 600000);
    for (let i = 0; i < storyboard.scenes.length; i++) { assert.ok(storyboard.scenes[i].durationMs > 0); if (i) assert.equal(storyboard.scenes[i].startMs, storyboard.scenes[i - 1].endMs); }
    const validation = await readJson(path.join(p.paths.artifacts, 'render/validation.json'));
    assert.equal(validation.passed, true);
    const events = [];
    await new Director(store, { onEvent: e => events.push(e) }).run(p.project.id);
    assert.equal(events.filter(e => e.type === 'stage.skipped').length, 13);
  } finally { await rm(root, { recursive: true, force: true }); }
});
