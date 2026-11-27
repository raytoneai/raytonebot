import { spawn } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isAgentHarnessId } from "./harnessCatalog.ts";
import { readSettingsFile } from "./settingsFile.ts";
import { ENGINE_INSTALL_CODES, ENGINE_INSTALL_PHASES, type EngineInstallCode, type EngineInstallJob, type EngineInstallPhase, type EngineInstallPlan, type EngineInstallView } from "./engineInstallationTypes.ts";

const HELPER = "/usr/local/sbin/raytonebot-install-engine";
const CATALOG = "/etc/raytonebot-engine-installers.json";
const requestIdValid = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);

export class EngineInstallError extends Error {
  readonly code: EngineInstallCode;
  readonly status: number;
  constructor(code: EngineInstallCode, status = 400) { super(code); this.code = code; this.status = status; }
}
export type EngineInstallBackend = { plans: EngineInstallPlan[]; run(id: string, signal: AbortSignal, progress: (phase: EngineInstallPhase) => void): Promise<void> };

function hostBackend(): EngineInstallBackend | undefined {
  if (process.platform !== "linux") return;
  try {
    for (const path of [HELPER, CATALOG]) {
      const info = lstatSync(path);
      if (!info.isFile() || info.uid !== 0 || info.mode & 0o022) return;
    }
    const data = JSON.parse(readFileSync(CATALOG, "utf8"));
    if (data.schemaVersion !== 1 || !Array.isArray(data.engines) || data.engines.length > 50 || !data.engines.every((p: EngineInstallPlan) =>
      p && isAgentHarnessId(p.id) && p.id !== "pi" && /^@[a-z0-9-]+\/[a-z0-9-]+$/.test(p.packageName) && /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(p.version) && /^[a-z][a-z0-9-]{0,31}$/.test(p.command) && /^https:\/\//.test(p.sourceUrl))) return;
    return { plans: data.engines, run: runHostInstaller };
  } catch { return; }
}

export type HostInstallerOptions = {
  timeoutMs?: number;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
};

export function runHostInstaller(
  id: string,
  signal: AbortSignal,
  progress: (phase: EngineInstallPhase) => void,
  options: HostInstallerOptions = {},
): Promise<void> {
  return new Promise((resolve, reject) => {
    const command = options.command ?? "/usr/bin/sudo";
    const args = options.args ?? ["-n", HELPER, id];
    const env = options.env ?? { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" };
    const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "ignore"] });
    let buffer = "", received = 0, failure: EngineInstallCode | undefined, complete = false;
    const abort = () => child.stdin.end(); // EOF is the root helper's private cancellation signal.
    const timer = setTimeout(() => { failure = "install_timeout"; abort(); }, options.timeoutMs ?? 360_000);
    signal.addEventListener("abort", abort, { once: true });
    child.stdin.on("error", () => {});
    if (signal.aborted) abort();
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      received += Buffer.byteLength(chunk);
      if (received > 64 * 1024) { if (failure !== "install_timeout") failure = "install_failed"; abort(); return; }
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        try {
          const event = JSON.parse(line);
          if (event.phase === "failed") {
            const code: EngineInstallCode = ENGINE_INSTALL_CODES.includes(event.code) ? event.code : "install_failed";
            if (failure !== "install_timeout") failure = code;
          } else if (ENGINE_INSTALL_PHASES.includes(event.phase)) {
            complete ||= event.phase === "complete";
            progress(event.phase);
          }
        } catch { if (failure !== "install_timeout") failure = "install_failed"; abort(); }
      }
    });
    const cleanup = () => { clearTimeout(timer); signal.removeEventListener("abort", abort); };
    child.once("error", () => { cleanup(); reject(new EngineInstallError("installer_unavailable", 503)); });
    child.once("close", code => {
      cleanup();
      if (failure === "install_timeout") reject(new EngineInstallError("install_timeout", 503));
      else if (signal.aborted) reject(new EngineInstallError("interrupted", 409));
      else if (code !== 0 || failure || !complete) reject(new EngineInstallError(failure ?? "install_failed", 503));
      else resolve();
    });
  });
}

