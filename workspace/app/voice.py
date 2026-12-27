"""Workspace voice endpoint. The profile identifies the recorder, not the recipient."""
from collections import deque
from contextlib import suppress
import fcntl
import json
import os
from pathlib import Path
import re
import selectors
import socket
import subprocess
import time
from uuid import UUID

HOME = Path.home()
PROFILE = HOME / ".config/workspace/voice.json"
MASTER = Path("/tmp") / ("workspace-voice-" + str(os.getuid()))


def load():
    if not PROFILE.exists():
        return None
    cfg = json.loads(PROFILE.read_text())
    if not isinstance(cfg, dict) or not isinstance(cfg.setdefault("follow", True), bool):
        raise ValueError("Invalid voice follow mode")
    if "channel" in cfg:
        if "thread" in cfg or not cfg["follow"]:
            raise ValueError("Voice channel requires follow mode and no thread")
        cfg["thread"] = cfg.pop("channel")
    if not isinstance(cfg.get("thread"), str):
        raise ValueError("Invalid voice UUID")
    cfg["thread"] = str(UUID(cfg["thread"]))
    if not isinstance(cfg.get("id"), str) or not re.fullmatch("[0-9a-f]{12}", cfg["id"]):
        raise ValueError("Invalid voice service ID")
    MASTER.mkdir(mode=0o700, parents=True, exist_ok=True)
    if MASTER.is_symlink() or MASTER.stat().st_uid != os.getuid() or MASTER.stat().st_mode & 0o077:
        raise ValueError("Unsafe Workspace control directory")
    return cfg


def connected(cfg):
    sock = HOME / ".cache/bbdk-chat" / (cfg["thread"] + ".sock")
    return sock.is_socket() and any(line.rstrip().endswith(" " + str(sock))
        for line in Path("/proc/net/unix").read_text(errors="replace").splitlines())


class Router:
    """One hotkey owner, one final in flight. Never derive a submission from a preview."""

    def __init__(self, cfg, poll, emit):
        self.cfg, self.poll, self.emit = cfg, poll, emit
        self.client = self.worker = self.take = None
        self.recent = deque(maxlen=128)
        folder = HOME / ".cache/bbdk-chat"
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        if folder.is_symlink() or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
            raise ValueError("请检查 ~/.cache/bbdk-chat 的目录权限")
        self.path = folder / (cfg["thread"] + ".workspace.sock")
        self.lock = self.path.with_suffix(".lock").open("a")
        self.server = socket.socket(socket.AF_UNIX)
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if self.path.is_socket():
                self.path.unlink()
            self.server.bind(str(self.path))
            self.server.listen(1)
            self.server.setblocking(False)
            poll.register(self.server, selectors.EVENT_READ, self.accept)
        except Exception:
            self.lock.close()
            self.server.close()
            raise

    def accept(self, _):
        with suppress(BlockingIOError):
            conn, _ = self.server.accept()
            if self.client:
                conn.close()
                return
            self.client = conn
            conn.setblocking(False)
            self.deadline = time.monotonic() + 4
            self.buffer = bytearray()
            self.poll.register(conn, selectors.EVENT_READ, self.read)

    def read(self, mask):
        peer = self.worker or self.client
        try:
            if mask & selectors.EVENT_WRITE:
                del self.outgoing[:peer.send(self.outgoing)]
                if not self.outgoing:
                    self.poll.modify(peer, selectors.EVENT_READ, self.read)
                return
            data = peer.recv(65536)
            if not data or len(self.buffer) + len(data) > 1 << 20:
                raise ValueError("incomplete voice frame")
            self.buffer.extend(data)
            if b"\n" not in data:
                return
            frame = json.loads(self.buffer)
            if not isinstance(frame, dict):
                raise ValueError("invalid voice frame")
            if self.worker:
                phase = "unconfirmed"
                if frame.get("take") == self.take["take"]:
                    phase = {"queued": "sent", "rejected": "draft"}.get(frame.get("status"), phase)
                return self.finish(phase)
            if (frame.get("thread") != self.cfg["thread"]
                    or not re.fullmatch("[a-f0-9]{32}", frame["take"])
                    or frame["take"] in self.recent
                    or type(frame["startedAt"]) is not int or frame["startedAt"] <= 0
                    or not isinstance(frame["text"], str) or not frame["text"].strip()):
                raise ValueError("invalid voice take")
            self.poll.unregister(peer)
            self.recent.append(frame["take"])
            self.take = {k: frame[k] for k in ("thread", "take", "startedAt", "text")}
            self.deadline = time.monotonic() + 40
            self.emit("voiceTake", self.cfg["id"], **self.take)
        except BlockingIOError:
            return
        except (OSError, KeyError, ValueError, TypeError, RecursionError):
            self.finish("unconfirmed")

    def reply(self, msg, agents):
        if (not self.take or self.worker or msg.get("id") != self.cfg["id"]
                or msg.get("take") != self.take["take"]):
            return
        kind = msg.get("kind")
        if kind in ("sent", "draft", "unconfirmed"):
            return self.finish(kind)
        pane = msg.get("pane")
        if (kind != "managed" or not isinstance(pane, str) or agents.get(pane) != self.cfg["host"]
                or not isinstance(msg.get("thread"), str) or time.monotonic() >= self.deadline):
            return self.finish("draft")
        payload = dict(pane=pane, thread=msg["thread"], take=self.take["take"], text=self.take["text"])
        self.outgoing = bytearray((json.dumps(payload, ensure_ascii=False) + "\n").encode())
        self.buffer.clear()
        self.worker = socket.socket(socket.AF_UNIX)
        try:
            self.worker.setblocking(False)
            self.worker.connect(str(self.path.with_name(self.cfg["thread"] + ".sock")))
            self.poll.register(self.worker, selectors.EVENT_WRITE, self.read)
        except OSError:
            self.finish("draft")

    def expire(self):
        if self.client and time.monotonic() >= self.deadline:
            self.finish("unconfirmed")

    def finish(self, phase):
        if self.take:
            ack = {"take": self.take["take"], "phase": phase}
            with suppress(OSError):
                self.client.sendall((json.dumps(ack) + "\n").encode())
        for peer in (self.client, self.worker):
            if peer:
                with suppress(KeyError):
                    self.poll.unregister(peer)
                peer.close()
        self.client = self.worker = self.take = self.buffer = self.outgoing = None

    def close(self):
        self.finish("unconfirmed")
        self.poll.unregister(self.server)
        self.server.close()
        self.path.unlink(missing_ok=True)
        self.lock.close()


