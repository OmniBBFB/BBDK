"""Exercise Workspace against an isolated Linux agent-done relay, workstation and Codex."""

import argparse
from contextlib import ExitStack, contextmanager
import http.server
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from pair import prepare


class LocalModel(http.server.BaseHTTPRequestHandler):
    """Return fixed Responses events so the test never needs an account or paid inference."""

    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        reply = '工作站回复 OK'
        request_step = False
        if self.server.release or hasattr(self.server, 'steps'):
            if self.headers.get('Content-Encoding') == 'zstd':
                body = subprocess.check_output(['zstd', '-dc'], input=body)
            request = json.loads(body)
            messages = [item['content'] for item in request['input'] if item.get('role') == 'user']
            prompt = json.dumps(messages, ensure_ascii=False)
            if '检查本轮切换' in prompt and hasattr(self.server, 'steps'):
                self.server.steps.append(dict(model=request['model'], effort=request['reasoning']['effort']))
                if len(self.server.steps) == 1:
                    # Leave the model request in flight until the other device changes this turn.
                    request_step = True
                    self.server.first_request.set()
                    self.server.continue_turn.wait(timeout=20)
                elif '检查恢复默认' in prompt:
                    self.server.next_request.set()
            elif '排队验证' in prompt:
                reply = '排队消息已执行'
                if getattr(self.server, 'browser', False):
                    reply += '\n\n```text\n开头' + ('中文' * 48000) + '结尾\n```\n\n[验收](http://127.0.0.1:8766/r/long)'
            elif '同轮补充' in prompt:
                reply = '收到补充'
                if getattr(self.server, 'hold_steer', False):
                    for _ in range(400):
                        if self.server.release.with_name('finish').exists():
                            break
                        time.sleep(.05)
            elif '浏览器直连测试' in prompt:
                # Keep the first request in flight until the browser has both steered and queued.
                for _ in range(400):
                    if self.server.release.exists():
                        break
                    time.sleep(.05)
        # A confirmed interrupt cancels the streaming request before we release it.
        if getattr(self.server, 'interrupted', False):
            return
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        item = dict(type='message', id='msg_' + uuid4().hex, role='assistant', status='completed',
                    content=[dict(type='output_text', text=reply)])
        if request_step:
            item = dict(type='function_call', id='fc_' + uuid4().hex, name='list_mcp_resources',
                        call_id='call_' + uuid4().hex, arguments='{}', status='completed')
        response = dict(id='resp_' + uuid4().hex, object='response', status='completed', output=[item])
        for event, fields in [
            ('response.created', dict(response=dict(response, output=[], status='in_progress'))),
            ('response.output_item.added', dict(output_index=0, item=dict(item, content=[], status='in_progress'))),
            ('response.output_item.done', dict(output_index=0, item=item)),
            ('response.completed', dict(response=response)),
        ]:
            data = json.dumps(dict(type=event, **fields))
            self.wfile.write(f'event: {event}\ndata: {data}\n\n'.encode())


@contextmanager
def process(args, directory, env):
    with subprocess.Popen(args, cwd=directory, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          start_new_session=True) as p:
        try:
            yield p
        finally:
            if p.poll() is None:
                os.killpg(p.pid, signal.SIGTERM)
                try:
                    p.wait(4)
                except subprocess.TimeoutExpired:
                    os.killpg(p.pid, signal.SIGKILL)


def rpc(p, method, **params):
    request = dict(op='remote', id=str(uuid4()), method=method, params=params)
    p.stdin.write(json.dumps(request).encode() + b'\n')
    p.stdin.flush()
    while True:
        msg = json.loads(p.stdout.readline())
        if msg['op'] == 'remoteChanged':
            continue
        assert msg['id'] == request['id'] and msg['op'] == 'remote'
        if 'error' in msg:
            raise RuntimeError(method, msg['error'])
        return msg['result']


def intent():
    return dict(idempotency_key=str(uuid4()), expires_at_ms=int(time.time() * 1000) + 120000)


