"""Load the Python modules bundled in bbdk.exe before reading audio requests."""
import json
import sys
import types

for name, source in json.loads(sys.stdin.readline()):
    module = sys.modules[name] = types.ModuleType(name)
    exec(compile(source, name + ".py", "exec"), module.__dict__)
