import test from 'node:test';
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { Director } from '../app/src/core/director.mjs';
import { exists, readJson, ROOT_DIR } from '../app/src/core/fs.mjs';
import { addReferenceImages } from '../app/src/core/references.mjs';
import sharp from 'sharp';

const SCRIPT = `In the spring of 1453, Constantinople faced a final siege. Ottoman forces surrounded the city while defenders repaired ancient walls and watched the Bosporus. Cannon fire changed the rhythm of the assault, but geography, logistics, diplomacy, and morale all shaped the struggle. The surviving accounts describe courage and catastrophe from sharply different viewpoints. Any visual reconstruction must therefore distinguish documented events from later legend and avoid presenting uncertainty as fact.`;

test('Flow manifest provider pauses cleanly with a complete per-scene batch', async () => {
  const store = new ProjectStore(ROOT_DIR);
  const created = await store.create({
    title: 'Flow manifest contract test', script: SCRIPT,
    config: {
      providers: { tts: 'synthetic', visual: 'flow-manifest' },
      visual: { width: 640, height: 360 },
      qa: { minimumWidth: 600, minimumHeight: 330 },
    },
  });
  try {
    const reference = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#885522' } }).png().toBuffer();
    await addReferenceImages(store, created.project.id, [{ name: 'character.png', data: reference.toString('base64') }]);
    const result = await new Director(store).run(created.project.id, { until: 'visuals' });
    assert.equal(result.status, 'blocked');
    assert.equal(result.blocked.code, 'FLOW_BATCH_AWAITING_MEDIA');
    const manifestPath = path.join(created.paths.artifacts, 'prompts', 'flow-batch.json');
    assert.equal(await exists(manifestPath), true);
    const manifest = await readJson(manifestPath);
    assert.equal(manifest.schemaVersion, 4);
    assert.match(manifest.batchId, /^flow-[a-f0-9]{64}$/);
    assert.equal(manifest.projectId, created.project.id);
    assert.equal(manifest.referenceImages.length, 1);
    assert.equal(manifest.referenceImages[0].originalName, 'character.png');
    assert.ok(manifest.jobs.length >= 6 && manifest.jobs.length <= 12);
    assert.ok(manifest.jobs.every((job) => (
      ['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'MAP', 'GRAPHIC'].includes(job.mediaType)
      && job.expectedFilename.endsWith(job.mediaType === 'VIDEO' ? '.mp4' : '.png')
      && job.model === (job.mediaType === 'VIDEO' ? 'flow-video' : 'nano-banana')
      && /^[a-f0-9]{64}$/.test(job.promptHash)
    )));
    assert.equal(result.blocked.details.batchId, manifest.batchId);
    assert.match(manifest.jobs[0].prompt, /REFERENCE IMAGES ARE ATTACHED/);

    const repeated = await new Director(store).run(created.project.id, { until: 'visuals' });
    assert.equal(repeated.status, 'blocked');
    assert.equal((await readJson(manifestPath)).batchId, manifest.batchId);
    const reloaded = await store.load(created.project.id);
    assert.equal(reloaded.state.status, 'blocked');
    assert.equal(reloaded.state.currentStage, 'visuals');
  } finally {
    await rm(created.paths.projectDir, { recursive: true, force: true });
  }
});
