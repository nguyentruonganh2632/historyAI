# HistoryAI architecture

HistoryAI is a local, resumable Node.js modular monolith that turns a supplied historical narration into a 16:9 documentary video. One deterministic Director coordinates specialized stage agents. Google Flow is the sole production media generator for both images and videos; provider seams elsewhere preserve testability and TTS replacement, not alternate production video backends.

For the exact persisted state and artifact contracts, see [state-and-artifacts.md](state-and-artifacts.md).

## Runtime shape

```text
CLI or browser dashboard
          |
          v
   ProjectStore <----> project-local JSON, files, event log, run lock
          ^
          |
      Director
          |
          v
  ordered stage agents ----> TTS / visual provider adapters
          |
          v
     Sharp + FFmpeg ----> output/test.candidate.mp4 ----> validation ----> output/test.mp4
```

The MVP deliberately runs in one Node process. Agents are modules with explicit file inputs and outputs rather than services, queues, or independently stateful chat agents. This keeps crash recovery inspectable and avoids adding Redis, a database, or an external task runner before they are needed.

### Main modules

| Area | Implementation | Responsibility |
| --- | --- | --- |
| Entry points | `app/cli.mjs`, `app/server.mjs` | CLI commands, local HTTP API, static dashboard, in-memory run registry |
| Orchestration | `app/src/core/director.mjs` | Ordered execution, fingerprints, stage retries, blocking, invalidation, event emission |
| Persistence | `app/src/core/project-store.mjs` | Project creation/loading, atomic state saves, artifact registration/checksums, project locking |
| Contracts | `app/src/core/contracts.mjs` | Canonical stage order and allowed stage statuses |
| Agents | `app/src/agents/*.mjs` | One bounded transformation per pipeline stage |
| Providers | `app/src/providers/**` | Replaceable TTS and visual-generation implementations |
| Media | `app/src/media/**` | WAV inspection/test audio and pinned FFmpeg probing/rendering |
| Dashboard | `app/public/**` | Project creation, stage/status display, provider selection, run/resume, output link |

The runtime requires Node.js 22 or newer. `ffmpeg-static` and `sharp` are pinned npm dependencies. The same FFmpeg build handles metadata probing, full decode validation, and rendering. Windows SAPI is invoked through `tools/windows-sapi.ps1` when real local narration is selected.

## Pipeline

The stage order is a fixed contract:

```text
research -> fact_check -> script -> tts -> timing -> beats -> storyboard
         -> prompting -> visuals -> qa -> subtitles -> render -> validation
```

| Stage | Agent behavior | Primary outputs |
| --- | --- | --- |
| `research` | Splits narration into atomic claims, creates claim-specific bilingual queries, and collects pinned evidence from Wikipedia, Wikisource, Crossref abstracts, and user excerpts. Sources retain trust tier and independence group. | `research/research.json` |
| `fact_check` | DeepSeek/Vilao labels exact excerpts as supporting, contradicting, or irrelevant. Deterministic code validates every quote and assigns VERIFIED/SUPPORTED/UNVERIFIED/DISPUTED/INCORRECT from source tier and independence rules. | `research/fact-check.json` |
| `script` | Normalizes narration, rejects scripts under 12 words, estimates reading duration, records fact-check readiness, and optionally applies configured AI script reasoning. | `scripts/narration.txt`, `scripts/script-package.json` |
| `tts` | Calls the selected TTS provider, inspects the resulting WAV, and declares it the master timeline. | `audio/narration.wav`, `audio/native-marks.json`, `audio/audio-manifest.json` |
| `timing` | Runs faster-whisper CPU/INT8 after VieNeu/imported narration, aligns recognized words back to the authoritative script, and records real words, sentences, and pauses. Native SAPI marks and deterministic test timing remain compatible fallbacks. | `timings/faster-whisper.json`, `timings/word-timings.json` |
| `beats` | Splits the aligned narration at spoken pauses, sentence/clause boundaries, and linguistic meaning transitions. It never targets the former fixed six-second scene duration. | `beats/semantic-beats.json` |
| `storyboard` | Converts semantic beats into the canonical SceneManifest. By default the first 10-20 seconds are continuously covered by narration-aligned Flow video windows; the AI chooses a coherent endpoint. After that opening, the Visual Director resumes normal mixed-media decisions and groups selected beats into Flow-native 4/6/8/10-second video windows. Manual overrides and locked scenes take precedence. VIDEO routes to Flow video; MAP/GRAPHIC route to Flow images. | `scenes/scene-manifest.json` |
| `prompting` | Produces one concise provider-neutral 16:9 prompt and 3-8 image-verifiable acceptance criteria per scene. | `prompts/prompts.json`, `prompts/scenes/*.txt` |
| `visuals` | Uses the same Google Flow worker for image and video jobs and checkpoints every scene independently. The labelled local-card path exists only for offline tests. | `visuals/jobs.json`, `visuals/raw/*.png`, `visuals/raw/*.mp4` |
| `qa` | Checks image/video decode, dimensions, aspect ratio and exact duplicates; video semantic review uses a representative frame. Retry budgets persist and approved originals are copied separately, while status stays in the canonical SceneManifest. | `qa/visual-qa.json`, `qa/retry-state.json`, `visuals/approved/*` |
| `subtitles` | Groups word timings into SRT and WebVTT cues independently of visual scene boundaries. | `subtitles/narration.srt`, `subtitles/narration.vtt` |
| `render` | Caches frame-aligned FFmpeg motion clips for images and silent normalized timeline copies for Flow videos, then hard-cuts them at semantic boundaries. When the native 4/6/8/10-second Flow clip is close to its spoken window, FFmpeg subtly retimes the complete source so no generated frames are discarded. A materially incompatible video is rejected for regeneration or replanning; it is never shortened by throwing away part of the generated shot. VIDEO never receives Ken Burns motion. | `render/motion-clips/*.mp4`, `visuals/timeline/*.mp4`, `render/*cache.json`, `render/visuals.ffconcat`, `render/render-plan.json`, `output/test.candidate.mp4` |
| `validation` | Checks the configured stream contract, fully decodes the candidate, then atomically promotes it without risking the prior validated output. | `render/validation.json`, `output/test.mp4` |

