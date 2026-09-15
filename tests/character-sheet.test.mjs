import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { characterName, createCharacterSheet, installCharacterSheet } from '../app/src/core/character-sheet.mjs';
import { BlockedError, RetryableError, ValidationError } from '../app/src/core/errors.mjs';

function reply(code, stdout = '', stderr = '') {
  return { code, stdout: typeof stdout === 'string' ? stdout : JSON.stringify(stdout), stderr };
}

async function projectPaths() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-sheet-'));
  const input = path.join(root, 'input');
  await mkdir(input, { recursive: true });
  return { root, input, artifacts: path.join(root, 'artifacts'), projectDir: root };
}

const SHEET_OK = {
  entity_id: 'ent-42',
  name: 'Tran Hung Dao',
  image_paths: ['/tmp/face.png', '/tmp/body.png'],
  primary_media_ids: ['m1'],
  workflow_ids: ['w1'],
};

test('character name is collapsed and bounded', () => {
  assert.equal(characterName('  Tran   Hung \n Dao '), 'Tran Hung Dao');
  assert.equal(characterName(undefined), '');
  assert.equal(characterName('x'.repeat(200)).length, 80);
});

test('the create call carries the required flags and omits empty optional ones', async () => {
  let seen = null;
  await createCharacterSheet('D:\\HistoryAI', {
    projectId: 'proj-1', name: 'Tran  Hung Dao', facePrompt: ' a stern general ', run: async args => { seen = args; return reply(0, SHEET_OK); },
  });
  assert.deepEqual(seen, [
    'character', 'create', '--project', 'proj-1', '--name', 'Tran Hung Dao',
    '--face-prompt', 'a stern general', '--model', 'nano2', '--json',
  ]);

  await createCharacterSheet('D:\\HistoryAI', {
    projectId: 'proj-1', name: 'General', facePrompt: 'face', bodyPrompt: 'armour', personality: 'calm', voice: 'Charon', model: 'nanopro',
    run: async args => { seen = args; return reply(0, { entity_id: 'e', image_paths: [] }); },
  });
  assert.deepEqual(seen.slice(seen.indexOf('--body-prompt')), ['--body-prompt', 'armour', '--personality', 'calm', '--voice', 'Charon']);
  assert.equal(seen[seen.indexOf('--model') + 1], 'nanopro');
});

test('a sheet with no entity id is retryable, not a silent success', async () => {
  await assert.rejects(
    () => createCharacterSheet('D:\\HistoryAI', { projectId: 'p', name: 'X', facePrompt: 'f', run: async () => reply(0, { image_paths: ['/tmp/a.png'] }) }),
    error => error instanceof RetryableError && error.code === 'CHARACTER_SHEET_NO_ENTITY',
  );
});

test('gflow failures keep their typed cause instead of collapsing into one message', async () => {
  const cases = [
    [{ code: 8, stdout: '{"title":"No session for profile"}', stderr: '' }, 'GFLOW_AUTH_REQUIRED'],
    [{ code: 37, stdout: '{"detail":"insufficient credit"}', stderr: '' }, 'FLOW_QUOTA_LIMIT'],
    [{ code: 15, stdout: '', stderr: 'Browser session closed while waiting for media' }, 'GFLOW_BROWSER_CLOSED'],
  ];
  for (const [result, code] of cases) {
    await assert.rejects(
      () => createCharacterSheet('D:\\HistoryAI', { projectId: 'p', name: 'X', facePrompt: 'f', run: async () => result }),
      error => error.code === code,
      `exit ${result.code} must map to ${code}`,
    );
  }
  // Exit 15 closes the browser: it must never be read as "not logged in".
  await assert.rejects(
    () => createCharacterSheet('D:\\HistoryAI', { projectId: 'p', name: 'X', facePrompt: 'f', run: async () => ({ code: 15, stdout: '', stderr: 'Browser session closed' }) }),
    error => error instanceof RetryableError && error.code !== 'GFLOW_AUTH_REQUIRED',
  );
});

test('missing project or face prompt is blocked before gflow is spawned', async () => {
  let spawned = false;
  const run = async () => { spawned = true; return reply(0, SHEET_OK); };
  await assert.rejects(() => createCharacterSheet('D:\\HistoryAI', { name: 'X', facePrompt: 'f', run }), error => error instanceof BlockedError && error.code === 'GFLOW_PROJECT_REQUIRED');
  await assert.rejects(() => createCharacterSheet('D:\\HistoryAI', { projectId: 'p', name: 'X', run }), error => error instanceof BlockedError && error.code === 'CHARACTER_FACE_PROMPT_REQUIRED');
  await assert.rejects(() => createCharacterSheet('D:\\HistoryAI', { projectId: 'p', name: '   ', facePrompt: 'f', run }), error => error instanceof BlockedError && error.code === 'CHARACTER_NAME_REQUIRED');
  assert.equal(spawned, false, 'no credit may be spent on an invalid request');
});

