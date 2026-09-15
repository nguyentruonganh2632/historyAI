import { probeMedia, runFfmpeg } from './ffmpeg.mjs';
import { analyzeFinalVideo } from './final-video-analysis.mjs';

export async function inspectFittedVideos(clips, render, qaConfig = {}) {
  const results = [];
  for (const clip of clips) {
    const reasons = [];
    let probe;
    try {
      probe = await probeMedia(clip.outputPath);
      await runFfmpeg(['-v', 'error', '-i', clip.outputPath, '-map', '0:v:0', '-f', 'null', '-']);
    } catch (error) {
      results.push({ scene_id: clip.sceneId, video_qa_status: 'FAIL', video_qa_reasons: [`Decode failed: ${error.message}`], video_qa_confidence: 1 });
      continue;
    }
    const video = probe.streams.find(stream => stream.codec_type === 'video');
    const audio = probe.streams.find(stream => stream.codec_type === 'audio');
    const durationMs = Math.round(Number(probe.format.duration) * 1000);
    if (!video) reasons.push('Missing video stream.');
    if (video?.width !== Number(render.width) || video?.height !== Number(render.height)) reasons.push(`Resolution ${video?.width || 0}x${video?.height || 0} does not match project output.`);
    if (!Number.isFinite(video?.fps) || Math.abs(video.fps - Number(render.fps)) > 0.02) reasons.push(`FPS ${video?.fps || 0} does not match project FPS.`);
    if (video?.pix_fmt !== 'yuv420p') reasons.push(`Pixel format ${video?.pix_fmt || 'unknown'} is not yuv420p.`);
    if (Math.abs(durationMs - clip.plan.actualDurationMs) > Math.max(50, 1000 / Number(render.fps))) reasons.push(`Duration differs by ${Math.abs(durationMs - clip.plan.actualDurationMs)}ms.`);
    if (audio) reasons.push('Timeline-fitted Flow video unexpectedly contains embedded audio.');
    const temporal = await analyzeFinalVideo(clip.outputPath, qaConfig);
    if (temporal.blackIntervals.some(interval => interval.start < 0.25 || interval.end > durationMs / 1000 - 0.25)) reasons.push('Black start/end section exceeds the configured threshold.');
    results.push({ scene_id: clip.sceneId, video_qa_status: reasons.length ? 'FAIL' : temporal.freezeIntervals.length ? 'WARN' : 'PASS', video_qa_reasons: [...reasons, ...temporal.freezeIntervals.map(interval => `Frozen interval ${interval.start.toFixed(2)}–${interval.end.toFixed(2)}s.`)], video_qa_confidence: 0.99, duration_ms: durationMs, width: video?.width, height: video?.height, fps: video?.fps, pixel_format: video?.pix_fmt, black_intervals: temporal.blackIntervals, freeze_intervals: temporal.freezeIntervals });
  }
  return { schemaVersion: 1, status: results.some(item => item.video_qa_status === 'FAIL') ? 'FAIL' : results.some(item => item.video_qa_status === 'WARN') ? 'WARN' : 'PASS', results };
}
