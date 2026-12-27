#!/usr/bin/env python3
"""Submit one optional spoken line for an existing BBDK voice turn."""
import json
import os
from pathlib import Path
import re
import stat
import sys
import time
import unicodedata
from uuid import UUID, uuid4


PROTOCOLS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
TOOL = {
    "name": "speak",
    "description": (
        "Submit one short, natural sentence for immediate playback for the current BBDK voice "
        "request. Never read the screen answer aloud. Skip for "
        "typed input or when silence is better. Submit as soon as the spoken answer is ready, without waiting for the screen response."
    ),
    "inputSchema": {
        "type": "object",
        "properties": {
            "text": {"type": "string", "minLength": 1, "maxLength": 120},
        },
        "required": ["text"],
        "additionalProperties": False,
    },
}
MARKUP = re.compile(r"[`|]|\*\*|__|\]\s*[(\[]|https?://|www\.|<[^>]+>|^(?:#|>|~~~|[-*+]\s)", re.I)


def active_request(root, meta):
    if not isinstance(meta, dict) or not isinstance(meta.get("threadId"), str):
        raise ValueError
    thread = str(UUID(meta["threadId"]))
    context = meta.get("x-codex-turn-metadata", {})
    if not isinstance(context, dict) or context.get("thread_id", thread) != thread:
        raise ValueError
    turn = context.get("turn_id")
    if "turn_id" in context and not (isinstance(turn, str) and turn):
        raise ValueError

    active = root / "active" / thread
    if active.parent.is_symlink():
        raise ValueError
    # Wait for the watcher's next poll only when the caller pinned an exact turn.
    deadline = time.monotonic() + (0.35 if turn else 0)
    while True:
        try:
            fd = os.open(active, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            if time.monotonic() >= deadline:
                raise
            time.sleep(0.05)
            continue
        break
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_size > 1024:
            raise ValueError
        record = json.loads(stream.read(1025))
    if not isinstance(record, dict) or not isinstance(record.get("turn_id"), str) or not record["turn_id"]:
        raise ValueError
    if turn and turn != record["turn_id"]:
        raise ValueError
    reply_id = record.get("reply_id")
    if not isinstance(reply_id, str) or not re.fullmatch(r"[0-9a-f]{32}", reply_id):
        raise ValueError
    return thread, reply_id


def submit(text, meta):
    if not isinstance(text, str) or any(
        unicodedata.category(c) in {"Cc", "Cf", "Cs", "Zl", "Zp"} for c in text
    ):
        raise ValueError
    text = text.strip()
    if not 1 <= len(text) <= 120 or MARKUP.search(text):
        raise ValueError

    root = Path.home() / ".cache/bbdk-chat/replies"
    if root.is_symlink() or root.parent.is_symlink():
        raise ValueError
    thread, reply_id = active_request(root.parent, meta)
    directory = os.open(root / reply_id, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError
        owner = os.open("thread", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        with os.fdopen(owner, "rb") as source:
            record = os.fstat(source.fileno())
            if not stat.S_ISREG(record.st_mode) or time.time() - min(record.st_mtime, info.st_mtime) >= 86400:
                raise ValueError
            if source.read(37) != thread.encode("ascii"):
                raise ValueError

        # Link a complete file into place. Concurrent calls cannot replace the winner.
        name = "." + uuid4().hex
        fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(text.encode("utf-8"))
            os.link(name, "speech.txt", src_dir_fd=directory, dst_dir_fd=directory)
        finally:
            os.unlink(name, dir_fd=directory)
    finally:
        os.close(directory)


def speak(args, meta):
    if not isinstance(args, dict) or set(args) != {"text"}:
        return False, "需要一行简短口语。"
    try:
        submit(args["text"], meta)
    except FileExistsError:
        return False, "本轮已提交播报。"
    except (OSError, ValueError, RecursionError):
        return False, "未提交。需要有效的当前语音请求和不超过 120 字的单行纯文本。"
    return True, "已提交播放。"


def handle(message):
    if (not isinstance(message, dict) or message.get("jsonrpc") != "2.0"
            or not isinstance(message.get("method"), str)
            or ("id" in message and type(message["id"]) not in (str, int))):
        return {"id": None, "error": {"code": -32600, "message": "Invalid Request"}}
    if "id" not in message:
        return None
    method = message["method"]
    params = message.get("params", {})
    response = {"id": message["id"]}
    if not isinstance(params, dict):
        response["error"] = {"code": -32602, "message": "Invalid params"}
    elif method == "initialize":
        version = params.get("protocolVersion")
        response["result"] = {
            "protocolVersion": version if version in PROTOCOLS else PROTOCOLS[0],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "bbdk", "version": "0.3.0"},
        }
    elif method == "ping":
        response["result"] = {}
    elif method == "tools/list":
        response["result"] = {"tools": [TOOL]}
    elif method == "tools/call":
        if params.get("name") != TOOL["name"]:
            response["error"] = {"code": -32602, "message": "Unknown tool"}
        else:
            ok, status = speak(params.get("arguments"), params.get("_meta"))
            response["result"] = {"content": [{"type": "text", "text": status}], "isError": not ok}
    else:
        response["error"] = {"code": -32601, "message": "Method not found"}
    return response


def serve():
    for raw in sys.stdin.buffer:
        try:
            response = handle(json.loads(raw))
        except (ValueError, RecursionError):
            response = {"id": None, "error": {"code": -32700, "message": "Parse error"}}
        if response is not None:
            print(json.dumps({"jsonrpc": "2.0", **response}), flush=True)


if __name__ == "__main__":
    if len(sys.argv) != 2 or sys.argv[1] not in ("--mcp", "--current"):
        sys.exit("Usage: speak.py --mcp | speak.py --current < utterance.txt")
    if sys.argv[1] == "--mcp":
        serve()
    else:
        try:
            raw = sys.stdin.buffer.read(1025)
            if len(raw) > 1024:
                sys.exit("文本过长。")
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            sys.exit("需要 UTF-8 文本。")
        text = text.removesuffix("\r\n") if text.endswith("\r\n") else text.removesuffix("\n")
        ok, status = speak({"text": text}, {"threadId": os.environ.get("CODEX_THREAD_ID")})
        if not ok:
            sys.exit(status)
        print(status)
