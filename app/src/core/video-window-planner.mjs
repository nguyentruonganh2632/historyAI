export const FLOW_VIDEO_DURATIONS_MS = Object.freeze([4000, 6000, 8000, 10000]);

export function nearestFlowVideoDurationMs(timelineDurationMs) {
  return FLOW_VIDEO_DURATIONS_MS.reduce((best, value) => (
    Math.abs(value - timelineDurationMs) < Math.abs(best - timelineDurationMs) ? value : best
  ));
}

function candidateEndIndexes(scenes, startIndex) {
  const result = [];
  for (let endIndex = startIndex; endIndex < scenes.length; endIndex += 1) {
    if (endIndex > startIndex && (scenes[endIndex].locked || scenes[endIndex].manual_media_override || scenes[endIndex].flow_generation_disabled || ['MAP', 'GRAPHIC'].includes(scenes[endIndex].media_type))) break;
    const durationMs = scenes[endIndex].endMs - scenes[startIndex].startMs;
    if (durationMs > 11_000) break;
    result.push({ endIndex, durationMs, flowDurationMs: nearestFlowVideoDurationMs(durationMs) });
  }
  return result;
}

function bestAutomaticWindow(scenes, startIndex) {
  const candidates = candidateEndIndexes(scenes, startIndex)
    .filter(item => item.durationMs >= 2800)
    .map(item => ({ ...item, mismatch: Math.abs(item.flowDurationMs - item.durationMs) / item.flowDurationMs }));
  const acceptable = candidates.filter(item => item.mismatch <= 0.12);
  // Stop at the first coherent supported window instead of swallowing extra
  // semantic changes merely to improve the duration match by a few percent.
  return acceptable[0] || null;
}

function decisionWindow(scenes, startIndex, decisions) {
  const anchor = scenes[startIndex];
  const decision = decisions.find(item => item?.anchorId === anchor.id);
  if (!decision) return null;
  const endIndex = scenes.findIndex((scene, index) => index >= startIndex && scene.id === decision.endId);
  if (endIndex < startIndex) return null;
  const durationMs = scenes[endIndex].endMs - anchor.startMs;
  const flowDurationMs = nearestFlowVideoDurationMs(durationMs);
  if (durationMs < 2800 || durationMs > 11_000 || Math.abs(flowDurationMs - durationMs) / flowDurationMs > 0.12) return null;
  return { endIndex, durationMs, flowDurationMs, mismatch: Math.abs(flowDurationMs - durationMs) / flowDurationMs, reason: decision.reason || '' };
}

function mergeWindow(windowScenes, flowDurationMs, reason = '') {
  const first = structuredClone(windowScenes[0]);
  const last = windowScenes.at(-1);
  const narration = windowScenes.map(scene => scene.narration.trim()).join(' ');
  const subjects = [...new Set(windowScenes.map(scene => scene.visual_subject || scene.primarySubject).filter(Boolean))].join('; then ');
  const durationMs = last.endMs - first.startMs;
  return {
    ...first,
    end: last.end,
    endMs: last.endMs,
    durationMs,
    narration,
    narrationExcerpt: narration,
    surroundingNarration: narration,
    sourceWordRange: [first.sourceWordRange?.[0], last.sourceWordRange?.[1]],
    primaryAction: windowScenes.map(scene => scene.primaryAction).filter(Boolean).join('; then '),
    primarySubject: subjects,
    visual_subject: subjects,
    focus_target: subjects,
    visualIntent: `Create one continuous documentary shot covering this complete spoken sequence: ${narration}`,
    requiredElements: [...new Set(windowScenes.flatMap(scene => scene.requiredElements || []))].slice(0, 6),
    media_type: 'VIDEO',
    original_media_type: 'VIDEO',
    auto_media_type: 'VIDEO',
    final_media_type: 'VIDEO',
    suggested_motion: 'hold',
    motion: 'hold',
    generation_mode: 'FLOW_VIDEO',
    flow_video_duration_seconds: flowDurationMs / 1000,
    video_span_scene_ids: windowScenes.map(scene => scene.id),
    video_window_reason: reason || 'Automatic Flow-duration window around a high-motion semantic beat.',
    video_retime_ratio: Number((durationMs / flowDurationMs).toFixed(4)),
  };
}

