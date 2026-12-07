"""Standalone, local TTS for the bbdk speak command."""

import argparse
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import http.client
import json
import math
import os
from pathlib import Path
import re
import sys
import tempfile
from time import perf_counter
import wave


def speech_speed(value):
    speed = float(value)
    if not math.isfinite(speed) or speed <= 0:
        raise argparse.ArgumentTypeError("speed must be a finite positive number")
    return speed


def default_model():
    if os.name == "nt":
        data = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData/Local"))
    else:
        data = Path(os.environ.get("XDG_DATA_HOME", Path.home() / ".local/share"))
    return data / "bbdk" / "voices" / "zh_CN-huayan-medium.onnx"


def spoken_text(text, dictionary):
    if dictionary is None:
        return text
    words = json.loads(dictionary.read_text(encoding="utf-8-sig"))
    if not isinstance(words, dict) or not all(
        key.strip() and isinstance(value, str) and value.strip() for key, value in words.items()
    ):
        raise ValueError("lexicon must map non-empty spellings to non-empty pronunciations")
    if not words:
        return text
    alternatives = []
    for word in sorted(words, key=len, reverse=True):
        left = r"(?<![A-Za-z0-9_])" if word[0].isascii() and word[0].isalnum() else ""
        right = r"(?![A-Za-z0-9_])" if word[-1].isascii() and word[-1].isalnum() else ""
        alternatives.append(left + re.escape(word) + right)
    return re.sub("|".join(alternatives), lambda m: words[m.group()], text)


def audio_chunks(voice, text, started, speed) -> Iterator[bytes]:
    from piper import SynthesisConfig

    produced = False
    config = SynthesisConfig(length_scale=voice.config.length_scale / speed)
    for chunk in voice.synthesize(text, syn_config=config):
        pcm = chunk.audio_int16_bytes
        if not pcm:
            continue
        if not produced:
            print(f"first_pcm_ms={(perf_counter() - started) * 1000:.0f}", file=sys.stderr)
            produced = True
        yield pcm
    if not produced:
        raise ValueError("model produced no audio for the supplied text")


