import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chromium } from "playwright-core";
import { createServer } from "vite";
import { findHeadlessShell } from "../pi/browser/browserService.ts";

test("Agent environment settings use real refresh requests and preserve lifecycle, locale and mobile behavior", { skip: !findHeadlessShell() && "Chromium not installed", timeout: 90_000 }, async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), "rtb-environment-ui-"));
  const server = await createServer({ configFile: false, cacheDir,
    server: { host: "127.0.0.1", port: 0, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime"] },
    plugins: [{ name: "agent-environment-test", configureServer(vite) {
      vite.middlewares.use("/agent-environment-test", async (_req, res) => {
        res.setHeader("content-type", "text/html");
        res.end(await vite.transformIndexHtml("/agent-environment-test", `<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div><script type="module">
          import {createElement as h, useState} from 'react'; import {createRoot} from 'react-dom/client';
          import {SettingsDialog} from '/src/components/settings/SettingsDialog.tsx';
          import {LocaleProvider} from '/src/i18n/LocaleContext.tsx'; import {project} from '/src/exported-project.ts';
          import {getPiRuntimeState,getAgentInstallations,installAgentEngine} from '/src/pi/piClient.ts';
          import '/src/styles/app.css';
          const params = new URLSearchParams(location.search);
          function Probe() {
            const [open,setOpen] = useState(true);
            return h('main',null,h('button',{onClick:()=>setOpen(true)},'Open settings'),h(SettingsDialog,{
              open,onOpenChange:setOpen,initialSection:params.has('legacy')?'providers':'environment',
              project,isRunning:false,sessionKeys:{},onSessionKeyChange(){},onUpdateProvider(){},onSetDefaultProvider(){},
              onPermissionDefaultChange(){},themePreset:'soft-glass',onThemeChange(){},
              onCheckEnvironment:params.has('legacy')?undefined:async signal=>(await getPiRuntimeState(fetch,{refreshHarnesses:true,signal})).harnesses,
              agentInstaller:params.has('install')?{read:signal=>getAgentInstallations(signal),install:installAgentEngine}:undefined,
            }));
          }
          createRoot(document.getElementById('root')).render(h(LocaleProvider,{initialLocale:params.get('locale')||'en'},h(Probe)));
        </script>`));
      });
    } }],
  });
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const results = { available:true, cwd:"/fixture", running:false, models:[], tools:[], harnesses:[
    {id:"pi", available:true, checkedAt:Date.now()},
    {id:"claude-code", available:false, issue:"not_installed", error:"PRIVATE-PROCESS-ERROR"},
    {id:"codex", available:false, version:"0.1.0", issue:"version_mismatch"},
    {id:"dsh", available:false, version:"0.2.1-rc.2", issue:"isolation_not_enabled"},
  ] };
  try {
    await server.listen();
    browser = await chromium.launch({ executablePath:findHeadlessShell(), headless:true });
    const base = server.resolvedUrls!.local[0];
    for (const width of [1280,390]) for (const locale of ["en","zh","ja"]) {
      const page = await browser.newPage({ viewport:{width,height:900}, reducedMotion:"reduce" });
      const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
      let requests = 0, fail = false;
      await page.route("**/__agentcanvas/pi/state**", async route => {
        requests++;
        assert.equal(new URL(route.request().url()).searchParams.get("refreshHarnesses"),"1");
        await route.fulfill({status:fail?503:200,contentType:"application/json",body:JSON.stringify(fail?{error:"PRIVATE-PROCESS-ERROR"}:results)});
      });
      await page.goto(`${base}agent-environment-test?locale=${locale}`);
      const rows = page.locator(".settings-environment-row");
      await page.getByRole("region",{name:"Pi",exact:true}).getByText({en:"Ready",zh:"就绪",ja:"準備完了"}[locale]!,{exact:true}).waitFor();
      assert.equal(await rows.count(),4);
      assert.equal(await page.locator(".settings-environment-checked time").count(),1,"last checked timestamp renders once in header");
      assert.equal(await page.locator(".settings-environment-row time").count(),0,"last checked timestamp is not repeated per engine row");
      assert.equal(requests,1);
      assert.equal(await page.getByText("PRIVATE-PROCESS-ERROR").count(),0);
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
      const button = page.getByRole("button",{name:{en:"Check again",zh:"重新检查",ja:"再確認"}[locale]!,exact:true});
      await button.click();
      await page.waitForFunction(()=>!document.querySelector('.settings-agent-environment[aria-busy="true"]'));
      assert.equal(requests,2);
      fail = true; await button.click();
      await page.locator(".settings-agent-environment [role=alert]").waitFor();
      assert.equal(await rows.count(),4,"failed refresh retains the prior report");
      assert.equal(await page.getByText("PRIVATE-PROCESS-ERROR").count(),0);
      assert.deepEqual(errors,[]);
      await page.close();
    }
    const page = await browser.newPage();
    let pending!: (value: typeof results) => Promise<void>;
    let entered!: () => void;
    const firstEntered = new Promise<void>(resolve => { entered = resolve; });
    let calls = 0;
    await page.route("**/__agentcanvas/pi/state**", async route => {
      calls++;
      if(calls===1) await new Promise<void>(resolve => { pending=async value=>{await route.fulfill({status:200,contentType:"application/json",body:JSON.stringify(value)}).catch(()=>{});resolve();}; entered(); });
      else await route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({...results,harnesses:results.harnesses.map(item=>({...item,available:true,version:"fresh-result"}))})});
    });
    await page.goto(`${base}agent-environment-test`);
    await page.getByRole("button",{name:"Checking…",exact:true}).waitFor();
    await firstEntered;
    assert.equal(await page.getByRole("button",{name:"Checking…",exact:true}).isDisabled(),true);
    await page.getByRole("button",{name:"Close settings",exact:true}).click();
    await page.getByRole("button",{name:"Open settings",exact:true}).click();
    await page.getByText("fresh-result",{exact:false}).first().waitFor();
    await pending(results);
    assert.equal(await page.locator('.settings-environment-row .settings-status[data-tone="ok"]').count(),4,"closed visit cannot overwrite the new result");
    await page.goto(`${base}agent-environment-test?legacy=1`);
    await page.getByRole("dialog").waitFor();
    assert.equal(await page.getByRole("button",{name:"Agent environment",exact:true}).count(),0,"optional capability preserves older previews");
    await page.close();
    const installPage = await browser.newPage({viewport:{width:390,height:900}});
    let posts=0, checks=0;
    const view = {supported:true,plans:[{id:"dsh",packageName:"@deepseek-ai/dsh",version:"0.2.1-rc.2",command:"dsh",sourceUrl:"https://github.com/deepseek-ai/deepseek-harness"}],job:undefined as undefined | {id:string;engineId:string;status:string;phase:string;startedAt:number}};
    await installPage.route("**/__agentcanvas/pi/state**",async route=>{checks++;await route.fulfill({json:results});});
    await installPage.route("**/__agentcanvas/pi/agent-installations",async route=>{
      if(route.request().method()==="POST") {
        posts++;const request=route.request().postDataJSON();
        assert.deepEqual(Object.keys(request).sort(),["engineId","requestId"]);
        view.job={id:request.requestId,engineId:request.engineId,status:"running",phase:"downloading",startedAt:Date.now()};
      }
      await route.fulfill({status:route.request().method()==="POST"?202:200,json:view});
    });
    await installPage.goto(`${base}agent-environment-test?install=1&locale=en`);
    const dsh=installPage.getByRole("region",{name:"DeepSeek Harness",exact:true});
    await dsh.getByRole("button",{name:"Reinstall",exact:true}).click();
    await dsh.getByRole("button",{name:"Installing…",exact:true}).waitFor();
    assert.equal(posts,1);
    assert.equal(await installPage.getByRole("region",{name:"Pi",exact:true}).getByRole("button").count(),0);
    assert.equal(await installPage.getByRole("region",{name:"Pi",exact:true}).getByText("Included with this app.").count(),0);
    assert.equal(await dsh.getByRole("link",{name:"Official source"}).getAttribute("href"),view.plans[0].sourceUrl);
    await installPage.getByRole("button",{name:"Close settings",exact:true}).click();
    await installPage.getByRole("button",{name:"Open settings",exact:true}).click();
    await dsh.getByRole("button",{name:"Installing…",exact:true}).waitFor();
    const before=checks;view.job!.status="succeeded";view.job!.phase="complete";
    await dsh.getByText("Installation finished. Environment checks refreshed.",{exact:true}).waitFor();
    await installPage.waitForFunction(()=>!document.querySelector('.settings-agent-environment[aria-busy="true"]'));
    assert.ok(checks>before);
    assert.equal(posts,1,"closing, reopening and polling never replay installation");
    assert.equal(await installPage.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),true);
    await installPage.close();

    // Unconfirmed install retries reuse the same requestId until a clear terminal state, and auth failures surface distinct codes.
    const retryPage = await browser.newPage();
    const receivedIds: string[] = [];
    const retryView = { supported: true, plans: [{ id: "dsh", packageName: "@deepseek-ai/dsh", version: "0.2.1-rc.2", command: "dsh", sourceUrl: "https://github.com/deepseek-ai/deepseek-harness" }], job: undefined as undefined | { id: string; engineId: string; status: string; phase: string; startedAt: number } };
    let postAttempt = 0;
    await retryPage.route("**/__agentcanvas/pi/state**", async route => { await route.fulfill({ json: results }); });
    await retryPage.route("**/__agentcanvas/pi/agent-installations", async route => {
      if (route.request().method() === "POST") {
        postAttempt++;
        const request = route.request().postDataJSON();
        receivedIds.push(request.requestId);
        if (postAttempt === 1) {
          await route.fulfill({ status: 502, contentType: "application/json", body: JSON.stringify({ error: "gateway dropped" }) });
          return;
        }
        if (postAttempt === 2) {
          retryView.job = { id: request.requestId, engineId: request.engineId, status: "succeeded", phase: "complete", startedAt: Date.now() };
          await route.fulfill({ status: 202, json: retryView });
          return;
        }
        if (postAttempt === 3) {
          await route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: "Expired", code: "control_session_expired" }) });
          return;
        }
        if (postAttempt === 4) {
          await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: "Storage unavailable", code: "control_auth_unavailable" }) });
          return;
        }
      }
      await route.fulfill({ status: 200, json: retryView });
    });
    await retryPage.goto(`${base}agent-environment-test?install=1&locale=en`);
    const retryDsh = retryPage.getByRole("region", { name: "DeepSeek Harness", exact: true });
    await retryDsh.getByRole("button", { name: "Reinstall", exact: true }).click();
    await retryPage.getByText("Could not confirm installation status.", { exact: false }).waitFor();
    await retryDsh.getByRole("button", { name: "Reinstall", exact: true }).click();
    await retryDsh.getByText("Installation finished. Environment checks refreshed.", { exact: true }).waitFor();
    assert.equal(receivedIds.length, 2);
    assert.equal(receivedIds[0], receivedIds[1], "unconfirmed retry must reuse the same requestId for server-side dedup");
    await retryDsh.getByRole("button", { name: "Reinstall", exact: true }).click();
    await retryPage.getByRole("alert").getByText("Host authorization expired.", { exact: false }).waitFor();
    assert.equal(receivedIds.length, 3);
    assert.notEqual(receivedIds[2], receivedIds[1], "a new requestId is generated after reaching a clear terminal state");
    assert.equal(await retryPage.getByText("Could not confirm installation status.", { exact: false }).count(), 0, "auth errors must not be mapped to request_unconfirmed");
    await retryDsh.getByRole("button", { name: "Reinstall", exact: true }).click();
    await retryPage.getByRole("alert").getByText("Host authorization is unavailable.", { exact: true }).waitFor();
    assert.equal(await retryPage.getByText("Could not confirm installation status.", { exact: false }).count(), 0, "503 auth unavailable must not be mapped to request_unconfirmed");
    await retryPage.close();
  } finally { await browser?.close(); await server.close(); rmSync(cacheDir,{recursive:true,force:true}); }
});
