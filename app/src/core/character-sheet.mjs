import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { rm } from 'node:fs/promises';
import { BlockedError, RetryableError, ValidationError } from './errors.mjs';
import { atomicWriteJson, copyFileAtomic, ensureDir, exists, sha256File } from './fs.mjs';
import { gflowEnv, gflowExecutable, execute, parseJsonOutput, classifyGflowFailure } from '../providers/visual/gflow-cli.mjs';

// `gflow character create` GENERATES reference images — a face, then a front/side/back body
// triptych seeded with that face — and persists a Flow Character entity. It is the only
// character-consistency path that works on this account: `--reference-entity` is refused by gflow
// on purpose, because the submit reply for an entity-bound run carries a null payload
// (MZZa6b -> [[wrb.fr, MZZa6b, null, null, null, [5], generic]]), so the observer times out at 60s
// while the job actually runs and bills. Generating the sheet and attaching the resulting IMAGE as
// an ordinary ingredient reference sidesteps that path entirely.
export const CHARACTER_SHEET_TIMEOUT_MS = 1_200_000;

export function characterName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

/**
 * Create one Flow Character entity and return its local sheet images.
 *
 * `imagePaths` is slot-ordered: 0 is the face, 1 is the body triptych. A null slot means gflow
 * could not download that image, which is a partial success rather than a failure — the entity
 * still exists and the other slot is still usable.
 *
 * `run` is injectable so tests can exercise argument building, error mapping and the install path
 * without spending Flow credits.
 */
export async function createCharacterSheet(rootDir, { projectId, name, facePrompt, bodyPrompt, model = 'nano2', personality, voice, run } = {}) {
  const cleanName = characterName(name);
  if (!projectId) throw new BlockedError('Chưa cấu hình dự án Google Flow.', { code: 'GFLOW_PROJECT_REQUIRED', action: 'Mở Kết nối Google Flow và chọn dự án trước.' });
  if (!cleanName) throw new BlockedError('Character sheet cần một tên nhân vật.', { code: 'CHARACTER_NAME_REQUIRED' });
  if (!String(facePrompt || '').trim()) throw new BlockedError(`Character sheet của ${cleanName} cần face prompt.`, { code: 'CHARACTER_FACE_PROMPT_REQUIRED' });

  const args = ['character', 'create', '--project', projectId, '--name', cleanName, '--face-prompt', String(facePrompt).trim(), '--model', model, '--json'];
  if (String(bodyPrompt || '').trim()) args.push('--body-prompt', String(bodyPrompt).trim());
  if (String(personality || '').trim()) args.push('--personality', String(personality).trim());
  if (String(voice || '').trim()) args.push('--voice', String(voice).trim());

  const result = run
    ? await run(args)
    : await execute(gflowExecutable(rootDir), args, { cwd: rootDir, env: gflowEnv(rootDir), timeoutMs: CHARACTER_SHEET_TIMEOUT_MS });

  // Reuse the provider's classifier so a character run reports the same typed cause a scene run
  // does. Hand-rolling the exit-code table here once produced the false "not logged in" reading
  // for exit 15 that gflow-cli.mjs:99-101 documents.
  if (result.code !== 0) throw classifyGflowFailure(result, `character ${cleanName}`);

  const payload = parseJsonOutput(result.stdout) || parseJsonOutput(result.stderr);
  const entityId = String(payload?.entity_id || payload?.entityId || '').trim();
  if (!entityId) {
    throw new RetryableError(`gflow không trả về entity id cho ${cleanName}.`, {
      code: 'CHARACTER_SHEET_NO_ENTITY', details: { name: cleanName },
    });
  }
  return {
    entityId,
    name: cleanName,
    imagePaths: (Array.isArray(payload.image_paths) ? payload.image_paths : []).map(value => (value ? path.resolve(String(value)) : null)),
    mediaIds: payload.primary_media_ids || [],
    workflowIds: payload.workflow_ids || [],
  };
}