def wait_for_session(client, session, state):
    for _ in range(30):
        rows = rpc(client, 'sessions.list')['items']
        for row in rows:
            if row['session_id'] == session and row['state'] == state and row.get('can_close_session'):
                return row
        time.sleep(.2)
    raise AssertionError((session, state, rows))


def verify_models(client, second, session, model):
    # Let the relay's per-device frame budget reset after pairing.
    time.sleep(1.05)
    query = dict(session_id=session)
    ready = wait_for_session(client, session, 'idle')
    assert ready.get('supports_model_settings'), ready
    settings = rpc(second, 'sessions.model.get', **query)
    choices = [item['model'] for item in settings['models'] if {'low', 'high'} <= set(item['efforts'])]
    assert settings['can_set'] and len(choices) >= 2, settings
    default = dict(model=choices[0], effort='low')
    temporary = dict(model=choices[1], effort='high')
    applied = dict(query, status='applied')
    change = dict(query, scope='session', **default, **intent())
    assert rpc(second, 'sessions.model.set', **change) == applied
    actual = rpc(client, 'sessions.model.get', **query)
    assert default.items() <= actual.items() and not actual.get('turn_override'), actual

    model.first_request = threading.Event()
    model.continue_turn = threading.Event()
    model.next_request = threading.Event()
    model.steps = []
    try:
        assert rpc(client, 'messages.send', **query, text='检查本轮切换', **intent())['status'] == 'accepted'
        assert model.first_request.wait(timeout=5), 'no request for the initial turn'
        assert model.steps == [default], model.steps
        running = rpc(second, 'sessions.model.get', **query)
        assert running['can_set_turn'] and running['turn_id'], running
        live = dict(query, scope='turn', expected_turn_id=running['turn_id'], **temporary, **intent())
        assert rpc(second, 'sessions.model.set', **live) == applied
        assert rpc(second, 'sessions.model.set', **live) == applied
        current = rpc(client, 'sessions.model.get', **query)
        assert current['turn_override'] == temporary and default.items() <= current.items(), current
    finally:
        model.continue_turn.set()
    wait_for_session(client, session, 'idle')
    assert model.steps == [default, temporary], model.steps
    time.sleep(1.05)
    try:
        rpc(second, 'sessions.model.set', **dict(live, **intent()))
    except RuntimeError as err:
        assert err.args[1] == 'busy', err
    else:
        raise AssertionError('accepted an override for a completed turn')
    finished = rpc(second, 'sessions.model.get', **query)
    assert not finished.get('turn_override') and not finished.get('turn_id'), finished
    assert rpc(second, 'messages.send', **query, text='检查恢复默认', **intent())['status'] == 'accepted'
    assert model.next_request.wait(timeout=5), 'no request for the following turn'
    wait_for_session(client, session, 'idle')
    assert model.steps == [default, temporary, default], model.steps
    print('PASS two devices, actual requests before and after turn override, stale turn rejected, '
          'next turn restored', model.steps, flush=True)


