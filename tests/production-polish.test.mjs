import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile, readJson } from '../app/src/core/fs.mjs';
import { validateVisualTimeline } from '../app/src/media/timeline-qa.mjs';
import { masterProjectAudio } from '../app/src/media/audio-mastering.mjs';
import { analyzeFinalVideo } from '../app/src/media/final-video-analysis.mjs';
import { buildCues } from '../app/src/agents/subtitles.mjs';
import { runFfmpeg } from '../app/src/media/ffmpeg.mjs';

test('timeline QA detects gaps and long accidental static holds without changing narration time', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-timeline-qa-'));
  try {
    const asset = path.join(root, 'scene.png'); await atomicWriteFile(asset, 'fixture');
    const manifest = { audioDurationMs: 8000, scenes: [
      { id: 'scene-001', startMs: 0, endMs: 7000, durationMs: 7000, media_type: 'IMAGE', motion: 'hold' },
      { id: 'scene-002', startMs: 7200, endMs: 8000, durationMs: 800, media_type: 'IMAGE_MOTION', motion: 'pan_left' },
    ] };
    const report = await validateVisualTimeline(manifest, manifest.scenes.map(scene => ({ scene, path: asset })), { staticWarningSeconds: 6 });
    assert.equal(report.status, 'FAIL');
    assert.ok(report.issues.some(issue => issue.type === 'BLACK_GAP'));
    assert.ok(report.warnings.some(issue => issue.type === 'FROZEN_VISUAL_TOO_LONG'));
    assert.equal(manifest.audioDurationMs, 8000);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('subtitle polish limits cues to two readable lines and stays inside narration bounds', () => {
  const text = 'Ngô Quyền quan sát dòng sông rồi ra lệnh cho quân sĩ chuẩn bị trận địa cọc ngầm';
  const words = text.split(' ').map((value, index, all) => ({ text: value, startMs: index * 250, endMs: (index + 1) * 250, sentenceEnd: index === all.length - 1 }));
  const cues = buildCues(words, words.length * 250, { maxCharactersPerLine: 32, maxLines: 2, minimumCueMs: 700 });
  assert.ok(cues.every(cue => cue.text.split('\n').length <= 2));
  assert.ok(cues.flatMap(cue => cue.text.split('\n')).every(line => line.length <= 32));
  assert.equal(cues[0].startMs, 0);
  assert.equal(cues.at(-1).endMs, words.length * 250);
});

test('audio mastering mixes softly ducked music to the narration master duration', { timeout: 60_000 }, async () => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), 'historyai-audio-master-'));
  const artifacts = path.join(projectDir, 'artifacts');
  try {
    await mkdir(path.join(artifacts, 'audio'), { recursive: true }); await mkdir(path.join(projectDir, 'input', 'music'), { recursive: true });
    const narration = path.join(artifacts, 'audio', 'narration.wav'); const music = path.join(projectDir, 'input', 'music', 'background.wav');
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2', '-c:a', 'pcm_s16le', narration]);
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=1', '-c:a', 'pcm_s16le', music]);
    const result = await masterProjectAudio({ paths: { projectDir, artifacts }, config: { audio: { targetLufs: -16, peakLimitDb: -1.5, musicEnabled: true, musicPath: 'input/music/background.wav', musicGainDb: -15, duckingEnabled: true, duckingStrength: 8, fadeInSeconds: .2, fadeOutSeconds: .2 } } }, 2000);
    const report = await readJson(result.reportPath);
    assert.equal(report.status, 'PASS');
    assert.equal(report.music.enabled, true);
    assert.equal(report.music.duckingEnabled, true);
    assert.ok(Math.abs(report.durationMs - 2000) <= 30);
  } finally { await rm(projectDir, { recursive: true, force: true }); }
});

test('deterministic final analysis reports a black interval without a vision model', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'historyai-final-analysis-'));
  const video = path.join(root, 'black-then-blue.mp4');
  try {
    await runFfmpeg(['-y', '-f', 'lavfi', '-i', 'color=black:size=320x180:rate=30:duration=0.4', '-f', 'lavfi', '-i', 'color=blue:size=320x180:rate=30:duration=0.8', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]', '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', video]);
    const report = await analyzeFinalVideo(video, { blackDurationSeconds: .1, freezeDurationSeconds: 2.5 });
    assert.ok(report.blackIntervals.length >= 1);
    assert.ok(report.blackIntervals[0].start <= .05);
  } finally { await rm(root, { recursive: true, force: true }); }
});
