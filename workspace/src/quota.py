import json
import subprocess


with subprocess.Popen(["codex", "app-server", "--stdio"], stdin=subprocess.PIPE,
                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True) as server:
    def send(**message):
        print(json.dumps(message), file=server.stdin, flush=True)

    try:
        send(id=1, method="initialize", params={"clientInfo": {"name": "workspace", "version": "1"}})
        for line in server.stdout:
            reply = json.loads(line)
            if reply.get("id") == 1:
                if "error" in reply:
                    break
                send(method="initialized")
                send(id=2, method="account/rateLimits/read")
            elif reply.get("id") == 2:
                limits = reply["result"]["rateLimits"]
                print(json.dumps({key: limits.get(key) for key in ("primary", "secondary", "credits")}))
                break
    finally:
        server.terminate()
