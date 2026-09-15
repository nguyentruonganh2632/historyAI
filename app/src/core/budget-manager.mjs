import { sha256Object } from './fs.mjs';

export const BUDGET_PROFILES = Object.freeze({
  ECONOMY: { preferredVideoRatio: 0.15 },
  BALANCED: { preferredVideoRatio: 0.28 },
  CINEMATIC: { preferredVideoRatio: 0.50 },
  CUSTOM: { preferredVideoRatio: 0.28 },
});

export function normalizeBudgetConfig(value = {}) {
  const profile = BUDGET_PROFILES[value.profile] ? value.profile : 'BALANCED';
  const defaults = BUDGET_PROFILES[profile];
  const number = (input, fallback, minimum = 0) => Number.isFinite(Number(input)) ? Math.max(minimum, Number(input)) : fallback;
  return {
    profile,
    preferredVideoRatio: Math.min(1, number(value.preferredVideoRatio, defaults.preferredVideoRatio)),
    maxVideoScenes: value.maxVideoScenes === null || value.maxVideoScenes === '' || value.maxVideoScenes === undefined ? null : Math.floor(number(value.maxVideoScenes, null)),
    maxVideoSeconds: value.maxVideoSeconds === null || value.maxVideoSeconds === '' || value.maxVideoSeconds === undefined ? null : number(value.maxVideoSeconds, null),
    maxFlowCredits: value.maxFlowCredits === null || value.maxFlowCredits === '' || value.maxFlowCredits === undefined ? null : number(value.maxFlowCredits, null),
    imageCostUnit: number(value.imageCostUnit, 1, 0.001),
    videoCostUnit: number(value.videoCostUnit, 8, 0.001),
    enforceManualOverrides: value.enforceManualOverrides === true,
    openingVideoEnabled: value.openingVideoEnabled !== false,
    openingVideoMinSeconds: Math.min(20, number(value.openingVideoMinSeconds, 10, 0)),
    openingVideoMaxSeconds: Math.min(20, number(value.openingVideoMaxSeconds, 20, 0)),
  };
}

function baseMedia(scene) {
  if (scene.media_type === 'MAP' || scene.media_type === 'GRAPHIC') return scene.media_type;
  if (scene.motion_score <= 30) return scene.durationMs < 1500 ? 'IMAGE' : 'IMAGE_MOTION';
  return 'IMAGE_MOTION';
}

function videoCandidate(scene) {
  if (scene.durationMs < 2300) return false;
  if (scene.motion_score >= 76) return true;
  return scene.motion_score >= 56 && scene.importance_score >= 70;
}

function candidateScore(scene) {
  return scene.motion_score * 0.58 + scene.importance_score * 0.42 + Math.min(8, scene.durationMs / 1000);
}

