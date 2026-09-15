import { exists } from '../core/fs.mjs';

export async function validateVisualTimeline(manifest, assets, config = {}) {
  const issues = [];
  const warnings = [];
  const staticWarningMs = Number(config.staticWarningSeconds || 6) * 1000;
  let cursor = 0;
  for (const scene of manifest.scenes) {
    const asset = assets.find(item => item.scene.id === scene.id);
    if (scene.startMs > cursor) issues.push({ type: 'BLACK_GAP', scene_id: scene.id, start: cursor / 1000, end: scene.startMs / 1000 });
    if (scene.startMs < cursor) issues.push({ type: 'UNEXPECTED_OVERLAP', scene_id: scene.id, start: scene.startMs / 1000, end: cursor / 1000 });
    if (scene.endMs - scene.startMs !== scene.durationMs) issues.push({ type: 'DURATION_MISMATCH', scene_id: scene.id, expected_ms: scene.endMs - scene.startMs, actual_ms: scene.durationMs });
    if (!asset?.path || !await exists(asset.path)) issues.push({ type: 'MISSING_ASSET', scene_id: scene.id });
    if (scene.endMs > manifest.audioDurationMs) issues.push({ type: 'SCENE_NOT_RENDERABLE', scene_id: scene.id, reason: 'Scene extends beyond narration.' });
    const motion = scene.motion || scene.suggested_motion || 'hold';
    if (scene.media_type !== 'VIDEO' && scene.durationMs > staticWarningMs && motion === 'hold' && !scene.explicit_hold) {
      warnings.push({ type: 'FROZEN_VISUAL_TOO_LONG', scene_id: scene.id, duration_ms: scene.durationMs });
    }
    cursor = scene.endMs;
  }
  if (manifest.scenes[0]?.startMs !== 0) issues.push({ type: 'BLACK_GAP', start: 0, end: manifest.scenes[0].startMs / 1000 });
  if (cursor !== manifest.audioDurationMs) issues.push({ type: cursor < manifest.audioDurationMs ? 'BLACK_GAP' : 'DURATION_MISMATCH', start: Math.min(cursor, manifest.audioDurationMs) / 1000, end: Math.max(cursor, manifest.audioDurationMs) / 1000 });
  const report = { schemaVersion: 1, status: issues.length ? 'FAIL' : warnings.length ? 'WARN' : 'PASS', audioDurationMs: manifest.audioDurationMs, visualDurationMs: cursor, issues, warnings };
  return report;
}
