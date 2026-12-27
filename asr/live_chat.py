"""Publish previews and hand each completed recording to exactly one delivery path."""

from concurrent.futures import ThreadPoolExecutor
import json
import mmap
import os
from queue import SimpleQueue
import struct
import subprocess
import sys
from threading import Event
import time
from uuid import uuid4

import dictate
import talk
import worker


CAPACITY = 1024 * 1024


# Keep user text out of the command line. The socket is scoped to the
# configured anchor thread; Workspace alone chooses the destination.
WORKSPACE_CLIENT = """
import json, socket, sys
from pathlib import Path
from uuid import UUID

line = sys.stdin.buffer.readline()
msg = json.loads(line)
path = Path.home() / ".cache/bbdk-chat" / (str(UUID(msg["thread"])) + ".workspace.sock")
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(40)
    try:
        client.connect(str(path))
    except OSError:
        print(json.dumps({"take": msg["take"], "phase": "draft"}))
    else:
        client.sendall(line)
        with client.makefile("rb") as reader:
            sys.stdout.buffer.write(reader.readline(1024))
"""


def send_workspace(thread, started, text):
    take = uuid4().hex
    message = dict(thread=thread, take=take, startedAt=started, text=text)
    try:
        result = subprocess.run(
            ["wsl.exe", "--exec", "python3", "-X", "utf8", "-c", WORKSPACE_CLIENT],
            input=(json.dumps(message, ensure_ascii=False) + "\n").encode("utf-8"),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            env={**os.environ, "WSL_UTF8": "1"},
        )
    except OSError:
        return "draft"
    except subprocess.TimeoutExpired:
        return "unconfirmed"
    if result.returncode or not result.stdout.endswith(b"\n"):
        return "unconfirmed"
    try:
        ack = json.loads(result.stdout)
    except ValueError:
        return "unconfirmed"
    if (isinstance(ack, dict) and ack.get("take") == take
            and ack.get("phase") in ("sent", "draft", "unconfirmed")):
        return ack["phase"]
    return "unconfirmed"


def elapsed_ms():
    return time.monotonic_ns() // 1_000_000


def model_metrics(loaded, load_ms):
    # The runtime can select a different compute type than requested.
    engine = getattr(loaded.model, "model", None)
    fallback = loaded.fallback
    device = getattr(engine, "device", None)
    compute = getattr(engine, "compute_type", None)
    if compute in ("int8_float32", "int8_float16", "int8_bfloat16"):
        compute = "int8"
    if fallback not in ("no_device", "runtime", "cuda_init", "out_of_memory"):
        fallback = None
    return dict(v=1, pid=os.getpid(), model=loaded.name,
                device=device if device in ("cuda", "cpu") else "unknown",
                compute=compute if compute in ("float16", "int8") else "unknown",
                fallback=fallback, readyAt=time.time_ns() // 1_000_000,
                loadMs=load_ms, history=[])


class TakeTiming:
    """Monotonic boundaries on the capture thread, independent of microphone ticks."""

    def __init__(self):
        self.audio_ms = self.released = self.joined = self.finalized = None
        self.sending = None

    def result(self, phase):
        return dict(
            at=time.time_ns() // 1_000_000, phase=phase, audioMs=self.audio_ms,
            waitMs=self.joined - self.released if self.joined is not None else None,
            finalMs=self.finalized - self.joined if self.finalized is not None else None,
            totalMs=self.finalized - self.released if self.finalized is not None else None,
            deliveryMs=elapsed_ms() - self.sending if self.sending is not None else None,
        )


