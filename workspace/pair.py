"""Prepare an encrypted Workspace invitation on the agent-done workstation."""

import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import secrets
import stat
import subprocess
import tempfile


def prepare(config_path, device, public_key, helper):
    with config_path.open('rb') as file:
        mode = os.fstat(file.fileno()).st_mode
        if not stat.S_ISREG(mode) or mode & 0o077:
            raise ValueError('工作站配置必须是仅当前用户可读写的普通文件。')
        station = json.load(file)
    if device in station['peers'] or device == station['device_id']:
        raise ValueError('此设备 ID 已存在，请为这台设备选择独立的新 ID。')
    key = base64.b64decode(public_key, validate=True)
    if len(key) != 32 or base64.b64encode(key).decode() != public_key:
        raise ValueError('请从 Workspace 复制完整的本机公钥。')

    token = secrets.token_urlsafe(32)
    invitation = {
        'relay_url': station['relay_url'], 'device_id': device,
        'workstation': station['device_id'], 'client_public_key': public_key,
        'private_key': station['private_key'], 'token': token,
    }
    code = subprocess.run(
        [helper, 'invite'], input=json.dumps(invitation), text=True,
        stdout=subprocess.PIPE, check=True,
    ).stdout.strip()
    if not code:
        raise ValueError('没有生成配对码。')
    return {
        'workstation': station['device_id'],
        'peer': {device: public_key},
        'relay_device': {
            'id': device, 'role': 'phone',
            'token_sha256': hashlib.sha256(token.encode()).hexdigest(),
            'allow': [station['device_id']],
        },
        'code': code,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--device-id', required=True, help='new unique relay ID for this Workspace device')
    parser.add_argument('--public-key', required=True, help='public key copied from Workspace')
    config_home = Path(os.getenv('XDG_CONFIG_HOME') or Path.home() / '.config')
    parser.add_argument('--config', type=Path, default=config_home / 'agent-done/remote.json')
    args = parser.parse_args()
    try:
        with tempfile.TemporaryDirectory() as tmp:
            helper = Path(tmp) / 'workspace-remote'
            subprocess.run(['go', 'build', '-buildvcs=false', '-o', helper, '.'],
                           cwd=Path(__file__).resolve().parent / 'remote', check=True)
            result = prepare(args.config, args.device_id, args.public_key.strip(), helper)
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as exc:
        parser.exit(1, f'无法生成配对码。{exc}\n')
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    main()
