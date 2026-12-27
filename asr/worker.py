"""Local batch ASR. Standard input and output carry one UTF-8 JSON message per line."""

import json
import os
import sys
from pathlib import Path
from time import perf_counter
from typing import NamedTuple

if __package__:
    from .postprocess import TextPostprocessor, punctuate_chinese
else:
    from postprocess import TextPostprocessor, punctuate_chinese


def reply(kind, value):
    print(json.dumps({kind: value}, ensure_ascii=True), flush=True)


def clean_term(value):
    if not isinstance(value, str):
        raise ValueError("dictionary entries must be strings")
    term = " ".join(value.replace("\0", "").split())
    if not term:
        raise ValueError("dictionary entries must contain text")
    return term


class DictationSettings:
    def __init__(self, options, *, raw=False, chat=False):
        if not isinstance(options, dict):
            raise ValueError("ASR config must be a JSON object")
        unknown = options.keys() - {"language", "terms", "replacements", "timings", "postprocess"}
        if unknown:
            raise ValueError(f"unknown config fields: {', '.join(sorted(unknown))}")

        language = options.get("language", "auto")
        if language not in ("auto", "zh", "en"):
            raise ValueError("language must be auto, zh or en")
        self.language = None if language == "auto" else language
        self.timings = options.get("timings", False)
        if not isinstance(self.timings, bool):
            raise ValueError("timings must be true or false")

        terms = options.get("terms", [])
        rules = options.get("replacements", {})
        if not isinstance(terms, list) or not isinstance(rules, dict):
            raise ValueError("terms must be an array and replacements must be an object")

        replacements = {}
        for source, target in rules.items():
            source = clean_term(source)
            if source in replacements:
                raise ValueError(f"duplicate normalized replacement: {source}")
            replacements[source] = clean_term(target)

        vocabulary = {}
        for term in [*terms, *replacements.values()]:
            term = clean_term(term)
            vocabulary.setdefault(term.casefold(), term)
        self.prompt = ", ".join(vocabulary.values()) or None

        # Legacy configs enable only their existing dictionary substitutions.
        normalize = options.get("postprocess", False)
        if not isinstance(normalize, bool):
            raise ValueError("postprocess must be true or false")
        self.correct = lambda text: text
        self.punctuate = False
        if raw or options.get("postprocess") is False:
            return
        if not chat:
            self.correct = TextPostprocessor(replacements, normalize=normalize)
        elif os.environ.get("BBDK_CHAT_POSTPROCESS") == "1":
            try:
                self.correct = TextPostprocessor(replacements, normalize=True)
                self.punctuate = True
            except (ValueError, OSError, RuntimeError) as error:
                print(f"聊天后处理不可用，将发送原始转写：{error}", file=sys.stderr)

    def finalize(self, text):
        if not self.punctuate:
            return self.correct(text)
        if not text.strip():
            return ""
        try:
            return punctuate_chinese(self.correct(text))
        except Exception as error:
            print(f"聊天后处理失败，将发送原始转写：{error}", file=sys.stderr)
            return text


def read_settings(path=None, *, raw=False, chat=False):
    options = json.loads(Path(path).read_text(encoding="utf-8-sig")) if path is not None else {}
    return DictationSettings(options, raw=raw, chat=chat)


class LoadedModel(NamedTuple):
    model: object
    name: str
    fallback: str | None = None


def load_model():
    return load_model_with_fallback().model


def load_model_with_fallback():
    from faster_whisper import WhisperModel

    source = os.environ.get("BBDK_ASR_MODEL", "small")
    path = Path(source)
    if source not in ("small", "large-v3-turbo") and not (
            path.is_absolute() and path.name == "large-v3-turbo" and path.is_dir()):
        raise ValueError("BBDK_ASR_MODEL must be small, large-v3-turbo or an absolute "
                         "path to a local large-v3-turbo directory")
    device = os.environ.get("BBDK_ASR_DEVICE", "cpu").lower()
    if device not in ("cpu", "auto"):
        raise ValueError("BBDK_ASR_DEVICE must be cpu or auto")
    fallback = None
    if device == "auto":
        try:
            import ctranslate2
            import numpy as np

            if ctranslate2.get_cuda_device_count():
                model = WhisperModel(source, device="cuda", compute_type="float16",
                                     local_files_only=True)
                # CUDA libraries can load lazily. Decode one second of silence before ready.
                segments, _ = model.transcribe(np.zeros(16000, dtype=np.float32),
                                               vad_filter=False, temperature=0.0)
                list(segments)
                print(f"ASR 使用 CUDA FP16。模型为 Whisper {path.name}。", file=sys.stderr)
                return LoadedModel(model, path.name)
            fallback = "no_device"
            print("ASR 未检测到 CUDA 设备，使用 CPU INT8。", file=sys.stderr)
        except Exception as error:
            detail = str(error).lower()
            if isinstance(error, MemoryError) or "out of memory" in detail:
                fallback = "out_of_memory"
            elif isinstance(error, (ImportError, OSError)) or any(
                    word in detail for word in (".dll", "not found", "cannot be loaded")):
                fallback = "runtime"
            else:
                fallback = "cuda_init"
            print(f"ASR 显卡初始化失败，改用 CPU INT8。请检查 CUDA 运行库：{error}",
                  file=sys.stderr)
    model = WhisperModel(source, device="cpu", compute_type="int8", local_files_only=True)
    return LoadedModel(model, path.name, fallback)


def transcribe(model, path, settings):
    """Decode one recording without altering Whisper's text."""
    with open(path, "rb") as audio:
        segments, info = model.transcribe(
            audio,
            task="transcribe",
            vad_filter=True,
            language=settings.language,
            initial_prompt=settings.prompt,
        )
        return "".join(segment.text for segment in segments), info


def main(*, raw=False, chat=False):
    started = perf_counter()
    try:
        settings = read_settings(sys.argv[1] if len(sys.argv) > 1 else None, raw=raw, chat=chat)
    except (OSError, ValueError) as error:
        reply("error", f"Invalid ASR config: {error}")
        return 1

    try:
        model = load_model()
    except Exception as error:
        reply("error", f"Cannot load local Whisper model: {error}")
        return 1

    if settings.timings:
        print(f"asr_startup_ms={1000 * (perf_counter() - started):.0f}", file=sys.stderr)
    reply("ready", True)
    for line in sys.stdin:
        try:
            path = json.loads(line)
            started = perf_counter()
            raw_text, info = transcribe(model, path, settings)
            result = settings.finalize(raw_text)
            if settings.timings:
                elapsed = (perf_counter() - started) * 1000
                print(
                    f"asr_transcribe_ms={elapsed:.0f} audio_s={info.duration:.2f} "
                    f"language={info.language}",
                    file=sys.stderr,
                )
            reply("text", result)
        except Exception as error:
            reply("error", str(error))
    return 0


if __name__ == "__main__":
    sys.exit(main())
