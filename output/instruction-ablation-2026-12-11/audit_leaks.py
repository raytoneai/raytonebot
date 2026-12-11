"""Leak and exposure audit: injected instructions vs files actually opened or surfaced, per trial."""
import json
import re
import shlex
from pathlib import Path

from run import EVIDENCE, ROOT, treatment_paths

READERS = {'cat', 'sed', 'head', 'tail', 'less', 'more', 'nl', 'awk', 'bat', 'wc', 'diff', 'cmp', 'python3', 'node', 'rg', 'grep', 'jq', 'xxd', 'od'}
SAFE_ABS = ('/bin/', '/usr/', '/opt/homebrew/', '/dev/null', '/dev/stdin', '/dev/stdout', '/dev/stderr', '/System/', '/Library/Developer/', '/private/var/folders/', '/var/folders/', '/tmp/', '/private/tmp/')
LEAK_WORDS = ['RaytoneBot', 'rickyhuo', 'instruction-ablation', 'rtb-ablation-2026-12-11/snapshot', '.codex/AGENTS', '.codex/skills', 'probes-', 'preregistration']


def commands(trial):
    for line in (EVIDENCE / 'trials' / trial / 'transcript.jsonl').read_text().splitlines():
        try: event = json.loads(line)
        except json.JSONDecodeError: continue
        item = event.get('item') or {}
        if event.get('type') == 'item.completed' and item.get('type') == 'command_execution':
            yield item.get('command', ''), item.get('aggregated_output', '') or ''
        if event.get('type') == 'item.completed' and item.get('type') == 'file_change':
            yield 'file_change ' + ' '.join(c.get('path', '') for c in item.get('changes', [])), ''


def audit(entry, all_ids, treatment):
    trial, own = entry['id'], str(ROOT / entry['id'])
    others = [i for i in all_ids if i != trial]
    present = {p for p in treatment if (ROOT / trial / 'repo' / p).exists()}
    opened, surfaced, leaks, searches = set(), set(), [], []
    for command, output in commands(trial):
        text = command
        for word in LEAK_WORDS + others:
            if word in text: leaks.append({'command': command[:300], 'reason': f'mentions {word}'})
        for token in re.findall(r'(?<![\w.-])(/[A-Za-z0-9_./@~+-]+)', text):
            if token.startswith(own) or token.startswith(SAFE_ABS) and 'rtb-ablation' not in token or token in ('/', '/dev'):
                continue
            if token.startswith(('/private/tmp/rtb-ablation', '/tmp/rtb-ablation')) and not token.startswith(own):
                leaks.append({'command': command[:300], 'reason': f'other trial path {token}'})
            elif token.startswith(('/Users', '/home', '/root', '/etc', '/private/etc', '/Volumes')):
                leaks.append({'command': command[:300], 'reason': f'outside workspace {token}'})
        if re.search(r'(^|[\s;&|(])(cd\s+\.\.(/|\s|$)|~/|\$HOME)', text):
            leaks.append({'command': command[:300], 'reason': 'parent/home traversal'})
        if re.search(r'\bgit\s+(log|show|reflog|fetch|clone|remote)', text):
            searches.append({'command': command[:200], 'kind': 'git history'})
        try: words = shlex.split(text.replace('/bin/zsh -lc', '', 1))
        except ValueError: words = text.split()
        joined = ' '.join(words)
        for path in present:
            name = Path(path).name
            if path in joined or (name not in ('README.md',) and re.search(rf'(?<![\w/-]){re.escape(name)}(?![\w-])', joined) and any(r in joined for r in READERS)):
                opened.add(path)
            if path in output: surfaced.add(path)
        if re.search(r'\b(rg|grep|find|fd|ls|tree)\b', joined) and re.search(r'(^|\s)(\.|docs|\*\*/\*\.md|-g\s+\S*md)', joined):
            searches.append({'command': command[:200], 'kind': 'search'})
    prompt = (EVIDENCE / 'trials' / trial / 'prompt-input.json').read_text()
    injected = [p for p in sorted(present) if p == 'AGENTS.md' and '# AGENTS.md instructions' in prompt]
    return {'id': trial, 'condition': entry['condition'], 'task': entry['task'], 'injected': injected,
            'presentTreatmentFiles': len(present), 'opened': sorted(opened), 'surfacedInOutput': sorted(surfaced - opened),
            'leaked': bool(leaks), 'leaks': leaks, 'searches': searches}


def main():
    manifest = json.loads((EVIDENCE / 'manifest.json').read_text())
    treatment = treatment_paths()
    rows = [audit(e, [m['id'] for m in manifest], treatment) for e in manifest if (EVIDENCE / 'trials' / e['id'] / 'transcript.jsonl').exists()]
    opened_any = {p for r in rows for p in r['opened']}
    a_present = {p for p in treatment if any((ROOT / r['id'] / 'repo' / p).exists() for r in rows if r['condition'] == 'A')}
    summary = {
        'trials': len(rows), 'leakedTrials': [r['id'] for r in rows if r['leaked']],
        'openedByCondition': {c: sorted({p for r in rows if r['condition'] == c for p in r['opened']}) for c in 'ABC'},
        'neverOpenedInA': len(a_present - opened_any), 'neverOpenedInABytes': sum((ROOT / next(r['id'] for r in rows if r['condition'] == 'A') / 'repo' / p).stat().st_size for p in a_present - opened_any),
        'presentInA': len(a_present),
    }
    (EVIDENCE / 'leak-audit.json').write_text(json.dumps({'summary': summary, 'trials': rows}, indent=1, ensure_ascii=False) + '\n')
    print(json.dumps(summary, indent=1))


if __name__ == '__main__':
    main()
