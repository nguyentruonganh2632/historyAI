"""Small process boundary between HistoryAI and the local VieNeu SDK."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sys


def package_voices() -> dict:
    import vieneu

    source = Path(vieneu.__file__).parent / "assets" / "voices_v3_turbo.json"
    return json.loads(source.read_text(encoding="utf-8"))


def list_voices() -> None:
    data = package_voices()
    voices = []
    for name, value in data.get("presets", {}).items():
        voices.append(
            {
                "name": name,
                "description": value.get("description", ""),
                "gender": value.get("gender", ""),
                "culture": "vi-VN",
                "enabled": True,
                "provider": "vieneu-turbo",
            }
        )
    print(json.dumps({"defaultVoice": data.get("default_voice"), "voices": voices}, ensure_ascii=False))


def synthesize(args: argparse.Namespace) -> None:
    import numpy as np
    import soundfile as sf
    from vieneu import Vieneu

    text = Path(args.input).read_text(encoding="utf-8").strip()
    if not text:
        raise ValueError("Kịch bản trống.")

    voice = args.voice or package_voices().get("default_voice") or "Minh Quân"
    tts = Vieneu(mode="v3turbo", backend="onnx", precision="fp32")
    audio = np.asarray(tts.infer(text, voice=voice), dtype=np.float32)

    # Keep the existing -10..10 Studio control useful without changing pitch.
    if args.rate:
        import librosa

        speed = 2 ** (args.rate / 20)
        audio = librosa.effects.time_stretch(audio, rate=speed)

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    partial = output.with_name(output.name + ".partial.wav")
    sf.write(str(partial), audio, 48_000, subtype="PCM_16")
    os.replace(partial, output)

    marks = Path(args.marks)
    marks.parent.mkdir(parents=True, exist_ok=True)
    marks_partial = marks.with_name(marks.name + ".partial")
    marks_partial.write_text(
        json.dumps(
            {
                "provider": "vieneu-turbo",
                "voice": voice,
                "culture": "vi-VN",
                "marks": [],
                "note": "VieNeu does not expose word marks; timing is estimated from the master WAV.",
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    os.replace(marks_partial, marks)
    print(json.dumps({"ok": True, "voice": voice, "samples": int(audio.size)}))


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--list-voices", action="store_true")
    parser.add_argument("--input")
    parser.add_argument("--output")
    parser.add_argument("--marks")
    parser.add_argument("--voice", default="")
    parser.add_argument("--rate", type=int, default=0)
    args = parser.parse_args()
    if args.list_voices:
        list_voices()
        return
    if not all((args.input, args.output, args.marks)):
        parser.error("--input, --output and --marks are required")
    synthesize(args)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"VieNeu failed: {error}", file=sys.stderr)
        raise
