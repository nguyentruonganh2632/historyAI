# State and artifact contracts

This document defines the persistence, resume, timing, and acceptance contracts implemented by the HistoryAI MVP. The project directory is the durable unit of work. `state.json` is authoritative for orchestration; files under `artifacts/` and `output/` are the durable products of stage agents.

Most current structured records use `schemaVersion: 1`; the Flow handoff manifest uses `schemaVersion: 3` because it includes batch provenance, prompt provenance, and reference-image provenance. They are regular JSON objects validated by the code that consumes them; the MVP does not yet ship standalone JSON Schema files or general migrations.

## Project directory

Each project lives at `projects/<project-id>/`:

```text
<project-id>/
  project.json              stable identity and user metadata
  config.json               resolved project configuration snapshot
  state.json                authoritative pipeline state and artifact registry
  events.ndjson             append-only operational event history
  .run.lock                 present only while a Director owns the project
  input/
    script.txt              original narration supplied at project creation
  artifacts/
    research/
    scripts/
    audio/
    timings/
    storyboards/
    prompts/
      scenes/
    visuals/
      jobs.json
      raw/
      approved/
    qa/
    subtitles/
    render/
      motion-clips/           cached frame-aligned MP4 clip per image scene
      motion-cache.json       source/motion/render fingerprints and clip hashes
  output/
    test.candidate.mp4       latest rendered candidate awaiting/retaining validation
    test.mp4
```

Project IDs must match `^[a-z0-9][a-z0-9-]{2,80}$`. The store resolves registered paths inside the project boundary. The dashboard serves only exact registered artifact paths and additionally verifies their filesystem real paths, preventing unregistered-file access and junction/symlink escapes. IDs are generated from a normalized title, UTC date, and a six-character UUID suffix.

## Project identity and configuration

`project.json` contains stable descriptive data:

```json
{
  "schemaVersion": 1,
  "id": "apollo-11-20260913-a1b2c3",
  "title": "Apollo 11",
  "createdAt": "2026-09-13T12:00:00.000Z",
  "updatedAt": "2026-09-13T12:00:00.000Z",
  "inputScript": "input/script.txt",
  "metadata": {
    "era": "1969",
    "location": "Earth-Moon system",
    "sources": []
  }
}
```

`config.json` is created by deep-merging `config/default.json` with the project's configuration overlay and recognized environment overrides. This snapshot makes the run settings inspectable. Secrets must remain in the environment or ignored `.env`; project configuration is not a secret store.

## Root state

The state document is created before the first run:

```json
{
  "schemaVersion": 1,
  "projectId": "apollo-11-20260913-a1b2c3",
  "status": "ready",
  "currentStage": null,
  "createdAt": "2026-09-13T12:00:00.000Z",
  "updatedAt": "2026-09-13T12:00:00.000Z",
  "blocked": null,
  "stages": {},
  "artifacts": {},
  "runCount": 0
}
```

After the first run, `lastProviders` records the effective TTS and visual provider IDs.

### Project statuses

| Status | Meaning |
| --- | --- |
| `ready` | Created or reset after Flow media was ingested; safe to run. |
| `running` | A Director has acquired the project lock and begun a run. |
| `paused` | A requested partial run completed through its `--until` stage. |
| `blocked` | Progress requires user action, such as Flow setup, login/2FA, quota reset, or image replacement. |
| `failed` | A non-blocking error exhausted the applicable retry path. |
| `completed` | Execution and validation finished through the final stage. |

`currentStage` is the stage most recently started or completed. `runCount` increments whenever the Director starts, including resume and unchanged verification runs.

## Stage records

The `stages` object always contains the thirteen canonical IDs in order:

```text
research, fact_check, script, tts, timing, beats, storyboard,
prompting, visuals, qa, subtitles, render, validation
```

Each begins as:

```json
{
  "id": "timing",
  "status": "pending",
  "attempts": 0,
  "inputFingerprint": null,
  "workerVersion": null,
  "provider": null,
  "startedAt": null,
  "finishedAt": null,
  "outputs": [],
  "error": null
}
```

Stage statuses are `pending`, `running`, `succeeded`, `failed`, `blocked`, `stale`, and `skipped`. The Director emits `stage.skipped` events but does not persist `skipped` during an unchanged run; a previously successful stage remains `succeeded`.

Important field semantics:

- `attempts` is cumulative for the life of the stage record and is not cleared by invalidation.
- `inputFingerprint` identifies the inputs, configuration, provider selection, and worker version used for the attempt.
- `workerVersion` comes from the stage agent and must change when output semantics change.
- `provider` is set when a stage result identifies one; most deterministic local stages leave it `null`.
- `outputs` contains artifact registry IDs, not paths.
- timestamps are ISO 8601 UTC strings.

