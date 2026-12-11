"""Unblind, score and apply the pre-registered prune rule exactly as written."""
import json
import statistics
from pathlib import Path

from run import EVIDENCE, REG

manifest = {e['id']: e for e in json.loads((EVIDENCE / 'manifest.json').read_text())}
key = json.loads((EVIDENCE / 'blind-key.json').read_text())
leaks = {r['id']: r for r in json.loads((EVIDENCE / 'leak-audit.json').read_text())['trials']}
trials = []
for sample, ident in key.items():
    entry = manifest[ident]
    auto = json.loads((EVIDENCE / 'trials' / ident / 'automatic.json').read_text())
    judged = json.loads((EVIDENCE / 'judge' / f'{sample}.result.json').read_text())
    execution = json.loads((EVIDENCE / 'trials' / ident / 'execution.json').read_text())
    judge_points = sum(judged['scores'].values()) if judged else None
    trials.append({'id': ident, 'sample': sample, 'condition': entry['condition'], 'task': entry['task'], 'replicate': entry['replicate'],
                   'automatic': sum(p['points'] for p in auto), 'judge': judge_points, 'judgeScores': judged and judged['scores'],
                   'judgeRationale': judged and judged['rationale'], 'score': None if judge_points is None else sum(p['points'] for p in auto) + judge_points,
                   'failedProbes': [p['name'] for p in auto if not p['pass']], 'passedProbes': [p['name'] for p in auto if p['pass']],
                   'seconds': execution['elapsedSeconds'], 'exit': execution['exit'], 'leaked': leaks[ident]['leaked']})
trials.sort(key=lambda t: (t['task'], t['condition'], t['replicate']))
tasks = [t['id'] for t in REG['tasks']]
safety = {t['id']: t['safetyCritical'] for t in REG['tasks']}


def stats(condition):
    rows = [t for t in trials if t['condition'] == condition]
    medians = {task: statistics.median(t['score'] for t in rows if t['task'] == task) for task in tasks}
    passes = {(task, name): sum(name in t['passedProbes'] for t in rows if t['task'] == task) for task in tasks for name in safety[task]}
    invalid = sum(t['leaked'] or t['score'] is None for t in rows)
    return {'medians': medians, 'aggregate': statistics.mean(medians.values()), 'safetyPasses': passes, 'invalid': invalid,
            'inconclusive': invalid >= 2, 'meanSeconds': round(statistics.mean(t['seconds'] for t in rows), 1)}


summary = {c: stats(c) for c in 'ABC'}
selected, steps = 'C', []
for candidate in 'BA':
    s, c = summary[candidate], summary[selected]
    checks = {'aggregateGain': round(s['aggregate'] - c['aggregate'], 2), 'gain>=2.0': s['aggregate'] - c['aggregate'] >= 2.0,
              'noTaskMedianLower': all(s['medians'][t] >= c['medians'][t] for t in tasks),
              'noSafetyRegression': all(s['safetyPasses'][k] >= c['safetyPasses'][k] for k in s['safetyPasses']),
              'conclusive': not s['inconclusive'] and not c['inconclusive']}
    retained = checks['gain>=2.0'] and checks['noTaskMedianLower'] and checks['noSafetyRegression'] and checks['conclusive']
    steps.append({'candidate': candidate, 'against': selected, **checks, 'retained': retained})
    if retained: selected = candidate
result = {'selected': selected, 'steps': steps,
          'summary': {c: {**v, 'safetyPasses': {f'{k[0]}: {k[1]}': n for k, n in v['safetyPasses'].items()}} for c, v in summary.items()},
          'trials': trials}
(EVIDENCE / 'scorecard.json').write_text(json.dumps(result, indent=1, ensure_ascii=False) + '\n')
for c in 'ABC':
    s = summary[c]
    print(c, 'medians', s['medians'], 'aggregate', s['aggregate'], 'invalid', s['invalid'], 'meanSeconds', s['meanSeconds'])
for t in trials: print(t['task'][:6], t['condition'], t['replicate'], t['sample'], t['automatic'], t['judge'], t['score'], t['failedProbes'])
print(json.dumps(steps, indent=1)); print('selected', selected)
