"""Bridge one Windows BBDK chat to one work-machine Codex thread over an existing SSH transport."""

import argparse
import contextlib
import json
import os
from pathlib import Path
import select
import shlex
import socket
import subprocess
import sys
from uuid import UUID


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


def enqueue(thread, text):
    if not isinstance(text, str) or not text.strip():
        return {"status": "error", "detail": "空转写未发送"}
    try:
        result = subprocess.run(
            ["codex", "queue", "--thread", str(thread), "--resume", "--message=" + text],
            capture_output=True, encoding="utf-8", errors="replace", timeout=20,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        return {"status": "error", "detail": f"无法确认投递状态，请核对 Codex 会话：{exc}"}
    if result.returncode:
        return {"status": "error", "detail": result.stderr.strip() or "Codex 未确认入队"}
    if result.stderr.strip():
        return {"status": "queued", "detail": "已进入会话队列，Codex 提示：" + result.stderr.strip()}
    return {"status": "queued", "detail": "已发送到 Codex 会话"}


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
