import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../app/server.mjs';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { atomicWriteFile, atomicWriteJson } from '../app/src/core/fs.mjs';

const DEFAULT_CONFIG = fileURLToPath(new URL('../config/default.json', import.meta.url));

async function testRoot() {
  const root = await mkdtemp(path.join(tmpdir(), 'historyai-server-'));
  await mkdir(path.join(root, 'config'), { recursive: true });
  await copyFile(DEFAULT_CONFIG, path.join(root, 'config', 'default.json'));
  return root;
}

async function close(server) {
  server.close();
  await once(server, 'close');
}

async function postJson(url, value) {
  return fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(value),
  });
}

test('local dashboard serves health, projects, and the application shell', async () => {
  const root = await testRoot();
  const server = await startServer({ port: 0, rootDir: root });
  const port = server.address().port;
  try {
    const healthResponse = await fetch(`http://127.0.0.1:${port}/api/health`);
    const health = await healthResponse.json();
    assert.equal(healthResponse.status, 200);
    assert.equal(health.ok, true);
    assert.equal(health.root, path.resolve(root));

    const projectsResponse = await fetch(`http://127.0.0.1:${port}/api/projects`);
    const projects = await projectsResponse.json();
    assert.equal(projectsResponse.status, 200);
    assert.ok(Array.isArray(projects.projects));

    const homeResponse = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(homeResponse.status, 200);
    const home = await homeResponse.text();
    assert.match(home, /HistoryAI Studio/);
    assert.match(home, /id="preview-voice"/);
    assert.match(home, /id="source-list"/);
    assert.match(home, /Xưởng phim tài liệu/);

    const studioResponse = await fetch(`http://127.0.0.1:${port}/studio.js`);
    assert.equal(studioResponse.status, 200);
    const studio = await studioResponse.text();
    assert.match(studio, /function runStage/);
    assert.match(studio, /function pollRunning/);
    assert.match(studio, /function schedulePoll/);
    assert.match(studio, /function updateLiveView/);
    assert.match(studio, /function replaceMediaWithoutPageFlash/);
    assert.match(studio, /Chạy bước này/);
    assert.match(studio, /Không AI/);
    assert.match(studio, /Duyệt thủ công/);
    assert.match(studio, /Không tạo cảnh này trên Flow/);
    assert.match(studio, /Cho phép Flow tạo cảnh này/);
    assert.match(studio, /\/manual-qa/);

    const unsupportedPreview = await postJson(`http://127.0.0.1:${port}/api/tts-preview`, { provider: 'imported-audio' });
    assert.equal(unsupportedPreview.status, 400);
    assert.equal((await unsupportedPreview.json()).code, 'VALIDATION_ERROR');
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('project deletion requires the exact title and moves the project into recoverable trash', async () => {
  const root = await testRoot();
  const store = new ProjectStore(root);
  const created = await store.create({ title: 'Dự án cần xóa', script: 'Đây là một kịch bản đủ dài để tạo dự án kiểm tra an toàn.' });
  const server = await startServer({ rootDir: root, port: 0 });
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}/api/projects/${created.project.id}`;
  try {
    const wrong = await fetch(endpoint, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmTitle: 'sai tên' }) });
    assert.equal(wrong.status, 400);
    assert.equal((await store.load(created.project.id)).project.title, created.project.title);
    const removed = await fetch(endpoint, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmTitle: created.project.title }) });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).recoverable, true);
    await assert.rejects(store.load(created.project.id), error => error.code === 'PROJECT_NOT_FOUND');
    const trashEntries = await readdir(path.join(root, 'projects', '.trash'));
    assert.ok(trashEntries.some(name => name.startsWith(`${created.project.id}-`)));
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('project GET registers successful partial visual assets after a later Flow scene fails', async () => {
  const root = await testRoot();
  const store = new ProjectStore(root);
  const created = await store.create({ title: 'Partial Flow result', script: 'Đây là một kịch bản đủ dài để kiểm tra ảnh đã tạo được đưa lại vào danh sách cảnh.' });
  const raw = path.join(created.paths.artifacts, 'visuals', 'raw', 'scene-001.png');
  await atomicWriteFile(raw, Buffer.from('partial-image-fixture'));
  await atomicWriteJson(path.join(created.paths.artifacts, 'visuals', 'jobs.json'), {
    schemaVersion: 2, provider: 'flow-browser', jobs: {
      'scene-001': { sceneId: 'scene-001', status: 'succeeded', assetType: 'IMAGE' },
      'scene-002': { sceneId: 'scene-002', status: 'failed', assetType: 'IMAGE' },
    },
  });
  const server = await startServer({ rootDir: root, port: 0 });
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${created.project.id}`;
  try {
    const projectResponse = await fetch(base);
    const project = await projectResponse.json();
    assert.equal(project.state.artifacts['visual.raw.scene-001'].path, 'artifacts/visuals/raw/scene-001.png');
    assert.equal(project.state.artifacts['visual.raw.scene-002'], undefined);
    assert.equal((await fetch(`${base}/artifact/artifacts/visuals/raw/scene-001.png`)).status, 200);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('run endpoint rejects missing projects and invalid stage names before accepting work', async () => {
  const root = await testRoot();
  const store = new ProjectStore(root);
  const created = await store.create({ title: 'Server preflight', script: 'A short historical narration.' });
  const server = await startServer({ port: 0, rootDir: root });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const missing = await postJson(`${base}/api/projects/missing-project/run`, {});
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, 'PROJECT_NOT_FOUND');

    const badUntil = await postJson(`${base}/api/projects/${created.project.id}/run`, { until: 'not-a-stage' });
    assert.equal(badUntil.status, 400);
    assert.equal((await badUntil.json()).code, 'INVALID_RUN_STAGE');

    const badFrom = await postJson(`${base}/api/projects/${created.project.id}/run`, { from: 42 });
    assert.equal(badFrom.status, 400);
    assert.equal((await badFrom.json()).code, 'INVALID_RUN_STAGE');

    const loaded = await store.load(created.project.id);
    assert.equal(loaded.state.runCount, 0);
    assert.equal(loaded.state.lastRun, undefined);
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('project GET reports a preserved asynchronous run failure', async () => {
  const root = await testRoot();
  const store = new ProjectStore(root);
  const created = await store.create({
    title: 'Async failure',
    script: 'A short historical narration.',
    config: { providers: { tts: 'missing-provider' } },
  });
  const server = await startServer({ port: 0, rootDir: root });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const accepted = await postJson(`${base}/api/projects/${created.project.id}/run`, { until: 'research' });
    assert.equal(accepted.status, 202);

    let snapshot;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${base}/api/projects/${created.project.id}`);
      snapshot = await response.json();
      if (!snapshot.running && snapshot.lastRun?.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(snapshot.running, false);
    assert.equal(snapshot.lastRun.status, 'failed');
    assert.equal(snapshot.lastRun.error.code, 'UNKNOWN_TTS_PROVIDER');
    assert.equal(snapshot.state.status, 'failed');

    const persisted = await store.load(created.project.id);
    assert.equal(persisted.state.lastRun.status, 'failed');
    assert.equal(persisted.state.lastRun.error.code, 'UNKNOWN_TTS_PROVIDER');
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});

test('artifact endpoint serves only registered files and rejects junction escapes', async (t) => {
  const root = await testRoot();
  const store = new ProjectStore(root);
  const created = await store.create({ title: 'Artifact boundary', script: 'A short historical narration.' });
  const allowed = path.join(created.paths.output, 'allowed.json');
  const privateFile = path.join(created.paths.output, 'private.json');
  await atomicWriteFile(allowed, '{"allowed":true}\n');
  await atomicWriteFile(privateFile, '{"private":true}\n');
  await store.registerArtifacts(created.project.id, 'validation', [{
    id: 'test.allowed',
    path: allowed,
    mime: 'application/json',
  }], created.state);

  const outside = path.join(root, 'outside-artifacts');
  const junction = path.join(created.paths.output, 'outside-link');
  await mkdir(outside, { recursive: true });
  await atomicWriteFile(path.join(outside, 'secret.txt'), 'outside project');
  let junctionCreated = false;
  try {
    await symlink(outside, junction, process.platform === 'win32' ? 'junction' : 'dir');
    junctionCreated = true;
    await store.registerArtifacts(created.project.id, 'validation', [{
      id: 'test.escape',
      path: path.join(junction, 'secret.txt'),
      mime: 'text/plain',
    }], created.state);
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) throw error;
    t.diagnostic(`Junction test unavailable: ${error.code}`);
  }
  await store.saveState(created.project.id, created.state);

  const server = await startServer({ port: 0, rootDir: root });
  const base = `http://127.0.0.1:${server.address().port}/api/projects/${created.project.id}/artifact`;
  try {
    const registered = await fetch(`${base}/output/allowed.json`);
    assert.equal(registered.status, 200);
    assert.deepEqual(await registered.json(), { allowed: true });

    const unregistered = await fetch(`${base}/output/private.json`);
    assert.equal(unregistered.status, 404);
    assert.equal((await unregistered.json()).code, 'ARTIFACT_NOT_FOUND');

    const projectState = await fetch(`${base}/state.json`);
    assert.equal(projectState.status, 404);

    if (junctionCreated) {
      const escaped = await fetch(`${base}/output/outside-link/secret.txt`);
      assert.equal(escaped.status, 404);
      assert.equal((await escaped.json()).code, 'ARTIFACT_NOT_FOUND');
    }
  } finally {
    await close(server);
    await rm(root, { recursive: true, force: true });
  }
});
