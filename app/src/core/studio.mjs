import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFile, rm } from 'node:fs/promises';
import sharp from 'sharp';
import { atomicWriteFile, atomicWriteJson, copyFileAtomic, exists, readJson, resolveInside, sha256File, sha256Object } from './fs.mjs';
import { ValidationError } from './errors.mjs';
import { mergeDeep } from './config.mjs';
import { PIPELINE_STAGES } from './contracts.mjs';
import { IMAGE_MOTIONS, MEDIA_TYPES, readSceneManifest, sceneManifestPath, updateSceneManifest } from './scene-manifest.mjs';
import { archiveSceneAsset, assetAbsolutePath, assetRelativePath, generatedAssetType, listSceneAssetHistory } from './scene-assets.mjs';
import { intelligenceContext } from '../providers/intelligence.mjs';
import { applyBudgetPlan, normalizeBudgetConfig } from './budget-manager.mjs';
import { ensureDir } from './fs.mjs';
import { probeMedia, runFfmpeg } from '../media/ffmpeg.mjs';

export function studioInput(payload) {
  if (typeof payload.title !== 'string' || !payload.title.trim() || payload.title.length > 300) throw new ValidationError('Nhập tên dự án (tối đa 300 ký tự).');
  if (typeof payload.script !== 'string' || payload.script.trim().split(/\s+/u).length < 12 || payload.script.length > 100000) throw new ValidationError('Kịch bản cần ít nhất 12 từ, tối đa 100.000 ký tự.');
  const options = payload.options || {};
  if (options.semanticQa === true && options.ai !== true) throw new ValidationError('Bật AI trước khi bật kiểm tra nội dung ảnh.');
  const language = options.language || 'vi-VN';
  if (!['vi-VN', 'en-US'].includes(language)) throw new ValidationError('Ngôn ngữ không hợp lệ.');
  const ttsProvider = options.ttsProvider || 'vieneu-turbo';
  if (!['vieneu-turbo', 'windows-sapi', 'imported-audio'].includes(ttsProvider)) throw new ValidationError('Nguồn giọng đọc không hợp lệ.');
  const rate = Number(options.rate ?? 0);
  if (!Number.isInteger(rate) || rate < -10 || rate > 10) throw new ValidationError('Tốc độ giọng đọc phải từ -10 đến 10.');
  const metadata = payload.metadata || {};
  const sources = metadata.sources || [];
  if (!Array.isArray(sources) || sources.length > 20 || sources.some(s => !s || typeof s.title !== 'string' || typeof s.excerpt !== 'string' || s.excerpt.length > 15000 || (s.url && !/^https?:\/\//.test(s.url)))) throw new ValidationError('Nguồn tham khảo không hợp lệ.');
  return {
    title: payload.title.trim(), script: payload.script.trim(),
    metadata: {
      era: String(metadata.era || '').slice(0, 300),
      location: String(metadata.location || '').slice(0, 300),
      visualStyle: String(metadata.visualStyle || 'cinematic-documentary').slice(0, 120),
      sources,
    },
    config: { language, providers: { tts: ttsProvider }, tts: { voice: String(options.voice || '').slice(0, 200), rate }, ai: { enabled: options.ai === true, semanticQa: options.semanticQa === true }, render: { width: options.resolution === '720' ? 1280 : 1920, height: options.resolution === '720' ? 720 : 1080 } },
  };
}

export function invalidate(state, from = 'research') {
  for (const id of PIPELINE_STAGES.slice(PIPELINE_STAGES.indexOf(from))) {
    Object.assign(state.stages[id], { status: 'stale', inputFingerprint: null, error: null });
  }
  state.status = 'ready';
  state.blocked = null;
  state.lastRun = null;
}

export async function editProject(store, id, payload) {
  const input = studioInput(payload);
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    const oldScript = await readFile(path.join(loaded.paths.input, 'script.txt'), 'utf8');
    // Keep complete, recoverable revisions before applying changes.
    await atomicWriteJson(path.join(loaded.paths.input, 'revisions', `${Date.now()}.json`), { project: loaded.project, config: loaded.config, script: oldScript });
    await atomicWriteFile(path.join(loaded.paths.input, 'script.txt'), input.script + '\n');
    await atomicWriteJson(loaded.paths.config, mergeDeep(loaded.config, input.config));
    await store.saveProject(id, { ...loaded.project, title: input.title, metadata: input.metadata });
    if (oldScript.trim() !== input.script) await atomicWriteJson(path.join(loaded.paths.input, 'prompt-overrides.json'), {});
    delete loaded.state.lastProviders;
    invalidate(loaded.state);
    await store.saveState(id, loaded.state);
    await store.event(id, 'project.edited');
  } finally { await store.releaseLock(id, token); }
}

export async function savePrompt(store, id, sceneId, text) {
  return saveSceneEdits(store, id, sceneId, { prompt: text });
}

const MOTION_BY_MEDIA = Object.freeze({
  VIDEO: ['hold'],
  IMAGE: ['hold'],
  IMAGE_MOTION: IMAGE_MOTIONS,
  MAP: IMAGE_MOTIONS,
  GRAPHIC: ['hold', 'slow_zoom_in', 'slow_zoom_out'],
});

function sceneOrThrow(manifest, sceneId) {
  if (!/^scene-\d{3}$/.test(sceneId)) throw new ValidationError('Mã cảnh không hợp lệ.');
  const scene = manifest.scenes.find(item => item.id === sceneId);
  if (!scene) throw new ValidationError('Không tìm thấy cảnh.');
  return scene;
}

async function registerSceneFiles(store, id, loaded, descriptors) {
  await store.registerArtifacts(id, 'storyboard', [
    { id: 'scene.manifest', kind: 'scene-manifest', path: sceneManifestPath(loaded.paths.artifacts) },
    ...descriptors,
  ], loaded.state);
}

async function syncPrompt(loaded, scene, text) {
  const manifestPath = path.join(loaded.paths.artifacts, 'prompts', 'prompts.json');
  const promptManifest = await readJson(manifestPath);
  const prompt = promptManifest.prompts.find(item => item.sceneId === scene.id);
  if (!prompt) throw new ValidationError('Cảnh chưa có prompt để chỉnh sửa.');
  const model = scene.media_type === 'VIDEO' ? (loaded.config.visual.videoModel || 'flow-video') : loaded.config.visual.model;
  prompt.text = text;
  prompt.model = model;
  prompt.mediaType = scene.media_type;
  prompt.suggestedMotion = scene.suggested_motion;
  prompt.durationMs = scene.durationMs;
  prompt.promptHash = sha256Object({ text, model });
  const promptPath = path.join(loaded.paths.artifacts, 'prompts', 'scenes', `${scene.id}.txt`);
  await atomicWriteFile(promptPath, `${text}\n`);
  await atomicWriteJson(manifestPath, promptManifest);
  const overrides = await readJson(path.join(loaded.paths.input, 'prompt-overrides.json'), {});
  overrides[scene.id] = text;
  await atomicWriteJson(path.join(loaded.paths.input, 'prompt-overrides.json'), overrides);
  return [
    { id: 'prompt.manifest', kind: 'prompt-manifest', path: manifestPath },
    { id: `prompt.${scene.id}`, kind: 'visual-prompt', path: promptPath },
  ];
}

export async function saveSceneEdits(store, id, sceneId, payload) {
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    const manifest = await readSceneManifest(loaded.paths.artifacts);
    const scene = sceneOrThrow(manifest, sceneId);
    const before = structuredClone(scene);
    if (payload.locked !== undefined) scene.locked = payload.locked === true;
    if (payload.flow_generation_disabled !== undefined) {
      scene.flow_generation_disabled = payload.flow_generation_disabled === true;
      scene.manual_flow_override = true;
      if (scene.flow_generation_disabled && !['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(scene.generation_mode)) {
        scene.generation_status = 'awaiting_manual';
        scene.scene_status = 'AWAITING_MANUAL';
      } else if (!scene.flow_generation_disabled && !['PERSONAL_VIDEO', 'PERSONAL_IMAGE'].includes(scene.generation_mode)) {
        scene.generation_status = 'planned';
        scene.scene_status = 'PROMPT_READY';
      }
    }
    const mediaType = payload.media_type ?? scene.media_type;
    if (!MEDIA_TYPES.includes(mediaType)) throw new ValidationError('Loại media không hợp lệ.');
    let motion = payload.motion ?? payload.suggested_motion ?? scene.motion ?? scene.suggested_motion;
    if (!MOTION_BY_MEDIA[mediaType].includes(motion)) {
      if (payload.motion !== undefined || payload.suggested_motion !== undefined) throw new ValidationError(`Chuyển động ${motion} không dùng được với ${mediaType}.`);
      motion = mediaType === 'IMAGE_MOTION' || mediaType === 'MAP' ? 'slow_zoom_in' : 'hold';
    }
    const zoom = Number(payload.zoom_strength ?? scene.zoom_strength ?? 4);
    if (!Number.isFinite(zoom) || zoom < 2 || zoom > 6) throw new ValidationError('Độ zoom phải từ 2% đến 6%.');
    const prompt = payload.prompt === undefined ? scene.prompt : String(payload.prompt).trim();
    if (prompt.length < 20 || prompt.length > 12000) throw new ValidationError('Prompt cần 20–12.000 ký tự.');
    const references = await readJson(path.join(loaded.paths.input, 'reference-images.json'), { images: [] });
    const referenceSelection = payload.reference_selection === undefined ? scene.reference_selection : payload.reference_selection;
    if (!Array.isArray(referenceSelection) || referenceSelection.some(value => !references.images.some(image => image.id === value))) throw new ValidationError('Lựa chọn ảnh tham chiếu không hợp lệ.');

    if (mediaType !== scene.media_type) {
      const oldAssetType = scene.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE';
      const oldApproved = assetAbsolutePath(loaded.paths.artifacts, scene.id, oldAssetType, 'approved');
      const oldRaw = assetAbsolutePath(loaded.paths.artifacts, scene.id, oldAssetType, 'raw');
      const oldSource = await exists(oldApproved) ? oldApproved : oldRaw;
      scene.generation_history = await archiveSceneAsset(loaded.paths.artifacts, scene.id, oldSource);
      scene.original_media_type ||= scene.media_type;
      scene.media_type = mediaType;
      scene.final_media_type = mediaType;
      scene.manual_media_override = true;
      scene.asset_path = assetRelativePath(scene.id, mediaType === 'VIDEO' ? 'VIDEO' : 'IMAGE');
      scene.generation_mode = mediaType === 'VIDEO' ? 'FLOW_VIDEO' : 'FLOW_IMAGE';
      if ((before.media_type === 'VIDEO') !== (mediaType === 'VIDEO')) {
        scene.generation_status = 'planned'; scene.qa_status = 'PENDING'; scene.qa_reasons = []; scene.qa_confidence = 0; scene.video_qa_status = 'PENDING'; scene.video_qa_reasons = []; scene.video_qa_confidence = 0; scene.scene_status = 'PLANNED'; scene.asset_original = ''; scene.asset_timeline = ''; scene.manual_qa_approved = false; scene.manual_qa_reviewed_at = null;
      }
    }
    if (prompt !== scene.prompt) {
      scene.original_prompt ||= scene.prompt;
      scene.prompt = prompt;
      scene.manual_prompt_override = true;
      scene.generation_status = 'planned'; scene.qa_status = 'PENDING'; scene.qa_reasons = []; scene.qa_confidence = 0; scene.video_qa_status = 'PENDING'; scene.video_qa_reasons = []; scene.video_qa_confidence = 0; scene.scene_status = 'PROMPT_READY'; scene.manual_qa_approved = false; scene.manual_qa_reviewed_at = null;
    }
    if (motion !== (scene.motion || scene.suggested_motion) || zoom !== scene.zoom_strength || payload.focus_target !== undefined) {
      scene.original_motion ||= scene.motion || scene.suggested_motion;
      scene.original_zoom_strength ||= scene.zoom_strength;
      scene.original_focus_target ||= scene.focus_target;
      scene.motion = motion; scene.suggested_motion = motion; scene.zoom_strength = zoom;
      if (payload.focus_target !== undefined) scene.focus_target = String(payload.focus_target).trim().slice(0, 500);
      scene.manual_motion_override = true;
      scene.asset_timeline = '';
    }
    for (const field of ['visual_subject', 'shot_type', 'camera_direction']) {
      if (payload[field] !== undefined && String(payload[field]).trim() !== scene[field]) {
        scene[`original_${field}`] ||= scene[field] || '';
        scene[field] = String(payload[field]).trim().slice(0, 500);
        scene[`manual_${field}_override`] = true;
      }
    }
    if (payload.reference_selection !== undefined && JSON.stringify(referenceSelection) !== JSON.stringify(scene.reference_selection)) {
      scene.original_reference_selection ||= scene.reference_selection || [];
      scene.reference_selection = referenceSelection;
      scene.reference_ids = referenceSelection;
      scene.manual_reference_override = true;
      scene.generation_status = 'planned'; scene.qa_status = 'PENDING'; scene.scene_status = 'PROMPT_READY'; scene.manual_qa_approved = false; scene.manual_qa_reviewed_at = null;
    }
    scene.manual_override = Boolean(scene.manual_media_override || scene.manual_prompt_override || scene.manual_motion_override || scene.manual_reference_override || scene.manual_flow_override || scene.manual_visual_subject_override || scene.manual_shot_type_override || scene.manual_camera_direction_override);
    await atomicWriteJson(sceneManifestPath(loaded.paths.artifacts), manifest);
    const promptDescriptors = (prompt !== before.prompt || mediaType !== before.media_type) ? await syncPrompt(loaded, scene, prompt) : [];
    const generationChanged = prompt !== before.prompt || mediaType !== before.media_type || JSON.stringify(referenceSelection) !== JSON.stringify(before.reference_selection) || scene.flow_generation_disabled !== before.flow_generation_disabled;
    const renderChanged = generationChanged || motion !== before.motion || zoom !== before.zoom_strength || scene.focus_target !== before.focus_target;
    if (generationChanged) invalidate(loaded.state, 'visuals');
    else if (renderChanged) invalidate(loaded.state, 'render');
    const historyDescriptors = (scene.generation_history || []).map(entry => ({
      id: `visual.history.${scene.id}.${entry.id}`,
      kind: 'visual-history',
      path: resolveInside(loaded.paths.projectDir, entry.path),
      mime: entry.asset_type === 'VIDEO' ? 'video/mp4' : 'image/png',
    }));
    await registerSceneFiles(store, id, loaded, [...promptDescriptors, ...historyDescriptors]);
    await store.saveState(id, loaded.state);
    await store.event(id, 'scene.edited', { sceneId, generationChanged, renderChanged });
    return scene;
  } finally { await store.releaseLock(id, token); }
}

export async function saveBudgetSettings(store, id, payload) {
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    const manifest = await readSceneManifest(loaded.paths.artifacts);
    const before = new Map(manifest.scenes.map(scene => [scene.id, scene.media_type]));
    loaded.config.budget = normalizeBudgetConfig({ ...loaded.config.budget, ...payload });
    const planned = applyBudgetPlan(manifest.scenes, loaded.config.budget);
    const changed = [];
    for (const scene of manifest.scenes) {
      if (before.get(scene.id) !== scene.media_type) {
        changed.push(scene.id);
        scene.asset_timeline = '';
        scene.generation_status = 'planned';
        scene.qa_status = 'PENDING';
        scene.scene_status = 'PLANNED';
      }
    }
    manifest.budget = planned.report;
    await atomicWriteJson(loaded.paths.config, loaded.config);
    await atomicWriteJson(sceneManifestPath(loaded.paths.artifacts), manifest);
    if (changed.length) invalidate(loaded.state, 'prompting');
    await registerSceneFiles(store, id, loaded, []);
    await store.saveState(id, loaded.state);
    await store.event(id, 'budget.updated', { profile: loaded.config.budget.profile, changedScenes: changed });
    return { config: loaded.config.budget, report: planned.report, changedScenes: changed };
  } finally { await store.releaseLock(id, token); }
}

export async function setManualQaMode(store, id, enabled) {
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    loaded.config.qa = { ...(loaded.config.qa || {}), manualReviewMode: enabled === true };
    await atomicWriteJson(loaded.paths.config, loaded.config);
    invalidate(loaded.state, 'qa');
    await store.saveState(id, loaded.state);
    await store.event(id, 'qa.manual_mode_changed', { enabled: loaded.config.qa.manualReviewMode });
    return { enabled: loaded.config.qa.manualReviewMode };
  } finally { await store.releaseLock(id, token); }
}

