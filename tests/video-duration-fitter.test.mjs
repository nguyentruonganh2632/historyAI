import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fitVideoScenes } from '../app/src/media/video-duration-fitter.mjs';
import { probeMedia, runFfmpeg } from '../app/src/media/ffmpeg.mjs';

const render = { width: 640, height: 360, fps: 30, videoCodec: 'libx264', preset: 'ultrafast', crf: 28 };

test('Flow video fitter uses the complete source, aligns it exactly, caches it, and rejects destructive fitting', { timeout: 60_000 }, async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-video-fit-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const source = path.join(projectDir, 'flow-original.mp4');
  try {
    await runFfmpeg([
      '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000',
      '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', source,
    ]);
    const context = { paths: { projectDir, artifacts }, config: { render } };
    const scene = { id: 'scene-003', startMs: 20200, endMs: 23800, durationMs: 3600, flow_video_duration_seconds: 4 };
    const first = await fitVideoScenes(context, [{ scene, inputPath: source }]);
    assert.equal(first.renderedCount, 1);
    const media = await probeMedia(first.clips[0].outputPath);
    assert.ok(Math.abs(Number(media.format.duration) - 3.6) <= 1 / 30);
    const video = media.streams.find(stream => stream.codec_type === 'video');
    assert.equal(video.width, 640);
    assert.equal(video.height, 360);
    assert.equal(video.fps, 30);
    assert.equal(media.streams.some(stream => stream.codec_type === 'audio'), false);
    const second = await fitVideoScenes(context, [{ scene, inputPath: source }]);
    assert.equal(second.renderedCount, 0);
    assert.equal(second.reusedCount, 1);
    const destructive = { id: 'scene-004', startMs: 0, endMs: 2000, durationMs: 2000, flow_video_duration_seconds: 4 };
    await assert.rejects(fitVideoScenes(context, [{ scene: destructive, inputPath: source }]), error => error.code === 'FLOW_VIDEO_DURATION_MISMATCH' && /từ chối cắt mất nội dung/.test(error.message));
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
