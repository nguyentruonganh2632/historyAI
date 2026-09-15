import path from 'node:path';
import { atomicWriteJson, copyFileAtomic, readJson } from '../core/fs.mjs';
import { HistoryAIError } from '../core/errors.mjs';
import { probeMedia, runFfmpeg } from '../media/ffmpeg.mjs';
import { analyzeFinalVideo } from '../media/final-video-analysis.mjs';
import { readSceneManifest } from '../core/scene-manifest.mjs';

export class ValidationAgent {
  constructor() {
    this.id = 'validation';
    this.version = '2.0.0';
  }

  async run(context) {
    const candidatePath = path.join(context.paths.output, 'test.candidate.mp4');
    const videoPath = path.join(context.paths.output, 'test.mp4');
    const finalPath = path.join(context.paths.output, 'final.mp4');
    const audio = await readJson(path.join(context.paths.artifacts, 'audio', 'audio-manifest.json'));
    const probe = await probeMedia(candidatePath);
    const videoStream = probe.streams.find((stream) => stream.codec_type === 'video');
    const audioStream = probe.streams.find((stream) => stream.codec_type === 'audio');
    const subtitleStream = probe.streams.find((stream) => stream.codec_type === 'subtitle');
    const durationMs = Math.round(Number(probe.format.duration) * 1000);
    const render = context.config.render;
    const expectedVideoCodec = ({ libx264: 'h264', libx265: 'hevc' })[render.videoCodec] || render.videoCodec;
    const subtitlesEnabled = context.config.subtitles?.enabled !== false;
    const checks = {
      videoPresent: Boolean(videoStream),
      audioPresent: Boolean(audioStream),
      subtitlePresent: Boolean(subtitleStream),
      subtitleRequired: subtitlesEnabled,
      width: videoStream?.width || null,
      height: videoStream?.height || null,
      expectedWidth: render.width,
      expectedHeight: render.height,
      resolutionMatches: videoStream?.width === render.width && videoStream?.height === render.height,
      aspect16x9: videoStream ? Math.abs(videoStream.width / videoStream.height - 16 / 9) < 0.01 : false,
      pixelFormat: videoStream?.pix_fmt || null,
      expectedPixelFormat: 'yuv420p',
      pixelFormatMatches: videoStream?.pix_fmt === 'yuv420p',
      videoCodec: videoStream?.codec_name || null,
      expectedVideoCodec,
      videoCodecMatches: videoStream?.codec_name === expectedVideoCodec,
      audioCodec: audioStream?.codec_name || null,
      expectedAudioCodec: render.audioCodec,
      audioCodecMatches: audioStream?.codec_name === render.audioCodec,
      subtitleCodec: subtitleStream?.codec_name || null,
      expectedSubtitleCodec: 'mov_text',
      subtitleCodecMatches: subtitleStream?.codec_name === 'mov_text',
      fps: videoStream?.fps || null,
      expectedFps: render.fps,
      fpsMatches: Number.isFinite(videoStream?.fps) && Math.abs(videoStream.fps - render.fps) < 0.02,
      durationMs,
      audioDurationMs: audio.durationMs,
      durationDeltaMs: Math.abs(durationMs - audio.durationMs),
      durationAligned: Math.abs(durationMs - audio.durationMs) <= 500,
    };
    await runFfmpeg(['-v', 'error', '-i', candidatePath, '-f', 'null', '-'], { timeoutMs: 300_000 });
    const passed = checks.videoPresent && checks.audioPresent && (!subtitlesEnabled || checks.subtitlePresent)
      && checks.resolutionMatches && checks.aspect16x9 && checks.pixelFormatMatches
      && checks.videoCodecMatches && checks.audioCodecMatches && checks.subtitleCodecMatches
      && checks.fpsMatches && checks.durationAligned;
    const outputPath = path.join(context.paths.artifacts, 'render', 'validation.json');
    const finalAnalysis = await analyzeFinalVideo(candidatePath, context.config.qa);
    const timelineQa = await readJson(path.join(context.paths.artifacts, 'qa', 'timeline-qa.json'), null);
    const videoQa = await readJson(path.join(context.paths.artifacts, 'qa', 'video-qa.json'), null);
    const assetQa = await readJson(path.join(context.paths.artifacts, 'qa', 'visual-qa.json'), null);
    const audioMastering = await readJson(path.join(context.paths.artifacts, 'audio', 'mastering-report.json'), null);
    const manifest = await readSceneManifest(context.paths.artifacts);
    const warnings = [
      ...(timelineQa?.warnings || []),
      ...finalAnalysis.blackIntervals,
      ...finalAnalysis.freezeIntervals,
      ...(assetQa?.results || []).filter(item => item.qa_status === 'WARN').map(item => ({ type: 'ASSET_QA_WARNING', scene_id: item.sceneId, reasons: item.qa_reasons })),
      ...(videoQa?.results || []).filter(item => item.video_qa_status === 'WARN').map(item => ({ type: 'VIDEO_QA_WARNING', scene_id: item.scene_id, reasons: item.video_qa_reasons })),
    ];
    await atomicWriteJson(outputPath, {
      schemaVersion: 1,
      passed,
      decodeValidation: 'passed',
      checks,
      streams: probe.streams.map((stream) => ({
        type: stream.codec_type,
        codec: stream.codec_name,
        width: stream.width,
        height: stream.height,
        pixelFormat: stream.pix_fmt,
        fps: stream.fps,
      })),
      blackIntervals: finalAnalysis.blackIntervals,
      freezeIntervals: finalAnalysis.freezeIntervals,
      warnings,
    });
    if (!passed) {
      throw new HistoryAIError('Rendered output failed acceptance checks.', {
        code: 'OUTPUT_VALIDATION_FAILED', details: checks,
      });
    }
    const counts = Object.fromEntries(['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'MAP', 'GRAPHIC'].map(type => [type, manifest.scenes.filter(scene => scene.media_type === type).length]));
    const finalReportPath = path.join(context.paths.artifacts, 'render', 'final-report.json');
    const overall = warnings.length ? 'REVIEW_REQUIRED' : 'READY';
    await atomicWriteJson(finalReportPath, {
      schemaVersion: 1,
      project: context.project.title,
      durationSeconds: Number((durationMs / 1000).toFixed(3)),
      scenes: manifest.scenes.length,
      media: counts,
      assetQa: assetQa?.summary || null,
      videoQa: videoQa?.status || 'PASS',
      timeline: timelineQa?.status || 'PASS',
      audio: audioMastering?.status || 'PASS',
      blackFrames: finalAnalysis.blackIntervals.length,
      freezeWarnings: finalAnalysis.freezeIntervals.length,
      output: { path: 'output/final.mp4', width: videoStream.width, height: videoStream.height, fps: videoStream.fps, videoCodec: videoStream.codec_name, audioCodec: audioStream.codec_name, pixelFormat: videoStream.pix_fmt },
      warnings,
      overall,
    });
    if (warnings.length && context.config.qa?.strictWarnings) throw new HistoryAIError('Final output contains warnings and strict QA mode is enabled.', { code: 'STRICT_QA_REVIEW_REQUIRED', details: { warnings } });
    await copyFileAtomic(candidatePath, finalPath);
    await copyFileAtomic(candidatePath, videoPath);
    return {
      artifacts: [
        { id: 'validation.report', kind: 'output-validation', path: outputPath },
        { id: 'validation.final-report', kind: 'final-production-report', path: finalReportPath },
        { id: 'render.final', kind: 'video', path: finalPath, mime: 'video/mp4' },
        { id: 'render.video', kind: 'video', path: videoPath },
      ],
    };
  }
}
