# Security and operational boundaries

HistoryAI is a local media pipeline. It processes user scripts, invokes local helper programs, hands media prompts only to Google Flow, imports downloaded images/videos, and renders video. Those boundaries should be treated explicitly: project inputs and downloaded files are untrusted data, while configured executables have the privileges of the user running HistoryAI.

## Security invariants

- Use only accounts and content the user is authorized to use.
- Use Google Flow through the user's legitimate session and normal product controls.
- Never bypass quotas, rate limits, authentication challenges, CAPTCHA, safety systems, or platform protections.
- Never export, scrape, copy, or commit browser cookies or session profiles for automation.
- Keep external services behind provider interfaces so a provider can be replaced without spreading credentials through worker code.
- Preserve third-party license notices and record any vendored source, version/commit, and license before copying it into `vendor`.

## Secrets and sensitive data

Store machine-local configuration in environment variables or `D:\HistoryAI\.env`. The repository ignores `.env`, but that is only a last line of defense: verify staged files before every commit and never paste secrets into source, `config/default.json`, project configuration, prompts, manifests, screenshots, or issue reports.

The current Flow adapter needs only these non-secret settings:

```dotenv
HISTORYAI_GFLOW_COMMAND=C:/Tools/gflow/gflow.exe
HISTORYAI_GFLOW_ARGS=["generate","--model","nano-banana","--prompt-file","{promptFile}","--output","{output}"]
```

Authentication should remain in storage managed by the reviewed Flow-compatible tool or in the user's interactive browser session. HistoryAI should not receive raw passwords, OAuth refresh tokens, cookies, or browser-profile paths.

When a project is created, HistoryAI merges the relevant Flow environment settings into that project's configuration snapshot at `projects\<id>\config.json`. Current `.env` Flow command/argument values also override the snapshot at run time so blocked projects can resume after adapter setup. This is why `HISTORYAI_GFLOW_ARGS` must never contain a bearer token, cookie, password, or other credential. Use the compatible tool's own protected credential store and pass only non-secret operation flags through HistoryAI.

Subprocesses inherit the complete HistoryAI environment. Consequently, every configured executable is a trust decision: a malicious or compromised helper can read any environment secret available to HistoryAI and can access files permitted to the current Windows user. Run only an executable whose origin and version have been reviewed, use the narrowest possible environment for HistoryAI, and do not keep unrelated credentials in that environment.

Treat `projects\<id>` as potentially sensitive. It contains the original narration, research notes, prompts, generated media, state, and an event trail. Flow command failures can include the final portion of the helper's standard output/error in `state.json` and `events.ndjson`; configure helpers never to print access tokens, cookies, authorization headers, or personal data. `HISTORYAI_DEBUG` also prints stack traces and should be disabled in shared logs.

## Safe subprocess model

HistoryAI launches FFmpeg, Windows PowerShell for SAPI, and the configured Flow-compatible command with Node's direct process-spawn API:

- `shell` is disabled, so arguments are not interpreted by `cmd.exe` or PowerShell.
- Arguments are passed as an array rather than concatenated into a command line.
- Helper windows are hidden on Windows.
- The Flow command runs with the project directory as its working directory.
- Flow placeholder expansion replaces values inside individual configured arguments; it does not perform shell expansion.
- Timeouts stop a hung direct child process: ten minutes for Flow/general helpers, fifteen minutes for FFmpeg, and three minutes for Windows SAPI.

Configure `HISTORYAI_GFLOW_COMMAND` as the executable path, not as a shell expression. Do not use pipes, redirection, `&&`, `;`, command substitutions, or embed a full command line in that variable. Put every option in `HISTORYAI_GFLOW_ARGS` as a separate JSON string. Quoting characters included inside an argument are passed literally and usually should be omitted.

The Flow adapter supplies prompts through a prompt file rather than placing prompt text on the command line. It requires the helper to write to an internal temporary path and promotes the file to its final name only after exit code `0`. A missing file is an error, and a non-zero exit removes the partial output when possible.

Current MVP limitations worth preserving during deployment or addressing before exposing the server beyond localhost:

- Standard output and error from child processes are buffered in memory; use quiet, trusted helpers and avoid unbounded diagnostic output.
- A timeout kills the direct child, but a third-party helper may have launched descendants that require its own cleanup strategy.
- Error records may persist a tail of helper output, so helpers must redact secrets at the source.
- `flow ingest` decodes selected images with Sharp and copies manifest-matched MP4 video. The dashboard imposes a 120 MB per-media UI limit; the CLI trusts the dedicated folder selected by the user. Import only expected Flow files and keep media libraries patched.

