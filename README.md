# HistoryAI

Studio 0.2 adds a Vietnamese script editor, TXT/MD import, voice/audio settings,
DeepSeek-via-Vilao compatible API configuration, evidence/scene/prompt review,
Flow image import, pause controls and adaptive long-video scene counts.
See `docs/studio-0.2.md` for the current implementation and remaining account/integration dependencies.
Hermes is not integrated; the Director is HistoryAI's own orchestrator.

HistoryAI is a resumable local pipeline for turning a historical narration into a 16:9 documentary video. A deterministic Director coordinates specialized workers for research, fact checking, script preparation, TTS, faster-whisper word alignment, semantic visual beats, SceneManifest visual direction, prompt writing, Google Flow image/video generation, visual QA, subtitles, and FFmpeg mixed-media rendering. Google Flow is the only production media-generation backend; no direct video-generation API is used.

DeepSeek through Vilao can be enabled only for the stages that benefit from reasoning: research, fact checking, script review, visual direction, and prompting. Deterministic validation, timestamps, retry limits, cache ownership, and stage scheduling remain under the HistoryAI Director rather than the language model.

Research now works per atomic historical claim. It can collect revision-pinned encyclopedia evidence, primary-text repository excerpts and scholarly metadata/abstract evidence, while the Studio also accepts exact excerpts supplied by the user. A claim becomes VERIFIED only with two independent supporting sources including at least one tier A/B source and no contradiction; merely mentioning the same topic never counts as evidence.

By default, the Visual Director makes the opening continuously video-led for at least 10 seconds and at most 20 seconds, choosing a coherent endpoint from the narration. After the opening it returns to per-beat mixed-media decisions. For VIDEO scenes, it groups adjacent coherent spoken beats and selects Flow's native 4, 6, 8, or 10-second generation length. The narration timestamps stay authoritative; FFmpeg removes generated audio and normally fits the complete Flow clip to that spoken window with subtle bounded retiming. Images and videos are filtered by media kind so a late gallery thumbnail cannot be accepted for the wrong scene type.

Each project row in the Studio has its own delete button. One confirmation dialog is required; no project-name re-entry is needed. Removal is recoverable: the complete project directory is moved atomically into `projects/.trash` and active projects cannot be removed.

The image-motion renderer uses eased camera paths on a 4x internal canvas before 1080p/720p output, eliminating the one-pixel stop/jump pattern that can make very slow Ken Burns movement appear to shake.

The scene workspace supports per-beat review and overrides without changing the narration clock. A user can switch image/video media type, edit or AI-rewrite a prompt, select references, tune subtle image motion, regenerate one scene, approve/reject it, compare the original Flow video with its timeline-fitted version, and restore archived generations. Manual decisions are stored in the canonical SceneManifest and survive planning/resume until explicitly reset to the AI decision.

Scene actions stay in a sticky toolbar above the preview and edit fields. **Dùng ảnh cá nhân** accepts PNG, JPG, or WebP up to 40 MB; it preserves the original, creates a crop-filled 16:9 PNG and keeps subtle image motion when the scene uses IMAGE_MOTION. **Dùng video cá nhân** accepts MP4, MOV, WebM, or MKV up to 120 MB. It preserves the original and creates a silent 16:9/30 fps working copy, then trims a long clip or holds the final frame of a short clip to match the narration window exactly. Both choices lock the scene so Flow and automatic budget decisions skip it. Resetting the scene to the AI decision removes the personal-media override.

Phase 5 adds deterministic visual-variety planning, configurable ECONOMY/BALANCED/CINEMATIC/CUSTOM Flow budgets, one project Style Bible, recurring-entity references, continuity metadata, and scene locks. Budget values are user-configurable estimated units unless Google Flow exposes real usage; no external price is hard-coded. Manual media choices and locked scenes always win, with warnings instead of silent downgrades.

Visual-style choices are enforced media contracts rather than descriptive labels. In a 2D project every Flow prompt starts and ends with a strict hand-drawn/cel-animation lock and forbids live action, real actors, photographic faces, photorealism, realistic skin, documentary footage, CGI realism, and 3D rendering. Illustrated projects automatically require vision QA (including early/middle/late video frames); wrong-medium scenes fail and only that scene is regenerated within the existing three-attempt limit. A vision-capable model must be configured before such media can be approved.

Phase 6 adds production asset/video/timeline QA, deterministic final black/freeze analysis, conditional narration normalization near -16 LUFS, peak limiting, optional ducked/faded background music, manual SFX timeline support, polished canonical subtitles, 1080p H.264/AAC export, a fast 720p preview, and a structured final production report.

The recommended real visual provider is the pinned `gflow-cli` integration for `flow.google.com`; the older visible browser worker, configurable command adapter, and signed manifest fallback remain available. They use a legitimate user session and never export cookies, bypass quotas, or automate challenges. A clearly labelled local storyboard-card provider exists solely so the complete pipeline and renderer can be tested without spending external quota. See `docs/flow-provider.md`.

## Quick start

```powershell
cd D:\HistoryAI
npm ci
npm test
npm run doctor
npm run demo
```

The demo writes `projects\<id>\output\test.mp4`. It uses local VieNeu Turbo narration and local storyboard cards. The Studio can use the supervised Brave Flow worker after the user signs into a legitimate Flow account. See `docs\flow-provider.md`.

## CLI

```text
historyai doctor
historyai project new --title "Apollo 11" --script-file .\script.txt
historyai run <project-id> [--until <stage>] [--tts-provider vieneu-turbo|windows-sapi|imported-audio|synthetic] [--visual-provider gflow-cli|flow-browser|flow-cli|flow-manifest|local-card]
historyai resume <project-id>
historyai status <project-id> [--json]
historyai projects
historyai flow ingest <project-id> --from <download-folder>
historyai serve [--port 4311]
```

Run `node app\cli.mjs help` for the complete command reference.

## Safety and provenance

- Secrets remain in environment variables or ignored `.env` files.
- External services sit behind provider interfaces.
- Every stage and artifact is checksummed in project state.
- The dashboard serves only registered artifacts and rejects filesystem-link escapes.
- A successful stage is skipped on resume only when its input fingerprint and output hashes still match.
- QA retry budgets persist across interrupted runs, and a new render replaces `test.mp4` only after full validation.
- Flow submissions are tracked per scene so an interruption does not restart the batch.
- Manually vendored candidate source is not copied until its exact source, commit, and license are recorded in `vendor\manifest.json` and `THIRD_PARTY_NOTICES.md`; installed runtime packages remain governed by the lockfile and release-notice policy.

Architecture and acceptance criteria are documented under `docs\`.
