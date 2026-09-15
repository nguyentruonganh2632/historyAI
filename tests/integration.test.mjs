import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { Director } from '../app/src/core/director.mjs';
import { exists, readJson, ROOT_DIR } from '../app/src/core/fs.mjs';

const SCRIPT = `At dawn, the expedition crossed the river and followed an older road into the hills. Their maps recorded settlements, bridges, fields, and defensive works, but each page also reflected the limits of its author. Later historians compared those notes with letters, official records, and archaeological evidence. The surviving picture is detailed yet incomplete. A responsible reconstruction shows what the sources support, marks what remains uncertain, and lets the audience see how evidence becomes history.`;

test('complete pipeline renders a valid video and unchanged resume performs no work', { timeout: 120_000 }, async () => {
  const store = new ProjectStore(ROOT_DIR);
  const created = await store.create({
    title: 'Full pipeline integration test', script: SCRIPT,
    config: {
      providers: { tts: 'synthetic', visual: 'local-card' },
      visual: { width: 640, height: 360 },
      qa: { minimumWidth: 600, minimumHeight: 330 },
      render: { width: 640, height: 360, fps: 24, crf: 26, preset: 'ultrafast' },
    },
  });
  try {
    const events = [];
    const first = await new Director(store, { onEvent: (event) => events.push(event) }).run(created.project.id);
    assert.equal(first.status, 'completed');
    assert.equal(await exists(path.join(created.paths.output, 'test.mp4')), true);
    assert.equal(await exists(path.join(created.paths.output, 'final.mp4')), true);
    const validation = await readJson(path.join(created.paths.artifacts, 'render', 'validation.json'));
    assert.equal(validation.passed, true);
    assert.equal(validation.checks.aspect16x9, true);
    assert.ok(validation.checks.durationDeltaMs <= 500);
    const finalReport = await readJson(path.join(created.paths.artifacts, 'render', 'final-report.json'));
    assert.ok(['READY', 'REVIEW_REQUIRED'].includes(finalReport.overall));
    assert.equal(finalReport.output.videoCodec, 'h264');
    assert.equal((await readJson(path.join(created.paths.artifacts, 'qa', 'timeline-qa.json'))).status, 'PASS');
    assert.equal((await readJson(path.join(created.paths.artifacts, 'audio', 'mastering-report.json'))).status, 'PASS');

    const secondEvents = [];
    const second = await new Director(store, { onEvent: (event) => secondEvents.push(event) }).run(created.project.id);
    assert.equal(second.status, 'completed');
    assert.equal(secondEvents.filter((event) => event.type === 'stage.skipped').length, 13);
    assert.equal(secondEvents.some((event) => event.type === 'stage.started'), false);
  } finally {
    await rm(created.paths.projectDir, { recursive: true, force: true });
  }
});
