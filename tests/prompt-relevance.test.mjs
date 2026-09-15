import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { PromptingAgent } from '../app/src/agents/prompting.mjs';
import { QaAgent } from '../app/src/agents/qa.mjs';
import { atomicWriteFile, atomicWriteJson, ensureDir, readJson } from '../app/src/core/fs.mjs';

test('prompt worker requires one literal visible beat and records review criteria', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-prompt-relevance-'));
  const artifacts = path.join(projectDir, 'artifacts');
  let instruction = '';
  try {
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), {
      scenes: [{
        id: 'scene-001', narrationExcerpt: 'The teacher points to the word apple.', surroundingNarration: 'The teacher points to the word apple.',
        primarySubject: 'an English teacher', primaryAction: 'points to an illustrated apple', setting: 'a classroom', era: 'present day', location: 'classroom',
        visualIntent: 'Teacher demonstrates the word apple', requiredElements: ['teacher', 'illustrated apple'], forbiddenElements: ['unrelated landscape'],
        shot: { framing: 'medium shot', lens: '50mm', movement: 'static' }, continuity: { palette: 'bright educational animation' },
      }],
    });
    const context = {
      project: { title: 'English lesson' }, paths: { projectDir, artifacts, input: path.join(projectDir, 'input') },
      config: { visual: { model: 'nano-banana' } },
      providers: { ai: { async json(task) { instruction = task; return { text: 'An English teacher clearly points at an illustrated apple in a bright classroom, medium shot, educational animation, sixteen by nine composition, with no unrelated scenery or captions.', acceptanceCriteria: ['teacher is visible', 'teacher points to an apple', 'setting is a classroom'] }; } } },
    };
    await new PromptingAgent().run(context);
    const manifest = await readJson(path.join(artifacts, 'prompts', 'prompts.json'));
    assert.match(instruction, /generic landscape/);
    assert.deepEqual(manifest.prompts[0].acceptanceCriteria, ['teacher is visible', 'teacher points to an apple', 'setting is a classroom']);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('vision QA rejects a merely on-topic image and regenerates with its correction', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-semantic-qa-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const rawPath = path.join(artifacts, 'visuals', 'raw', 'scene-001.png');
  let reviews = 0;
  let correctionText = '';
  try {
    await ensureDir(path.dirname(rawPath));
    await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#527aa0' } }).png().toFile(rawPath);
    const scene = { id: 'scene-001', narrationExcerpt: 'A teacher points to an apple.' };
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), { scenes: [scene] });
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), { prompts: [{ sceneId: scene.id, text: 'teacher and apple', acceptanceCriteria: ['teacher points to apple'], promptHash: 'b'.repeat(64), promptFile: 'artifacts/prompts/scenes/scene-001.txt' }] });
    await atomicWriteFile(path.join(artifacts, 'prompts', 'scenes', 'scene-001.txt'), 'teacher and apple');
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), { provider: 'test-visual', jobs: { [scene.id]: { attempts: 1, status: 'succeeded' } } });
    const context = {
      paths: { projectDir, artifacts },
      config: { ai: { semanticQa: true }, visual: { maxAttempts: 3 }, qa: { minimumWidth: 1, minimumHeight: 1, aspectTolerance: 0.03, minimumChannelDeviation: 0, minimumRelevanceScore: 80, minimumHistoricalScore: 70 } },
      providers: {
        ai: { settings: { visionModel: 'test-vision' }, async json() { reviews += 1; return reviews === 1
          ? { relevanceScore: 30, historicalPlausibilityScore: 90, continuityScore: 90, missingCriteria: ['teacher points to apple'], defects: ['image is only a classroom'], uncertainties: [], unwantedTextOrWatermark: false, correctionPrompt: 'Show the teacher finger touching the illustrated apple.' }
          : { relevanceScore: 95, historicalPlausibilityScore: 90, continuityScore: 90, missingCriteria: [], defects: [], uncertainties: [], unwantedTextOrWatermark: false, correctionPrompt: '' }; } },
        visual: { id: 'test-visual', kind: 'immediate', async generate({ prompt, outputPath }) { correctionText = await readFile(prompt.promptFile, 'utf8'); await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#a05252' } }).png().toFile(outputPath); } },
      },
    };
    await new QaAgent().run(context);
    assert.equal(reviews, 2);
    assert.match(correctionText, /teacher finger touching/);
    const report = await readJson(path.join(artifacts, 'qa', 'visual-qa.json'));
    assert.equal(report.contentVerified, true);
    assert.equal(report.results[0].qaRegenerationsThisRun, 1);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('vision QA rejects a scene that breaks continuity with the previous one and regenerates it', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-continuity-qa-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const rawPath = path.join(artifacts, 'visuals', 'raw', 'scene-001.png');
  let reviews = 0;
  let correctionText = '';
  try {
    await ensureDir(path.dirname(rawPath));
    await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#527aa0' } }).png().toFile(rawPath);
    const scene = { id: 'scene-001', narrationExcerpt: 'The commander crosses the river at dawn.' };
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), { scenes: [scene] });
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), { prompts: [{ sceneId: scene.id, text: 'commander crossing river', acceptanceCriteria: ['commander keeps the same uniform'], promptHash: 'a'.repeat(64), promptFile: 'artifacts/prompts/scenes/scene-001.txt' }] });
    await atomicWriteFile(path.join(artifacts, 'prompts', 'scenes', 'scene-001.txt'), 'commander crossing river');
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), { provider: 'test-visual', jobs: { [scene.id]: { attempts: 1, status: 'succeeded' } } });
    const context = {
      paths: { projectDir, artifacts },
      config: { ai: { semanticQa: true }, visual: { maxAttempts: 3 }, qa: { minimumWidth: 1, minimumHeight: 1, aspectTolerance: 0.03, minimumChannelDeviation: 0, minimumRelevanceScore: 80, minimumHistoricalScore: 70, minimumContinuityScore: 70 } },
      providers: {
        // Every other score is excellent and `defects` is deliberately empty: continuityScore alone
        // must drive the rejection. A run that ignores continuityScore would pass this scene on
        // review 1, so this test fails against the pre-fix agent.
        ai: { settings: { visionModel: 'test-vision' }, async json() { reviews += 1; return reviews === 1
          ? { relevanceScore: 95, historicalPlausibilityScore: 90, continuityScore: 25, missingCriteria: [], defects: [], uncertainties: [], unwantedTextOrWatermark: false, correctionPrompt: 'Restore the dark blue uniform and the same river bank as the previous scene.' }
          : { relevanceScore: 95, historicalPlausibilityScore: 90, continuityScore: 92, missingCriteria: [], defects: [], uncertainties: [], unwantedTextOrWatermark: false, correctionPrompt: '' }; } },
        visual: { id: 'test-visual', kind: 'immediate', async generate({ prompt, outputPath }) { correctionText = await readFile(prompt.promptFile, 'utf8'); await sharp({ create: { width: 1280, height: 720, channels: 3, background: '#2c4a66' } }).png().toFile(outputPath); } },
      },
    };
    await new QaAgent().run(context);
    assert.equal(reviews, 2, 'a continuity break alone must trigger a regeneration');
    assert.match(correctionText, /dark blue uniform/);
    const report = await readJson(path.join(artifacts, 'qa', 'visual-qa.json'));
    assert.equal(report.results[0].qaRegenerationsThisRun, 1);
    assert.equal(report.results[0].qa_status, 'PASS');
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('legacy strict illustrated prompts must pass Prompt Guard before QA can continue', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-strict-style-qa-'));
  const artifacts = path.join(projectDir, 'artifacts');
  try {
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), {
      scenes: [{ id: 'scene-001', narrationExcerpt: 'A drawn commander points toward the river.' }],
    });
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), {
      styleBible: { visual_style: '2d-animation', style_qa_required: true },
      prompts: [{ sceneId: 'scene-001', text: 'strict 2D animation', promptHash: 'c'.repeat(64) }],
    });
    await assert.rejects(
      () => new QaAgent().run({ paths: { projectDir, artifacts }, config: {}, providers: { ai: { settings: {} } } }),
      error => error?.code === 'PROMPT_GUARD_REQUIRED' && /Viết câu lệnh tạo hình/.test(error?.action || ''),
    );
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('Prompt Guard lets strict illustrated media pass structural QA without a vision model', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-prompt-guard-qa-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const rawPath = path.join(artifacts, 'visuals', 'raw', 'scene-001.png');
  try {
    await ensureDir(path.dirname(rawPath));
    const svg = Buffer.from('<svg width="1280" height="720" xmlns="http://www.w3.org/2000/svg"><rect width="1280" height="720" fill="#284b64"/><path d="M80 620L450 160L820 620Z" fill="#e1b866"/></svg>');
    await sharp(svg).png().toFile(rawPath);
    const scene = { id: 'scene-001', narrationExcerpt: 'A drawn commander points toward the river.' };
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), { scenes: [scene] });
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), {
      styleBible: { visual_style: '2d-animation', style_qa_required: true },
      prompts: [{ sceneId: scene.id, text: 'strict guarded 2D animation', promptHash: 'e'.repeat(64), promptGuard: { version: '1.0.0', passed: true, contractHash: 'f'.repeat(64) } }],
    });
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), { provider: 'test-visual', jobs: { 'scene-001': { status: 'succeeded', assetType: 'IMAGE', attempts: 1 } } });
    const context = {
      paths: { projectDir, artifacts },
      config: { ai: { semanticQa: false }, visual: { maxAttempts: 3 }, qa: { minimumWidth: 1, minimumHeight: 1, aspectTolerance: 0.03, minimumChannelDeviation: 0 } },
      providers: { ai: { settings: {} }, visual: { id: 'test-visual', kind: 'immediate' } },
    };
    await new QaAgent().run(context);
    const report = await readJson(path.join(artifacts, 'qa', 'visual-qa.json'));
    assert.equal(report.passed, true);
    assert.equal(report.promptGuardVerified, true);
    assert.equal(report.contentVerified, false);
    assert.equal(report.results[0].qa_status, 'WARN');
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('manual review can replace vision AI after the user explicitly approves every scene', async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-manual-style-qa-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const rawPath = path.join(artifacts, 'visuals', 'raw', 'scene-001.png');
  try {
    await ensureDir(path.dirname(rawPath));
    const svg = Buffer.from('<svg width="1280" height="720" xmlns="http://www.w3.org/2000/svg"><rect width="1280" height="720" fill="#315a7d"/><circle cx="420" cy="300" r="180" fill="#f0ca76"/></svg>');
    await sharp(svg).png().toFile(rawPath);
    const scene = { id: 'scene-001', narrationExcerpt: 'A drawn commander points to the river.', manual_qa_approved: true };
    await atomicWriteJson(path.join(artifacts, 'storyboards', 'storyboard.json'), { scenes: [scene] });
    await atomicWriteJson(path.join(artifacts, 'prompts', 'prompts.json'), {
      styleBible: { visual_style: '2d-animation', style_qa_required: true },
      prompts: [{ sceneId: 'scene-001', text: 'strict 2D animation', promptHash: 'd'.repeat(64), acceptanceCriteria: [] }],
    });
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), { provider: 'test-visual', jobs: { 'scene-001': { status: 'succeeded', assetType: 'IMAGE', attempts: 1 } } });
    const context = {
      paths: { projectDir, artifacts },
      config: { ai: { semanticQa: false }, visual: { maxAttempts: 3 }, qa: { manualReviewMode: true, minimumWidth: 1, minimumHeight: 1, aspectTolerance: 0.03, minimumChannelDeviation: 0 } },
      providers: { ai: { settings: {} }, visual: { id: 'test-visual', kind: 'immediate' } },
    };
    await new QaAgent().run(context);
    const report = await readJson(path.join(artifacts, 'qa', 'visual-qa.json'));
    assert.equal(report.passed, true);
    assert.equal(report.manualStyleVerified, true);
    assert.equal(report.contentVerified, false);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});
