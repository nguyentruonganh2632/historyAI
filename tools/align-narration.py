"""Produce real word timestamps and pauses from narration audio with faster-whisper."""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--model", default="small")
    parser.add_argument("--language", default="vi")
    parser.add_argument("--cache", required=True)
    parser.add_argument("--transcript-file", default="")
    args = parser.parse_args()

    from faster_whisper import WhisperModel

    os.environ.setdefault("HF_HOME", args.cache)
    model = WhisperModel(
        args.model,
        device="cpu",
        compute_type="int8",
        download_root=args.cache,
        cpu_threads=max(1, min(8, os.cpu_count() or 4)),
    )
    initial_prompt = ""
    if args.transcript_file:
        initial_prompt = Path(args.transcript_file).read_text(encoding="utf-8")[:1000]
    segments_iter, info = model.transcribe(
        args.audio,
        language=args.language or None,
        beam_size=5,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 250},
        condition_on_previous_text=True,
        initial_prompt=initial_prompt or None,
    )
    segments = []
    words = []
    for segment_index, segment in enumerate(segments_iter):
        segment_words = []
        for word in segment.words or []:
            item = {
                "text": word.word.strip(),
                "startMs": round(float(word.start) * 1000),
                "endMs": round(float(word.end) * 1000),
                "probability": float(word.probability),
                "segmentIndex": segment_index,
            }
            if item["text"] and item["endMs"] > item["startMs"]:
                words.append(item)
                segment_words.append(item)
        segments.append({
            "index": segment_index,
            "text": segment.text.strip(),
            "startMs": round(float(segment.start) * 1000),
            "endMs": round(float(segment.end) * 1000),
            "wordCount": len(segment_words),
        })

    pauses = []
    for index in range(len(words) - 1):
        duration = words[index + 1]["startMs"] - words[index]["endMs"]
        if duration >= 120:
            pauses.append({
                "afterWordIndex": index,
                "startMs": words[index]["endMs"],
                "endMs": words[index + 1]["startMs"],
                "durationMs": duration,
            })

    result = {
        "schemaVersion": 1,
        "provider": "faster-whisper",
        "model": args.model,
        "device": "cpu",
        "computeType": "int8",
        "language": info.language,
        "languageProbability": float(info.language_probability),
        "durationMs": round(float(info.duration) * 1000),
        "words": words,
        "segments": segments,
        "pauses": pauses,
    }
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    partial = output.with_name(output.name + ".partial")
    partial.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    os.replace(partial, output)
    print(json.dumps({"ok": True, "words": len(words), "segments": len(segments)}))


if __name__ == "__main__":
    main()
