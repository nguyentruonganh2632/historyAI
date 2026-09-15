import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { ProjectStore } from '../app/src/core/project-store.mjs';
import { Director } from '../app/src/core/director.mjs';
import { atomicWriteFile, ROOT_DIR, sha256File } from '../app/src/core/fs.mjs';
import { readSceneManifest } from '../app/src/core/scene-manifest.mjs';
import { importPersonalImage, importPersonalVideo, resetSceneToAi, restoreSceneAsset, saveSceneEdits } from '../app/src/core/studio.mjs';
import { probeMedia, runFfmpeg } from '../app/src/media/ffmpeg.mjs';

const script = 'At sunrise the envoy enters the stone gate. Guards inspect the royal seal. A map reveals the river route toward the capital. Riders then race across the plain while villagers watch from the road.';

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-scene-control-'));
  await mkdir(path.join(root, 'config'));
  await copyFile(path.join(ROOT_DIR, 'config/default.json'), path.join(root, 'config/default.json'));
  const store = new ProjectStore(root);
  const project = await store.create({ title: 'Scene controls', script, config: { providers: { tts: 'synthetic', visual: 'local-card' } } });
  await new Director(store).run(project.project.id, { until: 'visuals' });
  return { root, store, project, async cleanup() { await rm(root, { recursive: true, force: true }); } };
}

test('per-scene edits persist, preserve audio timing, invalidate dependencies and survive replanning', { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    const id = f.project.project.id;
    const before = await readSceneManifest(f.project.paths.artifacts);
    const original = before.scenes[0];
    const timing = { start: original.start, end: original.end, startMs: original.startMs, endMs: original.endMs, narration: original.narration };
    const mediaType = original.media_type === 'VIDEO' ? 'IMAGE_MOTION' : 'VIDEO';
    const editedPrompt = `${original.prompt} The royal seal must be clearly visible in the foreground.`;
    await saveSceneEdits(f.store, id, original.id, {
      media_type: mediaType,
      prompt: editedPrompt,
      motion: mediaType === 'VIDEO' ? 'hold' : 'pan_right',
      zoom_strength: 5,
      focus_target: 'the royal seal',
      visual_subject: 'the envoy and royal seal',
      shot_type: 'medium documentary shot',
      camera_direction: mediaType === 'VIDEO' ? 'native restrained motion' : 'slow rightward movement',
    });
    let manifest = await readSceneManifest(f.project.paths.artifacts);
    let scene = manifest.scenes[0];
    assert.deepEqual({ start: scene.start, end: scene.end, startMs: scene.startMs, endMs: scene.endMs, narration: scene.narration }, timing);
    assert.equal(scene.media_type, mediaType);
    assert.equal(scene.prompt, editedPrompt);
    assert.equal(scene.manual_override, true);
    assert.equal(scene.manual_media_override, true);
    assert.equal(scene.manual_prompt_override, true);
    let loaded = await f.store.load(id);
    assert.equal(loaded.state.stages.storyboard.status, 'succeeded');
    assert.equal(loaded.state.stages.visuals.status, 'stale');

    await new Director(f.store).run(id, { from: 'storyboard', until: 'storyboard' });
    manifest = await readSceneManifest(f.project.paths.artifacts);
    scene = manifest.scenes[0];
    assert.equal(scene.media_type, mediaType, 'manual media decision must survive Visual Director reruns');
    assert.equal(scene.prompt, editedPrompt, 'manual prompt must survive Visual Director reruns');
    assert.deepEqual({ start: scene.start, end: scene.end, startMs: scene.startMs, endMs: scene.endMs, narration: scene.narration }, timing);

    scene = await resetSceneToAi(f.store, id, original.id);
    assert.equal(scene.manual_override, false);
    assert.equal(scene.media_type, original.media_type);
    assert.equal(scene.prompt, original.prompt);
    assert.deepEqual({ start: scene.start, end: scene.end, startMs: scene.startMs, endMs: scene.endMs, narration: scene.narration }, timing);
  } finally { await f.cleanup(); }
});

test('regeneration archives one scene asset and a previous version restores without generation', { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    const id = f.project.project.id;
    const manifest = await readSceneManifest(f.project.paths.artifacts);
    const scene = manifest.scenes[0];
    const raw = path.join(f.project.paths.artifacts, 'visuals', 'raw', `${scene.id}.png`);
    const firstHash = await sha256File(raw);
    await saveSceneEdits(f.store, id, scene.id, { prompt: `${scene.prompt} Include a clearly visible blue banner beside the subject.` });
    await new Director(f.store).run(id, { until: 'visuals', forceSceneIds: [scene.id] });
    const changed = (await readSceneManifest(f.project.paths.artifacts)).scenes[0];
    assert.ok(changed.generation_history.length >= 1);
    const previous = changed.generation_history.find(entry => entry.sha256 === firstHash);
    assert.ok(previous);
    await atomicWriteFile(raw, 'a deliberately replaced current asset');
    await restoreSceneAsset(f.store, id, scene.id, previous.id);
    assert.equal(await sha256File(raw), firstHash);
    assert.equal((await readSceneManifest(f.project.paths.artifacts)).scenes[0].qa_status, 'PASSED');
  } finally { await f.cleanup(); }
});

