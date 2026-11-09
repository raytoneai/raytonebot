import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { findHeadlessShell } from "../pi/browser/browserService.ts";

test("agent environment refresh coordinates installation reads, completion and stale visits", { skip: !findHeadlessShell() && "Chromium not installed", timeout: 60_000 }, async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "rtb-environment-refresh-"));
  const server = await createServer({ configFile: false, cacheDir,
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
    plugins: [{ name: "agent-environment-refresh-test", configureServer(vite) {
      vite.middlewares.use("/agent-environment-refresh-test", async (_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(await vite.transformIndexHtml("/agent-environment-refresh-test", `<div id="root"></div><script type="module">
          import {createElement as h,useState} from 'react'; import {createRoot} from 'react-dom/client';
          import {useAgentEnvironment} from '/src/runtime/useAgentEnvironment.ts';
          const mode=new URLSearchParams(location.search).get('mode')||'historical';
          const probe={mode,mounted:false,active:false,reads:0,checks:0,events:[],pendingReads:{}};
          probe.resolveRead=(index,value)=>{const pending=probe.pendingReads[index];if(pending){delete probe.pendingReads[index];pending.resolve(value);}};
          probe.rejectRead=(index,error)=>{const pending=probe.pendingReads[index];if(pending){delete probe.pendingReads[index];pending.reject(error||new Error('read failed'));}};
          window.__probe=probe;
          if(mode==='read-timeout'){const timeout=AbortSignal.timeout.bind(AbortSignal);AbortSignal.timeout=ms=>{probe.timeoutMs=ms;return timeout(20);};}
          const installer={read(signal){const index=++probe.reads;probe.events.push({type:'read-start',index});return new Promise((resolve,reject)=>{probe.pendingReads[index]={resolve(value){probe.events.push({type:'read-end',index});resolve(value);},reject(error){probe.events.push({type:'read-error',index});reject(error);}};signal.addEventListener('abort',()=>{probe.events.push({type:'read-abort',index});if(mode==='read-timeout')reject(signal.reason);},{once:true});});},install:async()=>mode==='install-abort'?await new Promise(resolve=>{probe.finishInstall=resolve;}):({supported:true,plans:[]})};
          function Probe(){const [active,setActive]=useState(true);const check=async signal=>{const index=++probe.checks;probe.events.push({type:'check-start',index});if(signal.aborted)throw signal.reason||new Error('aborted');await Promise.resolve();if(signal.aborted)throw signal.reason||new Error('aborted');probe.events.push({type:'check-end',index});return[];};const state=useAgentEnvironment(active,check,mode==='no-installer'?undefined:installer);probe.active=active;probe.state=state;probe.setActive=setActive;probe.mounted=true;return h('div',null,h('span',{id:'state'},String(active)+':'+String(state.busy)),h('button',{id:'install',onClick:()=>void state.install?.('dsh')},'Install'));}
          createRoot(document.getElementById('root')).render(h(Probe));
        </script>`));
      });
    } }],
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const terminal = { supported: true, plans: [], job: { id: "historical-job", engineId: "dsh", status: "succeeded", phase: "complete", startedAt: 1 } };
  const running = { supported: true, plans: [], job: { id: "running-job", engineId: "dsh", status: "running", phase: "downloading", startedAt: 1 } };
  const runningTerminal = { supported: true, plans: [], job: { id: "running-job", engineId: "dsh", status: "succeeded", phase: "complete", startedAt: 1 } };
  const planView = { supported: true, plans: [{ id: "dsh", packageName: "@deepseek-ai/dsh", version: "0.2.1-rc.2", command: "dsh", sourceUrl: "https://github.com/deepseek-ai/deepseek-harness" }] };
  try {
    await server.listen(); browser = await chromium.launch({ executablePath: findHeadlessShell(), headless: true });
    const base = server.resolvedUrls!.local[0];
    const open = async (mode: string) => {
      const page = await browser!.newPage(); const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.goto(`${base}agent-environment-refresh-test?mode=${mode}`);
      await page.waitForFunction(() => Boolean((window as any).__probe?.mounted));
      return { page, errors };
    };
    const waitForCheck = (page: import("playwright-core").Page, count: number) => page.waitForFunction(expected => {
      const probe = (window as any).__probe;
      return probe.checks === expected && probe.events.filter((event: { type: string }) => event.type === "check-end").length === expected;
    }, count);

    {
      const { page, errors } = await open("historical");
      await page.waitForFunction(() => (window as any).__probe.reads === 1);
      assert.equal(await page.evaluate(() => (window as any).__probe.checks), 0);
      await page.evaluate(value => (window as any).__probe.resolveRead(1, value), terminal);
      await waitForCheck(page, 1);
      await page.waitForTimeout(50);
      assert.equal(await page.evaluate(() => (window as any).__probe.checks), 1, "historical terminal jobs trigger one environment check");
      assert.deepEqual(await page.evaluate(() => (window as any).__probe.events.map((event: { type: string }) => event.type)), ["read-start", "read-end", "check-start", "check-end"]);
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("initial-completed");
      await page.waitForFunction(() => (window as any).__probe.reads === 1);
      await page.evaluate(value => { const probe = (window as any).__probe; probe.events.push({ type: "job-completed" }); probe.resolveRead(1, value); }, terminal);
      await waitForCheck(page, 1);
      const events = await page.evaluate(() => (window as any).__probe.events as { type: string }[]);
      assert.ok(events.findIndex(event => event.type === "job-completed") < events.findIndex(event => event.type === "check-start"), "initial refresh waits for the installation read");
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("running-terminal");
      await page.waitForFunction(() => (window as any).__probe.reads === 1);
      await page.evaluate(value => (window as any).__probe.resolveRead(1, value), running);
      await waitForCheck(page, 1);
      await page.waitForFunction(() => (window as any).__probe.reads === 2, undefined, { timeout: 4_000 });
      assert.equal(await page.evaluate(() => (window as any).__probe.checks), 1);
      await page.evaluate(value => { const probe = (window as any).__probe; probe.events.push({ type: "job-completed" }); probe.resolveRead(2, value); }, runningTerminal);
      await waitForCheck(page, 2);
      assert.equal(await page.evaluate(() => (window as any).__probe.checks), 2, "running-to-terminal polling refreshes the environment");
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("close-reopen");
      await page.waitForFunction(() => (window as any).__probe.reads === 1);
      await page.evaluate(() => (window as any).__probe.setActive(false));
      await page.waitForFunction(() => (window as any).__probe.active === false);
      await page.evaluate(() => (window as any).__probe.setActive(true));
      await page.waitForFunction(() => (window as any).__probe.active === true && (window as any).__probe.reads === 2);
      await page.evaluate(value => (window as any).__probe.resolveRead(1, value), terminal);
      await page.waitForTimeout(50);
      assert.equal(await page.evaluate(() => (window as any).__probe.checks), 0, "a late initial poll cannot refresh the reopened visit");
      await page.evaluate(value => (window as any).__probe.resolveRead(2, value), terminal);
      await waitForCheck(page, 1);
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("read-failure");
      await page.waitForFunction(() => (window as any).__probe.reads === 1);
      await page.evaluate(() => (window as any).__probe.rejectRead(1));
      await waitForCheck(page, 1);
      assert.equal(await page.evaluate(() => (window as any).__probe.state.installationError), "request_unconfirmed");
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("read-timeout");
      await waitForCheck(page, 1);
      assert.equal(await page.evaluate(() => (window as any).__probe.timeoutMs), 15_000);
      assert.equal(await page.evaluate(() => (window as any).__probe.state.installationError), "request_unconfirmed");
      assert.ok(await page.evaluate(() => (window as any).__probe.events.some((event: { type: string }) => event.type === "read-abort")));
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("install-abort");
      await page.waitForFunction(() => (window as any).__probe.reads === 1);
      await page.evaluate(value => (window as any).__probe.resolveRead(1, value), planView);
      await waitForCheck(page, 1);
      await page.evaluate(() => (window as any).__probe.setActive(false));
      await page.waitForFunction(() => (window as any).__probe.active === false);
      await page.evaluate(() => (window as any).__probe.setActive(true));
      await page.waitForFunction(() => (window as any).__probe.active === true && (window as any).__probe.reads === 2);
      await page.locator("#install").click();
      await page.waitForFunction(() => Boolean((window as any).__probe.state?.installing));
      await page.waitForFunction(() => (window as any).__probe.events.some((event: { type: string; index?: number }) => event.type === "read-abort" && event.index === 2));
      await page.evaluate(value => (window as any).__probe.finishInstall(value), planView);
      await page.waitForFunction(() => (window as any).__probe.reads === 3);
      await page.evaluate(value => (window as any).__probe.resolveRead(3, value), planView);
      await waitForCheck(page, 2);
      assert.equal(await page.evaluate(() => (window as any).__probe.checks), 2, "an install-aborted initial poll still gets an environment check");
      assert.deepEqual(errors, []);
      await page.close();
    }

    {
      const { page, errors } = await open("no-installer");
      await waitForCheck(page, 1);
      assert.equal(await page.evaluate(() => (window as any).__probe.reads), 0);
      assert.deepEqual(errors, []);
      await page.close();
    }
  } finally {
    await browser?.close(); await server.close(); rmSync(cacheDir, { recursive: true, force: true });
  }
});
