import path from 'node:path';
import { atomicWriteJson, readJson, sha256Object } from './fs.mjs';
import { HistoryAIError } from './errors.mjs';

export const MEDIA_TYPES = Object.freeze(['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'MAP', 'GRAPHIC']);
export const IMAGE_MOTIONS = Object.freeze(['slow_zoom_in', 'slow_zoom_out', 'pan_left', 'pan_right', 'pan_up', 'pan_down', 'pan_and_zoom', 'hold']);
export const SCENE_STATUSES = Object.freeze(['PLANNED', 'PROMPT_READY', 'QUEUED', 'GENERATING', 'GENERATED', 'AWAITING_MANUAL', 'QA_FAILED', 'APPROVED', 'RENDERED', 'ERROR']);
export const QA_STATUSES = Object.freeze(['PENDING', 'PASSED', 'WARN', 'FAILED']);

const LEGACY_MOTION_ALIASES = Object.freeze({
  slow_push_in: 'slow_zoom_in',
  slow_zoom_to_location: 'slow_zoom_in',
  native_video_motion: 'hold',
});

export function sceneManifestPath(artifactsDir) {
  return path.join(artifactsDir, 'scenes', 'scene-manifest.json');
}

function upgradeLegacyManifest(legacy) {
  let cursor = 0;
  const scenes = (legacy?.scenes || []).map((scene, index) => {
    const durationMs = Math.max(1, Math.round(Number(scene.durationMs) || ((Number(scene.end) - Number(scene.start)) * 1000) || 1000));
    const startMs = Number.isFinite(scene.startMs) ? Math.round(scene.startMs) : cursor;
    const endMs = Number.isFinite(scene.endMs) && scene.endMs > startMs ? Math.round(scene.endMs) : startMs + durationMs;
    cursor = endMs;
    const mediaType = MEDIA_TYPES.includes(scene.media_type) ? scene.media_type : 'IMAGE';
    const narration = String(scene.narration || scene.narrationExcerpt || scene.surroundingNarration || `Scene ${index + 1}`);
    const motion = LEGACY_MOTION_ALIASES[scene.suggested_motion] || scene.suggested_motion || (mediaType === 'IMAGE_MOTION' ? 'slow_zoom_in' : 'hold');
    return {
      ...scene,
      id: scene.id || `scene-${String(index + 1).padStart(3, '0')}`,
      index,
      startMs,
      endMs,
      start: startMs / 1000,
      end: endMs / 1000,
      durationMs: endMs - startMs,
      narration,
      narrationExcerpt: scene.narrationExcerpt || narration,
      media_type: mediaType,
      motion_score: Number.isFinite(scene.motion_score) ? scene.motion_score : 0,
      importance_score: Number.isFinite(scene.importance_score) ? scene.importance_score : 50,
      visual_subject: String(scene.visual_subject || scene.primarySubject || ''),
      focus_target: String(scene.focus_target || scene.primarySubject || ''),
      suggested_motion: IMAGE_MOTIONS.includes(motion) ? motion : 'hold',
      prompt: String(scene.prompt || ''),
      asset_path: String(scene.asset_path || assetPathForLegacy(scene.id || `scene-${String(index + 1).padStart(3, '0')}`, mediaType)),
      qa_status: QA_STATUSES.includes(scene.qa_status) ? scene.qa_status : 'PENDING',
      scene_status: SCENE_STATUSES.includes(scene.scene_status) ? scene.scene_status : 'PLANNED',
    };
  });
  return { ...legacy, schemaVersion: 1, audioDurationMs: cursor, scenes };
}

function assetPathForLegacy(sceneId, mediaType) {
  return `artifacts/visuals/raw/${sceneId}.${mediaType === 'VIDEO' ? 'mp4' : 'png'}`;
}

export function validateSceneManifest(manifest) {
  manifest = manifest?.scenes ? {
    ...manifest,
    scenes: manifest.scenes.map(scene => ({
      ...scene,
      suggested_motion: LEGACY_MOTION_ALIASES[scene.suggested_motion] || scene.suggested_motion,
      original_media_type: scene.original_media_type || scene.media_type,
      motion: LEGACY_MOTION_ALIASES[scene.motion] || scene.motion || LEGACY_MOTION_ALIASES[scene.suggested_motion] || scene.suggested_motion,
      zoom_strength: Number.isFinite(scene.zoom_strength) ? scene.zoom_strength : 4,
      shot_type: scene.shot_type || scene.shot?.framing || '',
      camera_direction: scene.camera_direction || scene.shot?.movement || '',
      reference_selection: Array.isArray(scene.reference_selection) ? scene.reference_selection : [],
      reference_ids: Array.isArray(scene.reference_ids) ? scene.reference_ids : [],
      visual_category: scene.visual_category || 'CHARACTER_MEDIUM',
      repetition_score: Number.isFinite(scene.repetition_score) ? scene.repetition_score : 0,
      budget_cost_estimate: Number.isFinite(scene.budget_cost_estimate) ? scene.budget_cost_estimate : 0,
      style_bible_version: scene.style_bible_version || '',
      auto_media_type: scene.auto_media_type || scene.media_type,
      final_media_type: scene.final_media_type || scene.media_type,
      locked: Boolean(scene.locked),
      flow_generation_disabled: Boolean(scene.flow_generation_disabled),
      asset_original: scene.asset_original || scene.asset_path || '',
      asset_timeline: scene.asset_timeline || '',
      generation_status: scene.generation_status || 'planned',
      generation_history: Array.isArray(scene.generation_history) ? scene.generation_history : [],
      qa_reasons: Array.isArray(scene.qa_reasons) ? scene.qa_reasons : [],
      qa_confidence: Number.isFinite(scene.qa_confidence) ? scene.qa_confidence : 0,
      video_qa_status: scene.video_qa_status || 'PENDING',
      video_qa_reasons: Array.isArray(scene.video_qa_reasons) ? scene.video_qa_reasons : [],
      video_qa_confidence: Number.isFinite(scene.video_qa_confidence) ? scene.video_qa_confidence : 0,
      manual_override: Boolean(scene.manual_override || scene.manual_media_override || scene.manual_prompt_override || scene.manual_motion_override || scene.manual_reference_override || scene.manual_flow_override),
      manual_media_override: Boolean(scene.manual_media_override),
      manual_prompt_override: Boolean(scene.manual_prompt_override),
      manual_motion_override: Boolean(scene.manual_motion_override),
      manual_reference_override: Boolean(scene.manual_reference_override),
      manual_flow_override: Boolean(scene.manual_flow_override || scene.flow_generation_disabled),
    })),
  } : manifest;
  if (manifest?.schemaVersion !== 1 || !Array.isArray(manifest.scenes) || !manifest.scenes.length) {
    throw new HistoryAIError('SceneManifest không hợp lệ.', { code: 'INVALID_SCENE_MANIFEST' });
  }
  let previousEnd = 0;
  for (const scene of manifest.scenes) {
    const valid = /^scene-\d{3}$/.test(scene.id)
      && Number.isFinite(scene.start) && Number.isFinite(scene.end) && scene.end > scene.start
      && Number.isFinite(scene.startMs) && Number.isFinite(scene.endMs) && scene.endMs > scene.startMs
      && typeof scene.narration === 'string' && scene.narration.trim()
      && MEDIA_TYPES.includes(scene.media_type)
      && Number.isFinite(scene.motion_score) && scene.motion_score >= 0 && scene.motion_score <= 100
      && Number.isFinite(scene.importance_score) && scene.importance_score >= 0 && scene.importance_score <= 100
      && ['visual_subject', 'focus_target', 'suggested_motion', 'prompt', 'asset_path', 'qa_status', 'scene_status'].every(key => typeof scene[key] === 'string')
      && IMAGE_MOTIONS.includes(scene.suggested_motion)
      && IMAGE_MOTIONS.includes(scene.motion)
      && Number.isFinite(scene.zoom_strength) && scene.zoom_strength >= 2 && scene.zoom_strength <= 6
      && MEDIA_TYPES.includes(scene.original_media_type)
      && Array.isArray(scene.reference_selection) && scene.reference_selection.every(value => typeof value === 'string')
      && Array.isArray(scene.reference_ids) && scene.reference_ids.every(value => typeof value === 'string')
      && typeof scene.visual_category === 'string'
      && Number.isFinite(scene.repetition_score) && scene.repetition_score >= 0 && scene.repetition_score <= 100
      && Number.isFinite(scene.budget_cost_estimate) && scene.budget_cost_estimate >= 0
      && typeof scene.style_bible_version === 'string'
      && MEDIA_TYPES.includes(scene.auto_media_type) && MEDIA_TYPES.includes(scene.final_media_type)
      && typeof scene.locked === 'boolean'
      && typeof scene.flow_generation_disabled === 'boolean'
      && Array.isArray(scene.generation_history)
      && Array.isArray(scene.qa_reasons) && Number.isFinite(scene.qa_confidence) && scene.qa_confidence >= 0 && scene.qa_confidence <= 1
      && ['PENDING', 'PASS', 'WARN', 'FAIL'].includes(scene.video_qa_status) && Array.isArray(scene.video_qa_reasons) && Number.isFinite(scene.video_qa_confidence) && scene.video_qa_confidence >= 0 && scene.video_qa_confidence <= 1
      && QA_STATUSES.includes(scene.qa_status) && SCENE_STATUSES.includes(scene.scene_status)
      && scene.startMs === previousEnd;
    if (!valid) throw new HistoryAIError(`SceneManifest chứa cảnh không hợp lệ: ${scene?.id || 'unknown'}.`, { code: 'INVALID_SCENE_MANIFEST' });
    previousEnd = scene.endMs;
  }
  if (manifest.scenes[0].startMs !== 0 || previousEnd !== manifest.audioDurationMs) {
    throw new HistoryAIError('SceneManifest không phủ kín timeline lời đọc.', { code: 'INVALID_SCENE_MANIFEST' });
  }
  return manifest;
}

export async function updateSceneManifest(artifactsDir, updater) {
  const target = sceneManifestPath(artifactsDir);
  const current = await readSceneManifest(artifactsDir);
  const updated = validateSceneManifest(await updater(structuredClone(current)) || current);
  await atomicWriteJson(target, updated);
  return updated;
}

export function sceneManifestDependencyHash(manifest, targetStage) {
  const view = manifest.scenes.map(scene => {
    const base = { id: scene.id, startMs: scene.startMs, endMs: scene.endMs, narration: scene.narration };
    if (targetStage === 'prompting') return base;
    if (['visuals', 'qa'].includes(targetStage)) return {
      ...base,
      media_type: scene.media_type,
      prompt: scene.prompt,
      reference_selection: scene.reference_selection || [],
      flow_generation_disabled: Boolean(scene.flow_generation_disabled),
    };
    if (['render', 'validation'].includes(targetStage)) return {
      ...base,
      media_type: scene.media_type,
      motion: scene.motion || scene.suggested_motion,
      zoom_strength: scene.zoom_strength,
      focus_target: scene.focus_target,
    };
    return base;
  });
  return sha256Object({ schemaVersion: manifest.schemaVersion, scenes: view });
}

export async function readSceneManifest(artifactsDir) {
  const canonical = await readJson(sceneManifestPath(artifactsDir), null);
  if (canonical) return validateSceneManifest(canonical);
  // Compatibility for older projects and focused unit fixtures. New projects never write this path.
  const legacy = await readJson(path.join(artifactsDir, 'storyboards', 'storyboard.json'));
  return validateSceneManifest(upgradeLegacyManifest(legacy));
}