A failure is persisted in this shape:

```json
{
  "kind": "required_action|transient|failure",
  "code": "FLOW_AUTH_REQUIRED",
  "message": "Google Flow requires an interactive sign-in or verification step.",
  "retryable": false,
  "action": "Complete login or 2FA in the legitimate Flow session, then resume.",
  "details": {}
}
```

For a blocked stage, the root `blocked` field duplicates the stage ID and error information so the CLI and dashboard can display the required action without inspecting every stage.

## Artifact registry

The `artifacts` object in `state.json` maps stable artifact IDs to file records:

```json
{
  "visual.raw.scene-001": {
    "id": "visual.raw.scene-001",
    "kind": "visual-raw",
    "path": "artifacts/visuals/raw/scene-001.png",
    "mime": "image/png",
    "sha256": "...",
    "bytes": 1496368,
    "stage": "qa",
    "dependencies": ["prompt.scene-001"],
    "metadata": {
      "sceneId": "scene-001",
      "provider": "local-card",
      "qaRefreshed": true
    },
    "createdAt": "2026-09-13T12:01:00.000Z"
  }
}
```

Registration requires the file to exist. The store records a project-relative path, detected MIME type, byte length, and SHA-256 digest. Later stages may intentionally re-register a stable ID; QA currently refreshes raw visual entries before registering approved copies, so the record's `stage` can become `qa` even though the file was originally generated during `visuals`.

### Artifact catalog

| Artifact ID or family | Path | Producer |
| --- | --- | --- |
| `research.pack` | `artifacts/research/research.json` | `research` |
| `fact_check.report` | `artifacts/research/fact-check.json` | `fact_check` |
| `script.narration` | `artifacts/scripts/narration.txt` | `script` |
| `script.package` | `artifacts/scripts/script-package.json` | `script` |
| `tts.audio` | `artifacts/audio/narration.wav` | `tts` |
| `tts.native_marks` | `artifacts/audio/native-marks.json` | `tts` |
| `tts.manifest` | `artifacts/audio/audio-manifest.json` | `tts` |
| `timing.words` | `artifacts/timings/word-timings.json` | `timing` |
| `beats.semantic` | `artifacts/beats/semantic-beats.json` | `beats` |
| `scene.manifest` | `artifacts/scenes/scene-manifest.json` | `storyboard` |
| `prompt.manifest` | `artifacts/prompts/prompts.json` | `prompting` |
| `prompt.<scene-id>` | `artifacts/prompts/scenes/<scene-id>.txt` | `prompting` |
| `visuals.jobs` | `artifacts/visuals/jobs.json` | `visuals` |
| `visual.raw.<scene-id>` | `artifacts/visuals/raw/<scene-id>.png|mp4` | `visuals`, refreshed by `qa` |
| `qa.visual_report` | `artifacts/qa/visual-qa.json` | `qa` |
| `qa.retry_state` | `artifacts/qa/retry-state.json` | `qa` |
| `visual.approved.<scene-id>` | `artifacts/visuals/approved/<scene-id>.png|mp4` | `qa` |
| `subtitles.srt` | `artifacts/subtitles/narration.srt` | `subtitles` |
| `subtitles.vtt` | `artifacts/subtitles/narration.vtt` | `subtitles` |
| `render.plan` | `artifacts/render/render-plan.json` | `render` |
| `render.motion-cache` | `artifacts/render/motion-cache.json` | `render` |
| `render.motion.scene-NNN` | `artifacts/render/motion-clips/scene-NNN.mp4` | `render` |
| `render.video-fit-cache` | `artifacts/render/video-fit-cache.json` | `render` |
| `render.video-fit.scene-NNN` | `artifacts/visuals/timeline/scene-NNN.mp4` | `render` |
| `render.concat` | `artifacts/render/visuals.ffconcat` | `render` |
| `render.candidate` | `output/test.candidate.mp4` | `render` |
| `render.video` | `output/test.mp4` | `validation` |
| `validation.report` | `artifacts/render/validation.json` | `validation` |

`artifacts/prompts/flow-batch.json` and `.csv` are prepared handoff files for the manifest provider. The JSON contract is schema v4 and contains a content-derived `batchId`; every job carries media type, requested beat duration, expected `.png` or `.mp4` filename, and prompt provenance. Because that provider blocks before the visual stage succeeds, these handoff files are not registered as successful stage outputs.

