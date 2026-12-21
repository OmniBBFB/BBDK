"""Opt-in read-only Workspace previews. Only full recordings reach the chat pipe."""

from concurrent.futures import ThreadPoolExecutor
import json
import mmap
from queue import SimpleQueue
import struct
import sys
from threading import Event
import time

import dictate
import talk
import worker


CAPACITY = 1024 * 1024


class VoiceMap:
    def __init__(self, thread):
        self.thread = thread.lower()
        self.memory = None
        self.sequence = 0
        self.length = 0
        self.started = 0
        try:
            self.memory = mmap.mmap(-1, CAPACITY, tagname="Local\\BBDK.Voice." + self.thread)
            self.publish("idle")
        except (OSError, ValueError, TypeError) as error:
            dictate.notice(f"无法开启语音预览，仍可发送：{error}")

    def publish(self, phase, text=""):
        if self.memory is None:
            return
        try:
            payload = json.dumps(dict(thread=self.thread, phase=phase, text=text,
                                      startedAt=self.started), ensure_ascii=False).encode("utf-8")
            n = len(payload)
            if n > CAPACITY - 8:
                self.publish("error")
                return
            # Open with an odd sequence. Erase the old tail, then commit with an even one.
            struct.pack_into("<II", self.memory, 0, self.sequence + 1, n)
            self.memory[8:8 + n] = payload
            if self.length > n:
                self.memory[8 + n:8 + self.length] = bytes(self.length - n)
            self.length = n
            self.sequence = (self.sequence + 2) & 0xffffffff or 2
            struct.pack_into("<I", self.memory, 0, self.sequence)
        except (OSError, ValueError, BufferError, struct.error) as error:
            self.memory = None
            dictate.notice(f"语音预览不可用，仍可发送：{error}")


class LiveChat:
    def __init__(self, thread, model, settings):
        self.thread = thread
        self.model = model
        self.settings = settings

    def ready(self):
        # The hotkey owner is the only process entitled to publish this thread.
        self.status = VoiceMap(self.thread)

    def record(self, hotkey, rate):
        if self.status.memory is None:
            return dictate.record_while_held(hotkey, rate, None, None)
        self.status.started = time.time_ns() // 1_000_000
        self.status.publish("recording")
        stop = Event()
        blocks = SimpleQueue()
        prefix = latest = shown = ""
        offset = 0

        def decode(chunk, sample_rate):
            if stop.is_set():
                return []
            return talk.recognize(self.model, self.settings, chunk, sample_rate)

        def update(stable, draft):
            nonlocal prefix, latest
            prefix += stable
            latest = (prefix + draft).strip()

        def tick(pcm):
            nonlocal shown, offset
            # The hotkey loop feeds bounded chunks. The microphone callback only records.
            end = min(len(pcm), offset + rate * 4)
            if end - offset >= rate // 5 and blocks.qsize() < 120 and not preview.done():
                blocks.put(bytes(pcm[offset:end]))
                offset = end
            if latest != shown:
                shown = latest
                self.status.publish("recording", shown)

        with ThreadPoolExecutor(max_workers=1) as pool:
            try:
                preview = pool.submit(talk.transcribe_stream, blocks, stop, rate, decode,
                                      update, self.settings.correct)
            except RuntimeError as error:
                dictate.notice(f"无法启动实时预览，仍将识别完整录音：{error}")
                preview = None
            try:
                take = dictate.record_while_held(hotkey, rate, None, None, on_tick=tick if preview else None)
            except Exception:
                self.status.publish("error")
                raise
            finally:
                stop.set()
                blocks.put(None)
            if take is None:
                self.status.publish("cancelled")
            elif not take[0]:
                self.status.publish("empty")
            else:
                self.status.publish("recognizing", latest)
            if preview and preview.exception() is not None:
                dictate.notice(f"实时预览失败，仍将识别完整录音：{preview.exception()}")
        return take

    def deliver(self, path):
        try:
            raw, _ = worker.transcribe(self.model, path, self.settings)
        except Exception as error:
            self.status.publish("error")
            dictate.notice(f"本次识别失败：{error}")
            return True
        text = self.settings.finalize(raw)
        if not text.strip():
            self.status.publish("empty")
            dictate.notice("未识别到语音。")
            return True
        self.status.publish("sending", text.strip())
        print(json.dumps(text), flush=True)
        reply = sys.stdin.readline()
        if not reply:
            return False
        phase, text = json.loads(reply)
        self.status.publish(phase, text)
        return True


def main():
    settings = worker.read_settings(sys.argv[2] if len(sys.argv) > 2 else None, chat=True)
    live = LiveChat(sys.argv[1], worker.load_model(), settings)
    try:
        dictate.main(live=live)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
