import test from 'node:test';
import assert from 'node:assert/strict';
import { nearestFlowVideoDurationMs, planFlowVideoWindows } from '../app/src/core/video-window-planner.mjs';
import { createVideoFitFilter } from '../app/src/media/video-duration-fitter.mjs';

function scene(id, startMs, endMs, mediaType, narration) {
  return {
    id, startMs, endMs, start: startMs / 1000, end: endMs / 1000, durationMs: endMs - startMs,
    narration, narrationExcerpt: narration, sourceWordRange: [0, 1], media_type: mediaType,
    primarySubject: narration, visual_subject: narration, primaryAction: narration,
    requiredElements: [], locked: false, manual_media_override: false,
  };
}

test('Flow duration planner uses native 4/6/8/10 second modes', () => {
  assert.equal(nearestFlowVideoDurationMs(2800), 4000);
  assert.equal(nearestFlowVideoDurationMs(5350), 6000);
  assert.equal(nearestFlowVideoDurationMs(7060), 8000);
  assert.equal(nearestFlowVideoDurationMs(9300), 10000);
});

test('short action beat absorbs contiguous narration to form a coherent 8 second video window', () => {
  const planned = planFlowVideoWindows([
    scene('scene-001', 0, 2800, 'VIDEO', 'Troops charge.'),
    scene('scene-002', 2800, 4920, 'IMAGE_MOTION', 'Artillery fires.'),
    scene('scene-003', 4920, 7060, 'IMAGE_MOTION', 'They reach the gate.'),
    scene('scene-004', 7060, 9000, 'IMAGE_MOTION', 'Defenders respond.'),
  ]);
  assert.equal(planned.length, 2);
  assert.equal(planned[0].durationMs, 7060);
  assert.equal(planned[0].flow_video_duration_seconds, 8);
  assert.deepEqual(planned[0].video_span_scene_ids, ['scene-001', 'scene-002', 'scene-003']);
  assert.match(planned[0].narration, /Artillery fires/);
});

test('video fitter consumes the full source when only subtle retiming is needed', () => {
  const filter = createVideoFitFilter({ width: 1920, height: 1080, fps: 30, durationMs: 7060, sourceDurationMs: 8000, frameCount: 212 });
  assert.match(filter, /setpts=0\.88250000\*PTS/);
});

test('automatic video without a compatible spoken window falls back before spending Flow credits', () => {
  const planned = planFlowVideoWindows([
    scene('scene-001', 0, 1800, 'VIDEO', 'A brief action.'),
    scene('scene-002', 1800, 2500, 'MAP', 'The map appears.'),
  ]);
  assert.equal(planned[0].media_type, 'IMAGE_MOTION');
  assert.equal(planned[0].flow_video_duration_seconds, null);
  assert.match(planned[0].video_window_reason, /không cắt bỏ video/i);
});

test('default opening policy covers at least ten seconds continuously with Flow video', () => {
  const input = Array.from({ length: 12 }, (_, index) => scene(
    `scene-${String(index + 1).padStart(3, '0')}`,
    index * 2000,
    (index + 1) * 2000,
    'IMAGE_MOTION',
    `Opening narration beat ${index + 1}.`,
  ));
  const planned = planFlowVideoWindows(input, [], { openingVideo: { openingVideoEnabled: true, openingVideoMinSeconds: 10, openingVideoMaxSeconds: 20 } });
  const opening = planned.filter(item => item.opening_video);
  assert.ok(opening.length >= 1);
  assert.equal(opening[0].startMs, 0);
  assert.ok(opening.at(-1).endMs >= 10_000 && opening.at(-1).endMs <= 20_000);
  assert.ok(opening.every(item => item.media_type === 'VIDEO'));
  assert.ok(opening.every(item => [4, 6, 8, 10].includes(item.flow_video_duration_seconds)));
  assert.equal(planned.find(item => item.startMs >= opening.at(-1).endMs).media_type, 'IMAGE_MOTION');
});

test('Director may extend the continuous video opening to a coherent point up to twenty seconds', () => {
  const input = Array.from({ length: 12 }, (_, index) => scene(
    `scene-${String(index + 1).padStart(3, '0')}`,
    index * 2000,
    (index + 1) * 2000,
    'IMAGE_MOTION',
    `Opening narration beat ${index + 1}.`,
  ));
  const planned = planFlowVideoWindows(input, [], {
    openingVideo: { openingVideoEnabled: true, openingVideoMinSeconds: 10, openingVideoMaxSeconds: 20 },
    openingEndId: 'scene-009',
  });
  const opening = planned.filter(item => item.opening_video);
  assert.equal(opening.at(-1).endMs, 18_000);
  assert.ok(opening.every(item => item.media_type === 'VIDEO'));
});