Project-owned reference images live under `input/references/`, with sanitized WebP copies described by `input/reference-images.json`. They are registered read-only artifacts for safe preview, fingerprinted from the storyboard stage onward, and never stored in global configuration.

`research/research.json` schema v1 stores atomic claims plus source records with `trustTier`, `independenceGroup`, `claimIds`, retrieval query, exact excerpt and revision/DOI URL. `research/fact-check.json` schema v2 stores validated evidence spans and deterministic claim status. User-supplied excerpts are always treated as tier D inside the research worker even if older project metadata claimed a higher tier.

## Fingerprints and unchanged-run resume

Before each stage, the Director computes a stable SHA-256 fingerprint from:

```text
stage ID
+ worker version
+ SHA-256 of input/script.txt
+ IDs and SHA-256 hashes of all artifacts output by all earlier stages
+ configuration and provider IDs relevant to that stage
```

Object keys are sorted recursively before hashing. Arrays retain their order.

A stage is skipped only if all three conditions hold:

1. its persisted status is `succeeded`;
2. its stored fingerprint exactly equals the new fingerprint;
3. every ID in `outputs` still has a registry record, the file exists, and its current SHA-256 equals the registered digest.

If any condition fails, that stage runs and downstream fingerprints naturally change. The unchanged integration test asserts that a second identical full run emits thirteen `stage.skipped` events and no `stage.started` event.

Each stage hashes only its relevant configuration and provider selection. For example, switching from local cards to Flow leaves research, script, narration, timing, storyboard, and prompts reusable, then invalidates visuals and their downstream consumers. The artifact dependency set is still conservative: each stage includes all earlier stage outputs rather than only direct declared dependencies.

External executable or model revisions are not discovered automatically. Change provider configuration or bump the relevant worker version when their output semantics change.

## Explicit invalidation

`historyai run <id> --from <stage>` and `historyai retry <id> --from <stage>` invalidate the selected stage and every later stage before execution.

Invalidation:

- changes prior non-pending statuses to `stale`;
- leaves already pending stages `pending`;
- clears `inputFingerprint`, `finishedAt`, and `error`;
- preserves `attempts`, `outputs`, artifact records, and files.

Preserving files is what makes selective recovery possible, but it also means `--from` is not a destructive rebuild command.

### Visual-cache provenance

The visual agent reuses an existing `.png` or `.mp4` only when its job is `succeeded` and its generation fingerprint still matches prompt, model, media type, asset type, and beat duration. A change resets only that scene. Explicit `--from visuals` preserves matching per-scene jobs; `--force-visuals` deliberately regenerates all scenes.

## Atomicity, locking, and events

JSON and text artifacts written through the shared filesystem helpers use:

1. a uniquely named temporary file in the destination directory;
2. a complete write;
3. a rename to the destination.

Approved media and imported Flow assets use a partial file followed by rename. Flow CLI outputs retain their `.png` or `.mp4` extension on the partial file until the command succeeds.

The Director creates `.run.lock` with exclusive-create semantics. Flow ingestion uses the same lock for its complete project mutation and releases it in a `finally` block. The lock contains a random token, process ID, and acquisition time. A second runner or ingester fails with `PROJECT_LOCKED`. If the lock modification time exceeds `director.lockStaleAfterMs`, the next owner removes it, creates a new lock, and emits `lock.recovered`. Release removes the lock only when its token matches the owner's token.

`events.ndjson` is append-only and contains one JSON object per line. Current event types include:

- `project.created`
- `run.started`, `run.finished`
- `stage.started`, `stage.succeeded`, `stage.skipped`
- `stage.retrying`, `stage.failed`, `stage.blocked`
- `flow.media_ingested`
- `lock.recovered`

State is authoritative if a process exits between a state save and its corresponding event append. Events are an operational audit trail, not a transaction log used to rebuild state.

## Per-scene visual jobs

`artifacts/visuals/jobs.json` is a checkpoint beneath the stage-level state:

```json
{
  "schemaVersion": 2,
  "provider": "flow-cli",
  "batchId": "flow-... when imported from a manifest batch",
  "jobs": {
    "scene-001": {
      "sceneId": "scene-001",
      "status": "pending|running|succeeded|failed|blocked",
      "flowGenerationStatus": "pending|running|succeeded|failed|blocked",
      "attempts": 1,
      "retryCount": 1,
      "mediaType": "IMAGE|IMAGE_MOTION|VIDEO|MAP|GRAPHIC",
      "assetType": "IMAGE|VIDEO",
      "prompt": "...",
      "promptHash": "...",
      "flowBatchId": "flow-... when imported from a manifest batch",
      "remoteJobId": null,
      "generatedAssetPath": "artifacts/visuals/raw/scene-001.png",
      "qaStatus": "PENDING",
      "error": null
    }
  }
}
```

