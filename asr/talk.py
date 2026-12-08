"""Toggle-to-record live transcription for the Windows terminal."""
from concurrent.futures import ThreadPoolExecutor
import io
import os
from queue import Empty, SimpleQueue
import sys
from threading import Event, Lock
import time
import unicodedata
import wave

from worker import load_model, read_settings


UPDATE_SECONDS = 1.5
WINDOW_SECONDS = 12
RIGHT_CONTEXT = 2.0
PUNCTUATION = tuple("，。！？,.!?；;")


def recognize(model, settings, pcm, rate):
    # A WAV header lets faster-whisper resample from the input device's native rate.
    audio = io.BytesIO()
    with wave.open(audio, "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        wav.writeframes(pcm)
    audio.seek(0)
    started = time.monotonic()
    segments, _ = model.transcribe(
        audio, task="transcribe", language=settings.language, initial_prompt=settings.prompt,
        # A live window will be heard again with more context. Skip temperature
        # fallback here to keep a low-confidence draft from blocking new audio.
        vad_filter=True, word_timestamps=True, beam_size=1, temperature=0.0,
    )
    words = []
    for segment in segments:
        if segment.words:
            words.extend((word.start, word.end, word.word) for word in segment.words)
        else:
            words.append((segment.start, segment.end, segment.text))
    if settings.timings:
        print(f"asr_window_s={len(pcm) / (rate * 2):.2f} "
              f"asr_decode_ms={(time.monotonic() - started) * 1000:.0f}", file=sys.stderr)
    return words


def split_window(words, previous, duration, full):
    """Return the prefix to commit and the corresponding cut in audio seconds."""
    limit = duration - RIGHT_CONTEXT
    count = 0
    boundary = None
    for i, (_, end, text) in enumerate(words):
        if end > limit:
            break
        if not full and (i >= len(previous) or previous[i] != text):
            break
        count = i + 1
        if count < len(words):
            next_start = words[count][0]
            if text.rstrip().endswith(PUNCTUATION) or next_start - end >= 0.35:
                if not full or end >= limit - 2:
                    boundary = count, min(limit, (end + next_start) / 2)
        elif not full:
            # The last word has agreed twice and is followed by a long pause.
            boundary = count, end
    if boundary:
        return boundary
    if not full:
        return 0, 0.0

    # Roll forward even during silence or uninterrupted speech. Keep the word
    # spanning the cut and its right context for the next pass where possible.
    cut = min(limit, words[count][0]) if count < len(words) else limit
    if cut <= 0:  # A single segment spans the entire cut.
        return 1, words[0][1]
    return count, cut


def transcribe_stream(blocks, cancelled, rate, decode, show, correct):
    byte_rate = 2 * rate
    maximum = WINDOW_SECONDS * byte_rate
    interval = int(UPDATE_SECONDS * byte_rate)
    pending = bytearray()
    committed = []
    previous = []
    fresh = 0
    finished = False
    while not cancelled.is_set():
        if len(pending) < maximum and not finished:
            block = blocks.get()
            while block is not None:
                pending.extend(block)
                fresh += len(block)
                if len(pending) >= maximum:
                    break
                try:
                    block = blocks.get_nowait()
                except Empty:
                    break
            finished = block is None
        full = len(pending) >= maximum
        if not full and not finished and fresh < interval:
            continue
        size = min(len(pending), maximum)
        words = decode(bytes(pending[:size]), rate) if size else []
        if cancelled.is_set():
            break
        texts = [text for _, _, text in words]
        if finished and not full:
            committed.extend(texts)
            return " ".join(correct("".join(committed)).split())

        count, cut = split_window(words, previous, size / byte_rate, full)
        committed.extend(texts[:count])
        show(correct("".join(texts[:count])), correct("".join(texts[count:])))
        fresh = len(pending) - size
        del pending[:min(size, 2 * round(cut * rate))]
        previous = texts[count:]
    return ""


class Captions:
    def __init__(self):
        self.tty = sys.stderr.isatty()
        self.last = ""
        self.width = 0
        self.lock = Lock()
        self.finalizing = False

    def clear(self):
        if self.tty and self.last:
            print("\r" + " " * self.width + "\r", end="", file=sys.stderr, flush=True)
        self.last = ""

    def update(self, stable, draft):
        with self.lock:
            if not self.finalizing:
                self.draw(stable, draft)

    def stopped(self):
        with self.lock:
            self.clear()
            self.finalizing = True
            print("已停止收音，正在定稿。", file=sys.stderr, flush=True)

    def draw(self, stable, draft):
        if not stable and draft == self.last:
            return
        self.clear()
        if stable.strip():
            print(stable.strip(), file=sys.stderr, flush=True)
        if draft.strip():
            line = "草稿 · " + draft.strip()
            if self.tty:
                width = max(1, os.get_terminal_size(sys.stderr.fileno()).columns - 1)
                # Keep the live tail on one physical line even with Chinese characters.
                tail = []
                used = 0
                for char in reversed(line):
                    cells = 2 if unicodedata.east_asian_width(char) in ("F", "W") else 1
                    if used + cells > width:
                        break
                    tail.append(char)
                    used += cells
                self.width = used
                print("".join(reversed(tail)), end="", file=sys.stderr, flush=True)
            else:
                print(line, file=sys.stderr, flush=True)
        self.last = draft


def record_turn(hotkey, rate, decode, settings, captions):
    import sounddevice as sd

    blocks = SimpleQueue()
    cancelled = Event()
    errors = []

    def receive(data, frames, timing, status):
        if errors:
            return
        if status or blocks.qsize() >= 3000:  # At 20 ms per block, up to one minute of backlog.
            errors.append(str(status) or "识别跟不上录音速度")
            return
        blocks.put(bytes(data))

    with ThreadPoolExecutor(max_workers=1) as pool:
        result = pool.submit(transcribe_stream, blocks, cancelled, rate, decode,
                             captions.update, settings.correct)
        try:
            with sd.RawInputStream(samplerate=rate, channels=1, dtype="int16",
                                   blocksize=max(1, rate // 50), callback=receive) as stream:
                print("录音中 · 再按 Alt + X 结束本段。", file=sys.stderr, flush=True)
                while not hotkey.pop_press():
                    if result.done():
                        result.result()  # Propagate inference failures to the capture thread.
                    if errors or not stream.active:
                        raise RuntimeError(errors[0] if errors else "麦克风已停止")
                    time.sleep(0.01)
            if errors:
                raise RuntimeError(errors[0])
            # The stream is closed before EOF, so the final pass sees every captured block.
            captions.stopped()
            blocks.put(None)
            return result.result()
        finally:
            cancelled.set()
            blocks.put(None)


def main():
    import sounddevice as sd
    from dictate import Hotkey, notice

    settings = read_settings(sys.argv[1] if len(sys.argv) > 1 else None)
    with Hotkey() as hotkey:
        notice("正在加载本机 Whisper small…")
        model = load_model()
        device = sd.query_devices(kind="input")
        rate = int(device["default_samplerate"])
        sd.check_input_settings(channels=1, dtype="int16", samplerate=rate)

        def decode(pcm, rate):
            return recognize(model, settings, pcm, rate)

        while True:
            while hotkey.pop_press():
                pass
            notice(f"Whatever Talk 就绪 · {device['name']} · 按一下 Alt + X 开始；Ctrl+C 退出。")
            while not hotkey.pop_press():
                time.sleep(0.01)
            captions = Captions()
            try:
                text = record_turn(hotkey, rate, decode, settings, captions)
            except (sd.PortAudioError, RuntimeError) as error:
                captions.clear()
                notice(f"本段转写失败：{error}")
                continue
            finally:
                captions.clear()
            if text:
                print(text, flush=True)
            else:
                notice("未识别到语音。")


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as error:
        print(f"bbdk whatever-talk: {error}", file=sys.stderr, flush=True)
        sys.exit(1)