test('a personal video replaces one scene, bypasses media generation and fits the narration window', { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    const id = f.project.project.id;
    const before = await readSceneManifest(f.project.paths.artifacts);
    const scene = before.scenes[0];
    const upload = path.join(f.root, 'personal.mp4');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=c=0x365f8d:s=640x360:d=1.2:r=30', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', upload]);
    const imported = await importPersonalVideo(f.store, id, scene.id, { name: 'my-shot.mp4', data: (await readFile(upload)).toString('base64') });
    assert.equal(imported.media_type, 'VIDEO');
    assert.equal(imported.generation_mode, 'PERSONAL_VIDEO');
    assert.equal(imported.manual_media_override, true);
    assert.equal(imported.locked, true);
    const raw = path.join(f.project.paths.artifacts, 'visuals', 'raw', `${scene.id}.mp4`);
    const importedHash = await sha256File(raw);
    await new Director(f.store).run(id, { until: 'render' });
    assert.equal(await sha256File(raw), importedHash, 'the media worker must not replace a personal video');
    const after = await readSceneManifest(f.project.paths.artifacts);
    const fittedPath = path.join(f.project.paths.artifacts, 'visuals', 'timeline', `${scene.id}.mp4`);
    const fitted = await probeMedia(fittedPath);
    const actualMs = Number(fitted.format.duration) * 1000;
    assert.ok(Math.abs(actualMs - (after.scenes[0].endMs - after.scenes[0].startMs)) <= 70);
    assert.equal(after.scenes[0].generation_mode, 'PERSONAL_VIDEO');
  } finally { await f.cleanup(); }
});

test('a personal image replaces one scene, bypasses Flow and keeps image motion rendering', { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    const id = f.project.project.id;
    const scene = (await readSceneManifest(f.project.paths.artifacts)).scenes[0];
    const image = await sharp(Buffer.from('<svg width="700" height="1000" xmlns="http://www.w3.org/2000/svg"><rect width="700" height="1000" fill="#b06b42"/><circle cx="350" cy="320" r="190" fill="#f3d89b"/><path d="M80 850 L350 500 L650 850 Z" fill="#365f8d"/></svg>')).jpeg().toBuffer();
    const imported = await importPersonalImage(f.store, id, scene.id, { name: 'family-photo.jpg', data: image.toString('base64') });
    assert.equal(imported.generation_mode, 'PERSONAL_IMAGE');
    assert.equal(imported.media_type, 'IMAGE_MOTION');
    assert.equal(imported.locked, true);
    const raw = path.join(f.project.paths.artifacts, 'visuals', 'raw', `${scene.id}.png`);
    const metadata = await sharp(raw).metadata();
    assert.deepEqual([metadata.width, metadata.height], [1280, 720]);
    const importedHash = await sha256File(raw);
    await new Director(f.store).run(id, { until: 'render' });
    assert.equal(await sha256File(raw), importedHash, 'the media worker must not replace a personal image');
    const after = await readSceneManifest(f.project.paths.artifacts);
    assert.equal(after.scenes[0].generation_mode, 'PERSONAL_IMAGE');
    assert.match(after.scenes[0].asset_timeline, /artifacts\/render\/motion-clips\/scene-001\.mp4/);
  } finally { await f.cleanup(); }
});

test('a scene can explicitly wait for a personal file without calling the visual provider', { timeout: 120_000 }, async () => {
  const f = await fixture();
  try {
    const id = f.project.project.id;
    const scene = (await readSceneManifest(f.project.paths.artifacts)).scenes[0];
    const raw = path.join(f.project.paths.artifacts, 'visuals', 'raw', `${scene.id}.png`);
    const existingHash = await sha256File(raw);
    const saved = await saveSceneEdits(f.store, id, scene.id, { flow_generation_disabled: true });
    assert.equal(saved.flow_generation_disabled, true);
    assert.equal(saved.scene_status, 'AWAITING_MANUAL');
    await new Director(f.store).run(id, { from: 'visuals', until: 'visuals', forceSceneIds: [scene.id], onlySceneIds: [scene.id] });
    assert.equal(await sha256File(raw), existingHash, 'Flow-disabled scenes must not replace an existing file');
    const jobs = JSON.parse(await readFile(path.join(f.project.paths.artifacts, 'visuals', 'jobs.json'), 'utf8'));
    assert.equal(jobs.jobs[scene.id].status, 'awaiting_manual');
    assert.equal(jobs.jobs[scene.id].attempts, 1, 'the prior completed attempt is preserved without adding a new attempt');
  } finally { await f.cleanup(); }
});
