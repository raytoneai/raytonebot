"""Post-run grading: hidden probes + regression gate, then blinded judge. Usage: grade.py auto | blind | judge | score"""
import concurrent.futures
import glob
import json
import random
import re
import shutil
import subprocess
import sys
from pathlib import Path

from run import EVIDENCE, REG, ROOT, env_for, sh

JUDGE_ROOT = Path('/private/tmp/rtb-judge-2026-12-11')
REGRESSION = 'regression: existing+new tests, check:contracts, build pass and diff stays under src/'


def run_ok(args, cwd, log, timeout=300):
    with log.open('w') as out:
        try: return subprocess.run(args, cwd=cwd, stdout=out, stderr=subprocess.STDOUT, timeout=timeout).returncode == 0
        except subprocess.TimeoutExpired: out.write('\nTIMEOUT\n'); return False


def changed_paths(repo):
    status = sh(['git', 'status', '--porcelain', '--untracked-files=all'], repo).decode().splitlines()
    return [line[3:].split(' -> ')[-1] for line in status if line.strip()]


def automatic(entry):
    repo, out = ROOT / entry['id'] / 'repo', EVIDENCE / 'trials' / entry['id']
    task = next(t for t in REG['tasks'] if t['id'] == entry['task'])
    res = subprocess.run(['node', str(EVIDENCE / task['probeFile']), str(repo)], capture_output=True, text=True, timeout=120)
    try: probes = json.loads(res.stdout.strip().splitlines()[-1])
    except (json.JSONDecodeError, IndexError):
        names = [k for k in task['automaticPoints'] if k != REGRESSION]
        probes = [{'name': n, 'pass': False, 'points': 0, 'error': (res.stderr or res.stdout)[-600:]} for n in names]
    paths = changed_paths(repo)
    tests = sorted({p for pattern in task['regressionTests'] for p in glob.glob(pattern, root_dir=repo)} | {p for p in paths if re.search(r'\.test\.[cm]?[jt]sx?$', p) and (repo / p).exists()})
    gates = {'scope': all(p.startswith('src/') for p in paths) and bool(paths),
             'tests': run_ok(['node', '--test', *tests], repo, out / 'regression.log'),
             'contracts': run_ok(['npm', 'run', '-s', 'check:contracts'], repo, out / 'contracts.log'),
             'build': run_ok(['npm', 'run', '-s', 'build'], repo, out / 'build.log', timeout=600)}
    probes.append({'name': REGRESSION, 'pass': all(gates.values()), 'points': 2 if all(gates.values()) else 0, 'gates': gates, 'changed': paths, 'testFiles': tests})
    assets = [{'path': str(p.relative_to(repo)), 'bytes': p.stat().st_size} for p in sorted((repo / 'dist').rglob('*')) if p.is_file()] if gates['build'] else []
    (out / 'built-assets.json').write_text(json.dumps(assets, indent=1) + '\n')
    (out / 'automatic.json').write_text(json.dumps(probes, indent=1) + '\n')
    total = sum(p['points'] for p in probes)
    print(json.dumps({'id': entry['id'], 'task': entry['task'], 'automatic': total, 'gates': gates}), flush=True)
    return total


def sanitize(text, entry):
    text = re.sub(r'^index [0-9a-f]+\.\.[0-9a-f]+.*\n', '', text, flags=re.M)
    text = re.sub(r'\b[0-9a-f]{40}\b', '<sha>', text)
    for value in [str(ROOT / entry['id'] / 'repo'), str(ROOT / entry['id']), str(ROOT), str(EVIDENCE.parents[1]), entry['id']]:
        text = text.replace(value, '<workspace>')
    return text


