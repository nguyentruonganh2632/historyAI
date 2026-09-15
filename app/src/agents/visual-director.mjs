import path from 'node:path';
import { atomicWriteJson, readJson } from '../core/fs.mjs';
import { splitSemanticBeats } from './semantic-beat-splitter.mjs';
import { readSceneManifest, sceneManifestPath, validateSceneManifest } from '../core/scene-manifest.mjs';
import { applyVisualVariety, classifyVisual } from '../core/visual-variety.mjs';
import { applyBudgetPlan, budgetReport, normalizeBudgetConfig } from '../core/budget-manager.mjs';
import { loadStyleBible } from '../core/style-bible.mjs';
import { referenceCatalog, referencesForScene } from '../core/reference-manager.mjs';
import { planFlowVideoWindows } from '../core/video-window-planner.mjs';
import { isInvalidAiOutput } from '../providers/intelligence.mjs';

const SHOTS = [
  { framing: 'wide establishing shot', movement: 'subtle forward drift', lens: '35mm' },
  { framing: 'medium environmental portrait', movement: 'slow lateral drift', lens: '50mm' },
  { framing: 'detail-rich close view', movement: 'restrained push-in', lens: '65mm' },
  { framing: 'high-angle contextual view', movement: 'gentle parallax', lens: '40mm' },
];

const HIGH_MOTION = /(?:nã pháo|khai hỏa|xung phong|giao chiến|truy kích|tấn công|chiến đấu|phát nổ|chạy|lao|đâm|sụp đổ|firing|explod|attack|battle|chase|charge|crash|running)/iu;
const MEDIUM_MOTION = /(?:tiến vào|di chuyển|đổ bộ|rút lui|hành quân|bay|chèo|đi qua|crossed|approach|march|move|landed|retreat|sailed|flew)/iu;
const MAP_TERMS = /(?:bản đồ|địa hình|biên giới|tuyến đường|hành trình|từ .* đến|map|route|border|territory|journey from)/iu;
const GRAPHIC_TERMS = /(?:phần trăm|thống kê|so sánh|tăng|giảm|dân số|biểu đồ|percent|statistics|comparison|chart|population)/iu;
const IMPORTANT_TERMS = /(?:bước ngoặt|quyết định|cao trào|chiến thắng|thất bại|tử trận|đầu tiên|cuối cùng|turning point|decisive|victory|defeat|finally|first)/iu;

function addOpeningWordBoundary(beatManifest, words, budget) {
  if (!budget.openingVideoEnabled || !Array.isArray(words) || !words.length) return beatManifest;
  const targetMs = Math.round(budget.openingVideoMinSeconds * 1000);
  if (targetMs <= 0 || beatManifest.audioDurationMs < targetMs) return beatManifest;
  const beats = structuredClone(beatManifest.beats);
  if (beats.some(beat => Math.abs(beat.endMs - targetMs) <= 480)) return beatManifest;
  const containingIndex = beats.findIndex(beat => beat.startMs < targetMs && beat.endMs > targetMs);
  if (containingIndex < 0) return beatManifest;
  const beat = beats[containingIndex];
  const candidates = words.filter(word => word.index >= beat.startWord && word.index < beat.endWord && word.endMs > beat.startMs + 1000 && word.endMs < beat.endMs - 1000);
  const boundaryWord = candidates.sort((a, b) => Math.abs(a.endMs - targetMs) - Math.abs(b.endMs - targetMs))[0];
  if (!boundaryWord) return beatManifest;
  const narration = (start, end) => words.slice(start, end + 1).map(word => word.text).join(' ');
  const left = {
    ...beat, endWord: boundaryWord.index, endMs: boundaryWord.endMs,
    durationMs: boundaryWord.endMs - beat.startMs,
    narration: narration(beat.startWord, boundaryWord.index), boundaryReason: 'opening-video-boundary',
  };
  const right = {
    ...beat, startWord: boundaryWord.index + 1, startMs: boundaryWord.endMs,
    durationMs: beat.endMs - boundaryWord.endMs,
    narration: narration(boundaryWord.index + 1, beat.endWord),
  };
  const updated = [...beats.slice(0, containingIndex), left, right, ...beats.slice(containingIndex + 1)]
    .map((item, index) => ({ ...item, id: `beat-${String(index + 1).padStart(3, '0')}`, index }));
  return { ...beatManifest, beats: updated, beatCount: updated.length, openingBoundaryMs: boundaryWord.endMs };
}

