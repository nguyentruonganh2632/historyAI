import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyVisualVariety } from '../app/src/core/visual-variety.mjs';
import { applyBudgetPlan } from '../app/src/core/budget-manager.mjs';
import { VisualDirectorAgent } from '../app/src/agents/visual-director.mjs';
import { PromptingAgent } from '../app/src/agents/prompting.mjs';
import { atomicWriteJson, readJson } from '../app/src/core/fs.mjs';

function plannedScene(index, overrides = {}) {
  return {
    id: `scene-${String(index + 1).padStart(3, '0')}`, index, durationMs: 3500,
    narration: `Commander explains event ${index + 1}.`, visual_subject: 'the same commander', primarySubject: 'the same commander', primaryAction: 'addresses the officers',
    setting: 'fort courtyard', location: 'fort courtyard', media_type: 'IMAGE_MOTION', motion_score: 25, importance_score: 45,
    shot_type: 'medium environmental portrait', camera_direction: 'centered restrained composition', suggested_motion: 'slow_zoom_in', motion: 'slow_zoom_in',
    focus_target: 'the commander', manual_override: false, manual_media_override: false, locked: false, ...overrides,
  };
}

test('variety controller breaks long portrait/shot runs without replacing the narrated subject', () => {
  const scenes = Array.from({ length: 6 }, (_, index) => plannedScene(index));
  applyVisualVariety(scenes);
  assert.ok(scenes.every(scene => scene.visual_subject === 'the same commander'));
  for (let index = 2; index < scenes.length; index += 1) {
    assert.notDeepEqual(scenes.slice(index - 2, index + 1).map(scene => scene.visual_category), ['PORTRAIT', 'PORTRAIT', 'PORTRAIT']);
    assert.ok(new Set(scenes.slice(index - 2, index + 1).map(scene => scene.shot_type)).size > 1);
  }
  assert.ok(scenes.some(scene => scene.repetition_score > 0));
});

test('budget profiles reserve video for important motion while manual and locked choices win', () => {
  const source = Array.from({ length: 10 }, (_, index) => plannedScene(index, index < 6 ? { narration: `Troops charge in decisive battle ${index}.`, motion_score: 88 - index, importance_score: 92 - index } : {}));
  const economy = applyBudgetPlan(structuredClone(source), { profile: 'ECONOMY' });
  const balanced = applyBudgetPlan(structuredClone(source), { profile: 'BALANCED' });
  const cinematic = applyBudgetPlan(structuredClone(source), { profile: 'CINEMATIC' });
  assert.ok(economy.report.counts.VIDEO < balanced.report.counts.VIDEO);
  assert.ok(balanced.report.counts.VIDEO < cinematic.report.counts.VIDEO);
  assert.ok(balanced.scenes.filter(scene => scene.media_type === 'VIDEO').every(scene => scene.motion_score >= 76 && scene.importance_score >= 80));
  const protectedScenes = structuredClone(source);
  protectedScenes[8].media_type = 'VIDEO'; protectedScenes[8].manual_media_override = true;
  protectedScenes[9].media_type = 'VIDEO'; protectedScenes[9].locked = true;
  const constrained = applyBudgetPlan(protectedScenes, { profile: 'ECONOMY', maxVideoScenes: 0, maxVideoSeconds: 0, maxFlowCredits: 1 });
  assert.equal(constrained.scenes[8].media_type, 'VIDEO');
  assert.equal(constrained.scenes[9].media_type, 'VIDEO');
  assert.ok(constrained.report.warnings.length >= 1);
});

