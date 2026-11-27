import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CLOUD_CONTROL_CONTEXT, createControlPlaneAuth } from "./controlPlaneAuth.ts";
import { createPiHttpHost } from "./piHost.ts";
import type { EngineInstallBackend } from "./engineInstallations.ts";

async function fixture(options: { ttl?: number; entryTtl?: number; cloud?: boolean; installationBackend?: () => EngineInstallBackend } = {}) {
  const root = mkdtempSync(join(tmpdir(), "rtb-control-auth-")), dataDir = join(root, "data");
  let clock = Date.now(), cloud = options.cloud ? { principal: "cloud-owner", publicOrigin: "https://preview.example" } : undefined;
  const auth = createControlPlaneAuth({ dataDir, now: () => clock, sessionTtlMs: options.ttl, entryTtlMs: options.entryTtl });
  const host = createPiHttpHost({ cwd: root, dataDir, controlPlaneAuth: auth, browser: false, routineClock: false,
    installationBackend: options.installationBackend,
    bridgeFactory: async () => { throw new Error("Authentication checks must not invoke an engine"); } });
  const server = createServer((req, res) => {
    if (cloud) (req as IncomingMessage & { [CLOUD_CONTROL_CONTEXT]: typeof cloud })[CLOUD_CONTROL_CONTEXT] = cloud;
    void host.handle(req, res).catch(() => { if (!res.writableEnded) { res.statusCode = 500; res.end(); } });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, base = `${origin}/__agentcanvas/pi`;
  const fetchApi = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, signal: AbortSignal.timeout(5000) });
  const login = async () => {
    const secret = options.cloud ? undefined : auth.issueEntry(origin);
    const response = await fetchApi("/auth/exchange", { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify({ secret }) });
    assert.equal(response.status, 200, await response.clone().text());
    const cookie = response.headers.get("set-cookie")!.split(";")[0], session = await response.json();
    const headers = { cookie, origin, "content-type": "application/json", "x-raytonebot-csrf": session.csrfToken };
    return { secret, response, session, headers, request: (path: string, init: RequestInit = {}) => fetchApi(path, { ...init, headers: { ...headers, ...init.headers } }) };
  };
  return { root, dataDir, host, auth, origin, base, server, fetchApi, login, advance(ms: number) { clock += ms; }, setCloud(value: typeof cloud) { cloud = value; }, async close() { await host.dispose(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); rmSync(auth.root, { recursive: true, force: true }); } };
}

test("control plane is private by default; public health and preflight disclose no credentials", async () => {
  const f = await fixture();
  try {
    for (const path of ["/state", "/state?refreshHarnesses=1", "/agent-installations", "/bots", "/providers", "/learning", "/files", "/conversations", "/routines", "/auth/session"]) {
      const response = await f.fetchApi(path); assert.equal(response.status, 401, path); assert.equal(response.headers.get("set-cookie"), null);
    }
    assert.deepEqual(await (await f.fetchApi("/health")).json(), { status: "ok" });
    const preflight = await f.fetchApi("/learning", { method: "OPTIONS" }); assert.equal(preflight.status, 204); assert.equal(await preflight.text(), "");
    for (const body of [{}, { secret: "wrong", requestedBy: "user_session", authorizedVia: "forged" }]) {
      const response = await f.fetchApi("/auth/exchange", { method: "POST", body: JSON.stringify(body) }); assert.equal(response.status, 401); assert.equal(response.headers.get("set-cookie"), null);
    }
    assert.equal((await f.fetchApi("/learning", { method: "POST", headers: { origin: f.origin, authorization: "Bearer model-lease", "x-raytone-control-identity": "owner" }, body: "{}" })).status, 401);
    assert.equal((await f.fetchApi("/auth/exchange", { method: "POST", headers: { origin: "https://evil.example" }, body: "{}" })).status, 403);
  } finally { await f.close(); }
});

