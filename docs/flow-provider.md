# Google Flow visual providers

Google Flow is HistoryAI's only production media-generation backend. The same Flow worker creates Nano Banana images and Flow videos according to each SceneManifest beat. No direct Veo, Kling, Runway, or generic video-provider integration exists. The app supports three Flow operating modes and one explicitly offline test fixture:

- `gflow-cli` is the built-in, pinned integration for the audited unofficial gflow CLI. It is the recommended automatic mode for `flow.google.com`.
- `flow-cli` invokes a separately installed, Flow-compatible batch command for each missing scene.
- `flow-browser` switches the authorized Flow project between image and video generation and downloads each result.
- `flow-manifest` writes mixed image/video JSON and CSV manifests, then pauses for legitimate-session generation and download.
- `local-card` creates labelled storyboard cards without contacting Flow. It is for pipeline and rendering tests, not final artwork.

HistoryAI does not ship a Google Flow client, credentials, cookies, or a quota workaround. Choose a compatible tool only after reviewing its source, license, account-access method, and compatibility with the current Flow service.

## Local prerequisites

- Windows with Node.js 22 or newer and npm.
- Dependencies installed from the lockfile with `npm ci`. This supplies the project-local FFmpeg binary used for both probing and rendering; a system-wide FFmpeg installation is not required.
- Windows PowerShell and an installed SAPI voice when using the default `windows-sapi` TTS provider. The `synthetic` provider is available for non-production tests.
- For `flow-cli`, a trusted compatible executable installed separately and an authenticated session belonging to the user.
- For `flow-manifest`, access to the user's legitimate Google Flow session and a download folder for completed images/videos.

Run the environment check before creating a real project:

```powershell
cd D:\HistoryAI
npm ci
npm run doctor
```

`doctor` loads the project-local `.env`, then verifies Node.js, project-local FFmpeg probing/rendering, Windows SAPI, and whether a Flow command is configured. The Flow check does not prove that the command is trusted, compatible, authenticated, or within quota.

## Option 1: direct `flow-cli` adapter

The adapter expects an executable that accepts prompt and output paths as separate arguments. It runs one missing scene at a time and must write the requested image or video to the exact supplied path.

Keep machine-specific setup in `D:\HistoryAI\.env`, which is ignored by Git:

```dotenv
HISTORYAI_GFLOW_COMMAND=C:/Tools/gflow/gflow.exe
HISTORYAI_GFLOW_ARGS=["generate","--model","nano-banana","--prompt-file","{promptFile}","--output","{output}"]
HISTORYAI_GFLOW_VIDEO_ARGS=["generate-video","--prompt-file","{promptFile}","--duration-ms","{durationMs}","--output","{output}"]
```

`HISTORYAI_GFLOW_ARGS` must be valid JSON containing only strings. These placeholders are available in each argument:

| Placeholder | Value |
| --- | --- |
| `{promptFile}` | Absolute path to the scene prompt text file |
| `{output}` | Absolute temporary `.png` or `.mp4` path the command must create |
| `{sceneId}` | Stable identifier such as `scene-001` |
| `{projectDir}` | Absolute path to the current project directory |
| `{mediaType}` | SceneManifest media type |
| `{durationMs}` | Exact semantic-beat duration requested by the narration timeline |

Equivalent defaults can be placed under `visual.flowCli` in `config/default.json`, but executable locations belong in `.env` when they differ by machine. Project creation snapshots the merged configuration into `projects\<id>\config.json`; on every CLI or dashboard run, current `.env` values for the Flow command and argument array take precedence so a blocked existing project can resume after setup. Do not place tokens, cookies, passwords, or exported browser profiles in either configuration file or in Flow arguments.

Create and run a project with the adapter:

```powershell
node app\cli.mjs project new --title "Example" --script-file .\script.txt
node app\cli.mjs run <project-id> --visual-provider flow-cli
```

The command starts with the project directory as its working directory. It writes to a same-extension partial path first; HistoryAI publishes the final `.png` or `.mp4` only after success.

Job state is saved after each transition in `artifacts\visuals\jobs.json`. Existing successful assets are not regenerated on resume. The default remains three attempts per scene.

### Required-action pauses

HistoryAI deliberately stops instead of trying to work around provider controls:

