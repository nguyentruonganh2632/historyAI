# Third-party notices

No source code from the four candidate reference repositories has been copied into this project. Their evaluated commits, licenses, and reuse decisions are recorded in `vendor/manifest.json` and `docs/oss-evaluation.md`; mentioning a candidate does not make it a vendored dependency.

## Direct runtime packages

| Package | Pinned version | Declared package license | Purpose |
|---|---:|---|---|
| `sharp` | 0.35.4 | Apache-2.0 | Local test-card rasterization and structural image inspection |
| `ffmpeg-static` | 5.3.0 | GPL-3.0-or-later | Provides the Windows FFmpeg 6.1.1 binary used by the MVP renderer |
| `playwright-core` | 1.55.1 | Apache-2.0 | Drives the visible, supervised Brave/Chrome/Edge Flow worker |
| `vieneu` | 3.6.4 | Apache-2.0 | Local Vietnamese narration through the CPU/ONNX VieNeu-TTS v3 Turbo backend |
| `faster-whisper` | 1.2.1 | MIT | CPU/INT8 transcription, word timestamps, sentence alignment, and spoken-pause detection |
| `gflow-cli` | 0.73.2 | MIT | Unofficial, isolated command-line automation for the user's legitimate Google Flow session |

The installed FFmpeg binary reports `--enable-gpl --enable-version3`. Its included license/build readme files remain in `node_modules/ffmpeg-static`, including `ffmpeg.exe.LICENSE`, `ffmpeg.exe.README`, and `LICENSE`. FFmpeg source and compliance guidance is available at <https://ffmpeg.org/legal.html>. HistoryAI deliberately uses this same binary for metadata probing instead of installing a second FFprobe build with a separate provenance chain.

On Windows, Sharp installs the native `@img/sharp-win32-x64` package, declared `Apache-2.0 AND LGPL-3.0-or-later`, which includes libvips/native components. The lockfile records direct and transitive versions.

The Playwright Core license is preserved at `notices/playwright-core-LICENSE.txt`. HistoryAI does not install a bundled browser; the worker uses a browser selected by the user.

VieNeu is installed in an isolated, ignored Python environment under `tools/vieneu/.venv`; its full Apache-2.0 license remains in the package's `.dist-info/licenses` directory. Model files are downloaded to `tools/vieneu/cache` and are not committed. Review the license and usage terms of the exact model revision before redistributing a bundle.

Faster-whisper is installed in its own ignored Python environment under `tools/alignment/.venv`; package and transitive license metadata remain in that environment. Its model cache is kept under `tools/alignment/cache` and is not committed. The integration uses CPU INT8 and does not copy upstream source into HistoryAI.

gflow-cli is installed in an isolated, ignored tool environment under `vendor/gflow-cli`. Its MIT license is preserved at `notices/gflow-cli-LICENSE.txt`. It is an unofficial alpha tool that drives a headed Chrome session; it is not a Google API, does not bypass account limits or verification, and may require maintenance when Google changes the Flow interface.

This is a private local MVP, not a redistribution-ready package. Before distributing any application or binary bundle, choose a compatible project license, review every transitive/native license, preserve durable notices, satisfy GPL/LGPL source and relinking obligations for the exact builds, or replace the bundled native dependencies with externally managed builds whose license configurations fit the intended distribution. Do not rely on ignored `node_modules` as the release notice archive.