function restoreComposedManualWindows(scenes, previousManifest) {
  const previousWindows = (previousManifest?.scenes || []).filter(scene => (scene.manual_override || scene.locked) && (scene.video_span_scene_ids?.length || 0) > 1);
  for (const previous of previousWindows) {
    const startIndex = scenes.findIndex(scene => scene.startMs === previous.startMs);
    if (startIndex < 0) continue;
    let endIndex = startIndex;
    while (endIndex < scenes.length && scenes[endIndex].endMs < previous.endMs) endIndex += 1;
    if (endIndex >= scenes.length || scenes[endIndex].endMs !== previous.endMs) continue;
    const fresh = scenes[startIndex];
    scenes.splice(startIndex, endIndex - startIndex + 1, {
      ...fresh, ...structuredClone(previous), index: startIndex,
      start: fresh.start, startMs: fresh.startMs,
    });
  }
  return scenes.map((scene, index) => ({ ...scene, index }));
}

function scoreAndRoute(scene) {
  const text = `${scene.narration} ${scene.primaryAction || ''}`;
  const motion_score = HIGH_MOTION.test(text) ? 88 : MEDIUM_MOTION.test(text) ? 58 : /(?:chỉ huy|ra lệnh|phát biểu|point|command|speak)/iu.test(text) ? 34 : 18;
  const importance_score = Math.min(100, 42 + (IMPORTANT_TERMS.test(text) ? 38 : 0) + (scene.durationMs >= 3000 ? 8 : 0) + (HIGH_MOTION.test(text) ? 10 : 0));
  let media_type = motion_score >= 76 ? 'VIDEO' : motion_score >= 31 ? 'IMAGE_MOTION' : 'IMAGE';
  if (MAP_TERMS.test(text)) media_type = 'MAP';
  else if (GRAPHIC_TERMS.test(text)) media_type = 'GRAPHIC';
  const direction = /(?:sang phải|về phía đông|to the right|eastward)/iu.test(text) ? 'pan_right'
    : /(?:sang trái|về phía tây|to the left|westward)/iu.test(text) ? 'pan_left'
      : null;
  const suggested_motion = media_type === 'VIDEO' ? 'hold'
    : media_type === 'MAP' ? 'slow_zoom_in'
      : media_type === 'GRAPHIC' ? 'hold'
        : direction || (scene.shot.framing.includes('portrait') || scene.shot.framing.includes('close') ? 'slow_zoom_in'
          : scene.shot.framing.includes('wide') ? (scene.index % 2 ? 'pan_left' : 'pan_right')
            : media_type === 'IMAGE_MOTION' ? 'pan_and_zoom' : 'slow_zoom_in');
  return { motion_score, importance_score, media_type, suggested_motion };
}

export class VisualDirectorAgent {
  constructor() { this.id = 'storyboard'; this.version = '9.0.0'; }

