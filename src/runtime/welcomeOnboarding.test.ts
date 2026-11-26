import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright-core";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import type { AgentUXEvent } from "@agent-ux/protocol";
import { featureError, featureText } from "../i18n/copy/features.ts";
import type { AppLocale } from "../i18n/locales.ts";
import { findHeadlessShell } from "../pi/browser/browserService.ts";
import { BOT_NAMES } from "./botProfiles.ts";
import { DEFAULT_BOTS } from "./botAppearance.ts";
import { taskRecovery } from "./taskRecovery.ts";

const locales: readonly AppLocale[] = ["en", "zh", "ja"];

test("featureError localizes missing-API-key diagnostics while preserving target identity and taskRecovery matching", () => {
  const cases: ReadonlyArray<{ raw: string; expectedFragments: readonly string[] }> = [
    { raw: "No API key for deepseek/deepseek-flash", expectedFragments: ["deepseek/deepseek-flash"] },
    { raw: "No API key for openai.", expectedFragments: ["openai"] },
    { raw: "No API key found for anthropic.", expectedFragments: ["anthropic"] },
    { raw: "Missing API key for gemini.", expectedFragments: ["gemini"] },
    { raw: "DeepSeek API key is not set. Enter it in settings, or set DEEPSEEK_API_KEY on the server.", expectedFragments: ["DeepSeek", "DEEPSEEK_API_KEY"] },
    { raw: "DeepSeek API key is not set.", expectedFragments: ["DeepSeek"] },
    { raw: "The configured model service has no API key.", expectedFragments: [] },
  ];

  for (const locale of locales) {
    for (const { raw, expectedFragments } of cases) {
      const localized = featureError(locale, raw);
      for (const fragment of expectedFragments) {
        assert.ok(localized.includes(fragment), `${locale}: expected "${localized}" to preserve "${fragment}"`);
      }
      if (locale === "zh") {
        assert.match(localized, /模型服务/);
      } else if (locale === "ja") {
        assert.match(localized, /API キー/);
      } else {
        assert.match(localized, /API key/i);
      }
      const event: AgentUXEvent = {
        protocol: "agent-ux",
        version: "0.1",
        id: "err-1",
        runId: "run-1",
        seq: 1,
        ts: 1,
        type: "run.error",
        payload: { message: localized },
      };
      assert.equal(taskRecovery([event])?.destination, "providers", `${locale}: taskRecovery must match "${localized}"`);
    }
    assert.equal(featureError(locale, "upstream diagnostic: 502"), "upstream diagnostic: 502");
  }
});

let ssrServer: ViteDevServer;
const ssrModules: Record<string, unknown> = {};

before(async () => {
  ssrServer = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  for (const path of ["components/agent-preview/ComposerFrame", "components/shell/ShellExtras", "agentmatrix/IconSetContext", "i18n/LocaleContext", "exported-project"]) {
    Object.assign(ssrModules, await ssrServer.ssrLoadModule(`/src/${path}`));
  }
});

after(async () => {
  await ssrServer?.close();
});

test("ComposerFrame renders setupNotice above .composer-shell only when isWelcome is true", () => {
  const ComposerFrame = ssrModules.ComposerFrame as React.ComponentType<Record<string, unknown>>;
  const ShellExtrasProvider = ssrModules.ShellExtrasProvider as React.ComponentType<{ value: Record<string, unknown>; children?: React.ReactNode }>;
  const IconSetProvider = ssrModules.IconSetProvider as React.ComponentType<{ children?: React.ReactNode }>;
  const LocaleProvider = ssrModules.LocaleProvider as React.ComponentType<{ initialLocale: AppLocale; children?: React.ReactNode }>;
  const project = ssrModules.project;

  const renderComposer = (isWelcome: boolean, withNotice: boolean, locale: AppLocale) => {
    const setupNotice = withNotice ? {
      message: featureText(locale, "Set up an API key for {provider} to start chatting.", { provider: "DeepSeek" }),
      actionLabel: featureText(locale, "Configure model service"),
      onAction: () => {},
    } : undefined;
    return renderToStaticMarkup(
      createElement(
        IconSetProvider,
        null,
        createElement(
          LocaleProvider,
          { initialLocale: locale },
          createElement(
            ShellExtrasProvider,
            { value: { setupNotice } },
            createElement(ComposerFrame, {
              project,
              modelOptions: [],
              isWelcome,
              onSubmit: () => {},
              onProviderChange: () => {},
              onModelChange: () => {},
            }),
          ),
        ),
      ),
    );
  };

  for (const locale of locales) {
    const welcomeHtml = renderComposer(true, true, locale);
    const noticeIndex = welcomeHtml.indexOf('class="composer-setup-notice"');
    const shellIndex = welcomeHtml.indexOf('class="composer-shell"');
    assert.ok(noticeIndex !== -1 && shellIndex !== -1 && noticeIndex < shellIndex, `${locale}: setupNotice renders right above .composer-shell`);
    assert.ok(welcomeHtml.includes("DeepSeek"));
    assert.ok(welcomeHtml.includes(featureText(locale, "Configure model service")));

    const activeChatHtml = renderComposer(false, true, locale);
    assert.equal(activeChatHtml.includes('class="composer-setup-notice"'), false, `${locale}: hidden once conversation has messages`);

    const omittedHtml = renderComposer(true, false, locale);
    assert.equal(omittedHtml.includes('class="composer-setup-notice"'), false, `${locale}: omitted when setupNotice is undefined`);
  }
});

