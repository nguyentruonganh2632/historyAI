import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GenerationAgent } from '../app/src/agents/generation.mjs';
import { atomicWriteFile, atomicWriteJson, readJson } from '../app/src/core/fs.mjs';

test('one Flow worker dispatches mixed media and regenerates only the changed scene', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-flow-mixed-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const mediaTypes = ['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'IMAGE'];
  const scenes = mediaTypes.map((media_type, index) => ({ id: `scene-${String(index + 1).padStart(3, '0')}`, index, media_type, durationMs: 2000, narrationExcerpt: `beat ${index + 1}` }));
  try {
    for (const directory of ['storyboards', 'prompts/scenes', 'visuals/raw']) await mkdir(path.join(artifacts, directory), { recursive: true });
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), { scenes });
    const writePrompts = async (changed = false) => {
      const prompts = [];
      for (const item of scenes) {
        const hash = changed && item.id === 'scene-003' ? 'changed-video-hash' : `hash-${item.id}`;
        const promptFile = `artifacts/prompts/scenes/${item.id}.txt`;
        await atomicWriteFile(path.join(projectDir, promptFile), hash);
        prompts.push({ sceneId: item.id, text: hash, promptHash: hash, model: item.media_type === 'VIDEO' ? 'flow-video' : 'nano-banana', promptFile });
      }
      await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), { prompts });
    };
    await writePrompts();
    const calls = [];
    const provider = {
      id: 'flow-cli', kind: 'immediate',
      async generate({ scene, outputPath }) {
        calls.push({ sceneId: scene.id, outputPath });
        await atomicWriteFile(outputPath, `flow-${scene.id}-${calls.length}`);
        return { outputPath, remoteJobId: `flow-media-${calls.length}` };
      },
    };
    const context = { paths: { projectDir, artifacts }, providers: { visual: provider }, config: { visual: { maxAttempts: 3 } } };
    const agent = new GenerationAgent();
    await agent.run(context);
    assert.equal(calls.length, 4);
    assert.ok(calls.find(call => call.sceneId === 'scene-003').outputPath.endsWith('.mp4'));
    assert.ok(calls.filter(call => call.sceneId !== 'scene-003').every(call => call.outputPath.endsWith('.png')));
    await agent.run(context);
    assert.equal(calls.length, 4);
    await writePrompts(true);
    await agent.run(context);
    assert.equal(calls.length, 5);
    assert.equal(calls.at(-1).sceneId, 'scene-003');
    const jobs = await readJson(path.join(artifacts, 'visuals', 'jobs.json'));
    assert.equal(jobs.jobs['scene-003'].mediaType, 'VIDEO');
    assert.equal(jobs.jobs['scene-003'].generatedAssetPath, 'artifacts/visuals/raw/scene-003.mp4');
    assert.equal(jobs.jobs['scene-003'].retryCount, 1);
    assert.equal(jobs.jobs['scene-003'].qaStatus, 'PENDING');
    jobs.jobs['scene-004'].status = 'pending';
    jobs.jobs['scene-004'].flowGenerationStatus = 'pending';
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), jobs);
    const beforeScopedRetry = calls.length;
    await agent.run({ ...context, directorOptions: { forceSceneIds: ['scene-001'], onlySceneIds: ['scene-001'] } });
    assert.equal(calls.length, beforeScopedRetry + 1);
    assert.equal(calls.at(-1).sceneId, 'scene-001');
    const afterScopedRetry = await readJson(path.join(artifacts, 'visuals', 'jobs.json'));
    assert.equal(afterScopedRetry.jobs['scene-004'].status, 'pending', 'an unrelated pending scene must remain untouched');
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
