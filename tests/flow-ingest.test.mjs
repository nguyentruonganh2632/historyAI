import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { Director } from '../app/src/core/director.mjs';
import { exists, readJson, ROOT_DIR, sha256Object } from '../app/src/core/fs.mjs';
import { computeFlowBatchId } from '../app/src/providers/visual/flow-manifest.mjs';

const SCRIPT = `In the spring of 1453, Constantinople faced a final siege. Ottoman forces surrounded the city while defenders repaired ancient walls and watched the Bosporus. Cannon fire changed the rhythm of the assault, but geography, logistics, diplomacy, and morale all shaped the struggle. The surviving accounts describe courage and catastrophe from sharply different viewpoints. Any visual reconstruction must therefore distinguish documented events from later legend and avoid presenting uncertainty as fact.`;

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT_DIR, 'app', 'cli.mjs'), ...args], {
      cwd: ROOT_DIR,
      env: { ...process.env, HISTORYAI_ROOT: ROOT_DIR },
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function createBlockedProject(store, title) {
  const created = await store.create({
    title,
    script: SCRIPT,
    config: {
      providers: { tts: 'synthetic', visual: 'flow-manifest' },
      visual: { width: 640, height: 360 },
      qa: { minimumWidth: 600, minimumHeight: 330 },
    },
  });
  const result = await new Director(store).run(created.project.id, { until: 'visuals' });
  assert.equal(result.status, 'blocked');
  const manifestPath = path.join(created.paths.artifacts, 'prompts', 'flow-batch.json');
  return { created, manifestPath, manifest: await readJson(manifestPath) };
}

async function writeSceneImages(folder, jobs) {
  await Promise.all(jobs.map((job, index) => sharp({
    create: {
      width: 640,
      height: 360,
      channels: 3,
      background: { r: 30 + index, g: 60 + index, b: 90 + index },
    },
  }).png().toFile(path.join(folder, job.expectedFilename))));
}

test('Flow ingest requires matching batch provenance and releases its lock on rejection', async () => {
  const store = new ProjectStore(ROOT_DIR);
  const fixture = await createBlockedProject(store, 'Flow ingest provenance rejection test');
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-flow-reject-'));
  try {
    const missingManifest = await runCli([
      'flow', 'ingest', fixture.created.project.id, '--from', downloadDir,
    ]);
    assert.equal(missingManifest.code, 1);
    assert.match(missingManifest.stderr, /FLOW_INGEST_MANIFEST_MISSING/);
    assert.equal(await exists(fixture.created.paths.lock), false);

    const mismatched = structuredClone(fixture.manifest);
    mismatched.jobs[0].prompt = `${mismatched.jobs[0].prompt} stale variant`;
    mismatched.jobs[0].promptHash = sha256Object({
      text: mismatched.jobs[0].prompt,
      model: mismatched.jobs[0].model,
    });
    mismatched.batchId = computeFlowBatchId({
      projectId: mismatched.projectId,
      jobs: mismatched.jobs,
    });
    await writeFile(path.join(downloadDir, 'flow-batch.json'), `${JSON.stringify(mismatched, null, 2)}\n`);
    const wrongBatch = await runCli([
      'flow', 'ingest', fixture.created.project.id, '--from', downloadDir,
    ]);
    assert.equal(wrongBatch.code, 1);
    assert.match(wrongBatch.stderr, /FLOW_INGEST_BATCH_MISMATCH/);
    assert.equal(await exists(fixture.created.paths.lock), false);

    await copyFile(fixture.manifestPath, path.join(downloadDir, 'flow-batch.json'));
    const promptManifestPath = path.join(fixture.created.paths.artifacts, 'prompts', 'prompts.json');
    const promptManifest = await readJson(promptManifestPath);
    promptManifest.prompts[0].text = `${promptManifest.prompts[0].text} changed after batching`;
    promptManifest.prompts[0].promptHash = sha256Object({
      text: promptManifest.prompts[0].text,
      model: promptManifest.prompts[0].model,
    });
    await writeFile(promptManifestPath, `${JSON.stringify(promptManifest, null, 2)}\n`);
    const staleBatch = await runCli([
      'flow', 'ingest', fixture.created.project.id, '--from', downloadDir,
    ]);
    assert.equal(staleBatch.code, 1);
    assert.match(staleBatch.stderr, /FLOW_INGEST_STALE_BATCH/);
    assert.equal(await exists(fixture.created.paths.lock), false);
    assert.equal(await exists(path.join(fixture.created.paths.artifacts, 'visuals', 'raw', fixture.manifest.jobs[0].expectedFilename)), false);
  } finally {
    await rm(fixture.created.paths.projectDir, { recursive: true, force: true });
    await rm(downloadDir, { recursive: true, force: true });
  }
});

test('Flow ingest holds the project lock and records batch provenance on success', async () => {
  const store = new ProjectStore(ROOT_DIR);
  const fixture = await createBlockedProject(store, 'Flow ingest locked success test');
  const downloadDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-flow-success-'));
  try {
    await copyFile(fixture.manifestPath, path.join(downloadDir, 'flow-batch.json'));
    await writeSceneImages(downloadDir, fixture.manifest.jobs);

    const ownedToken = await store.acquireLock(
      fixture.created.project.id,
      fixture.created.config.director.lockStaleAfterMs,
    );
    const whileLocked = await runCli([
      'flow', 'ingest', fixture.created.project.id, '--from', downloadDir,
    ]);
    assert.equal(whileLocked.code, 1);
    assert.match(whileLocked.stderr, /PROJECT_LOCKED/);
    assert.equal(await exists(fixture.created.paths.lock), true);
    assert.equal(await exists(path.join(fixture.created.paths.artifacts, 'visuals', 'raw', fixture.manifest.jobs[0].expectedFilename)), false);
    await store.releaseLock(fixture.created.project.id, ownedToken);

    const imported = await runCli([
      'flow', 'ingest', fixture.created.project.id, '--from', downloadDir,
    ]);
    assert.equal(imported.code, 0, imported.stderr);
    assert.match(imported.stdout, new RegExp(fixture.manifest.batchId));
    assert.equal(await exists(fixture.created.paths.lock), false);

    const loaded = await store.load(fixture.created.project.id);
    const jobs = await readJson(path.join(fixture.created.paths.artifacts, 'visuals', 'jobs.json'));
    assert.equal(loaded.state.status, 'ready');
    assert.equal(loaded.state.stages.visuals.status, 'stale');
    assert.equal(jobs.batchId, fixture.manifest.batchId);
    for (const manifestJob of fixture.manifest.jobs) {
      assert.equal(jobs.jobs[manifestJob.sceneId].status, 'succeeded');
      assert.equal(jobs.jobs[manifestJob.sceneId].promptHash, manifestJob.promptHash);
      assert.equal(jobs.jobs[manifestJob.sceneId].flowBatchId, fixture.manifest.batchId);
      assert.equal(await exists(path.join(
        fixture.created.paths.artifacts,
        'visuals',
        'raw',
        manifestJob.expectedFilename,
      )), true);
    }
  } finally {
    await rm(fixture.created.paths.projectDir, { recursive: true, force: true });
    await rm(downloadDir, { recursive: true, force: true });
  }
});