/** One bounded host task; durable request IDs prevent uncertain POST retries reinstalling twice. */
export function createEngineInstallations(options: { dataDir: string; isBusy(): boolean; check(): Promise<unknown>; backend?: () => EngineInstallBackend | undefined; disposeTimeoutMs?: number }) {
  const file = join(options.dataDir, "installations", "state.json");
  const loaded = readSettingsFile<{ jobs: EngineInstallJob[] }>(file, value => Array.isArray(value.jobs) && value.jobs.length <= 20 && value.jobs.every(job =>
    job && requestIdValid(job.id) && isAgentHarnessId(job.engineId) && ["running", "succeeded", "failed", "interrupted"].includes(job.status)
    && ENGINE_INSTALL_PHASES.includes(job.phase) && Number.isFinite(job.startedAt) && (job.code === undefined || ENGINE_INSTALL_CODES.includes(job.code))));
  let jobs = loaded.data?.jobs ?? [], storageFailed = Boolean(loaded.error), disposed = false;
  let active: { abort: AbortController; done: Promise<void> } | undefined;
  const backend = options.backend ?? hostBackend;
  const save = () => {
    if (storageFailed) throw new EngineInstallError("storage_unavailable", 503);
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(`${file}.tmp`, JSON.stringify({ jobs }), { mode: 0o600 }); renameSync(`${file}.tmp`, file);
    } catch { storageFailed = true; throw new EngineInstallError("storage_unavailable", 503); }
  };
  if (!storageFailed && jobs.some(job => job.status === "running")) {
    jobs = jobs.map(job => job.status === "running" ? { ...job, status: "interrupted", endedAt: Date.now(), code: "interrupted" } : job);
    try { save(); } catch { /* Keep the host available; this feature remains fail-closed. */ }
  }
  const view = (): EngineInstallView => {
    if (storageFailed) throw new EngineInstallError("storage_unavailable", 503);
    const capability = backend();
    return { supported: Boolean(capability), plans: structuredClone(capability?.plans ?? []), ...(jobs.length ? { job: structuredClone(jobs.at(-1)!) } : {}) };
  };
  return {
    view,
    busy: () => Boolean(active),
    start(engineId: unknown, requestId: unknown) {
      if (storageFailed) throw new EngineInstallError("storage_unavailable", 503);
      if (!requestIdValid(requestId) || !isAgentHarnessId(engineId)) throw new EngineInstallError("invalid_request");
      const previous = jobs.find(job => job.id === requestId);
      if (previous) {
        if (previous.engineId !== engineId) throw new EngineInstallError("invalid_request");
        return { ...view(), job: structuredClone(previous) };
      }
      if (disposed || active) throw new EngineInstallError("installer_busy", 409);
      const capability = backend();
      if (!capability?.plans.some(plan => plan.id === engineId)) throw new EngineInstallError("installer_unavailable", 503);
      if (options.isBusy()) throw new EngineInstallError("runtime_busy", 409);
      const job: EngineInstallJob = { id: requestId, engineId, status: "running", phase: "starting", startedAt: Date.now() };
      jobs = [...jobs.slice(-19), job]; save();
      const abort = new AbortController();
      const slot = { abort, done: Promise.resolve() }; active = slot;
      slot.done = (async () => {
        try {
          await capability.run(engineId, abort.signal, phase => { if (!abort.signal.aborted) { job.phase = phase; save(); } });
          abort.signal.throwIfAborted();
          job.phase = "checking"; save();
          await options.check();
          abort.signal.throwIfAborted(); job.phase = "complete"; job.status = "succeeded";
        } catch (error) {
          job.code = error instanceof EngineInstallError && error.code === "install_timeout" ? "install_timeout"
            : abort.signal.aborted ? "interrupted"
            : error instanceof EngineInstallError ? error.code : "install_failed";
          job.status = job.code === "interrupted" ? "interrupted" : "failed";
        } finally {
          job.endedAt = Date.now();
          try { save(); } finally { if (active === slot) active = undefined; }
        }
      })().catch(() => { /* A storage failure is exposed by view; never retry installation. */ });
      return view();
    },
    async dispose() {
      disposed = true;
      const current = active;
      if (!current) return;
      current.abort.abort();
      const timeoutMs = options.disposeTimeoutMs ?? 10_000;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          current.done,
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, timeoutMs);
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
  };
}