test("authenticated environment refresh reaches only the fixed host probe and keeps ordinary state compatible", async () => {
  const f = await fixture();
  try {
    const reads: unknown[] = [];
    f.host.controller.state = async (id, options) => {
      reads.push({ id, options });
      return { available: true, cwd: f.root, running: false, tools: [], models: [], harnesses: [] };
    };
    const user = await f.login();
    for (const path of ["/state", "/state?refreshHarnesses=1", "/state?refreshHarnesses=arbitrary-command"]) {
      assert.equal((await user.request(path)).status, 200);
    }
    assert.deepEqual(reads, [
      { id: undefined, options: { refreshHarnesses: false } },
      { id: undefined, options: { refreshHarnesses: true } },
      { id: undefined, options: { refreshHarnesses: false } },
    ]);
  } finally { await f.close(); }
});

test("local one-time exchange, CSRF, developer grant/revoke, logout and expiry preserve boundaries", async () => {
  const f = await fixture({ ttl: 60000, entryTtl: 1000 });
  try {
    const expiredEntry = f.auth.issueEntry(f.origin); f.advance(1001);
    assert.equal((await f.fetchApi("/auth/exchange", { method: "POST", body: JSON.stringify({ secret: expiredEntry }) })).status, 401);
    const user = await f.login();
    assert.match(user.response.headers.get("set-cookie")!, /HttpOnly; SameSite=Strict/); assert.doesNotMatch(user.response.headers.get("set-cookie")!, /Secure/);
    assert.equal(user.session.developerScope, false);
    assert.equal((await f.fetchApi("/auth/exchange", { method: "POST", body: JSON.stringify({ secret: user.secret }) })).status, 401);
    assert.equal((await user.request("/learning")).status, 403);
    assert.equal((await user.request("/auth/developer/grant", { method: "POST", headers: { "x-raytonebot-csrf": "wrong" } })).status, 403);
    assert.equal((await user.request("/auth/developer/grant", { method: "POST" })).status, 200);
    const save = await user.request("/learning", { method: "POST", body: JSON.stringify({ action: "settings", revision: 0, enabled: false, reuse: false, dailyLimit: 2, requestedBy: "background", authorizedVia: "forged" }) });
    assert.equal(save.status, 200); const state = await save.json();
    assert.equal(state.lastAuthorization.requestedBy, "user_session"); assert.notEqual(state.lastAuthorization.authorizedVia, "forged"); assert.equal(state.lastAuthorization.scope, "developer");
    assert.equal((await user.request("/auth/developer/revoke", { method: "POST" })).status, 200); assert.equal((await user.request("/learning")).status, 403);
    assert.equal((await user.request("/bots")).status, 200);
    assert.equal((await user.request("/auth/logout", { method: "POST" })).status, 200); assert.equal((await user.request("/auth/session")).status, 401);
    const next = await f.login(); f.advance(60001); const response = await next.request("/bots"); assert.equal(response.status, 401); assert.equal((await response.json()).code, "control_session_expired");
    const log = readFileSync(join(f.auth.root, "authorization.jsonl"), "utf8");
    for (const value of [user.secret!, user.session.csrfToken, user.headers.cookie, next.session.csrfToken]) assert.ok(!log.includes(value));
    assert.match(log, /authorization_accepted/); assert.match(log, /authorization_rejected/);
  } finally { await f.close(); }
});

test("authorization audit failure blocks mutations; RSL provenance is committed atomically with state", async () => {
  const f = await fixture();
  try {
    const user = await f.login(); await user.request("/auth/developer/grant", { method: "POST" });
    const auditFile = join(f.auth.root, "authorization.jsonl"); rmSync(auditFile); mkdirSync(auditFile);
    assert.equal((await user.request("/learning", { method: "POST", body: JSON.stringify({ action: "settings", revision: 0, enabled: true, reuse: true, dailyLimit: 2 }) })).status, 503);
    assert.equal(f.host.controller.learning.state().revision, 0); assert.equal(f.host.controller.learning.state().enabled, false);
    rmSync(auditFile, { recursive: true });
    mkdirSync(join(f.dataDir, "learning/state.json"), { recursive: true });
    assert.equal((await user.request("/learning", { method: "POST", body: JSON.stringify({ action: "settings", revision: 0, enabled: true, reuse: true, dailyLimit: 2 }) })).status, 503);
    assert.equal(f.host.controller.learning.state().revision, 0); assert.equal(f.host.controller.learning.state().lastAuthorization, undefined);
  } finally { await f.close(); }
});

