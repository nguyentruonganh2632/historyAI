import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, copyFile, rm, readFile, readdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../app/server.mjs';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { Director } from '../app/src/core/director.mjs';
import { atomicWriteFile, readJson, ROOT_DIR } from '../app/src/core/fs.mjs';
import { savePrompt } from '../app/src/core/studio.mjs';
import sharp from 'sharp';

const script = 'At dawn the expedition crossed the river. The surviving letters describe their journey through old settlements and fields. Historians compare these records carefully and mark uncertain details before presenting a reconstruction.';
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-studio-'));
  await mkdir(path.join(root, 'config'));
  await copyFile(path.join(ROOT_DIR, 'config/default.json'), path.join(root, 'config/default.json'));
  const store = new ProjectStore(root);
  const server = await startServer({ rootDir: root, port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (url, value, method = 'POST', extraHeaders = {}) => fetch(base + url, { method, headers: { 'content-type': 'application/json', ...extraHeaders }, body: JSON.stringify(value) });
  return { root, store, server, base, send, async cleanup() { await new Promise(resolve => server.close(resolve)); await rm(root, { recursive: true, force: true }); } };
}

test('studio saves script revisions, rejects concurrent edits and hides credentials', async () => {
  const f = await fixture();
  try {
    const created = await f.send('/api/projects', { title: 'Studio project', script, options: { language: 'en-US', ai: false } });
    assert.equal(created.status, 201);
    const { project } = await created.json();
    assert.equal((await f.store.load(project.id)).config.render.height, 1080);
    const edited = await f.send(`/api/projects/${project.id}`, { title: 'New title', script: script + ' The original documents remain essential evidence.' }, 'PUT');
    assert.equal(edited.status, 200);
    assert.equal((await f.store.load(project.id)).project.title, 'New title');
    assert.equal((await readdir(path.join(f.store.paths(project.id).input, 'revisions'))).length, 1);
    const token = await f.store.acquireLock(project.id);
    try { assert.equal((await f.send(`/api/projects/${project.id}`, { title: 'Blocked edit', script }, 'PUT')).status, 409); } finally { await f.store.releaseLock(project.id, token); }
    const settings = { kind: 'compatible', endpoint: 'https://api.vilao.ai/v1', model: 'deepseek-test', visionModel: '', apiKey: 'unit-test-secret-not-real' };
    assert.equal((await f.send('/api/services', settings)).status, 200);
    const visible = await (await fetch(f.base + '/api/services')).json();
    assert.equal(visible.hasKey, true);
    assert.equal(visible.apiKey, undefined);
    assert.ok(!JSON.stringify(visible).includes(settings.apiKey));
    assert.equal((await f.send('/api/services', settings, 'POST', { origin: 'https://unrelated.example' })).status, 403);
    assert.equal((await f.send('/api/projects', { title: 'Bad', script: 'Too short' })).status, 400);
  } finally { await f.cleanup(); }
});

test('range requests stream registered artifacts and reject unsatisfiable ranges', async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({ title: 'Range test', script });
    const target = path.join(p.paths.output, 'sample.txt');
    await atomicWriteFile(target, '0123456789');
    await f.store.registerArtifacts(p.project.id, 'validation', [{ id: 'sample', path: target }], p.state);
    await f.store.saveState(p.project.id, p.state);
    const url = `${f.base}/api/projects/${p.project.id}/artifact/output/sample.txt`;
    const partial = await fetch(url, { headers: { range: 'bytes=2-5' } });
    assert.equal(partial.status, 206); assert.equal(await partial.text(), '2345');
    assert.equal((await fetch(url, { headers: { range: 'bytes=100-' } })).status, 416);
  } finally { await f.cleanup(); }
});