  async run(context) {
    const previousManifest = await readSceneManifest(context.paths.artifacts).catch(() => null);
    const projectPaths = { ...context.paths, input: context.paths.input || path.join(path.dirname(context.paths.artifacts), 'input') };
    const styleBible = await loadStyleBible(projectPaths, context.project);
    const referenceManifest = await referenceCatalog(projectPaths);
    let beatManifest = await readJson(path.join(context.paths.artifacts, 'beats', 'semantic-beats.json'), null);
    if (!beatManifest) {
      const timing = await readJson(path.join(context.paths.artifacts, 'timings', 'word-timings.json'));
      beatManifest = { audioDurationMs: timing.audioDurationMs, timingSource: timing.source, beats: splitSemanticBeats(timing.words, timing.audioDurationMs, context.config.timing) };
    }
    const normalizedBudget = normalizeBudgetConfig(context.config.budget);
    if (context.config.visualProvider && !String(context.config.visualProvider).startsWith('flow-')) normalizedBudget.openingVideoEnabled = false;
    const timingForOpening = await readJson(path.join(context.paths.artifacts, 'timings', 'word-timings.json'), null);
    beatManifest = addOpeningWordBoundary(beatManifest, timingForOpening?.words, normalizedBudget);
    let scenes = beatManifest.beats.map((beat, index) => {
      const shot = SHOTS[index % SHOTS.length];
      const base = {
        id: `scene-${String(index + 1).padStart(3, '0')}`,
        index,
        start: Number((beat.startMs / 1000).toFixed(3)),
        end: Number((beat.endMs / 1000).toFixed(3)),
        startMs: beat.startMs,
        endMs: beat.endMs,
        durationMs: beat.endMs - beat.startMs,
        narration: beat.narration,
        narrationExcerpt: beat.narration,
        surroundingNarration: beat.narration,
        sourceWordRange: [beat.startWord, beat.endWord],
        boundaryReason: beat.boundaryReason,
        visualIntent: `Depict the exact narrated beat: ${beat.narration}`,
        primarySubject: beat.narration,
        primaryAction: 'show the literal event or concrete idea stated in this narration beat',
        setting: context.project.metadata?.location || 'infer only from this narration beat',
        era: context.project.metadata?.era || 'infer from this narration beat; do not invent unsupported specifics',
        location: context.project.metadata?.location || 'infer only when supported by this narration beat',
        entities: [],
        shot,
        continuity: { palette: context.project.metadata?.visualStyle || 'cinematic-documentary', carryFromPrevious: index > 0 },
        requiredElements: [],
        forbiddenElements: ['modern logos', 'watermarks', 'captions', 'anachronistic technology'],
        transition: index === 0 ? 'fade-in' : 'cut',
      };
      const route = scoreAndRoute(base);
      return {
        ...base,
        ...route,
        visual_subject: base.primarySubject,
        focus_target: base.primarySubject,
        prompt: base.visualIntent,
        original_media_type: route.media_type,
        motion: route.suggested_motion,
        zoom_strength: 4,
        shot_type: shot.framing,
        camera_direction: shot.movement,
        reference_selection: [],
        reference_ids: [],
        visual_category: classifyVisual({ ...base, ...route }),
        repetition_score: 0,
        budget_cost_estimate: 0,
        style_bible_version: styleBible.version,
        auto_media_type: route.media_type,
        final_media_type: route.media_type,
        locked: false,
        asset_path: `artifacts/visuals/raw/${base.id}.${route.media_type === 'VIDEO' ? 'mp4' : 'png'}`,
        asset_original: '',
        asset_timeline: '',
        generation_status: 'planned',
        generation_history: [],
        qa_status: 'PENDING',
        scene_status: 'PLANNED',
        manual_override: false,
        manual_media_override: false,
        manual_prompt_override: false,
        manual_motion_override: false,
        manual_reference_override: false,
        generation_mode: route.media_type === 'VIDEO' ? 'FLOW_VIDEO' : 'FLOW_IMAGE',
      };
    });

    if (context.providers?.ai) {
      const research = await readJson(path.join(context.paths.artifacts, 'research', 'research.json'));
      for (let offset = 0; offset < scenes.length; offset += 4) {
        const batch = scenes.slice(offset, offset + 4);
        let designed;
        try { designed = await context.providers.ai.json(
          'Act as a literal Visual Director. Return {scenes:[{id:string,visualIntent:string,primarySubject:string,primaryAction:string,setting:string,era:string,location:string,requiredElements:string[],forbiddenElements:string[]}]}. One item per supplied semantic beat. Design ONE clearly visible moment matching only that timed narration. Do not change IDs, timestamps, media type or scores. Do not replace actions with generic scenery, vague symbolism, maps, or montages. Put 2-6 concrete image-verifiable items in requiredElements.',
          { scenes: batch, adjacentScenes: scenes.slice(Math.max(0, offset - 1), Math.min(scenes.length, offset + batch.length + 1)), directorPlan: research.directorPlan, requestedVisualStyle: context.project.metadata?.visualStyle, projectContextFallback: context.project.metadata },
          { validate: value => Array.isArray(value.scenes) && value.scenes.length === batch.length && batch.every(scene => value.scenes.filter(item => item.id === scene.id).length === 1) && value.scenes.every(scene => ['visualIntent', 'primarySubject', 'primaryAction', 'setting', 'era', 'location'].every(key => typeof scene[key] === 'string' && scene[key].trim()) && ['requiredElements', 'forbiddenElements'].every(key => Array.isArray(scene[key]) && scene[key].every(item => typeof item === 'string')) && scene.requiredElements.length >= 2 && scene.requiredElements.length <= 6) },
        ); } catch (error) {
          if (!isInvalidAiOutput(error)) throw error;
          for (const scene of batch) scene.ai_design_fallback = { code: error.code, reason: 'AI trả sai cấu trúc; giữ thiết kế cảnh theo quy tắc cục bộ.' };
          continue;
        }
        for (const scene of batch) {
          const design = designed.scenes.find(item => item.id === scene.id);
          Object.assign(scene, design, {
            visual_subject: design.primarySubject,
            focus_target: design.primarySubject,
            prompt: design.visualIntent,
            continuity: { ...scene.continuity, palette: context.project.metadata?.visualStyle || research.directorPlan?.visualStyle || scene.continuity.palette },
            forbiddenElements: [...new Set([...scene.forbiddenElements, ...design.forbiddenElements])],
          });
          Object.assign(scene, scoreAndRoute(scene));
          scene.auto_media_type = scene.media_type;
          scene.original_media_type = scene.media_type;
          scene.motion = scene.suggested_motion;
          scene.asset_path = `artifacts/visuals/raw/${scene.id}.${scene.media_type === 'VIDEO' ? 'mp4' : 'png'}`;
          scene.generation_mode = scene.media_type === 'VIDEO' ? 'FLOW_VIDEO' : 'FLOW_IMAGE';
        }
      }
    }

    scenes = restoreComposedManualWindows(scenes, previousManifest);

    for (const scene of scenes) {
      const previous = previousManifest?.scenes?.find(item => item.id === scene.id && item.narration.trim() === scene.narration.trim());
      if (!previous) continue;
      if (previous.locked) {
        for (const field of ['media_type', 'original_media_type', 'auto_media_type', 'final_media_type', 'visual_category', 'repetition_score', 'budget_cost_estimate', 'visual_subject', 'focus_target', 'shot_type', 'camera_direction', 'suggested_motion', 'motion', 'zoom_strength', 'prompt', 'reference_selection', 'reference_ids', 'flow_generation_disabled', 'manual_override', 'manual_media_override', 'manual_prompt_override', 'manual_motion_override', 'manual_reference_override', 'manual_flow_override']) {
          if (previous[field] !== undefined) scene[field] = structuredClone(previous[field]);
        }
        scene.locked = true;
      }
      for (const field of ['generation_history', 'asset_original', 'asset_timeline', 'generation_status', 'qa_status', 'scene_status']) {
        if (previous[field] !== undefined) scene[field] = previous[field];
      }
      if (previous.manual_media_override) {
        scene.media_type = previous.media_type;
        scene.original_media_type = previous.original_media_type || scene.original_media_type;
        scene.manual_media_override = true;
        if (scene.media_type === 'VIDEO' || scene.media_type === 'IMAGE') {
          scene.suggested_motion = 'hold';
          scene.motion = 'hold';
        }
      }
      if (previous.manual_prompt_override) {
        scene.prompt = previous.prompt;
        scene.original_prompt = previous.original_prompt || '';
        scene.manual_prompt_override = true;
      }
      if (previous.manual_motion_override) {
        scene.suggested_motion = previous.suggested_motion;
        scene.motion = previous.motion || previous.suggested_motion;
        scene.zoom_strength = previous.zoom_strength;
        scene.focus_target = previous.focus_target;
        scene.manual_motion_override = true;
      }
      if (previous.manual_reference_override) {
        scene.reference_selection = previous.reference_selection || [];
        scene.manual_reference_override = true;
      }
      if (previous.manual_flow_override || previous.flow_generation_disabled) {
        scene.flow_generation_disabled = true;
        scene.manual_flow_override = true;
      }
      for (const field of ['visual_subject', 'shot_type', 'camera_direction']) {
        if (previous[`manual_${field}_override`]) {
          scene[field] = previous[field];
          scene[`manual_${field}_override`] = true;
        }
      }
      scene.manual_override = Boolean(scene.manual_media_override || scene.manual_prompt_override || scene.manual_motion_override || scene.manual_reference_override || scene.manual_flow_override || scene.manual_visual_subject_override || scene.manual_shot_type_override || scene.manual_camera_direction_override);
      scene.asset_path = `artifacts/visuals/raw/${scene.id}.${scene.media_type === 'VIDEO' ? 'mp4' : 'png'}`;
      scene.generation_mode = scene.media_type === 'VIDEO' ? 'FLOW_VIDEO' : 'FLOW_IMAGE';
    }

    let videoWindowDecisions = [];
    let openingEndId = '';
    if (context.providers?.ai) {
      const compactScenes = scenes.map(scene => ({
        id: scene.id, startMs: scene.startMs, endMs: scene.endMs, durationMs: scene.durationMs,
        narration: scene.narration, mediaType: scene.media_type, motionScore: scene.motion_score,
        locked: scene.locked, manual: scene.manual_media_override || scene.flow_generation_disabled,
      }));
      let planned;
      try { planned = await context.providers.ai.json(
        'Act as the Video Window Director. Flow can generate only 4, 6, 8, or 10 second clips. Return {openingEndId:string,openingReason:string,windows:[{anchorId:string,endId:string,reason:string}]}. By default the beginning must be continuously covered by VIDEO for at least 10 seconds and no more than 20 seconds. Choose openingEndId at a coherent narration boundary in that range; after it, select VIDEO only for action, movement or important cinematic beats. Each video window must be close to a supported Flow duration. Keep chronology and visual continuity. Never cross a locked/manual scene. Timestamps and narration audio are immutable.',
        { scenes: compactScenes, supportedFlowDurationsSeconds: [4, 6, 8, 10], openingVideo: { enabled: normalizedBudget.openingVideoEnabled, minimumSeconds: normalizedBudget.openingVideoMinSeconds, maximumSeconds: normalizedBudget.openingVideoMaxSeconds } },
        { validate: value => Array.isArray(value.windows) && value.windows.every(item => ['anchorId', 'endId', 'reason'].every(key => typeof item[key] === 'string')) && (value.openingEndId === undefined || typeof value.openingEndId === 'string') },
      ); } catch (error) {
        if (!isInvalidAiOutput(error)) throw error;
        planned = { windows: [], openingEndId: '', openingReason: 'AI trả sai cấu trúc; dùng bộ lập cửa sổ video cục bộ.' };
      }
      videoWindowDecisions = planned.windows;
      openingEndId = planned.openingEndId || '';
    }
    applyVisualVariety(scenes);
    const plannedBudget = applyBudgetPlan(scenes, normalizedBudget);
    scenes = planFlowVideoWindows(scenes, videoWindowDecisions, { openingVideo: plannedBudget.config, openingEndId });
    for (const scene of scenes) scene.budget_cost_estimate = scene.media_type === 'VIDEO' ? plannedBudget.config.videoCostUnit : plannedBudget.config.imageCostUnit;
    plannedBudget.report = budgetReport({ scenes }, plannedBudget.config);
    for (const scene of scenes) {
      if (!scene.manual_media_override && !scene.locked) scene.original_media_type = scene.media_type;
      scene.style_bible_version = styleBible.version;
      scene.reference_ids = referencesForScene(scene, referenceManifest.images, { maxReferences: context.config.visual?.maxSceneReferences }).map(reference => reference.id);
    }

    const manifest = validateSceneManifest({
      schemaVersion: 1,
      kind: 'HistoryAI.SceneManifest',
      audioMaster: true,
      audioDurationMs: beatManifest.audioDurationMs,
      timingSource: beatManifest.timingSource,
      segmentation: 'timestamp-aligned-semantic-visual-beats',
      sceneCount: scenes.length,
      mixedMediaPolicy: 'Google Flow generates VIDEO beats as video; IMAGE, IMAGE_MOTION, MAP, and GRAPHIC beats as images.',
      videoWindowPolicy: 'The opening is continuously VIDEO for 10-20 seconds by default, then AI-directed narration windows target native Flow durations of 4, 6, 8, or 10 seconds; full video frames are retimed slightly to the immutable audio timeline.',
      styleBibleVersion: styleBible.version,
      budget: plannedBudget.report,
      invariants: { startsAtZero: true, endsAtAudioDuration: true, fixedDurationPrimary: false, oneSentencePerImage: false },
      scenes,
    });
    const outputPath = sceneManifestPath(context.paths.artifacts);
    await atomicWriteJson(outputPath, manifest);
    return { artifacts: [{ id: 'scene.manifest', kind: 'scene-manifest', path: outputPath }] };
  }
}