test("cloud identity stays in trusted request context; sessions require it on every request", async () => {
  const f = await fixture({ cloud: true });
  try {
    assert.equal((await f.fetchApi("/routines")).status, 200);
    assert.equal((await f.fetchApi("/bots")).status, 401);
    const user = await f.login(); assert.match(user.response.headers.get("set-cookie")!, /; Secure/);
    assert.equal((await user.request("/bots")).status, 200);
    f.setCloud({ principal: "different-owner", publicOrigin: "https://preview.example" }); assert.equal((await user.request("/bots")).status, 401);
    f.setCloud(undefined);
    assert.equal((await user.request("/bots", { headers: { "x-raytone-control-identity": "cloud-owner" } })).status, 401);
    assert.equal((await f.fetchApi("/routines", { headers: { "x-raytone-control-identity": "cloud-owner" } })).status, 401);
    assert.equal((await f.fetchApi("/auth/exchange", { method: "POST", body: "{}", headers: { "x-raytone-control-identity": "cloud-owner" } })).status, 401);
  } finally { await f.close(); }
});

test("slow JSON and upload bodies cannot commit after their session is revoked", async () => {
  const f = await fixture();
  try {
    for (const [upload, revoke] of [[false, "logout"], [false, "developer/revoke"], [false, "expiry"], [true, "logout"], [true, "expiry"]] as const) {
      const user = await f.login(); await user.request("/auth/developer/grant", { method: "POST" });
      const body = upload ? "upload bytes" : JSON.stringify({ action: "settings", revision: 0, enabled: true, reuse: true, dailyLimit: 2 });
      const response = new Promise<number>((resolve, reject) => {
        const req = httpRequest(`${f.base}${upload ? "/files?scope=assistant&name=demo.txt" : "/learning"}`, { method: "POST", headers: { ...user.headers, "content-length": Buffer.byteLength(body) } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
        req.on("error", reject); req.write(body.slice(0, 1));
        setTimeout(() => {
          if (revoke === "expiry") { f.advance(30 * 60_000 + 1); req.end(body.slice(1)); }
          else void user.request(`/auth/${revoke}`, { method: "POST" }).then(() => req.end(body.slice(1))).catch(reject);
        }, 30);
      });
      // Revocation ends an already-open response; the body may then finish, but cannot commit.
      assert.equal(await response, revoke === "developer/revoke" ? 403 : 401);
      await new Promise(resolve => setTimeout(resolve, 30));
      assert.equal(f.host.controller.learning.state().revision, 0);
      assert.ok(!readdirSync(f.root).includes("uploads"));
    }
  } finally { await f.close(); }
});

test("official installations require user CSRF, fixed input, and block new runtime work until completion", async () => {
  let calls = 0, finish!: () => void;
  const f = await fixture({ installationBackend: () => ({ plans: [{ id:"dsh",packageName:"@deepseek-ai/dsh",version:"0.2.1-rc.2",command:"dsh",sourceUrl:"https://github.com/deepseek-ai/deepseek-harness" }],
    run: async (_id, signal, progress) => { calls++; progress("downloading"); await new Promise<void>(resolve => { finish=resolve; signal.addEventListener("abort",resolve as () => void,{once:true}); }); } }) });
  try {
    const body = JSON.stringify({engineId:"dsh",requestId:crypto.randomUUID()});
    assert.equal((await f.fetchApi("/agent-installations",{method:"POST",body})).status,401);
    const user = await f.login();
    const post = (value=body, headers={}) => user.request("/agent-installations",{method:"POST",body:value,headers});
    assert.equal((await post(body,{"x-raytonebot-csrf":"wrong"})).status,403);
    assert.equal((await post(body,{origin:"https://evil.example"})).status,403);
    for (const extra of [{command:"sh"},{version:"latest"},{url:"https://evil.example"}]) assert.equal((await post(JSON.stringify({...JSON.parse(body),...extra}))).status,400);
    assert.equal((await post(JSON.stringify({engineId:"unknown",requestId:crypto.randomUUID()}))).status,400);
    assert.equal(calls,0);
    assert.equal((await post()).status,202);
    assert.equal((await post()).status,202);
    assert.equal(calls,1);
    assert.equal((await post(JSON.stringify({engineId:"dsh",requestId:crypto.randomUUID()}))).status,409);
    assert.equal((await (await user.request("/health")).json()).activeInstalls,1);
    assert.equal((await user.request("/prompt",{method:"POST",body:JSON.stringify({prompt:"must not start",conversationId:"installation-test"})})).status,409);
    f.host.controller.state = async () => ({available:true,cwd:f.root,running:false,tools:[],models:[],harnesses:[]});
    finish();
    for(let i=0;i<100;i++) {
      const view=await (await user.request("/agent-installations")).json();
      if(view.job.status === "succeeded") break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal((await (await user.request("/agent-installations")).json()).job.status,"succeeded");
    assert.equal((await (await user.request("/health")).json()).activeInstalls,0);
  } finally { await f.close(); }
});

test("local sessions slide TTL and refresh expiry headers and cookies while cloud sessions keep fixed TTL", async () => {
  const local = await fixture({ ttl: 60_000 });
  try {
    const user = await local.login();
    const initialExpires = Number(user.response.headers.get("x-raytonebot-session-expires"));
    assert.equal(initialExpires, user.session.expiresAt);
    assert.match(user.response.headers.get("set-cookie")!, /Max-Age=60\b/);

    local.advance(40_000);
    const active = await user.request("/bots");
    assert.equal(active.status, 200);
    const extendedExpires = Number(active.headers.get("x-raytonebot-session-expires"));
    assert.equal(extendedExpires, initialExpires + 40_000);
    assert.match(active.headers.get("set-cookie")!, /Max-Age=60\b/);

    // Same timestamp does not emit a redundant Set-Cookie header.
    const sameTick = await user.request("/bots");
    assert.equal(sameTick.status, 200);
    assert.equal(Number(sameTick.headers.get("x-raytonebot-session-expires")), extendedExpires);
    assert.equal(sameTick.headers.get("set-cookie"), null);

    // Still alive past original 60_000ms TTL because activity slid the deadline.
    local.advance(30_000);
    const sessionRes = await user.request("/auth/session");
    assert.equal(sessionRes.status, 200);
    assert.equal(Number(sessionRes.headers.get("x-raytonebot-session-expires")), extendedExpires + 30_000);
    assert.match(sessionRes.headers.get("set-cookie")!, /Max-Age=60\b/);
    const sessionBody = await sessionRes.json();
    assert.equal(sessionBody.expiresAt, extendedExpires + 30_000);

    // Developer grant and revoke also refresh Set-Cookie and x-raytonebot-session-expires.
    local.advance(10_000);
    const grantRes = await user.request("/auth/developer/grant", { method: "POST" });
    assert.equal(grantRes.status, 200);
    assert.equal(Number(grantRes.headers.get("x-raytonebot-session-expires")), extendedExpires + 40_000);
    assert.match(grantRes.headers.get("set-cookie")!, /Max-Age=60\b/);
    assert.equal((await grantRes.json()).expiresAt, extendedExpires + 40_000);

    local.advance(10_000);
    const revokeRes = await user.request("/auth/developer/revoke", { method: "POST" });
    assert.equal(revokeRes.status, 200);
    assert.equal(Number(revokeRes.headers.get("x-raytonebot-session-expires")), extendedExpires + 50_000);
    assert.match(revokeRes.headers.get("set-cookie")!, /Max-Age=60\b/);
    assert.equal((await revokeRes.json()).expiresAt, extendedExpires + 50_000);

    // Idle past full TTL expires the session.
    local.advance(60_001);
    const expiredRes = await user.request("/bots");
    assert.equal(expiredRes.status, 401);
    assert.equal((await expiredRes.json()).code, "control_session_expired");
  } finally { await local.close(); }

  // Real-timer check: sliding renewal reschedules expiryTimer so timer does not fire at original TTL.
  const timedRoot = mkdtempSync(join(tmpdir(), "rtb-control-timer-"));
  const timedAuth = createControlPlaneAuth({ dataDir: join(timedRoot, "data"), sessionTtlMs: 140 });
  const timedServer = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/__agentcanvas/pi/auth/exchange") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(timedAuth.exchange(req, res, timedAuth.issueEntry(`http://127.0.0.1:${(timedServer.address() as { port: number }).port}`))));
      return;
    }
    if (url.pathname === "/__agentcanvas/pi/ping") {
      timedAuth.authorize(req, res);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404; res.end();
  });
  await new Promise<void>(resolve => timedServer.listen(0, "127.0.0.1", resolve));
  try {
    const origin = `http://127.0.0.1:${(timedServer.address() as { port: number }).port}`;
    const ex = await fetch(`${origin}/__agentcanvas/pi/auth/exchange`, { method: "POST", headers: { origin } });
    const cookie = ex.headers.get("set-cookie")!.split(";")[0];
    await new Promise(resolve => setTimeout(resolve, 90));
    const ping = await fetch(`${origin}/__agentcanvas/pi/ping`, { headers: { origin, cookie } });
    assert.equal(ping.status, 200);
    await new Promise(resolve => setTimeout(resolve, 80)); // 170ms total > initial 140ms TTL
    const stillAlive = await fetch(`${origin}/__agentcanvas/pi/ping`, { headers: { origin, cookie } });
    assert.equal(stillAlive.status, 200);
  } finally {
    timedAuth.dispose();
    timedServer.closeAllConnections();
    await new Promise<void>(resolve => timedServer.close(() => resolve()));
    rmSync(timedRoot, { recursive: true, force: true });
  }

  const cloud = await fixture({ ttl: 60_000, cloud: true });
  try {
    const user = await cloud.login();
    const initialExpires = user.session.expiresAt;
    cloud.advance(40_000);
    const active = await user.request("/bots");
    assert.equal(active.status, 200);
    assert.equal(active.headers.get("x-raytonebot-session-expires"), null);
    assert.equal(active.headers.get("set-cookie"), null);
    assert.equal((await (await user.request("/auth/session")).json()).expiresAt, initialExpires);

    cloud.advance(20_001);
    const expiredRes = await user.request("/bots");
    assert.equal(expiredRes.status, 401);
    assert.equal((await expiredRes.json()).code, "control_session_expired");
  } finally { await cloud.close(); }
});

test("natural expiry keeps active user streams open while closing developer streams and blocking new requests; logout and revoke close all matching streams", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-control-stream-"));
  const streams = new Map<string, { res: import("node:http").ServerResponse; ended: boolean }>();
  const auth = createControlPlaneAuth({ dataDir: join(root, "data"), sessionTtlMs: 120 });
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
      if (url.pathname === "/__agentcanvas/pi/auth/exchange") {
        let raw = "";
        req.on("data", c => { raw += c; });
        req.on("end", () => {
          const secret = JSON.parse(raw || "{}").secret;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(auth.exchange(req, res, secret)));
        });
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/auth/developer/grant") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(auth.changeDeveloper(req, true, res)));
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/auth/developer/revoke") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(auth.changeDeveloper(req, false, res)));
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/auth/logout") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(auth.logout(req, res)));
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/stream-user") {
        auth.authorize(req, res, false);
        res.statusCode = 200;
        res.setHeader("content-type", "application/x-ndjson");
        res.flushHeaders();
        res.write("chunk1\n");
        const entry = { res, ended: false };
        res.on("close", () => { entry.ended = true; });
        streams.set("user", entry);
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/stream-dev") {
        auth.authorize(req, res, true);
        res.statusCode = 200;
        res.setHeader("content-type", "application/x-ndjson");
        res.flushHeaders();
        res.write("dev1\n");
        const entry = { res, ended: false };
        res.on("close", () => { entry.ended = true; });
        streams.set("dev", entry);
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/slow-mutation") {
        auth.authorize(req, res, false);
        // Uncommitted response (!res.headersSent) waiting on body.
        req.on("data", () => {});
        return;
      }
      if (url.pathname === "/__agentcanvas/pi/ping") {
        auth.authorize(req, res, false);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.statusCode = 404; res.end();
    } catch (err: any) {
      if (!res.headersSent) {
        res.statusCode = err?.status ?? 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ code: err?.code ?? "error" }));
      }
    }
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`, base = `${origin}/__agentcanvas/pi`;
  const login = async () => {
    const secret = auth.issueEntry(origin);
    const ex = await fetch(`${base}/auth/exchange`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ secret }) });
    const body = await ex.json();
    const headers = { origin, cookie: ex.headers.get("set-cookie")!.split(";")[0], "x-raytonebot-csrf": body.csrfToken, "content-type": "application/json" };
    await fetch(`${base}/auth/developer/grant`, { method: "POST", headers });
    return headers;
  };
  try {
    // 1. Natural expiry: user stream stays open, dev stream closes, uncommitted slow mutation gets 401, new request gets 401.
    const h1 = await login();
    const userStream = await fetch(`${base}/stream-user`, { headers: h1 });
    assert.equal(userStream.status, 200);
    const devStream = await fetch(`${base}/stream-dev`, { headers: h1 });
    assert.equal(devStream.status, 200);
    const uncommittedPromise = new Promise<number>((resolve, reject) => {
      const req = httpRequest(`${base}/slow-mutation`, { method: "POST", headers: { ...h1, "content-length": 10 } }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); });
      req.on("error", reject);
      req.write("a");
    });
    // Wait for natural expiryTimer (~120ms).
    await new Promise(resolve => setTimeout(resolve, 180));
    assert.equal(await uncommittedPromise, 401);
    assert.equal(streams.get("dev")!.res.writableEnded, true);
    await devStream.text();
    assert.equal(streams.get("user")!.res.writableEnded, false);
    assert.equal((await fetch(`${base}/ping`, { headers: h1 })).status, 401);
    streams.get("user")!.res.write("chunk2\n");
    streams.get("user")!.res.end();
    assert.equal(await userStream.text(), "chunk1\nchunk2\n");

    // 2. Explicit developer/revoke immediately closes active developer stream while keeping user stream open.
    const h2 = await login();
    const userStream2 = await fetch(`${base}/stream-user`, { headers: h2 });
    const devStream2 = await fetch(`${base}/stream-dev`, { headers: h2 });
    assert.equal((await fetch(`${base}/auth/developer/revoke`, { method: "POST", headers: h2 })).status, 200);
    assert.equal(streams.get("dev")!.res.writableEnded, true);
    await devStream2.text();
    assert.equal(streams.get("user")!.res.writableEnded, false);

    // 3. Explicit logout immediately closes active user stream too.
    assert.equal((await fetch(`${base}/auth/logout`, { method: "POST", headers: h2 })).status, 200);
    assert.equal(streams.get("user")!.res.writableEnded, true);
    await userStream2.text();
  } finally {
    auth.dispose();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("audit log classifies memories, approvals, and steer routes accurately instead of unknown", async () => {
  const f = await fixture();
  try {
    const user = await f.login();
    await user.request("/memories");
    await user.request("/approvals/clear", { method: "POST", body: "{}" });
    await user.request("/steer", { method: "POST", body: "{}" });
    const entries = readFileSync(join(f.auth.root, "authorization.jsonl"), "utf8")
      .trim().split("\n").map(line => JSON.parse(line) as { route: string; reason: string });
    for (const expected of ["memories", "approvals", "steer"]) {
      assert.ok(entries.some(e => e.route === expected && e.reason === "session_valid"), `expected route ${expected}`);
    }
    assert.equal(entries.filter(e => e.route === "unknown").length, 0);
  } finally { await f.close(); }
});

test("trustedEntryAvailable reflects cloud vs local mode on receipts and ControlAuthError responses", async () => {
  const local = await fixture();
  try {
    const unauthSession = await local.fetchApi("/auth/session");
    assert.equal(unauthSession.status, 401);
    assert.equal((await unauthSession.json()).trustedEntryAvailable, false);
    const badExchange = await local.fetchApi("/auth/exchange", { method: "POST", body: JSON.stringify({ secret: "wrong" }) });
    assert.equal(badExchange.status, 401);
    assert.equal((await badExchange.json()).trustedEntryAvailable, false);

    const user = await local.login();
    assert.equal(user.session.trustedEntryAvailable, false);
    assert.equal((await (await user.request("/auth/session")).json()).trustedEntryAvailable, false);
    const forbidden = await user.request("/learning");
    assert.equal(forbidden.status, 403);
    assert.equal((await forbidden.json()).trustedEntryAvailable, false);
    assert.equal((await (await user.request("/auth/developer/grant", { method: "POST" })).json()).trustedEntryAvailable, false);
    assert.equal((await (await user.request("/auth/developer/revoke", { method: "POST" })).json()).trustedEntryAvailable, false);
  } finally { await local.close(); }

  const cloud = await fixture({ cloud: true });
  try {
    const unauthSession = await cloud.fetchApi("/auth/session");
    assert.equal(unauthSession.status, 401);
    assert.equal((await unauthSession.json()).trustedEntryAvailable, true);
    const unauthBots = await cloud.fetchApi("/bots");
    assert.equal(unauthBots.status, 401);
    assert.equal((await unauthBots.json()).trustedEntryAvailable, true);

    const user = await cloud.login();
    assert.equal(user.session.trustedEntryAvailable, true);
    assert.equal((await (await user.request("/auth/session")).json()).trustedEntryAvailable, true);
    assert.equal((await (await user.request("/auth/developer/grant", { method: "POST" })).json()).trustedEntryAvailable, true);
    assert.equal((await (await user.request("/auth/developer/revoke", { method: "POST" })).json()).trustedEntryAvailable, true);

    cloud.setCloud(undefined);
    const withoutCloud = await cloud.fetchApi("/auth/session");
    assert.equal(withoutCloud.status, 401);
    assert.equal((await withoutCloud.json()).trustedEntryAvailable, false);
  } finally { await cloud.close(); }
});

test("hasDeveloperScope is read-only/non-auditing and GET /conversations emits no false authorization_rejected records", async () => {
  const f = await fixture({ ttl: 60_000 });
  try {
    const user = await f.login();
    const res = await user.request("/conversations");
    assert.equal(res.status, 200);
    const readEntries = () => readFileSync(join(f.auth.root, "authorization.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { decision: string; reason: string; route: string; scope: string });
    assert.equal(readEntries().filter(e => e.decision === "authorization_rejected").length, 0);

    // Direct read-only checks on missing/invalid/expired/wrong-origin/non-developer requests emit no audit logs and do not slide TTL.
    const beforeCount = readEntries().length;
    const req = (headers: Record<string, string>, method = "GET") => ({ method, url: "/__agentcanvas/pi/conversations", headers, socket: { remoteAddress: "127.0.0.1" } }) as unknown as IncomingMessage;
    const hostHeader = new URL(f.origin).host;
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader })), false);
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader, cookie: user.headers.cookie })), false);
    assert.equal(readEntries().length, beforeCount);

    await user.request("/auth/developer/grant", { method: "POST" });
    const afterGrantCount = readEntries().length;
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader, cookie: user.headers.cookie })), true);
    assert.equal(f.auth.hasDeveloperScope(req({ host: "127.0.0.1:9999", cookie: user.headers.cookie })), false);
    // Read-only mismatch must not evict the live session.
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader, cookie: user.headers.cookie })), true);
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader, cookie: user.headers.cookie }, "POST")), false);
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader, cookie: user.headers.cookie, "x-raytonebot-csrf": user.session.csrfToken }, "POST")), true);
    assert.equal(readEntries().length, afterGrantCount);

    // Expiry makes hasDeveloperScope return false without auditing.
    f.advance(60_001);
    assert.equal(f.auth.hasDeveloperScope(req({ host: hostHeader, cookie: user.headers.cookie })), false);
    assert.equal(readEntries().length, afterGrantCount);
  } finally { await f.close(); }
});

test("needsDeveloper avoids duplicate authorize calls and duplicate response registrations", async () => {
  const f = await fixture();
  try {
    const user = await f.login();
    const readEntries = () => readFileSync(join(f.auth.root, "authorization.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as { decision: string; reason: string; route: string; scope: string });

    // Without developer scope, observer-targeted URLs reject cleanly once (no bogus user acceptance).
    const beforeReject = readEntries().length;
    const rejected = await user.request("/state?conversationId=observer:demo");
    assert.equal(rejected.status, 403);
    const rejectedDelta = readEntries().slice(beforeReject);
    assert.equal(rejectedDelta.length, 1);
    assert.equal(rejectedDelta[0].decision, "authorization_rejected");
    assert.equal(rejectedDelta[0].reason, "control_developer_required");

    await user.request("/auth/developer/grant", { method: "POST" });

    // With developer scope, observer-targeted URL authorizes exactly once with developer scope.
    const beforeState = readEntries().length;
    const okState = await user.request("/state?conversationId=observer:demo");
    assert.equal(okState.status, 200);
    const stateDelta = readEntries().slice(beforeState);
    assert.equal(stateDelta.length, 1);
    assert.equal(stateDelta[0].decision, "authorization_accepted");
    assert.equal(stateDelta[0].scope, "developer");

    // Upgrading an already-authorized ServerResponse to developer scope deduplicates session.responses and close listeners.
    const hostHeader = new URL(f.origin).host;
    const fakeReq = { method: "POST", url: "/__agentcanvas/pi/prompt", headers: { host: hostHeader, cookie: user.headers.cookie, "x-raytonebot-csrf": user.session.csrfToken }, socket: { remoteAddress: "127.0.0.1" } } as unknown as IncomingMessage;
    const closeListeners: Array<() => void> = [];
    const ended: string[] = [];
    const fakeResObj = {
      headersSent: false,
      statusCode: 200,
      setHeader() {},
      once(event: string, listener: () => void) { if (event === "close") closeListeners.push(listener); },
      end(body = "") { fakeResObj.headersSent = true; ended.push(String(body)); },
    };
    const fakeRes = fakeResObj as unknown as import("node:http").ServerResponse;

    const userAuth = f.auth.authorize(fakeReq, fakeRes, false);
    const devAuth = f.auth.authorize(fakeReq, fakeRes, true);
    assert.equal(userAuth.scope, "user");
    assert.equal(devAuth.scope, "developer");
    assert.equal(closeListeners.length, 1, "upgrading a response must not register duplicate close listeners");

    // Revoking developer scope closes the upgraded response exactly once with 403.
    await user.request("/auth/developer/revoke", { method: "POST" });
    assert.equal(ended.length, 1);
    assert.equal(fakeRes.statusCode, 403);
    assert.equal(JSON.parse(ended[0]).code, "control_developer_required");
  } finally { await f.close(); }
});
