import { useCallback, useEffect, useRef, useState } from "react";
import type { AgentHarnessId, AgentHarnessStatus } from "../pi/harnessCatalog";
import { ENGINE_INSTALL_CODES, type EngineInstallCode, type EngineInstallView } from "../pi/engineInstallationTypes";
import { controlPlaneSession } from "./controlPlaneSession";

export const AGENT_INSTALL_AUTH_ERROR_CODES = [
  "control_auth_required",
  "control_session_expired",
  "control_csrf_invalid",
  "control_origin_invalid",
  "control_developer_required",
  "control_auth_unavailable",
] as const;
export type AgentInstallAuthErrorCode = (typeof AGENT_INSTALL_AUTH_ERROR_CODES)[number];
const isAuthErrorCode = (value: unknown): value is AgentInstallAuthErrorCode =>
  typeof value === "string" && (AGENT_INSTALL_AUTH_ERROR_CODES as readonly string[]).includes(value);

export function classifyInstallationError(
  error: unknown,
  sessionCode: string | undefined = controlPlaneSession.getSnapshot().code,
): { kind: "auth"; code: AgentInstallAuthErrorCode } | { kind: "install"; code: EngineInstallCode } {
  const record = error && typeof error === "object" ? error as { code?: unknown; status?: unknown; message?: unknown } : undefined;
  if (typeof record?.code === "string") {
    if (isAuthErrorCode(record.code)) return { kind: "auth", code: record.code };
    if (ENGINE_INSTALL_CODES.includes(record.code as EngineInstallCode)) return { kind: "install", code: record.code as EngineInstallCode };
  }
  const message = error instanceof Error ? error.message : typeof record?.message === "string" ? record.message : undefined;
  if (message) {
    if (isAuthErrorCode(message)) return { kind: "auth", code: message };
    if (ENGINE_INSTALL_CODES.includes(message as EngineInstallCode)) return { kind: "install", code: message as EngineInstallCode };
  }
  const status = typeof record?.status === "number" ? record.status : undefined;
  if (status === 401 || status === 403) {
    if (isAuthErrorCode(sessionCode)) return { kind: "auth", code: sessionCode };
    return { kind: "auth", code: status === 403 ? "control_csrf_invalid" : "control_auth_required" };
  }
  if (status === 503 && sessionCode === "control_auth_unavailable") {
    return { kind: "auth", code: "control_auth_unavailable" };
  }
  return { kind: "install", code: "request_unconfirmed" };
}

