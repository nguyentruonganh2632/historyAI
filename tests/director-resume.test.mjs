import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { Director } from '../app/src/core/director.mjs';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { RetryableError } from '../app/src/core/errors.mjs';
import { readJson, ROOT_DIR } from '../app/src/core/fs.mjs';
import { ResearchAgent } from '../app/src/agents/research.mjs';

const SCRIPT = `At dawn, the expedition crossed the river and followed an older road into the hills. Their maps recorded settlements, bridges, fields, and defensive works, but each page also reflected the limits of its author. Later historians compared those notes with letters, official records, and archaeological evidence. The surviving picture is detailed yet incomplete. A responsible reconstruction shows what the sources support and marks what remains uncertain.`;

test('force visuals bypasses a valid stage cache and invalidates downstream work', async () => {
  const store = new ProjectStore(ROOT_DIR);
  const created = await store.create({
    title: 'Director force visuals test',
    script: SCRIPT,
    config: {
      providers: { tts: 'synthetic', visual: 'local-card' },
      visual: { width: 640, height: 360 },
      qa: { minimumWidth: 600, minimumHeight: 330 },
    },
  });
  try {
    const first = await new Director(store).run(created.project.id, { until: 'qa' });
    assert.equal(first.status, 'paused');
    const before = await store.load(created.project.id);
    assert.equal(before.state.stages.visuals.status, 'succeeded');
    assert.equal(before.state.stages.qa.status, 'succeeded');

    const events = [];
    const forced = await new Director(store, { onEvent: (event) => events.push(event) })
      .run(created.project.id, { until: 'visuals', forceVisuals: true });
    assert.equal(forced.status, 'paused');

    const after = await store.load(created.project.id);
    assert.equal(after.state.stages.visuals.status, 'succeeded');
    assert.equal(after.state.stages.visuals.attempts, before.state.stages.visuals.attempts + 1);
    assert.equal(after.state.stages.qa.status, 'stale');
    assert.equal(events.some((event) => event.type === 'stage.started' && event.stageId === 'visuals'), true);
    assert.equal(events.some((event) => event.type === 'stage.skipped' && event.stageId === 'visuals'), false);
    const jobs = await readJson(path.join(created.paths.artifacts, 'visuals', 'jobs.json'));
    assert.ok(Object.values(jobs.jobs).every((job) => job.forced === true));
  } finally {
    await rm(created.paths.projectDir, { recursive: true, force: true });
  }
});

test('stage retry allowance resets per Director run while cumulative attempts are preserved', async () => {
  const store = new ProjectStore(ROOT_DIR);
  const created = await store.create({
    title: 'Director per-run retry test',
    script: SCRIPT,
    config: {
      providers: { tts: 'synthetic', visual: 'local-card' },
      director: { stageAttempts: 2 },
    },
  });
  const originalRun = ResearchAgent.prototype.run;
  try {
    await new Director(store).run(created.project.id, { until: 'research' });
    const before = await store.load(created.project.id);
    assert.equal(before.state.stages.research.attempts, 1);

    let calls = 0;
    ResearchAgent.prototype.run = async function retryOnce(context) {
      calls += 1;
      if (calls === 1) {
        throw new RetryableError('Transient research failure for retry test.', {
          code: 'TEST_TRANSIENT_RESEARCH_FAILURE',
        });
      }
      return originalRun.call(this, context);
    };

    const events = [];
    const result = await new Director(store, { onEvent: (event) => events.push(event) })
      .run(created.project.id, { from: 'research', until: 'research' });
    assert.equal(result.status, 'paused');
    assert.equal(calls, 2);

    const after = await store.load(created.project.id);
    assert.equal(after.state.stages.research.status, 'succeeded');
    assert.equal(after.state.stages.research.attempts, 3);
    assert.equal(events.filter((event) => event.type === 'stage.retrying').length, 1);
  } finally {
    ResearchAgent.prototype.run = originalRun;
    await rm(created.paths.projectDir, { recursive: true, force: true });
  }
});