test('installing a sheet writes reference entries the matcher will bind to the character', async () => {
  const paths = await projectPaths();
  const face = path.join(paths.root, 'face.png');
  const body = path.join(paths.root, 'body.png');
  await writeFile(face, 'face-bytes');
  await writeFile(body, 'body-bytes');

  const installed = await installCharacterSheet(paths, { entityId: 'ent-42', name: 'Tran Hung Dao', imagePaths: [face, body] }, { aliases: ['Tran Quoc Tuan'] });
  assert.equal(installed.length, 2);
  assert.equal(installed[0].entity_type, 'CHARACTER');
  assert.equal(installed[0].entity_id, 'Tran Hung Dao');
  assert.equal(installed[0].flow_entity_id, 'ent-42');
  assert.deepEqual(installed[0].aliases, ['Tran Quoc Tuan']);

  // The Studio deletes a reference by validating this exact shape; a derived id would break it.
  for (const entry of installed) assert.match(entry.id, /^ref-[a-f0-9]{8}$/, `id ${entry.id} must satisfy removeReferenceImage`);

  const manifest = JSON.parse(await readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));
  assert.equal(manifest.images.length, 2);
  for (const entry of manifest.images) {
    const copied = await readFile(path.join(paths.root, entry.path), 'utf8');
    assert.ok(copied === 'face-bytes' || copied === 'body-bytes', 'the image must be copied into the project');
  }

  const { referencesForScene } = await import('../app/src/core/reference-manager.mjs');
  const scene = { narration: 'Tran Hung Dao rallies the army at the river.', visual_subject: 'Tran Hung Dao', location: '', setting: '' };
  assert.equal(referencesForScene(scene, manifest.images).length, 2, 'both sheet images attach to a scene naming the character');
});

test('a sheet whose images all failed to download is retryable, and writes no manifest', async () => {
  const paths = await projectPaths();
  await assert.rejects(
    () => installCharacterSheet(paths, { entityId: 'e', name: 'X', imagePaths: [null, undefined] }),
    error => error instanceof RetryableError && error.code === 'CHARACTER_SHEET_NO_IMAGE',
  );
  await assert.rejects(() => readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));
});

test('a partially downloaded sheet installs the slots it has', async () => {
  const paths = await projectPaths();
  const face = path.join(paths.root, 'face.png');
  await writeFile(face, 'face-bytes');
  const installed = await installCharacterSheet(paths, { entityId: 'ent-7', name: 'General', imagePaths: [face, null] });
  assert.equal(installed.length, 1);
  assert.equal(installed[0].originalName, 'General face');
});

test('regenerating a character replaces its sheet instead of stacking a second copy', async () => {
  const paths = await projectPaths();
  const write = async (name, bytes) => { const file = path.join(paths.root, name); await writeFile(file, bytes); return file; };

  const first = await installCharacterSheet(paths, { entityId: 'ent-1', name: 'Tran Hung Dao', imagePaths: [await write('a.png', 'old-face'), await write('b.png', 'old-body')] });
  const second = await installCharacterSheet(paths, { entityId: 'ent-2', name: 'Tran Hung Dao', imagePaths: [await write('c.png', 'new-face'), await write('d.png', 'new-body')] });

  const manifest = JSON.parse(await readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));
  assert.equal(manifest.images.length, 2, 'the regenerated sheet must replace, not accumulate');
  assert.deepEqual(manifest.images.map(image => image.id), second.map(image => image.id));
  assert.equal(manifest.images[0].flow_entity_id, 'ent-2');
  for (const stale of first) await assert.rejects(() => readFile(path.join(paths.root, stale.path), 'utf8'), 'the superseded image file is removed');
  assert.equal(await readFile(path.join(paths.root, second[0].path), 'utf8'), 'new-face');
});

test('a new character that would exceed the host ceiling is rejected without a partial write', async () => {
  const paths = await projectPaths();
  const { MAX_REFERENCE_IMAGES } = await import('../app/src/core/references.mjs');
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');

  // Fill the manifest to the ceiling with other characters.
  for (let index = 0; index < MAX_REFERENCE_IMAGES; index += 1) {
    await installCharacterSheet(paths, { entityId: `e${index}`, name: `Character ${index}`, imagePaths: [file] });
  }
  const before = JSON.parse(await readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));

  await assert.rejects(
    () => installCharacterSheet(paths, { entityId: 'overflow', name: 'One Too Many', imagePaths: [file] }),
    error => error instanceof ValidationError && error.code === 'REFERENCE_LIMIT_EXCEEDED',
  );

  const after = JSON.parse(await readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));
  assert.deepEqual(after.images.map(image => image.id), before.images.map(image => image.id), 'a rejected sheet must not modify the manifest');
});

test('a character already in a full manifest can still be regenerated', async () => {
  const paths = await projectPaths();
  const { MAX_REFERENCE_IMAGES } = await import('../app/src/core/references.mjs');
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');
  for (let index = 0; index < MAX_REFERENCE_IMAGES; index += 1) {
    await installCharacterSheet(paths, { entityId: `e${index}`, name: `Character ${index}`, imagePaths: [file] });
  }
  const installed = await installCharacterSheet(paths, { entityId: 'redo', name: 'Character 0', imagePaths: [file] });
  assert.equal(installed.length, 1);
  const manifest = JSON.parse(await readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));
  assert.equal(manifest.images.length, MAX_REFERENCE_IMAGES);
  assert.equal(manifest.images.find(image => image.entity_id === 'Character 0').flow_entity_id, 'redo');
});
