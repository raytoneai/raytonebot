import importlib.util
import os
from pathlib import Path
import stat
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('setup_engine_installer', Path(__file__).with_name('setup_engine_installer.py'))
setup_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(setup_mod)


class SetupEngineInstallerTest(unittest.TestCase):
    def test_install_sudoers_stages_dotfile_validates_and_replaces_atomically(self):
        with tempfile.TemporaryDirectory() as temp:
            sudoers_dir = Path(temp)
            destination = sudoers_dir / 'raytonebot-engine-installer'
            content = 'user ALL=(root) NOPASSWD: /usr/local/sbin/raytonebot-install-engine dsh\n'
            events = []
            real_fchmod = os.fchmod
            real_replace = os.replace

            def fake_fchown(fd, uid, gid):
                events.append(('fchown', uid, gid))

            def spy_fchmod(fd, mode):
                events.append(('fchmod', mode))
                return real_fchmod(fd, mode)

            def fake_run(cmd, check=False):
                self.assertEqual(cmd[:2], ['visudo', '-cf'])
                staged = Path(cmd[2])
                self.assertEqual(staged.parent, sudoers_dir)
                self.assertTrue(staged.name.startswith('.raytonebot-engine-installer-'))
                self.assertEqual(stat.S_IMODE(staged.lstat().st_mode), 0o440)
                self.assertEqual(staged.read_text(), content)
                self.assertFalse(destination.exists())
                events.append(('visudo', staged.name))

            def spy_replace(src, dst):
                events.append(('replace', Path(src).name, Path(dst).name))
                return real_replace(src, dst)

            with patch.object(setup_mod.os, 'fchown', side_effect=fake_fchown), \
                 patch.object(setup_mod.os, 'fchmod', side_effect=spy_fchmod), \
                 patch.object(setup_mod.subprocess, 'run', side_effect=fake_run), \
                 patch.object(setup_mod.os, 'replace', side_effect=spy_replace):
                setup_mod.install_sudoers(destination, content)

            self.assertEqual([e[0] for e in events], ['fchown', 'fchmod', 'visudo', 'replace'])
            self.assertEqual(events[0], ('fchown', 0, 0))
            self.assertEqual(events[1], ('fchmod', 0o440))
            self.assertEqual(destination.read_text(), content)
            self.assertEqual(stat.S_IMODE(destination.lstat().st_mode), 0o440)
            self.assertEqual([p.name for p in sudoers_dir.iterdir()], ['raytonebot-engine-installer'])

    def test_install_sudoers_cleans_up_dotfile_and_preserves_existing_rule_on_visudo_failure(self):
        with tempfile.TemporaryDirectory() as temp:
            sudoers_dir = Path(temp)
            destination = sudoers_dir / 'raytonebot-engine-installer'
            destination.write_text('existing-rule\n')

            def fail_visudo(cmd, check=False):
                raise subprocess.CalledProcessError(1, cmd)

            with patch.object(setup_mod.os, 'fchown'), \
                 patch.object(setup_mod.subprocess, 'run', side_effect=fail_visudo):
                with self.assertRaises(subprocess.CalledProcessError):
                    setup_mod.install_sudoers(destination, 'invalid sudoers\n')

            self.assertEqual(destination.read_text(), 'existing-rule\n')
            self.assertEqual([p.name for p in sudoers_dir.iterdir()], ['raytonebot-engine-installer'])


if __name__ == '__main__':
    unittest.main()
