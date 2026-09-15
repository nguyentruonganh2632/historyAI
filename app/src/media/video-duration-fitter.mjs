import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteJson, copyFileAtomic, ensureDir, exists, nowIso, readJson, sha256File, sha256Object } from '../core/fs.mjs';
import { probeMedia, runFfmpeg } from './ffmpeg.mjs';
import { ValidationError } from '../core/errors.mjs';

export const VIDEO_DURATION_FITTER_VERSION = '3.0.0';

export function createVideoFitPlan(scene, render) {
  const fps = Number(render.fps || 30);
  const durationMs = Number(scene.endMs - scene.startMs || scene.durationMs);
  const frameCount = Math.max(1, Math.round(durationMs * fps / 1000));
  return {
    durationMs,
    frameCount,
    actualDurationMs: Number((frameCount * 1000 / fps).toFixed(3)),
    width: Number(render.width),
    height: Number(render.height),
    fps,
    audioPolicy: 'mute-generated-audio',
    durationPolicy: 'retime-complete-source-only',
    mismatchPolicy: 'reject-and-regenerate',
  };
}

export function createVideoFitFilter(plan) {
  if (plan.personalVideo) return [
    `scale=${plan.width}:${plan.height}:force_original_aspect_ratio=increase`,
    `crop=${plan.width}:${plan.height}`,
    'setsar=1',
    'setpts=PTS-STARTPTS',
    `fps=${plan.fps}`,
    `tpad=stop_mode=clone:stop_duration=${(plan.durationMs / 1000 + 2).toFixed(3)}`,
    `trim=end_frame=${plan.frameCount}`,
    'setpts=PTS-STARTPTS',
    'format=yuv420p',
  ].join(',');
  const fullSourceRatio = plan.sourceDurationMs > 0 ? plan.durationMs / plan.sourceDurationMs : 0;
  return [
    `scale=${plan.width}:${plan.height}:force_original_aspect_ratio=increase`,
    `crop=${plan.width}:${plan.height}`,
    'setsar=1',
    `setpts=${fullSourceRatio.toFixed(8)}*PTS`,
    `fps=${plan.fps}`,
    `tpad=stop_mode=clone:stop_duration=${(plan.durationMs / 1000 + 2).toFixed(3)}`,
    `trim=end_frame=${plan.frameCount}`,
    'setpts=PTS-STARTPTS',
    'format=yuv420p',
  ].join(',');
}

async function fitOne(inputPath, outputPath, plan, render, cwd) {
  const partialPath = `${outputPath}.${randomUUID()}.partial.mp4`;
  try {
    await runFfmpeg([
      '-y', '-i', inputPath, '-map', '0:v:0', '-an',
      '-vf', createVideoFitFilter(plan),
      '-frames:v', String(plan.frameCount), '-r', String(plan.fps),
      '-c:v', render.videoCodec || 'libx264', '-preset', render.preset || 'veryfast',
      '-crf', String(render.crf ?? 20), '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      partialPath,
    ], { cwd });
    await copyFileAtomic(partialPath, outputPath);
  } finally {
    await rm(partialPath, { force: true }).catch(() => {});
  }
}

export async function fitVideoScenes(context, scenes) {
  const render = context.config.render;
  const timelineDir = path.join(context.paths.artifacts, 'visuals', 'timeline');
  const cachePath = path.join(context.paths.artifacts, 'render', 'video-fit-cache.json');
  await ensureDir(timelineDir);
  const oldCache = await readJson(cachePath, { schemaVersion: 1, entries: {} });
  const cache = { schemaVersion: 1, fitterVersion: VIDEO_DURATION_FITTER_VERSION, updatedAt: nowIso(), entries: {} };
  const clips = [];
  let renderedCount = 0;
  let reusedCount = 0;
  for (const { scene, inputPath } of scenes) {
    if (!await exists(inputPath)) throw new Error(`Flow video asset does not exist: ${inputPath}`);
    const outputPath = path.join(timelineDir, `${scene.id}.mp4`);
    const plan = createVideoFitPlan(scene, render);
    const source = await probeMedia(inputPath);
    plan.sourceDurationMs = Math.round(Number(source.format?.duration || 0) * 1000);
    const fullSourceRatio = plan.sourceDurationMs > 0 ? plan.durationMs / plan.sourceDurationMs : 0;
    plan.personalVideo = scene.generation_mode === 'PERSONAL_VIDEO';
    if (!plan.personalVideo && (fullSourceRatio < 0.82 || fullSourceRatio > 1.18)) {
      throw new ValidationError(`Video Flow của ${scene.id} dài ${(plan.sourceDurationMs / 1000).toFixed(2)} giây nhưng cửa sổ lời thoại dài ${(plan.durationMs / 1000).toFixed(2)} giây. HistoryAI từ chối cắt mất nội dung video.`, {
        code: 'FLOW_VIDEO_DURATION_MISMATCH',
        details: { sceneId: scene.id, sourceDurationMs: plan.sourceDurationMs, narrationDurationMs: plan.durationMs, plannedFlowDurationSeconds: scene.flow_video_duration_seconds || null },
      });
    }
    plan.durationPolicy = plan.personalVideo ? (plan.sourceDurationMs > plan.durationMs ? 'trim-personal-video' : 'hold-personal-video-final-frame') : 'retime-full-source';
    plan.sourcePlaybackRate = plan.personalVideo ? 1 : Number((plan.sourceDurationMs / plan.durationMs).toFixed(4));
    plan.fullSourceUsed = plan.personalVideo ? plan.sourceDurationMs <= plan.durationMs : true;
    const inputHash = await sha256File(inputPath);
    const fingerprint = sha256Object({ fitterVersion: VIDEO_DURATION_FITTER_VERSION, inputHash, plan, codec: render.videoCodec, preset: render.preset, crf: render.crf });
    const previous = oldCache.entries?.[scene.id];
    let reused = false;
    if (previous?.fingerprint === fingerprint && await exists(outputPath)) {
      reused = previous.clipHash === await sha256File(outputPath);
    }
    if (reused) reusedCount += 1;
    else {
      await fitOne(inputPath, outputPath, plan, render, context.paths.projectDir);
      renderedCount += 1;
    }
    const entry = { sceneId: scene.id, inputPath, inputHash, outputPath, clipHash: await sha256File(outputPath), fingerprint, plan, reused };
    cache.entries[scene.id] = entry;
    clips.push(entry);
    await atomicWriteJson(cachePath, cache);
  }
  return { cachePath, clips, renderedCount, reusedCount };
}