test("AgentApp onboarding notice waits for provider load, suppresses duplicate rejection bubble, and avoids idle settings polling", {
  skip: !findHeadlessShell() && "Chromium not installed",
  timeout: 60_000,
}, async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "rtb-welcome-onboarding-"));
  let holdProviders = true;
  let releaseProviders = () => {};
  let providersStatus = 200;
  let providersBody: Record<string, unknown> = { revision: 1, providers: undefined, credentials: {} };
  let envKeys: string[] = [];
  const requestedPaths: string[] = [];
  const runtimeState = () => ({
    available: true,
    cwd: "/tmp/raytonebot-test",
    running: false,
    provider: "deepseek",
    model: "deepseek-flash",
    models: [],
    tools: [],
    harnesses: [],
    envKeys,
  });
  const botProfiles = [
    { id: "assistant", presetId: "assistant", name: BOT_NAMES.assistant, appearance: DEFAULT_BOTS.woman },
    { id: "planner", presetId: "planner", name: BOT_NAMES.planner, appearance: DEFAULT_BOTS.man },
    { id: "builder", presetId: "builder", name: BOT_NAMES.builder, appearance: DEFAULT_BOTS.boy },
  ];
  const pageHtml = `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module">
    import { createElement as h } from 'react';
    import { createRoot } from 'react-dom/client';
    import { AgentApp } from '/src/agent-shell.tsx';
    import { IconSetProvider } from '/src/agentmatrix/IconSetContext.tsx';
    import { LocaleProvider } from '/src/i18n/LocaleContext.tsx';
    import '/src/styles/app.css';
    const locale = new URLSearchParams(location.search).get('locale') || 'zh';
    createRoot(document.getElementById('root')).render(h(IconSetProvider, null, h(LocaleProvider, { initialLocale: locale }, h(AgentApp))));
  </script>`;
  const server = await createServer({
    root: process.cwd(),
    configFile: false,
    cacheDir,
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
    plugins: [react(), {
      name: "welcome-onboarding-test-libs",
      resolveId(id: string) { return id.startsWith("virtual:sandbox-lib/") ? `\0${id}` : undefined; },
      load(id: string) { return id.startsWith("\0virtual:sandbox-lib/") ? "export const code=''; export const exports={};" : undefined; },
    }, {
      name: "welcome-onboarding-test",
      configureServer(vite) {
        vite.middlewares.use("/welcome-onboarding-test", async (_req, res) => {
          res.setHeader("content-type", "text/html");
          res.end(await vite.transformIndexHtml("/welcome-onboarding-test", pageHtml));
        });
        vite.middlewares.use((req, res, next) => {
          const url = new URL(req.url ?? "/", "http://raytonebot.test");
          if (!url.pathname.startsWith("/__agentcanvas/pi")) { next(); return; }
          const path = url.pathname;
          requestedPaths.push(path);
          const json = (body: unknown, status = 200) => {
            res.statusCode = status;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify(body));
          };
          if (path === "/__agentcanvas/pi/providers") {
            if (holdProviders) {
              releaseProviders = () => json(providersBody, providersStatus);
              return;
            }
            json(providersBody, providersStatus);
            return;
          }
          if (path === "/__agentcanvas/pi/config") {
            json({ error: "No API key for deepseek/deepseek-flash" }, 400);
            return;
          }
          if (path === "/__agentcanvas/pi/state" || path === "/__agentcanvas/pi/session/new") { json(runtimeState()); return; }
          if (path === "/__agentcanvas/pi/conversations") { json({ conversations: [], unreadable: [] }); return; }
          if (path === "/__agentcanvas/pi/bots") { json({ revision: 1, profiles: botProfiles }); return; }
          if (path === "/__agentcanvas/pi/browser/state") { json({ available: false, running: false }); return; }
          json({});
        });
      },
    }],
    resolve: { dedupe: ["react", "react-dom"] },
  });

  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await server.listen();
    browser = await chromium.launch({ executablePath: findHeadlessShell(), headless: true });
    const base = server.resolvedUrls!.local[0];
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on("pageerror", err => pageErrors.push(err.message));
    try {
      await page.goto(`${base}welcome-onboarding-test?locale=zh`);
      await page.waitForFunction(() => Boolean(document.querySelector(".composer-shell")));
      // While /providers is still in flight, no onboarding notice flashes.
      assert.equal(await page.locator(".composer-setup-notice").count(), 0);
      releaseProviders();
      holdProviders = false;
      await page.locator(".composer-setup-notice").waitFor();
      assert.match(await page.locator(".composer-setup-notice").innerText(), /DeepSeek/);

      // Settings endpoints must NOT be polled while settings dialog is closed.
      const forbiddenIdleEndpoints = [
        "/__agentcanvas/pi/channels",
        "/__agentcanvas/pi/routines",
        "/__agentcanvas/pi/mcp",
        "/__agentcanvas/pi/memories",
        "/__agentcanvas/pi/skills",
        "/__agentcanvas/pi/learning",
        "/__agentcanvas/pi/usage",
        "/__agentcanvas/pi/vault",
      ];
      for (const endpoint of forbiddenIdleEndpoints) {
        assert.equal(requestedPaths.includes(endpoint), false, `expected ${endpoint} not to be polled while closed`);
      }

      // Clicking the action opens Settings on the providers section.
      await page.locator(".composer-setup-notice button").click();
      await page.locator(".settings-dialog").waitFor();
      assert.equal(await page.locator('.settings-rail-item[aria-current="page"]').innerText(), "模型服务");

      // Dirty provider changes still prompt before closing when closed from another section.
      await page.locator(".settings-dialog .settings-row-button").first().click();
      await page.locator('.settings-dialog input[type="password"]').first().fill("sk-unsaved-test");
      await page.locator(".settings-rail-item", { hasText: "权限" }).click();
      assert.equal(await page.locator('.settings-rail-item[aria-current="page"]').innerText(), "权限");
      await page.keyboard.press("Escape");
      await page.locator(".settings-dialog").getByRole("button", { name: "放弃并关闭" }).waitFor();
      assert.equal(await page.locator('.settings-rail-item[aria-current="page"]').innerText(), "模型服务");
      await page.locator(".settings-dialog").getByRole("button", { name: "保存并关闭" }).waitFor();
      assert.match(await page.locator(".settings-dialog .settings-status").innerText(), /有未保存的更改/);
      await page.locator(".settings-dialog").getByRole("button", { name: "放弃并关闭" }).click();
      await page.locator(".settings-dialog").waitFor({ state: "detached" });

      // Pre-acceptance prompt failure keeps draft in composer without a duplicate synthetic user bubble.
      await page.locator(".composer-frame textarea").fill("Check why key is missing");
      await page.locator(".composer-frame .send-button").click();
      await page.locator(".error-item").waitFor();
      assert.equal(await page.locator(".composer-frame textarea").inputValue(), "Check why key is missing");
      assert.equal(await page.locator(".chat-frame .message-user").count(), 0, "no duplicate user bubble when draft stays in composer");
      assert.match(await page.locator(".error-item").innerText(), /deepseek\/deepseek-flash/);
      assert.match(await page.locator(".error-item").innerText(), /模型服务/);
      await page.locator(".task-recovery").getByRole("button", { name: "检查模型服务" }).waitFor();
      assert.deepEqual(pageErrors, []);
    } finally {
      await page.close();
    }

    // With host env var present, onboarding notice stays hidden after initial load.
    envKeys = ["DEEPSEEK_API_KEY"];
    const envPage = await browser.newPage();
    try {
      await envPage.goto(`${base}welcome-onboarding-test?locale=en`);
      await envPage.waitForFunction(() => Boolean(document.querySelector(".composer-shell")));
      await envPage.waitForTimeout(100);
      assert.equal(await envPage.locator(".composer-setup-notice").count(), 0);
    } finally {
      await envPage.close();
    }

    // When /providers fails to load (status = "load-failed"), do not falsely prompt for an API key.
    envKeys = [];
    providersStatus = 500;
    providersBody = { error: "provider store unavailable" };
    const failedPage = await browser.newPage();
    try {
      await failedPage.goto(`${base}welcome-onboarding-test?locale=en`);
      await failedPage.waitForFunction(() => Boolean(document.querySelector(".composer-shell")));
      await failedPage.waitForTimeout(150);
      assert.equal(await failedPage.locator(".composer-setup-notice").count(), 0);
    } finally {
      await failedPage.close();
    }
  } finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
