"""Keep titles, directories and messages on the workstation."""
import json
import os
import subprocess

agent = os.path.expanduser("~/.local/bin/agent-done")
snapshot = json.loads(subprocess.check_output([agent, "status", "-json"], timeout=5))
print(json.dumps({
    session["id"]: [int(session["updated"] * 1000), session["phase"]]
    for session in snapshot.get("sessions") or []
    if session["phase"] in ("done", "error") and any(v["active"] for v in session["views"])
}))