export function applyBudgetPlan(scenes, rawConfig = {}) {
  const config = normalizeBudgetConfig(rawConfig);
  const automatic = scenes.filter(scene => !scene.manual_media_override && !scene.locked);
  const candidates = automatic.filter(videoCandidate).sort((a, b) => candidateScore(b) - candidateScore(a) || a.index - b.index);
  const protectedVideos = scenes.filter(scene => (scene.manual_media_override || scene.locked) && scene.media_type === 'VIDEO');
  const desired = Math.round(scenes.length * config.preferredVideoRatio);
  const maxCount = Math.max(0, Math.min((config.maxVideoScenes ?? Number.POSITIVE_INFINITY) - protectedVideos.length, desired - protectedVideos.length));
  let automaticVideoSeconds = protectedVideos.reduce((sum, scene) => sum + scene.durationMs / 1000, 0);
  let estimatedCost = scenes.reduce((sum, scene) => sum + ((scene.manual_media_override || scene.locked) && scene.media_type === 'VIDEO' ? config.videoCostUnit : config.imageCostUnit), 0);
  let chosen = 0;
  const selected = new Set();
  for (const scene of candidates) {
    const seconds = scene.durationMs / 1000;
    const addedCost = config.videoCostUnit - config.imageCostUnit;
    if (chosen >= maxCount) continue;
    if (config.maxVideoSeconds !== null && automaticVideoSeconds + seconds > config.maxVideoSeconds) continue;
    if (config.maxFlowCredits !== null && estimatedCost + addedCost > config.maxFlowCredits) continue;
    selected.add(scene.id); chosen += 1; automaticVideoSeconds += seconds; estimatedCost += addedCost;
  }
  for (const scene of scenes) {
    scene.auto_media_type ||= scene.media_type;
    if (!scene.manual_media_override && !scene.locked) {
      scene.media_type = selected.has(scene.id) ? 'VIDEO' : baseMedia(scene);
      scene.final_media_type = scene.media_type;
      scene.generation_mode = scene.media_type === 'VIDEO' ? 'FLOW_VIDEO' : 'FLOW_IMAGE';
      scene.asset_path = `artifacts/visuals/raw/${scene.id}.${scene.media_type === 'VIDEO' ? 'mp4' : 'png'}`;
      if (scene.media_type === 'VIDEO' || scene.media_type === 'IMAGE') scene.motion = scene.suggested_motion = 'hold';
      else if (scene.suggested_motion === 'hold' && scene.media_type === 'IMAGE_MOTION') scene.motion = scene.suggested_motion = 'slow_zoom_in';
    } else scene.final_media_type = scene.media_type;
    scene.budget_cost_estimate = scene.media_type === 'VIDEO' ? config.videoCostUnit : config.imageCostUnit;
  }
  return { scenes, config, report: budgetReport({ scenes }, config) };
}

export function budgetReport(manifest, rawConfig = {}) {
  const config = normalizeBudgetConfig(rawConfig);
  const scenes = manifest?.scenes || [];
  const counts = Object.fromEntries(['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'MAP', 'GRAPHIC'].map(type => [type, scenes.filter(scene => scene.media_type === type).length]));
  const sceneCost = scene => scene.budget_cost_estimate > 0 ? scene.budget_cost_estimate : (scene.media_type === 'VIDEO' ? config.videoCostUnit : config.imageCostUnit);
  const estimatedTotal = scenes.reduce((sum, scene) => sum + sceneCost(scene), 0);
  const used = scenes.filter(scene => ['generated', 'succeeded'].includes(scene.generation_status) || ['APPROVED', 'RENDERED'].includes(scene.scene_status)).reduce((sum, scene) => sum + sceneCost(scene), 0);
  const total = config.maxFlowCredits ?? estimatedTotal;
  const manualVideoSeconds = scenes.filter(scene => scene.media_type === 'VIDEO').reduce((sum, scene) => sum + scene.durationMs / 1000, 0);
  const openingVideoCoverageSeconds = Number(scenes[0]?.opening_video_coverage_seconds || 0);
  const warnings = [];
  if (config.maxVideoScenes !== null && counts.VIDEO > config.maxVideoScenes) warnings.push('Manual selection exceeds project video scene budget.');
  if (config.maxVideoSeconds !== null && manualVideoSeconds > config.maxVideoSeconds) warnings.push('Manual selection exceeds project video seconds budget.');
  if (config.maxFlowCredits !== null && estimatedTotal > config.maxFlowCredits) warnings.push('Manual selections make estimated Flow usage exceed the project budget.');
  return {
    profile: config.profile, counts, scenes: scenes.length,
    videoSeconds: Number(manualVideoSeconds.toFixed(3)),
    openingVideoEnabled: config.openingVideoEnabled,
    openingVideoMinSeconds: config.openingVideoMinSeconds,
    openingVideoMaxSeconds: config.openingVideoMaxSeconds,
    openingVideoCoverageSeconds,
    budget_total: total, budget_used: used, budget_remaining: Math.max(0, total - used),
    estimated_remaining_cost: Math.max(0, estimatedTotal - used), estimated_total_cost: estimatedTotal,
    unitNote: 'Configurable estimated cost units; not a live Google Flow price.', warnings,
    fingerprint: sha256Object({ config, scenes: scenes.map(scene => ({ id: scene.id, media: scene.media_type, cost: scene.budget_cost_estimate })) }),
  };
}