## Filesystem and project isolation

Project IDs are restricted to lowercase letters, digits, and hyphens. Internal artifact paths are resolved and checked against the project directory before registration, which blocks normal `..` path escapes. The local HTTP endpoint serves only exact paths recorded in `state.artifacts` and verifies their filesystem real paths remain inside the project, blocking unregistered-file access and junction/symlink escapes. Writes use temporary files followed by rename where practical, reducing the chance that interrupted writes are mistaken for complete artifacts.

Each artifact is hashed with SHA-256 and recorded in project state. On resume, a stage is skipped only if its input fingerprint still matches and all recorded output hashes verify. `artifacts\visuals\jobs.json` records per-scene generation progress, so a required-action pause does not require regenerating completed scenes.

Manual Flow downloads also have an explicit provenance boundary. The schema-v4 JSON manifest carries a content-derived `batchId`, media type, duration, and `promptHash` for every scene. `flow ingest` requires the exact manifest, verifies current prompt/job state, and rejects missing, edited, stale, or cross-project batches before media writes begin.

A `.run.lock` file prevents two Directors from running the same project concurrently. Flow ingestion acquires the same lock before reading the mutable project snapshot and holds it through image conversion, job/state writes, and event append; `finally`-based release covers both successful and rejected imports. The default stale-lock threshold is four hours. Before treating a lock as stale, confirm that no HistoryAI process or helper is still operating on that project.

The `projects`, `logs`, `temp`, `.env`, and dependency directories are ignored by Git according to repository policy. Ignoring files does not encrypt or securely erase them. Apply normal Windows permissions, disk encryption, retention, backup, and deletion practices appropriate for the source material.

## Login, 2FA, CAPTCHA, and quota handling

Authentication and provider limits are user-action boundaries, not retry targets:

1. The Flow-compatible command exits non-zero and reports an authentication, verification, 2FA, or CAPTCHA condition.
2. HistoryAI records `FLOW_AUTH_REQUIRED`, marks the visual stage and project as blocked, saves state, and releases the project lock.
3. The user completes the challenge directly in the legitimate provider session.
4. The user runs `node app\cli.mjs resume <project-id>`; completed scene outputs remain eligible for reuse.

Quota or rate-limit messages similarly produce `FLOW_QUOTA_LIMIT`. Wait for the official reset or reduce the workload. Do not rotate accounts, spoof identifiers, parallelize around the limit, or otherwise try to evade enforcement. Because provider messages vary, review an unexpected non-zero exit before repeatedly retrying it.

The manifest workflow is the safe fallback when direct automation cannot meet these constraints. It exports prompts and expected filenames, pauses, and imports only the user's completed downloads; it does not need HistoryAI to hold a live browser session.

The built-in `flow-browser` provider uses a visible Edge/Chrome window and an
isolated ignored profile. It does not copy the normal browser profile, suppress
automation signals, export cookies, automate login/2FA/CAPTCHA, or parallelize
generations. Its editable setting accepts only an exact HTTPS `flow.google.com`
project URL. A UI change or account challenge becomes an explicit blocked state;
the signed manifest workflow remains the recovery path.

## Local environment and supply-chain prerequisites

- Node.js 22 or newer.
- Install exactly from `package-lock.json` with `npm ci` for repeatable dependency resolution.
- The project dependencies provide pinned `ffmpeg-static` and Sharp packages. The same FFmpeg binary performs metadata probing and rendering. Run `npm run doctor` after installation and after dependency upgrades.
- Windows PowerShell and System.Speech/SAPI are required only for the default Windows TTS provider.
- A Flow-compatible tool is optional, separately installed, and must be reviewed before `HISTORYAI_GFLOW_COMMAND` is configured.

Package installation may execute dependency installation scripts and may retrieve platform binaries. Use the lockfile, review lockfile changes, obtain packages from the configured trusted registry, and perform dependency/license review before upgrades. Do not copy code from candidate open-source repositories until its exact origin and license are recorded in `vendor/manifest.json` and `THIRD_PARTY_NOTICES.md`.

## Deployment guidance

The MVP server binds to `127.0.0.1` by default and rejects request bodies larger than 1 MB. It still has no user authentication or authorization. Do not change the bind address or expose it through a proxy, tunnel, other machine, or the public internet until origin controls, rate limiting, structured redaction, hostile-file testing, and an authorization model have been added and reviewed. Run the pipeline as a standard Windows user, not an administrator, and keep the project root outside synchronized or shared folders unless that sharing is intentional.