test('all Flow prompts share one Style Bible and recurring entities receive canonical references', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-style-bible-'));
  const paths = { projectDir, input: path.join(projectDir, 'input'), artifacts: path.join(projectDir, 'artifacts') };
  try {
    await mkdir(paths.input, { recursive: true });
    await atomicWriteJson(path.join(paths.input, 'reference-images.json'), { schemaVersion: 1, images: [
      { id: 'ref-11111111', filename: 'style.webp', originalName: 'style.webp', role: 'style-and-character', sha256: 'a', path: 'input/references/style.webp', entity_type: 'STYLE' },
      { id: 'ref-22222222', filename: 'ngo.webp', originalName: 'ngo.webp', role: 'style-and-character', sha256: 'b', path: 'input/references/ngo.webp', entity_type: 'CHARACTER', entity_id: 'ngo_quyen', description: 'consistent armor and face' },
    ] });
    await atomicWriteJson(path.join(paths.artifacts, 'beats', 'semantic-beats.json'), { audioDurationMs: 7000, timingSource: 'test', beats: [
      { startWord: 0, endWord: 5, startMs: 0, endMs: 3500, narration: 'Ngô Quyền đứng trước các tướng lĩnh.', boundaryReason: 'sentence-end' },
      { startWord: 6, endWord: 12, startMs: 3500, endMs: 7000, narration: 'Đoàn thuyền tiến vào cửa sông.', boundaryReason: 'sentence-end' },
    ] });
    const project = { metadata: { visualStyle: '2d-animation', era: 'Vietnam, 938', location: 'Bạch Đằng' } };
    const config = { timing: {}, visual: { model: 'nano-banana', videoModel: 'flow-video' }, budget: { profile: 'BALANCED' } };
    await new VisualDirectorAgent().run({ paths, project, config });
    await new PromptingAgent().run({ paths, project, config, providers: { ai: { async json() { return {
      text: `ACTUAL PHOTOGRAPHIC SCENE with real actors and documentary footage. ${'This deliberately unsafe rewrite must never reach Flow. '.repeat(8)}`,
      acceptanceCriteria: ['subject is visible', 'action is visible', 'setting is visible'],
    }; } } } });
    const promptManifest = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));
    const sceneManifest = await readJson(path.join(paths.artifacts, 'scenes', 'scene-manifest.json'));
    assert.ok(promptManifest.styleBible.version);
    assert.equal(promptManifest.styleBible.style_qa_required, true);
    assert.match(promptManifest.styleBible.style_lock, /STRICT 2D ANIMATION ONLY/);
    assert.match(promptManifest.styleBible.forbidden_visual_media, /live action/);
    assert.ok(promptManifest.prompts.every(prompt => prompt.text.includes(`[PROJECT STYLE · ${promptManifest.styleBible.version}]`)));
    assert.ok(promptManifest.prompts.every(prompt => prompt.text.indexOf('STRICT 2D ANIMATION ONLY') < prompt.text.indexOf('[SCENE]')));
    assert.ok(promptManifest.prompts.every(prompt => prompt.text.lastIndexOf('STRICT 2D ANIMATION ONLY') > prompt.text.indexOf('[SCENE]')));
    assert.ok(promptManifest.prompts.every(prompt => !prompt.text.includes('documentary video shot')));
    assert.ok(promptManifest.prompts.every(prompt => !prompt.text.includes('Use natural materials')));
    assert.ok(promptManifest.prompts.every(prompt => !prompt.text.includes('ACTUAL PHOTOGRAPHIC SCENE')));
    assert.ok(promptManifest.prompts.every(prompt => prompt.text.includes('[PROMPT GUARD 1.0.0 · STRICT]')));
    assert.ok(promptManifest.prompts.every(prompt => prompt.promptGuard?.passed === true));
    assert.ok(promptManifest.prompts.every(prompt => prompt.promptGuard?.mode === 'STRICT_STYLE_AND_SEMANTIC'));
    assert.ok(promptManifest.prompts.every(prompt => prompt.promptGuard?.removedConflicts.length === 0));
    assert.ok(promptManifest.prompts.every(prompt => !prompt.text.includes('FORBIDDEN VISUAL MEDIA: hand-drawn flat 2D')));
    assert.ok(promptManifest.prompts.every(prompt => prompt.acceptanceCriteria.some(criterion => criterion.includes('required visual medium'))));
    assert.deepEqual(promptManifest.prompts[0].referenceImageIds.sort(), ['ref-11111111', 'ref-22222222']);
    assert.deepEqual(promptManifest.prompts[1].referenceImageIds, ['ref-11111111']);
    assert.ok(sceneManifest.scenes.every(scene => scene.style_bible_version === promptManifest.styleBible.version));
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('prompting records which scenes wanted more references than Flow accepts', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-reference-overflow-'));
  const paths = { projectDir, input: path.join(projectDir, 'input'), artifacts: path.join(projectDir, 'artifacts') };
  try {
    await mkdir(paths.input, { recursive: true });
    // Nine STYLE images attach to every scene unconditionally, so any scene is over the ceiling.
    await atomicWriteJson(path.join(paths.input, 'reference-images.json'), { schemaVersion: 1, images: Array.from({ length: 9 }, (_, index) => ({
      id: `ref-${String(index + 1).repeat(8)}`, filename: `style-${index}.webp`, originalName: `style-${index}.webp`,
      role: 'style-and-character', sha256: String(index), path: `input/references/style-${index}.webp`, entity_type: 'STYLE',
    })) });
    await atomicWriteJson(path.join(paths.artifacts, 'beats', 'semantic-beats.json'), { audioDurationMs: 3500, timingSource: 'test', beats: [
      { startWord: 0, endWord: 5, startMs: 0, endMs: 3500, narration: 'Ngô Quyền đứng trước các tướng lĩnh.', boundaryReason: 'sentence-end' },
    ] });
    const project = { metadata: { visualStyle: 'cinematic-documentary', era: 'Vietnam, 938', location: 'Bạch Đằng' } };
    const config = { timing: {}, visual: { model: 'nano-banana', videoModel: 'flow-video' }, budget: { profile: 'BALANCED' } };
    await new VisualDirectorAgent().run({ paths, project, config });
    await new PromptingAgent().run({ paths, project, config, providers: {} });

    const promptManifest = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));
    assert.equal(promptManifest.maxSceneReferences, 7);
    assert.equal(promptManifest.referenceOverflow.length, 1);
    const [overflow] = promptManifest.referenceOverflow;
    assert.equal(overflow.sceneId, promptManifest.prompts[0].sceneId);
    assert.equal(overflow.matched, 9, 'every STYLE image matched');
    assert.equal(overflow.attached, 7, 'only the host ceiling is attached');
    assert.equal(promptManifest.prompts[0].referenceImageIds.length, 7);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('visual and prompt agents fall back safely when AI keeps returning the wrong structure', async () => {  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-ai-shape-fallback-'));
  const paths = { projectDir, input: path.join(projectDir, 'input'), artifacts: path.join(projectDir, 'artifacts') };
  try {
    await mkdir(paths.input, { recursive: true });
    await atomicWriteJson(path.join(paths.input, 'reference-images.json'), { schemaVersion: 1, images: [] });
    await atomicWriteJson(path.join(paths.artifacts, 'beats', 'semantic-beats.json'), { audioDurationMs: 12000, timingSource: 'test', beats: [
      { startWord: 0, endWord: 7, startMs: 0, endMs: 6000, narration: 'Đội quân tiến qua cổng thành trong buổi sớm.', boundaryReason: 'sentence-end' },
      { startWord: 8, endWord: 15, startMs: 6000, endMs: 12000, narration: 'Nhà vua quan sát bản đồ trong điện chính.', boundaryReason: 'sentence-end' },
    ] });
    await atomicWriteJson(path.join(paths.artifacts, 'research', 'research.json'), { claims: [], sources: [], directorPlan: null });
    const error = Object.assign(new Error('invalid shape'), { code: 'AI_INVALID_OUTPUT', retryable: true });
    const ai = { async json() { throw error; } };
    const project = { metadata: { visualStyle: '2d-animation', era: 'thế kỷ X', location: 'Hoa Lư' } };
    const config = { timing: {}, visual: { model: 'nano-banana', videoModel: 'flow-video' }, budget: { profile: 'BALANCED' } };
    await new VisualDirectorAgent().run({ paths, project, config, providers: { ai } });
    let manifest = await readJson(path.join(paths.artifacts, 'scenes', 'scene-manifest.json'));
    assert.ok(manifest.scenes.some(scene => scene.ai_design_fallback?.code === 'AI_INVALID_OUTPUT'));
    assert.ok(manifest.scenes.filter(scene => scene.opening_video).every(scene => scene.media_type === 'VIDEO'));
    await new PromptingAgent().run({ paths, project, config, providers: { ai } });
    const prompts = await readJson(path.join(paths.artifacts, 'prompts', 'prompts.json'));
    assert.ok(prompts.prompts.every(prompt => prompt.promptGuard?.passed === true));
    manifest = await readJson(path.join(paths.artifacts, 'scenes', 'scene-manifest.json'));
    assert.ok(manifest.scenes.every(scene => scene.prompt));
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});