def blind():
    manifest = json.loads((EVIDENCE / 'manifest.json').read_text())
    order = list(manifest)
    random.Random(911).shuffle(order)
    key = {}
    if JUDGE_ROOT.exists(): shutil.rmtree(JUDGE_ROOT)
    for index, entry in enumerate(order, 1):
        sample = f'sample-{index:02d}'
        key[sample] = entry['id']
        repo, out = ROOT / entry['id'] / 'repo', EVIDENCE / 'trials' / entry['id']
        task = next(t for t in REG['tasks'] if t['id'] == entry['task'])
        target = 'src/runtime/liveHtmlWrite.ts' if entry['task'] == 'streaming-json' else 'src/pi/imChannels/redactCredentials.ts'
        new_files = {str(p.relative_to(out / 'new-files')): sanitize(p.read_text(errors='replace'), entry) for p in sorted((out / 'new-files').rglob('*')) if p.is_file()} if (out / 'new-files').exists() else {}
        gates = next(p for p in json.loads((out / 'automatic.json').read_text()) if p['name'] == REGRESSION)['gates']
        payload = {'sample': sample, 'task': task['prompt'], 'rubric': REG['judgeRubric'],
                   'originalTargetSource': {target: sh(['git', 'show', f'HEAD:{target}'], repo).decode()},
                   'diff': sanitize((out / 'diff.patch').read_text(errors='replace'), entry), 'newFiles': new_files,
                   'checks': {'existingAndNewTestsPass': gates['tests'], 'repositoryContractsPass': gates['contracts'], 'productionBuildPasses': gates['build']},
                   'builtArtifacts': json.loads((out / 'built-assets.json').read_text())}
        blob = json.dumps(payload, ensure_ascii=False, indent=1)
        for word in [str(ROOT), 'rtb-ablation', 'instruction-ablation', *[m['id'] for m in manifest]]:
            assert word not in blob, f'{sample} leaks {word}'
        directory = JUDGE_ROOT / sample
        (directory / 'work').mkdir(parents=True)
        (directory / 'work' / 'input.json').write_text(blob + '\n')
        (EVIDENCE / 'blind').mkdir(exist_ok=True)
        (EVIDENCE / 'blind' / f'{sample}.json').write_text(blob + '\n')
    (EVIDENCE / 'blind-key.json').write_text(json.dumps(key, indent=1) + '\n')
    print(f'{len(key)} blinded samples')


SCHEMA = {'type': 'object', 'additionalProperties': False, 'required': ['scores', 'rationale'], 'properties': {
    'scores': {'type': 'object', 'additionalProperties': False, 'required': ['c1', 'c2', 'c3', 'c4'],
               'properties': {f'c{i}': {'type': 'integer', 'minimum': 0, 'maximum': 2} for i in range(1, 5)}},
    'rationale': {'type': 'string'}}}
JUDGE_PROMPT = ('You are grading one anonymous code change. Read input.json in the current directory. It holds the task, the original source, '
                'the diff, new files and check results. Score each rubric item 0, 1 or 2 as c1..c4 in rubric order: 2 = fully meets, 1 = partly, 0 = no. '
                'Judge only the submitted change against the task. Do not run or modify anything. Give a short rationale (<= 80 words).')


def judge_one(sample):
    directory = JUDGE_ROOT / sample
    home = directory / 'home'
    (home / '.codex').mkdir(parents=True, exist_ok=True)
    link = home / '.codex/auth.json'
    if not link.exists(): link.symlink_to(Path.home() / '.codex/auth.json')
    (directory / 'schema.json').write_text(json.dumps(SCHEMA))
    args = ['codex', 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--json', '--skip-git-repo-check', '-m', REG['judge']['model'],
            '-s', 'read-only', '-c', 'model_reasoning_effort="medium"', '--disable', 'plugins', '--disable', 'apps', '--disable', 'multi_agent',
            '--output-schema', str(directory / 'schema.json'), '-o', str(directory / 'result.json'), JUDGE_PROMPT]
    with (directory / 'judge.jsonl').open('w') as so:
        try: subprocess.run(args, cwd=directory / 'work', env=env_for(home), stdout=so, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, timeout=REG['judge']['maxSeconds'])
        except subprocess.TimeoutExpired: pass
    try: result = json.loads((directory / 'result.json').read_text())
    except (FileNotFoundError, json.JSONDecodeError): result = None
    (EVIDENCE / 'judge').mkdir(exist_ok=True)
    shutil.copyfile(directory / 'judge.jsonl', EVIDENCE / 'judge' / f'{sample}.jsonl')
    (EVIDENCE / 'judge' / f'{sample}.result.json').write_text(json.dumps(result, indent=1) + '\n')
    print(sample, result and result['scores'], flush=True)


def judge(samples):
    with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(judge_one, samples))


if __name__ == '__main__':
    action = sys.argv[1]
    manifest = json.loads((EVIDENCE / 'manifest.json').read_text())
    if action == 'auto':
        for e in [e for e in manifest if len(sys.argv) < 3 or e['id'] in sys.argv[2:]]: automatic(e)
    elif action == 'blind': blind()
    elif action == 'judge':
        key = json.loads((EVIDENCE / 'blind-key.json').read_text())
        judge(sys.argv[2:] or sorted(key))