def verify_close(path, client, second, session, model):
    # Only a positive close record permits pruning a saved pane. A stale or missing
    # session alone could just mean a disconnected workstation.
    # Let the relay's one-second frame budget reset after the startup burst.
    time.sleep(1.05)
    survivor = rpc(second, 'sessions.create', **intent())['session_id']
    complete = wait_for_session(second, session, 'idle')
    assert complete['last_turn']['outcome'] == 'done' and complete['last_turn']['id']
    assert rpc(second, 'sessions.titles', session_ids=[session]) == {'titles': {}}
    assert rpc(client, 'sessions.titles', session_ids=[session])['titles'][session]
    wait_for_session(client, survivor, 'idle')
    query = dict(session_ids=[session, survivor, 'never-seen'])
    assert rpc(client, 'sessions.closed', **query)['session_ids'] == []
    close = dict(session_id=session, **intent())
    closed = dict(status='closed', session_id=session)
    assert rpc(second, 'sessions.close', **close) == closed
    assert rpc(second, 'sessions.close', **close) == closed
    assert rpc(client, 'sessions.closed', **query)['session_ids'] == [session]
    assert [row['session_id'] for row in rpc(client, 'sessions.list')['items']] == [survivor]
    rollout, = (path / '.codex' / 'sessions').rglob(f'*{session}.jsonl')
    text = rollout.read_text()
    assert '测试直连' in text and '工作站回复 OK' in text
    print('PASS second device closed an idle chat, other chat and Codex history intact', flush=True)

    time.sleep(1.05)
    model.release = path / 'release'
    try:
        assert rpc(second, 'messages.send', session_id=survivor, text='浏览器直连测试',
                   **intent())['status'] == 'accepted'
        running = wait_for_session(client, survivor, 'running')
        assert 'last_turn' not in running
        turn = running['close_turn_id']
        for extra in [{}, {'expected_turn_id': 'stale'}]:
            try:
                rpc(client, 'sessions.close', session_id=survivor, **extra, **intent())
            except RuntimeError as err:
                assert err.args[1] == 'busy', err
            else:
                raise AssertionError('closed a running session without matching confirmation')
        assert wait_for_session(second, survivor, 'running')['close_turn_id'] == turn
        result = rpc(client, 'sessions.close', session_id=survivor, expected_turn_id=turn, **intent())
        assert result == dict(status='closed', session_id=survivor), result
        model.interrupted = True
        assert rpc(second, 'sessions.list')['items'] == []
        assert set(rpc(second, 'sessions.closed', **query)['session_ids']) == {session, survivor}
        print('PASS reverse direction, stale confirmation rejected, exact turn interrupted and closed')
    finally:
        model.release.touch()


def start_voice(stack, path, env):
    repo = ROOT.parent
    (path / 'bbdk-speak').symlink_to(repo / 'plugins/bbdk/scripts/speak.py')
    env['PATH'] = str(path) + os.pathsep + env['PATH']
    for args in (['marketplace', 'add', str(repo)], ['add', 'bbdk@bbdk-local']):
        subprocess.run(['codex', 'plugin', *args], cwd=path, env=env, check=True, timeout=25)
    skill, = (path / '.codex/plugins/cache/bbdk-local').rglob('SKILL.md')
    player = [sys.executable, '-c', "import sys;open('voice.txt','a').write(sys.stdin.read()+'\\n')"]
    watch = stack.enter_context(process([sys.executable, '-u', repo / 'chat/watch.py',
        '--follow-workspace', skill, str(uuid4()), '--', *player], path, env))
    assert b'Listening' in watch.stdout.readline()


def verify_voice(stack, path, client, session, model, env, service, agent):
    model.release = path / 'release'
    model.hold_steer = True
    active = path / '.cache/bbdk-chat/active' / session
    played = path / 'voice.txt'

    def speak(text, previous=None):
        for _ in range(100):
            try:
                record = json.loads(active.read_text())
                if record['reply_id'] != previous:
                    break
            except FileNotFoundError:
                pass
            time.sleep(.05)
        else:
            raise AssertionError('no active voice request')
        subprocess.run([path / 'bbdk-speak', '--current'], input=text, text=True,
                       env=dict(env, CODEX_THREAD_ID=session), check=True, timeout=4)
        for _ in range(100):
            if played.exists() and played.read_text().strip().endswith(text):
                return record
            time.sleep(.05)
        raise AssertionError('no playback before completion')

    try:
        assert rpc(client, 'messages.send', session_id=session, text='浏览器直连测试',
                   voice=True, **intent())['status'] == 'accepted'
        first = speak('第一句')
        turn = wait_for_session(client, session, 'running')['steer_turn_id']
        assert first['turn_id'] == turn
        service.terminate()
        service.wait(8)
        stack.enter_context(process([agent, 'serve'], path, dict(env, AGENT_DONE_RESTORE_MANAGED=session)))
        for _ in range(40):
            try:
                rows = rpc(client, 'sessions.list')['items']
                if rows:
                    break
            except RuntimeError as err:
                if err.args[1] not in ('connection', 'offline'):
                    raise
            time.sleep(.2)
        else:
            raise AssertionError('session missing after handover')
        assert len(rows) == 1 and rows[0]['session_id'] == session
        assert rows[0]['steer_turn_id'] == turn and rows[0]['can_send_message']
        history = rpc(client, 'history.page', session_id=session)['items']
        assert any(row['text'] == '浏览器直连测试' for row in history)
        assert rpc(client, 'messages.steer', session_id=session, text='同轮补充',
                   voice=True, expected_turn_id=turn, **intent())['status'] == 'accepted'
        model.release.touch()
        assert speak('第二句', first['reply_id'])['turn_id'] == turn
    finally:
        model.release.touch()
        (path / 'finish').touch()
    wait_for_session(client, session, 'idle')
    for _ in range(80):
        if not active.exists():
            break
        time.sleep(.05)
    assert not active.exists()
    assert played.read_text().splitlines() == ['第一句', '第二句']
    print('PASS playback before completion, service restart with history, same-turn steer, no replay')