Agents return artifact descriptors to the Director. The ProjectStore, rather than the agent, registers their checksums and commits stage state. Agents currently communicate through versioned files in the project artifact tree.

## Director boundary

The Director is the only pipeline scheduler. It:

- acquires one exclusive lock per project;
- resolves the selected TTS and visual providers;
- computes a stage input fingerprint;
- skips unchanged stages only after verifying every registered output hash;
- transitions stage and project status and appends lifecycle events;
- retries retryable stage failures up to the configured stage-attempt limit;
- persists and returns a structured `blocked` result when user action is required;
- supports intentional partial runs with `--until` and invalidation with `--from`.

Workers do not select the next stage and providers do not edit top-level project state. Visual generation is the one finer-grained workflow: `visuals/jobs.json` records independent scene attempts so already downloaded images can survive a blocked or interrupted batch.

## Provider boundaries

`createProviders()` supplies replaceable narration, alignment, and visual capabilities:

```text
TTS provider:    synthesize({ textPath, audioPath, marksPath, projectDir })
Alignment:       align({ audioPath, transcriptPath, outputPath, language })
Visual provider: generate({ scene, prompt, outputPath, projectDir, attempt })
Batch visual:    prepareBatch({ items, projectDir, artifactDir })
```

### TTS providers

- `vieneu-turbo` is the default Vietnamese narration path. It runs VieNeu-TTS v3 Turbo locally through the CPU/ONNX backend and emits 48 kHz PCM WAV. Because VieNeu does not expose word marks, the next stage runs faster-whisper and aligns its real audio timestamps back to the exact narration text.
- `windows-sapi` uses the installed Windows speech engine and captures native progress marks. It remains available for installed system voices.
- `imported-audio` accepts an authorized WAV/MP3 supplied by the user; faster-whisper aligns that audio to the supplied narration.
- `synthetic` / `synthetic-test-tone` creates deterministic quiet tone audio and deterministic timing marks. It is for tests only and never represents speech.

### Visual providers

- `flow-browser` switches the same supervised Flow project between Image and Video according to `SceneManifest.media_type`, downloads the result, and records the Flow media ID.
- `flow-cli` invokes one configured Flow-compatible command per missing scene with image/video type and duration tokens. Output is published only after success.
- `flow-manifest` writes one mixed image/video JSON/CSV Flow batch, then pauses for legitimate-session generation and ingestion.
- `local-card` creates conspicuously labelled 16:9 storyboard cards with Sharp. It exists so the whole application can be exercised without accounts or generation spend and must not be presented as Flow output.

Provider IDs are persisted in state and included in fingerprints. A project remembers the last selected TTS and visual providers for resume unless a run supplies overrides.

## Audio is the master timeline

The saved WAV duration controls every downstream time decision. Estimated script duration is informational only.

The timing and storyboard stages enforce these design rules:

- all public times use integer milliseconds;
- the first word and first scene begin at zero;
- the final word and final scene end at the measured WAV duration;
- scenes are contiguous, without timeline gaps;
- scene durations vary and boundaries prefer sentence or clause ends;
- visual beats are driven by real spoken pauses and meaning boundaries, not `idealSceneMs`;
- there is no one-sentence-per-image rule;
- subtitle cues come from words, not image cuts.

