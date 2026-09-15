import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_AUTO_CHARACTERS, detectRecurringCharacters, generateCharacterCast,
  narrationForCast, planCharacterCast, suggestCharacterCast,
} from '../app/src/core/character-cast.mjs';
import { installCharacterSheet } from '../app/src/core/character-sheet.mjs';
import { MAX_REFERENCE_IMAGES } from '../app/src/core/references.mjs';

async function projectPaths() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-cast-'));
  const input = path.join(root, 'input');
  await mkdir(input, { recursive: true });
  return { root, input, artifacts: path.join(root, 'artifacts'), projectDir: root };
}

// A capitalised run that only ever starts a sentence is prose, not a name — but a Vietnamese name
// is two or more capitalised syllables, so a multi-token run is a name even when it always opens
// the sentence. Both halves of that rule are load-bearing and are pinned here.
test('a recurring name is detected even when it always opens its sentence', () => {
  const narration = [
    'Ngô Quyền tập hợp quân ở cửa sông Bạch Đằng.',
    'Ngô Quyền cho đóng cọc gỗ xuống lòng sông.',
    'Sau đó Ngô Quyền tiến ra biển để chặn quân Nam Hán.',
    'Quân địch kéo vào và bị chặn lại.',
    'Sau đó quân địch phải rút lui.',
    'Sau đó quân địch tan rã.',
  ].join(' ');
  const found = detectRecurringCharacters(narration);
  assert.deepEqual(found.map(entry => entry.name), ['Ngô Quyền']);
  assert.equal(found[0].mentions, 3);
  // "Sau đó" recurs three times and always opens a sentence, and a lone token may not qualify that
  // way. Without this the cast would be full of connectives.
  assert.ok(!found.some(entry => entry.name.startsWith('Sau')));
});

test('a lone capitalised token must also appear away from a sentence opening', () => {
  // "Sau" only ever opens a sentence, so it is a connective. "Vua" also appears mid-sentence, so it
  // survives even though it is a single token.
  const narration = [
    'Sau đó trời sáng.', 'Sau đó quân tiến.', 'Sau đó trời mưa.',
    'Quân lính theo Vua ra trận.', 'Rồi quân lính theo Vua rút lui.', 'Cuối cùng quân lính theo Vua trở về.',
  ].join(' ');
  const found = detectRecurringCharacters(narration);
  assert.deepEqual(found.map(entry => entry.name), ['Vua']);
});

test('a person mentioned once is not worth a character sheet', () => {
  const found = detectRecurringCharacters('Lê Lợi xuất quân. Bình Ngô đại cáo được soạn.');
  assert.deepEqual(found, []);
});

test('the deterministic detector bounds how many names it returns', () => {
  // Eight distinct two-syllable names, each named three times. Two syllables so the run is not
  // split, and distinct so nothing merges.
  const names = ['Lê Lợi', 'Trần Khát', 'Phạm Ngũ', 'Ngô Quyền', 'Đinh Bộ', 'Lý Thường', 'Trưng Trắc', 'Mai Thúc'];
  const narration = names.map(name => `${name} giữ thành. Quân theo ${name} tiến. Sau đó ${name} rút lui.`).join(' ');
  const found = detectRecurringCharacters(narration, { limit: 3 });
  assert.equal(found.length, 3);
  assert.ok(found.every(entry => entry.mentions >= 3));
});

// Mirrors the real provider's contract: a payload that fails `validate` is an AI_INVALID_OUTPUT
// error, not a returned value. A fake that ignored `validate` would test nothing about the guard
// that keeps a hallucinated name out of the cast.
function aiReturning(payload) {
  return { async json(task, input, options = {}) {
    const validate = options.validate || (() => true);
    if (!validate(payload)) throw Object.assign(new Error('invalid shape'), { code: 'AI_INVALID_OUTPUT' });
    return payload;
  } };
}

test('with no model, candidates are reported but no character is selected', async () => {
  const narration = 'Ngô Quyền dựng trận địa. Ngô Quyền tiến ra sông. Ngô Quyền thắng lớn.';
  const result = await suggestCharacterCast(narration, {});
  // The detector cannot tell a person from a place, so without a model it must not promote one:
  // generating a sheet for a river mouth would spend credits on the wrong thing.
  assert.equal(result.source, 'candidates-only');
  assert.equal(result.reason, 'AI_OFF');
  assert.deepEqual(result.characters, []);
  assert.deepEqual(result.candidates.map(entry => entry.name), ['Ngô Quyền']);
});