| Condition | State code | Required action |
| --- | --- | --- |
| Command is not configured | `FLOW_CLI_NOT_CONFIGURED` | Configure a reviewed compatible command, then resume. |
| Executable cannot be found | `FLOW_CLI_MISSING` | Correct the path or installation, then resume. |
| Output mentions login, sign-in, authentication, 2FA, verification, or CAPTCHA and exits non-zero | `FLOW_AUTH_REQUIRED` | Complete the interactive step in the user's legitimate session, then resume. |
| Output mentions quota, rate limiting, too many requests, or resource exhaustion and exits non-zero | `FLOW_QUOTA_LIMIT` | Wait for the official limit to reset or reduce the requested load, then resume. |

HistoryAI never enters credentials, solves a CAPTCHA, exports session cookies, rotates accounts, hides automation, or bypasses a quota. After the user resolves the condition, continue with:

```powershell
node app\cli.mjs resume <project-id>
```

Other non-zero exits and missing output files are treated as retryable failures. Inspect `state.json`, `events.ndjson`, and `artifacts\visuals\jobs.json` before retrying if the compatible command's behavior is unclear.

## Option 2: `flow-manifest` handoff

Use this mode when no reviewed compatible command is available, or when the Flow workflow requires interactive use:

```powershell
node app\cli.mjs run <project-id> --visual-provider flow-manifest --until visuals
```

At the visual stage, HistoryAI writes:

- `artifacts\prompts\flow-batch.json`, including an immutable content-derived `batchId`, project ID, scene IDs, model, per-job `promptHash`, prompts, expected filenames, reference-image hashes, and policy metadata.
- `artifacts\prompts\flow-batch.csv`, containing the same `batchId` and per-job provenance for a compatible batch interface or careful manual processing.

The Director then records `FLOW_BATCH_AWAITING_MEDIA` and pauses cleanly. The `batchId` covers media type, duration, prompt, model and expected filename. Keep every job mapped to its exact filename: `.png` for IMAGE/IMAGE_MOTION/MAP/GRAPHIC and `.mp4` for VIDEO.

Put all completed files in one download folder. Copy the exact JSON manifest issued with that batch into the same folder; do not reconstruct or edit it:

```powershell
Copy-Item D:\HistoryAI\projects\<project-id>\artifacts\prompts\flow-batch.json C:\Path\To\FlowDownloads\flow-batch.json
```

Then ingest and resume:

```powershell
node app\cli.mjs flow ingest <project-id> --from C:\Path\To\FlowDownloads
node app\cli.mjs resume <project-id>
```

Ingest requires `flow-batch.json`, verifies its content-derived ID against both its contents and the project's current manifest, and verifies every per-scene prompt hash against the current prompt and visual-job state before writing any image. A missing, edited, older, or different project's manifest is rejected. The entire project mutation is protected by the same project lock used by the Director, and that lock is released on success or failure.

When a project has reference images, the browser worker uploads each unique reference to the project's Flow asset library once, reuses it from that library, disables Flow's clear-on-submit option, and verifies that the required ingredient is attached before each independent scene submission. This preserves one-time upload while keeping per-scene checkpoints safe after interruption. A Flow UI that does not expose a usable image-upload or prompt-persistence control causes an explicit `FLOW_REFERENCE_UNAVAILABLE` pause instead of silently generating without the reference. The command-line adapter exposes `{referenceFiles}` and `{referenceFilesJson}` tokens for compatible tools; the manifest workflow lists the same reference files for manual upload.

After provenance checks pass, image files are decoded and normalized to PNG; Flow `.mp4` files are copied unchanged so the original generation is preserved. QA checks both kinds. The browser worker enforces x1 and selects Flow's native 4/6/8/10-second option recorded by the Visual Director. Coherent adjacent narration beats may share one video window. During render, generated audio is removed and the complete native video is subtly retimed to the immutable narration window when the difference is safe. A mismatched result such as an eight-second clip for a four-second spoken window is rejected and regenerated (up to the existing three-attempt limit), or the scene is replanned; HistoryAI never keeps only half of it. The original approved Flow video remains untouched.

Older manifests are intentionally rejected. Resume the project to issue a current schema-v4 mixed-media manifest before generation or import.

## Resuming and changing providers

The Director remembers the last selected providers in project state. `resume` therefore continues with the same visual provider and skips stages whose input fingerprints and artifact hashes remain valid. To deliberately switch modes, run the project again with an explicit provider and restart from the visual stage:

```powershell
node app\cli.mjs retry <project-id> --from visuals --visual-provider flow-manifest
```

Do not run two Directors against the same project. A per-project lock prevents normal overlap, and a stale lock is eligible for recovery after the configured four-hour threshold.
