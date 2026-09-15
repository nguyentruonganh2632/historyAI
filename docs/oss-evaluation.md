# Open-source component evaluation

Audit date: 2026-09-13

This document records the upstream projects evaluated for HistoryAI. The commit
hashes below are immutable review points, not dependencies. None of these
repositories is currently vendored into HistoryAI.

## Decision summary

| Project | Pinned commit | License finding | HistoryAI decision |
| --- | --- | --- | --- |
| [Saganaki22/ContentMachine](https://github.com/Saganaki22/ContentMachine) | `4819f9fc89926c2e8dfb3a215108be1a72dbe85f` | Apache-2.0 | Reference selected UI and project-management patterns; do not adopt its pipeline core. |
| [chenyuxiaojin/video-agent-skills](https://github.com/chenyuxiaojin/video-agent-skills) | `fc80890c7578279279bee301370a9f58d8123ec0` | MIT | Reference agent roles, artifact handoffs, checkpoints, and resume semantics; rewrite execution code. |
| [pancodo/gemini-live-agent-challenge](https://github.com/pancodo/gemini-live-agent-challenge) (AI Historian) | `4f76430b12d250f15f3a733c40e6c006afdf10fb` | MIT | Reference historical research, fact-validation, visual-bible, and anachronism-guard concepts only. |
| [hyang0129/video_agent](https://github.com/hyang0129/video_agent) | `0b5b439247f734dc4a9b993b656da18a064791a7` | Conflicting metadata; see below | Reference artifact, retry, and render-spec patterns only. Do not copy code until the license discrepancy is resolved or formally accepted. |

`fern-style` is treated as a description of the intended cinematic visual
aesthetic, not as a separately identified software dependency. The GUI,
pause/resume, scene selection, and restorable-project description from the
project discussion most closely matches `Saganaki22/ContentMachine`.

## 1. ContentMachine

- Repository: <https://github.com/Saganaki22/ContentMachine>
- Audited commit: [`4819f9fc89926c2e8dfb3a215108be1a72dbe85f`](https://github.com/Saganaki22/ContentMachine/commit/4819f9fc89926c2e8dfb3a215108be1a72dbe85f)
- License: [Apache License 2.0](https://github.com/Saganaki22/ContentMachine/blob/4819f9fc89926c2e8dfb3a215108be1a72dbe85f/LICENSE)
- Architecture: JavaScript; React 18, Vite, Tailwind, and Zustand frontend;
  Express backend with provider-specific routes for Gemini, Replicate, fal.ai,
  and ElevenLabs.

Useful ideas:

- Stage navigation, scene cards, progress display, and pause/resume controls.
- Individual asset regeneration, selection, and version history.
- Local session autosave, session browser, ZIP export/import, and restorable
  project state.
- Character/style reference controls and deterministic per-scene asset names.

Reasons not to use it as the pipeline core:

- Its output is an asset ZIP intended for a video editor, not a final FFmpeg
  render.
- Visual generation precedes optional audio, which conflicts with HistoryAI's
  rule that measured narration audio is the master timeline.
- Much of the orchestration is concentrated in a large frontend Zustand store;
  project state is not a durable backend workflow engine.
- Provider behavior is implemented directly in Express routes rather than
  behind stable provider interfaces.
- API keys are accepted from browser state and persisted to `backend/.env`.
  HistoryAI will instead keep secrets outside project artifacts and source
  control.

If source is copied later, preserve the Apache-2.0 license and notices and mark
modified copied files as required by the license. Third-party packages and
generation-provider terms remain separate obligations.

## 2. video-agent-skills

- Repository: <https://github.com/chenyuxiaojin/video-agent-skills>
- Audited commit: [`fc80890c7578279279bee301370a9f58d8123ec0`](https://github.com/chenyuxiaojin/video-agent-skills/commit/fc80890c7578279279bee301370a9f58d8123ec0)
- License: [MIT](https://github.com/chenyuxiaojin/video-agent-skills/blob/fc80890c7578279279bee301370a9f58d8123ec0/LICENSE)
- Architecture: eleven Claude Code skill directories, primarily Markdown
  instructions plus Python helper scripts. A Producer coordinates Research,
  Writing, Storyboard, Voice, Visual, DaVinci/CapCut editing, and Publishing
  roles through filesystem artifacts and `project.json`.

Useful ideas:

- Narrow worker responsibilities and explicit input/output files.
- Per-stage status values, resumable execution, and handoff-package validation.
- Research-to-script-to-storyboard role definitions.
- Parallel work only where artifacts are independent.

Required adaptations:

- Replace Claude-specific, mostly Chinese-language instructions with
  HistoryAI-owned prompts and typed schemas.
- Convert mandatory human checkpoints to configurable automated quality gates;
  the MVP should pause only for unavoidable interaction.
- Run TTS and alignment before final visual timing instead of producing voice
  and visuals from predicted storyboard durations in parallel.
- Replace DaVinci/VectCut targets with the HistoryAI FFmpeg renderer.
- Do not reuse the image helper unchanged. The README describes Gemini Image,
  but the audited implementation calls a `GPTIMG2`/`gpt-image-2` compatible
  endpoint and contains a machine-specific fallback secret path. This is both
  provider coupling and documentation drift.
- Add semantic visual QA and selective regeneration, which this project does
  not supply as a dedicated worker.

Any copied substantial portions must retain the MIT copyright and permission
notice.

## 3. AI Historian

- Repository: <https://github.com/pancodo/gemini-live-agent-challenge>
- Audited commit: [`4f76430b12d250f15f3a733c40e6c006afdf10fb`](https://github.com/pancodo/gemini-live-agent-challenge/commit/4f76430b12d250f15f3a733c40e6c006afdf10fb)
- License: [MIT](https://github.com/pancodo/gemini-live-agent-challenge/blob/4f76430b12d250f15f3a733c40e6c006afdf10fb/LICENSE)
- Architecture: Python 3.12 FastAPI and Google ADK orchestration, a Node.js
  WebSocket relay, React 19/TypeScript frontend, and Google Cloud services
  including Firestore, Cloud Storage, Document AI, Pub/Sub, and Secret Manager.
  Its `SequentialAgent` drives eleven phases and uses parallel per-scene
  researchers.

Useful ideas:

- Per-scene research fan-out followed by one evidence aggregator.
- Source trust tiers, contradiction flags, and explicit confidence labels.
- Structured fact validation as a hallucination firewall.
- A project visual bible, period constraints, and anachronism guards.
- Beat-level routing between illustration, cinematic still, and video.
- Checkpoint persistence and progress events.

Reasons to use concepts rather than its application code:

- It is tightly coupled to Google ADK, Google Cloud infrastructure, and named
  Gemini/Imagen/Veo model versions.
- It is a live interactive documentary/RAG/voice product, not a local Windows
  batch-to-MP4 renderer.
- It calls official GenAI/Vertex generation APIs and does not operate the
  user's legitimate Google Flow browser session.
- Several expensive or out-of-scope systems (OCR, maps, RAG, live voice, three
  cloud services) are unnecessary for the MVP.
- Its fact-validation phase follows some script/storyboard generation.
  HistoryAI should finish fact validation before generating paid visual media.

Any copied substantial portions must retain the MIT copyright and permission
notice. Model availability and Google service terms must be checked separately
at integration time.

## 4. video_agent

- Repository: <https://github.com/hyang0129/video_agent>
- Audited commit: [`0b5b439247f734dc4a9b993b656da18a064791a7`](https://github.com/hyang0129/video_agent/commit/0b5b439247f734dc4a9b993b656da18a064791a7)
- Architecture: Python 3.10, LangChain, Pydantic artifacts, MCP/FastAPI tools,
  per-run filesystem output, and FFmpeg. Nine stages exchange typed JSON files
  without shared mutable state. Its orchestrator supports bounded scene-level
  revision and selective reruns.

Useful ideas:

- `ScriptPackage -> VideoPlan -> AudioTimeline/VisualManifest -> RenderSpec`.
- Versioned schemas and deterministic per-run directories.
- Structured degraded-scene reports and bounded selective retry.
- Separating composition decisions from FFmpeg execution.
- Locally callable worker tools with test fixtures.

Required adaptations:

- Remove short-form, 9:16, and 15-60-second assumptions.
- Do not use its YouTube-caption fact miner as historical authority.
- Replace its default Linux/WSL2, NVIDIA/CUDA, and Chatterbox TTS coupling with
  provider interfaces that run on this Windows host.
- Its audio and visual workers independently consume `VideoPlan`; HistoryAI
  must instead measure audio first and derive visual timing from it.
- Do not inherit documented renderer gaps: incomplete audio padding, absent
  music mixing, unapplied Ken Burns/transitions, stubbed normalization, weak
  image relevance, and no CI.
- Exclude the optional Live2D submodule unless it receives its own dependency
  and license review.

### License discrepancy

The current root [`LICENSE`](https://github.com/hyang0129/video_agent/blob/0b5b439247f734dc4a9b993b656da18a064791a7/LICENSE)
and `pyproject.toml` identify MIT. However, the current README still states
that the project is under PolyForm Noncommercial 1.0.0 and that commercial use
is prohibited.

The history shows an explicit change from PolyForm Noncommercial to MIT in
commit [`a4aa09d3b83a746b13ef96ed368377f4bfff9853`](https://github.com/hyang0129/video_agent/commit/a4aa09d3b83a746b13ef96ed368377f4bfff9853),
while the README wording was left behind. This strongly suggests stale
documentation, but the repository remains internally contradictory. HistoryAI
will not copy or vendor its code unless the maintainer provides written
clarification or qualified legal review determines which grant governs.
Architectural ideas and public API shapes may be independently reimplemented.

## HistoryAI reuse policy

1. Keep all four repositories out of `vendor/` unless a later decision names
   exact files to import.
2. Record any future import with repository URL, immutable commit, source path,
   destination path, license, modifications, and required notices.
3. Prefer clean HistoryAI implementations of interfaces and schemas over
   copying coupled application code.
4. Keep upstream license texts in a third-party notices package whenever code
   is actually copied; evaluation alone does not add an upstream dependency.
5. Treat licenses of transitive packages, media assets, model outputs, and
   external service terms independently from each repository's source license.
