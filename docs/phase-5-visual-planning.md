# Phase 5 visual planning

Phase 5 is a deterministic planning layer inside the existing Visual Director workflow. It does not add a media provider or a competing timeline model.

## Planning order

1. The Visual Director proposes a factual visual for each timestamp-aligned semantic beat.
2. The Visual Variety Controller classifies composition and minimally varies repeated shots, camera direction, focus, and environmental context.
3. The Budget Manager ranks eligible action beats by motion, importance, and duration, then applies the project profile and optional limits.
4. Manual media overrides and locked scenes remain unchanged. Budget excess caused by protected scenes produces a warning.
5. The Prompt Agent composes the shared Style Bible, historical period, matched entity references, scene description, camera/continuity context, and negative constraints.
6. The existing Google Flow worker remains the only production image/video generator.

## Persistence and migration

- Project budget settings live in `config.json` under `budget`.
- The canonical Style Bible lives at `input/style-bible.json` and is created lazily for existing projects before the Director computes cache fingerprints.
- Reference entity metadata extends `input/reference-images.json`; existing references are treated as global STYLE references until categorized.
- Phase 5 metadata is added to each scene in `artifacts/scenes/scene-manifest.json`. Older manifests receive safe defaults when read and are persisted on the next edit or planning run.
- Existing generated assets are never deleted by profile changes. Downstream generation uses scene fingerprints and reuses compatible cached assets.

## Cost data

The current Flow browser/CLI integrations do not expose authoritative credit usage. The GUI therefore labels budget values as configurable estimated cost units. `imageCostUnit` and `videoCostUnit` can be changed in project configuration; no external price is hard-coded. A future Flow adapter may populate real usage without changing the SceneManifest timeline.
