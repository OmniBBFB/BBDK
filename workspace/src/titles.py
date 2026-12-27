"""Read only the titles of the requesting device's own managed chats."""
import json
import os
from pathlib import Path
import sqlite3


def titles(workstation, peer, sessions):
    home = Path.home()
    config = Path(os.getenv("XDG_CONFIG_HOME", home / ".config")) / "agent-done/remote.json"
    if json.loads(config.read_text())["device_id"] != workstation:
        return {}
    state = Path(os.getenv("XDG_STATE_HOME", home / ".local/state")) / "agent-done"
    database = Path(os.getenv("AGENT_DONE_STATE_DIR", state)) / "state.sqlite3"
    db = sqlite3.connect(database.as_uri() + "?mode=ro", uri=True)
    try:
        allowed = {sid for sid in sessions if db.execute(
            "SELECT 1 FROM sessions AS s JOIN remote_intents AS i ON i.status='created:'||s.id "
            "WHERE i.kind='sessions' AND i.peer=? AND s.id=?", (peer, sid)
        ).fetchone()}
    finally:
        db.close()
    if not allowed:
        return {}
    result = {}
    index = Path(os.getenv("CODEX_HOME", home / ".codex")) / "session_index.jsonl"
    with index.open(encoding="utf-8") as lines:
        for line in lines:
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            sid = row.get("id")
            if sid in allowed:
                name = row.get("thread_name")
                if isinstance(name, str) and name.strip():
                    result[sid] = name.strip()[:128]
                else:
                    result.pop(sid, None)
    return result
