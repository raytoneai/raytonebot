import type { AgentHarnessId } from "./harnessCatalog.ts";

export type EngineInstallPlan = { id: AgentHarnessId; packageName: string; version: string; command: string; sourceUrl: string };
export type EngineInstallPhase = "starting" | "downloading" | "verifying" | "activating" | "checking" | "complete";
export type EngineInstallCode = "installer_unavailable" | "installer_busy" | "runtime_busy" | "invalid_request" | "download_failed" | "verification_failed" | "activation_failed" | "install_timeout" | "install_failed" | "interrupted" | "cleanup_failed" | "storage_unavailable" | "request_unconfirmed";
export type EngineInstallJob = { id: string; engineId: AgentHarnessId; status: "running" | "succeeded" | "failed" | "interrupted"; phase: EngineInstallPhase; startedAt: number; endedAt?: number; code?: EngineInstallCode };
export type EngineInstallView = { supported: boolean; plans: EngineInstallPlan[]; job?: EngineInstallJob };
export const ENGINE_INSTALL_PHASES: readonly EngineInstallPhase[] = ["starting", "downloading", "verifying", "activating", "checking", "complete"];
export const ENGINE_INSTALL_CODES: readonly EngineInstallCode[] = ["installer_unavailable", "installer_busy", "runtime_busy", "invalid_request", "download_failed", "verification_failed", "activation_failed", "install_timeout", "install_failed", "interrupted", "cleanup_failed", "storage_unavailable", "request_unconfirmed"];