function openingPartition(scenes, rawPolicy = {}, preferredEndId = '') {
  if (rawPolicy.openingVideoEnabled === false || !scenes.length) return null;
  const minMs = Math.max(0, Math.min(20_000, Number(rawPolicy.openingVideoMinSeconds ?? 10) * 1000));
  const maxMs = Math.max(minMs, Math.min(20_000, Number(rawPolicy.openingVideoMaxSeconds ?? 20) * 1000));
  if (minMs <= 0 || scenes.at(-1).endMs - scenes[0].startMs < minMs) return null;
  const preferred = scenes.find(scene => scene.id === preferredEndId);
  const targetMs = preferred && preferred.endMs <= scenes[0].startMs + maxMs
    ? Math.max(minMs, preferred.endMs - scenes[0].startMs)
    : minMs;
  const paths = new Map([[0, []]]);
  const completions = [];
  for (let startIndex = 0; startIndex < scenes.length; startIndex += 1) {
    const path = paths.get(startIndex);
    if (!path) continue;
    for (let endIndex = startIndex; endIndex < scenes.length; endIndex += 1) {
      const windowScenes = scenes.slice(startIndex, endIndex + 1);
      if (windowScenes.some(scene => scene.manual_media_override || scene.locked || scene.flow_generation_disabled)) break;
      const durationMs = scenes[endIndex].endMs - scenes[startIndex].startMs;
      if (durationMs > 11_000) break;
      const flowDurationMs = nearestFlowVideoDurationMs(durationMs);
      if (durationMs < 2800 || Math.abs(flowDurationMs - durationMs) / flowDurationMs > 0.12) continue;
      const nextPath = [...path, { startIndex, endIndex, durationMs, flowDurationMs }];
      if (!paths.has(endIndex + 1)) paths.set(endIndex + 1, nextPath);
      const coverageMs = scenes[endIndex].endMs - scenes[0].startMs;
      if (coverageMs >= minMs && coverageMs <= maxMs) completions.push({ path: nextPath, endIndex, coverageMs });
    }
  }
  return completions.sort((a, b) => Math.abs(a.coverageMs - targetMs) - Math.abs(b.coverageMs - targetMs) || a.path.length - b.path.length)[0] || null;
}

export function planFlowVideoWindows(inputScenes, decisions = [], options = {}) {
  const scenes = structuredClone(inputScenes);
  const opening = openingPartition(scenes, options.openingVideo || {}, options.openingEndId || '');
  const openingDecisions = [];
  if (opening) {
    for (const window of opening.path) {
      for (let index = window.startIndex; index <= window.endIndex; index += 1) {
        Object.assign(scenes[index], {
          media_type: 'VIDEO', final_media_type: 'VIDEO', generation_mode: 'FLOW_VIDEO',
          suggested_motion: 'hold', motion: 'hold', opening_video: true,
        });
      }
      openingDecisions.push({
        anchorId: scenes[window.startIndex].id,
        endId: scenes[window.endIndex].id,
        reason: `Mở đầu bằng video liên tục; cửa sổ lời đọc ${(window.durationMs / 1000).toFixed(2)} giây khớp chế độ Flow ${window.flowDurationMs / 1000} giây.`,
      });
    }
  }
  const allDecisions = [...openingDecisions, ...decisions];
  const planned = [];
  for (let index = 0; index < scenes.length;) {
    const scene = scenes[index];
    if (scene.media_type !== 'VIDEO' || scene.locked || scene.manual_media_override || scene.flow_generation_disabled) {
      if (scene.media_type === 'VIDEO') {
        const flowDurationMs = nearestFlowVideoDurationMs(scene.durationMs);
        const mismatch = Math.abs(flowDurationMs - scene.durationMs) / flowDurationMs;
        Object.assign(scene, {
          flow_video_duration_seconds: flowDurationMs / 1000,
          video_span_scene_ids: [scene.id],
          video_retime_ratio: Number((scene.durationMs / flowDurationMs).toFixed(4)),
          video_window_invalid: mismatch > 0.12,
        });
      }
      planned.push(scene);
      index += 1;
      continue;
    }
    const choice = decisionWindow(scenes, index, allDecisions) || bestAutomaticWindow(scenes, index);
    if (!choice) {
      // Spending a native 4/6/8/10-second Flow generation on an incompatible
      // spoken window would either discard frames or visibly speed up footage.
      // Keep the narration clock and safely fall back to image motion instead.
      planned.push({
        ...scene, media_type: 'IMAGE_MOTION', final_media_type: 'IMAGE_MOTION',
        suggested_motion: 'pan_and_zoom', motion: 'pan_and_zoom', generation_mode: 'FLOW_IMAGE',
        flow_video_duration_seconds: null, video_span_scene_ids: [], video_retime_ratio: null,
        video_window_reason: 'Không có cửa sổ lời thoại nào đủ gần thời lượng video 4/6/8/10 giây; tự chuyển sang ảnh chuyển động để không cắt bỏ video.',
      });
      index += 1;
      continue;
    }
    planned.push(mergeWindow(scenes.slice(index, choice.endIndex + 1), choice.flowDurationMs, choice.reason));
    index = choice.endIndex + 1;
  }
  return planned.map((scene, index) => ({
    ...scene, index,
    opening_video_coverage_seconds: opening ? Number((opening.coverageMs / 1000).toFixed(3)) : 0,
  }));
}
