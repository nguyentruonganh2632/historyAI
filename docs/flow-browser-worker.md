# Supervised Google Flow browser worker

HistoryAI includes a visible-browser Flow worker for the user's own Google Flow
account. It is selected in Studio as **Flow tự động bằng trình duyệt**.

Studio exposes Flow image/video generation and QA as a separate action from final video render,
so a visual batch can be completed and reviewed before any MP4 work starts.

## Contract

1. The user saves an exact `https://flow.google.com/project/<id>` URL.
2. The worker launches the configured Brave/Chrome/Edge through Playwright using
   a dedicated ignored profile under `tools/flow/profiles/historyai-<browser>`.
3. The first connection opens the configured browser normally, without
   Playwright, so the user can complete sign-in, 2FA or CAPTCHA. The user then
   closes that window. The worker reopens the same dedicated profile only after
   the legitimate session exists; it never fills or bypasses authentication.
4. For each pending scene the worker selects Image or Video from
   `SceneManifest.media_type`, keeps 16:9, submits the immutable prompt, waits
   for a new Flow media ID, and downloads a PNG or original MP4.
   If Flow presents a visible verification during generation, the worker keeps
   the browser open and waits; the user must complete that verification.
5. `GenerationAgent` persists media type, output path, retry count, status and
   remote media ID before moving on. Its generation fingerprint lets one changed
   scene rerun without spending credits on unaffected scenes.
6. Structural QA handles both image and video decode. Video semantic QA uses a
   representative frame. The existing three-attempt ceiling remains.

The implementation does not remove browser automation indicators, export
cookies, copy the user's normal browser profile, solve challenges, parallelize
requests, or bypass quota controls. Flow UI changes can break selectors; in that
case use the signed manifest import workflow until the worker is updated.

## Recovery

- `FLOW_AUTH_REQUIRED`: finish the visible sign-in/verification and resume.
- `FLOW_QUOTA_LIMIT`: wait for the account limit or reduce the work; do not retry
  continuously.
- `FLOW_GENERATION_FAILED`: inspect the visible Flow page and logs, then retry the
  failed scene.
- Changed prompts invalidate only the affected visual job and downstream QA.

`config/flow.local` contains only local paths and the Flow project URL. Login
state remains inside the ignored browser profile and must never be committed or
copied into project artifacts.
