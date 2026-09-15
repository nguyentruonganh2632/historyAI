# Flow adapter boundary

HistoryAI does not bundle or guess a Google Flow automation tool. Configure only a tool you have inspected and are entitled to use with your own legitimate session.

The `flow-cli` provider launches one process per pending scene with an argument array and `shell: false`. Its configurable tokens are:

- `{promptFile}` — UTF-8 prompt file for one scene
- `{output}` — required temporary PNG destination
- `{sceneId}` — stable scene identifier
- `{projectDir}` — absolute project directory

The command must return exit code `0` and create `{output}`. HistoryAI then promotes it to the final raw visual path. Authentication, 2FA, CAPTCHA, policy, and quota challenges are never bypassed.

When no compatible CLI is available, use `flow-manifest`. It writes one schema-v2 JSON and one CSV batch under the project's `artifacts/prompts` directory. Both carry an immutable content-derived batch ID and per-scene prompt hashes. The Director pauses while the user generates files named `scene-001.png`, `scene-002.png`, and so on.

Copy the exact issued `flow-batch.json` beside the downloaded images before running `historyai flow ingest`. Ingest holds the project lock and rejects a missing, edited, stale, or different-project manifest before importing any image.

See `docs/flow-provider.md` for configuration and recovery details.
