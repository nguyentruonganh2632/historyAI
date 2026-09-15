import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PromptingAgent } from '../app/src/agents/prompting.mjs';
import { VisualDirectorAgent } from '../app/src/agents/visual-director.mjs';
import { atomicWriteJson, readJson } from '../app/src/core/fs.mjs';

// Build a real scene manifest through the visual director rather than hand-writing one: the scene
// validator is strict, and a hand-made manifest would test a shape the pipeline never produces.
async function scaffold(sceneCount) {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-prompt-checkpoint-'));
  const paths = { projectDir, input: path.join(projectDir, 'input'), artifacts: path.join(projectDir, 'artifacts') };
  await mkdir(paths.input, { recursive: true });
  await atomicWriteJson(path.join(paths.input, 'reference-images.json'), { schemaVersion: 1, images: [] });
  const beats = Array.from({ length: sceneCount }, (_, index) => ({
    startWord: index * 5, endWord: index * 5 + 4, startMs: index * 3500, endMs: (index + 1) * 3500,
    narration: `The commander explains event ${index + 1} to the officers.`, boundaryReason: 'sentence-end',
  }));
  await atomicWriteJson(path.join(paths.artifacts, 'beats', 'semantic-beats.json'), { audioDurationMs: sceneCount * 3500, timingSource: 'test', beats });
  const project = { metadata: { visualStyle: 'cinematic-documentary', era: 'Vietnam, 938', location: 'fort courtyard' } };
  const config = { timing: {}, visual: { model: 'nano-banana', videoModel: 'flow-video' }, budget: { profile: 'BALANCED' } };
  await new VisualDirectorAgent().run({ paths, project, config });
  // The director merges adjacent beats, so the scene count and ids are its decision, not the beat
  // count. Read them back rather than assuming a one-to-one mapping.
  const manifest = await readJson(path.join(paths.artifacts, 'scenes', 'scene-manifest.json'));
  return { projectDir, paths, project, config, sceneIds: manifest.scenes.map(scene => scene.id) };
}

// Counts every text-model call so a test can prove a resumed run does not repeat paid work.
function countingAi() {
  const state = { calls: 0 };
  return {
    state,
    provider: { ai: { async json() { state.calls += 1; return { text: `Deterministic prompt number ${state.calls}. ${'detail '.repeat(40)}`, acceptanceCriteria: ['subject is visible', 'action is visible', 'setting is visible'] }; } } },
  };
}

test('a crashed prompting run keeps the prompts it already paid for, and resumes without re-calling the model', async () => {
  const { projectDir, paths, project, config, sceneIds } = await scaffold(25);
  const total = sceneIds.length;
  try {
    // First run: the text model dies partway through, exactly like the terminated run that lost
    // the manifest of a 92-scene project. It dies inside the second batch of ten, so the first
    // checkpoint is complete and the second is not.
    let served = 0;
    const crashingProviders = { ai: { async json() {
      served += 1;
      if (served > 12) throw new Error('terminated');
      return { text: `Deterministic prompt number ${served}. ${'detail '.repeat(40)}`, acceptanceCriteria: ['subject is visible', 'action is visible', 'setting is visible'] };
    } } };
    await assert.rejects(() => new PromptingAgent().run({ paths, project, config, providers: crashingProviders }));

    // The checkpoint must already be on disk even though the stage never completed.
    const partial = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));
    assert.ok(partial, 'a checkpoint must exist after a crash');
    assert.equal(partial.prompts.length, 10, 'the first checkpoint holds the completed batch');
    assert.equal(Object.keys(partial.checkpoints).length, 10);

    // Second run: succeeds, and must not re-ask for the ten scenes already checkpointed.
    const second = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: second.provider });
    assert.equal(second.state.calls, total - 10, 'only the scenes not yet checkpointed may be re-generated');

    const final = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));
    assert.equal(final.prompts.length, total, 'every scene ends up in the manifest');
    assert.deepEqual(final.prompts.map(item => item.sceneId), sceneIds);
    // The resumed records are the ones the crashed run produced, not fresh duplicates.
    assert.equal(final.prompts[0].text, partial.prompts[0].text);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('a completed run reuses its own checkpoints instead of calling the model again', async () => {
  const { projectDir, paths, project, config, sceneIds } = await scaffold(8);
  try {
    const first = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: first.provider });
    assert.equal(first.state.calls, sceneIds.length);

    // Re-running the same stage over unchanged inputs must be free: the agent reuses the whole
    // checkpoint set rather than paying again for prompts it already has.
    const second = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: second.provider });
    assert.equal(second.state.calls, 0, 'an unchanged re-run must not call the text model');
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('a changed scene is regenerated while its neighbours stay cached', async () => {
  const { projectDir, paths, project, config, sceneIds } = await scaffold(8);
  try {
    const first = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: first.provider });
    const before = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));

    // Edit one scene's narration, which changes what its prompt must say.
    const manifestPath = path.join(paths.artifacts, 'scenes', 'scene-manifest.json');
    const manifest = await readJson(manifestPath);
    manifest.scenes[3].narration = 'The commander now rides along the riverbank at dusk.';
    manifest.scenes[3].narrationExcerpt = manifest.scenes[3].narration;
    manifest.scenes[3].primaryAction = 'rides along the riverbank';
    await atomicWriteJson(manifestPath, manifest);

    const second = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: second.provider });
    assert.equal(second.state.calls, 1, 'only the edited scene may be regenerated');

    const final = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));
    assert.equal(final.prompts.length, sceneIds.length);
    // The edited scene was rewritten; every other scene kept the prompt the first run produced.
    assert.notEqual(final.prompts[3].text, before.prompts[3].text);
    assert.match(final.prompts[3].text, /rides along the riverbank/);
    for (const index of [0, 1, 2, 4, 5]) assert.equal(final.prompts[index].text, before.prompts[index].text, `scene index ${index} must stay cached`);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('a checkpoint is discarded when its prompt file has been deleted', async () => {
  const { projectDir, paths, project, config, sceneIds } = await scaffold(4);
  try {
    const first = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: first.provider });

    // The manifest claims a prompt file that is no longer on disk. Trusting the checkpoint would
    // hand downstream stages a missing file, so the scene must be regenerated.
    const target = sceneIds[1];
    await rm(path.join(paths.artifacts, 'prompts', 'scenes', `${target}.txt`), { force: true });
    const second = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: second.provider });
    assert.equal(second.state.calls, 1, 'the scene with the missing prompt file must be regenerated');
    assert.ok(await readFile(path.join(paths.artifacts, 'prompts', 'scenes', `${target}.txt`), 'utf8'));
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('a stale worker version invalidates every checkpoint', async () => {
  const { projectDir, paths, project, config, sceneIds } = await scaffold(4);
  try {
    await new PromptingAgent().run({ paths, project, config, providers: countingAi().provider });
    const manifestPath = path.join(paths.artifacts, 'prompts', 'prompts.json');
    const manifest = await readJson(manifestPath);
    for (const entry of Object.values(manifest.checkpoints)) entry.workerVersion = '0.0.1-old';
    await atomicWriteJson(manifestPath, manifest);

    // A prompt produced by a different worker version may not match the current contract, so none
    // of it may be reused.
    const second = countingAi();
    await new PromptingAgent().run({ paths, project, config, providers: second.provider });
    assert.equal(second.state.calls, sceneIds.length);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});
