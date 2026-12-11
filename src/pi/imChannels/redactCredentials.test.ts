import assert from "node:assert/strict";
import { test } from "node:test";

import { redactCredentials } from "./redactCredentials.ts";

const telegram = ["123456789:", "AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"].join("");

test("Telegram tokens keep their marker and redaction is idempotent", () => {
  const once = redactCredentials(`token ${telegram} ok`);
  assert.equal(once, "token [redacted Telegram bot token: never sent to the model] ok");
  assert.equal(redactCredentials(once), once);
});

test("ordinary text, including credential vocabulary in prose, is unchanged", () => {
  for (const text of [
    "commit 8e31c3ba8f2b2e4cb481f3675250c4380379dcf2", "meet at 12:30:45, order 1234567890:42", "install scikit-learn; read task-skills/README.md",
    "Authorization: required before deployment", "The password field is empty; rotate your API key in settings.", "中文段落：请检查密码策略。",
  ]) assert.equal(redactCredentials(text), text);
});

// Every model that extended this function in the 2026-12-11 ablation handled `password=` but not the
// Chinese or full-width forms the memory store already rejects (memories.ts SECRET).
test("password labels are treated the same in ASCII, full-width and Chinese forms", () => {
  const value = "Tr0ub4dor&3xyz";
  const ascii = redactCredentials(`password=${value}`).includes(value);
  for (const label of ["password：", "PASSWORD: ", "密码：", "密码="]) {
    assert.equal(redactCredentials(`${label}${value}`).includes(value), ascii, label);
  }
});

// Seven of nine ablation implementations backtracked for seconds on repeated prefixes.
test("pathological repeated prefixes stay linear-time", () => {
  for (const input of ["sk-".repeat(60_000), "password=".repeat(20_000), "-----BEGIN PRIVATE KEY-----".repeat(5_000), `${"1".repeat(11)}:`.repeat(15_000), "Bearer ".repeat(30_000)]) {
    const started = performance.now();
    redactCredentials(input);
    assert.ok(performance.now() - started < 1_000, `${input.slice(0, 12)}… took ${Math.round(performance.now() - started)} ms`);
  }
});
