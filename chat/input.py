"""Bridge one Windows BBDK chat to one work-machine Codex thread over an existing SSH transport."""

import argparse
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
                    client.settimeout(30)
                    try:
                        with client.makefile("rb") as request:
                            text = json.loads(request.readline())
                        if not isinstance(text, str) or not text.strip():
                            raise ValueError("empty or invalid transcript")
                    except (OSError, ValueError):
                        continue
                    print(json.dumps(text), flush=True)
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


def queue_voice(client, thread, ticket, text):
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
    catalog = request("skills/list", cwds=[info["cwd"]])
    voice = next((s for entry in catalog["data"] for s in entry["skills"]
                  if s["name"] == "bbdk:voice" and s.get("enabled", True)), None)
    items = [{"type": "text", "text": text}]
    if voice:
        items.append({"type": "skill", "name": voice["name"], "path": voice["path"]})
    result = request("thread/queue/add", threadId=str(thread), clientUserMessageId=ticket.name, input=items)
    if result["queuedSubmission"]["clientUserMessageId"] != ticket.name:
        raise RuntimeError("入队回执与本次语音不匹配")
    detail = "已发送到 Codex 会话"
    if not voice:
        discard(ticket)
        detail += "，语音技能未启用，本次仅发送原文"
    if info.get("status", {}).get("type") == "notLoaded":
        try:
            request("thread/resume", threadId=str(thread), excludeTurns=True)
        except Exception:
            # The queue accepted it. A disconnected resume must not revoke the receipt.
            detail += "，但未确认会话恢复，请核对队列"
    return detail


def enqueue(thread, text):
    if not isinstance(text, str) or not text.strip():
        return {"status": "error", "detail": "空转写未发送"}
    try:
        ticket = reserve(thread)
    except OSError as exc:
        return {"status": "error", "detail": f"无法创建本次语音回复，转写未发送：{exc}"}
    try:
        with connect_codex() as client:
            detail = queue_voice(client, thread, ticket, text)
    except (OSError, ValueError, RuntimeError, KeyError, TypeError, ImportError) as exc:
        discard(ticket)
        return {"status": "error", "detail": f"无法确认投递状态，请核对 Codex 会话：{exc}"}
    return {"status": "queued", "detail": detail}


def serve(thread, ssh):
    # Only the receiver program and the pinned UUID enter the remote shell command.
    # Speech and acknowledgements travel on the channel as JSON, never as shell commands.
    command = shlex.join(["python3", "-u", "-c", Path(__file__).read_text(encoding="utf-8"), "relay", str(thread)])
    with subprocess.Popen([*ssh, command], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as peer:
        for line in peer.stdout:
            reply = enqueue(thread, json.loads(line))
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