test('the model may not introduce a name the narration never repeats', async () => {
  const narration = 'Ngô Quyền dựng trận địa. Ngô Quyền tiến ra sông. Ngô Quyền thắng lớn.';
  const inventing = aiReturning({ characters: [{ name: 'Trần Hưng Đạo', aliases: [], facePrompt: 'a'.repeat(60), bodyPrompt: 'b'.repeat(60) }] });
  const result = await suggestCharacterCast(narration, { ai: inventing });
  // The validator rejects the unknown name, so no credits can be spent on a character the
  // narration never mentions.
  assert.equal(result.source, 'candidates-only');
  assert.deepEqual(result.characters, []);
  assert.deepEqual(result.candidates.map(entry => entry.name), ['Ngô Quyền']);
});

test('the model may drop a candidate that is a place rather than a person', async () => {
  const narration = 'Ngô Quyền dựng trận địa. Ngô Quyền tiến ra sông. Ngô Quyền thắng lớn. Bạch Đằng rất rộng. Bạch Đằng có nhiều cọc. Bạch Đằng chảy ra biển.';
  const candidates = detectRecurringCharacters(narration);
  assert.deepEqual(candidates.map(entry => entry.name).sort(), ['Bạch Đằng', 'Ngô Quyền'], 'the detector cannot tell a person from a river mouth');
  const ai = aiReturning({ characters: [{ name: 'Ngô Quyền', aliases: [], facePrompt: 'c'.repeat(60), bodyPrompt: 'd'.repeat(60) }] });
  const result = await suggestCharacterCast(narration, { ai });
  assert.equal(result.source, 'ai');
  assert.deepEqual(result.characters.map(entry => entry.name), ['Ngô Quyền'], 'only the model may promote a candidate to a character');
});

test('a model that finds no person at all yields an empty cast, not a fallback guess', async () => {
  const narration = 'Bạch Đằng rất rộng. Bạch Đằng có nhiều cọc. Bạch Đằng chảy ra biển.';
  const result = await suggestCharacterCast(narration, { ai: aiReturning({ characters: [] }) });
  assert.equal(result.source, 'ai');
  assert.deepEqual(result.characters, []);
});

test('a model answer describing a real candidate is used, with mention counts kept', async () => {
  const narration = 'Ngô Quyền dựng trận địa. Ngô Quyền tiến ra sông. Ngô Quyền thắng lớn.';
  const ai = aiReturning({ characters: [{ name: '  Ngô Quyền ', aliases: ['Ngô Vương'], facePrompt: 'A stern commander of about forty, weathered face, short beard, calm expression.', bodyPrompt: 'Lamellar armour over a red tunic, leather belt, period-correct helmet under one arm.' }] });
  const result = await suggestCharacterCast(narration, { ai });
  assert.equal(result.source, 'ai');
  assert.equal(result.characters[0].name, 'Ngô Quyền');
  assert.equal(result.characters[0].mentions, 3);
  assert.deepEqual(result.characters[0].aliases, ['Ngô Vương']);
});

test('a malformed model answer degrades to no characters instead of failing the stage', async () => {
  const narration = 'Ngô Quyền dựng trận địa. Ngô Quyền tiến ra sông. Ngô Quyền thắng lớn.';
  const error = Object.assign(new Error('bad shape'), { code: 'AI_INVALID_OUTPUT' });
  const result = await suggestCharacterCast(narration, { ai: { async json() { throw error; } } });
  assert.equal(result.source, 'candidates-only');
  assert.equal(result.warning.code, 'AI_INVALID_OUTPUT');
  assert.deepEqual(result.characters, [], 'a broken model answer must not be replaced by an unverified guess');
});

test('planning counts in images, because each sheet installs two', async () => {
  const paths = await projectPaths();
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');
  // Four style references leave three image slots: one sheet fits, the second does not.
  for (let index = 0; index < 4; index += 1) await installCharacterSheet(paths, { entityId: `s${index}`, name: `Style ${index}`, imagePaths: [file] }, { entityType: 'STYLE' });
  const planned = await planCharacterCast(paths, [{ name: 'A' }, { name: 'B' }]);
  assert.deepEqual(planned.map(entry => entry.fits), [true, false]);
  assert.equal(planned[0].slots, 2);
});

test('a character already in the manifest is planned as free to regenerate', async () => {
  const paths = await projectPaths();
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');
  await installCharacterSheet(paths, { entityId: 'e1', name: 'Ngô Quyền', imagePaths: [file, file] });
  // Fill the rest of the manifest so there is no room for a second character.
  for (let index = 0; index < MAX_REFERENCE_IMAGES - 2; index += 1) await installCharacterSheet(paths, { entityId: `s${index}`, name: `Style ${index}`, imagePaths: [file] }, { entityType: 'STYLE' });
  const planned = await planCharacterCast(paths, [{ name: 'Ngô Quyền' }]);
  assert.equal(planned[0].alreadyInstalled, true);
  assert.equal(planned[0].fits, true, 'regenerating replaces two images rather than adding them');
  assert.equal(planned[0].slots, 0);
});