function boundedNumber(value, fallback, minimum, maximum, label) {
  const number = value === undefined || value === '' ? fallback : Number(value);
  if (!Number.isFinite(number) || number < minimum || number > maximum) throw new ValidationError(`${label} không hợp lệ.`);
  return number;
}

export async function saveProductionSettings(store, id, payload) {
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    const previousSubtitles = JSON.stringify(loaded.config.subtitles || {});
    const audio = { ...(loaded.config.audio || {}) };
    Object.assign(audio, {
      targetLufs: boundedNumber(payload.targetLufs, audio.targetLufs ?? -16, -24, -10, 'Mức âm lượng lời đọc'),
      peakLimitDb: boundedNumber(payload.peakLimitDb, audio.peakLimitDb ?? -1.5, -6, -0.1, 'Giới hạn peak'),
      musicEnabled: payload.musicEnabled === true,
      musicGainDb: boundedNumber(payload.musicGainDb, audio.musicGainDb ?? -15, -40, 0, 'Âm lượng nhạc'),
      duckingEnabled: payload.duckingEnabled !== false,
      duckingStrength: boundedNumber(payload.duckingStrength, audio.duckingStrength ?? 8, 1, 20, 'Độ ducking'),
      fadeInSeconds: boundedNumber(payload.fadeInSeconds, audio.fadeInSeconds ?? 2, 0, 30, 'Fade in'),
      fadeOutSeconds: boundedNumber(payload.fadeOutSeconds, audio.fadeOutSeconds ?? 3, 0, 30, 'Fade out'),
      sfxEvents: Array.isArray(audio.sfxEvents) ? audio.sfxEvents : [],
    });
    const descriptors = [];
    if (payload.music?.data) {
      if (!/\.(wav|mp3|m4a|aac|ogg|flac)$/i.test(payload.music.name || '') || !/^[A-Za-z0-9+/=\r\n]+$/.test(payload.music.data)) throw new ValidationError('Nhạc nền phải là WAV, MP3, M4A, AAC, OGG hoặc FLAC.');
      const buffer = Buffer.from(payload.music.data, 'base64');
      if (!buffer.length || buffer.length > 100_000_000) throw new ValidationError('Tệp nhạc nền tối đa 100 MB.');
      const extension = path.extname(payload.music.name).toLowerCase();
      const target = path.join(loaded.paths.input, 'music', `background${extension}`);
      await ensureDir(path.dirname(target));
      await atomicWriteFile(target, buffer);
      audio.musicPath = `input/music/background${extension}`;
      audio.musicEnabled = true;
      descriptors.push({ id: 'audio.music', kind: 'background-music', path: target });
    }
    loaded.config.audio = audio;
    if (audio.musicEnabled && !audio.musicPath) throw new ValidationError('Hãy chọn một tệp nhạc trước khi bật nhạc nền.');
    loaded.config.subtitles = {
      ...(loaded.config.subtitles || {}),
      enabled: payload.subtitlesEnabled !== false,
      maxCharactersPerLine: Math.round(boundedNumber(payload.maxCharactersPerLine, loaded.config.subtitles?.maxCharactersPerLine ?? 42, 20, 60, 'Số ký tự mỗi dòng')),
      maxLines: Math.round(boundedNumber(payload.maxLines, loaded.config.subtitles?.maxLines ?? 2, 1, 2, 'Số dòng phụ đề')),
      minimumCueMs: Math.round(boundedNumber(payload.minimumCueMs, loaded.config.subtitles?.minimumCueMs ?? 700, 300, 3000, 'Thời lượng phụ đề')),
      safeMarginPercent: boundedNumber(payload.safeMarginPercent, loaded.config.subtitles?.safeMarginPercent ?? 5, 0, 15, 'Lề an toàn'),
    };
    loaded.config.qa = { ...(loaded.config.qa || {}), strictWarnings: payload.strictWarnings === true };
    await atomicWriteJson(loaded.paths.config, loaded.config);
    invalidate(loaded.state, previousSubtitles !== JSON.stringify(loaded.config.subtitles) ? 'subtitles' : 'render');
    if (descriptors.length) await store.registerArtifacts(id, 'input', descriptors, loaded.state);
    await store.saveState(id, loaded.state);
    await store.event(id, 'production.settings_updated', { musicEnabled: audio.musicEnabled, subtitlesEnabled: loaded.config.subtitles.enabled });
    return { audio: loaded.config.audio, subtitles: loaded.config.subtitles, qa: { strictWarnings: loaded.config.qa.strictWarnings } };
  } finally { await store.releaseLock(id, token); }
}

