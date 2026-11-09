import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createManifest } from "../../scripts/observer-manifest.mjs";
import { createPiHttpHost } from "./piHost.ts";
import { createControlPlaneAuth } from "./controlPlaneAuth.ts";
import { createRepoSnapshot } from "./observer/version.ts";

test("control-plane audit classifies installation and Observer routes without request data", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-control-audit-")), appRoot = join(root, "app"), dataDir = join(root, "data");
  mkdirSync(join(appRoot, "src"), { recursive: true });
  writeFileSync(join(appRoot, "src/demo.ts"), "export const value = 1;\n");
  const manifestPath = join(appRoot, "OBSERVER-BUILD.json");
  writeFileSync(manifestPath, JSON.stringify(createManifest(appRoot, ["src/demo.ts"])));
  const auth = createControlPlaneAuth({ dataDir });
  const host = createPiHttpHost({ cwd: appRoot, appRoot, dataDir, controlPlaneAuth: auth, browser: false, routineClock: false,
    observerRuntime: { repo: async () => createRepoSnapshot({ root: appRoot, manifestPath }) },
    bridgeFactory: async () => { throw new Error("Authentication checks must not invoke an engine"); } });
  const server = createServer((req, res) => {
    void host.handle(req, res).catch(() => { if (!res.writableEnded) { res.statusCode = 500; res.end(); } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, base = `${origin}/__agentcanvas/pi`;
  const request = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(5000) });
  const querySecret = "audit-query-should-not-log", bodySecret = "audit-body-should-not-log";

  try {
    assert.equal((await request(`/agent-installations?query=${querySecret}`, { headers: { origin } })).status, 401);
    assert.equal((await request(`/observer?query=${querySecret}`, { headers: { origin } })).status, 401);

    const exchange = await request("/auth/exchange", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ secret: auth.issueEntry(origin) }) });
    assert.equal(exchange.status, 200);
    const cookie = exchange.headers.get("set-cookie")?.split(";")[0];
    assert.ok(cookie);
    const { csrfToken } = await exchange.json() as { csrfToken: string };
    const userRequest = (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      headers.set("origin", origin); headers.set("cookie", cookie); headers.set("x-raytonebot-csrf", csrfToken);
      return request(path, { ...init, headers });
    };

    assert.equal((await userRequest("/agent-installations")).status, 200);
    assert.equal((await userRequest("/observer")).status, 403);
    assert.equal((await userRequest("/auth/developer/grant", { method: "POST" })).status, 200);
    assert.equal((await userRequest("/observer")).status, 200);
    assert.equal((await userRequest("/observer/follow-up-sources?query=observer-subroute-secret")).status, 200);
    assert.equal((await userRequest(`/not-a-real-control-route?query=${querySecret}`, { method: "POST", body: JSON.stringify({ secret: bodySecret }) })).status, 404);

    const log = readFileSync(join(auth.root, "authorization.jsonl"), "utf8");
    const entries = log.trim().split("\n").map(line => JSON.parse(line) as { decision: string; reason: string; route: string; scope: string });
    assert.ok(entries.some(entry => entry.decision === "authorization_rejected" && entry.reason === "control_auth_required" && entry.route === "agent-installations"));
    assert.ok(entries.some(entry => entry.decision === "authorization_rejected" && entry.reason === "control_auth_required" && entry.route === "observer"));
    assert.ok(entries.some(entry => entry.decision === "authorization_rejected" && entry.reason === "control_developer_required" && entry.route === "observer"));
    assert.ok(entries.some(entry => entry.decision === "authorization_accepted" && entry.reason === "session_valid" && entry.route === "agent-installations" && entry.scope === "user"));
    assert.equal(entries.filter(entry => entry.decision === "authorization_accepted" && entry.reason === "session_valid" && entry.route === "observer" && entry.scope === "developer").length, 2);
    assert.equal(entries.filter(entry => entry.decision === "authorization_accepted" && entry.reason === "session_valid" && entry.route === "unknown").length, 1);
    assert.ok(!log.includes(querySecret));
    assert.ok(!log.includes(bodySecret));
    assert.ok(!log.includes("observer-subroute-secret"));
    assert.ok(!log.includes(cookie));
    assert.ok(!log.includes(csrfToken));
  } finally {
    await host.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