export type AgentEnvironmentCheck = (signal: AbortSignal) => Promise<readonly AgentHarnessStatus[]>;
export type AgentInstallerClient = { read(signal: AbortSignal): Promise<EngineInstallView>; install(id: AgentHarnessId, requestId: string): Promise<EngineInstallView> };
export type AgentEnvironmentState = {
  engines?: readonly AgentHarnessStatus[];
  busy: boolean;
  failed: boolean;
  refresh(): Promise<void>;
  installation?: EngineInstallView;
  installationError?: EngineInstallCode;
  installationAuthError?: AgentInstallAuthErrorCode;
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
  const [installationAuthError, setInstallationAuthError] = useState<AgentInstallAuthErrorCode>();
  const [postingEngine, setPostingEngine] = useState<AgentHarnessId>();
  const latestInstall = useRef<EngineInstallView | undefined>(undefined), needsInitialRefresh = useRef(false), posting = useRef(false), visit = useRef(0);
  const pendingRequestIds = useRef<Partial<Record<AgentHarnessId, string>>>({});
  const installRead = useRef<AbortController | undefined>(undefined), pollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const visible = useRef(false), pending = useRef<AbortController | undefined>(undefined);
  const clearTerminalRequestId = useCallback((job: EngineInstallView["job"]) => {
    if (job && job.status !== "running" && pendingRequestIds.current[job.engineId] === job.id) {
      delete pendingRequestIds.current[job.engineId];
    }
  }, []);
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
  const poll = useCallback(async (reconcileEngine?: AgentHarnessId) => {
    if (!visible.current || !installClient.current || posting.current || installRead.current) return;
    const request = new AbortController(), signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]), generation = visit.current;
    const initialRead = needsInitialRefresh.current;
    installRead.current = request;
    try {
      const value = await installClient.current.read(signal);
      if (signal.aborted || generation !== visit.current) return;
      const expectedRequestId = reconcileEngine ? pendingRequestIds.current[reconcileEngine] : undefined;
      clearTerminalRequestId(value.job);
      const previous = latestInstall.current?.job;
      latestInstall.current = value; setInstallation(value);
      setInstallationAuthError(undefined);
      if (!reconcileEngine || (expectedRequestId !== undefined && value.job?.id === expectedRequestId)) {
        setInstallationError(undefined);
      }
      if (!initialRead && value.job && value.job.status !== "running" && (previous?.id !== value.job.id || previous.status === "running")) void refresh();
    } catch (error) {
      if (!request.signal.aborted && generation === visit.current) {
        const classified = classifyInstallationError(error);
        if (classified.kind === "auth") {
          setInstallationError(undefined);
          setInstallationAuthError(classified.code);
        } else {
          setInstallationAuthError(undefined);
          setInstallationError(classified.code);
        }
      }
    } finally {
      if (installRead.current === request) installRead.current = undefined;
      if (initialRead && !request.signal.aborted && generation === visit.current && visible.current) { needsInitialRefresh.current = false; void refresh(); }
      if (!request.signal.aborted && generation === visit.current && visible.current && latestInstall.current?.job?.status === "running") pollTimer.current = setTimeout(() => void poll(), 1000);
    }
  }, [clearTerminalRequestId, refresh]);
  const install = useCallback(async (id: AgentHarnessId) => {
    if (!visible.current || !installClient.current || posting.current || latestInstall.current?.job?.status === "running") return;
    const generation = ++visit.current;
    posting.current = true; setPostingEngine(id); setInstallationError(undefined); setInstallationAuthError(undefined);
    installRead.current?.abort(); installRead.current = undefined;
    if (pollTimer.current) clearTimeout(pollTimer.current);
    const requestId = pendingRequestIds.current[id] ?? (pendingRequestIds.current[id] = crypto.randomUUID());
    let pollAfter: false | "normal" | AgentHarnessId = "normal";
    try {
      const value = await installClient.current.install(id, requestId);
      clearTerminalRequestId(value.job);
      if (visible.current && generation === visit.current) {
        latestInstall.current = value; setInstallation(value);
        setInstallationError(undefined); setInstallationAuthError(undefined);
      }
    } catch (error) {
      const classified = classifyInstallationError(error);
      if (classified.kind === "auth") {
        pollAfter = false;
        if (visible.current && generation === visit.current) {
          setInstallationError(undefined);
          setInstallationAuthError(classified.code);
        }
      } else {
        if (classified.code === "invalid_request") delete pendingRequestIds.current[id];
        pollAfter = classified.code === "request_unconfirmed" ? id : false;
        if (visible.current && generation === visit.current) {
          setInstallationAuthError(undefined);
          setInstallationError(classified.code);
        }
      }
    } finally {
      posting.current = false; setPostingEngine(undefined);
      if (visible.current && (pollAfter !== false || needsInitialRefresh.current)) {
        void poll(pollAfter !== false && pollAfter !== "normal" ? pollAfter : undefined);
      }
    }
  }, [clearTerminalRequestId, poll]);
  useEffect(() => {
    visible.current = active;
    if (active) {
      if (installClient.current) { needsInitialRefresh.current = true; void poll(); }
      else { needsInitialRefresh.current = false; void refresh(); }
    }
    else setBusy(false);
    return () => { visible.current = false; visit.current++; pending.current?.abort(); pending.current = undefined; installRead.current?.abort(); installRead.current = undefined; if (pollTimer.current) clearTimeout(pollTimer.current); };
  }, [active, refresh, poll]);
  return { engines, busy, failed, refresh, installation, installationError, installationAuthError, installing: postingEngine ?? (installation?.job?.status === "running" ? installation.job.engineId : undefined), ...(installer ? { install } : {}) };
}
