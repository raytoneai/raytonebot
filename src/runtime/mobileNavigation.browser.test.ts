import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { findHeadlessShell } from "../pi/browser/browserService.ts";
import { piErrorTurnEvents } from "../pi/piErrorTurn.ts";
import { DEFAULT_BOTS } from "./botAppearance.ts";

test("mobile navigation keeps selection, editing and keyboard-visible controls separate", {
  skip: !findHeadlessShell() && "Chromium not installed", timeout: 90_000,
}, async t => {
  const cacheDir = mkdtempSync(join(tmpdir(), "rtb-mobile-navigation-"));
  const profiles = [{ id: "assistant", presetId: "assistant", name: "Raer", appearance: DEFAULT_BOTS.woman },
    { id: "planner", presetId: "planner", name: "Tony", appearance: DEFAULT_BOTS.man }];
  const events = [{ id: "done", runId: "mobile-run", seq: 1, ts: 1, type: "run.finished", payload: { status: "success" } }];
  const history = { id: "mobile_history", botId: "assistant", agentPreset: "assistant", title: "Mobile history", titleSource: "user", createdAt: Date.now(), updatedAt: Date.now(), eventCount: events.length, running: false };
  const failed = piErrorTurnEvents({ runId: "older-run", prompt: "Check status", message: "Model unavailable" });
  const older = { ...history, id: "older_history", title: "Older history", eventCount: failed.length, updatedAt: history.updatedAt - 1000 };
  const state = { available: true, cwd: "/tmp/mobile-test", running: false, tools: [], models: [], harnesses: [], provider: "deepseek", model: "deepseek-chat" };
  const server = await createServer({ configFile: false, cacheDir,
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
    optimizeDeps: { include: ["react", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
    plugins: [react(), {
      name: "mobile-test-libs",
      resolveId: id => id.startsWith("virtual:sandbox-lib/") ? `\0${id}` : undefined,
      load: id => id.startsWith("\0virtual:sandbox-lib/") ? "export const code=''; export const exports={};" : undefined,
    }, { name: "mobile-navigation-test", configureServer(vite) {
      vite.middlewares.use("/mobile-navigation-test", async (_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(await vite.transformIndexHtml("/mobile-navigation-test", `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module">
          import {createElement as h} from 'react'; import {createRoot} from 'react-dom/client';
          import {AgentApp} from '/src/agent-shell.tsx'; import {LocaleProvider} from '/src/i18n/LocaleContext.tsx';
          import {IconSetProvider} from '/src/agentmatrix/IconSetContext.tsx';
          import '/src/styles/app.css';
          createRoot(document.getElementById('root')).render(h(IconSetProvider,null,h(LocaleProvider,{initialLocale:'en'},h(AgentApp))));
        </script>`));
      });
      vite.middlewares.use((req, res, next) => {
        const path = new URL(req.url ?? "/", "http://test").pathname.replace("/__agentcanvas/pi", "");
        if (!req.url?.startsWith("/__agentcanvas/pi/")) return next();
        const responses: Record<string, unknown> = {
          "/auth/session": { authenticated: true, csrfToken: "mobile-test", developerScope: false, expiresAt: Date.now() + 3600_000 },
          "/state": state, "/config": state, "/session/new": state,
          "/bots": { revision: 1, profiles }, "/providers": { revision: 1 },
          "/conversations": { conversations: [history, older], unreadable: [] },
          "/conversations/mobile_history": { ...history, events },
          "/conversations/older_history": { ...older, events: failed },
          "/browser/state": { available: false }, "/channels": { channels: [] }, "/routines": { routines: [] },
          "/mcp": { servers: [] }, "/skills": { revision: 1, skills: [] }, "/memories": { enabled: false, memories: [] }, "/usage": { entries: [] },
        };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(responses[path] ?? {}));
      });
    } }], resolve: { dedupe: ["react", "react-dom"] },
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    await server.listen();
    browser = await chromium.launch({ executablePath: findHeadlessShell(), headless: true });
    const open = async (touch = true, width = 390) => {
      const page = await browser!.newPage({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch, reducedMotion: "reduce" });
      page.setDefaultTimeout(8_000);
      await page.goto(`${server.resolvedUrls!.local[0]}mobile-navigation-test`);
      await page.locator('.shell-agent[aria-label="Raer"]').waitFor({ state: "attached" });
      return page;
    };
    await t.test("drawer fills 240px and avatar taps never hit the 44px pencil", async () => {
      const page = await open();
      try {
        await page.locator('.preview-rail-float[data-side="left"]').tap();
        const drawer = page.locator('.compact-drawer[data-open="true"]');
        const rail = drawer.locator('.session-bot-rail');
        const width = await rail.evaluate(node => node.getBoundingClientRect().width);
        assert.equal(width, 240);
        assert.equal(await drawer.evaluate(node => node.getBoundingClientRect().width), width);
        const row = rail.locator('.shell-agent-row').first();
        const edit = row.locator('.shell-agent-edit');
        const buttonBox = (await row.locator('.shell-agent').boundingBox())!;
        const editBox = (await edit.boundingBox())!;
        assert.ok(editBox.width >= 44 && editBox.height >= 44);
        assert.ok(buttonBox.x + buttonBox.width <= editBox.x, 'selection and edit targets must not overlap');
        for (const ratio of [0.5, 0.9]) {
          const avatar = (await row.locator('.shell-agent-face').boundingBox())!;
          await page.touchscreen.tap(avatar.x + avatar.width * ratio, avatar.y + avatar.height / 2);
          assert.equal(await page.locator('.bot-editor-dialog').count(), 0);
          await page.locator('.preview-rail-float[data-side="left"]').tap();
        }
        await edit.tap();
        await page.locator('.bot-editor-dialog').waitFor();
        await page.getByPlaceholder('Name your Bot').fill('Unsaved draft');
        await page.getByRole('button', { name: 'Cancel', exact: true }).tap();
        await page.locator('.bot-editor-dialog').waitFor({ state: 'detached' });
        await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Edit Raer');
        assert.equal(await row.locator('.shell-agent').getAttribute('aria-label'), 'Raer');
        await rail.locator('.shell-agent[aria-label="Tony"]').tap();
        await page.locator('.compact-drawer[data-open="false"]').waitFor({ state: 'attached' });
        assert.equal(await page.getByRole('heading').filter({ hasText: 'Tony' }).count(), 1);
        assert.equal(await page.locator('.preview-rail-float[data-side="left"]').evaluate(node => node === document.activeElement), true);
      } finally { await page.close(); }
    });
    await t.test("drawer has an accessible close button at narrow and landscape sizes with normal motion", async () => {
      const page = await open();
      try {
        await page.emulateMedia({ reducedMotion: 'no-preference', colorScheme: 'dark' });
        await page.evaluate(() => localStorage.setItem('raytonebot.theme', 'warm-graphite'));
        await page.reload();
        await page.locator('.preview-frame[data-appearance="dark"]').waitFor();
        for (const [width, height] of [[320, 568], [640, 360]]) {
          await page.setViewportSize({ width, height });
          const opener = page.locator('.preview-rail-float[data-side="left"]');
          await opener.tap();
          const close = page.locator('.compact-drawer').getByRole('button', { name: 'Collapse sidebar', exact: true });
          await close.waitFor();
          await page.waitForFunction(() => getComputedStyle(document.querySelector('.compact-drawer')!).transform === 'none');
          const closeBox = (await close.boundingBox())!;
          assert.ok(closeBox.width >= 44 && closeBox.height >= 44, JSON.stringify({ box: closeBox, style: await close.evaluate(node => ({ width: getComputedStyle(node).width, height: getComputedStyle(node).height, transform: getComputedStyle(node).transform })) }));
          const brand = (await page.locator('.compact-drawer .session-rail-brand').boundingBox())!;
          assert.ok(brand.x + brand.width <= closeBox.x, 'brand and close button must not overlap');
          assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
          await close.tap();
          await page.waitForFunction(() => document.querySelector('.compact-drawer')?.getAttribute('data-open') === 'false'
            && document.activeElement?.getAttribute('aria-label') === 'Expand sidebar');
        }
      } finally { await page.close(); }
    });
    await t.test("touch context menus do not edit; the editor fits the visual viewport", async () => {
      const page = await open();
      try {
        await page.locator('.preview-rail-float[data-side="left"]').tap();
        await page.locator('.compact-drawer .session-rail-create').tap();
        await page.locator('.bot-editor-dialog').waitFor();
        await page.locator('.bot-editor-dialog').getByRole('button', { name: 'Close', exact: true }).tap();
        await page.locator('.bot-editor-dialog').waitFor({ state: 'detached' });
        for (const pointerType of ['touch', '']) {
          await page.locator('.shell-agent').first().evaluate((node, pointerType) => node.dispatchEvent(pointerType
            ? new PointerEvent('contextmenu', { bubbles: true, pointerType }) : new MouseEvent('contextmenu', { bubbles: true })), pointerType);
          await page.evaluate(() => new Promise(requestAnimationFrame));
          assert.equal(await page.locator('.bot-editor-dialog').count(), 0);
        }
        await page.locator('.compact-drawer .session-rail-create').tap();
        await page.locator('.bot-editor-dialog').waitFor();
        await page.evaluate(() => {
          Object.defineProperty(window.visualViewport, 'height', { configurable: true, value: 360 });
          Object.defineProperty(window.visualViewport, 'offsetTop', { configurable: true, value: 20 });
          window.visualViewport!.dispatchEvent(new Event('resize'));
        });
        await page.waitForFunction(() => document.documentElement.style.getPropertyValue('--app-viewport-height') === '360px');
        const dialog = (await page.locator('.bot-editor-dialog').boundingBox())!;
        const footer = (await page.locator('.bot-editor-footer').boundingBox())!;
        assert.ok(dialog.y >= 20 && dialog.y + dialog.height <= 380, JSON.stringify(dialog));
        assert.ok(footer.y + footer.height <= 380);
        for (const button of await page.locator('.bot-editor-footer button').all()) {
          assert.ok((await button.boundingBox())!.height >= 44);
        }
        await page.getByPlaceholder('Name your Bot').scrollIntoViewIfNeeded();
        await page.getByPlaceholder('Name your Bot').fill('Mobile Bot');
        const name = (await page.getByPlaceholder('Name your Bot').boundingBox())!;
        assert.ok(name.y >= dialog.y && name.y + name.height <= footer.y, 'field can be scrolled above the fixed footer');
        const font = await page.getByPlaceholder('Name your Bot').evaluate(node => parseFloat(getComputedStyle(node).fontSize));
        assert.ok(font >= 16, 'touch inputs must not trigger iOS focus zoom');
      } finally { await page.close(); }
    });
    await t.test("touch history actions and rename input stay usable", async () => {
      const page = await open();
      try {
        await page.locator('.preview-rail-float[data-side="right"]').tap();
        await page.getByRole('button', { name: 'Sessions', exact: true }).tap();
        const row = page.locator('.session-item-shell').filter({ hasText: 'Mobile history' }).first();
        await row.waitFor();
        const search = page.getByRole('searchbox', { name: 'Search chats' });
        const input = (await search.boundingBox())!;
        const icon = (await page.locator('.session-history-search > svg').boundingBox())!;
        assert.ok(icon.x + icon.width + 4 <= input.x, 'history search icon must leave space before input text');
        assert.ok((await page.locator('.session-history-search').boundingBox())!.height >= 44);
        await page.locator('.shell-profile-agent').dispatchEvent('contextmenu', { pointerType: 'touch' });
        await page.evaluate(() => new Promise(requestAnimationFrame));
        assert.equal(await page.locator('.bot-editor-dialog').count(), 0);
        for (const action of await row.locator('.session-item-delete').all()) {
          const box = (await action.boundingBox())!;
          assert.ok(box.width >= 44 && box.height >= 44, JSON.stringify(box));
        }
        await row.locator('.session-item-delete:not(.session-item-rename)').tap();
        const confirm = page.locator('.session-item-confirm');
        const following = page.locator('.session-item-shell').filter({ hasText: 'Older history' });
        assert.ok((await confirm.boundingBox())!.y + (await confirm.boundingBox())!.height <= (await following.boundingBox())!.y);
        assert.ok((await confirm.locator('.session-confirm-cancel').boundingBox())!.height >= 44);
        await confirm.locator('.session-confirm-cancel').tap();
        await row.locator('.session-item-rename').tap();
        assert.ok(await page.locator('.session-rename-input').evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 16);
        const rename = (await page.locator('.session-item-renaming').boundingBox())!;
        assert.ok(rename.y + rename.height <= (await following.boundingBox())!.y);
        await page.locator('.session-rename-input').press('Escape');
      } finally { await page.close(); }
    });
    for (const source of [history, older]) {
      await t.test(`opening ${source.title} keeps it available for reference`, async () => {
        const page = await open();
        try {
          await page.locator('.preview-rail-float[data-side="right"]').tap();
          await page.getByRole('button', { name: 'Sessions', exact: true }).tap();
          const loaded = page.waitForResponse(response => response.url().endsWith(`/conversations/${source.id}`));
          await page.locator(`[data-session-id="${source.id}"]`).tap();
          await loaded;
          await page.locator(`.preview-frame[data-conversation-id="${source.id}"]`).waitFor();
          if (source === older) await page.getByText("Check status", { exact: true }).waitFor();
          await page.getByRole('button', { name: 'New chat', exact: true }).tap();
          await page.getByRole('button', { name: 'Attach files', exact: true }).tap();
          await page.getByRole('menuitem', { name: 'Reference chat' }).tap();
          await page.getByRole('menuitem', { name: source.title, exact: true }).tap();
          await page.locator('.context-chip').getByText(source.title, { exact: true }).waitFor();
        } finally { await page.close(); }
      });
    }
    await t.test("desktop rail stays 72px, including just above the mobile breakpoint", async () => {
      const page = await open(false, 1280);
      try {
        const margin = await page.evaluate(() => innerWidth - document.querySelector('.preview-frame')!.getBoundingClientRect().width);
        for (const width of [1280, 820, 661]) {
          await page.setViewportSize({ width: width + margin, height: 844 });
          await page.waitForFunction(width => document.querySelector('.preview-frame')!.getBoundingClientRect().width === width
            && !document.querySelector('.preview-frame[data-compact="true"]'), width);
          const rail = page.locator('.preview-frame > .session-bot-rail');
          await rail.waitFor();
          assert.equal(await rail.evaluate(node => node.getBoundingClientRect().width), 72);
        }
        await page.locator('.shell-agent').first().click({ button: 'right' });
        await page.locator('.bot-editor-dialog').waitFor();
        await page.locator('.bot-editor-dialog').getByRole('button', { name: 'Close', exact: true }).click();
        await page.locator('.bot-editor-dialog').waitFor({ state: 'detached' });
        await page.setViewportSize({ width: 390, height: 844 });
        await page.locator('.preview-frame[data-compact="true"]').waitFor();
        await page.locator('.preview-rail-float[data-side="left"]').click();
        await page.waitForFunction(() => document.activeElement?.classList.contains('session-rail-brand'));
        const pencil = page.locator('.compact-drawer .shell-agent-edit').first();
        assert.equal(await pencil.evaluate(node => getComputedStyle(node).pointerEvents), 'none', 'invisible edit buttons cannot intercept clicks');
        await pencil.focus();
        assert.equal(await pencil.evaluate(node => getComputedStyle(node).pointerEvents), 'auto', 'keyboard focus reveals the pencil');
      } finally { await page.close(); }
    });
  } finally {
    await browser?.close();
    await server.close();
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
