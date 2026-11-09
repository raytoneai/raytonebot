import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManifest } from "../../scripts/observer-manifest.mjs";
import { createPiHttpHost, createPiRuntimeController, type PiBridgeFactory } from "./piHost.ts";
import { authenticatedFetch } from "./controlPlaneTestSupport.ts";
import { createObserverService } from "./observer/service.ts";
import { createObserverStore } from "./observer/store.ts";
import { createRepoSnapshot } from "./observer/version.ts";
import { publicProjection } from "./observer/evidence.ts";
import type { ConversationProjection } from "./observer/types.ts";
import type { ObserverModel } from "./observer/analysis.ts";
import type { EngineInstallBackend } from "./engineInstallations.ts";

const model: ObserverModel = {
  definition: { id: "fixture", name: "Fixture", protocol: "openai-compatible", authMode: "none", baseUrl: "https://fixture.invalid/v1", models: ["model"] },
  model: "model", configRevision: "model-1",
};
const authorization = { requestedBy: "user_session", authorizedVia: "maintenance-test", scope: "developer", version: 1, at: Date.now() } as const;
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function until(check: () => boolean) {
  for (let index = 0; index < 400 && !check(); index++) await wait(5);
  assert.ok(check(), "controlled fixture did not reach the expected state");
}
async function listen(server: Server) {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
async function close(server: Server) {
  server.closeAllConnections();
  await new Promise<void>(resolve => server.close(() => resolve()));
}

function noOpBridge(): PiBridgeFactory {
  return async () => ({ subscribe: () => () => {}, async prompt() {}, async abort() {}, dispose() {}, async configure() {}, async newSession() {}, async state() { return { models: [], tools: [] }; } });
}

test("group HTTP rejects during installation before creating a conversation or accepting events", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-install-group-http-"));
  let release!: () => void;
  const backend: EngineInstallBackend = {
    plans: [{ id: "dsh", packageName: "@deepseek-ai/dsh", version: "0.2.1", command: "dsh", sourceUrl: "https://example.invalid/dsh" }],
    async run(_id, signal) {
      await new Promise<void>((resolve, reject) => { release = resolve; signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true }); });
    },
  };
  const host = createPiHttpHost({ cwd: root, dataDir: join(root, "data"), browser: false, routineClock: false, bridgeFactory: noOpBridge(), installationBackend: () => backend });
  const server = createServer((req, res) => { void host.handle(req, res).catch(() => { if (!res.writableEnded) { res.statusCode = 500; res.end(); } }); });
  const origin = await listen(server), base = `${origin}/__agentcanvas/pi`, auth = await authenticatedFetch(host, base);
  const conversationId = "group_install_gate";
  try {
    const install = await auth(`${base}/agent-installations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ engineId: "dsh", requestId: randomUUID() }) });
    assert.equal(install.status, 202);
    const response = await auth(`${base}/group/prompt`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId, prompt: "@Raer fixture only", members: ["assistant"], requestId: "group-install-request" }) });
    assert.equal(response.status, 409);
    assert.equal(host.controller.getConversation(conversationId), undefined);
    assert.doesNotMatch(await response.text(), /run\.started|run\.finished|run\.error/);
    assert.equal((await auth(`${base}/auth/developer/grant`, { method: "POST" })).status, 200);
    const analysis = await auth(`${base}/observer`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "analyze" }) });
    assert.equal(analysis.status, 409);
    assert.equal(host.observer.store.runs().length, 0);
  } finally {
    release?.(); await host.dispose(); await close(server); rmSync(root, { recursive: true, force: true });
  }
});

test("direct group entry rejects during installation before opening the group", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-install-group-direct-"));
  const controller = createPiRuntimeController({ cwd: root, dataDir: join(root, "data"), hostMaintenance: () => true, bridgeFactory: async () => { assert.fail("maintenance must not enter a member engine"); } });
  try {
    await assert.rejects(controller.runGroupPrompt({ conversationId: "group_direct_gate", prompt: "@Raer fixture only", members: ["assistant"], requestId: "direct-install-request" }, () => {}), /installation is in progress|installer_busy/);
    assert.equal(controller.getConversation("group_direct_gate"), undefined);
  } finally { await controller.dispose(); rmSync(root, { recursive: true, force: true }); }
});

function observerFixture(options: { blockSecondRefresh?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rtb-install-observer-")), repoRoot = join(root, "repo"), dataDir = join(root, "data");
  mkdirSync(join(repoRoot, "src"), { recursive: true }); writeFileSync(join(repoRoot, "src/demo.ts"), "export const value = 1;\n");
  const manifestPath = join(repoRoot, "OBSERVER-BUILD.json"); writeFileSync(manifestPath, JSON.stringify(createManifest(repoRoot, ["src/demo.ts"])));
  const store = createObserverStore({ dataDir });
  const selected = { provider: "fixture", model: "model", configRevision: "model-1" };
  store.updateSettings(0, { enabled: true, background: false, model: selected }, "maintenance-test");
  const source = store.registerSource("chat", "generation-one");
  const conversations: ConversationProjection[] = [publicProjection({ source, version: "source-version", botId: "assistant", harness: "pi", createdAt: Date.now(), updatedAt: Date.now(), events: [] })];
  let maintenance = false, blockSecondRefresh = options.blockSecondRefresh === true, calls = 0, repoCalls = 0, repoEntered = false, releaseRepo!: () => void;
  const secondRefresh = new Promise<void>(resolve => { releaseRepo = resolve; });
  const optionsForService = {
    store, appRoot: repoRoot, hostMaintenance: () => maintenance,
    repo: async () => { repoCalls++; if (blockSecondRefresh && repoCalls === 2) { repoEntered = true; await secondRefresh; } return createRepoSnapshot({ root: repoRoot, manifestPath }); },
    models: () => [{ ...selected, label: "Fixture", available: true }], resolveModel: () => model,
    leaseModel: async () => ({ baseUrl: "http://fixture.invalid/v1", apiKey: "dummy", revoke() {} }), conversations: () => conversations, submitLesson() {}, idleMs: 1,
    explain: async (input: any) => { calls++; input.chargeRequest(); return { report: "fixture", proposals: [] }; },
    diagnose: async (input: any) => { calls++; input.chargeRequest(); return { report: "fixture", proposals: [] }; },
  };
  const service = createObserverService(optionsForService);
  return { service, store, get calls() { return calls; }, get repoEntered() { return repoEntered; }, releaseRepo, set maintenance(value: boolean) { maintenance = value; }, set blockSecondRefresh(value: boolean) { blockSecondRefresh = value; }, close: async () => { await service.dispose(); store.dispose(); rmSync(root, { recursive: true, force: true }); } };
}

test("Observer manual and background entries stay idle during installation, then process the queued batch", { timeout: 10000 }, async () => {
  const f = observerFixture();
  try {
    f.maintenance = true;
    await assert.rejects(f.service.update({ action: "analyze" }, authorization), /installer_busy/);
    assert.equal(f.calls, 0); assert.equal(f.store.runs().length, 0);
    await f.service.update({ action: "settings", revision: f.store.settings().revision, enabled: true, backgroundEnabled: true, windowDays: 7, model: { provider: "fixture", model: "model" }, budgets: f.store.settings().budget }, authorization);
    f.service.completed("chat", "queued-version"); await wait(50);
    assert.equal(f.calls, 0); assert.equal(f.store.runs().length, 0);
    f.maintenance = false; await until(() => f.calls === 1);
    assert.equal(f.store.runs()[0]?.requestedBy, "background");
  } finally { await f.close(); }
});

test("Observer rejects when maintenance starts during repository refresh before reserving an L2 run", async () => {
  const f = observerFixture({ blockSecondRefresh: true });
  try {
    const pending = f.service.run({ question: "Inspect", conversationId: "observer:maintenance-race", authorization, onEvent() {} });
    await until(() => f.repoEntered); f.maintenance = true; f.releaseRepo();
    await assert.rejects(pending, /installer_busy/);
    assert.equal(f.calls, 0); assert.equal(f.store.runs().length, 0);
  } finally { await f.close(); }
});

test("Observer background keeps a queued batch when maintenance starts during repository refresh", async () => {
  const f = observerFixture();
  try {
    await f.service.update({ action: "settings", revision: f.store.settings().revision, enabled: true, backgroundEnabled: true, windowDays: 7, model: { provider: "fixture", model: "model" }, budgets: f.store.settings().budget }, authorization);
    f.blockSecondRefresh = true; f.service.completed("chat", "queued-version"); await until(() => f.repoEntered);
    f.maintenance = true; f.releaseRepo(); await wait(50);
    assert.equal(f.calls, 0); assert.equal(f.store.runs().length, 0);
    f.maintenance = false; await until(() => f.calls === 1);
    assert.equal(f.store.runs()[0]?.requestedBy, "background");
  } finally { await f.close(); }
});
