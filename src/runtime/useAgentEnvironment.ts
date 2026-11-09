import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentHarnessId, AgentHarnessStatus } from "../pi/harnessCatalog";
import { ENGINE_INSTALL_CODES, type EngineInstallCode, type EngineInstallView } from "../pi/engineInstallationTypes";

export type AgentEnvironmentCheck = (signal: AbortSignal) => Promise<readonly AgentHarnessStatus[]>;
export type AgentInstallerClient = { read(signal: AbortSignal): Promise<EngineInstallView>; install(id: AgentHarnessId, requestId: string): Promise<EngineInstallView> };
export type AgentEnvironmentState = {
  engines?: readonly AgentHarnessStatus[];
  busy: boolean;
  failed: boolean;
  refresh(): Promise<void>;
  installation?: EngineInstallView;
  installationError?: EngineInstallCode;
  installing?: AgentHarnessId;
  install?(id: AgentHarnessId): Promise<void>;
};

/** Only the visible settings section checks; closing it retires pending results. */
export function useAgentEnvironment(active: boolean, check?: AgentEnvironmentCheck, installer?: AgentInstallerClient): AgentEnvironmentState {
  const [engines, setEngines] = useState<readonly AgentHarnessStatus[]>();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  const reader = useRef(check); reader.current = check;
  const installClient = useRef(installer); installClient.current = installer;
  const [installation, setInstallation] = useState<EngineInstallView>();
  const [installationError, setInstallationError] = useState<EngineInstallCode>();
  const [postingEngine, setPostingEngine] = useState<AgentHarnessId>();
  const latestInstall = useRef<EngineInstallView | undefined>(undefined), needsInitialRefresh = useRef(false), posting = useRef(false), visit = useRef(0);
  const installRead = useRef<AbortController | undefined>(undefined), pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const visible = useRef(false), pending = useRef<AbortController | undefined>(undefined);
  const refresh = useCallback(async () => {
    if (!visible.current || pending.current || !reader.current) return;
    const request = new AbortController(); pending.current = request;
    setBusy(true); setFailed(false);
    try {
      const value = await reader.current(request.signal);
      if (!request.signal.aborted && pending.current === request) setEngines(value);
    } catch {
      if (!request.signal.aborted && pending.current === request) setFailed(true);
    } finally {
      if (pending.current === request) { pending.current = undefined; setBusy(false); }
    }
  }, []);
  const poll = useCallback(async () => {
    if (!visible.current || !installClient.current || posting.current || installRead.current) return;
    const request = new AbortController(), signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]), generation = visit.current;
    const initialRead = needsInitialRefresh.current;
    installRead.current = request;
    try {
      const value = await installClient.current.read(signal);
      if (signal.aborted || generation !== visit.current) return;
      const previous = latestInstall.current?.job;
      latestInstall.current = value; setInstallation(value); setInstallationError(undefined);
      if (!initialRead && value.job && value.job.status !== "running" && (previous?.id !== value.job.id || previous.status === "running")) void refresh();
    } catch (error) {
      if (!request.signal.aborted && generation === visit.current) setInstallationError(error instanceof Error && ENGINE_INSTALL_CODES.includes(error.message as EngineInstallCode) ? error.message as EngineInstallCode : "request_unconfirmed");
    } finally {
      if (installRead.current === request) installRead.current = undefined;
      if (initialRead && !request.signal.aborted && generation === visit.current && visible.current) { needsInitialRefresh.current = false; void refresh(); }
      if (!request.signal.aborted && generation === visit.current && visible.current && latestInstall.current?.job?.status === "running") pollTimer.current = setTimeout(() => void poll(), 1000);
    }
  }, [refresh]);
  const install = useCallback(async (id: AgentHarnessId) => {
    if (!visible.current || !installClient.current || posting.current || latestInstall.current?.job?.status === "running") return;
    const generation = ++visit.current;
    posting.current = true; setPostingEngine(id); setInstallationError(undefined);
    installRead.current?.abort(); installRead.current = undefined;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    try {
      const value = await installClient.current.install(id, crypto.randomUUID());
      if (visible.current && generation === visit.current) { latestInstall.current = value; setInstallation(value); }
    } catch (error) {
      if (visible.current && generation === visit.current) setInstallationError(error instanceof Error && ENGINE_INSTALL_CODES.includes(error.message as EngineInstallCode) ? error.message as EngineInstallCode : "request_unconfirmed");
    } finally {
      posting.current = false; setPostingEngine(undefined);
      if (visible.current) void poll();
    }
  }, [poll]);
  useEffect(() => {
    visible.current = active;
    if (active) {
      if (installClient.current) { needsInitialRefresh.current = true; void poll(); }
      else { needsInitialRefresh.current = false; void refresh(); }
    }
    else setBusy(false);
    return () => { visible.current = false; visit.current++; pending.current?.abort(); pending.current = undefined; installRead.current?.abort(); installRead.current = undefined; if (pollTimer.current) clearTimeout(pollTimer.current); };
  }, [active, refresh, poll]);
  return { engines, busy, failed, refresh, installation, installationError, installing: postingEngine ?? (installation?.job?.status === "running" ? installation.job.engineId : undefined), ...(installer ? { install } : {}) };
}
