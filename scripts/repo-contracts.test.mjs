import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkImports, checkRepository, vendorHashes } from './repo-contracts.mjs';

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