def verify(path, binaries, helper, browser, voice, models):
    agent = binaries / 'agent-done'
    relay = binaries / 'agent-done-relay'
    cert = path / 'cert.pem'
    key = path / 'key.pem'
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                    '-keyout', key, '-out', cert, '-subj', '/CN=localhost',
                    '-addext', 'subjectAltName=IP:127.0.0.1'], check=True, stderr=subprocess.PIPE)
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        address = '127.0.0.1:' + str(s.getsockname()[1])
    config = path / '.config' / 'agent-done' / 'remote.json'
    config.parent.mkdir(parents=True)
    home = path / '.codex'
    control = home / 'app-server-control' / 'app-server-control.sock'
    control.parent.mkdir(parents=True)
    env = dict(PATH=os.environ['PATH'], HOME=str(path), CODEX_HOME=str(home),
               XDG_CONFIG_HOME=str(path / '.config'), XDG_RUNTIME_DIR=str(path), SSL_CERT_FILE=str(cert))
    with ExitStack() as stack:
        model = stack.enter_context(http.server.ThreadingHTTPServer(('127.0.0.1', 0), LocalModel))
        model.browser = browser
        model.release = path / 'release' if browser else None
        threading.Thread(target=model.serve_forever, daemon=True).start()
        stack.callback(model.shutdown)
        (home / 'config.toml').write_text(
            'model_provider="localtest"\nmodel="gpt-5"\n[model_providers.localtest]\nname="stub"\n'
            f'base_url="http://127.0.0.1:{model.server_port}/v1"\nwire_api="responses"\n')
        if voice:
            start_voice(stack, path, env)
        client = stack.enter_context(process([helper], path, env))
        info = rpc(client, 'info')
        assert not info['paired']
        profile = Path(env['XDG_CONFIG_HOME']) / 'Workspace' / 'remote.json'
        assert profile.parent.stat().st_mode & 0o777 == 0o700
        assert profile.stat().st_mode & 0o777 == 0o600
        credential = json.loads(subprocess.check_output([relay, 'credential'], env=env))
        subprocess.run([agent, 'remote', 'keygen', '-out', path / 'key.json'], env=env,
                       check=True, stdout=subprocess.DEVNULL)
        station = dict(relay_url='wss://' + address + '/v1/connect', device_id='station',
                       token=credential['token'], private_key=json.loads((path / 'key.json').read_text())['private_key'],
                       peers={}, control_peers=[])
        config.write_text(json.dumps(station))
        config.chmod(0o600)
        invite = prepare(config, 'windows', info['public_key'], helper)
        invitations = [invite]
        if not browser:
            other_env = dict(env, XDG_CONFIG_HOME=str(path / 'other-device'))
            second = stack.enter_context(process([helper], path, other_env))
            second_key = rpc(second, 'info')['public_key']
            invitations.append(prepare(config, 'second', second_key, helper))
        for invitation in invitations:
            station['peers'].update(invitation['peer'])
        station['control_peers'] = list(station['peers'])
        config.write_text(json.dumps(station))
        registry = path / 'registry.json'
        registry.write_text(json.dumps(dict(devices=[
            dict(id='station', role='workstation', token_sha256=credential['token_sha256'],
                 allow=station['control_peers']),
            *(invitation['relay_device'] for invitation in invitations)])))
        stack.enter_context(process([relay, 'serve', '-listen', address, '-tls-cert', cert, '-tls-key', key,
                                     '-config', registry], path, env))
        stack.enter_context(process(['codex', 'app-server', '--listen', 'unix://' + str(control)], path, env))
        service = stack.enter_context(process([agent, 'serve'], path, env))
        for _ in range(100):
            if control.is_socket():
                break
            time.sleep(.1)
        assert control.is_socket(), 'isolated Codex socket not ready'
        if browser:
            client.stdin.close()
            assert client.wait(5) == 0
            data = dict(config=env['XDG_CONFIG_HOME'], cert=str(cert), release=str(model.release),
                        publicKey=info['public_key'], code=invite['code'])
            subprocess.run(['node', ROOT / 'tests/verify-direct.cjs', helper], input=json.dumps(data),
                           text=True, check=True, timeout=60)
            # Check the actual Codex session, independently of the helper's acknowledgements.
            rollout, = list((home / 'sessions').rglob('*.jsonl'))
            turns = []
            for line in rollout.read_text().splitlines():
                event = json.loads(line)
                item = event['payload']
                if event['type'] == 'event_msg' and item['type'] == 'task_started':
                    turns.append([])
                if event['type'] == 'response_item' and item.get('role') == 'user':
                    for part in item['content']:
                        if part.get('text') in ('浏览器直连测试', '同轮补充', '排队验证'):
                            turns[-1].append(part['text'])
            assert turns == [['浏览器直连测试', '同轮补充'], ['排队验证']], turns
            print('PASS Codex turn boundaries', turns)
            return

        for retry in range(16):
            try:
                paired = rpc(client, 'pair', code=invite['code'])
                break
            except RuntimeError as err:
                if err.args[1] not in ('offline', 'connection') or retry == 15:
                    raise
                time.sleep(.25)
        assert paired['paired'] and paired['public_key'] == info['public_key']
        assert rpc(client, 'workstation.capabilities')['can_create_session']
        create = intent()
        created = rpc(client, 'sessions.create', **create)
        assert created['status'] == 'created', created
        assert rpc(client, 'sessions.create.status', **create) == created
        session = created['session_id']
        rows = rpc(client, 'sessions.list')['items']
        assert len(rows) == 1 and rows[0]['session_id'] == session and rows[0]['cwd'] == str(path)
        assert rows[0]['can_send_message']
        print('PASS trusted pairing, new Codex thread in temporary HOME, status and list', flush=True)
        if voice:
            return verify_voice(stack, path, client, session, model, env, service, agent)
        send = dict(session_id=session, **intent())
        sent = rpc(client, 'messages.send', text='测试直连', **send)
        assert sent['status'] == 'accepted', sent
        assert rpc(client, 'messages.status', **send) == sent
        client.stdin.close()
        assert client.wait(5) == 0
        client = stack.enter_context(process([helper], path, env))
        assert rpc(client, 'info') == paired
        assert profile.stat().st_mode & 0o777 == 0o600
        for _ in range(40):
            history = rpc(client, 'history.page', session_id=session)['items']
            if len(history) >= 2:
                break
            time.sleep(.25)
        assert [(m['role'], m['text']) for m in history] == [
            ('assistant', '工作站回复 OK'), ('user', '测试直连')], history
        print('PASS message accepted, client restart, same pairing and assistant/user history')
        assert rpc(second, 'pair', code=invitations[1]['code'])['paired']
        if models:
            return verify_models(client, second, session, model)
        verify_close(path, client, second, session, model)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binaries', type=Path, help='directory with agent-done and agent-done-relay')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--voice', action='store_true', help='test voice playback and an active AD handover')
    mode.add_argument('--browser', action='store_true', help='drive WebView UI with Chromium')
    mode.add_argument('--models', action='store_true', help='verify session and mid-turn switches across devices')
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix='ws-ad-') as directory:
        path = Path(directory)
        helper = path / 'workspace-remote'
        subprocess.run(['go', 'build', '-buildvcs=false', '-o', helper, '.'], cwd=ROOT / 'remote', check=True)
        verify(path, args.binaries.resolve(), helper, args.browser, args.voice, args.models)
