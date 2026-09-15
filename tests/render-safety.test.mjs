import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RenderAgent } from '../app/src/agents/render.mjs';
import { atomicWriteFile, atomicWriteJson, ensureDir, exists } from '../app/src/core/fs.mjs';

test('a failed render preserves the last validated video', { timeout: 30_000 }, async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-render-safety-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const output = path.join(projectDir, 'output');
  const finalPath = path.join(output, 'test.mp4');
  try {
    await ensureDir(output);
    await atomicWriteFile(finalPath, 'last-known-good');
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), {
      audioDurationMs: 1000,
      scenes: [{ id: 'scene-001', startMs: 0, endMs: 1000, durationMs: 1000 }],
    });
    await atomicWriteFile(path.join(artifacts, 'subtitles', 'narration.srt'), '1\n00:00:00,000 --> 00:00:01,000\nTest\n');

    const context = {
      paths: { projectDir, artifacts, output },
      config: {
        language: 'en-US',
        render: { width: 640, height: 360, fps: 24, videoCodec: 'libx264', audioCodec: 'aac', preset: 'ultrafast', crf: 28 },
      },
    };
    await assert.rejects(() => new RenderAgent().run(context), { code: 'TIMELINE_QA_FAILED' });
    assert.equal((await readFile(finalPath, 'utf8')), 'last-known-good');
    assert.equal(await exists(path.join(output, 'test.candidate.mp4')), false);
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