The visual agent initializes one job per storyboard scene. It retains the job file only when the provider ID is unchanged, processes scenes in storyboard order, and persists before and after each generation attempt. Missing immediate-provider media retries up to `visual.maxAttempts` (three by default).

The current Flow CLI contract runs synchronously and does not yet submit and poll a durable remote job, so `remoteJobId` is normally `null`. A future asynchronous adapter must persist a remote ID before polling or downloading to avoid duplicate quota use after interruption.

### Manifest handoff and resume

With `flow-manifest`:

1. the provider writes schema-v4 JSON and CSV batches for all missing image/video scenes, with a content-derived immutable `batchId` and per-job `promptHash`;
2. the visual stage becomes `blocked` with `FLOW_BATCH_AWAITING_MEDIA`;
3. the user generates those assets in their legitimate Flow session;
4. the exact issued `flow-batch.json` is copied beside the downloaded images/videos;
5. `historyai flow ingest <id> --from <folder>` acquires the project lock and verifies the supplied manifest ID/content, current project manifest, prompts, and visual-job hashes before mutation;
6. matching images are converted to PNG while matching `.mp4` files are preserved byte-for-byte in `visuals/raw/`;
7. corresponding jobs become `succeeded` and retain both `promptHash` and `flowBatchId` provenance;
8. a previously blocked visual stage becomes `stale`, root state returns to `ready`, and the blocked record is cleared;
9. `historyai resume <id>` skips valid earlier stages and continues.

Missing imports remain listed for the operator. A missing manifest, invalid content-derived ID, different current batch, or changed prompt/job fingerprint is rejected before media is written. Older manifests must be regenerated by resuming the blocked visual stage. Imported media still must pass QA. Failures block with `FLOW_MEDIA_FAILED_QA` and exact scene IDs so only those assets need replacement.

## Audio and timing invariants

`audio/audio-manifest.json` records the parsed WAV properties and `masterTimeline: true`. The WAV reader derives duration from the RIFF `fmt ` and `data` chunks rather than trusting script estimates.

`timings/word-timings.json` must record:

- `audioMaster: true`;
- `audioDurationMs` equal to the measured WAV duration;
- timing `source` as `faster-whisper-word-alignment`, `native-speech-marks`, or the deterministic test fallback `duration-weighted-estimate`;
- ordered word records with `startMs < endMs`;
- first word `startMs === 0`;
- final word `endMs === audioDurationMs`.

When SAPI reports repeated progress events for one source character span, the Timing agent collapses them. Because some voices report offsets on a different engine clock, native positions are rescaled to the saved WAV clock.

`beats/semantic-beats.json` records spoken-pause, sentence, clause, and linguistic transition boundaries. `scenes/scene-manifest.json` is the canonical contract consumed by prompting, generation, QA, and render, and is expected to satisfy:

```text
scenes[0].startMs == 0
scenes[last].endMs == audioDurationMs
scenes[n].startMs == scenes[n - 1].endMs
scene.endMs > scene.startMs
scene.durationMs == scene.endMs - scene.startMs
```

Boundaries come from the actual aligned word clock: spoken pauses, sentence/clause endings, and explicit meaning-transition language. Only fragments too short to carry a visual idea are merged; continuous ideas are not split merely because a target duration elapsed. Every scene records the planned media type, motion and importance scores, visual/focus fields, prompt seed, expected Flow image/video path, QA status, and scene status. For VIDEO, the Visual Director may combine adjacent coherent beats into a single narration-anchored window and records the nearest native Flow duration (4, 6, 8, or 10 seconds), the covered beat IDs, and retiming ratio. Automatic VIDEO windows must be close enough to a native duration; otherwise they fall back to IMAGE_MOTION before credits are spent. Manual incompatible windows are blocked until replanned. QA rejects a returned clip whose duration cannot be fitted while preserving the complete shot.

Subtitle cues are derived directly from timed words. A cue closes at a sentence ending, nine words, or about 4.2 seconds; the final cue ends at the audio duration. Subtitle boundaries are independent of storyboard cuts.

## Visual QA invariants

Every raw scene image is inspected with Sharp. A local structural pass requires:

- successful decode;
- width and height at or above configured minimums;
- aspect ratio within `qa.aspectTolerance` of 16:9;
- mean RGB channel deviation at or above `qa.minimumChannelDeviation`;
- a SHA-256 not exactly duplicated by another scene.