export async function rewriteScenePrompt(store, id, sceneId) {
  const loaded = await store.load(id);
  const manifest = await readSceneManifest(loaded.paths.artifacts);
  const scene = sceneOrThrow(manifest, sceneId);
  const ai = await intelligenceContext(store.rootDir, loaded.config);
  if (!ai) throw new ValidationError('Chưa bật dịch vụ AI để viết lại prompt.');
  const index = manifest.scenes.indexOf(scene);
  const response = await ai.json(
    'Rewrite one production-ready English Google Flow prompt. Return {text:string}. Keep the exact narration beat, media type, subject and historical period. Use adjacent scenes only for continuity. Do not alter timing and do not generate media.',
    { scene, previousScene: manifest.scenes[index - 1] || null, nextScene: manifest.scenes[index + 1] || null, styleBible: loaded.project.metadata?.visualStyle || '', historicalPeriod: loaded.project.metadata?.era || '' },
    { validate: value => typeof value.text === 'string' && value.text.trim().length >= 20 && value.text.length <= 12000 },
  );
  await saveSceneEdits(store, id, sceneId, { prompt: response.text });
  return { text: response.text.trim() };
}

export async function setSceneApproval(store, id, sceneId, approved) {
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    const manifest = await readSceneManifest(loaded.paths.artifacts);
    const scene = sceneOrThrow(manifest, sceneId);
    const assetType = scene.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE';
    const raw = assetAbsolutePath(loaded.paths.artifacts, scene.id, assetType, 'raw');
    const approvedPath = assetAbsolutePath(loaded.paths.artifacts, scene.id, assetType, 'approved');
    const descriptors = [];
    if (approved) {
      await copyFileAtomic(raw, approvedPath);
      scene.qa_status = 'PASSED'; scene.scene_status = 'APPROVED'; scene.asset_original = assetRelativePath(scene.id, assetType, 'approved'); scene.manual_qa_approved = true; scene.manual_qa_reviewed_at = new Date().toISOString();
      descriptors.push({ id: `visual.approved.${scene.id}`, kind: 'visual-approved', path: approvedPath, mime: assetType === 'VIDEO' ? 'video/mp4' : 'image/png' });
    } else {
      scene.qa_status = 'FAILED'; scene.scene_status = 'QA_FAILED'; scene.manual_qa_approved = false; scene.manual_qa_reviewed_at = new Date().toISOString();
    }
    await atomicWriteJson(sceneManifestPath(loaded.paths.artifacts), manifest);
    invalidate(loaded.state, 'render');
    await registerSceneFiles(store, id, loaded, descriptors);
    await store.saveState(id, loaded.state);
    await store.event(id, approved ? 'scene.approved' : 'scene.rejected', { sceneId });
    return scene;
  } finally { await store.releaseLock(id, token); }
}

