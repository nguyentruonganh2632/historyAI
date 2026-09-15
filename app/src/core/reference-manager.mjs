import path from 'node:path';
import { atomicWriteJson, readJson } from './fs.mjs';
import { ValidationError } from './errors.mjs';

const ENTITY_TYPES = Object.freeze(['STYLE', 'CHARACTER', 'ARMY', 'VEHICLE', 'LOCATION', 'ARCHITECTURE', 'OBJECT']);

function normalized(value) {
  return String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

export function enrichReference(reference) {
  return {
    ...reference,
    entity_type: ENTITY_TYPES.includes(reference.entity_type) ? reference.entity_type : 'STYLE',
    entity_id: String(reference.entity_id || '').slice(0, 120),
    description: String(reference.description || '').slice(0, 1000),
    historical_notes: String(reference.historical_notes || '').slice(0, 2000),
    visual_constraints: String(reference.visual_constraints || '').slice(0, 1500),
    prompt_fragment: String(reference.prompt_fragment || '').slice(0, 1500),
    aliases: Array.isArray(reference.aliases) ? reference.aliases.map(value => String(value).slice(0, 120)).slice(0, 12) : [],
  };
}

export async function referenceCatalog(paths) {
  const target = path.join(paths.input, 'reference-images.json');
  const manifest = await readJson(target, { schemaVersion: 1, images: [] });
  manifest.images = manifest.images.map(enrichReference);
  return manifest;
}

// Google Flow's composer accepts a bounded number of ingredient references per generation
// (omni-flash tops out at 7). Attaching more makes the host reject the request or silently drop
// references, which shows up as unexplained identity drift rather than a clear error, so the cap
// is enforced here — the single funnel both prompting and the visual director read from.
export const MAX_SCENE_REFERENCES = 7;

// Uncapped match. Exported so a caller can tell how many references a scene wanted before the cap
// and warn the operator instead of silently generating with fewer.
export function matchSceneReferences(scene, images) {
  if (scene.manual_reference_override) return images.filter(image => (scene.reference_selection || []).includes(image.id));
  const haystack = normalized([scene.narration, scene.visual_subject, scene.primarySubject, scene.location, scene.setting].join(' '));
  return images.filter(image => {
    if (image.entity_type === 'STYLE' || (!image.entity_id && image.role === 'style-and-character')) return true;
    const names = [image.entity_id, ...image.aliases].map(normalized).filter(Boolean);
    return names.some(name => haystack.includes(name));
  });
}

// Keeps the author's manifest order and drops only the overflow, so the scenes that already fit
// under the cap keep the exact reference set — and therefore the exact fingerprints — they had.
export function referencesForScene(scene, images, { maxReferences = MAX_SCENE_REFERENCES } = {}) {
  const limit = Number.isFinite(Number(maxReferences)) && Number(maxReferences) > 0
    ? Math.floor(Number(maxReferences))
    : MAX_SCENE_REFERENCES;
  return matchSceneReferences(scene, images).slice(0, limit);
}

export async function updateReferenceEntity(paths, referenceId, payload) {
  const target = path.join(paths.input, 'reference-images.json');
  const manifest = await referenceCatalog(paths);
  const reference = manifest.images.find(image => image.id === referenceId);
  if (!reference) throw new ValidationError('Không tìm thấy ảnh tham chiếu.');
  const entityType = String(payload.entity_type || reference.entity_type).toUpperCase();
  if (!ENTITY_TYPES.includes(entityType)) throw new ValidationError('Loại thực thể tham chiếu không hợp lệ.');
  Object.assign(reference, enrichReference({
    ...reference,
    entity_type: entityType,
    entity_id: payload.entity_id ?? reference.entity_id,
    description: payload.description ?? reference.description,
    historical_notes: payload.historical_notes ?? reference.historical_notes,
    visual_constraints: payload.visual_constraints ?? reference.visual_constraints,
    prompt_fragment: payload.prompt_fragment ?? reference.prompt_fragment,
    aliases: payload.aliases === undefined ? reference.aliases : String(payload.aliases).split(',').map(value => value.trim()).filter(Boolean),
  }));
  await atomicWriteJson(target, manifest);
  return manifest;
}

export { ENTITY_TYPES };