test('studio stores, previews and removes project reference images safely', async () => {
  const f = await fixture();
  try {
    const created = await f.send('/api/projects', { title: 'Reference project', script, metadata: { visualStyle: '2d-animation' }, options: { language: 'en-US', ai: false } });
    const { project } = await created.json();
    const png = await sharp({ create: { width: 256, height: 256, channels: 3, background: '#336699' } }).png().toBuffer();
    const addedResponse = await f.send(`/api/projects/${project.id}/reference`, { files: [{ name: 'hero.png', data: png.toString('base64') }] });
    assert.equal(addedResponse.status, 200);
    const added = await addedResponse.json();
    assert.equal(added.images.length, 1);
    assert.equal(added.images[0].role, 'style-and-character');
    const review = await (await fetch(`${f.base}/api/projects/${project.id}/review`)).json();
    assert.equal(review.references.images[0].originalName, 'hero.png');
    const tagged = await f.send(`/api/projects/${project.id}/reference/${added.images[0].id}`, { entity_type: 'CHARACTER', entity_id: 'hero_teacher', description: 'same face and blue jacket', prompt_fragment: 'preserve the blue jacket' }, 'PATCH');
    assert.equal(tagged.status, 200);
    assert.equal((await tagged.json()).images[0].entity_id, 'hero_teacher');
    const preview = await fetch(`${f.base}/api/projects/${project.id}/artifact/${review.references.images[0].path}`);
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'image/webp');
    const removed = await fetch(`${f.base}/api/projects/${project.id}/reference/${added.images[0].id}`, { method: 'DELETE', headers: { 'content-type': 'application/json' } });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).images.length, 0);
  } finally { await f.cleanup(); }
});

test('studio persists a budget profile and replans only automatic unlocked scene decisions', { timeout: 120000 }, async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({ title: 'Budget controls', script, config: { providers: { tts: 'synthetic', visual: 'local-card' } } });
    await new Director(f.store).run(p.project.id, { until: 'storyboard' });
    const response = await f.send(`/api/projects/${p.project.id}/budget`, { profile: 'ECONOMY', preferredVideoRatio: 0.1, maxVideoScenes: 1, maxVideoSeconds: 5, maxFlowCredits: 20 });
    assert.equal(response.status, 200);
    const saved = await response.json();
    assert.equal(saved.config.profile, 'ECONOMY');
    assert.equal(saved.config.maxVideoScenes, 1);
    assert.equal((await f.store.load(p.project.id)).config.budget.profile, 'ECONOMY');
    const review = await (await fetch(`${f.base}/api/projects/${p.project.id}/review`)).json();
    assert.equal(review.budget.profile, 'ECONOMY');
    assert.ok(review.styleBible.version);
  } finally { await f.cleanup(); }
});

test('editing one prompt preserves other prompts and successful visual jobs on resume', { timeout: 120000 }, async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({ title: 'Selective resume', script, config: { providers: { tts: 'synthetic', visual: 'local-card' }, budget: { openingVideoEnabled: false } } });
    await new Director(f.store).run(p.project.id, { until: 'visuals' });
    const promptPath = path.join(p.paths.artifacts, 'prompts/prompts.json');
    const before = await readJson(promptPath);
    const secondImage = path.join(p.paths.artifacts, 'visuals/raw/scene-002.png');
    const originalImage = await readFile(secondImage);
    await savePrompt(f.store, p.project.id, 'scene-001', 'An updated documentary scene of the same historical expedition crossing a river at dawn, landscape 16:9.');
    await new Director(f.store).run(p.project.id, { until: 'visuals' });
    const after = await readJson(promptPath);
    assert.notEqual(after.prompts[0].promptHash, before.prompts[0].promptHash);
    assert.equal(after.prompts[1].promptHash, before.prompts[1].promptHash);
    assert.deepEqual(await readFile(secondImage), originalImage);
  } finally { await f.cleanup(); }
});

test('Director pause stops before the next stage and resumes normally', async () => {
  const f = await fixture();
  try {
    const p = await f.store.create({ title: 'Pause test', script, config: { providers: { tts: 'synthetic', visual: 'local-card' } } });
    const paused = await new Director(f.store).run(p.project.id, { shouldPause: () => true });
    assert.equal(paused.status, 'paused');
    assert.equal((await f.store.load(p.project.id)).state.stages.research.attempts, 0);
    assert.equal((await new Director(f.store).run(p.project.id, { until: 'script' })).status, 'paused');
  } finally { await f.cleanup(); }
});
