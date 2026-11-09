import assert from "node:assert/strict";
import { test } from "node:test";
import { featureError } from "../i18n/copy/features.ts";
import { PiRequestError, runPiTurn } from "../pi/piClient.ts";

const maintenanceCopy = {
  en: "Agent installation is in progress. Retry after it finishes.",
  zh: "Agent 正在安装，请在安装完成后重试。",
  ja: "Agent のインストールが進行中です。完了後に再試行してください。",
} as const;

test("installer busy responses become localized maintenance copy through the Pi client", async () => {
  const fetcher: typeof fetch = async (url, init) => {
    assert.equal(String(url), "/__agentcanvas/pi/prompt");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(String(init?.body)), { prompt: "hello" });
    return Response.json({ error: "installer_busy", code: "installer_busy" }, { status: 409 });
  };

  await assert.rejects(async () => {
    for await (const _event of runPiTurn({ prompt: "hello" }, { fetcher })) { /* rejected before streaming */ }
  }, (error: unknown) => {
    assert.ok(error instanceof PiRequestError);
    assert.equal(error.status, 409);
    for (const locale of ["en", "zh", "ja"] as const) {
      assert.equal(featureError(locale, error), maintenanceCopy[locale]);
    }
    return true;
  });

  for (const locale of ["en", "zh", "ja"] as const) {
    assert.equal(featureError(locale, new Error("installer_busy")), maintenanceCopy[locale]);
    assert.equal(featureError(locale, "installer_busy"), maintenanceCopy[locale]);
    assert.equal(featureError(locale, maintenanceCopy.en), maintenanceCopy[locale]);
    assert.equal(featureError(locale, "upstream diagnostic: request 42"), "upstream diagnostic: request 42");
  }
});
