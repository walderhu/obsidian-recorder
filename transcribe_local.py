#!/usr/bin/env python3
"""Local Russian transcription smoke test for the Obsidian recorder plugin."""

from __future__ import annotations

import argparse
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path


ROOT = Path(__file__).resolve().parent
DEFAULT_AUDIO = ROOT / "samples" / "russian_test.mp4"
DEFAULT_MODEL = ROOT / "models" / "ggml-tiny.bin"
WHISPER_CLI = ROOT / "bin" / "whisper-cli"
BIN_DIR = ROOT / "bin"


def run(command: list[str], env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        command,
        cwd=ROOT,
        env=env,
        text=True,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=True,
    )


def convert_to_wav(source: Path, target: Path) -> None:
    run(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(source),
            "-ar",
            "16000",
            "-ac",
            "1",
            "-c:a",
            "pcm_s16le",
            str(target),
        ]
    )


def transcribe(audio: Path, model: Path, threads: int) -> str:
    env = os.environ.copy()
    env["LD_LIBRARY_PATH"] = f"{BIN_DIR}:{env.get('LD_LIBRARY_PATH', '')}"
    result = run(
        [
            str(WHISPER_CLI),
            "-m",
            str(model),
            "-f",
            str(audio),
            "-l",
            "ru",
            "-t",
            str(threads),
            "-nt",
            "-np",
        ],
        env=env,
    )
    return result.stdout.strip()


def main() -> int:
    parser = argparse.ArgumentParser(description="Transcribe an audio file with local whisper.cpp.")
    parser.add_argument("audio", nargs="?", type=Path, default=DEFAULT_AUDIO)
    parser.add_argument(
        "--model",
        type=Path,
        default=DEFAULT_MODEL,
        help="Whisper GGML model path. Default is tiny for low latency.",
    )
    parser.add_argument("--threads", type=int, default=8)
    args = parser.parse_args()

    if not args.audio.exists():
        print(f"Audio file does not exist: {args.audio}", file=sys.stderr)
        return 2
    if not args.model.exists():
        print(f"Model file does not exist: {args.model}", file=sys.stderr)
        return 2
    if not WHISPER_CLI.exists():
        print(f"whisper-cli does not exist: {WHISPER_CLI}", file=sys.stderr)
        return 2

    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="obsidian-recorder-asr-") as tmp:
        wav_path = Path(tmp) / "input.wav"
        convert_to_wav(args.audio.resolve(), wav_path)
        text = transcribe(wav_path, args.model.resolve(), args.threads)

    elapsed = time.monotonic() - started
    print(text)
    print(f"\n[local whisper.cpp: {elapsed:.2f}s, model={args.model.name}, threads={args.threads}]")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
