import json
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from uuid import uuid4


class OfflineTitleTest(unittest.TestCase):
    def test_only_requested_titles_created_by_this_device(self):
        with tempfile.TemporaryDirectory() as root:
            home = Path(root)
            config = home / ".config/agent-done"
            config.mkdir(parents=True)
            (config / "remote.json").write_text(json.dumps({"device_id": "work"}))
            state = home / ".local/state/agent-done"
            state.mkdir(parents=True)
            own, other, omitted, cleared, deleted = (str(uuid4()) for _ in range(5))
            db = sqlite3.connect(state / 'state.sqlite3')
            db.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY)")
            db.executemany("INSERT INTO sessions VALUES (?)", [(sid,) for sid in (own, other, omitted, cleared)])
            db.execute("CREATE TABLE remote_intents (kind, peer, status)")
            db.executemany("INSERT INTO remote_intents VALUES ('sessions', ?, ?)", [
                (peer, 'created:' + session) for peer, session in
                [('win', own), ('phone', other), ('win', omitted), ('win', cleared), ('win', deleted)]
            ])
            db.commit()
            db.close()
            index = home / '.codex'
            index.mkdir()
            (index / 'session_index.jsonl').write_text('\n'.join(
                json.dumps(dict(id=sid, thread_name=name, message="private")) for sid, name in
                [(own, 'old'), (other, 'other'), (omitted, 'omit'), (cleared, 'removed'),
                 (own, '最新标题'), (cleared, ' '), (deleted, '已删除')]
            ) + '\n{"id":')
            script = (Path(__file__).resolve().parents[1] / 'src/titles.py').read_text()

            def query(station):
                args = json.dumps([station, 'win', [own, other, cleared, deleted]])
                result = subprocess.run([sys.executable, '-'], env=dict(HOME=root),
                                        input=script + f'\nprint(json.dumps(titles(*{args}),ensure_ascii=False))\n',
                                        text=True, capture_output=True, check=True)
                return json.loads(result.stdout)

            self.assertEqual(query('work'), {own: '最新标题'})
            self.assertEqual(query('different'), {})
