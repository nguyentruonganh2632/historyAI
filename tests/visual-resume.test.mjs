import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GenerationAgent } from '../app/src/agents/generation.mjs';
import { atomicWriteFile, atomicWriteJson } from '../app/src/core/fs.mjs';

test('visual resume reuses matching jobs but regenerates a changed prompt', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-visual-resume-'));
  try {
    const artifacts = path.join(projectDir, 'artifacts');
    for (const directory of ['storyboards', 'prompts/scenes', 'visuals/raw']) {
      await mkdir(path.join(artifacts, directory), { recursive: true });
    }
    const scene = { id: 'scene-001', index: 0, narrationExcerpt: 'A documented historical scene.' };
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), { scenes: [scene] });
    await atomicWriteFile(path.join(artifacts, 'prompts', 'scenes', 'scene-001.txt'), 'first prompt');
    const writePrompts = (promptHash) => atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), {
      prompts: [{ sceneId: scene.id, text: promptHash, promptHash, promptFile: 'artifacts/prompts/scenes/scene-001.txt' }],
    });
    await writePrompts('hash-one');
    let calls = 0;
    const provider = {
      id: 'counting-provider',
      kind: 'immediate',
      async generate({ outputPath }) {
        calls += 1;
        await atomicWriteFile(outputPath, `image-${calls}`);
        return { outputPath, remoteJobId: `media-${calls}` };
      },
    };
    const context = {
      paths: { projectDir, artifacts },
      providers: { visual: provider },
      config: { visual: { maxAttempts: 2 } },
    };
    const agent = new GenerationAgent();
    await agent.run(context);
    await agent.run(context);
    assert.equal(calls, 1, 'unchanged prompt should reuse the completed scene');
    await writePrompts('hash-two');
    await agent.run(context);
    assert.equal(calls, 2, 'changed prompt should regenerate despite an existing raw file');
    await agent.run({ ...context, directorOptions: { forceVisuals: true } });
    assert.equal(calls, 3, 'explicit force should regenerate even with the same prompt hash');
    const jobs = JSON.parse(await readFile(path.join(artifacts, 'visuals', 'jobs.json'), 'utf8'));
    assert.deepEqual(jobs.jobs['scene-001'].remoteJobHistory, ['media-1', 'media-2']);
    assert.equal(jobs.jobs['scene-001'].remoteJobId, 'media-3');
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
