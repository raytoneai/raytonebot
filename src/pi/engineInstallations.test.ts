import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { withTestDeadline } from "./testSupport/withTestDeadline.ts";
import { createEngineInstallations, EngineInstallError, runHostInstaller, type EngineInstallBackend } from "./engineInstallations.ts";
import { createPiRuntimeController } from "./piRuntimeController.ts";

const plans: EngineInstallBackend["plans"] = [{ id:"dsh", packageName:"@deepseek-ai/dsh", version:"0.2.1-rc.2", command:"dsh", sourceUrl:"https://github.com/deepseek-ai/deepseek-harness" }];
const settled = async (service: ReturnType<typeof createEngineInstallations>) => {
  for(let i=0;i<100 && service.busy();i++) await new Promise(resolve=>setTimeout(resolve,5));
  assert.equal(service.busy(),false);
};

test("installation requests are fixed, idle-only, mutually exclusive and idempotent across completion/restart", async () => {
  const root = mkdtempSync(join(tmpdir(),"rtb-installs-"));
  let release!:()=>void, calls=0, checked=0, busy=false;
  const backend: EngineInstallBackend = {plans,async run(id,signal,progress){
    calls++; assert.equal(id,"dsh"); progress("downloading");
    await new Promise<void>((resolve,reject)=>{release=resolve;signal.addEventListener("abort",()=>reject(new Error("stopped")),{once:true});});
  }};
  const make=()=>createEngineInstallations({dataDir:root,isBusy:()=>busy,backend:()=>backend,check:async()=>{checked++;}});
  const service=make();
  try {
    assert.throws(()=>service.start("../../bin/sh",randomUUID()),(e:any)=>e.code==="invalid_request");
    assert.throws(()=>service.start("pi",randomUUID()),(e:any)=>e.code==="installer_unavailable");
    busy=true;assert.throws(()=>service.start("dsh",randomUUID()),(e:any)=>e.code==="runtime_busy");busy=false;
    assert.equal(calls,0);
    const request=randomUUID();assert.equal(service.start("dsh",request).job?.status,"running");
    assert.equal(service.start("dsh",request).job?.id,request);
    assert.throws(()=>service.start("dsh",randomUUID()),(e:any)=>e.code==="installer_busy");
    assert.throws(()=>service.start("codex",request),(e:any)=>e.code==="invalid_request");
    assert.equal(calls,1);assert.equal(statSync(join(root,"installations/state.json")).mode&0o077,0);
    release();await settled(service);assert.equal(checked,1);assert.equal(service.view().job?.status,"succeeded");
    const restarted=make();assert.equal(restarted.start("dsh",request).job?.status,"succeeded");assert.equal(calls,1);
    await restarted.dispose();
    service.start("dsh",randomUUID());await service.dispose();assert.equal(service.view().job?.status,"interrupted");
    assert.equal(checked,1,"cancelled installation never starts a post-install check");
  } finally {await service.dispose();rmSync(root,{recursive:true,force:true});}
});

test("interrupted records are never replayed and corrupted storage stays preserved and closed", async () => {
  const root=mkdtempSync(join(tmpdir(),"rtb-install-storage-"));
  const file=join(root,"installations/state.json");mkdirSync(join(root,"installations"));
  try {
    writeFileSync(file,JSON.stringify({jobs:[{id:randomUUID(),engineId:"dsh",status:"running",phase:"downloading",startedAt:Date.now()}]}));
    const service=createEngineInstallations({dataDir:root,isBusy:()=>false,check:async()=>{},backend:()=>({plans,run:async()=>{assert.fail("must not replay");}})});
    assert.equal(service.view().job?.status,"interrupted");await service.dispose();
    writeFileSync(file,"broken-original");
    const broken=createEngineInstallations({dataDir:root,isBusy:()=>false,check:async()=>{}});
    assert.throws(()=>broken.view(),(e:any)=>e.code==="storage_unavailable");
    assert.throws(()=>broken.start("dsh",randomUUID()),(e:any)=>e.code==="storage_unavailable");
    assert.equal(readFileSync(file,"utf8"),"broken-original");await broken.dispose();
  } finally {rmSync(root,{recursive:true,force:true});}
});

test("new runtime work cannot enter the installation maintenance window", async () => {
  const root=mkdtempSync(join(tmpdir(),"rtb-install-gate-"));
  const runtime=createPiRuntimeController({cwd:root,dataDir:join(root,"data"),hostMaintenance:()=>true,bridgeFactory:async()=>{assert.fail("must not enter an engine");}});
  try {
    assert.equal(runtime.health().activeInstalls,1);assert.equal(runtime.health().busy,true);
    await assert.rejects(runtime.runPrompt({prompt:"hello"},()=>{}),/installation is in progress/);
    assert.equal(runtime.health().activeRuns,0);
  } finally {await runtime.dispose();rmSync(root,{recursive:true,force:true});}
});

test("failed installation keeps failure metadata and never claims it ran the final check", async () => {
  const root=mkdtempSync(join(tmpdir(),"rtb-install-failure-"));
  const service=createEngineInstallations({dataDir:root,isBusy:()=>false,check:async()=>{assert.fail("must not check failed installation");},backend:()=>({plans,run:async()=>{throw new EngineInstallError("download_failed");}})});
  try{service.start("dsh",randomUUID());await settled(service);assert.equal(service.view().job?.code,"download_failed");assert.equal(service.view().job?.status,"failed");}
  finally{await service.dispose();rmSync(root,{recursive:true,force:true});}
});

test("runHostInstaller preserves install_timeout when helper emits interrupted after stdin EOF", async () => {
  const script = `
    process.stdout.write(JSON.stringify({ phase: "downloading" }) + "\\n");
    process.stdin.resume();
    process.stdin.on("end", () => {
      process.stdout.write(JSON.stringify({ phase: "failed", code: "interrupted" }) + "\\n");
      process.exit(1);
    });
  `;
  const phases: string[] = [];
  await assert.rejects(
    runHostInstaller("dsh", new AbortController().signal, phase => phases.push(phase), {
      timeoutMs: 40,
      command: process.execPath,
      args: ["-e", script],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    }),
    (error: unknown) => error instanceof EngineInstallError && error.code === "install_timeout",
  );
  assert.deepEqual(phases, ["downloading"]);

  // Explicit abort (without timeout) still reports interrupted.
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  await assert.rejects(
    runHostInstaller("dsh", controller.signal, () => {}, {
      timeoutMs: 5_000,
      command: process.execPath,
      args: ["-e", script],
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
    }),
    (error: unknown) => error instanceof EngineInstallError && error.code === "interrupted",
  );
});

test("dispose finishes within its bounded timeout even if an installation backend hangs", async () => {
  const root = mkdtempSync(join(tmpdir(), "rtb-install-dispose-"));
  const service = createEngineInstallations({
    dataDir: root,
    isBusy: () => false,
    check: async () => {},
    disposeTimeoutMs: 50,
    backend: () => ({ plans, run: () => new Promise<void>(() => {}) }),
  });
  try {
    service.start("dsh", randomUUID());
    const start = Date.now();
    await withTestDeadline(service.dispose(), "installer disposal", 1000);
    const elapsed = Date.now() - start;
    assert.ok(elapsed < 1000, `dispose should be bounded; took ${elapsed}ms`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