def save_wav(output, rate, chunks):
    if output.suffix.lower() != ".wav":
        raise ValueError("--output requires a .wav file")
    temporary = tempfile.NamedTemporaryFile(dir=output.parent, delete=False)
    try:
        with temporary, wave.open(temporary, "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            for chunk in chunks:
                wav.writeframes(chunk)
        os.replace(temporary.name, output)
    finally:
        Path(temporary.name).unlink(missing_ok=True)


def play(rate, chunks, check=None):
    import sounddevice as sd

    with sd.RawOutputStream(samplerate=rate, channels=1, dtype="int16") as stream:
        try:
            for chunk in chunks:
                if check is None:
                    stream.write(chunk)
                    continue
                # Keep manual stop responsive even if a complete sentence is buffered.
                block_bytes = 2 * rate // 12
                for offset in range(0, len(chunk), block_bytes):
                    check()
                    stream.write(chunk[offset:offset + block_bytes])
        except BaseException:
            stream.abort()
            raise


# Keep closing quotes with their sentence, including a comma after quoted speech.
SENTENCE_END = re.compile(r"""(?:[。！？!?]+|(?<!\d)\.(?=\s|$)|\n+)[”’」』）)"']*(?![，,。！？!?」』”’])""")
SOFT_BREAK = re.compile(r"[，,；;：:]\s*|\s+")


def speech_segments(text):
    # A short first phrase reduces latency. Prefer sentence ends for natural prosody.
    rest = text.strip()
    target = 36
    while rest:
        end = next((m.end() for m in SENTENCE_END.finditer(rest, 0, min(len(rest), 161))
                    if m.end() <= 160), None)
        if end is None or end > target:
            limit = min(len(rest), end or 160, target)
            soft = list(SOFT_BREAK.finditer(rest, 0, limit))
            if soft and (end is not None or len(rest) > limit):
                end = soft[-1].end()
            elif (end or len(rest)) > 2 * target and any(
                    "\u3400" <= char <= "\u9fff" for char in rest[:target]):
                end = target
            elif end is None:
                end = min(len(rest), 160)
        segment, rest = rest[:end].strip(), rest[end:].lstrip()
        if segment:
            yield segment
            target = 80


def generate_segment(state, text, speed):
    import numpy as np
    from resident import check_session

    check_session(state)
    conn = http.client.HTTPConnection("127.0.0.1", state["port"], timeout=180)
    body = json.dumps(dict(model=state["name"], voice="bbdk", input=text, speed=speed,
                           response_format="pcm", stream=False), ensure_ascii=False).encode("utf-8")
    try:
        conn.request("POST", "/v1/audio/speech", body, {"Content-Type": "application/json",
                     "Authorization": "Bearer " + state["key"]})
        reply = conn.getresponse()
        if reply.status != 200 or reply.getheader("Content-Type") != "audio/pcm":
            raise RuntimeError(f"CosyVoice HTTP {reply.status}: {reply.read(300)!r}")
        pcm = np.frombuffer(reply.read(), dtype="<i2").astype(np.float32)
    except (OSError, http.client.HTTPException):
        check_session(state)
        raise
    finally:
        conn.close()
    peak = float(np.max(np.abs(pcm))) if pcm.size else 0
    if not peak:
        raise ValueError("CosyVoice returned empty or silent audio")
    return np.rint(pcm * min(1.30, 32000 / peak)).astype("<i2").tobytes()


def cosy_chunks(text, state, speed):
    segments = iter(speech_segments(text))
    with ThreadPoolExecutor(max_workers=1) as worker:
        pending = worker.submit(generate_segment, state, next(segments), speed)
        for segment in segments:
            pcm = pending.result()
            # Only one sentence of lookahead. It synthesizes while the caller plays pcm.
            pending = worker.submit(generate_segment, state, segment, speed)
            yield pcm
        yield pending.result()


def main():
    parser = argparse.ArgumentParser(prog="bbdk speak")
    parser.add_argument("text", help="text to speak, or - to read UTF-8 text from stdin")
    parser.add_argument("--engine", choices=("piper", "cosyvoice3"), default="piper")
    parser.add_argument("--speed", type=speech_speed, default=os.environ.get("BBDK_TTS_SPEED", "1.0"),
                        help="speech rate multiplier (default: BBDK_TTS_SPEED or 1.0)")
    parser.add_argument("--model", type=Path, help="local weights for the selected engine")
    parser.add_argument("--lexicon", type=Path, help="UTF-8 JSON spelling-to-pronunciation dictionary")
    parser.add_argument("--output", type=Path, help="write a WAV instead of playing on the default device")
    args = parser.parse_args()

    text = sys.stdin.read() if args.text == "-" else args.text
    text = spoken_text(text.strip(), args.lexicon)
    if not text.strip():
        raise ValueError("provide non-empty text")
    if args.engine == "cosyvoice3":
        from resident import check_session, service

        state = service(model=args.model)
        with closing(cosy_chunks(text, state, args.speed)) as chunks:
            if args.output:
                save_wav(args.output, 24000, chunks)
            else:
                play(24000, chunks, lambda: check_session(state))
        return
    args.model = args.model or default_model()
    if not args.model.is_file() or not Path(str(args.model) + ".json").is_file():
        raise FileNotFoundError(f"install the ONNX voice and its .onnx.json file at {args.model}")

    started = perf_counter()
    from piper import PiperVoice

    voice = PiperVoice.load(args.model, use_cuda=False)
    chunks = audio_chunks(voice, text, started, args.speed)
    if args.output:
        save_wav(args.output, voice.config.sample_rate, chunks)
    else:
        play(voice.config.sample_rate, chunks)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(130)
    except Exception as error:
        sys.exit(f"bbdk speak: {error}")
