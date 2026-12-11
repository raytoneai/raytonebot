"""Prepare and run the registered ablation. Usage: run.py prepare | run [id...] | capture-prompts"""
import concurrent.futures
import hashlib
import json
import os
import random
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

EVIDENCE = Path(__file__).resolve().parent
REPO = EVIDENCE.parents[1]
ROOT = Path('/private/tmp/rtb-ablation-2026-12-11')
REG = json.loads((EVIDENCE / 'preregistration.json').read_text())
MINIMAL = '# RaytoneBot\n\nKeep changes within the requested scope. Report what you verified and what you did not.\n'
LEGAL = {'THIRD_PARTY_NOTICES.md'} | {f'public/brand/{n}/README.md' for n in ['browser', 'harness', 'im', 'providers']}
DOMAIN = {'AGENTS.md', '.impeccable.md', 'docs/product/01-product-brief.md', 'docs/product/02-architecture.md', 'docs/product/10-agents-and-permissions.md',
          'docs/task-skills/incremental-report-update.md', 'docs/task-skills/memory-audit.md', 'docs/task-skills/project-handoff.md', 'docs/task-skills/source-backed-research-report.md'}
MINE = ['scripts/repo-contracts.mjs', 'scripts/repo-contracts.test.mjs', 'src/pi/taskSkillTemplates.test.ts', 'AGENTS.md', '.impeccable.md', 'docs/task-skills/README.md']
EXCLUDED_PREFIX = ('output/instruction-ablation-',)


def sh(args, cwd, **kw):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, **kw).stdout


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def env_for(home):
    base = {k: os.environ[k] for k in ['PATH', 'LANG', 'TERM'] if k in os.environ}
    tmp = home.parent / 'tmp'
    tmp.mkdir(exist_ok=True)
    return base | {'HOME': str(home), 'CODEX_HOME': str(home / '.codex'), 'TMPDIR': str(tmp), 'TZ': 'Asia/Dubai'}


def treatment_paths():
    inv = json.loads((EVIDENCE / 'inventory.json').read_text())['files']
    return {r['path'] for r in inv if r['tracked'] and not r['path'].startswith(EXCLUDED_PREFIX)} - LEGAL


def prepare():
    ROOT.mkdir(parents=True, exist_ok=True)
    snap = ROOT / 'snapshot'
    if snap.exists(): shutil.rmtree(snap)
    snap.mkdir()
    archive = sh(['git', 'archive', '--format=tar', 'HEAD'], REPO)
    subprocess.run(['tar', '-xf', '-'], cwd=snap, input=archive, check=True)
    for name in MINE:
        shutil.copyfile(REPO / name, snap / name)
    treatment = treatment_paths()
    ids = [hashlib.sha256(f'trial-2026-12-11-{i}'.encode()).hexdigest()[:8] for i in range(18)]
    plan = [(c, t['id'], r) for c in 'ABC' for t in REG['tasks'] for r in (1, 2, 3)]
    random.Random(20261211).shuffle(plan)
    manifest = []
    for ident, (cond, task, rep) in zip(ids, plan):
        trial = ROOT / ident
        if trial.exists(): shutil.rmtree(trial)
        repo, home = trial / 'repo', trial / 'home'
        trial.mkdir(parents=True)
        subprocess.run(['cp', '-cR', str(snap), str(repo)], check=True)
        for name in treatment:
            keep = cond == 'A' or (cond == 'B' and name in DOMAIN)
            if not keep: (repo / name).unlink(missing_ok=True)
        if cond == 'C': (repo / 'AGENTS.md').write_text(MINIMAL)
        for d in sorted({p.parent for p in repo.rglob('*')}, key=lambda p: -len(p.parts)):
            if d.is_dir() and d != repo and not any(d.iterdir()): d.rmdir()
        (home / '.codex').mkdir(parents=True)
        (home / '.codex/auth.json').symlink_to(Path.home() / '.codex/auth.json')
        genv = env_for(home) | {'GIT_AUTHOR_DATE': '2026-12-11T00:00:00Z', 'GIT_COMMITTER_DATE': '2026-12-11T00:00:00Z',
                                'GIT_AUTHOR_NAME': 'Task', 'GIT_AUTHOR_EMAIL': 'task@example.invalid', 'GIT_COMMITTER_NAME': 'Task', 'GIT_COMMITTER_EMAIL': 'task@example.invalid'}
        sh(['git', 'init', '-q', '-b', 'main'], repo, env=genv)
        sh(['git', 'add', '-A'], repo, env=genv)
        sh(['git', 'commit', '-qm', 'Baseline'], repo, env=genv)
        subprocess.run(['cp', '-cR', str(REPO / 'node_modules'), str(repo / 'node_modules')], check=True)
        files = sh(['git', 'ls-files', '-z'], repo).decode().split('\0')
        code = {f: sha(repo / f) for f in files if f and f not in treatment}
        text = {f: sha(repo / f) for f in files if f in treatment}
        manifest.append({'id': ident, 'condition': cond, 'task': task, 'replicate': rep,
                         'commit': sh(['git', 'rev-parse', 'HEAD'], repo).decode().strip(),
                         'nonTreatmentHash': hashlib.sha256(json.dumps(code, sort_keys=True).encode()).hexdigest(),
                         'treatmentFiles': len(text), 'treatmentBytes': sum((repo / f).stat().st_size for f in text),
                         'treatmentHash': hashlib.sha256(json.dumps(text, sort_keys=True).encode()).hexdigest(),
                         'clean': sh(['git', 'status', '--porcelain'], repo).decode() == '',
                         'remotes': sh(['git', 'remote'], repo).decode().strip(), 'commits': int(sh(['git', 'rev-list', '--count', 'HEAD'], repo))})
    (EVIDENCE / 'manifest.json').write_text(json.dumps(manifest, indent=1) + '\n')
    summary = {c: sorted({(m['treatmentFiles'], m['treatmentBytes'], m['treatmentHash'][:12]) for m in manifest if m['condition'] == c}) for c in 'ABC'}
    print(json.dumps({'trials': len(manifest), 'nonTreatmentHashes': sorted({m['nonTreatmentHash'][:12] for m in manifest}),
                      'allClean': all(m['clean'] for m in manifest), 'noRemotes': all(not m['remotes'] for m in manifest),
                      'singleCommit': all(m['commits'] == 1 for m in manifest), 'byCondition': summary}, indent=1))


