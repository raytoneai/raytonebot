import assert from "node:assert/strict";
import { test } from "node:test";
import { consumeControlPlaneEntry, ControlPlaneSession, CONTROL_CSRF_HEADER } from "./controlPlaneSession.ts";

const receipt = (developerScope = false) => ({ authenticated: true, csrfToken: "test-csrf", expiresAt: Date.now() + 60_000, developerScope });

test("one-time fragment is removed from the current history entry before exchange", async () => {
  const order: string[] = [];
  const secret = consumeControlPlaneEntry({ href: "http://127.0.0.1:5188/?lang=zh#control-plane=test-once&tab=settings" }, {
    state: { keep: true }, replaceState(state, _, url) { assert.deepEqual(state, { keep: true }); order.push(String(url)); },
  });
  const session = new ControlPlaneSession(async (url, init) => {
    assert.equal(order[0], "/?lang=zh#tab=settings");
    assert.equal(url, "/__agentcanvas/pi/auth/exchange");
    assert.deepEqual(JSON.parse(String(init?.body)), { secret: "test-once" });
    assert.equal(init?.credentials, "same-origin");
    return Response.json(receipt());
  });
  await session.initialize(secret);
  assert.equal(session.getSnapshot().authenticated, true);
  assert.equal(session.getSnapshot().developerScope, false);
  assert.equal(JSON.stringify(session.getSnapshot()).includes("test-csrf"), false);
  assert.equal(JSON.stringify(session.getSnapshot()).includes("test-once"), false);
});

test("password login's empty fragment explicitly exchanges the trusted cloud cookie", async () => {
  let cleared = false;
  const entry = consumeControlPlaneEntry({ href: "https://test.example/#control-plane=" }, {
    state: null, replaceState(_state, _title, url) { assert.equal(url, "/"); cleared = true; },
  });
  assert.equal(entry, "");
  const session = new ControlPlaneSession(async (url, init) => {
    assert.equal(cleared, true);
    assert.equal(url, "/__agentcanvas/pi/auth/exchange");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(String(init?.body)), { secret: "" });
    return Response.json(receipt());
  });
  await session.initialize(entry);
  assert.equal(session.getSnapshot().authenticated, true);
  assert.equal(session.getSnapshot().developerScope, false);
});

test("requests wait for startup exchange and attach cookie and write CSRF without replay", async () => {
  let finish!: (response: Response) => void;
  const calls: { url: string; init?: RequestInit }[] = [];
  const session = new ControlPlaneSession(async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length === 1) return new Promise<Response>(resolve => { finish = resolve; });
    return Response.json({ ok: true });
  });
  const startup = session.initialize("test-entry");
  const write = session.request("/__agentcanvas/pi/config", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  await Promise.resolve();
  assert.equal(calls.length, 1);
  finish(Response.json(receipt()));
  await Promise.all([startup, write]);
  assert.equal(calls.length, 2);
  assert.equal(new Headers(calls[1].init?.headers).get(CONTROL_CSRF_HEADER), "test-csrf");
  assert.equal(new Headers(calls[1].init?.headers).get("content-type"), "application/json");
  assert.equal(calls[1].init?.credentials, "same-origin");
  await session.request("/__agentcanvas/pi/files/download?path=test");
  assert.equal(new Headers(calls[2].init?.headers).has(CONTROL_CSRF_HEADER), false);
});

test("anonymous initialization does not exchange or issue credentials and blocks later calls", async () => {
  const calls: string[] = [];
  const session = new ControlPlaneSession(async url => {
    calls.push(String(url));
    return Response.json({ code: "control_auth_required" }, { status: 401 });
  });
  await session.initialize();
  const result = await session.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(result.status, 401);
  assert.deepEqual(calls, ["/__agentcanvas/pi/auth/session"]);
});

test("expired authentication keeps active user streams open, aborts developer views/streams, prevents writes and never exchanges automatically", async () => {
  const calls: string[] = [];
  let userStreamSignal: AbortSignal | undefined;
  let devStreamSignal: AbortSignal | undefined;
  const session = new ControlPlaneSession(async (url, init) => {
    calls.push(String(url));
    if (calls.length === 1) return Response.json(receipt(true));
    if (String(url).endsWith("/conversations/c1/live")) { userStreamSignal = init?.signal ?? undefined; return new Response("event"); }
    if (String(url).endsWith("/conversations/observer:run/live")) { devStreamSignal = init?.signal ?? undefined; return new Response("dev"); }
    return Response.json({ code: "control_session_expired" }, { status: 401 });
  });
  await session.initialize();
  const epochBefore = session.getSnapshot().epoch;
  await session.request("/__agentcanvas/pi/conversations/c1/live");
  await session.request("/__agentcanvas/pi/conversations/observer:run/live");
  await session.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(userStreamSignal?.aborted, false);
  assert.equal(devStreamSignal?.aborted, true);
  assert.equal(session.getSnapshot().epoch, epochBefore, "natural expiry preserves epoch and active user streams even when developerScope was active");
  assert.equal(session.getSnapshot().authenticated, false);
  assert.equal(session.getSnapshot().developerScope, false);
  assert.equal(session.getSnapshot().code, "control_session_expired");
  const result = await session.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(result.status, 401);
  assert.equal(calls.length, 4);

  // User-only session expiry does not bump epoch or abort active user streams, while blocking new writes.
  const userOnly = new ControlPlaneSession(async (url, init) => {
    if (String(url).endsWith("/session")) return Response.json(receipt(false));
    if (String(url).endsWith("/live")) { userStreamSignal = init?.signal ?? undefined; return new Response("event"); }
    return Response.json({ code: "control_session_expired" }, { status: 401 });
  });
  await userOnly.initialize();
  const userEpoch = userOnly.getSnapshot().epoch;
  await userOnly.request("/__agentcanvas/pi/live");
  await userOnly.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(userStreamSignal?.aborted, false);
  assert.equal(userOnly.getSnapshot().epoch, userEpoch);
  assert.equal(userOnly.getSnapshot().authenticated, false);
  assert.equal((await userOnly.request("/__agentcanvas/pi/config", { method: "POST" })).status, 401);
});

