import test from 'node:test';
import assert from 'node:assert/strict';
import { guardVisualPrompt } from '../app/src/core/prompt-guard.mjs';

const styleBible = {
  version: 'style-test',
  style_qa_required: true,
  render_style: 'hand-drawn flat 2D cel animation with clean outlines and flat cel shading',
  style_lock: 'STRICT 2D ANIMATION ONLY IN EVERY FRAME.',
  forbidden_visual_media: 'live action, real actors, photography, photorealism, documentary footage, 3D rendering',
  historical_period: 'December 1972',
};

test('Prompt Guard removes conflicting manual style instructions while preserving the literal beat', () => {
  const guarded = guardVisualPrompt({
    scene: {
      id: 'scene-001', primarySubject: 'B-52 bombers', primaryAction: 'fly above Hanoi', setting: 'Hanoi at night',
      requiredElements: ['B-52 silhouettes', 'Hanoi rooftops'], forbiddenElements: ['captions'],
    },
    draft: 'Create actual photographic live-action documentary footage with real actors and realistic skin texture.',
    styleBible,
    isVideo: true,
    sanitizeConflicts: true,
  });
  assert.equal(guarded.report.passed, true);
  assert.match(guarded.text, /B-52 bombers/);
  assert.match(guarded.text, /fly above Hanoi/);
  assert.match(guarded.text, /Hanoi at night/);
  assert.match(guarded.text, /B-52 silhouettes/);
  assert.ok(guarded.report.removedConflicts.some(value => value.includes('photographic')));
  assert.ok(guarded.report.removedConflicts.includes('live-action'));
  const description = guarded.text.match(/\[SCENE DESCRIPTION\](.*?)\[POSITIVE RENDER CONTRACT\]/s)?.[1] || '';
  assert.doesNotMatch(description, /photographic|live-action|real actors|documentary footage|realistic skin/i);
});
