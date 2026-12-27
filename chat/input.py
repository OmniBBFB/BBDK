"""Bridge a pinned BBDK chat and optional live Workspace views over an existing SSH transport."""

import argparse
from collections import deque
import contextlib
import json
import os
from pathlib import Path
import re
import select
import shlex
import socket
import subprocess
import sys
import time
from uuid import UUID, uuid4


def endpoint(thread):
    folder = Path.home() / ".cache" / "bbdk-chat"
    return folder / (str(thread) + ".sock")


def send(thread):
    text = sys.stdin.buffer.read().decode("utf-8").strip()
    if not text:
        return
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(30)
        client.connect(str(endpoint(thread)))
        client.sendall((json.dumps(text) + "\n").encode())
        with client.makefile("rb") as response:
            line = response.readline()
        if not line:
            raise RuntimeError("连接已断开，投递状态未知，请核对 Codex 会话")
        result = json.loads(line)
        if result["status"] != "queued":
            raise RuntimeError(result["detail"])
        print(result["detail"], flush=True)


def relay(thread):
    import fcntl

    path = endpoint(thread)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.umask(0o077)
    with path.with_suffix(".lock").open("a") as lock, socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        path.unlink(missing_ok=True)
        server.bind(str(path))
        try:
            server.listen(4)
            print("Voice input connected", file=sys.stderr, flush=True)
            while True:
                ready, _, _ = select.select([sys.stdin.buffer, server], [], [])
                if sys.stdin.buffer in ready:
                    return  # the SSH peer closed
                client, _ = server.accept()
                with client:
                    client.settimeout(5)
                    try:
                        with client.makefile("rb") as request:
                            line = request.readline(1 << 20)
                        if not line.endswith(b"\n"):
                            continue
                    except OSError:
                        continue
                    # Forward one bounded frame. Only the workstation chooses the delivery policy.
                    sys.stdout.buffer.write(line)
                    sys.stdout.buffer.flush()
                    ack = sys.stdin.buffer.readline()
                    if not ack:
                        return
                    with contextlib.suppress(OSError):
                        client.sendall(ack)
        finally:
            path.unlink(missing_ok=True)


def replies():
    return Path.home() / ".cache" / "bbdk-chat" / "replies"


def owned(ticket, thread):
    if not re.fullmatch(r"[0-9a-f]{32}", ticket.name) or ticket.is_symlink():
        return False
    marker = ticket / "thread"
    try:
        return marker.is_file() and not marker.is_symlink() and marker.read_bytes() == str(thread).encode()
    except OSError:
        return False


def discard(ticket):
    with contextlib.suppress(OSError):
        (ticket / "speech.txt").unlink(missing_ok=True)
        (ticket / "thread").unlink(missing_ok=True)
        ticket.rmdir()


def reserve(thread):
    root = replies()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    cutoff = time.time() - 86400
    for old in root.iterdir():
        with contextlib.suppress(OSError):
            if old.lstat().st_mtime < cutoff and owned(old, thread):
                discard(old)
    ticket = root / uuid4().hex
    ticket.mkdir(mode=0o700)
    try:
        (ticket / "thread").write_text(str(thread), encoding="ascii")
    except OSError:
        discard(ticket)
        raise
    return ticket


def playback_ticket(thread):
    # A Workspace watcher opens this rollout before the submission can reach Codex.
    # Standalone input still works with the pinned watcher or no player at all.
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(1)
        try:
            client.connect(str(endpoint("voice")))
            client.sendall(json.dumps({"thread": str(thread)}).encode() + b"\n")
            with client.makefile("rb") as stream:
                result = json.loads(stream.readline(4096))
            ident = result.get("reply_id") if isinstance(result, dict) else None
            if isinstance(ident, str) and re.fullmatch("[0-9a-f]{32}", ident):
                ticket = replies() / ident
                if owned(ticket, thread):
                    return ticket
        except (OSError, ValueError, RecursionError):
            pass
    return reserve(thread)


@contextlib.contextmanager
def connect_codex():
    # Only the workstation uses WebSockets. Windows embeds this module in the WSL relay.
    from websockets.exceptions import WebSocketException
    from websockets.sync.client import unix_connect

    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
    path = home / "app-server-control" / "app-server-control.sock"
    try:
        with unix_connect(str(path), open_timeout=4, close_timeout=1, max_size=16 << 20) as client:
            yield client
    except WebSocketException as exc:
        raise ConnectionError("Codex 本地连接中断") from exc


class InactiveView(Exception):
    pass


class SubmissionUnconfirmed(Exception):
    pass


def check_view(pane, thread):
    # Match the same active view identity as Workspace's agentState query. The
    # pane label alone cannot authorize a Codex thread after a terminal reconnect.
    token = ("WORKSPACE_VIEW=WS-" + pane).encode("ascii")
    matches = []
    try:
        status = subprocess.check_output([Path.home() / ".local/bin/agent-done", "status", "-json"],
                                         stderr=subprocess.DEVNULL, timeout=2)
        for session in json.loads(status)["sessions"]:
            for view in session.get("views") or []:
                if view.get("active") is not True:
                    continue
                pid = view["owner_pid"]
                if type(pid) is not int or pid < 1:
                    raise InactiveView
                proc = Path("/proc") / str(pid)
                try:
                    env = (proc / "environ").read_bytes().split(b"\0")
                    ticks = (proc / "stat").read_bytes().rsplit(b")", 1)[1].split()[19]
                except (OSError, IndexError):
                    continue
                if ticks == str(view["owner_start_ticks"]).encode() and token in env:
                    matches.append(session["id"])
    except (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, AttributeError) as exc:
        raise InactiveView from exc
    if matches != [str(thread)]:
        raise InactiveView


