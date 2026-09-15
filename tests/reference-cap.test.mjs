import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SCENE_REFERENCES,
  matchSceneReferences,
  referencesForScene,
} from '../app/src/core/reference-manager.mjs';

function image(id, entity_type, entity_id, aliases = []) {
  return { id, entity_type, entity_id, aliases, description: '', visual_constraints: '', prompt_fragment: '' };
}

const SCENE = {
  narration: 'The commander rides past the citadel toward the river.',
  visual_subject: 'commander',
  primarySubject: 'commander',
  location: 'citadel',
  setting: 'river bank',
};

test('scene references keep the author manifest order and drop only the overflow', () => {
  const images = [
    image('r1', 'CHARACTER', 'commander'),
    image('r2', 'LOCATION', 'citadel'),
    image('r3', 'LOCATION', 'river'),
    image('r4', 'STYLE', 'house style'),
    image('r5', 'CHARACTER', 'officer'),
    image('r6', 'VEHICLE', 'ship'),
    image('r7', 'OBJECT', 'banner'),
    image('r8', 'ARMY', 'cavalry'),
    image('r9', 'ARCHITECTURE', 'gate'),
  ];
  // r1/r2/r3 match by name, r4 is STYLE and always attaches: 4 wanted, none over the cap.
  assert.equal(matchSceneReferences(SCENE, images).length, 4);
  assert.deepEqual(referencesForScene(SCENE, images).map(i => i.id), ['r1', 'r2', 'r3', 'r4']);

  // Narrow the cap and confirm the tail is dropped, not the head.
  assert.deepEqual(referencesForScene(SCENE, images, { maxReferences: 2 }).map(i => i.id), ['r1', 'r2']);
});

test('every STYLE reference would exceed the host cap without the limit', () => {
  const images = [
    ...Array.from({ length: 9 }, (_, index) => image(`s${index}`, 'STYLE', `style ${index}`)),
    image('c1', 'CHARACTER', 'commander'),
  ];
  // This is the regression the cap exists for: 9 STYLE images all attach to every scene because
  // the match rule is unconditional, so a scene that names one character wanted 10 references.
  assert.equal(matchSceneReferences(SCENE, images).length, 10);
  assert.equal(referencesForScene(SCENE, images).length, MAX_SCENE_REFERENCES);
  assert.equal(MAX_SCENE_REFERENCES, 7);
});

test('the cap falls back to the safe default for absent, zero, or malformed configuration', () => {
  const images = Array.from({ length: 10 }, (_, index) => image(`s${index}`, 'STYLE', `style ${index}`));
  for (const maxReferences of [undefined, null, 0, -1, Number.NaN, 'abc', {}]) {
    assert.equal(referencesForScene(SCENE, images, { maxReferences }).length, MAX_SCENE_REFERENCES,
      `maxReferences=${String(maxReferences)} must fall back to ${MAX_SCENE_REFERENCES}`);
  }
  // A numeric string is honoured because JSON config may carry the value as text.
  assert.equal(referencesForScene(SCENE, images, { maxReferences: '3' }).length, 3);
});

test('a manual reference override is capped too', () => {
  const images = Array.from({ length: 9 }, (_, index) => image(`m${index}`, 'CHARACTER', `person ${index}`));
  const scene = { ...SCENE, manual_reference_override: true, reference_selection: images.map(i => i.id) };
  assert.equal(matchSceneReferences(scene, images).length, 9);
  assert.equal(referencesForScene(scene, images).length, MAX_SCENE_REFERENCES);
});