class VoiceMap:
    def __init__(self, thread, metrics):
        self.metrics = metrics
        self.thread = thread.lower()
        self.follow = os.environ.get("BBDK_CHAT_WORKSPACE") == "1"
        self.memory = None
        self.sequence = 0
        self.length = 0
        self.started = 0
        try:
            self.memory = mmap.mmap(-1, CAPACITY, tagname="Local\\BBDK.Voice." + self.thread)
            self.publish("idle")
        except (OSError, ValueError, TypeError) as error:
            dictate.notice(f"无法开启语音预览：{error}")

    def publish(self, phase, text=""):
        if self.memory is None:
            return
        try:
            frame = dict(thread=self.thread, phase=phase, text=text, startedAt=self.started)
            if self.follow:
                frame["follow"] = True
            payload = json.dumps(dict(frame, metrics=self.metrics),
                                 ensure_ascii=False, separators=(",", ":")).encode("utf-8")
            if len(payload) > CAPACITY - 8:
                # Telemetry must never displace text that fit in an older preview.
                payload = json.dumps(frame, ensure_ascii=False).encode("utf-8")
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
            dictate.notice(f"语音预览不可用：{error}")


class LiveChat:
    def __init__(self, thread, loaded, settings, *, load_ms=0):
        self.thread = thread
        self.model = loaded.model
        self.settings = settings
        self.metrics = model_metrics(loaded, load_ms)
        self.timing = TakeTiming()

    def ready(self):
        # The hotkey owner is the only process entitled to publish this thread.
        self.status = VoiceMap(self.thread, self.metrics)

    def finish(self, phase, text=""):
        if phase not in ("sent", "draft", "unconfirmed", "error", "cancelled", "empty"):
            phase = "unconfirmed"
        history = self.metrics["history"]
        history.append(self.timing.result(phase))
        del history[:-20]
        self.timing = TakeTiming()
        self.status.publish(phase, text)

    def record(self, hotkey, rate):
        if self.status.memory is None:
            if self.status.follow:
                raise RuntimeError("无法连接语音预览，请重启 BBDK。")
            return dictate.record_while_held(hotkey, rate, None, None)
        self.status.started = hotkey.pressed_at() if self.status.follow else time.time_ns() // 1_000_000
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
                self.timing.released = elapsed_ms()
            except Exception:
                self.finish("error")
                raise
            finally:
                stop.set()
                blocks.put(None)
            if take is None:
                self.finish("cancelled")
            elif not take[0]:
                self.finish("empty")
            else:
                self.timing.audio_ms = round(len(take[0]) * 1000 / (2 * rate))
                self.status.publish("recognizing", latest)
            if preview and preview.exception() is not None:
                dictate.notice(f"实时预览失败，仍将识别完整录音：{preview.exception()}")
        if take and take[0]:
            self.timing.joined = elapsed_ms()
        return take

    def deliver(self, path):
        try:
            raw, _ = worker.transcribe(self.model, path, self.settings)
        except Exception as error:
            self.finish("error")
            dictate.notice(f"本次识别失败：{error}")
            return True
        text = self.settings.finalize(raw)
        if not text.strip():
            self.finish("empty")
            dictate.notice("未识别到语音。")
            return True
        if self.timing.joined is not None:
            self.timing.finalized = elapsed_ms()
        self.status.publish("sending", text.strip())
        if self.status.follow:
            if self.status.memory is None or not self.status.started:
                self.finish("draft", text.strip())
                dictate.notice("无法确认录音目标，未发送。")
                return True
            self.timing.sending = elapsed_ms()
            phase = send_workspace(self.status.thread, self.status.started, text.strip())
            self.finish(phase, text.strip())
            return True
        self.timing.sending = elapsed_ms()
        print(json.dumps(text), flush=True)
        reply = sys.stdin.readline()
        if not reply:
            return False
        phase, text = json.loads(reply)
        self.finish(phase, text)
        return True


def main():
    settings = worker.read_settings(sys.argv[2] if len(sys.argv) > 2 else None, chat=True)
    started = elapsed_ms()
    loaded = worker.load_model_with_fallback()
    live = LiveChat(sys.argv[1], loaded, settings, load_ms=elapsed_ms() - started)
    try:
        dictate.main(live=live)
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
