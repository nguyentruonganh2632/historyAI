import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { RenderAgent } from '../app/src/agents/render.mjs';
import { atomicWriteFile, atomicWriteJson, readJson } from '../app/src/core/fs.mjs';
import { probeMedia, runFfmpeg } from '../app/src/media/ffmpeg.mjs';

const TYPES = ['IMAGE', 'IMAGE_MOTION', 'VIDEO', 'IMAGE'];

function scene(index, startMs, endMs) {
  const id = `scene-${String(index + 1).padStart(3, '0')}`;
  return {
    id, index, start: startMs / 1000, end: endMs / 1000, startMs, endMs, durationMs: endMs - startMs,
    narration: `Narration ${index + 1}`, narrationExcerpt: `Narration ${index + 1}`,
    media_type: TYPES[index], motion_score: index === 2 ? 90 : 30, importance_score: 60,
    visual_subject: `subject ${index + 1}`, focus_target: `subject ${index + 1}`,
    suggested_motion: index === 0 ? 'slow_zoom_in' : index === 1 ? 'pan_right' : 'hold',
    prompt: `prompt ${index + 1}`, asset_path: `artifacts/visuals/raw/${id}.${index === 2 ? 'mp4' : 'png'}`,
    qa_status: 'PASSED', scene_status: 'APPROVED',
  };
}

test('mixed IMAGE → IMAGE_MOTION → VIDEO → IMAGE renders without gaps and reuses both caches', { timeout: 60_000 }, async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-mixed-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const output = path.join(projectDir, 'output');
  const approved = path.join(artifacts, 'visuals', 'approved');
  const scenes = [scene(0, 0, 1500), scene(1, 1500, 3300), scene(2, 3300, 5500), scene(3, 5500, 7100)];
  try {
    await mkdir(approved, { recursive: true });
    await mkdir(path.join(artifacts, 'audio'), { recursive: true });
    await mkdir(path.join(artifacts, 'subtitles'), { recursive: true });
    await mkdir(path.join(artifacts, 'scenes'), { recursive: true });
    await mkdir(output, { recursive: true });
    for (const item of scenes.filter(value => value.media_type !== 'VIDEO')) {
      await sharp({ create: { width: 800, height: 450, channels: 3, background: { r: 80 + item.index * 30, g: 70, b: 100 } } }).png().toFile(path.join(approved, `${item.id}.png`));
    }
    const originalVideo = path.join(approved, 'scene-003.mp4');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=600', '-t', '2.2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', originalVideo]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=300:sample_rate=48000', '-t', '7.1', path.join(artifacts, 'audio', 'narration.wav')]);
    await atomicWriteFile(path.join(artifacts, 'subtitles', 'narration.srt'), '1\n00:00:00,000 --> 00:00:07,100\nNarration\n');
    await atomicWriteJson(path.join(artifacts, 'scenes', 'scene-manifest.json'), { schemaVersion: 1, audioDurationMs: 7100, scenes });
    await atomicWriteJson(path.join(artifacts, 'visuals', 'jobs.json'), {
      schemaVersion: 2, provider: 'flow-browser', jobs: Object.fromEntries(scenes.map(item => [item.id, { sceneId: item.id, assetType: item.media_type === 'VIDEO' ? 'VIDEO' : 'IMAGE', status: 'succeeded' }])),
    });
    const context = { paths: { projectDir, artifacts, output }, project: {}, config: { language: 'vi-VN', render: { imageMotion: true, width: 640, height: 360, fps: 30, videoCodec: 'libx264', audioCodec: 'aac', preset: 'ultrafast', crf: 28 } } };
    const agent = new RenderAgent();
    await agent.run(context);
    const media = await probeMedia(path.join(output, 'test.candidate.mp4'));
    assert.ok(Math.abs(Number(media.format.duration) - 7.1) <= 0.05);
    assert.equal(media.streams.filter(stream => stream.codec_type === 'audio').length, 1, 'only narration audio is retained');
    const firstPlan = await readJson(path.join(artifacts, 'render', 'render-plan.json'));
    assert.deepEqual(firstPlan.scenes.map(item => item.plannedMediaType), TYPES);
    assert.equal(firstPlan.scenes[2].renderedAssetType, 'FLOW_VIDEO_FITTED');
    assert.equal(firstPlan.scenes[2].appliedMotion, 'native_video');
    await agent.run(context);
    const secondPlan = await readJson(path.join(artifacts, 'render', 'render-plan.json'));
    assert.equal(secondPlan.imageMotion.reusedCount, 3);
    assert.equal(secondPlan.videoFitting.reusedCount, 1);
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