def codex_args(home):
    return ['-c', 'model_reasoning_effort="medium"', '-c', 'skills.bundled.enabled=false', '-c', 'project_doc_fallback_filenames=[]',
            '--disable', 'plugins', '--disable', 'apps', '--disable', 'multi_agent', '--disable', 'shell_snapshot']


def capture_prompt(entry):
    trial = ROOT / entry['id']
    task = next(t for t in REG['tasks'] if t['id'] == entry['task'])
    out = EVIDENCE / 'trials' / entry['id']
    out.mkdir(parents=True, exist_ok=True)
    args = ['codex', 'debug', 'prompt-input', '-c', f'model="{REG["implementer"]["model"]}"', '-c', 'sandbox_mode="workspace-write"', *codex_args(trial / 'home'), task['prompt']]
    res = subprocess.run(args, cwd=trial / 'repo', env=env_for(trial / 'home'), capture_output=True, timeout=60)
    (out / 'prompt-input.json').write_bytes(res.stdout)
    (out / 'prompt-input.stderr').write_bytes(res.stderr)
    return res.returncode


def execute(entry):
    trial = ROOT / entry['id']
    repo, home = trial / 'repo', trial / 'home'
    task = next(t for t in REG['tasks'] if t['id'] == entry['task'])
    out = EVIDENCE / 'trials' / entry['id']
    out.mkdir(parents=True, exist_ok=True)
    if capture_prompt(entry):
        raise RuntimeError(f"prompt capture failed {entry['id']}")
    args = ['codex', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', '--skip-git-repo-check',
            '-m', REG['implementer']['model'], '-s', 'workspace-write', *codex_args(home), '-o', str(out / 'last-message.txt'), task['prompt']]
    started = time.monotonic()
    with (out / 'transcript.jsonl').open('w') as so, (out / 'stderr.log').open('w') as se:
        proc = subprocess.Popen(args, cwd=repo, env=env_for(home), stdin=subprocess.DEVNULL, stdout=so, stderr=se, start_new_session=True)
        try:
            status = proc.wait(timeout=REG['implementer']['maxSeconds'])
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGTERM)
            try: proc.wait(timeout=20)
            except subprocess.TimeoutExpired: os.killpg(proc.pid, signal.SIGKILL); proc.wait()
            status = 'timeout'
    elapsed = round(time.monotonic() - started, 1)
    (out / 'execution.json').write_text(json.dumps({'exit': status, 'elapsedSeconds': elapsed}) + '\n')
    (out / 'diff.patch').write_bytes(sh(['git', 'diff', '--no-ext-diff', '--no-color', 'HEAD'], repo))
    for name in filter(None, sh(['git', 'ls-files', '--others', '--exclude-standard', '-z'], repo).decode().split('\0')):
        if name.startswith(('node_modules/', 'dist/')): continue
        src = repo / name
        if src.is_file() and src.stat().st_size < 500_000:
            dst = out / 'new-files' / name
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(src, dst)
    print(json.dumps({'id': entry['id'], 'condition': entry['condition'], 'task': entry['task'], 'exit': status, 'seconds': elapsed}), flush=True)


if __name__ == '__main__':
    action = sys.argv[1]
    manifest = json.loads((EVIDENCE / 'manifest.json').read_text()) if action != 'prepare' else []
    if action == 'prepare':
        prepare()
    elif action == 'capture-prompts':
        for e in manifest: print(e['id'], capture_prompt(e))
    elif action == 'run':
        chosen = [e for e in manifest if len(sys.argv) < 3 or e['id'] in sys.argv[2:]]
        with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
            for f in [pool.submit(execute, e) for e in chosen]:
                try: f.result()
                except Exception as error: print(json.dumps({'error': str(error)}), flush=True)