export async function importPersonalVideo(store, id, sceneId, payload) {
  const token = await store.acquireLock(id);
  try {
    const name = String(payload?.name || '');
    if (!/\.(mp4|mov|webm|mkv)$/i.test(name) || typeof payload?.data !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(payload.data)) {
      throw new ValidationError('Video cá nhân phải là MP4, MOV, WebM hoặc MKV.');
    }
    const buffer = Buffer.from(payload.data, 'base64');
    if (!buffer.length || buffer.length > 120_000_000) throw new ValidationError('Video cá nhân tối đa 120 MB.');
    const loaded = await store.load(id);
    const manifest = await readSceneManifest(loaded.paths.artifacts);
    const scene = sceneOrThrow(manifest, sceneId);
    const previousType = scene.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE';
    const previousApproved = assetAbsolutePath(loaded.paths.artifacts, scene.id, previousType, 'approved');
    const previousRaw = assetAbsolutePath(loaded.paths.artifacts, scene.id, previousType, 'raw');
    scene.generation_history = await archiveSceneAsset(loaded.paths.artifacts, scene.id, await exists(previousApproved) ? previousApproved : previousRaw);

    const extension = path.extname(name).toLowerCase();
    const originalPath = path.join(loaded.paths.input, 'personal-videos', `${scene.id}-${Date.now()}${extension}`);
    await ensureDir(path.dirname(originalPath));
    await atomicWriteFile(originalPath, buffer);
    const source = await probeMedia(originalPath);
    if (!source.streams.some(stream => stream.codec_type === 'video')) throw new ValidationError('Tệp đã chọn không có luồng hình ảnh video hợp lệ.');

    const rawPath = assetAbsolutePath(loaded.paths.artifacts, scene.id, 'VIDEO', 'raw');
    const partialPath = `${rawPath}.${randomUUID()}.partial.mp4`;
    const width = Number(loaded.config.visual?.width || 1280);
    const height = Number(loaded.config.visual?.height || 720);
    const fps = Number(loaded.config.render?.fps || 30);
    await ensureDir(path.dirname(rawPath));
    try {
      await runFfmpeg(['-y', '-i', originalPath, '-map', '0:v:0', '-an', '-vf', `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,fps=${fps},format=yuv420p`, '-c:v', 'libx264', '-preset', loaded.config.render?.preset || 'veryfast', '-crf', String(loaded.config.render?.crf ?? 20), '-pix_fmt', 'yuv420p', '-movflags', '+faststart', partialPath], { cwd: loaded.paths.projectDir });
      await copyFileAtomic(partialPath, rawPath);
    } finally { await rm(partialPath, { force: true }).catch(() => {}); }

    const normalized = await probeMedia(rawPath);
    const personalVideoSha256 = await sha256File(rawPath);
    Object.assign(scene, {
      original_media_type: scene.original_media_type || scene.media_type,
      media_type: 'VIDEO', final_media_type: 'VIDEO', motion: 'hold', suggested_motion: 'hold',
      manual_media_override: true, manual_override: true, locked: true,
      flow_generation_disabled: true, manual_flow_override: true,
      generation_mode: 'PERSONAL_VIDEO', generation_status: 'generated', scene_status: 'GENERATED',
      qa_status: 'PENDING', qa_reasons: [], qa_confidence: 0,
      video_qa_status: 'PENDING', video_qa_reasons: [], video_qa_confidence: 0,
      manual_qa_approved: false, manual_qa_reviewed_at: null,
      asset_original: assetRelativePath(scene.id, 'VIDEO'), asset_path: assetRelativePath(scene.id, 'VIDEO'), asset_timeline: '',
      personal_video_path: path.relative(loaded.paths.projectDir, originalPath).replaceAll('\\', '/'),
      personal_video_sha256: personalVideoSha256,
      source_duration_ms: Math.round(Number(normalized.format.duration || 0) * 1000),
      flow_video_duration_seconds: null, video_window_invalid: false,
    });
    await atomicWriteJson(sceneManifestPath(loaded.paths.artifacts), manifest);
    const promptDescriptors = await syncPrompt(loaded, scene, scene.prompt);
    const promptManifest = await readJson(path.join(loaded.paths.artifacts, 'prompts', 'prompts.json'));
    const prompt = promptManifest.prompts.find(item => item.sceneId === scene.id);
    const jobsPath = path.join(loaded.paths.artifacts, 'visuals', 'jobs.json');
    const jobs = await readJson(jobsPath, { schemaVersion: 2, provider: loaded.config.providers.visual, jobs: {} });
    jobs.jobs ||= {};
    jobs.jobs[scene.id] = {
      sceneId: scene.id, status: 'succeeded', flowGenerationStatus: 'succeeded', attempts: 0, retryCount: 0,
      mediaType: 'VIDEO', assetType: 'VIDEO', provider: 'personal-upload', prompt: prompt?.text || scene.prompt,
      promptHash: prompt?.promptHash || '', generationFingerprint: sha256Object({ personalVideoSha256, mediaType: 'VIDEO' }),
      generatedAssetPath: assetRelativePath(scene.id, 'VIDEO'), outputPath: assetRelativePath(scene.id, 'VIDEO'), qaStatus: 'PENDING', error: null,
    };
    await atomicWriteJson(jobsPath, jobs);
    invalidate(loaded.state, 'qa');
    await registerSceneFiles(store, id, loaded, promptDescriptors);
    await store.registerArtifacts(id, 'visuals', [
      { id: 'visuals.jobs', kind: 'visual-job-state', path: jobsPath },
      { id: `visual.raw.${scene.id}`, kind: 'visual-raw', path: rawPath, mime: 'video/mp4', metadata: { sceneId: scene.id, provider: 'personal-upload', assetType: 'VIDEO' } },
    ], loaded.state);
    await store.registerArtifacts(id, 'input', [{ id: `input.personal-video.${scene.id}`, kind: 'personal-video-original', path: originalPath, mime: 'video/' + (extension === '.mov' ? 'quicktime' : extension.slice(1)) }], loaded.state);
    await store.saveState(id, loaded.state);
    await store.event(id, 'scene.personal_video_imported', { sceneId, sourceDurationMs: scene.source_duration_ms });
    return scene;
  } finally { await store.releaseLock(id, token); }
}