def _diagnostic(event, code=None, reason=None, delay=None):
    # The recorder's output may contain private dictation. Only persist our
    # own fields, never the original message or a subprocess exception.
    row = {"at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "event": event}
    if code is not None:
        row["code"] = code
    if reason:
        row["reason"] = reason
    if delay is not None:
        row["retry_seconds"] = delay
    folder = HOME / ".cache/bbdk-chat"
    with suppress(OSError):
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        if folder.is_symlink() or folder.stat().st_uid != os.getuid():
            return
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = os.open(folder / "capture.log", flags, 0o600)
        try:
            os.fchmod(fd, 0o600)
            if os.fstat(fd).st_size >= 65536:
                os.ftruncate(fd, 0)
            os.write(fd, (json.dumps(row) + "\n").encode())
        finally:
            os.close(fd)


def _capture_result(proc):
    # The PTY bridge ignores SIGCHLD. Popen may report zero even on failure.
    # Read the Windows process result instead, without stalling the PTY loop.
    try:
        with proc.stdout as report:
            with suppress(OSError):
                os.set_blocking(report.fileno(), False)
            status = json.loads(report.read(512))
        event, reason, code = status["event"], status.get("reason"), status.get("code")
        if event == "busy":
            return event, None, None
        if event not in ("exit", "failed"):
            raise ValueError
        if type(code) is not int or not -(1 << 31) <= code < (1 << 32):
            code = None
        return event, code, reason if reason in CAPTURE_REASONS else "unknown"
    except (ValueError, KeyError, TypeError, OSError, RecursionError):
        return "failed", None, "launcher_lost"


class CaptureWatch:
    """Poll the single Windows launcher only while Workspace subscribes to voice."""

    def __init__(self, cfg):
        self.cfg = cfg
        self.child = None
        self.enabled = cfg.get("startCapture") is True
        self.next_try = 0
        self.delay = 3

    def tick(self):
        now = time.monotonic()
        if not self.enabled or now < self.next_try:
            return
        if self.child is None:
            try:
                self.child = launch_capture(self.cfg)
                self.started = now
                _diagnostic("launch")
                return
            except OSError:
                event, code, reason = "failed", None, "launch_error"
        else:
            if self.child.poll() is None:
                return
            event, code, reason = _capture_result(self.child)
            self.child = None
            if event == "busy" or code in (130, -1073741510, 3221225786):
                self.enabled = False
                _diagnostic(event, code, reason)
                return
            if now - self.started >= 60:
                self.delay = 3
        _diagnostic(event, code, reason, self.delay)
        self.next_try = now + self.delay
        self.delay = min(60, self.delay * 2)


CAPTURE_REASONS = frozenset({
    "none", "attached", "missing_launcher", "launcher", "python_exception",
    "file_missing", "permission", "audio", "cuda", "device", "hotkey", "out_of_memory", "native",
})


def launch_capture(cfg):
    # SIGCHLD is ignored by the PTY bridge, so report the actual Windows exit
    # code over stdout. Keep all raw diagnostics and transcripts off that pipe.
    script = r"""
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
function Watch-Capture {
    $session=[Diagnostics.Process]::GetCurrentProcess().SessionId
    $active=@(Get-CimInstance Win32_Process -Filter "Name='bbdk.exe' AND SessionId=$session" |
        Where-Object { !$_.CommandLine -or $_.CommandLine -match '\s"?(chat|dictate|whatever-talk)"?(\s|$)' })
    if ($active.Count) {
        if ($active.Count -ne 1 -or $active[0].CommandLine -notmatch '\s"?chat"?\s+"?THREAD"?(\s|$)') {
            return @{event='busy'}
        }
        $child=Get-Process -Id $active[0].ProcessId
        [void]$child.Handle
        $child.WaitForExit()
        return @{event='exit';code=$child.ExitCode;reason='attached'}
    }
    if (!$owns) { return @{event='failed';reason='launcher'} }
    $dir=Join-Path $env:LOCALAPPDATA 'bbdk'
    if (!(Test-Path -LiteralPath (Join-Path $dir 'bbdk.cmd') -PathType Leaf)) {
        return @{event='failed';reason='missing_launcher'}
    }
    $env:BBDK_CHAT_PREVIEW='1'
    $env:BBDK_CHAT_WORKSPACE='FOLLOW'
    $start=New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName=Join-Path $env:SystemRoot 'System32\cmd.exe'
    $start.WorkingDirectory=$dir
    $start.Arguments='/d /c .\bbdk.cmd chat THREAD >NUL'
    $start.UseShellExecute=$false
    $start.CreateNoWindow=$true
    $start.RedirectStandardError=$true
    $start.StandardErrorEncoding=[Text.Encoding]::UTF8
    $child=[Diagnostics.Process]::Start($start)
    $reason='none'
    while ($null -ne ($line=$child.StandardError.ReadLine())) {
        switch -Regex ($line) {
            '^Traceback '                     { $reason='python_exception'; break }
            '^FileNotFoundError:'              { $reason='file_missing'; break }
            '^PermissionError:'                { $reason='permission'; break }
            '^RuntimeError: .*Alt \+ X'        { $reason='hotkey'; break }
            '^(?:\w+\.)?PortAudioError: .*device' { $reason='device'; break }
            '^(?:\w+\.)?PortAudioError:'       { $reason='audio'; break }
            '^MemoryError:|out of memory'      { $reason='out_of_memory'; break }
            '^RuntimeError: .*(cuda|cublas)'  { $reason='cuda'; break }
            '^Fatal Python error:|^Windows fatal exception:|0xc000[0-9a-f]{4}' { $reason='native'; break }
            '^听写就绪'                        { $reason='none'; break }
        }
    }
    $child.WaitForExit()
    return @{event='exit';code=$child.ExitCode;reason=$reason}
}
$owns=$false
try {
    $mutex=[Threading.Mutex]::new($false,'Local\BBDK.Workspace.Capture')
    try { $owns=$mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $owns=$true }
    $result=Watch-Capture
} catch {
    $result=@{event='failed';reason='launcher'}
} finally {
    if ($owns) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}
[Console]::WriteLine(($result | ConvertTo-Json -Compress))
"""
    return subprocess.Popen(
        ["/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
         "-NoProfile", "-NonInteractive", "-Command",
         script.replace("THREAD", str(UUID(cfg["thread"]))).replace("FOLLOW", "0" if cfg.get("follow") is False else "1")],
        start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )
