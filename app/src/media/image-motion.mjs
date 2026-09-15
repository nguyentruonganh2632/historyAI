import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, copyFileAtomic, ensureDir, exists, nowIso, readJson, sha256File, sha256Object } from '../core/fs.mjs';
import { IMAGE_MOTIONS } from '../core/scene-manifest.mjs';
import { HistoryAIError } from '../core/errors.mjs';
import { runFfmpeg } from './ffmpeg.mjs';

export const IMAGE_MOTION_ENGINE_VERSION = '2.0.0';

function subtleZoomEnd(durationMs, mediaType, requestedStrength) {
  if (Number.isFinite(requestedStrength)) return 1 + Math.min(6, Math.max(2, requestedStrength)) / 100;
  if (mediaType === 'GRAPHIC') return 1.01;
  if (durationMs <= 2500) return 1.025;
  if (durationMs <= 4000) return 1.04;
  return 1.05;
}

function focusAnchor(value) {
  const text = String(value || '');
  const x = /(?:bên trái|phía tây|left|west)/iu.test(text) ? 0.32
    : /(?:bên phải|phía đông|right|east)/iu.test(text) ? 0.68 : 0.5;
  const y = /(?:phía trên|phía bắc|top|north)/iu.test(text) ? 0.32
    : /(?:phía dưới|phía nam|bottom|south)/iu.test(text) ? 0.68 : 0.5;
  return { x, y };
}

export function createImageMotionPlan(scene, render) {
  const fps = Number(render.fps || 30);
  const durationMs = Number(scene.endMs - scene.startMs || scene.durationMs);
  const frameCount = Math.max(1, Math.round(durationMs * fps / 1000));
  const requestedMotion = IMAGE_MOTIONS.includes(scene.suggested_motion) ? scene.suggested_motion : 'slow_zoom_in';
  const appliedMotion = scene.media_type === 'VIDEO' ? 'hold' : requestedMotion;
  const zoomEnd = appliedMotion === 'hold' ? 1 : subtleZoomEnd(durationMs, scene.media_type, scene.zoom_strength);
  return {
    requestedMotion,
    appliedMotion,
    durationMs,
    frameCount,
    actualDurationMs: Number((frameCount * 1000 / fps).toFixed(3)),
    fps,
    width: Number(render.width),
    height: Number(render.height),
    zoomStart: appliedMotion === 'slow_zoom_out' ? zoomEnd : 1,
    zoomEnd: appliedMotion === 'slow_zoom_out' ? 1 : zoomEnd,
    focusTarget: scene.focus_target || scene.visual_subject || '',
    focusAnchor: focusAnchor(scene.focus_target || scene.visual_subject),
  };
}

function even(value) {
  const rounded = Math.ceil(value);
  return rounded % 2 ? rounded + 1 : rounded;
}

function expressions(plan) {
  const denominator = Math.max(1, plan.frameCount - 1);
  const linear = `min(1,on/${denominator})`;
  // Smoothstep keeps the camera acceleration continuous at both ends. Combined
  // with the 4x working canvas below, this prevents sub-pixel movement from
  // becoming a visible stop/jump pattern after integer crop-coordinate rounding.
  const progress = `(${linear})*(${linear})*(3-2*(${linear}))`;
  const centeredX = `(iw-iw/zoom)*${plan.focusAnchor.x}`;
  const centeredY = `(ih-ih/zoom)*${plan.focusAnchor.y}`;
  const end = plan.appliedMotion === 'hold' ? 1 : (plan.appliedMotion === 'slow_zoom_out' ? plan.zoomStart : plan.zoomEnd);
  const delta = Math.max(0, end - 1);
  switch (plan.appliedMotion) {
    case 'slow_zoom_out':
      return { z: `${plan.zoomStart.toFixed(6)}-${delta.toFixed(6)}*${progress}`, x: centeredX, y: centeredY };
    case 'pan_left':
      return { z: '1.025000', x: `(iw-iw/zoom)*(1-${progress})`, y: centeredY };
    case 'pan_right':
      return { z: '1.025000', x: `(iw-iw/zoom)*${progress}`, y: centeredY };
    case 'pan_up':
      return { z: '1.025000', x: centeredX, y: `(ih-ih/zoom)*(1-${progress})` };
    case 'pan_down':
      return { z: '1.025000', x: centeredX, y: `(ih-ih/zoom)*${progress}` };
    case 'pan_and_zoom':
      return { z: `1+${delta.toFixed(6)}*${progress}`, x: `(iw-iw/zoom)*${progress}`, y: centeredY };
    case 'hold':
      return { z: '1', x: '0', y: '0' };
    default:
      return { z: `1+${delta.toFixed(6)}*${progress}`, x: centeredX, y: centeredY };
  }
}

export function createImageMotionFilter(plan) {
  const oversample = 4;
  const sourceWidth = even(plan.width * oversample);
  const sourceHeight = even(plan.height * oversample);
  const motion = expressions(plan);
  return [
    `scale=${sourceWidth}:${sourceHeight}:force_original_aspect_ratio=increase`,
    `crop=${sourceWidth}:${sourceHeight}`,
    `zoompan=z='${motion.z}':x='${motion.x}':y='${motion.y}':d=1:s=${plan.width}x${plan.height}:fps=${plan.fps}`,
    `trim=end_frame=${plan.frameCount}`,
    'setpts=PTS-STARTPTS',
    'setsar=1',
    'format=yuv420p',
  ].join(',');
}

async function renderClip(imagePath, outputPath, plan, render, cwd) {
  const partialPath = `${outputPath}.${randomUUID()}.partial.mp4`;
  const args = [
    '-y', '-loop', '1', '-i', imagePath,
    '-an', '-vf', createImageMotionFilter(plan),
    '-frames:v', String(plan.frameCount), '-r', String(plan.fps),
    '-c:v', render.videoCodec || 'libx264', '-preset', render.preset || 'veryfast',
    '-crf', String(render.crf ?? 20), '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    partialPath,
  ];
  try {
    await runFfmpeg(args, { cwd });
    await copyFileAtomic(partialPath, outputPath);
  } finally {
    await rm(partialPath, { force: true }).catch(() => {});
  }
}

export async function renderImageMotionClips(context, manifest) {
  const render = context.config.render;
  const cachePath = path.join(context.paths.artifacts, 'render', 'motion-cache.json');
  const clipDir = path.join(context.paths.artifacts, 'render', 'motion-clips');
  await ensureDir(clipDir);
  const oldCache = await readJson(cachePath, { schemaVersion: 1, entries: {} });
  const cache = { schemaVersion: 1, engineVersion: IMAGE_MOTION_ENGINE_VERSION, updatedAt: nowIso(), entries: {} };
  const clips = [];
  let renderedCount = 0;
  let reusedCount = 0;

  for (const scene of manifest.scenes) {
    const imagePath = path.join(context.paths.artifacts, 'visuals', 'approved', `${scene.id}.png`);
    const clipPath = path.join(clipDir, `${scene.id}.mp4`);
    const plan = createImageMotionPlan(scene, render);
    if (!await exists(imagePath)) {
      throw new HistoryAIError(`FFmpeg image input does not exist: ${imagePath}`, { code: 'FFMPEG_FAILED' });
    }
    const imageHash = await sha256File(imagePath);
    const fingerprint = sha256Object({ engineVersion: IMAGE_MOTION_ENGINE_VERSION, imageHash, plan, codec: render.videoCodec, preset: render.preset, crf: render.crf });
    const previous = oldCache.entries?.[scene.id];
    let reused = false;
    if (previous?.fingerprint === fingerprint && await exists(clipPath)) {
      reused = previous.clipHash === await sha256File(clipPath);
    }
    if (!reused) {
      await renderClip(imagePath, clipPath, plan, render, context.paths.projectDir);
      renderedCount += 1;
    } else {
      reusedCount += 1;
    }
    const entry = {
      sceneId: scene.id,
      fingerprint,
      imageHash,
      clipHash: await sha256File(clipPath),
      clipPath,
      plan,
      reused,
    };
    cache.entries[scene.id] = entry;
    clips.push(entry);
    await atomicWriteJson(cachePath, cache);
  }
  return { cachePath, clips, renderedCount, reusedCount };
}
