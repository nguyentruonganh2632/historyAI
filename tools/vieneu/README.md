# VieNeu Turbo runtime

HistoryAI uses the isolated Python environment in `.venv` for `vieneu==3.6.4`.
The provider forces the CPU/ONNX v3 Turbo path and stores Hugging Face model
files in `cache`; both directories are excluded from source control.

The application boundary is `tools/vieneu-tts.py`. It lists the packaged
presets without loading the model and writes synthesized audio atomically as
48 kHz mono PCM WAV. The default voice is Minh Quân. No API key is required.

Upstream: https://github.com/pnnbao97/VieNeu-TTS

The installed package declares Apache-2.0. Its complete license is retained at
`.venv/Lib/site-packages/vieneu-3.6.4.dist-info/licenses/LICENSE`.
