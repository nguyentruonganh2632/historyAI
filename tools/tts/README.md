# Optional Vietnamese narration experiment

An isolated, unmodified `edge-tts==7.2.8` installation lives in the ignored
`.venv` directory. It is not a default HistoryAI provider and is not an official
Microsoft SDK. Its license is LGPL-3.0 with the SRT composer under MIT; upstream
notices remain in `.venv/Lib/site-packages/edge_tts-7.2.8.dist-info/licenses/LICENSE`.
Upstream: https://github.com/rany2/edge-tts

On 2026-09-13, voice discovery returned vi-VN-NamMinhNeural and
vi-VN-HoaiMyNeural, but both the complete user narration and a short NamMinh
test returned NoAudioReceived. No working audio was produced. Do not treat
zero-byte output as synthesized speech, retry continuously, or bypass service
controls. Use the existing imported-audio provider with an authorized WAV/MP3
until a working narration provider is configured.