/**
 * Copy a sheet's generated images into the project reference folder and append manifest entries.
 *
 * Written straight to the manifest rather than through `addReferenceImages`, which is bound to the
 * Studio upload path: it decodes a base64 payload, re-encodes to WebP, and enforces the count and
 * byte ceilings that the operator's own uploads should respect. A generated sheet is already a
 * host-authored image at the right size, so it is copied as-is.
 *
 * Both images of one sheet carry the character's name as `entity_id`, so `referencesForScene`
 * matches them to every scene whose narration or subject names that character.
 */
export async function installCharacterSheet(paths, sheet, { entityType = 'CHARACTER', aliases = [] } = {}) {
  const available = (sheet.imagePaths || []).filter(Boolean);
  if (!available.length) {
    throw new RetryableError(`Character sheet của ${sheet.name} không có ảnh nào tải được về.`, {
      code: 'CHARACTER_SHEET_NO_IMAGE', details: { name: sheet.name, entityId: sheet.entityId },
    });
  }
  const { referenceManifest } = await import('./references.mjs');
  const { MAX_REFERENCE_IMAGES } = await import('./references.mjs');
  const manifest = await referenceManifest(paths);
  const directory = path.join(paths.input, 'references');
  await ensureDir(directory);

  // Regenerating a character replaces its sheet rather than stacking a second copy: a re-run with a
  // better prompt is the expected workflow, and leaving the old images behind would both duplicate
  // the entity in every prompt block and push the manifest past the host's ingredient ceiling.
  const replaced = manifest.images.filter(image => image.entity_type === entityType && image.entity_id === sheet.name);
  manifest.images = manifest.images.filter(image => !replaced.includes(image));

  const roles = ['face', 'body'];
  const installed = [];
  for (const [index, source] of available.entries()) {
    if (!await exists(source)) continue;
    // Ids must match the `ref-[a-f0-9]{8}` shape `removeReferenceImage` validates, or the Studio
    // cannot delete a generated sheet. Random rather than derived from the entity id, which is
    // not hex and would collide when a character is regenerated.
    const id = `ref-${randomUUID().slice(0, 8)}`;
    const filename = `${id}${path.extname(source).toLowerCase() || '.png'}`;
    const target = path.join(directory, filename);
    await copyFileAtomic(source, target);
    const descriptor = {
      id,
      filename,
      originalName: `${sheet.name} ${roles[index] || `sheet-${index}`}`.slice(0, 240),
      entity_type: entityType,
      entity_id: sheet.name,
      flow_entity_id: sheet.entityId,
      aliases: aliases.map(value => String(value).slice(0, 120)).slice(0, 12),
      description: `${sheet.name} canonical ${roles[index] || 'reference'} from the Flow character sheet.`,
      visual_constraints: 'Preserve this character identity: face, proportions, clothing and palette.',
      prompt_fragment: '',
      historical_notes: '',
      role: 'style-and-character',
      sha256: await sha256File(target),
      path: `input/references/${filename}`,
    };
    manifest.images.push(descriptor);
    installed.push(descriptor);
  }

  // Checked after the replacement above, so regenerating a character already in the manifest never
  // trips this. Only a genuinely new character can exceed the ceiling, and the operator has to
  // choose what to drop rather than have Flow silently ignore the surplus.
  if (manifest.images.length > MAX_REFERENCE_IMAGES) {
    for (const image of installed) await rm(path.join(directory, image.filename), { force: true }).catch(() => {});
    throw new ValidationError(
      `Character sheet của ${sheet.name} sẽ nâng dự án lên ${manifest.images.length} ảnh tham chiếu, quá trần ${MAX_REFERENCE_IMAGES} của Flow.`,
      { code: 'REFERENCE_LIMIT_EXCEEDED', details: { name: sheet.name, existing: manifest.images.length - installed.length, limit: MAX_REFERENCE_IMAGES } },
    );
  }

  for (const image of replaced) await rm(path.join(directory, image.filename), { force: true }).catch(() => {});
  await atomicWriteJson(path.join(paths.input, 'reference-images.json'), manifest);
  return installed;
}
