"""Inventory every agent-facing text file in the repository (plus host-global context, listed separately)."""
import csv
import hashlib
import json
import re
import subprocess
from pathlib import Path

EVIDENCE = Path(__file__).resolve().parent
REPO = EVIDENCE.parents[1]
TEXT = re.compile(r'(\.(md|mdc|rules)$|(^|/)(AGENTS|CLAUDE|GEMINI)\.md$|(^|/)SKILL\.md$|(^|/)\.cursorrules$|(^|/)\.impeccable\.md$|copilot-instructions)', re.I)
LEGAL = {'LICENSE', 'THIRD_PARTY_NOTICES.md'} | {f'public/brand/{n}/README.md' for n in ['browser', 'harness', 'im', 'providers']}


def git(*args):
    return subprocess.run(['git', *args], cwd=REPO, check=True, capture_output=True, text=True).stdout


def kind(path):
    if path == 'AGENTS.md': return 'root-instruction'
    if path == '.impeccable.md': return 'design-instruction'
    if path.startswith('docs/task-skills/'): return 'product-skill-template'
    if path in LEGAL: return 'legal-attribution'
    if path == 'README.md': return 'readme'
    if path.startswith('docs/product/'): return 'product-spec'
    if path.startswith('docs/review-evidence/') or path.startswith('output/') or path.startswith('tmp/'): return 'evidence-record'
    if path.startswith('docs/'): return 'research-history'
    if path == 'issue.md': return 'issue-tracker'
    return 'other'


VERDICT = {
    'root-instruction': 'mixed: see claims.json',
    'design-instruction': 'mixed: see claims.json',
    'product-skill-template': 'mixed: see claims.json; Bot-runtime text, not coding-agent guidance',
    'legal-attribution': 'constant: required attribution',
    'readme': 'mixed: see claims.json; human entry point',
    'product-spec': 'judgment/context with embedded restatements (routes, defaults, file names); not a prospective rule set',
    'evidence-record': 'historical record of a past run; not a prospective rule',
    'research-history': 'historical research; docs/product/README.md says it is not an active requirement',
    'issue-tracker': 'historical task notes',
    'other': 'unclassified',
}


def code_references():
    """Docs named by non-test product/deploy code are runtime constants, not treatment text."""
    refs = set()
    for path in git('ls-files', 'src', 'control', 'scripts', 'vite.config.ts').split('\n'):
        if not path or re.search(r'\.test\.|/test_', path): continue
        try: text = (REPO / path).read_text(errors='ignore')
        except (IsADirectoryError, FileNotFoundError): continue
        refs |= set(re.findall(r'(?:docs|public)/[A-Za-z0-9_./-]+\.md', text))
    return refs


def main():
    tracked = set(git('ls-files').split('\n'))
    untracked = set(git('ls-files', '--others', '--exclude-standard').split('\n'))
    modified = set(git('diff', '--name-only').split('\n'))
    refs = code_references()
    rows = []
    for path in sorted(p for p in (tracked | untracked) if p and TEXT.search(p) and not p.startswith('vendor/')):
        data = (REPO / path).read_bytes()
        k = kind(path)
        rows.append({'path': path, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest(), 'kind': k,
                     'tracked': path in tracked, 'userModified': path in modified,
                     'codeReferenced': path in refs, 'verdict': VERDICT[k]})
    scans = {d: (REPO / d).exists() and any((REPO / d).rglob('*')) for d in ['.cursor', '.claude', '.codex', '.agents', '.github/instructions']}
    home = Path.home()
    host = [{'path': str(p), 'bytes': p.stat().st_size} for p in [home / '.codex/AGENTS.md', *sorted((home / '.codex/skills').glob('*/SKILL.md')), *sorted((home / '.codex/skills/.system').glob('*/SKILL.md'))] if p.exists()]
    (EVIDENCE / 'inventory.json').write_text(json.dumps({'files': rows, 'agentConfigDirsNonEmpty': scans, 'hostGlobalOutOfScope': host}, indent=1) + '\n')
    with (EVIDENCE / 'inventory.csv').open('w', newline='') as out:
        writer = csv.DictWriter(out, fieldnames=list(rows[0]))
        writer.writeheader(); writer.writerows(rows)
    summary = {}
    for row in rows:
        s = summary.setdefault(row['kind'], {'files': 0, 'bytes': 0})
        s['files'] += 1; s['bytes'] += row['bytes']
    claims = json.loads((EVIDENCE / 'claims.json').read_text())['claims']
    print(json.dumps({'files': len(rows), 'bytes': sum(r['bytes'] for r in rows), 'byKind': summary,
                      'claims': {c: sum(1 for x in claims if x['class'] == c) for c in ['restates', 'enforceable', 'judgment']},
                      'codeReferenced': sorted(r['path'] for r in rows if r['codeReferenced']),
                      'userModified': sorted(r['path'] for r in rows if r['userModified']),
                      'agentConfigDirsNonEmpty': scans, 'hostGlobal': len(host)}, indent=1))


if __name__ == '__main__':
    main()
