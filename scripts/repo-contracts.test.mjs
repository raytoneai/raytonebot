import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDocReferences, checkIconImports, checkImports, checkRepository, checkSecrets, vendorHashes } from './repo-contracts.mjs';

test('fixture boundaries reject imports, re-exports, dynamic imports and require, including intermediate barrels', () => {
  for (const source of [
    'import x from "../fixtures/data.json?raw";',
    'export * from "../preview/fixtures";',
    'const x = import("../demo-events");',
    'const x = require("../agentmatrix/fixtures");',
  ]) assert.equal(checkImports('src/runtime/helper.ts', source).length, 1, source);
  assert.equal(checkImports('src/agentmatrix/index.ts', 'export { SCENARIOS } from "./fixtures";').length, 1);
  assert.equal(checkImports('src/event-source.ts', 'import x from "./demo-events";').length, 1);
});

test('preview entry, tests and unrelated strings remain valid', () => {
  for (const [file, source] of [
    ['src/event-source.ts', 'void import("./demo-events");'],
    ['src/preview/fixtures.ts', 'import x from "../fixtures/agentux/a.jsonl?raw";'],
    ['src/runtime/example.test.ts', 'import x from "../demo-events";'],
    ['src/runtime/helper.ts', '// import x from "../fixtures/data";\nconst x = "../fixtures/data";'],
  ]) assert.deepEqual(checkImports(file, source), []);
});

test('contracts detect vendor edits, additions, deletions and transport regressions', () => {
  const root = mkdtempSync(join(tmpdir(), 'repo-contracts-'));
  try {
    for (const dir of ['src', 'vendor', 'scripts']) mkdirSync(join(root, dir));
    writeFileSync(join(root, 'vendor/sdk.js'), 'original');
    writeFileSync(join(root, 'scripts/vendor-integrity.json'), JSON.stringify(vendorHashes(root)));
    writeFileSync(join(root, 'src/exported-project.ts'), 'const project = { runtime: { transport: "replay" } };');
    assert.deepEqual(checkRepository(root), []);
    writeFileSync(join(root, 'vendor/sdk.js'), 'changed');
    assert.equal(checkRepository(root).length, 1);
    rmSync(join(root, 'vendor/sdk.js'));
    writeFileSync(join(root, 'vendor/new.js'), 'new');
    assert.equal(checkRepository(root).length, 2);
    writeFileSync(join(root, 'src/exported-project.ts'), 'const project = { runtime: { transport: "sse" } };');
    assert.equal(checkRepository(root).length, 3);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('secret scan flags known credential formats outside tests and ignores ordinary text', () => {
  // Assembled at runtime so this file itself never contains a matching literal.
  const samples = [['sk-', 'proj-', 'a'.repeat(40)], ['AKIA', 'ABCDEFGHIJKLMNOP'], ['ghp_', 'b'.repeat(36)], ['xoxb-', '1234567890-abc'],
    ['AIza', 'c'.repeat(35)], ['-----BEGIN RSA ', 'PRIVATE KEY-----'], ['123456789:', 'd'.repeat(35)]].map(parts => parts.join(''));
  for (const secret of samples) {
    assert.equal(checkSecrets('src/pi/config.ts', `const key = "${secret}";`).length, 1, secret);
    assert.deepEqual(checkSecrets('src/pi/config.test.ts', `const key = "${secret}";`), []);
    assert.equal(checkSecrets('output/eval/probes-redact.mjs', `const key = "${secret}";`).length, 1);
    assert.equal(checkSecrets('output/eval/notes.mjs', `const key = "${secret}";`).length, 1);
  }
  for (const benign of ['scikit-learn sk-learn task-skills', 'AKIAshort', 'sha 8e31c3ba8f2b2e4cb481f3675250c4380379dcf2', 'ghp_short', 'time 12:30:45']) {
    assert.deepEqual(checkSecrets('src/pi/config.ts', benign), [], benign);
  }
});

test('the archived redaction probe allows only the inert stress fixture', () => {
  const path = 'output/instruction-ablation-2026-12-11/probes-redact.mjs';
  const header = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  const fixture = `'${header}'.repeat(5_000)`;
  assert.deepEqual(checkSecrets(path, fixture), []);
  assert.equal(checkSecrets(path, `${fixture}; ${header}`).length, 1);
  assert.equal(checkSecrets(path, header).length, 1);
  assert.equal(checkSecrets(path, `${fixture}; ${'ghp_' + 'b'.repeat(36)}`).length, 1);
  assert.equal(checkSecrets('output/another-audit/probes-redact.mjs', fixture).length, 1);
});

test('Phosphor imports are limited to the brand/weight owners', () => {
  const source = 'import { Robot } from "@phosphor-icons/react";';
  assert.equal(checkIconImports('src/components/shell/New.tsx', source).length, 1);
  assert.deepEqual(checkIconImports('src/agentmatrix/icons.tsx', source), []);
  assert.deepEqual(checkIconImports('src/components/shell/New.tsx', 'import { Bot } from "lucide-react";'), []);
});

test('guidance docs fail on dangling relative links and unknown npm scripts', () => {
  const context = { exists: path => ['docs/product/README.md', 'README.md'].includes(path), scripts: new Set(['build', 'test']) };
  assert.deepEqual(checkDocReferences('docs/product/README.md', '[r](../../README.md) [w](https://x.dev) [a](#t) npm run build', context), []);
  assert.equal(checkDocReferences('README.md', '[x](docs/missing.md#a) npm run tset', context).length, 2);
});
