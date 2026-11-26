#!/usr/bin/env python3
"""Provision the existing VPS's fixed installer, not a general root command service."""
import json
import os
from pathlib import Path
import pwd
import shutil
import subprocess
import tempfile


def setup():
    if os.geteuid() != 0: raise RuntimeError('run as root on the existing VPS')
    source = Path(__file__).with_name('engine_installer.py')
    catalog = Path(__file__).with_name('engine-installers.json')
    if not source.is_file() or not catalog.is_file(): raise RuntimeError('deploy matching installer sources first')
    try: account = pwd.getpwnam('raytone-installer')
    except KeyError:
        subprocess.run(['useradd', '--system', '--user-group', '--no-create-home', '--home-dir', '/nonexistent', '--shell', '/usr/sbin/nologin', 'raytone-installer'], check=True)
        account = pwd.getpwnam('raytone-installer')
    if account.pw_uid == 0 or account.pw_gid == pwd.getpwnam('user').pw_gid: raise RuntimeError('installer account is not isolated')
    target = Path('/usr/local/sbin/raytonebot-install-engine')
    temporary = target.with_name('.raytonebot-install-engine.tmp')
    shutil.copyfile(source, temporary); os.chown(temporary, 0, 0); temporary.chmod(0o755); os.replace(temporary, target)
    catalog_target = Path('/etc/raytonebot-engine-installers.json')
    catalog_temporary = catalog_target.with_name('.raytonebot-engine-installers.tmp')
    shutil.copyfile(catalog, catalog_temporary); os.chown(catalog_temporary, 0, 0); catalog_temporary.chmod(0o644); os.replace(catalog_temporary, catalog_target)
    data = json.loads(subprocess.check_output([str(target), '--catalog'], text=True))
    entries = ', '.join(f"{target} {item['id']}" for item in data['engines'])
    content = f'user ALL=(root) NOPASSWD: {entries}\n'
    fd, name = tempfile.mkstemp(prefix='raytone-installer-sudoers-')
    try:
        with os.fdopen(fd, 'w') as output: output.write(content)
        subprocess.run(['visudo', '-cf', name], check=True)
        destination = Path('/etc/sudoers.d/raytonebot-engine-installer')
        shutil.copyfile(name, destination); os.chown(destination, 0, 0); destination.chmod(0o440)
    finally: os.unlink(name)
    print('Fixed official-package installer provisioned; only user may request registered engine IDs.')


if __name__ == '__main__': setup()