test('generation spends nothing on a character that is already installed', async () => {
  const paths = await projectPaths();
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');
  await installCharacterSheet(paths, { entityId: 'e1', name: 'Ngô Quyền', imagePaths: [file, file] });

  let spawned = 0;
  const result = await generateCharacterCast('D:\\HistoryAI', paths, [{ name: 'Ngô Quyền', facePrompt: 'f', bodyPrompt: 'b' }], {
    projectId: 'proj-1', run: async () => { spawned += 1; return { code: 0, stdout: '{}', stderr: '' }; },
  });
  assert.equal(spawned, 0, 'an installed character must not be regenerated implicitly');
  assert.deepEqual(result.generated, []);
  assert.deepEqual(result.skipped, [{ name: 'Ngô Quyền', reason: 'ALREADY_INSTALLED' }]);
});

test('a character with no room is reported as skipped rather than half-installed', async () => {
  const paths = await projectPaths();
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');
  for (let index = 0; index < MAX_REFERENCE_IMAGES - 1; index += 1) await installCharacterSheet(paths, { entityId: `s${index}`, name: `Style ${index}`, imagePaths: [file] }, { entityType: 'STYLE' });

  let spawned = 0;
  const result = await generateCharacterCast('D:\\HistoryAI', paths, [{ name: 'Too Late', facePrompt: 'f' }], {
    projectId: 'proj-1', run: async () => { spawned += 1; return { code: 0, stdout: JSON.stringify({ entity_id: 'e', image_paths: [file] }), stderr: '' }; },
  });
  assert.equal(spawned, 0, 'no credits may be spent on a sheet that cannot be installed');
  assert.deepEqual(result.skipped, [{ name: 'Too Late', reason: 'REFERENCE_LIMIT_EXCEEDED', slots: 2 }]);
});

test('generation installs each planned character and reports progress in order', async () => {
  const paths = await projectPaths();
  const file = path.join(paths.root, 'face.png');
  await writeFile(file, 'bytes');
  const events = [];
  const result = await generateCharacterCast('D:\\HistoryAI', paths, [
    { name: 'Ngô Quyền', facePrompt: 'face one', bodyPrompt: 'body one', aliases: ['Ngô Vương'] },
    { name: 'Dương Đình Nghệ', facePrompt: 'face two', bodyPrompt: 'body two' },
  ], {
    projectId: 'proj-1',
    run: async args => ({ code: 0, stdout: JSON.stringify({ entity_id: `ent-${args[args.indexOf('--name') + 1]}`, image_paths: [file] }), stderr: '' }),
    onProgress: event => events.push(`${event.type}:${event.name}`),
  });
  assert.deepEqual(result.generated.map(entry => entry.name), ['Ngô Quyền', 'Dương Đình Nghệ']);
  assert.deepEqual(events, ['started:Ngô Quyền', 'installed:Ngô Quyền', 'started:Dương Đình Nghệ', 'installed:Dương Đình Nghệ']);
  const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(path.join(paths.input, 'reference-images.json'), 'utf8'));
  assert.equal(manifest.images.length, 2);
  assert.deepEqual(manifest.images.map(image => image.entity_id), ['Ngô Quyền', 'Dương Đình Nghệ']);
  assert.deepEqual(manifest.images[0].aliases, ['Ngô Vương']);
});

test('the cast is read from the script, falling back to the scene manifest', async () => {
  const paths = await projectPaths();
  await writeFile(path.join(paths.input, 'script.txt'), 'Ngô Quyền dựng trận địa.');
  assert.equal(await narrationForCast(paths), 'Ngô Quyền dựng trận địa.');

  const other = await projectPaths();
  await mkdir(path.join(other.artifacts, 'scenes'), { recursive: true });
  await writeFile(path.join(other.artifacts, 'scenes', 'scene-manifest.json'), JSON.stringify({ scenes: [{ narration: 'Ngô Quyền tiến ra sông.' }, { narration: 'Quân địch rút lui.' }] }));
  assert.equal(await narrationForCast(other), 'Ngô Quyền tiến ra sông.\nQuân địch rút lui.');
});

test('the automatic cast is capped so one project cannot drain the reference budget', () => {
  assert.equal(MAX_AUTO_CHARACTERS, 3);
});
