import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile, atomicWriteJson, copyFileAtomic, readJson, toPosix } from '../core/fs.mjs';
import { runFfmpeg } from '../media/ffmpeg.mjs';
import { renderImageMotionClips } from '../media/image-motion.mjs';
import { fitVideoScenes } from '../media/video-duration-fitter.mjs';
import { resolveGeneratedAsset } from '../core/scene-assets.mjs';
import { readSceneManifest, sceneManifestPath, updateSceneManifest } from '../core/scene-manifest.mjs';
import { ValidationError } from '../core/errors.mjs';
import { validateVisualTimeline } from '../media/timeline-qa.mjs';
import { masterProjectAudio } from '../media/audio-mastering.mjs';
import { inspectFittedVideos } from '../media/video-qa.mjs';

function concatQuote(target) {
  return `'${toPosix(target).replaceAll("'", "'\\''")}'`;
}

export class RenderAgent {
  constructor() {
    this.id = 'render';
    this.version = '5.0.0';
  }

  async run(context) {
    const storyboard = await readSceneManifest(context.paths.artifacts);
    const rejected = storyboard.scenes.filter(scene => scene.qa_status === 'FAILED');
    if (rejected.length) throw new ValidationError(`Không thể dựng vì ${rejected.map(scene => scene.id).join(', ')} đang bị từ chối. Hãy duyệt hoặc tạo lại cảnh.`);
    const render = context.config.render;
    const imageMotionEnabled = render.imageMotion !== false;
    const jobs = await readJson(path.join(context.paths.artifacts, 'visuals', 'jobs.json'), { jobs: {} });
    const assets = [];
    for (const scene of storyboard.scenes) {
      assets.push({ scene, ...(await resolveGeneratedAsset(context.paths.artifacts, scene, jobs.jobs?.[scene.id])) });
    }
    const timelineQaPath = path.join(context.paths.artifacts, 'qa', 'timeline-qa.json');
    const timelineQa = await validateVisualTimeline(storyboard, assets, context.config.qa);
    await atomicWriteJson(timelineQaPath, timelineQa);
    if (timelineQa.status === 'FAIL') throw new ValidationError('Timeline có khoảng trống, chồng cảnh hoặc thiếu media bắt buộc.', { code: 'TIMELINE_QA_FAILED', details: timelineQa });
    const imageScenes = assets.filter(item => item.assetType === 'IMAGE').map(item => item.scene);
    const videoScenes = assets.filter(item => item.assetType === 'VIDEO').map(item => ({ scene: item.scene, inputPath: item.path }));
    const imageClipRendering = imageMotionEnabled || videoScenes.length > 0;
    const motionScenes = imageMotionEnabled ? imageScenes : imageScenes.map(scene => ({ ...scene, suggested_motion: 'hold' }));
    const motionResult = imageClipRendering && motionScenes.length
      ? await renderImageMotionClips(context, { ...storyboard, scenes: motionScenes })
      : null;
    const videoResult = videoScenes.length ? await fitVideoScenes(context, videoScenes) : null;
    const videoQaPath = path.join(context.paths.artifacts, 'qa', 'video-qa.json');
    const videoQa = videoResult ? await inspectFittedVideos(videoResult.clips, render, context.config.qa) : { schemaVersion: 1, status: 'PASS', results: [] };
    await atomicWriteJson(videoQaPath, videoQa);
    if (videoQa.status === 'FAIL') throw new ValidationError('Một hoặc nhiều video Flow không đạt kiểm tra kỹ thuật sau khi khớp timeline.', { code: 'VIDEO_QA_FAILED', details: videoQa });
    const motionByScene = new Map((motionResult?.clips || []).map(clip => [clip.sceneId, clip]));
    const videoByScene = new Map((videoResult?.clips || []).map(clip => [clip.sceneId, clip]));
    const assetByScene = new Map(assets.map(item => [item.scene.id, item]));
    const concatPath = path.join(context.paths.artifacts, 'render', 'visuals.ffconcat');
    const concatLines = ['ffconcat version 1.0'];
    for (const scene of storyboard.scenes) {
      const asset = assetByScene.get(scene.id);
      const visualPath = asset.assetType === 'VIDEO'
        ? videoByScene.get(scene.id).outputPath
        : (motionByScene.get(scene.id)?.clipPath || asset.path);
      concatLines.push(`file ${concatQuote(visualPath)}`);
      concatLines.push(`duration ${(scene.durationMs / 1000).toFixed(6)}`);
    }
    if (!imageClipRendering) {
      const lastImage = path.join(context.paths.artifacts, 'visuals', 'approved', `${storyboard.scenes.at(-1).id}.png`);
      concatLines.push(`file ${concatQuote(lastImage)}`);
    }
    await atomicWriteFile(concatPath, `${concatLines.join('\n')}\n`);

    const masteredAudio = await masterProjectAudio(context, storyboard.audioDurationMs);
    const audioPath = masteredAudio.outputPath;
    const subtitlePath = path.join(context.paths.artifacts, 'subtitles', 'narration.srt');
    const finalPath = path.join(context.paths.output, 'test.mp4');
    const candidatePath = path.join(context.paths.output, 'test.candidate.mp4');
    const temporaryPath = path.join(context.paths.output, `test.${randomUUID()}.partial.mp4`);
    const videoFilter = imageClipRendering || videoResult
      ? [`fps=${render.fps}`, 'format=yuv420p'].join(',')
      : [
        `scale=${render.width}:${render.height}:force_original_aspect_ratio=decrease`,
        `pad=${render.width}:${render.height}:(ow-iw)/2:(oh-ih)/2:color=black`,
        `fps=${render.fps}`,
        'format=yuv420p',
      ].join(',');
    const subtitlesEnabled = context.config.subtitles?.enabled !== false;
    const args = [
      '-y',
      '-f', 'concat', '-safe', '0', '-i', concatPath,
      '-i', audioPath,
      ...(subtitlesEnabled ? ['-i', subtitlePath] : []),
      '-map', '0:v:0', '-map', '1:a:0', ...(subtitlesEnabled ? ['-map', '2:0'] : []),
      '-vf', videoFilter,
      '-c:v', render.videoCodec,
      '-preset', render.preset,
      '-crf', String(render.crf),
      '-c:a', render.audioCodec,
      '-b:a', '192k',
      ...(subtitlesEnabled ? ['-c:s', 'mov_text', '-metadata:s:s:0', `language=${String(context.config.language || 'und').slice(0, 3)}`] : []),
      '-t', (storyboard.audioDurationMs / 1000).toFixed(3),
      '-movflags', '+faststart',
      temporaryPath,
    ];
    const planPath = path.join(context.paths.artifacts, 'render', 'render-plan.json');
    await atomicWriteJson(planPath, {
      schemaVersion: 2,
      renderer: 'ffmpeg',
      audioMaster: true,
      audioMastering: masteredAudio.report,
      timelineQa,
      videoQa,
      transitions: { requestedType: context.config.transitions?.type || 'HARD_CUT', appliedType: 'HARD_CUT', dissolveFrames: 0, timingShiftMs: 0 },
      audioDurationMs: storyboard.audioDurationMs,
      canvas: { width: render.width, height: render.height, fps: render.fps },
      sceneManifest: 'artifacts/scenes/scene-manifest.json',
      imageMotion: imageMotionEnabled ? {
        enabled: true,
        engine: 'ffmpeg-zoompan',
        cache: 'artifacts/render/motion-cache.json',
        renderedCount: motionResult.renderedCount,
        reusedCount: motionResult.reusedCount,
      } : { enabled: false },
      videoFitting: videoResult ? {
        enabled: true,
        fitter: 'ffmpeg-full-source-retime',
        generatedAudio: 'muted',
        cache: 'artifacts/render/video-fit-cache.json',
        renderedCount: videoResult.renderedCount,
        reusedCount: videoResult.reusedCount,
      } : { enabled: false },
      scenes: storyboard.scenes.map((scene) => {
        const asset = assetByScene.get(scene.id);
        const imageClip = motionByScene.get(scene.id);
        const videoClip = videoByScene.get(scene.id);
        return ({
        id: scene.id,
        startMs: scene.startMs,
        endMs: scene.endMs,
        plannedMediaType: scene.media_type || 'IMAGE',
        generatedAssetType: asset.assetType,
        renderedAssetType: videoClip ? 'FLOW_VIDEO_FITTED' : imageClip ? 'IMAGE_MOTION_CLIP' : 'IMAGE',
        requestedMotion: scene.suggested_motion || 'hold',
        appliedMotion: videoClip ? 'native_video' : imageClip?.plan.appliedMotion || 'hold',
        timelineAsset: videoClip ? `artifacts/visuals/timeline/${scene.id}.mp4` : imageClip ? `artifacts/render/motion-clips/${scene.id}.mp4` : asset.path,
        frameCount: videoClip?.plan.frameCount || imageClip?.plan.frameCount || null,
      });
      }),
      subtitleMode: subtitlesEnabled ? 'embedded-mov_text' : 'disabled',
      candidate: 'output/test.candidate.mp4',
      final: 'output/test.mp4',
      promotion: 'after-validation',
    });
    try {
      await runFfmpeg(args, { cwd: context.paths.projectDir });
      await copyFileAtomic(temporaryPath, candidatePath);
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => {});
    }
    await updateSceneManifest(context.paths.artifacts, manifest => {
      for (const scene of manifest.scenes) {
        const asset = assetByScene.get(scene.id);
        const videoClip = videoByScene.get(scene.id);
        const imageClip = motionByScene.get(scene.id);
        scene.asset_original = asset.path.startsWith(context.paths.projectDir)
          ? toPosix(path.relative(context.paths.projectDir, asset.path)) : scene.asset_original;
        scene.asset_timeline = videoClip
          ? `artifacts/visuals/timeline/${scene.id}.mp4`
          : imageClip ? `artifacts/render/motion-clips/${scene.id}.mp4` : scene.asset_original;
        scene.scene_status = 'RENDERED';
        if (videoClip?.plan?.sourceDurationMs) scene.source_duration_ms = videoClip.plan.sourceDurationMs;
        const videoCheck = videoQa.results.find(item => item.scene_id === scene.id);
        if (videoCheck) {
          scene.video_qa_status = videoCheck.video_qa_status;
          scene.video_qa_reasons = videoCheck.video_qa_reasons;
          scene.video_qa_confidence = videoCheck.video_qa_confidence;
        }
      }
      return manifest;
    });
    const motionArtifacts = motionResult ? [
      { id: 'render.motion-cache', kind: 'image-motion-cache', path: motionResult.cachePath },
      ...motionResult.clips.map((clip) => ({ id: `render.motion.${clip.sceneId}`, kind: 'image-motion-clip', path: clip.clipPath })),
    ] : [];
    const fittedVideoArtifacts = videoResult ? [
      { id: 'render.video-fit-cache', kind: 'video-fit-cache', path: videoResult.cachePath },
      ...videoResult.clips.map((clip) => ({ id: `render.video-fit.${clip.sceneId}`, kind: 'timeline-video-clip', path: clip.outputPath, mime: 'video/mp4' })),
    ] : [];
    return {
      provider: 'ffmpeg',
      artifacts: [
        { id: 'scene.manifest', kind: 'scene-manifest', path: sceneManifestPath(context.paths.artifacts) },
        { id: 'render.plan', kind: 'render-plan', path: planPath },
        { id: 'qa.timeline', kind: 'timeline-qa', path: timelineQaPath },
        { id: 'qa.video', kind: 'video-qa', path: videoQaPath },
        { id: 'audio.mastered', kind: 'mastered-audio', path: masteredAudio.outputPath, mime: 'audio/wav' },
        { id: 'audio.mastering-report', kind: 'audio-mastering-report', path: masteredAudio.reportPath },
        { id: 'render.concat', kind: 'ffmpeg-concat', path: concatPath },
        { id: 'render.candidate', kind: 'video-candidate', path: candidatePath },
        ...motionArtifacts,
        ...fittedVideoArtifacts,
      ],
    };
  }
}