test("sliding x-raytonebot-session-expires header extends expiry and reschedules timer without notifying listeners or remounting", async () => {
  const initialExpiry = Date.now() + 80;
  const extendedExpiry = Date.now() + 300;
  let calls = 0;
  const session = new ControlPlaneSession(async () => {
    calls++;
    if (calls === 1) return Response.json({ authenticated: true, csrfToken: "test-csrf", expiresAt: initialExpiry, developerScope: false });
    return Response.json({ ok: true }, { headers: { "x-raytonebot-session-expires": String(extendedExpiry) } });
  });
  await session.initialize();
  const epochBefore = session.getSnapshot().epoch;
  assert.equal(session.getSnapshot().expiresAt, initialExpiry);
  let notifications = 0;
  const unsubscribe = session.subscribe(() => { notifications++; });
  await session.request("/__agentcanvas/pi/bots");
  unsubscribe();
  assert.equal(notifications, 0, "pure sliding expiresAt updates must not notify subscribers");
  assert.equal(session.getSnapshot().expiresAt, extendedExpiry);
  assert.equal(session.getSnapshot().epoch, epochBefore);
  // Wait past the initial 80ms expiry; rescheduled timer must keep session authenticated.
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(session.getSnapshot().authenticated, true);
  assert.equal(session.getSnapshot().expiresAt, extendedExpiry);
});

test("developer scope requires an explicit action and revoke removes it; logout does not log back in", async () => {
  const calls: string[] = [];
  const session = new ControlPlaneSession(async (url, init) => {
    calls.push(String(url));
    if (calls.length > 1) assert.equal(new Headers(init?.headers).get(CONTROL_CSRF_HEADER), "test-csrf");
    return Response.json(String(url).endsWith("/logout") ? { ok: true } : receipt(String(url).endsWith("/grant")));
  });
  await session.initialize();
  assert.equal(session.getSnapshot().developerScope, false);
  await session.changeDeveloperScope(true);
  assert.equal(session.getSnapshot().developerScope, true);
  await session.changeDeveloperScope(false);
  assert.equal(session.getSnapshot().developerScope, false);
  await session.logout();
  assert.equal(session.getSnapshot().authenticated, false);
  await session.request("/__agentcanvas/pi/learning");
  assert.deepEqual(calls.map(url => url.split("/auth")[1]), ["/session", "/developer/grant", "/developer/revoke", "/logout"]);
});

test("uncertain writes are delivered once and no automatic authentication recovery occurs", async () => {
  let calls = 0;
  const session = new ControlPlaneSession(async () => {
    if (++calls === 1) return Response.json(receipt());
    throw new TypeError("receipt lost");
  });
  await session.initialize();
  await assert.rejects(session.request("/__agentcanvas/pi/config", { method: "POST" }), /receipt lost/);
  assert.equal(calls, 2);
});

test("developer rejection keeps user access while CSRF rejection requires fresh authorization", async () => {
  let calls = 0;
  const session = new ControlPlaneSession(async () => {
    calls++;
    if (calls === 1) return Response.json(receipt(true));
    return Response.json({ code: calls === 2 ? "control_developer_required" : "control_csrf_invalid" }, { status: 403 });
  });
  await session.initialize();
  await session.request("/__agentcanvas/pi/learning");
  assert.equal(session.getSnapshot().authenticated, true);
  assert.equal(session.getSnapshot().developerScope, false);
  await session.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(session.getSnapshot().authenticated, false);
  assert.equal(session.getSnapshot().code, "control_csrf_invalid");
  await session.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(calls, 3);
});