export async function importPersonalImage(store, id, sceneId, payload) {
  const token = await store.acquireLock(id);
  try {
    const name = String(payload?.name || '');
    if (!/\.(png|jpe?g|webp)$/i.test(name) || typeof payload?.data !== 'string' || !/^[A-Za-z0-9+/=\r\n]+$/.test(payload.data)) {
      throw new ValidationError('Ảnh cá nhân phải là PNG, JPG, JPEG hoặc WebP.');
    }
    const buffer = Buffer.from(payload.data, 'base64');
    if (!buffer.length || buffer.length > 40_000_000) throw new ValidationError('Ảnh cá nhân tối đa 40 MB.');
    const loaded = await store.load(id);
    const manifest = await readSceneManifest(loaded.paths.artifacts);
    const scene = sceneOrThrow(manifest, sceneId);
    const previousType = scene.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE';
    const previousApproved = assetAbsolutePath(loaded.paths.artifacts, scene.id, previousType, 'approved');
    const previousRaw = assetAbsolutePath(loaded.paths.artifacts, scene.id, previousType, 'raw');
    scene.generation_history = await archiveSceneAsset(loaded.paths.artifacts, scene.id, await exists(previousApproved) ? previousApproved : previousRaw);

    const extension = path.extname(name).toLowerCase();
    const originalPath = path.join(loaded.paths.input, 'personal-images', `${scene.id}-${Date.now()}${extension}`);
    await ensureDir(path.dirname(originalPath));
    await atomicWriteFile(originalPath, buffer);
    const width = Number(loaded.config.visual?.width || 1280);
    const height = Number(loaded.config.visual?.height || 720);
    let normalized;
    try {
      normalized = await sharp(buffer).rotate().resize(width, height, { fit: 'cover', position: 'attention' }).png().toBuffer();
    } catch { throw new ValidationError('Không đọc được tệp ảnh đã chọn.'); }
    const rawPath = assetAbsolutePath(loaded.paths.artifacts, scene.id, 'IMAGE', 'raw');
    await atomicWriteFile(rawPath, normalized);
    const personalImageSha256 = await sha256File(rawPath);
    const mediaType = scene.media_type === 'VIDEO' ? 'IMAGE_MOTION' : scene.media_type;
    const safeMediaType = ['IMAGE', 'IMAGE_MOTION', 'MAP', 'GRAPHIC'].includes(mediaType) ? mediaType : 'IMAGE_MOTION';
    Object.assign(scene, {
      original_media_type: scene.original_media_type || scene.media_type,
      media_type: safeMediaType, final_media_type: safeMediaType,
      motion: safeMediaType === 'IMAGE' ? 'hold' : (scene.motion === 'hold' ? 'slow_zoom_in' : scene.motion || 'slow_zoom_in'),
      suggested_motion: safeMediaType === 'IMAGE' ? 'hold' : (scene.suggested_motion === 'hold' ? 'slow_zoom_in' : scene.suggested_motion || 'slow_zoom_in'),
      manual_media_override: true, manual_override: true, locked: true,
      flow_generation_disabled: true, manual_flow_override: true,
      generation_mode: 'PERSONAL_IMAGE', generation_status: 'generated', scene_status: 'GENERATED',
      qa_status: 'PENDING', qa_reasons: [], qa_confidence: 0,
      video_qa_status: 'PENDING', video_qa_reasons: [], video_qa_confidence: 0,
      manual_qa_approved: false, manual_qa_reviewed_at: null,
      asset_original: assetRelativePath(scene.id, 'IMAGE'), asset_path: assetRelativePath(scene.id, 'IMAGE'), asset_timeline: '',
      personal_image_path: path.relative(loaded.paths.projectDir, originalPath).replaceAll('\\', '/'),
      personal_image_sha256: personalImageSha256,
      source_duration_ms: null, flow_video_duration_seconds: null, video_window_invalid: false,
    });
    await atomicWriteJson(sceneManifestPath(loaded.paths.artifacts), manifest);
    const promptDescriptors = await syncPrompt(loaded, scene, scene.prompt);
    const promptManifest = await readJson(path.join(loaded.paths.artifacts, 'prompts', 'prompts.json'));
    const prompt = promptManifest.prompts.find(item => item.sceneId === scene.id);
    const jobsPath = path.join(loaded.paths.artifacts, 'visuals', 'jobs.json');
    const jobs = await readJson(jobsPath, { schemaVersion: 2, provider: loaded.config.providers.visual, jobs: {} });
    jobs.jobs ||= {};
    jobs.jobs[scene.id] = {
      sceneId: scene.id, status: 'succeeded', flowGenerationStatus: 'succeeded', attempts: 0, retryCount: 0,
      mediaType: safeMediaType, assetType: 'IMAGE', provider: 'personal-upload', prompt: prompt?.text || scene.prompt,
      promptHash: prompt?.promptHash || '', generationFingerprint: sha256Object({ personalImageSha256, mediaType: safeMediaType }),
      generatedAssetPath: assetRelativePath(scene.id, 'IMAGE'), outputPath: assetRelativePath(scene.id, 'IMAGE'), qaStatus: 'PENDING', error: null,
    };
    await atomicWriteJson(jobsPath, jobs);
    invalidate(loaded.state, 'qa');
    await registerSceneFiles(store, id, loaded, promptDescriptors);
    await store.registerArtifacts(id, 'visuals', [
      { id: 'visuals.jobs', kind: 'visual-job-state', path: jobsPath },
      { id: `visual.raw.${scene.id}`, kind: 'visual-raw', path: rawPath, mime: 'image/png', metadata: { sceneId: scene.id, provider: 'personal-upload', assetType: 'IMAGE' } },
    ], loaded.state);
    await store.registerArtifacts(id, 'input', [{ id: `input.personal-image.${scene.id}`, kind: 'personal-image-original', path: originalPath, mime: extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg' }], loaded.state);
    await store.saveState(id, loaded.state);
    await store.event(id, 'scene.personal_image_imported', { sceneId });
    return scene;
  } finally { await store.releaseLock(id, token); }
}

export async function restoreSceneAsset(store, id, sceneId, historyId) {
  const token = await store.acquireLock(id);
  try {
    const loaded = await store.load(id);
    const manifest = await readSceneManifest(loaded.paths.artifacts);
    const scene = sceneOrThrow(manifest, sceneId);
    let history = await listSceneAssetHistory(loaded.paths.artifacts, sceneId);
    const selected = history.find(entry => entry.id === historyId) || history.at(-1);
    if (!selected) throw new ValidationError('Cảnh chưa có phiên bản cũ để khôi phục.');
    const expectedType = generatedAssetType(scene, loaded.config.providers.visual);
    if (selected.asset_type !== expectedType) throw new ValidationError('Phiên bản cũ không tương thích với loại media hiện tại.');
    const approvedPath = assetAbsolutePath(loaded.paths.artifacts, scene.id, expectedType, 'approved');
    const rawPath = assetAbsolutePath(loaded.paths.artifacts, scene.id, expectedType, 'raw');
    await archiveSceneAsset(loaded.paths.artifacts, scene.id, approvedPath);
    const source = resolveInside(loaded.paths.projectDir, selected.path);
    await copyFileAtomic(source, rawPath);
    await copyFileAtomic(source, approvedPath);
    history = await listSceneAssetHistory(loaded.paths.artifacts, sceneId);
    Object.assign(scene, { asset_original: assetRelativePath(scene.id, expectedType, 'approved'), asset_timeline: '', generation_status: 'generated', qa_status: 'PASSED', scene_status: 'APPROVED', generation_history: history });
    await atomicWriteJson(sceneManifestPath(loaded.paths.artifacts), manifest);
    invalidate(loaded.state, 'render');
    const historyDescriptors = history.map(entry => ({ id: `visual.history.${scene.id}.${entry.id}`, kind: 'visual-history', path: resolveInside(loaded.paths.projectDir, entry.path), mime: entry.asset_type === 'VIDEO' ? 'video/mp4' : 'image/png' }));
    await registerSceneFiles(store, id, loaded, [
      { id: `visual.raw.${scene.id}`, kind: 'visual-raw', path: rawPath, mime: expectedType === 'VIDEO' ? 'video/mp4' : 'image/png' },
      { id: `visual.approved.${scene.id}`, kind: 'visual-approved', path: approvedPath, mime: expectedType === 'VIDEO' ? 'video/mp4' : 'image/png' },
      ...historyDescriptors,
    ]);
    await store.saveState(id, loaded.state);
    await store.event(id, 'scene.asset_restored', { sceneId, historyId: selected.id });
    return scene;
  } finally { await store.releaseLock(id, token); }
}

export async function resetSceneToAi(store, id, sceneId) {
  const loaded = await store.load(id);
  const manifest = await readSceneManifest(loaded.paths.artifacts);
  const scene = sceneOrThrow(manifest, sceneId);
  const payload = {
    media_type: scene.original_media_type || scene.media_type,
    prompt: scene.original_prompt || scene.prompt,
    motion: scene.original_motion || (scene.original_media_type === 'VIDEO' || scene.original_media_type === 'IMAGE' ? 'hold' : 'slow_zoom_in'),
    zoom_strength: scene.original_zoom_strength || 4,
    focus_target: scene.original_focus_target || scene.focus_target,
    visual_subject: scene.original_visual_subject || scene.visual_subject,
    shot_type: scene.original_shot_type || scene.shot_type,
    camera_direction: scene.original_camera_direction || scene.camera_direction,
    reference_selection: scene.original_reference_selection || [],
  };
  await saveSceneEdits(store, id, sceneId, payload);
  const token = await store.acquireLock(id);
  try {
    const refreshed = await store.load(id);
    const overridePath = path.join(refreshed.paths.input, 'prompt-overrides.json');
    const overrides = await readJson(overridePath, {});
    delete overrides[sceneId];
    await atomicWriteJson(overridePath, overrides);
    const canonical = await updateSceneManifest(refreshed.paths.artifacts, value => {
      const target = sceneOrThrow(value, sceneId);
      for (const key of Object.keys(target).filter(key => /^manual_.*_override$/.test(key))) target[key] = false;
      target.manual_override = false;
      target.locked = false;
      target.flow_generation_disabled = false;
      target.manual_flow_override = false;
      target.generation_mode = target.media_type === 'VIDEO' ? 'FLOW_VIDEO' : 'FLOW_IMAGE';
      delete target.personal_video_path;
      delete target.personal_video_sha256;
      delete target.personal_image_path;
      delete target.personal_image_sha256;
      return value;
    });
    await registerSceneFiles(store, id, refreshed, []);
    await store.saveState(id, refreshed.state);
    await store.event(id, 'scene.reset_to_ai', { sceneId });
    return sceneOrThrow(canonical, sceneId);
  } finally { await store.releaseLock(id, token); }
}
