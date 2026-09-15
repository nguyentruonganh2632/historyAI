import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { QaAgent } from '../app/src/agents/qa.mjs';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson } from '../app/src/core/fs.mjs';

test('QA regeneration budget persists across resumed runs', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-qa-resume-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const scene = {
    id: 'scene-001', index: 0, startMs: 0, endMs: 5000, durationMs: 5000,
    narrationExcerpt: 'A deliberately blank test frame.',
  };
  const rawPath = path.join(artifacts, 'visuals', 'raw', `${scene.id}.png`);
  let generationCalls = 0;
  try {
    await ensureDir(path.dirname(rawPath));
    await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#111111' } }).png().toFile(rawPath);
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), {
      audioDurationMs: 5000, scenes: [scene],
    });
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), {
      prompts: [{ sceneId: scene.id, promptHash: 'a'.repeat(64), promptFile: 'artifacts/prompts/scenes/scene-001.txt' }],
    });
    await atomicWriteFile(path.join(artifacts, 'prompts', 'scenes', 'scene-001.txt'), 'test prompt');
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), {
      provider: 'always-blank', jobs: { [scene.id]: { attempts: 1, status: 'succeeded' } },
    });

    const context = {
      paths: { projectDir, artifacts },
      config: {
        visual: { maxAttempts: 3 },
        qa: { minimumWidth: 1, minimumHeight: 1, aspectTolerance: 0.03, minimumChannelDeviation: 3 },
      },
      providers: {
        visual: {
          id: 'always-blank',
          kind: 'immediate',
          async generate({ outputPath }) {
            generationCalls += 1;
            await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#111111' } }).png().toFile(outputPath);
          },
        },
      },
    };

    await assert.rejects(() => new QaAgent().run(context), { code: 'VISUAL_QA_FAILED' });
    assert.equal(generationCalls, 2);
    await assert.rejects(() => new QaAgent().run(context), { code: 'VISUAL_QA_FAILED' });
    assert.equal(generationCalls, 2, 'resume must not reset the exhausted QA retry budget');
    const retryState = await readJson(path.join(artifacts, 'qa', 'retry-state.json'));
    assert.equal(retryState.scenes[scene.id].qaAttempts, 2);
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
