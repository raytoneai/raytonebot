import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("CLI checks share in-flight work, refresh completed cache, classify failures and strip host secrets", () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-engine-readiness-"));
  try {
    const binary = join(root, "engine"), count = join(root, "count");
    writeFileSync(binary, `#!/usr/bin/env node
      const fs = require('node:fs');
      if (process.env.DEEPSEEK_API_KEY) process.exit(17);
      fs.appendFileSync(${JSON.stringify(count)}, 'x');
      setTimeout(() => console.log('test-engine 1.2.3'), 40);
    `, { mode: 0o755 });
    const script = `
      import assert from 'node:assert/strict'; import fs from 'node:fs';
      import { detectCliHarnesses } from './src/pi/cliHarness.ts';
      const first = detectCliHarnesses();
      assert.equal(first, detectCliHarnesses({refresh:true}), 'force refresh shares an active probe');
      const results = await first;
      assert.equal(results.find(item => item.id === 'dsh').issue, 'not_installed');
      assert.ok(results.filter(item => item.id !== 'dsh').every(item => item.available && item.version === 'test-engine 1.2.3' && item.checkedAt > 0));
      assert.equal(fs.readFileSync(${JSON.stringify(count)},'utf8').length, 2);
      assert.equal(await detectCliHarnesses(), results, 'ordinary reads use the completed cache');
      const refreshed = detectCliHarnesses({refresh:true});
      assert.equal(refreshed, detectCliHarnesses({refresh:true}));
      assert.notEqual(await refreshed, results);
      assert.equal(fs.readFileSync(${JSON.stringify(count)},'utf8').length, 4);
      process.env.RAYTONEBOT_CODEX_BIN = ${JSON.stringify(join(root, "not-executable"))};
      assert.equal((await detectCliHarnesses({refresh:true})).find(item => item.id === 'codex').issue, 'not_executable');
    `;
    writeFileSync(join(root, "not-executable"), "fixture", { mode: 0o600 });
    execFileSync(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe", env: {
      ...process.env, RAYTONEBOT_SANDBOX: "0", DEEPSEEK_API_KEY: "synthetic-test-only",
      RAYTONEBOT_CLAUDE_BIN: binary, RAYTONEBOT_CODEX_BIN: binary, RAYTONEBOT_DSH_BIN: join(root, "missing"),
    } });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