def queue_voice(client, thread, ticket, text, pane=None):
    deadline = time.monotonic() + 18

    def request(method, **params):
        ident = uuid4().hex
        client.send(json.dumps({"id": ident, "method": method, "params": params}))
        while True:
            message = json.loads(client.recv(timeout=max(0, deadline - time.monotonic())))
            if message.get("id") != ident:
                continue
            if "error" in message:
                raise RuntimeError(f"Codex 拒绝了 {method}")
            return message["result"]

    request("initialize", clientInfo={"name": "bbdk", "version": "0.2.0"},
            capabilities={"experimentalApi": True})
    client.send(json.dumps({"method": "initialized", "params": {}}))
    info = request("thread/read", threadId=str(thread), includeTurns=False)["thread"]
    needs_resume = (info.get("status") or {}).get("type") == "notLoaded"
    catalog = request("skills/list", cwds=[info["cwd"]])
    voice = next((s for entry in catalog["data"] for s in entry["skills"]
                  if s["name"] == "bbdk:voice" and s.get("enabled", True)), None)
    items = [{"type": "text", "text": text}]
    if voice:
        items.append({"type": "skill", "name": voice["name"], "path": voice["path"]})
    if pane is not None:
        check_view(pane, thread)
    try:
        result = request("thread/queue/add", threadId=str(thread), clientUserMessageId=ticket.name, input=items)
        if result["queuedSubmission"]["clientUserMessageId"] != ticket.name:
            raise RuntimeError("入队回执与本次语音不匹配")
    except Exception as exc:
        # Only this request can have enqueued an utterance. Never retry it on a missing receipt.
        raise SubmissionUnconfirmed from exc
    detail = "已发送到 Codex 会话"
    if not voice:
        discard(ticket)
        detail += "，语音技能未启用，本次仅发送原文"
    if needs_resume:
        try:
            request("thread/resume", threadId=str(thread), excludeTurns=True)
        except Exception:
            # The queue accepted it. A disconnected resume must not revoke the receipt.
            detail += "，但未确认会话恢复，请核对队列"
    return detail


def enqueue(thread, text, *, pane=None):
    if not isinstance(text, str) or not text.strip():
        return {"status": "error", "detail": "空转写未发送"}
    ticket = None
    detail = None
    try:
        if pane is not None:
            check_view(pane, thread)
        ticket = playback_ticket(thread)
        with connect_codex() as client:
            detail = queue_voice(client, thread, ticket, text, pane)
    except SubmissionUnconfirmed:
        discard(ticket)
        return {"status": "error", "detail": "无法确认投递状态，请核对 Codex 会话"}
    except (InactiveView, OSError, ValueError, RuntimeError, KeyError, TypeError, ImportError, AttributeError) as exc:
        if detail is not None:
            return {"status": "queued", "detail": detail}  # Closing a socket cannot revoke its receipt.
        if ticket is not None:
            discard(ticket)
        if isinstance(exc, InactiveView):
            return {"status": "rejected", "detail": "目标会话已变化，转写未发送"}
        return {"status": "rejected", "detail": "无法连接目标会话，转写未发送"}
    return {"status": "queued", "detail": detail}


def unique_keys(pairs):
    data = dict(pairs)
    if len(data) != len(pairs):
        raise ValueError("duplicate field")
    return data


def submit(anchor, line, seen):
    rejected = {"status": "rejected", "detail": "无效的语音请求，转写未发送"}
    try:
        packet = json.loads(line.decode("utf-8"), object_pairs_hook=unique_keys)
        if isinstance(packet, str):
            return enqueue(anchor, packet) if packet.strip() else rejected
        if not isinstance(packet, dict):
            return rejected
        take = packet.get("take")
        if not isinstance(take, str) or not re.fullmatch("[0-9a-f]{32}", take):
            return rejected
        rejected["take"] = take
        if seen is None or packet.keys() != {"pane", "thread", "take", "text"}:
            return rejected
        if not all(isinstance(item, str) for item in packet.values()):
            return rejected
        dest = UUID(packet["thread"])
        if str(dest) != packet["thread"] or not re.fullmatch("[0-9a-f]{12}", packet["pane"]):
            return rejected
        if not packet["text"].strip():
            return rejected
        packet["text"].encode("utf-8")
    except (ValueError, RecursionError):
        return rejected
    if take in seen:
        return {"status": "error", "take": take, "detail": "请核对先前的投递结果"}
    seen.append(take)
    result = enqueue(dest, packet["text"], pane=packet["pane"])
    return {**result, "take": take}


def serve(thread, ssh):
    seen = deque(maxlen=512) if os.environ.get("BBDK_CHAT_WORKSPACE") == "1" else None
    # Only the receiver program and the pinned UUID enter the remote shell command.
    # Speech and acknowledgements travel on the channel as JSON, never as shell commands.
    command = shlex.join(["python3", "-u", "-c", Path(__file__).read_text(encoding="utf-8"), "relay", str(thread)])
    with subprocess.Popen([*ssh, command], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as peer:
        for line in peer.stdout:
            reply = submit(thread, line, seen)
            peer.stdin.write((json.dumps(reply) + "\n").encode())
            peer.stdin.flush()
            print(f"Voice submission: {reply['status']}", file=sys.stderr, flush=True)
    raise RuntimeError("WSL voice connection closed")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("send", "relay", "serve"))
    parser.add_argument("thread", type=UUID)
    parser.add_argument("transport", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.mode == "serve":
        ssh = args.transport[1:] if args.transport[:1] == ["--"] else args.transport
        if not ssh:
            parser.error("provide an SSH command to the Windows machine's WSL after --")
        serve(args.thread, ssh)
    elif args.mode == "relay":
        relay(args.thread)
    else:
        send(args.thread)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError) as error:
        sys.exit(f"BBDK: {error}")
