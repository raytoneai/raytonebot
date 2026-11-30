import assert from "node:assert/strict";
import type { ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
import { findHeadlessShell } from "../pi/browser/browserService.ts";
import { DEFAULT_BOTS } from "./botAppearance.ts";
import { BOT_NAMES } from "./botProfiles.ts";
import { observerText } from "../i18n/copy/observer.ts";

const runtimeState = {
  available: true,
  cwd: "/tmp/raytonebot-observer-expiry",
  running: false,
  provider: "openai",
  model: "gpt-4o",
  models: [],
  tools: [],
  harnesses: [],
};

const botProfiles = [
  { id: "assistant", presetId: "assistant", name: BOT_NAMES.assistant, appearance: DEFAULT_BOTS.woman },
  { id: "planner", presetId: "planner", name: BOT_NAMES.planner, appearance: DEFAULT_BOTS.man },
  { id: "builder", presetId: "builder", name: BOT_NAMES.builder, appearance: DEFAULT_BOTS.boy },
];

const finding = {
  id: "finding-expiry",
  revision: 1,
  title: "Secret Observer finding",
  kind: "project_suggestion",
  analysisLevel: "L2",
  requestedBy: "user_session",
  observerRunId: "run-expiry",
  instanceId: "instance-expiry",
  reviewStatus: "accepted",
  validity: "current",
  facts: [{ id: "fact-expiry", kind: "failure", value: { count: 1 }, evidenceIds: ["ref-secret"] }],
  factIds: ["fact-expiry"],
  evidenceRefs: [{ id: "ref-secret" }],
  inference: "Private diagnostic inference",
  proposedAction: {
    kind: "add_test",
    target: { kind: "code", id: "src/secret.ts" },
    description: "Inspect secret path",
    verificationRefs: ["ref-secret"],
  },
  scope: [{ instanceId: "instance-expiry", conversationId: "ordinary_live", generation: "1" }],
  model: { provider: "openai", model: "gpt-4o", configRevision: "1" },
  buildStamp: { buildId: "test", manifestHash: "hash" },
  budgetSpent: { unknownUsage: 1 },
};

const observerView = {
  finishedWithoutFindings: 0,
  l2Available: true,
  revision: 1,
  enabled: true,
  backgroundEnabled: false,
  windowDays: 7,
  model: { provider: "openai", model: "gpt-4o", configRevision: "1", available: true },
  models: [{ provider: "openai", model: "gpt-4o", label: "OpenAI / gpt-4o", available: true, configRevision: "1" }],
  budgets: {
    dailyRequests: 10,
    maxRequests: 6,
    maxDurationMs: 120000,
    maxQueries: 20,
    maxBytes: 262144,
    pageBytes: 32768,
    pageSize: 100,
  },
  usage: { day: "2026-11-30", calls: 1, inputTokens: 10, outputTokens: 20, unknownUsage: 0 },
  runState: { running: false },
  systemBot: { id: "system:observer", presetId: "assistant", name: "Observer", appearance: DEFAULT_BOTS.woman },
  findings: [finding],
};

const learningView = {
  revision: 1,
  enabled: true,
  reuse: false,
  dailyLimit: 5,
  calls: 1,
  running: false,
  queued: 0,
  inputTokens: 100,
  outputTokens: 50,
  unknownUsage: 0,
  candidates: [{
    id: "cand-secret",
    title: "SECRET-LEARNING-CANDIDATE",
    trigger: "Private trigger",
    lesson: "Private lesson body",
    botId: "assistant",
    harness: "pi",
    status: "pending",
    conversationId: "ordinary_live",
    runId: "ordinary-run",
  }],
};

function event(type: string, runId: string, payload: Record<string, unknown>, seq: number) {
  return { id: `${runId}-${seq}`, runId, seq, ts: seq, type, payload };
}

function ordinarySnapshot() {
  return [
    event("run.started", "ordinary-run", {}, 1),
    event("text.started", "ordinary-run", { role: "user", textId: "ord-u1", format: "plain" }, 2),
    event("text.delta", "ordinary-run", { textId: "ord-u1", delta: "Stream a long ordinary answer" }, 3),
    event("text.finished", "ordinary-run", { textId: "ord-u1" }, 4),
    event("text.started", "ordinary-run", { role: "assistant", textId: "ord-a1", format: "markdown" }, 5),
    event("text.delta", "ordinary-run", { textId: "ord-a1", delta: "Ordinary chunk before expiry." }, 6),
  ];
}

function observerSnapshot() {
  return [
    event("run.started", "obs-run", {}, 1),
    event("text.started", "obs-run", { role: "user", textId: "obs-u1", format: "plain" }, 2),
    event("text.delta", "obs-run", { textId: "obs-u1", delta: "Diagnose internal logs" }, 3),
    event("text.finished", "obs-run", { textId: "obs-u1" }, 4),
    event("text.started", "obs-run", { role: "assistant", textId: "obs-a1", format: "markdown" }, 5),
    event("text.delta", "obs-run", { textId: "obs-a1", delta: "SECRET-OBSERVER-CHAT-CONTENT" }, 6),
  ];
}

function json(res: ServerResponse, body: unknown, status = 200) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

test("natural control_session_expired clears Observer evidence, Observer chat, and learning state without interrupting active ordinary streams", {
  skip: !findHeadlessShell() && "Chromium not installed",
  timeout: 90_000,
}, async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "rtb-observer-expiry-"));
  const state = {
    expired: false,
    observerRunning: false,
    ordinaryResponse: undefined as ServerResponse | undefined,
    observerResponse: undefined as ServerResponse | undefined,
    searchMoreResponse: undefined as ServerResponse | undefined,
    ordinaryLiveOpened: 0,
    ordinaryLiveClosed: 0,
    observerLiveOpened: 0,
    observerLiveClosed: 0,
    searchMoreOpened: 0,
    searchMoreAborted: 0,
  };

  const pageHtml = `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module">
    import { createElement as h, useEffect } from 'react';
    import { createRoot } from 'react-dom/client';
    import { AgentApp } from '/src/agent-shell.tsx';
    import { IconSetProvider, IconStyleProvider } from '/src/agentmatrix/IconSetContext.tsx';
    import { LocaleProvider } from '/src/i18n/LocaleContext.tsx';
    import { controlPlaneSession } from '/src/runtime/controlPlaneSession.ts';
    // Preload lazy shell surfaces so Vite does not trigger mid-test dep re-optimization with ws: false.
    import '/src/components/settings/SettingsDialog.tsx';
    import '/src/components/agent-preview/OutputFrame.tsx';
    import '/src/components/agent-preview/outputframe/OutputPanelModal.tsx';
    import '/src/components/shell/RightPanelLayout.tsx';
    import '/src/styles/app.css';

    window.__controlPlaneSession = controlPlaneSession;
    window.__mountCount = 0;

    function TrackedApp() {
      useEffect(() => { window.__mountCount++; }, []);
      return h(AgentApp);
    }

    const root = createRoot(document.getElementById('root'));
    const render = () => root.render(
      h(
        LocaleProvider,
        { initialLocale: 'en' },
        h(
          IconSetProvider,
          null,
          h(IconStyleProvider, { value: 'bold' }, h(TrackedApp, { key: controlPlaneSession.getSnapshot().epoch }))
        )
      )
    );

    await controlPlaneSession.initialize();
    let lastEpoch = controlPlaneSession.getSnapshot().epoch;
    controlPlaneSession.subscribe(() => {
      const nextEpoch = controlPlaneSession.getSnapshot().epoch;
      if (nextEpoch === lastEpoch) return;
      lastEpoch = nextEpoch;
      render();
    });
    render();
  </script>`;

  const server = await createServer({
    root: process.env.RAYTONEBOT_TEST_ROOT ?? process.cwd(),
    configFile: false,
    cacheDir,
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
    optimizeDeps: {
      include: [
        "react",
        "react-dom",
        "react-dom/client",
        "react/jsx-runtime",
        "react/jsx-dev-runtime",
        "@radix-ui/react-dialog",
        "@radix-ui/react-switch",
        "@radix-ui/react-tabs",
        "@radix-ui/react-dropdown-menu",
        "@radix-ui/react-popover",
        "@radix-ui/react-slider",
        "@radix-ui/react-tooltip",
        "react-resizable-panels",
        "react-markdown",
        "remark-gfm",
      ],
    },
    plugins: [
      react(),
      {
        name: "observer-expiry-test-libs",
        resolveId(id: string) { return id.startsWith("virtual:sandbox-lib/") ? `\0${id}` : undefined; },
        load(id: string) { return id.startsWith("\0virtual:sandbox-lib/") ? "export const code=''; export const exports={};" : undefined; },
      },
      {
        name: "observer-expiry-test",
        configureServer(vite) {
          vite.middlewares.use("/observer-expiry-test", async (_req, res) => {
            res.setHeader("content-type", "text/html");
            res.end(await vite.transformIndexHtml("/observer-expiry-test", pageHtml));
          });
          vite.middlewares.use(async (req, res, next) => {
            const requestUrl = new URL(req.url ?? "/", "http://raytonebot.test");
            if (!requestUrl.pathname.startsWith("/__agentcanvas/pi")) { next(); return; }
            const path = requestUrl.pathname;

            if (path === "/__agentcanvas/pi/auth/session") {
              if (state.expired) {
                json(res, { error: "Session expired", code: "control_session_expired", trustedEntryAvailable: true }, 401);
                return;
              }
              json(res, {
                authenticated: true,
                csrfToken: "csrf-expiry-test",
                expiresAt: Date.now() + 60_000,
                developerScope: true,
                trustedEntryAvailable: true,
              });
              return;
            }

            if (state.expired) {
              json(res, { error: "Session expired", code: "control_session_expired", trustedEntryAvailable: true }, 401);
              return;
            }

            const ordinaryEvents = ordinarySnapshot();
            const ordinarySummary = {
              id: "ordinary_live",
              title: "Ordinary live chat",
              titleSource: "summary",
              createdAt: 10,
              updatedAt: 20,
              agentPreset: "planner",
              botId: "planner",
              eventCount: ordinaryEvents.length,
              running: true,
              activeRunId: "ordinary-run",
              awaitingUser: false,
            };

            const observerEvents = observerSnapshot();
            const observerSummary = {
              id: "observer:diag-1",
              title: "Private Observer diagnosis",
              titleSource: "summary",
              createdAt: 30,
              updatedAt: 40,
              agentPreset: "assistant",
              botId: "system:observer",
              systemRole: "observer",
              eventCount: observerEvents.length,
              running: state.observerRunning,
              ...(state.observerRunning ? { activeRunId: "obs-run" } : {}),
              awaitingUser: false,
            };

            if (path === "/__agentcanvas/pi/conversations" && req.method === "GET") {
              const query = requestUrl.searchParams.get("query");
              if (query) {
                const cursor = requestUrl.searchParams.get("cursor");
                if (cursor) {
                  state.searchMoreOpened++;
                  res.once("close", () => { if (!res.writableEnded) state.searchMoreAborted++; });
                  state.searchMoreResponse = res;
                  return;
                }
                const matches = /observer|secret|diagnos/i.test(query)
                  ? [{
                      ...observerSummary,
                      matches: [{
                        textId: "obs-a1",
                        role: "assistant",
                        snippet: "SECRET-OBSERVER-SEARCH-SNIPPET",
                        timestamp: 40,
                      }],
                    }]
                  : [];
                json(res, { conversations: matches, unreadable: [], ...(matches.length ? { nextCursor: "obs-cursor-2" } : {}) });
                return;
              }
              json(res, { conversations: [ordinarySummary, observerSummary], unreadable: [] });
              return;
            }
            if (path === "/__agentcanvas/pi/conversations/ordinary_live/live") {
              res.statusCode = 200;
              res.setHeader("content-type", "application/x-ndjson");
              res.setHeader("cache-control", "no-store");
              res.flushHeaders?.();
              state.ordinaryLiveOpened++;
              const heartbeat = setInterval(() => { if (!res.writableEnded) res.write("\n"); }, 4_000);
              res.once("close", () => { clearInterval(heartbeat); state.ordinaryLiveClosed++; });
              state.ordinaryResponse = res;
              return;
            }
            if (path === "/__agentcanvas/pi/conversations/observer%3Adiag-1/live" || path === "/__agentcanvas/pi/conversations/observer:diag-1/live") {
              res.statusCode = 200;
              res.setHeader("content-type", "application/x-ndjson");
              res.setHeader("cache-control", "no-store");
              res.flushHeaders?.();
              state.observerLiveOpened++;
              const heartbeat = setInterval(() => { if (!res.writableEnded) res.write("\n"); }, 4_000);
              res.once("close", () => { clearInterval(heartbeat); state.observerLiveClosed++; });
              state.observerResponse = res;
              return;
            }
            if (path === "/__agentcanvas/pi/conversations/ordinary_live") {
              if (requestUrl.searchParams.get("summary") === "1") json(res, ordinarySummary);
              else json(res, { ...ordinarySummary, events: ordinaryEvents });
              return;
            }
            if (path === "/__agentcanvas/pi/conversations/observer%3Adiag-1" || path === "/__agentcanvas/pi/conversations/observer:diag-1") {
              if (requestUrl.searchParams.get("summary") === "1") json(res, observerSummary);
              else json(res, { ...observerSummary, events: observerEvents });
              return;
            }
            if (path === "/__agentcanvas/pi/observer") {
              json(res, observerView);
              return;
            }
            if (path === "/__agentcanvas/pi/observer/evidence") {
              json(res, {
                title: "secret-evidence.txt",
                language: "text",
                text: "SECRET-OBSERVER-EVIDENCE-BODY",
                sourceLabel: "src/secret.ts:1",
                validity: "current",
                readOnly: true,
              });
              return;
            }
            if (path === "/__agentcanvas/pi/learning") {
              json(res, learningView);
              return;
            }
            if (path === "/__agentcanvas/pi/config" || path === "/__agentcanvas/pi/state" || path === "/__agentcanvas/pi/session/new") {
              json(res, runtimeState);
              return;
            }
            if (path === "/__agentcanvas/pi/browser/state") { json(res, { available: false, running: false }); return; }
            if (path === "/__agentcanvas/pi/bots") { json(res, { revision: 1, profiles: botProfiles }); return; }
            if (path === "/__agentcanvas/pi/providers") { json(res, { revision: 1, providers: undefined, credentials: {} }); return; }
            if (path === "/__agentcanvas/pi/channels") { json(res, { channels: [] }); return; }
            if (path === "/__agentcanvas/pi/routines") { json(res, { routines: [] }); return; }
            if (path === "/__agentcanvas/pi/mcp") { json(res, { servers: [] }); return; }
            if (path === "/__agentcanvas/pi/memories") { json(res, { enabled: false, memories: [] }); return; }
            if (path === "/__agentcanvas/pi/skills") { json(res, { revision: 1, skills: [] }); return; }
            if (path === "/__agentcanvas/pi/usage") { json(res, { entries: [] }); return; }
            json(res, {});
          });
        },
      },
    ],
    resolve: { dedupe: ["react", "react-dom"] },
  });

  const sendOrdinary = (value: unknown, end = false) => {
    assert.ok(state.ordinaryResponse, "expected ordinary live stream to be open");
    state.ordinaryResponse.write(`${JSON.stringify(value)}\n`);
    if (end) state.ordinaryResponse.end();
  };

  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await server.listen();
    browser = await chromium.launch({ executablePath: findHeadlessShell(), headless: true });
    const base = server.resolvedUrls!.local[0];

    await t.test("expiry closes open Observer evidence and clears cached Observer/learning state while active ordinary stream keeps streaming", async () => {
      state.expired = false;
      state.observerRunning = false;
      state.ordinaryResponse = undefined;
      state.observerResponse = undefined;
      state.ordinaryLiveOpened = 0;
      state.ordinaryLiveClosed = 0;

      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(10_000);
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", err => pageErrors.push(err.message));
      page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      try {
        await page.goto(`${base}observer-expiry-test`);
        await page.waitForFunction(() => Boolean((window as any).__controlPlaneSession?.getSnapshot()?.developerScope));

        // Wait for ordinary live stream to attach and open the ordinary conversation on screen.
        const deadline = Date.now() + 5_000;
        while (!state.ordinaryResponse && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.ok(state.ordinaryResponse, "ordinary conversation live stream should attach");

        await page.locator(".shell-agent", { hasText: BOT_NAMES.planner }).first().click();
        await page.waitForFunction(() => document.querySelector(".preview-frame")?.getAttribute("data-conversation-id") === "ordinary_live");
        await page.getByText("Ordinary chunk before expiry.").waitFor();
        assert.deepEqual(pageErrors, []);

        // Open Settings -> Developer, confirm learning state loaded, then open Observer evidence into Output panel.
        await page.locator(".shell-footer-button").first().click();
        await page.getByRole("dialog").waitFor();
        await page.locator(".settings-rail").getByRole("button", { name: "Developer", exact: true }).click();
        await page.getByText("SECRET-LEARNING-CANDIDATE").waitFor();
        await page.locator('[data-observer-finding="finding-expiry"]')
          .getByRole("button", { name: `${observerText("en", "evidence")} · ref-secret`, exact: true })
          .click();
        await page.getByText("SECRET-OBSERVER-EVIDENCE-BODY").waitFor();

        const epochBefore = await page.evaluate(() => (window as any).__controlPlaneSession.getSnapshot().epoch);
        const mountsBefore = await page.evaluate(() => (window as any).__mountCount);

        // Trigger natural control_session_expired (does NOT increment epoch).
        state.expired = true;
        await page.evaluate(async () => {
          await (window as any).__controlPlaneSession.request("/__agentcanvas/pi/config", { method: "POST" });
        });

        await page.locator(".control-auth-banner").waitFor();
        const after = await page.evaluate(() => ({
          snapshot: (window as any).__controlPlaneSession.getSnapshot(),
          mounts: (window as any).__mountCount,
        }));
        assert.equal(after.snapshot.authenticated, false);
        assert.equal(after.snapshot.developerScope, false);
        assert.equal(after.snapshot.code, "control_session_expired");
        assert.equal(after.snapshot.epoch, epochBefore, "natural expiry must not increment epoch");
        assert.equal(after.mounts, mountsBefore, "AgentApp must not remount on natural expiry");

        // Observer evidence body must be immediately closed and removed from the DOM.
        await page.waitForFunction(() => !(document.body.textContent ?? "").includes("SECRET-OBSERVER-EVIDENCE-BODY"));
        assert.equal(await page.getByText("SECRET-OBSERVER-EVIDENCE-BODY").count(), 0);
        assert.equal(await page.getByText("Private Observer diagnosis").count(), 0);
        assert.equal(await page.locator(".shell-agent", { hasText: "Observer" }).count(), 0);

        // Active ordinary conversation must stay active and keep streaming chunks uninterrupted.
        assert.equal(await page.locator(".preview-frame").getAttribute("data-conversation-id"), "ordinary_live");
        assert.equal(state.ordinaryLiveClosed, 0, "ordinary live stream must remain open after natural expiry");
        sendOrdinary(event("text.delta", "ordinary-run", { textId: "ord-a1", delta: " Ordinary chunk AFTER expiry!" }, 7));
        sendOrdinary(event("text.finished", "ordinary-run", { textId: "ord-a1" }, 8));
        sendOrdinary(event("run.finished", "ordinary-run", { status: "success" }, 9), true);
        await page.getByText("Ordinary chunk AFTER expiry!").waitFor();
        assert.equal(await page.getByText("Ordinary chunk before expiry.").count(), 1);

        // Verify Developer settings no longer displays Observer or Learning data.
        await page.locator(".control-auth-banner").getByRole("button").click();
        await page.getByRole("dialog").waitFor();
        assert.equal(await page.getByText("SECRET-LEARNING-CANDIDATE").count(), 0);
        assert.equal(await page.locator("[data-observer-settings]").count(), 0);
        assert.deepEqual(pageErrors, []);
      } catch (error) {
        if (pageErrors.length || consoleErrors.length) {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}`);
        }
        throw error;
      } finally {
        await page.close();
      }
    });

    await t.test("expiry clears active Observer diagnostic chat, aborts its live stream, wipes draft, and keeps background ordinary stream alive", async () => {
      state.expired = false;
      state.observerRunning = true;
      state.ordinaryResponse = undefined;
      state.observerResponse = undefined;
      state.ordinaryLiveOpened = 0;
      state.ordinaryLiveClosed = 0;
      state.observerLiveOpened = 0;
      state.observerLiveClosed = 0;

      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(10_000);
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", err => pageErrors.push(err.message));
      page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      try {
        await page.goto(`${base}observer-expiry-test`);
        await page.waitForFunction(() => Boolean((window as any).__controlPlaneSession?.getSnapshot()?.developerScope));

        const deadline = Date.now() + 5_000;
        while ((!state.ordinaryResponse || !state.observerResponse) && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(state.ordinaryResponse, "ordinary background live stream should attach");
        assert.ok(state.observerResponse, "Observer live stream should attach");

        // Open the active Observer diagnostic conversation on screen, type a private draft, and open evidence.
        await page.locator(".shell-agent", { hasText: "Observer" }).first().click();
        await page.waitForFunction(() => document.querySelector(".preview-frame")?.getAttribute("data-conversation-id") === "observer:diag-1");
        await page.getByText("SECRET-OBSERVER-CHAT-CONTENT").waitFor();
        assert.deepEqual(pageErrors, []);

        const composer = page.locator('textarea[name="prompt"]');
        await composer.fill("SECRET-OBSERVER-DRAFT");
        assert.equal(await composer.inputValue(), "SECRET-OBSERVER-DRAFT");

        await page.locator(".shell-footer-button").first().click();
        await page.getByRole("dialog").waitFor();
        await page.locator(".settings-rail").getByRole("button", { name: "Developer", exact: true }).click();
        await page.locator('[data-observer-finding="finding-expiry"]')
          .getByRole("button", { name: `${observerText("en", "evidence")} · ref-secret`, exact: true })
          .click();
        await page.getByText("SECRET-OBSERVER-EVIDENCE-BODY").waitFor();

        const epochBefore = await page.evaluate(() => (window as any).__controlPlaneSession.getSnapshot().epoch);
        const mountsBefore = await page.evaluate(() => (window as any).__mountCount);

        // Trigger natural control_session_expired.
        state.expired = true;
        await page.evaluate(async () => {
          await (window as any).__controlPlaneSession.request("/__agentcanvas/pi/config", { method: "POST" });
        });

        await page.locator(".control-auth-banner").waitFor();
        await page.waitForFunction(() => {
          const frame = document.querySelector(".preview-frame");
          const id = frame?.getAttribute("data-conversation-id") ?? "";
          const text = document.body.textContent ?? "";
          return !id.startsWith("observer:")
            && !text.includes("SECRET-OBSERVER-CHAT-CONTENT")
            && !text.includes("SECRET-OBSERVER-EVIDENCE-BODY")
            && !text.includes("Private Observer diagnosis");
        });

        const after = await page.evaluate(() => ({
          snapshot: (window as any).__controlPlaneSession.getSnapshot(),
          mounts: (window as any).__mountCount,
          conversationId: document.querySelector(".preview-frame")?.getAttribute("data-conversation-id"),
        }));
        assert.equal(after.snapshot.epoch, epochBefore, "natural expiry must preserve epoch");
        assert.equal(after.mounts, mountsBefore, "AgentApp must not remount");
        assert.equal(after.conversationId, "ordinary_live", "active view switches cleanly from evicted Observer chat to active ordinary conversation");
        assert.equal(await composer.inputValue(), "", "Observer draft must not leak into the fallback conversation");

        // Typing a draft after falling back from Observer to planner must persist planner (not assistant) in IndexedDB.
        await composer.fill("Planner draft after expiry");
        assert.equal(await composer.inputValue(), "Planner draft after expiry");
        const savedDraft = await page.waitForFunction(async () => {
          const db = await new Promise<IDBDatabase>((resolve, reject) => {
            const req = indexedDB.open("raytonebot-drafts", 1);
            req.onupgradeneeded = () => {
              if (!req.result.objectStoreNames.contains("drafts")) req.result.createObjectStore("drafts", { keyPath: "id" });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          });
          try {
            const record = await new Promise<any>((resolve, reject) => {
              const req = db.transaction("drafts").objectStore("drafts").get("ordinary_live");
              req.onsuccess = () => resolve(req.result);
              req.onerror = () => reject(req.error);
            });
            return record?.draft?.prompt === "Planner draft after expiry" ? record : null;
          } finally {
            db.close();
          }
        });
        const persistedRecord = await savedDraft.jsonValue() as { id: string; conversation: { id: string; agentPreset?: string }; draft: { prompt: string } };
        assert.equal(persistedRecord.id, "ordinary_live");
        assert.equal(persistedRecord.conversation.agentPreset, "planner", "fallback conversation preset must be restored to planner, not stale assistant");
        const storedPreset = await page.evaluate(() => JSON.parse(localStorage.getItem("raytonebot.agentSettings") ?? "{}").presetId);
        assert.equal(storedPreset, "planner", "persisted agentSettings.presetId must match fallback conversation");

        // Observer live stream must be aborted/closed, while ordinary background stream stays open and streams new chunks.
        const closeDeadline = Date.now() + 5_000;
        while (state.observerLiveClosed < 1 && Date.now() < closeDeadline) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.ok(state.observerLiveClosed >= 1, "Observer live stream must close on expiry");
        assert.equal(state.ordinaryLiveClosed, 0, "ordinary live stream must remain open after expiry");

        sendOrdinary(event("text.delta", "ordinary-run", { textId: "ord-a1", delta: " Background ordinary stream survived!" }, 7));
        sendOrdinary(event("text.finished", "ordinary-run", { textId: "ord-a1" }, 8));
        sendOrdinary(event("run.finished", "ordinary-run", { status: "success" }, 9), true);
        await page.getByText("Background ordinary stream survived!").waitFor();

        // Confirm aborted Observer stream never resurrects Observer conversation or errors.
        await page.waitForTimeout(150);
        const finalText = await page.evaluate(() => document.body.textContent ?? "");
        assert.equal(finalText.includes("SECRET-OBSERVER-CHAT-CONTENT"), false);
        assert.equal(finalText.includes("SECRET-OBSERVER-EVIDENCE-BODY"), false);
        assert.equal(finalText.includes("SECRET-OBSERVER-DRAFT"), false);
        assert.equal(finalText.includes("Private Observer diagnosis"), false);
        assert.deepEqual(pageErrors, []);
      } catch (error) {
        if (pageErrors.length || consoleErrors.length) {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}`);
        }
        throw error;
      } finally {
        await page.close();
      }
    });

    await t.test("expiry clears cached Observer search results and aborts in-flight pagination while keeping ordinary stream alive", async () => {
      state.expired = false;
      state.observerRunning = false;
      state.ordinaryResponse = undefined;
      state.observerResponse = undefined;
      state.searchMoreResponse = undefined;
      state.ordinaryLiveOpened = 0;
      state.ordinaryLiveClosed = 0;
      state.searchMoreOpened = 0;
      state.searchMoreAborted = 0;

      const page = await browser!.newPage({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" });
      page.setDefaultTimeout(10_000);
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on("pageerror", err => pageErrors.push(err.message));
      page.on("console", msg => { if (msg.type() === "error") consoleErrors.push(msg.text()); });
      try {
        await page.goto(`${base}observer-expiry-test`);
        await page.waitForFunction(() => Boolean((window as any).__controlPlaneSession?.getSnapshot()?.developerScope));

        const deadline = Date.now() + 5_000;
        while (!state.ordinaryResponse && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.ok(state.ordinaryResponse, "ordinary conversation live stream should attach");

        await page.locator(".shell-agent", { hasText: BOT_NAMES.planner }).first().click();
        await page.waitForFunction(() => document.querySelector(".preview-frame")?.getAttribute("data-conversation-id") === "ordinary_live");
        await page.getByText("Ordinary chunk before expiry.").waitFor();

        // Open right-panel history search in "all" scope via keyboard shortcut and search for Observer content.
        await page.keyboard.press("Control+k");
        const searchInput = page.locator(".session-history-search input");
        await searchInput.waitFor();
        await searchInput.fill("SECRET");

        const historyPanel = page.locator(".session-history-panel");
        await historyPanel.getByText("Private Observer diagnosis").waitFor();
        await historyPanel.getByText("SECRET-OBSERVER-SEARCH-SNIPPET").waitFor();
        const loadMoreBtn = historyPanel.getByRole("button", { name: "Load more", exact: true });
        await loadMoreBtn.waitFor();

        // Start an in-flight pagination request before triggering expiry.
        await loadMoreBtn.click();
        const moreDeadline = Date.now() + 5_000;
        while (state.searchMoreOpened < 1 && Date.now() < moreDeadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.equal(state.searchMoreOpened, 1, "expected in-flight search pagination request");

        const epochBefore = await page.evaluate(() => (window as any).__controlPlaneSession.getSnapshot().epoch);
        const mountsBefore = await page.evaluate(() => (window as any).__mountCount);

        // Trigger natural control_session_expired.
        state.expired = true;
        await page.evaluate(async () => {
          await (window as any).__controlPlaneSession.request("/__agentcanvas/pi/config", { method: "POST" });
        });

        await page.locator(".control-auth-banner").waitFor();
        await page.waitForFunction(() => {
          const text = document.body.textContent ?? "";
          return !text.includes("Private Observer diagnosis")
            && !text.includes("SECRET-OBSERVER-SEARCH-SNIPPET");
        });

        const abortDeadline = Date.now() + 5_000;
        while (state.searchMoreAborted < 1 && Date.now() < abortDeadline) await new Promise(resolve => setTimeout(resolve, 10));
        assert.ok(state.searchMoreAborted >= 1, "in-flight search pagination must abort on expiry");
        assert.equal(await historyPanel.getByText("Private Observer diagnosis").count(), 0);
        assert.equal(await historyPanel.getByText("SECRET-OBSERVER-SEARCH-SNIPPET").count(), 0);
        assert.equal(await historyPanel.getByRole("button", { name: "Load more", exact: true }).count(), 0);

        const after = await page.evaluate(() => ({
          snapshot: (window as any).__controlPlaneSession.getSnapshot(),
          mounts: (window as any).__mountCount,
          conversationId: document.querySelector(".preview-frame")?.getAttribute("data-conversation-id"),
        }));
        assert.equal(after.snapshot.authenticated, false);
        assert.equal(after.snapshot.developerScope, false);
        assert.equal(after.snapshot.code, "control_session_expired");
        assert.equal(after.snapshot.epoch, epochBefore, "natural expiry must not increment epoch");
        assert.equal(after.mounts, mountsBefore, "AgentApp must not remount");
        assert.equal(after.conversationId, "ordinary_live");
        assert.equal(state.ordinaryLiveClosed, 0, "ordinary live stream must remain open after expiry");

        sendOrdinary(event("text.delta", "ordinary-run", { textId: "ord-a1", delta: " Stream kept going after search cache clear!" }, 7));
        sendOrdinary(event("text.finished", "ordinary-run", { textId: "ord-a1" }, 8));
        sendOrdinary(event("run.finished", "ordinary-run", { status: "success" }, 9), true);
        await page.getByText("Stream kept going after search cache clear!").waitFor();
        assert.deepEqual(pageErrors, []);
      } catch (error) {
        if (pageErrors.length || consoleErrors.length) {
          throw new Error(`${error instanceof Error ? error.message : String(error)}\npageErrors=${JSON.stringify(pageErrors)}\nconsoleErrors=${JSON.stringify(consoleErrors)}`);
        }
        throw error;
      } finally {
        (state.searchMoreResponse as ServerResponse | undefined)?.end();
        await page.close();
      }
    });
  } finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
