import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createImageMotionFilter, createImageMotionPlan, renderImageMotionClips } from '../app/src/media/image-motion.mjs';
import { exists, sha256File } from '../app/src/core/fs.mjs';
import { probeMedia, runFfmpeg } from '../app/src/media/ffmpeg.mjs';

const render = { width: 640, height: 360, fps: 30, videoCodec: 'libx264', preset: 'ultrafast', crf: 28 };

test('motion plans are subtle, frame-aligned, and VIDEO scenes are held', () => {
  for (const [durationMs, minimum, maximum] of [[2000, 1.02, 1.03], [3500, 1.03, 1.05], [5000, 1.04, 1.06]]) {
    const plan = createImageMotionPlan({ startMs: 0, endMs: durationMs, media_type: 'IMAGE', suggested_motion: 'slow_zoom_in' }, render);
    assert.ok(plan.zoomEnd >= minimum && plan.zoomEnd <= maximum);
    assert.equal(plan.frameCount, durationMs / 1000 * 30);
    assert.match(createImageMotionFilter(plan), /zoompan/);
    assert.match(createImageMotionFilter(plan), /scale=2560:1440/);
    assert.match(createImageMotionFilter(plan), /3-2\*/);
  }
  const video = createImageMotionPlan({ startMs: 0, endMs: 2000, media_type: 'VIDEO', suggested_motion: 'pan_and_zoom' }, render);
  assert.equal(video.appliedMotion, 'hold');
  assert.equal(video.zoomEnd, 1);
});

test('FFmpeg motion clips have exact frame duration and are reused from cache', { timeout: 60_000 }, async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-motion-'));
  const artifacts = path.join(projectDir, 'artifacts');
  const approved = path.join(artifacts, 'visuals', 'approved');
  const imagePath = path.join(approved, 'scene-001.png');
  try {
    await mkdir(approved, { recursive: true });
    await sharp({ create: { width: 800, height: 450, channels: 3, background: '#b35b2f' } })
      .composite([{ input: Buffer.from('<svg width="800" height="450"><circle cx="590" cy="210" r="100" fill="#efd59b"/><rect x="80" y="70" width="220" height="310" fill="#27485d"/></svg>'), top: 0, left: 0 }])
      .png().toFile(imagePath);
    const context = { paths: { projectDir, artifacts }, config: { render } };
    const manifest = { scenes: [{ id: 'scene-001', startMs: 0, endMs: 2000, durationMs: 2000, media_type: 'IMAGE', suggested_motion: 'pan_right', focus_target: 'subject' }] };
    const first = await renderImageMotionClips(context, manifest);
    assert.equal(first.renderedCount, 1);
    assert.equal(await exists(first.clips[0].clipPath), true);
    const media = await probeMedia(first.clips[0].clipPath);
    assert.ok(Math.abs(Number(media.format.duration) - 2) <= 1 / 30);
    assert.equal(media.streams.find(stream => stream.codec_type === 'video').width, 640);
    const firstFrame = path.join(projectDir, 'first.png');
    const lastFrame = path.join(projectDir, 'last.png');
    await runFfmpeg(['-y', '-i', first.clips[0].clipPath, '-vf', 'select=eq(n\\,0)', '-frames:v', '1', firstFrame]);
    await runFfmpeg(['-y', '-i', first.clips[0].clipPath, '-vf', 'select=eq(n\\,59)', '-frames:v', '1', lastFrame]);
    assert.notEqual(await sha256File(firstFrame), await sha256File(lastFrame));
    for (const frame of [firstFrame, lastFrame]) {
      const stats = await sharp(frame).stats();
      assert.ok(stats.channels.every(channel => channel.mean > 20), 'motion frame must not be black padding');
    }
    const second = await renderImageMotionClips(context, manifest);
    assert.equal(second.renderedCount, 0);
    assert.equal(second.reusedCount, 1);
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});
