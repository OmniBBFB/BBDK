"""Local batch ASR. Standard input and output carry one UTF-8 JSON message per line."""

import json
import re
import sys
from pathlib import Path
from time import perf_counter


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
    def __init__(self, options):
        if not isinstance(options, dict):
            raise ValueError("ASR config must be a JSON object")
        unknown = options.keys() - {"language", "terms", "replacements", "timings"}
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

        self.replacements = {}
        for source, target in rules.items():
            source = clean_term(source)
            if source in self.replacements:
                raise ValueError(f"duplicate normalized replacement: {source}")
            self.replacements[source] = clean_term(target)

        vocabulary = {}
        for term in [*terms, *self.replacements.values()]:
            term = clean_term(term)
            vocabulary.setdefault(term.casefold(), term)
        self.prompt = ", ".join(vocabulary.values()) or None

        self.pattern = None
        if self.replacements:
            sources = sorted(self.replacements, key=len, reverse=True)
            alternatives = "|".join(re.escape(source) for source in sources)
            # Chinese prose can touch a term directly. Avoid matching fragments
            # beside ASCII identifier characters, path separators or a namespace.
            self.pattern = re.compile(
                r"(?<![A-Za-z0-9_/\\.-])(?<!::)(?:"
                + alternatives
                + r")(?![A-Za-z0-9_/\\-]|::|\.[A-Za-z0-9_])"
            )

    def correct(self, text):
        if self.pattern is None:
            return text
        return self.pattern.sub(lambda match: self.replacements[match.group()], text)


def read_settings(path=None):
    options = json.loads(Path(path).read_text(encoding="utf-8-sig")) if path is not None else {}
    return DictationSettings(options)


def load_model():
    from faster_whisper import WhisperModel

    return WhisperModel("small", device="cpu", compute_type="int8", local_files_only=True)


def main():
    started = perf_counter()
    try:
        settings = read_settings(sys.argv[1] if len(sys.argv) > 1 else None)
    except (OSError, ValueError) as error:
        reply("error", f"Invalid ASR config: {error}")
        return 1

    try:
        model = load_model()
    except Exception as error:
        reply("error", f"Cannot load local Whisper small: {error}")
        return 1

    if settings.timings:
        print(f"asr_startup_ms={1000 * (perf_counter() - started):.0f}", file=sys.stderr)
    reply("ready", True)
    for line in sys.stdin:
        try:
            path = json.loads(line)
            started = perf_counter()
            with open(path, "rb") as audio:
                segments, info = model.transcribe(
                    audio,
                    task="transcribe",
                    vad_filter=True,
                    language=settings.language,
                    initial_prompt=settings.prompt,
                )
                text = "".join(segment.text for segment in segments)
            result = settings.correct(text)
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
