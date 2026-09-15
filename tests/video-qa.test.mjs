import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { QaAgent } from '../app/src/agents/qa.mjs';
import { atomicWriteFile, atomicWriteJson, exists, readJson, sha256File } from '../app/src/core/fs.mjs';
import { runFfmpeg } from '../app/src/media/ffmpeg.mjs';

test('Flow video QA preserves the original MP4 and records the complete per-scene media contract', { timeout: 60_000 }, async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-video-qa-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const raw = path.join(artifacts, 'visuals', 'raw', 'scene-001.mp4');
  try {
    for (const directory of ['scenes', 'prompts/scenes', 'visuals/raw', 'qa']) await mkdir(path.join(artifacts, directory), { recursive: true });
    const scene = {
      id: 'scene-001', index: 0, start: 0, end: 2, startMs: 0, endMs: 2000, durationMs: 2000,
      narration: 'The cavalry advances.', narrationExcerpt: 'The cavalry advances.', media_type: 'VIDEO',
      motion_score: 90, importance_score: 80, visual_subject: 'cavalry', focus_target: 'cavalry',
      suggested_motion: 'hold', prompt: 'Cavalry advances across the field.', asset_path: 'artifacts/visuals/raw/scene-001.mp4',
      qa_status: 'PENDING', scene_status: 'GENERATED',
    };
    await atomicWriteJson(path.join(artifacts, 'scenes', 'scene-manifest.json'), { schemaVersion: 1, audioDurationMs: 2000, scenes: [scene] });
    await atomicWriteFile(path.join(artifacts, 'prompts', 'scenes', 'scene-001.txt'), scene.prompt);
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), { prompts: [{ sceneId: scene.id, text: scene.prompt, promptHash: 'hash', promptFile: 'artifacts/prompts/scenes/scene-001.txt', acceptanceCriteria: ['Visible cavalry'] }] });
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), { schemaVersion: 2, provider: 'flow-browser', jobs: { 'scene-001': { sceneId: 'scene-001', status: 'succeeded', flowGenerationStatus: 'succeeded', mediaType: 'VIDEO', assetType: 'VIDEO', attempts: 1, retryCount: 1, qaStatus: 'PENDING' } } });
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=500', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', raw]);
    const context = { paths: { projectDir, artifacts }, providers: { visual: { id: 'flow-browser', kind: 'immediate' } }, config: { visual: { maxAttempts: 3 }, qa: { minimumWidth: 600, minimumHeight: 330, aspectTolerance: 0.03, minimumChannelDeviation: 3 } } };
    const result = await new QaAgent().run(context);
    const approved = path.join(artifacts, 'visuals', 'approved', 'scene-001.mp4');
    assert.equal(await exists(approved), true);
    assert.equal(await sha256File(approved), await sha256File(raw), 'QA copy must preserve the original Flow video');
    const canonical = await readJson(path.join(artifacts, 'scenes', 'scene-manifest.json'));
    assert.equal(canonical.scenes[0].media_type, 'VIDEO');
    assert.equal(canonical.scenes[0].generation_status, 'succeeded');
    assert.equal(canonical.scenes[0].asset_path, 'artifacts/visuals/raw/scene-001.mp4');
    assert.equal(canonical.scenes[0].qa_status, 'PASSED');
    assert.equal(canonical.scenes[0].scene_status, 'APPROVED');
    assert.ok(result.artifacts.some(artifact => artifact.id === 'visual.approved.scene-001' && artifact.mime === 'video/mp4'));
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
