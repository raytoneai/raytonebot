import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createServer } from "vite";
import { chromium } from "playwright-core";
import { findHeadlessShell } from "../pi/browser/browserService.ts";

test("the actual preview hook loads fixture modules only on opt-in and every built-in stream remains selectable", {
  skip: !findHeadlessShell() && "Chromium not installed",
  timeout: 60_000,
}, async t => {
  const browser = await chromium.launch({ executablePath: findHeadlessShell()!, headless: true });
  let streamCount = 0;
  try {
    for (const development of [true, false]) {
      const cacheDir = mkdtempSync(join(tmpdir(), "rtb-fixture-contract-"));
      const vite = await createServer({
        configFile: false,
        cacheDir,
        define: { "import.meta.env.DEV": JSON.stringify(development) },
        server: { host: "127.0.0.1", port: 0 },
        plugins: [{
          name: "fixture-contract-page",
          configureServer(server) {
            server.middlewares.use(async (req, res, next) => {
              if (!req.url?.startsWith("/__fixture_contract")) return next();
              res.setHeader("Content-Type", "text/html");
              res.end(await server.transformIndexHtml(req.url, `<div id="root"></div><script type="module">
                import React from 'react';
                import {createRoot} from 'react-dom/client';
                import {useEventSource} from '/src/event-source.ts';
                function Probe(){const state=useEventSource();React.useEffect(()=>{window.fixture=state},[state]);return React.createElement('span',null,state.events.length)}
                createRoot(document.getElementById('root')).render(React.createElement(Probe));
              </script>`));
            });
          },
        }],
        optimizeDeps: { noDiscovery: true, entries: [], include: ["react", "react-dom/client"] },
      });
      try {
        await vite.listen();
        const origin = vite.resolvedUrls!.local[0];
        for (const [query, expected] of [["", false], ["?devtools=0", false], ["?devtools=1", development], ["?devtools=true", development], ["?stream=basic-text", true]] as const) {
          const page = await browser.newPage();
          const requests: string[] = [];
          const errors: string[] = [];
          page.on("request", request => requests.push(request.url()));
          page.on("pageerror", error => errors.push(error.message));
          try {
            await page.goto(`${origin}__fixture_contract${query}`);
            await page.waitForFunction(() => Boolean((window as any).fixture));
            if (expected) await page.waitForFunction(() => (window as any).fixture.streams.length > 0);
            assert.equal(requests.some(url => url.includes("/src/demo-events")), expected, `${development}: ${query}`);
            if (development && query === "?devtools=1") {
              const streams = await page.evaluate(() => (window as any).fixture.streams.map((item: any) => item.id) as string[]);
              assert.ok(streams.length > 0);
              for (const id of streams) {
                await page.evaluate(id => (window as any).fixture.setStreamId(id), id);
                await page.waitForFunction(id => (window as any).fixture.streamId === id && (window as any).fixture.events.length > 0, id);
              }
              streamCount = streams.length;
            }
            assert.deepEqual(errors, []);
          } finally { await page.close(); }
        }
      } finally { await vite.close(); rmSync(cacheDir, { recursive: true, force: true }); }
    }
    assert.ok(streamCount > 0);
    t.diagnostic(`Selected all ${streamCount} built-in streams through useEventSource.`);
  } finally { await browser.close(); }
});
