# Phase 6 production polish

Phase 6 extends the existing QA, subtitle, render, and validation workers. Google Flow remains the only production image/video generator and narration remains the authoritative duration.

## Render sequence

1. Validate approved assets and continuous SceneManifest coverage.
2. Reuse or render image-motion clips and timeline-fit Flow videos.
3. Validate fitted Flow video resolution, FPS, pixel format, duration, decode, audio removal, black edges, and frozen intervals.
4. Analyze narration loudness, normalize toward the configured LUFS target only when needed, apply peak limiting, then optionally loop/fade/duck background music and mix configured SFX events.
5. Assemble the unchanged visual timeline with mastered audio and optional polished subtitles.
6. Decode and probe the candidate, detect black/frozen intervals, generate `final-report.json`, then atomically promote it to `output/final.mp4` and the legacy-compatible `output/test.mp4`.

## Configuration

- `audio`: loudness target, peak limit, music path/gain, side-chain ducking, fades, and manual `sfxEvents`.
- `subtitles`: enable flag, maximum characters per line, maximum two lines, minimum cue duration, and safe-margin metadata.
- `qa`: warning policy, strict warning mode, static-hold warning, black threshold, and freeze threshold.
- `transitions`: HARD_CUT is the applied production default.
- `render`: new projects default to 1920×1080, 30 fps, H.264, AAC, CRF 20, yuv420p.

## Reports

- `artifacts/qa/visual-qa.json`
- `artifacts/qa/video-qa.json`
- `artifacts/qa/timeline-qa.json`
- `artifacts/audio/mastering-report.json`
- `artifacts/subtitles/subtitle-manifest.json`
- `artifacts/render/validation.json`
- `artifacts/render/final-report.json`

Warnings normally produce `REVIEW_REQUIRED` while still exporting. Missing assets, invalid timeline coverage, corrupt media, unreadable narration, and codec/render failures block promotion. Strict QA can also block on warnings.

## Deliberate boundaries

- SFX events can be configured and mixed, but HistoryAI does not automatically select, generate, or download SFX.
- Technical temporal QA is deterministic. When a vision model is enabled, an early/middle/late contact sheet supports face, costume, flag, anatomy, object-morphing, and style review.
- The current renderer applies HARD CUT. Short dissolve remains deferred until it can be implemented without moving semantic boundaries.