Immediate providers may regenerate only the failing scene while attempts remain. `qa/retry-state.json` records each regeneration before it starts, so an interrupted or resumed QA run cannot reset and exceed the configured per-scene generation budget. A passing file is atomically copied into `visuals/approved/`. Render consumes only approved images/videos.

`prompts.json` retains concrete `acceptanceCriteria` for every scene. When semantic QA is enabled, a vision model scores relevance and historical plausibility, checks those criteria, detects unwanted text/watermarks, and returns a corrective prompt. Illustrated styles (2D, 3D, anime, watercolor, and storybook) additionally activate strict visual-medium QA even when the optional general semantic-QA toggle is off. Their Style Bible front-loads and repeats an immutable medium lock plus explicit forbidden media. A 2D project therefore rejects live action, real actors, photographic faces/skin, documentary footage, photorealism, CGI realism, and 3D rendering. Video review uses early/middle/late frames and every sampled frame must preserve the selected medium. A project using one of these strict styles cannot pass QA until a vision-capable model is configured. An immediate provider retries the failed scene with the returned correction while preserving the bounded retry budget. `visual-qa.json` records `semanticQaConfigured`, `strictStyleQa`, and `contentVerified`. When no applicable vision review is configured, content relevance, historical accuracy, continuity, unwanted marks, and perceptual uniqueness are not established.

## Render and final acceptance invariants

The render plan must use the storyboard's variable scene durations and measured audio duration. By default (`render.imageMotion: true`), the implemented FFmpeg plan:

- renders approved PNG files into individually cached, frame-aligned motion clips;
- applies only the manifest's supported subtle zoom/pan instruction to images; native VIDEO assets bypass Ken Burns entirely;
- normalizes VIDEO assets without generated audio and, when the native Flow duration is close to the narration window, retimes the complete source rather than discarding generated frames;
- scales and crop-fills every image to the configured 16:9 canvas without black padding;
- fingerprints the image, motion plan, duration, canvas, frame rate and encoder settings so unchanged clips are not rerendered;
- concatenates those clips with hard cuts at semantic-beat boundaries;
- produces constant configured frame rate and `yuv420p`;
- maps narration audio;
- embeds SRT as a `mov_text` subtitle stream;
- encodes using configured video/audio codecs, currently `libx264` and AAC;
- limits the output to the exact storyboard audio duration;
- enables MP4 fast start.

FFmpeg first renders a uniquely named partial file and atomically publishes it as `output/test.candidate.mp4`; it never writes over the last validated `test.mp4`. Validation fails unless the candidate has video, audio, and `mov_text` subtitle streams, exactly matches the configured width, height, frame rate, video codec, and audio codec, uses `yuv420p`, is within 0.01 of a 16:9 ratio, and differs from narration duration by no more than 500 ms. It then decodes the entire candidate with FFmpeg's null muxer. Only a passing candidate is atomically promoted to `output/test.mp4`, so a failed render or validation leaves the last validated video intact. The report records stream codecs, dimensions, frame rate, pixel format, duration measurements, and `passed`.

A project is `completed` only after the validation stage succeeds. The final user-facing file is always `output/test.mp4` for the MVP.

## Operational recovery guide

| Situation | Durable state | Recovery |
| --- | --- | --- |
| Process ends between stages | Earlier stages and artifacts remain succeeded and hashed. | Run `historyai resume <id>`. |
| Registered artifact is removed or changed | Hash verification prevents its stage from being skipped. | Resume; that stage and downstream work rerun as needed. |
| Flow CLI is not configured | Project/stage are blocked with `FLOW_CLI_NOT_CONFIGURED`. | Configure the command, then resume. |
| Flow requests login or 2FA | Project/stage are blocked with `FLOW_AUTH_REQUIRED`. | Complete the challenge manually, then resume. |
| Flow reports quota/rate limit | Project/stage are blocked with `FLOW_QUOTA_LIMIT`. | Wait or reduce load, then resume; no bypass is attempted. |
| Manifest assets are ready | Batch files and job state remain on disk. | Generate, download, ingest, then resume. |
| Only selected imported images fail QA | QA report names the failed scenes. | Replace those scene files, ingest again, then resume/retry from QA as appropriate. |
| A deliberate downstream rebuild is wanted | Existing files and artifacts remain. | Use `retry --from <stage>` and explicitly replace visual files if prompt-dependent regeneration is required. |
| Stale lock after a crash | `.run.lock` remains. | After the configured stale period, the next run recovers it automatically. |

Do not hand-edit `state.json` during an active run. Prefer the CLI and ingestion path so checksums, statuses, and events remain coherent.