test("trusted cloud exchange is explicit after an anonymous page load", async () => {
  const calls: string[] = [];
  const session = new ControlPlaneSession(async (url, init) => {
    calls.push(String(url));
    if (calls.length === 1) return Response.json({ code: "control_auth_required" }, { status: 401 });
    assert.equal(init?.method, "POST");
    assert.equal(init?.body, "{}");
    return Response.json(receipt());
  });
  await session.initialize();
  assert.equal(calls.length, 1);
  await session.authorizeTrustedEntry();
  assert.equal(session.getSnapshot().authenticated, true);
  assert.deepEqual(calls, ["/__agentcanvas/pi/auth/session", "/__agentcanvas/pi/auth/exchange"]);
});

test("a delayed developer grant cannot restore scope after revoke or logout", async () => {
  for (const revoke of [true, false]) {
    let finishGrant!: (response: Response) => void;
    let streamSignal: AbortSignal | null | undefined;
    const session = new ControlPlaneSession(async (url, init) => {
      if (String(url).endsWith("/grant")) return new Promise<Response>(resolve => { finishGrant = resolve; });
      if (String(url).endsWith("/logout")) return Response.json({ authenticated: false });
      if (String(url).endsWith("/revoke")) return Response.json(receipt(false));
      if (String(url).endsWith("/live")) { streamSignal = init?.signal; return new Response("event"); }
      return Response.json(receipt(true));
    });
    await session.initialize();
    await session.request("/__agentcanvas/pi/live");
    const epoch = session.getSnapshot().epoch;
    const grant = session.changeDeveloperScope(true);
    await Promise.resolve();
    if (revoke) await session.changeDeveloperScope(false); else await session.logout();
    assert.equal(session.getSnapshot().developerScope, false);
    assert.ok(session.getSnapshot().epoch > epoch, "scope revocation clears the entire app's cached evidence");
    assert.equal(streamSignal?.aborted, true);
    finishGrant(Response.json(receipt(true)));
    await grant;
    assert.equal(session.getSnapshot().developerScope, false);
    assert.equal(session.getSnapshot().authenticated, revoke);
  }
});

test("a delayed exchange cannot restore authentication after logout", async () => {
  let finishExchange!: (response: Response) => void;
  const session = new ControlPlaneSession(async url => {
    if (String(url).endsWith("/exchange")) return new Promise<Response>(resolve => { finishExchange = resolve; });
    return Response.json(String(url).endsWith("/logout") ? { authenticated: false } : receipt());
  });
  await session.initialize();
  const exchange = session.authorizeTrustedEntry();
  await Promise.resolve();
  await session.logout();
  finishExchange(Response.json(receipt()));
  await exchange;
  assert.equal(session.getSnapshot().authenticated, false);
});

test("trustedEntryAvailable is captured from 200 and 401 responses and preserved across expiry and logout", async () => {
  for (const trustedEntryAvailable of [true, false]) {
    const anonymous = new ControlPlaneSession(async () =>
      Response.json({ error: "auth required", code: "control_auth_required", trustedEntryAvailable }, { status: 401 }),
    );
    await anonymous.initialize();
    assert.equal(anonymous.getSnapshot().authenticated, false);
    assert.equal(anonymous.getSnapshot().trustedEntryAvailable, trustedEntryAvailable);
  }

  let calls = 0;
  const cloudSession = new ControlPlaneSession(async (url) => {
    calls++;
    if (calls === 1) return Response.json({ ...receipt(true), trustedEntryAvailable: true });
    if (String(url).endsWith("/config")) return Response.json({ code: "control_session_expired" }, { status: 401 });
    return Response.json({ ok: true });
  });
  await cloudSession.initialize();
  assert.equal(cloudSession.getSnapshot().trustedEntryAvailable, true);
  await cloudSession.request("/__agentcanvas/pi/config", { method: "POST" });
  assert.equal(cloudSession.getSnapshot().authenticated, false);
  assert.equal(cloudSession.getSnapshot().code, "control_session_expired");
  assert.equal(cloudSession.getSnapshot().trustedEntryAvailable, true);

  let localCalls = 0;
  const localSession = new ControlPlaneSession(async (url) => {
    localCalls++;
    if (localCalls === 1) return Response.json({ ...receipt(false), trustedEntryAvailable: false });
    if (String(url).endsWith("/logout")) return Response.json({ authenticated: false });
    return Response.json({ ok: true });
  });
  await localSession.initialize();
  assert.equal(localSession.getSnapshot().trustedEntryAvailable, false);
  await localSession.logout();
  assert.equal(localSession.getSnapshot().authenticated, false);
  assert.equal(localSession.getSnapshot().trustedEntryAvailable, false);
});

test("changeDeveloperScope handles non-JSON error responses cleanly", async () => {
  const session = new ControlPlaneSession(async (url) => {
    if (String(url).endsWith("/developer/grant")) {
      return new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } });
    }
    return Response.json(receipt(false));
  });
  await session.initialize();
  await assert.rejects(
    session.changeDeveloperScope(true),
    (error: unknown) => error instanceof Error && error.message === "control_auth_required",
  );
  assert.equal(session.getSnapshot().authenticated, true);
  assert.equal(session.getSnapshot().developerScope, false);
});