The render stage turns every approved image or Flow video into a configured-frame-rate clip lasting its narration-aligned window's rounded frame count. Images receive only the supported subtle motion instructions. Image motion uses smoothstep acceleration and a 4x internal working canvas before final-size output so sub-pixel camera movement does not become visible one-pixel jitter. Flow videos are crop-filled, normalized, stripped of generated audio, and consume the complete native clip through bounded visual-only retiming. If that would require a material speed change, rendering stops and the scene returns for regeneration or replanning instead of trimming or freezing away content. Separate content-addressed caches prevent unchanged image-motion and video-fit clips from being rerendered. FFconcat retains the exact narration durations, and the final composition is cut to the narration master duration with FFmpeg `-t`.

## CLI and local app shell

The CLI supports environment checks, project creation/listing, run/resume/retry, status, Flow image ingestion, the credential-free demo, and the dashboard server. `historyai run <id> --until <stage>` creates a recoverable partial run; `historyai retry <id> --from <stage>` invalidates that stage and everything after it.

The HTTP server binds to `127.0.0.1` by default and exposes:

- `GET /api/health`
- `GET /api/projects`
- `POST /api/projects`
- `POST /api/demo`
- `GET /api/projects/:id`
- `POST /api/projects/:id/run`
- `GET /api/projects/:id/artifact/:relativePath`

Runs started through the server are tracked in memory, while durable progress remains in project state. The browser dashboard polls while a run is active. It is a thin shell over the same Director and ProjectStore used by the CLI.

## Failure and pause behavior

Errors are separated into three operational classes:

- `BlockedError`: requires login, 2FA, Flow configuration, quota reset, or manual Flow media work. The stage and project become `blocked`; completed artifacts remain.
- `RetryableError`: may be retried by the Director or by the visual agent's bounded per-scene loop.
- validation/general errors: fail the stage and project immediately.

Flow generation retries each scene up to `visual.maxAttempts`. Structural QA can regenerate only the failed scene while attempts remain. Imported manifest media that fails QA pauses with exact scene IDs for selective replacement.

No external job queue is used. A `.run.lock` prevents concurrent local processes from running the same project, and a lock older than `director.lockStaleAfterMs` can be recovered.

## Security, provenance, and licensing

- Project IDs are constrained and paths are resolved inside the expected project or public directory.
- Child programs are spawned with argument arrays, `shell: false`, and hidden windows.
- Flow uses the user's legitimate session and does not export cookies or automate authentication challenges.
- Secrets belong in environment variables or the ignored `.env`; they must not be placed in project configuration, prompts, command arguments, or checked-in files.
- External source code is not adopted until source URL, exact commit, license, copied files, and modifications are recorded in `vendor/manifest.json` and `THIRD_PARTY_NOTICES.md`.

## MVP acceptance contract

A completed run is accepted only when:

1. all thirteen stages are `succeeded`;
2. timestamp-aligned semantic beats and canonical scenes contiguously span the narration WAV;
3. all raw Flow images/videos pass local structural QA and have approved copies;
4. SRT and WebVTT exist, and the MP4 contains a subtitle stream;
5. the MP4 contains video and audio streams, is approximately 16:9, and stays within 500 ms of the narration duration;
6. FFmpeg can decode the whole file without errors;
7. `render/validation.json` records `passed: true`.

The integration test also verifies the essential resume property: an unchanged second run skips all thirteen stages and starts none of them.

## Current MVP limits

- Automated multi-source research runs when the project enables its configured DeepSeek/Vilao reasoning stages. Wikipedia is tier C discovery evidence, Wikisource is a tier A primary-text repository, Crossref records with usable abstracts are tier B scholarly evidence, and manually pasted excerpts remain tier D until independently established. AI output cannot manufacture evidence or override exact-quote, independence, or trust-tier rules.
- QA always performs structural checks. When a configured vision model is enabled, it also scores literal beat relevance and historical plausibility, checks every acceptance criterion, flags unwanted text/watermarks and continuity defects, and supplies a corrective retry prompt. Without a vision model the report and Studio explicitly label the result as technically checked but content-unverified.
- The `flow-cli` adapter is synchronous per scene and relies on a user-selected compatible tool; it is not an official Google API integration.
- The server's running-task registry is process-local, and the dashboard polls rather than streaming events.
- Existing raw scene files are reused only when the completed job's generation fingerprint matches prompt, model, media type, duration and asset type. A change resets only that scene; `--force-visuals` explicitly regenerates every scene.
- Artifact dependency arrays are populated for prompts and visuals, while stage fingerprints currently use all earlier stage outputs as the effective dependency chain.

These constraints are intentional boundaries of the first end-to-end MVP and should remain visible until their corresponding providers and migrations are implemented.
