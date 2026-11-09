import { authenticatedFetch } from "./controlPlaneTestSupport.ts";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentUXEvent } from "@agent-ux/protocol";

import { createPiRuntimeController, type PiBridgeFactory } from "./piHost.ts";
import { createBrowserService } from "./browser/browserService.ts";
import { createMemoryService } from "./memories.ts";

test("memory delivery survives attachment and engine setup failures but is acknowledged on acceptance", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-memory-delivery-"));
  const memory = createMemoryService();
  memory.add("Always include measurement units.");
  const prompts: string[] = [];
  let failSetup = true;
  let failAfterAcceptance = false;
  const runtime = createPiRuntimeController({ cwd: dataDir, dataDir, memory, bridgeFactory: async () => {
    if (failSetup) throw new Error("Engine setup failed");
    let emit: (event: any) => void = () => {};
    return { subscribe: listener => { emit = listener; return () => {}; },
      prompt: async text => {
        prompts.push(text);
        emit({ type: "message_start", message: { role: "assistant" } });
        if (failAfterAcceptance) throw new Error("Failed after receiving context");
      }, abort: async () => {}, dispose() {}, configure: async () => {}, state: async () => ({ models: [], tools: [] }), newSession: async () => {} };
  } });
  try {
    await runtime.runPrompt({ conversationId: "memory", prompt: "Read", attachments: [{ scope: "assistant", path: "missing.txt" }] }, () => {});
    await runtime.runPrompt({ conversationId: "memory", prompt: "Setup" }, () => {});
    assert.equal(prompts.length, 0);
    failSetup = false;
    await runtime.runPrompt({ conversationId: "memory", prompt: "Valid retry" }, () => {});
    assert.match(prompts[0], /Always include measurement units/);
    await runtime.runPrompt({ conversationId: "memory", prompt: "Continue" }, () => {});
    assert.doesNotMatch(prompts[1], /Memory from RaytoneBot/);
    memory.add("Use metric units.");
    failAfterAcceptance = true;
    await runtime.runPrompt({ conversationId: "memory", prompt: "Receive then fail" }, () => {});
    assert.match(prompts[2], /Use metric units/);
    failAfterAcceptance = false;
    await runtime.runPrompt({ conversationId: "memory", prompt: "Continue after model failure" }, () => {});
    assert.doesNotMatch(prompts[3], /Memory from RaytoneBot/);
  } finally { runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("stopping during engine preflight does not acknowledge undelivered memories", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-memory-stop-"));
  const memory = createMemoryService();
  memory.add("Use metric units.");
  let release!: () => void;
  let entered!: () => void;
  const starting = new Promise<void>(resolve => { entered = resolve; });
  const received: string[] = [];
  let first = true;
  const runtime = createPiRuntimeController({ cwd: dataDir, dataDir, memory, bridgeFactory: async () => ({
    subscribe: () => () => {},
    async prompt(text) {
      if (first) { first = false; entered(); await new Promise<void>(resolve => { release = resolve; }); }
      else received.push(text);
    }, abort: async () => { release(); }, dispose() {}, configure: async () => {},
    state: async () => ({ models: [], tools: [] }), newSession: async () => {},
  }) });
  try {
    const pending = runtime.runPrompt({ conversationId: "memory-stop", requestId: "stopped", prompt: "First" }, () => {});
    await starting;
    await runtime.abort("memory-stop", "stopped"); await pending;
    await runtime.runPrompt({ conversationId: "memory-stop", prompt: "Retry" }, () => {});
    assert.match(received[0], /Use metric units/);
  } finally { runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("only successful Pi compaction refreshes scoped memory on the next turn, even after model failure", async () => {
  for (const [event, refresh] of [
    [{ type: "compaction_end", result: {} }, true],
    [{ type: "compaction_end", result: {}, aborted: true }, false],
    [{ type: "compaction_end", errorMessage: "Could not compact" }, false],
    [{ type: "compaction_end" }, false],
    [{ type: "compaction_start" }, false],
    [{ type: "unknown_event" }, false],
  ] as const) {
    const dataDir = mkdtempSync(join(tmpdir(), "rtb-memory-compact-"));
    const memory = createMemoryService();
    memory.add("Use metric units.", { kind: "group", id: "group" });
    memory.noteFor("other", { botId: "assistant", groupId: "group" })?.delivered();
    const prompts: string[] = [], listeners: ((event: any) => void)[] = [];
    let emit = (_event: any) => {};
    const runtime = createPiRuntimeController({ cwd: dataDir, dataDir, memory, bridgeFactory: async () => ({
      subscribe(listener) { emit = listener; listeners.push(listener); return () => {}; },
      async prompt(text) {
        prompts.push(text);
        emit({ type: "message_start", message: { role: "assistant" } });
        if (prompts.length === 1) {
          emit(event);
          // An acceptance callback from this pre-compaction prompt must not consume the refresh.
          emit({ type: "message_start", message: { role: "assistant" } });
          throw new Error("Model failed after the compaction event");
        }
      },
      abort: async () => {}, dispose() {}, configure: async () => {},
      state: async () => ({ models: [], tools: [] }), newSession: async () => {},
    }) });
    const run = () => runtime.runPrompt({ conversationId: "scoped", prompt: "Continue" }, () => {}, { groupId: "group" });
    try {
      await run(); await run();
      assert.match(prompts[0], /Use metric units/);
      assert.equal(prompts[1].includes("Use metric units"), refresh, JSON.stringify(event));
      assert.equal(memory.noteFor("other", { botId: "assistant", groupId: "group" }), undefined);
      listeners[0]({ type: "compaction_end", result: {} });
      await run();
      assert.doesNotMatch(prompts[2], /Memory from RaytoneBot/, "a stale listener cannot invalidate a later native turn");
    } finally { runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test("a native session reset refreshes every memory context of only that conversation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-memory-reset-"));
  const memory = createMemoryService();
  memory.add("Use metric units.");
  const prompts: string[] = [];
  const runtime = createPiRuntimeController({ cwd: dataDir, dataDir, memory, bridgeFactory: async () => ({
    subscribe: () => () => {}, prompt: async text => { prompts.push(text); },
    abort: async () => {}, dispose() {}, configure: async () => {},
    state: async () => ({ models: [], tools: [] }), newSession: async () => {},
  }) });
  try {
    await runtime.runPrompt({ conversationId: "reset", prompt: "First" }, () => {}, { groupId: "group" });
    memory.noteFor("reset", { botId: "builder" })?.delivered();
    memory.noteFor("other", { botId: "assistant", groupId: "group" })?.delivered();
    await runtime.newSession("reset");
    await runtime.runPrompt({ conversationId: "reset", prompt: "After reset" }, () => {}, { groupId: "group" });
    assert.match(prompts[1], /Use metric units/);
    assert.ok(memory.noteFor("reset", { botId: "builder" }));
    assert.equal(memory.noteFor("other", { botId: "assistant", groupId: "group" }), undefined);
  } finally { runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("a failed native session reset preserves memory delivery receipts", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-memory-reset-error-"));
  const memory = createMemoryService();
  memory.add("Use metric units.");
  const runtime = createPiRuntimeController({ cwd: dataDir, dataDir, memory, bridgeFactory: async () => ({
    subscribe: () => () => {}, prompt: async () => {}, abort: async () => {}, dispose() {}, configure: async () => {},
    state: async () => ({ models: [], tools: [] }), newSession: async () => { throw new Error("Reset failed"); },
  }) });
  try {
    await runtime.runPrompt({ conversationId: "reset", prompt: "First" }, () => {});
    await assert.rejects(runtime.newSession("reset"), /Reset failed/);
    assert.equal(memory.noteFor("reset", { botId: "assistant" }), undefined);
  } finally { runtime.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("split CLI compaction lines refresh the next prompt without adding a UI step", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-cli-memory-"));
  const executable = join(dataDir, "fake-cli");
  const previousClaude = process.env.RAYTONEBOT_CLAUDE_BIN, previousCodex = process.env.RAYTONEBOT_CODEX_BIN;
  writeFileSync(executable, `#!/usr/bin/env node
const fs = require('node:fs');
const codex = process.argv.includes('app-server');
const path = ${JSON.stringify(dataDir)} + (codex ? '/codex-prompts' : '/claude-prompts');
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
require('node:readline').createInterface({input:process.stdin}).on('line', async raw => {
  const m = JSON.parse(raw);
  if (m.method === 'initialize') send({id:m.id,result:{}});
  if (m.method === 'thread/start' || m.method === 'thread/resume') send({id:m.id,result:{thread:{id:'native'}}});
  if (m.method !== 'turn/start' && m.type !== 'user') return;
  const first = !fs.existsSync(path);
  fs.appendFileSync(path, JSON.stringify(codex ? m.params.input[0].text : m.message.content) + '\\n');
  if (!codex) send({type:'system',subtype:'init',session_id:'native'});
  if (first) {
    const boundary = JSON.stringify(codex
      ? {method:'item/completed',params:{threadId:'native',item:{type:'contextCompaction',id:'compact'}}}
      : {type:'system',subtype:'compact_boundary',compact_metadata:{trigger:'auto',pre_tokens:120000}}) + '\\n';
    process.stdout.write(boundary.slice(0,17));
    await new Promise(resolve => setTimeout(resolve,5));
    process.stdout.write(boundary.slice(17));
  }
  if (codex) {
    send({id:'turn',result:{turn:{id:'turn'}}});
    send({method:'turn/completed',params:{threadId:'native',turn:{status:first?'failed':'completed',error:{message:'Model failed'}}}});
  } else {
    send({type:'assistant',session_id:'native',uuid:'message',message:{id:'message',content:[{type:'text',text:'Reply'}]}});
    send({type:'result',subtype:first?'error_during_execution':'success',is_error:first,errors:first?['Model failed']:[],session_id:'native'});
  }
});
`);
  chmodSync(executable, 0o700);
  process.env.RAYTONEBOT_CLAUDE_BIN = process.env.RAYTONEBOT_CODEX_BIN = executable;
  const memory = createMemoryService();
  memory.add("Use metric units.");
  const runtime = createPiRuntimeController({ cwd: dataDir, dataDir, memory });
  try {
    for (const agentPreset of ["planner", "builder"] as const) {
      const events: AgentUXEvent[] = [];
      for (let i = 0; i < 3; i++) await runtime.runPrompt({ conversationId: agentPreset, agentPreset, prompt: "Continue",
        claudeCodeModelSource: "local-login", codexModelSource: "local-login" }, event => events.push(event), { signal: AbortSignal.timeout(10000) });
      const prompts = readFileSync(join(dataDir, agentPreset === "planner" ? "claude-prompts" : "codex-prompts"), "utf8").trim().split("\n").map(line => JSON.parse(line));
      assert.equal(prompts.length, 3);
      assert.match(prompts[0], /Use metric units/);
      assert.match(prompts[1], /Use metric units/);
      assert.doesNotMatch(prompts[2], /Memory from RaytoneBot/);
      assert.equal(events.some(event => JSON.stringify(event).includes("compaction")), false);
    }
  } finally {
    runtime.dispose();
    if (previousClaude === undefined) delete process.env.RAYTONEBOT_CLAUDE_BIN; else process.env.RAYTONEBOT_CLAUDE_BIN = previousClaude;
    if (previousCodex === undefined) delete process.env.RAYTONEBOT_CODEX_BIN; else process.env.RAYTONEBOT_CODEX_BIN = previousCodex;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("each model turn receives fresh account context without persisting it as the user's message", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-account-context-"));
  writeFileSync(join(dataDir, "browser.json"), JSON.stringify({ loggedIn: ["https://accounts.google.com"] }));
  const browser = createBrowserService({ dataDir, executable: "/unused-test-chrome" });
  const prompts: string[] = [];
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, browser, bridgeFactory: async () => {
    return {
      subscribe: () => () => undefined,
      prompt: async text => { prompts.push(text); },
      abort: async () => undefined, dispose() {}, configure: async () => undefined,
      state: async () => ({ models: [], tools: [] }) as never, newSession: async () => undefined,
    };
  } });
  try {
    await controller.runPrompt({ conversationId: "accounts", requestId: "first", prompt: "What accounts can you use?" }, () => {});
    assert.match(prompts[0], /Browser accounts now/);
    assert.match(prompts[0], /"unverified":\["google.com"\]/);
    assert.ok(Buffer.byteLength(prompts[0].split("\n\n[Language note:")[0]) < 650);
    assert.ok(!JSON.stringify(controller.getConversation("accounts")?.events).includes("Browser accounts now"));
    await browser.clearLogins();
    await controller.runPrompt({ conversationId: "accounts", requestId: "second", prompt: "Check again" }, () => {});
    assert.match(prompts[1], /"unverified":\[\]/);
    assert.ok(!prompts[1].includes('"google.com"'));
    assert.equal(browser.view().running, false, "prompt context never launches Chrome");
  } finally {
    controller.dispose();
    await browser.stop();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/** A Pi session that runs until released, aborted, or (optionally) answered on a write approval. */
function fakeBridges() {
  const release = new Map<string, () => void>();
  const aborted: string[] = [];
  const factory: PiBridgeFactory = async ({ approvalGate, sessionDir }) => {
    const id = decodeURIComponent(sessionDir!.split("/").pop()!);
    let stop: (() => void) | undefined;
    return {
      subscribe: () => () => undefined,
      async prompt(text) {
        if (text.split("\n\n[Conversation context from RaytoneBot:")[0] === "write") await approvalGate.wait(`call-${id}`, "write", { path: "notes.md" });
        await new Promise<void>((resolve) => {
          release.set(id, resolve);
          stop = resolve;
        });
      },
      async abort() {
        aborted.push(id);
        stop?.();
      },
      dispose: () => undefined,
      configure: async () => undefined,
      state: async () => ({ models: [], tools: [] }) as never,
      newSession: async () => undefined,
    };
  };
  return { factory, release, aborted };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

test("HTTP conversation validation and active-run conflicts keep their client error status", async (t) => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const root = mkdtempSync(join(tmpdir(), "rtb-conversation-status-"));
  const { factory, release } = fakeBridges();
  const host = createPiHttpHost({ cwd: root, dataDir: join(root, "data"), bridgeFactory: factory, browser: false, routineClock: false });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi`;
  const authFetch = await authenticatedFetch(host, base);
  const post = (path: string, body: unknown) => authFetch(`${base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  let pending: Promise<void> | undefined;
  let groupPending: Promise<void> | undefined;
  try {
    for (const members of [[], ["missing-bot"], ["assistant", "assistant"], ["builder"]]) {
      await t.test(`invalid group roster ${JSON.stringify(members)} returns 400 without creating history`, async () => {
        const response = await post("/group/members", { conversationId: "invalid", members, hostId: "assistant" });
        assert.equal(response.status, 400, await response.text());
        assert.equal(host.controller.getConversation("invalid"), undefined);
      });
    }
    const created = await post("/group/members", { conversationId: "new-room", members: ["assistant"], hostId: "assistant" });
    assert.equal(created.status, 200, "a valid roster can still create a conversation");
    pending = host.controller.runPrompt({ conversationId: "busy", requestId: "running", prompt: "wait" }, () => {});
    await tick();
    for (const path of ["/config", "/session/new", "/group/members"]) {
      await t.test(`${path} returns 409 without interrupting the active run`, async () => {
        const response = await post(path, { conversationId: "busy", members: ["assistant"] });
        assert.equal(response.status, 409, await response.text());
        assert.equal(host.controller.getConversation("busy")?.activeRunId, "running");
      });
    }
    await t.test("an active group also rejects reset with 409", async () => {
      host.controller.setGroupMembers("group", ["assistant"], undefined, "assistant");
      groupPending = host.controller.runPrompt({ conversationId: "group", requestId: "group-running", prompt: "@Raer wait" }, () => {});
      await tick();
      const response = await post("/session/new", { conversationId: "group" });
      assert.equal(response.status, 409, await response.text());
      assert.equal(host.controller.getConversation("group")?.activeRunId, "group-running");
    });
  } finally {
    await host.controller.abort("group", "group-running");
    for (const done of release.values()) done();
    await Promise.all([pending, groupPending]);
    host.dispose(); server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP stop identities reject old or malformed requests without stopping the current run", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-stop-identity-"));
  const { factory, release, aborted } = fakeBridges();
  const host = createPiHttpHost({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi/abort`;
  const authFetch = await authenticatedFetch(host, url);
  const stop = (body: unknown) => authFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const first = host.controller.runPrompt({ conversationId: "a", requestId: "first", prompt: "wait" }, () => {});
    await tick(); release.get("a")!(); await first;
    const second = host.controller.runPrompt({ conversationId: "a", requestId: "second", prompt: "wait" }, () => {});
    const other = host.controller.runPrompt({ conversationId: "b", requestId: "other", prompt: "wait" }, () => {});
    await tick();
    const listed = await (await authFetch(url.replace("/abort", "/conversations"))).json();
    const detail = await (await authFetch(url.replace("/abort", "/conversations/a"))).json();
    assert.equal(listed.conversations.find((entry: { id: string }) => entry.id === "a").activeRunId, "second");
    assert.equal(detail.activeRunId, "second");
    assert.equal((await stop({ conversationId: "a", runId: "first" })).status, 409);
    for (const body of [{ conversationId: "a", runId: "" }, { conversationId: "a", runId: " " }, { conversationId: "a", runId: 42 }, { runId: "second" }, { conversationId: "" }, { conversationId: " " }])
      assert.equal((await stop(body)).status, 400);
    assert.deepEqual(aborted, []);
    assert.equal(host.controller.health().activeRuns, 2);
    const steer = (body: unknown) => authFetch(url.replace("/abort", "/steer"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const input = { conversationId: "a", runId: "second", requestId: "input-1", text: "adjust" };
    for (const body of [{ ...input, text: "" }, { ...input, requestId: "../bad" }, { ...input, text: "/new" }, { ...input, text: "x".repeat(16001) }, { ...input, runId: 42 }])
      assert.equal((await steer(body)).status, 400);
    assert.equal((await steer(input)).status, 409, "a bridge without steering rejects input without stopping the run");

    assert.equal((await stop({ conversationId: "a", runId: "second" })).status, 200);
    await second; assert.deepEqual(aborted, ["a"]);
    assert.equal((await stop({ conversationId: "a", runId: "second" })).status, 409);
    assert.equal((await stop({ conversationId: "b" })).status, 200, "legacy scoped stop remains supported");
    await other;
    assert.equal((await stop({})).status, 200, "explicit administrative stop-all remains supported");
  } finally {
    await host.controller.abort(); host.dispose();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HTTP approvals cannot resolve a later run reusing the same native tool id", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-approval-run-"));
  const { factory, release } = fakeBridges();
  const host = createPiHttpHost({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi/approval`;
  const authFetch = await authenticatedFetch(host, url);
  const answer = (runId: unknown, decision = "yes") => authFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: "a", toolCallId: "call-a", decision, runId }) });
  try {
    const first = host.controller.runPrompt({ conversationId: "a", prompt: "write", requestId: "first", permissionMode: "request" }, () => {});
    await tick();
    assert.equal((await answer("first")).status, 200);
    await tick(); release.get("a")!(); await first; release.delete("a");
    const second = host.controller.runPrompt({ conversationId: "a", prompt: "write", requestId: "second", permissionMode: "request" }, () => {});
    await tick();
    assert.equal((await answer("first")).status, 409);
    assert.equal((await answer(42)).status, 400);
    assert.equal((await answer("")).status, 400);
    assert.equal(release.has("a"), false, "stale/invalid approval must leave the new tool waiting");
    assert.equal((await answer("second", "no")).status, 200);
    await second;
    assert.equal(release.has("a"), false, "denial never reaches execution");
    assert.equal((await answer("second")).status, 409);
  } finally {
    await host.controller.abort(); host.dispose();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("saved user input and terminal events are on disk before a live reader can acknowledge them", async () => {
  const { createConversationStore } = await import("./conversationStore.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-receipts-"));
  const { factory, release } = fakeBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const snapshots: { type: string; types: string[]; text: string }[] = [];
  try {
    const running = controller.runPrompt({ conversationId: "receipts", prompt: "Keep this original prompt", requestId: "receipt-run" }, (event) => {
      if (!["text.finished", "run.finished"].includes(event.type)) return;
      const saved = createConversationStore(dataDir).get("receipts")!.events;
      snapshots.push({ type: event.type, types: saved.map((e) => e.type), text: saved.filter((e) => e.type === "text.delta").map((e) => e.payload.delta).join("") });
    });
    await tick();
    release.get("receipts")!();
    await running;
    assert.equal(snapshots[0].text, "Keep this original prompt");
    assert.equal(snapshots[0].types.at(-1), "text.finished");
    assert.equal(snapshots.at(-1)?.types.at(-1), "run.finished");
  } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("HTTP history reports corrupt records without hiding healthy ones or starting an engine against unreadable history", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const { createConversationStore } = await import("./conversationStore.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-history-failure-"));
  const seed = createConversationStore(dataDir);
  seed.begin("healthy", "assistant", "A preserved conversation");
  const brokenPath = join(seed.dir, "broken.json");
  writeFileSync(brokenPath, '{"events":');
  mkdirSync(join(seed.dir, "unwritable.json.tmp"));
  let engineStarts = 0;
  const host = createPiHttpHost({ cwd: dataDir, dataDir, bridgeFactory: async () => { engineStarts++; throw new Error("Must not start"); } });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi`;
  const authFetch = await authenticatedFetch(host, base);
  try {
    const index = await (await authFetch(`${base}/conversations`)).json();
    assert.deepEqual(index.conversations.map((entry: { id: string }) => entry.id), ["healthy"]);
    assert.deepEqual(index.unreadable, ["broken"]);
    assert.equal((await authFetch(`${base}/conversations/broken`)).status, 500, "a read error is not 404");
    for (const conversationId of ["broken", "unwritable"]) {
      const response = await authFetch(`${base}/prompt`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId, requestId: "rejected-id", prompt: "Do not lose this draft" }) });
      const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(events.at(-1).payload.code, "prompt_rejected", "the browser must keep the draft");
    }
    assert.equal(engineStarts, 0);
    assert.equal(host.controller.health().activeRuns, 0);
    assert.equal(readFileSync(brokenPath, "utf8"), '{"events":');
    assert.equal((await authFetch(`${base}/conversations/unwritable`)).status, 404);
  } finally { host.dispose(); await new Promise((resolve) => server.close(resolve)); rmSync(dataDir, { recursive: true, force: true }); }
});

test("write failure before acceptance or during a run reports one honest terminal to the caller and followers", async () => {
  for (const phase of ["prompt", "stream", "terminal"]) {
    const dataDir = mkdtempSync(join(tmpdir(), "rtb-write-failure-"));
    const blocked = join(dataDir, "conversations", "a.json.tmp");
    let emit: (event: any) => void = () => {};
    let prompts = 0;
    let inject = true;
    const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async () => ({
      subscribe(fn) { emit = fn; return () => {}; },
      async prompt() {
        prompts++;
        emit({ type: "message_start", message: { role: "assistant" } });
        if (inject && phase === "stream") mkdirSync(blocked);
        for (let i = 0; i < 45; i++) emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "response" } });
        if (inject && phase === "terminal") mkdirSync(blocked);
        emit({ type: "agent_settled" });
      },
      async state() { if (inject && phase === "prompt") mkdirSync(blocked); return { models: [], tools: [] } as never; },
      async abort() {}, async configure() {}, async newSession() {}, dispose() {},
    }) });
    const events: any[] = [], followed: any[] = [];
    try {
      await controller.runPrompt({ conversationId: "a", requestId: "failed-run", prompt: "Keep this prompt" }, (event) => {
        events.push(event);
        if (event.type === "run.started") controller.followRun("a", 0, (e) => followed.push(e));
      });
      for (const received of [events, followed]) {
        const terminals = received.filter((event) => ["run.finished", "run.error"].includes(event.type));
        assert.equal(terminals.length, 1, phase);
        assert.equal(terminals[0].type, "run.error", phase);
        assert.equal(terminals[0].payload.code, phase === "prompt" ? "prompt_rejected" : "history_save_failed");
        assert.match(terminals[0].payload.message, /could not be saved/);
      }
      assert.equal(prompts, phase === "prompt" ? 0 : 1);
      assert.equal(controller.health().activeRuns, 0);
      const saved = JSON.parse(readFileSync(join(dataDir, "conversations", "a.json"), "utf8"));
      assert.deepEqual(controller.getConversation("a")?.events, saved.events, "reattach must not recover an unsaved success");
      assert.equal(controller.getConversation("a")?.incomplete, phase !== "prompt", "a refresh must still report the missing terminal");
      assert.ok(!saved.events.some((event: any) => event.type === "run.finished"));
      const restarted = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async () => { throw new Error("Must not replay"); } });
      try { assert.equal(restarted.getConversation("a")?.incomplete, phase !== "prompt"); }
      finally { restarted.dispose(); }
      inject = false;
      rmSync(blocked, { recursive: true });
      const retried: any[] = [];
      await controller.runPrompt({ conversationId: "a", requestId: "retry-run", prompt: "Explicit retry" }, (event) => retried.push(event));
      assert.equal(retried.at(-1)?.type, "run.finished");
      assert.equal(controller.getConversation("a")?.incomplete, false);
    } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
  }
});

test("conversations run in parallel; stop and approval stay inside their own conversation", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const { factory, release, aborted } = fakeBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  try {
    const runA = controller.runPrompt({ conversationId: "a", prompt: "write", permissionMode: "request" }, () => undefined);
    const runB = controller.runPrompt({ conversationId: "b", prompt: "hello" }, () => undefined);
    await tick();
    assert.equal((await controller.state("a")).running, true);
    assert.equal((await controller.state("b")).running, true);

    await assert.rejects(
      controller.runPrompt({ conversationId: "a", prompt: "again" }, () => undefined),
      /already has a run/,
    );
    await assert.rejects(controller.newSession("b"), /Stop this conversation's run/);

    // Stopping b leaves a waiting on its approval.
    await controller.abort("b");
    await runB;
    assert.deepEqual(aborted, ["b"]);
    assert.equal((await controller.state("b")).running, false);
    assert.equal((await controller.state("a")).running, true);

    // a's approval is found in a's gate; then a finishes normally.
    assert.equal(controller.resolveApproval("call-a", "yes"), true);
    await tick();
    assert.equal(controller.resolveApproval("call-a", "yes"), false, "an answered approval is no longer pending");
    release.get("a")!();
    await runA;
    assert.equal((await controller.state("a")).running, false);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("concurrent runs are capped, and a stop sent before the run starts still applies", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const { factory, release } = fakeBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  try {
    const runs = ["c1", "c2", "c3"].map((id) => controller.runPrompt({ conversationId: id, requestId: `${id}-run`, prompt: "hi" }, () => undefined));
    await assert.rejects(
      controller.runPrompt({ conversationId: "c4", prompt: "hi" }, () => undefined),
      /3 conversations are already running/,
    );
    // c1's session may not exist yet; the matching stop is applied when it does.
    assert.equal(await controller.abort("c1", "stale"), false);
    assert.equal(await controller.abort("c1", "c1-run"), true);
    await runs[0];
    await tick();
    release.get("c2")!();
    release.get("c3")!();
    await Promise.all(runs);
    const next = controller.runPrompt({ conversationId: "c4", prompt: "hi" }, () => undefined);
    await tick();
    release.get("c4")!();
    await next;
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an approval is answered only inside the conversation it is sent for", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const waits = new Map<string, Promise<string>>();
  const factory: PiBridgeFactory = async ({ approvalGate, sessionDir }) => {
    const id = decodeURIComponent(sessionDir!.split("/").pop()!);
    return {
      subscribe: () => () => undefined,
      // Both conversations hold the same tool call id, as two same-millisecond Codex runs did.
      async prompt() {
        const outcome = approvalGate.wait("same-id", "write", { path: "notes.md" }).then(() => "approved", () => "denied");
        waits.set(id, outcome);
        await outcome;
      },
      abort: async () => undefined,
      dispose: () => undefined,
      configure: async () => undefined,
      state: async () => ({ models: [], tools: [] }) as never,
      newSession: async () => undefined,
    };
  };
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  try {
    const runA = controller.runPrompt({ conversationId: "a", prompt: "x", permissionMode: "request" }, () => undefined);
    const runB = controller.runPrompt({ conversationId: "b", prompt: "x", permissionMode: "request" }, () => undefined);
    await tick();
    assert.equal(controller.resolveApproval("same-id", "no", "b"), true);
    assert.equal(await waits.get("b"), "denied");
    assert.equal(controller.resolveApproval("same-id", "yes", "a"), true);
    assert.equal(await waits.get("a"), "approved");
    await Promise.all([runA, runB]);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a rejected duplicate's stream closing does not stop the run in progress", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const { factory, release, aborted } = fakeBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  try {
    const first = new AbortController();
    const run = controller.runPrompt({ conversationId: "a", prompt: "hi" }, () => undefined, { signal: first.signal });
    await tick();
    const duplicate = new AbortController();
    await assert.rejects(
      controller.runPrompt({ conversationId: "a", prompt: "again" }, () => undefined, { signal: duplicate.signal }),
      /already has a run/,
    );
    duplicate.abort();
    await tick();
    assert.deepEqual(aborted, []);
    assert.equal((await controller.state("a")).running, true);
    // The run's own stream closing does stop it.
    first.abort();
    await run;
    assert.deepEqual(aborted, ["a"]);
    assert.equal(release.size, 1);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("an approval wait that starts after its run was stopped fails at once", async () => {
  const { PiApprovalGate } = await import("./approvalGate.ts");
  const gate = new PiApprovalGate({ cwd: "/w", protectedPaths: [] });
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(gate.wait("t1", "write", { path: "a.md" }, stopped.signal), /cancelled/);
});

test("always-allow carries over to the agent's next conversation until it is reset", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const asked: string[] = [];
  const factory: PiBridgeFactory = async ({ approvalGate, sessionDir }) => {
    const id = decodeURIComponent(sessionDir!.split("/").pop()!);
    return {
      subscribe: () => () => undefined,
      async prompt() {
        if (approvalGate.requiresApproval("write", { path: "notes.md" })) asked.push(id);
        await approvalGate.wait(`call-${id}`, "write", { path: "notes.md" });
      },
      abort: async () => undefined,
      dispose: () => undefined,
      configure: async () => undefined,
      state: async () => ({ models: [], tools: [] }) as never,
      newSession: async () => undefined,
    };
  };
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const turn = (conversationId: string) =>
    controller.runPrompt({ conversationId, prompt: "x", permissionMode: "request", agentPreset: "assistant" }, () => undefined);
  try {
    const first = turn("a");
    await tick();
    controller.resolveApproval("call-a", "always", "a");
    await first;
    await controller.newSession("a");
    await turn("b");
    await turn("a");
    assert.deepEqual(asked, ["a"], "asked once, in the first conversation only");
    assert.deepEqual((await controller.state("b")).alwaysAllowed, { assistant: ["write"] });

    assert.deepEqual(controller.clearApprovals("assistant"), {});
    const again = turn("c");
    await tick();
    assert.deepEqual(asked, ["a", "c"]);
    controller.resolveApproval("call-c", "yes", "c");
    await again;
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

/** A session that streams text until released, so a run is observably "in flight". */
function streamingBridges() {
  const release = new Map<string, () => void>();
  const aborted: string[] = [];
  const factory: PiBridgeFactory = async ({ sessionDir }) => {
    const id = decodeURIComponent(sessionDir!.split("/").pop()!);
    let listener: ((event: never) => void) | undefined;
    let stop: (() => void) | undefined;
    return {
      subscribe(next) {
        listener = next as never;
        return () => { listener = undefined; };
      },
      async prompt() {
        const emit = (event: unknown) => listener?.(event as never);
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "working" } });
        await new Promise<void>((resolve) => {
          release.set(id, resolve);
          stop = resolve;
        });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " done" } });
        emit({ type: "message_end", message: { role: "assistant", stopReason: "stop" } });
      },
      async abort() {
        aborted.push(id);
        stop?.();
      },
      dispose: () => undefined,
      configure: async () => undefined,
      state: async () => ({ models: [], tools: [] }) as never,
      newSession: async () => undefined,
    };
  };
  return { factory, release, aborted };
}

test("a watcher sees saved events past `after`, then live ones; leaving does not stop the run", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const { factory, release, aborted } = streamingBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  try {
    assert.equal(controller.followRun("a", 0, () => undefined), undefined, "nothing running yet");
    const run = controller.runPrompt({ conversationId: "a", prompt: "hi" }, () => undefined);
    await tick();
    assert.equal(controller.listConversations().find((entry) => entry.id === "a")?.running, true);
    const saved = controller.getConversation("a")!.events.length;
    assert.ok(saved >= 2);

    const seen: string[] = [];
    const follow = controller.followRun("a", 1, (event) => seen.push(event.type))!;
    assert.equal(seen.length, saved - 1, "replays everything past `after`");
    const early = controller.followRun("a", saved, () => undefined)!;
    early.stop();
    release.get("a")!();
    await follow.done;
    await run;
    assert.equal(seen.at(-1), "run.finished");
    assert.equal(seen.length, controller.getConversation("a")!.events.length - 1, "live events followed without gaps");
    assert.deepEqual(aborted, []);
    assert.equal(controller.listConversations().find((entry) => entry.id === "a")?.running, false);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a throwing initial subscriber is detached without stopping the engine or losing its terminal", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-broadcast-initial-failure-"));
  const { factory, release, aborted } = streamingBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  let calls = 0;
  try {
    const run = controller.runPrompt({ conversationId: "a", prompt: "hi" }, () => {
      calls++;
      throw new Error("subscriber must not stop the run");
    });
    for (let i = 0; i < 50 && !release.has("a"); i++) await tick();
    assert.ok(release.has("a"), "the engine reached its held turn despite the first callback failure");
    release.get("a")!();
    await assert.doesNotReject(run);
    assert.equal(calls, 1, "the failed initial subscriber is removed after its first event");
    const saved = controller.getConversation("a")!;
    assert.equal(saved.events.at(-1)?.type, "run.finished");
    assert.equal(saved.events.at(-1)?.payload.status, "success");
    assert.deepEqual(aborted, []);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a throwing live watcher is detached while a healthy watcher receives the remaining terminal sequence", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-broadcast-live-failure-"));
  const { factory, release, aborted } = streamingBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  let badCalls = 0;
  try {
    const run = controller.runPrompt({ conversationId: "a", prompt: "hi" }, () => undefined);
    for (let i = 0; i < 50 && !release.has("a"); i++) await tick();
    assert.ok(release.has("a"));
    const after = controller.getConversation("a")!.events.length;
    const bad = controller.followRun("a", after, () => {
      badCalls++;
      throw new Error("live watcher must be isolated");
    });
    const healthyEvents: AgentUXEvent[] = [];
    const healthy = controller.followRun("a", after, event => healthyEvents.push(event));
    assert.ok(bad && healthy);
    release.get("a")!();
    await assert.doesNotReject(Promise.all([run, healthy!.done]));
    assert.equal(badCalls, 1, "the bad watcher is called once and then removed");
    assert.deepEqual(healthyEvents, controller.getConversation("a")!.events.slice(after));
    assert.equal(healthyEvents.at(-1)?.type, "run.finished");
    assert.deepEqual(aborted, []);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a turn left open by the last process is closed as interrupted, not replayed", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const { factory } = streamingBridges();
  try {
    const { createConversationStore } = await import("./conversationStore.ts");
    const firstStore = createConversationStore(dataDir);
    const first = createPiRuntimeController({ cwd: dataDir, dataDir, store: firstStore, bridgeFactory: factory });
    void first.runPrompt({ conversationId: "a", prompt: "hi" }, () => undefined);
    await tick();
    firstStore.flush("a"); // what the periodic flush had written when the process died
    const second = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
    const events = second.getConversation("a")!.events;
    assert.equal(events.at(-1)?.type, "run.finished");
    assert.equal((events.at(-1)?.payload as { status?: string }).status, "cancelled");
    assert.equal(events.at(-1)?.payload.interruptionReason, "host_restart");
    assert.equal(second.listConversations().find((entry) => entry.id === "a")?.running, false);
    first.dispose();
    second.dispose();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("restart closes a run waiting for its first response even with no open blocks", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  try {
    const { createConversationStore } = await import("./conversationStore.ts");
    const { createPiEventAdapter } = await import("../harness/adapters/piAdapter.ts");
    const store = createConversationStore(dataDir);
    store.begin("waiting", "builder", "hi");
    const adapter = createPiEventAdapter({ runId: "waiting-run" });
    for (const event of adapter.startUserMessage("hi")) store.append("waiting", event);
    store.setCliSession("waiting", { harness: "codex", id: "test-session" });
    const completed = createPiEventAdapter({ runId: "completed-run" });
    completed.startUserMessage("Already done"); completed.finish("success");
    store.begin("completed", "builder", "Already done");
    for (const event of completed.events) store.append("completed", event);
    store.flush("completed");
    const completedEvents = store.get("completed")!.events;
    const host = createPiRuntimeController({ cwd: dataDir, dataDir });
    const events = host.getConversation("waiting")!.events;
    assert.deepEqual(host.getConversation("completed")!.events, completedEvents, "restart leaves completed history untouched");
    assert.equal(events.at(-1)?.type, "run.finished");
    assert.equal((events.at(-1)?.payload as { status?: string }).status, "cancelled");
    assert.equal(events.at(-1)?.payload.interruptionReason, "host_restart");
    host.dispose();
    const restarted = createPiRuntimeController({ cwd: dataDir, dataDir });
    assert.equal(restarted.getConversation("waiting")!.events.length, events.length, "restart is idempotent");
    restarted.dispose();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("over HTTP, a closed prompt stream leaves the turn running and /live reattaches", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-host-"));
  const { factory, release, aborted } = streamingBridges();
  const host = createPiHttpHost({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const server = createServer((req, res) => {
    void host.handle(req, res).then((handled) => {
      if (!handled) { res.statusCode = 404; res.end(); }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi`;
  const authFetch = await authenticatedFetch(host, base);
  try {
    const leave = new AbortController();
    const prompt = await authFetch(`${base}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ conversationId: "a", prompt: "hi" }),
      signal: leave.signal,
    });
    const reader = prompt.body!.getReader();
    await reader.read();
    leave.abort(); // the tab closes
    await tick();

    const list = await (await authFetch(`${base}/conversations`)).json() as { conversations: { id: string; running: boolean }[] };
    assert.equal(list.conversations.find((entry) => entry.id === "a")?.running, true);

    const live = await authFetch(`${base}/conversations/a/live?after=0`);
    assert.equal(live.status, 200);
    const text = live.text();
    await tick();
    release.get("a")!();
    const lines = (await text).split("\n").filter((line) => line.trim()).map((line) => JSON.parse(line) as { type: string });
    assert.equal(lines.at(-1)?.type, "run.finished");
    assert.ok(lines.some((line) => line.type === "text.delta"));
    assert.deepEqual(aborted, [], "nobody stopped it");
    assert.equal((await authFetch(`${base}/conversations/a/live?after=0`)).status, 409, "finished: nothing to follow");
  } finally {
    host.controller.dispose();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("HTTP prompt rejections deliver the rejected message and error without touching active runs", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-rejection-"));
  const { factory, release, aborted } = fakeBridges();
  const host = createPiHttpHost({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi/prompt`;
  const authFetch = await authenticatedFetch(host, url);
  const runs: Promise<void>[] = [];
  try {
    const previous = host.controller.runPrompt({ conversationId: "idle", prompt: "old" }, () => {});
    await tick();
    release.get("idle")!();
    await previous;
    for (const conversationId of ["a", "b", "c"]) runs.push(host.controller.runPrompt({ conversationId, prompt: "active" }, () => {}));
    await tick();
    for (const conversationId of ["idle", "a"]) {
      const before = host.controller.getConversation(conversationId)!.events.length;
      const response = await authFetch(url, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId, prompt: "rejected prompt", requestId: "rejected-request" }),
      });
      assert.equal(response.status, 200, "the stream headers were already sent");
      const events = (await response.text()).split("\n").filter(Boolean).map((line) => JSON.parse(line));
      assert.equal(events.at(-1)?.type, "run.error");
      assert.equal(events.at(-1)?.runId, "rejected-request");
      assert.equal(events.at(-1)?.payload.code, "prompt_rejected", "the browser keeps the draft only for rejections");
      assert.ok(events.some((event) => event.type === "text.delta" && event.payload.delta === "rejected prompt"));
      assert.equal(host.controller.getConversation(conversationId)!.events.length, before, "rejection must not corrupt another run");
    }
    assert.deepEqual(aborted, []);
    assert.equal(host.controller.listConversations().filter((entry) => entry.running).length, 3);
  } finally {
    for (const finish of release.values()) finish();
    await Promise.all(runs);
    host.dispose();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("accepted submissions keep their request ID in saved history, including bridge startup failure", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-request-id-"));
  const { factory, release } = fakeBridges();
  const host = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async (input) => {
    if (input.sessionDir?.endsWith("failed")) throw new Error("Bridge failed to start");
    return factory(input);
  } });
  try {
    const run = host.runPrompt({ conversationId: "ok", prompt: "hi", requestId: "accepted-id" }, () => {});
    await tick();
    release.get("ok")!();
    await run;
    assert.ok(host.getConversation("ok")!.events.some((event) => event.type === "run.finished" && event.runId === "accepted-id"));
    await host.runPrompt({ conversationId: "failed", prompt: "show my failed message", requestId: "failed-id" }, () => {});
    const failed = host.getConversation("failed")!.events;
    assert.equal(failed.at(-1)?.type, "run.error");
    assert.equal(failed.at(-1)?.runId, "failed-id");
    assert.notEqual((failed.at(-1)?.payload as { code?: string }).code, "prompt_rejected", "a saved failure clears the draft");
    assert.ok(failed.some((event) => event.type === "text.delta" && (event.payload as { delta?: string }).delta === "show my failed message"));
  } finally {
    host.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("Pi SDK abort errors settle as cancellation with one terminal event", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-stop-"));
  let emit: (event: any) => void = () => undefined;
  let release!: () => void;
  const factory: PiBridgeFactory = async () => ({
    subscribe(listener) { emit = listener; return () => { emit = () => undefined; }; },
    async prompt() { await new Promise<void>((resolve) => { release = resolve; }); throw new Error("This operation was aborted"); },
    async abort() {
      // The real SDK settles its aborted model request before abort() resolves.
      emit({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: "This operation was aborted" } });
      emit({ type: "agent_settled" });
      release();
    },
    dispose: () => undefined,
    configure: async () => undefined,
    state: async () => ({ models: [], tools: [] }) as never,
    newSession: async () => undefined,
  });
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const events: any[] = [];
  try {
    const running = controller.runPrompt({ conversationId: "stop", prompt: "sleep" }, (event) => events.push(event));
    await tick();
    await controller.abort("stop");
    await running;
    assert.deepEqual(events.filter((event) => ["run.finished", "run.error"].includes(event.type)).map((event) => ({ type: event.type, status: event.payload.status })), [{ type: "run.finished", status: "cancelled" }]);
  } finally {
    controller.dispose();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("waiting for approval pauses the execution budget, which resumes after the decision", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const root = mkdtempSync(join(tmpdir(), "rtb-approval-budget-"));
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  let finish!: () => void;
  const work = new Promise<void>(resolve => { finish = resolve; });
  const controller = createPiRuntimeController({ cwd: root, dataDir: join(root, "data"),
    limits: { durationMs: 1000, outputBytes: 1_000_000, modelRequests: 100 },
    bridgeFactory: async ({ approvalGate }) => ({
      subscribe: () => () => {},
      async prompt() {
        t.mock.timers.tick(400);
        const answer = approvalGate.wait("approval", "write", { path: "notes.md" });
        ready();
        await answer;
        await work;
      },
      abort: async () => { finish(); }, dispose() {}, configure: async () => {},
      state: async () => ({ models: [], tools: [] }), newSession: async () => {},
    }),
  });
  const run = controller.runPrompt({ conversationId: "waiting", requestId: "held-run", prompt: "Write notes" }, () => {});
  try {
    await waiting;
    t.mock.timers.tick(24 * 60 * 60 * 1000);
    await Promise.resolve();
    assert.equal(controller.awaitingUser("waiting"), true);
    assert.equal(controller.health().activeRuns, 1);
    assert.equal(controller.resolveApproval("approval", "yes", "waiting", "held-run"), true);
    assert.equal(controller.resolveApproval("approval", "no", "waiting", "held-run"), false, "one request consumes one decision");
    await Promise.resolve();
    t.mock.timers.tick(599);
    await Promise.resolve();
    assert.equal(controller.health().activeRuns, 1);
    t.mock.timers.tick(1);
    await run;
    assert.match(JSON.stringify(controller.getConversation("waiting")!.events.at(-1)), /reached its time limit/);
  } finally {
    await controller.abort("waiting");
    finish();
    await run;
    controller.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("run duration and output limits stop the engine and persist one visible failure", async () => {
  for (const limit of ["duration", "output"]) {
    const root = mkdtempSync(join(tmpdir(), "rtb-limits-"));
    const { factory, release, aborted } = streamingBridges();
    const controller = createPiRuntimeController({
      cwd: root, dataDir: join(root, "data"), bridgeFactory: factory,
      limits: { durationMs: limit === "duration" ? 30 : 1000, outputBytes: limit === "output" ? 900 : 1_000_000, modelRequests: 100 },
    });
    try {
      const running = controller.runPrompt({ conversationId: "limited", prompt: "do work" }, () => {});
      // Keep the event loop alive while the host's unref'ed production deadline expires.
      const guard = setTimeout(() => release.get("limited")?.(), 500);
      assert.equal(controller.health().activeRuns, 1);
      await running;
      clearTimeout(guard);
      assert.deepEqual(aborted, ["limited"]);
      assert.equal(controller.health().activeRuns, 0);
      const events = controller.getConversation("limited")!.events;
      assert.deepEqual(events.filter((event) => event.type === "run.error" || event.type === "run.finished").map((event) => event.type), ["run.error"]);
      assert.match(JSON.stringify(events.at(-1)), /reached its (time|output) limit/);
    } finally {
      controller.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("health is cheap, same-origin guarded, and does not initialize a model session", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const root = mkdtempSync(join(tmpdir(), "rtb-health-"));
  let bridgeCalls = 0;
  const host = createPiHttpHost({ cwd: root, dataDir: join(root, "data"), bridgeFactory: async () => { bridgeCalls++; throw Error("unused"); } });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi/health`;
  const authFetch = await authenticatedFetch(host, url);
  try {
    assert.deepEqual(await (await fetch(url)).json(), { status: "ok" });
    const response = await authFetch(url);
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(await response.json()).sort(), ["activeInstalls", "activeRuns", "busy", "maxConcurrentRuns", "status", "uptimeSeconds"]);
    assert.equal(bridgeCalls, 0);
    assert.equal((await fetch(url, { headers: { origin: "https://foreign.example" } })).status, 403);
  } finally {
    host.dispose();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});

test("health reports the last turn, so the keeper sees work it never sampled", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-activity-"));
  const controller = createPiRuntimeController({ cwd: root, dataDir: join(root, "data"), bridgeFactory: async () => {
    let listener: ((event: never) => void) | undefined;
    return {
      subscribe(next) { listener = next as never; return () => { listener = undefined; }; },
      async prompt() {
        const emit = (event: unknown) => listener?.(event as never);
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({ type: "agent_settled" });
      },
      abort: async () => undefined, dispose: () => undefined, configure: async () => undefined, newSession: async () => undefined,
      state: async () => ({ models: [], tools: [] }) as never,
    };
  } });
  try {
    assert.equal(controller.health().lastRunAgoMs, undefined, "nothing has run yet");
    await controller.runPrompt({ conversationId: "a", prompt: "hello" }, () => {});
    const ago = controller.health().lastRunAgoMs;
    assert.equal(typeof ago, "number");
    assert.ok((ago ?? -1) >= 0 && (ago ?? 1) < 60_000, `a just-finished turn is reported as recent, got ${ago}`);
  } finally {
    controller.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("synchronous engine completion cannot turn an exceeded output budget into success", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-sync-limit-"));
  let emit: (event: any) => void = () => {};
  const controller = createPiRuntimeController({ cwd: root, dataDir: join(root, "data"),
    limits: { durationMs: 1000, outputBytes: 2000, modelRequests: 100 },
    bridgeFactory: async () => ({
      subscribe(listener) { emit = listener; return () => {}; },
      async prompt() {
        emit({ type: "message_start", message: { role: "assistant" } });
        emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x".repeat(3000) } });
        emit({ type: "agent_settled" });
      },
      abort: async () => {}, dispose() {}, configure: async () => {}, newSession: async () => {},
      state: async () => ({ models: [], tools: [] }) as never,
    }),
  });
  try {
    await controller.runPrompt({ conversationId: "a", prompt: "hello" }, () => {});
    const terminals = controller.getConversation("a")!.events.filter((event) => ["run.error", "run.finished"].includes(event.type));
    assert.equal(terminals.length, 1);
    assert.equal(terminals[0].type, "run.error");
    assert.match(JSON.stringify(terminals[0]), /reached its output limit/);
  } finally {
    controller.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a turn sent while a new session is being set up waits for it instead of running inside the reset", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-reset-"));
  const order: string[] = [];
  let finishReset!: () => void;
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async () => ({
    subscribe: () => () => undefined,
    async prompt() { order.push("prompt"); },
    async newSession() { order.push("reset:start"); await new Promise<void>((resolve) => { finishReset = resolve; }); order.push("reset:end"); },
    abort: async () => undefined, dispose: () => undefined, configure: async () => undefined,
    state: async () => ({ models: [], tools: [] }) as never,
  }) });
  try {
    const reset = controller.newSession("a");
    await tick();
    const run = controller.runPrompt({ conversationId: "a", requestId: "r1", prompt: "hi" }, () => undefined);
    await tick();
    assert.deepEqual(order, ["reset:start"]);
    finishReset();
    await reset;
    await run;
    assert.deepEqual(order, ["reset:start", "reset:end", "prompt"]);
  } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("a turn queued behind a failed session reset fails instead of running in the unknown session", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-reset-fail-"));
  let fail!: () => void, prompts = 0;
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async () => ({
    subscribe: () => () => undefined,
    async prompt() { prompts++; },
    async newSession() { await new Promise<void>((resolve) => { fail = resolve; }); throw new Error("reset failed"); },
    abort: async () => undefined, dispose: () => undefined, configure: async () => undefined,
    state: async () => ({ models: [], tools: [] }) as never,
  }) });
  try {
    const reset = controller.newSession("a");
    await tick();
    const run = controller.runPrompt({ conversationId: "a", requestId: "r1", prompt: "hi" }, () => undefined);
    fail();
    await assert.rejects(reset, /reset failed/);
    await assert.rejects(run, /reset failed/);
    assert.equal(prompts, 0);
    assert.equal(controller.health().activeRuns, 0);
  } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("a configuration waiting on a reset does not change the model of a turn that started meanwhile", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-config-race-"));
  let finishReset!: () => void, finishPrompt!: () => void, model: string | undefined;
  const configured: string[] = [];
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async () => ({
    subscribe: () => () => undefined,
    async prompt() { await new Promise<void>((resolve) => { finishPrompt = resolve; }); },
    async newSession() { await new Promise<void>((resolve) => { finishReset = resolve; }); },
    async configure(input) { configured.push(String(input.model)); model = input.model; },
    abort: async () => finishPrompt?.(), dispose: () => undefined,
    state: async () => ({ models: [], tools: [], model }) as never,
  }) });
  try {
    const reset = controller.newSession("a");
    await tick();
    const config = controller.configure({ conversationId: "a", model: "old" });
    const run = controller.runPrompt({ conversationId: "a", requestId: "r1", prompt: "work", model: "new" }, () => undefined);
    finishReset();
    await reset;
    await assert.rejects(config, /Stop this conversation's run/);
    await tick();
    assert.ok(!configured.includes("old"), "the late configuration never reaches the running session");
    finishPrompt();
    await run;
  } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("a new conversation gets its model title after the first turn, never mid-run; a running one cannot be deleted", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-title-"));
  const { createServer } = await import("node:http");
  const asked: string[] = [];
  const service = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      asked.push(JSON.parse(body).messages[1].content);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "「季度销售分析」" } }] }));
    });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const { factory, release } = fakeBridges();
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const providerDefinition = { id: "local", name: "Local", protocol: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${(service.address() as { port: number }).port}/v1`, models: ["m"], authMode: "required" as const };
  const saved = () => JSON.parse(readFileSync(join(dataDir, "conversations", "a.json"), "utf8"));
  try {
    await controller.configure({ conversationId: "a", provider: "local", model: "m", apiKey: "k", providerDefinition });
    const run = controller.runPrompt({ conversationId: "a", requestId: "r1", prompt: "帮我分析一下这个季度的销售数据", provider: "local", model: "m" }, () => undefined);
    for (let i = 0; i < 50 && !asked.length; i++) await tick();
    await tick();
    assert.deepEqual(asked, ["帮我分析一下这个季度的销售数据"]);
    assert.equal(saved().title, "帮我分析一下这个季度的销售数据");
    assert.throws(() => controller.deleteConversation("a"), /already active/);
    release.get("a")!();
    release.delete("a");
    await run;
    assert.equal(saved().title, "季度销售分析");
    assert.equal(controller.getConversation("a")?.titleSource, "summary");

    // Later turns keep the title and do not ask again.
    const second = controller.runPrompt({ conversationId: "a", requestId: "r2", prompt: "再看看下个月", provider: "local", model: "m" }, () => undefined);
    for (let i = 0; i < 20 && !release.has("a"); i++) await tick();
    release.get("a")!();
    await second;
    await tick();
    assert.equal(asked.length, 1);
    controller.deleteConversation("a");
    assert.equal(controller.getConversation("a"), undefined);
  } finally {
    controller.dispose();
    service.closeAllConnections();
    service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a hand-written title is saved over HTTP, refused mid-run, and a late model title never replaces it", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-rename-"));
  // The title service answers only when the test lets it, after the rename.
  let answerTitle: (() => void) | undefined;
  const service = createServer((req, res) => {
    req.resume();
    req.on("end", () => { answerTitle = () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { content: "模型标题" } }] }));
    }; });
  });
  await new Promise<void>((resolve) => service.listen(0, "127.0.0.1", resolve));
  const { factory, release } = fakeBridges();
  const host = createPiHttpHost({ cwd: dataDir, dataDir, bridgeFactory: factory, routineClock: false });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi/conversations`;
  const authFetch = await authenticatedFetch(host, base);
  const rename = async (id: string, title: unknown) => {
    const response = await authFetch(`${base}/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) });
    return { status: response.status, body: await response.json() as { title?: string; error?: string } };
  };
  const providerDefinition = { id: "local", name: "Local", protocol: "openai-compatible" as const,
    baseUrl: `http://127.0.0.1:${(service.address() as { port: number }).port}/v1`, models: ["m"], authMode: "required" as const };
  try {
    await host.controller.configure({ conversationId: "a", provider: "local", model: "m", apiKey: "k", providerDefinition });
    const run = host.controller.runPrompt({ conversationId: "a", requestId: "r1", prompt: "整理一下周报", provider: "local", model: "m" }, () => undefined);
    for (let i = 0; i < 50 && !release.has("a"); i++) await tick();
    assert.equal((await rename("a", "周报")).status, 409, "a running conversation keeps its title");
    release.get("a")!();
    release.delete("a");
    await run;

    for (const bad of ["", "   ", 42, "x".repeat(81)]) assert.equal((await rename("a", bad)).status, 400);
    assert.equal((await rename("missing", "周报")).status, 404);
    assert.deepEqual(await rename("a", "  第 41 周\n周报 "), { status: 200, body: { title: "第 41 周 周报" } });

    for (let i = 0; i < 50 && !answerTitle; i++) await tick();
    answerTitle!();
    for (let i = 0; i < 10; i++) await tick();
    const saved = JSON.parse(readFileSync(join(dataDir, "conversations", "a.json"), "utf8"));
    assert.equal(saved.title, "第 41 周 周报");
    assert.equal(saved.titleSource, "user");
  } finally {
    host.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    service.closeAllConnections();
    service.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("a turn no engine received is shown to the next fresh session, and only until a session exists", async () => {
  const { createConversationStore } = await import("./conversationStore.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-unseen-"));
  const store = createConversationStore(dataDir);
  const prompts: string[] = [];
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, store, bridgeFactory: async () => ({
    subscribe: () => () => undefined,
    async prompt(text: string) { prompts.push(text); },
    abort: async () => undefined, dispose: () => undefined, async configure() {}, async newSession() {},
    state: async () => ({ models: [], tools: [] }) as never,
  }) });
  try {
    // A fake engine that never binds a native session stands for a CLI stopped while starting.
    await controller.runPrompt({ conversationId: "a", requestId: "r1", prompt: "写一个质数脚本" }, () => undefined);
    assert.doesNotMatch(prompts[0], /stopped before reaching you/, "the first turn has nothing earlier");
    await controller.runPrompt({ conversationId: "a", requestId: "r2", prompt: "你做到哪了？" }, () => undefined);
    assert.match(prompts[1], /^你做到哪了？[\s\S]*previous message was stopped before reaching you[\s\S]*1\. 写一个质数脚本/);
    assert.equal(controller.getConversation("a")?.events.some((event) => JSON.stringify(event).includes("stopped before reaching you")), false,
      "the transcript keeps what the user typed");

    // Once the engine holds a session, it remembers the turns itself: no note.
    store.setPiSession("a", "pi-session-1");
    await controller.runPrompt({ conversationId: "a", requestId: "r3", prompt: "继续" }, () => undefined);
    assert.doesNotMatch(prompts[2], /stopped before reaching you/);
  } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("steering is scoped to an active run, idempotent and saved as a distinct user message", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-steer-"));
  const fake = fakeBridges();
  const inputs: string[] = [];
  const controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: async input => ({
    ...await fake.factory(input), steer: async text => { inputs.push(text); },
  }) });
  try {
    const run = controller.runPrompt({ conversationId: "a", requestId: "run-a", prompt: "original" }, () => {});
    await tick();
    assert.equal(await controller.steer("a", "old-run", "input-1", "change direction"), false);
    assert.equal(await controller.steer("other", "run-a", "input-1", "change direction"), false);
    await Promise.all([controller.steer("a", "run-a", "input-1", "change direction"), controller.steer("a", "run-a", "input-1", "change direction")]);
    assert.equal(inputs.length, 1);
    assert.match(inputs[0], /^change direction\n\n\[Language note:/);
    assert.match(inputs[0], /explicitly requested language first/);
    await assert.rejects(controller.steer("a", "run-a", "input-1", "different"), /another message/);
    const events = controller.getConversation("a")!.events;
    const users = events.filter(event => event.type === "text.started" && event.payload.role === "user");
    assert.equal(users.length, 2);
    assert.notEqual(users[0].messageId, users[1].messageId);
    const saved = readFileSync(join(dataDir, "conversations", "a.json"), "utf8");
    assert.match(saved, /change direction/);
    assert.doesNotMatch(saved, /Language note/);
    await controller.abort("a", "run-a");
    await run;
    assert.equal(await controller.steer("a", "run-a", "input-2", "late"), false);
    const group = controller.runPrompt({ conversationId: "group-child", requestId: "group-run", prompt: "wait" }, () => {}, { groupConversation: true });
    await tick();
    assert.equal(await controller.steer("group-child", "group-run", "input-3", "change"), false);
    await controller.abort("group-child"); await group;
    const approval = controller.runPrompt({ conversationId: "approval", requestId: "approval-run", prompt: "write" }, () => {});
    await tick();
    assert.equal(await controller.steer("approval", "approval-run", "input-4", "change"), false);
    await controller.abort("approval"); await approval;

  } finally { await controller.abort(); controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});

test("browser input batches validate every event before dispatch and retain single-event compatibility", async () => {
  const { createServer } = await import("node:http");
  const { createPiHttpHost } = await import("./piHost.ts");
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-browser-input-"));
  const host = createPiHttpHost({ cwd: dataDir, dataDir });
  const server = createServer((req, res) => { void host.handle(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/__agentcanvas/pi/browser/input`;
  const authFetch = await authenticatedFetch(host, url);
  const post = (body: unknown) => authFetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const valid = { kind: "text", text: "test" };
    for (const inputs of [[], Array(65).fill(valid), [valid, { kind: "text", text: "x".repeat(2001) }]]) {
      assert.equal((await post({ inputs })).status, 400);
    }
    assert.equal((await post({ inputs: [valid] })).status, 409, "validated input still requires user takeover");
    assert.equal((await post({ input: valid })).status, 409, "old clients use the same takeover check");
  } finally { host.dispose(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dataDir, { recursive: true, force: true }); }
});

test("Bot identity refreshes cached sessions and survives restart and branches without changing engine or transcript", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "rtb-bot-identity-"));
  const systems: string[] = [], prompts: string[] = [];
  let creations = 0;
  const factory: PiBridgeFactory = async () => {
    creations++;
    return { subscribe: () => () => {}, setRolePrompt(text) { systems.push(text); },
      async prompt(text) { prompts.push(text); }, async abort() {}, dispose() {}, async configure() {},
      async state() { return { models: [], tools: [] }; }, async newSession() {} };
  };
  let controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
  const bot = { id: "bot_33333333-3333-3333-3333-333333333333", name: "First", presetId: "assistant" as const };
  try {
    await controller.runPrompt({ conversationId: "identity", requestId: "first", prompt: "Hello", botId: bot.id, availableBots: [bot] }, () => {});
    await controller.runPrompt({ conversationId: "identity", requestId: "renamed", prompt: "Again", botId: bot.id, availableBots: [{ ...bot, name: "Current" }] }, () => {});
    assert.equal(creations, 1);
    assert.match(systems[0], /You are First/);
    assert.match(systems[1], /You are Current/);
    assert.doesNotMatch(systems[1], /You are First/);
    assert.match(prompts[1], /"name":"Current"/);
    assert.equal(controller.getConversation("identity")?.botId, bot.id);
    assert.equal(controller.getConversation("identity")?.agentPreset, "assistant");
    assert.ok(!JSON.stringify(controller.getConversation("identity")?.events).includes("Current Bot identity"));
    controller.dispose();
    controller = createPiRuntimeController({ cwd: dataDir, dataDir, bridgeFactory: factory });
    await controller.runPrompt({ conversationId: "identity", prompt: "After restart" }, () => {});
    assert.match(systems.at(-1)!, /You are Current/);
    const { createConversationStore } = await import("./conversationStore.ts");
    const branch = createConversationStore(dataDir).branch("identity-branch", "identity", "first");
    assert.equal(branch.conversation.botId, bot.id);
    assert.equal(branch.conversation.availableBots?.find(b => b.id === bot.id)?.name, "Current");
    await assert.rejects(controller.runPrompt({ conversationId: "identity", prompt: "Wrong bot", botId: "assistant" }, () => {}), /identity cannot change/);
    assert.equal(prompts.length, 3);
  } finally { controller.dispose(); rmSync(dataDir, { recursive: true, force: true }); }
});
