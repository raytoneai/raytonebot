import { conversationHasRequestReceipt } from "./piConversationState.ts";
import { controlPlaneMessage } from "../i18n/copy/controlPlane.ts";
import { controlPlaneFetch } from "../runtime/controlPlaneSession.ts";
import type { BotProfile, BotConfigView } from "../runtime/botProfiles.ts";
import type { AgentUXEvent } from "@agent-ux/protocol";

import type { PiApprovalDecision } from "../harness/adapters/piAdapter.ts";
import type { ChannelPatch, ChannelPlatform, ChannelView } from "./imChannels/types.ts";
import type { RoutineDefinitionPatch, RoutineView } from "./routineTypes.ts";
import type { McpServerInput, McpServerView } from "./mcpTypes.ts";
import type { MemoryEvidence, MemoryScope, MemorySnapshot, MemoryState, MemoryView } from "./memoryTypes.ts";
import type { VaultLoginInput, VaultState } from "./vaultTypes.ts";
import type { VaultRequestAnswer, VaultUseResult } from "./vaultRequestTypes.ts";
import type { BrowserInput, BrowserViewState } from "./browser/browserProtocol.ts";
import type { AppLocale } from "../i18n/locales.ts";
import type { AgentHarnessStatus, AgentPresetId, ClaudeCodeModelSource } from "./harnessCatalog.ts";
import type { ArtifactVersionsResponse } from "../runtime/artifactVersions.ts";

export const PI_API_PREFIX = "/__agentcanvas/pi";

export async function answerPiQuestion(conversationId: string, requestId: string, answers: import("../runtime/userInput.ts").UserAnswers) {
  await requestJson(fetch, `${PI_API_PREFIX}/input`, { conversationId, requestId, answers }, AbortSignal.timeout(15_000));
}

export type PiFileScope = AgentPresetId | "shared";
export type PiWorkspaceFile = { name: string; path: string; size: number; directory: boolean; snippet?: string };
export type PiFileReference = { scope: PiFileScope; path: string; name: string; size: number };
export type PiPromptAttachment = Pick<PiFileReference, "scope" | "path"> & { name?: string };

export async function listPiFiles(scope: PiFileScope, path = "", signal?: AbortSignal, query?: string): Promise<{ files: PiWorkspaceFile[]; truncated?: boolean }> {
  const timeout = AbortSignal.timeout(15_000);
  return requestJson(fetch, `${PI_API_PREFIX}/files?${new URLSearchParams({ scope, path, ...(query ? { query } : {}) })}`, undefined,
    signal ? AbortSignal.any([signal, timeout]) : timeout);
}

export async function uploadPiFile(file: File, scope: PiFileScope, signal?: AbortSignal): Promise<PiFileReference> {
  const timeout = AbortSignal.timeout(60_000);
  const response = await controlPlaneFetch(`${PI_API_PREFIX}/files?${new URLSearchParams({ scope, name: file.name })}`, {
    method: "POST", body: file, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    headers: { "content-type": "application/octet-stream" },
  });
  if (!response.ok) throw await requestError(response, "File upload failed");
  return response.json();
}

export function piFileDownloadUrl(scope: PiFileScope, path: string): string {
  return `${PI_API_PREFIX}/files/download?${new URLSearchParams({ scope, path })}`;
}

/** Resolve the exact bytes captured for a published artifact version. */
export function piArtifactVersionDownloadUrl(conversationId: string, artifactId: string, versionId: string): string {
  return `${PI_API_PREFIX}/files/download?${new URLSearchParams({ conversationId, artifactId, versionId })}`;
}

/** Version metadata is fetched only when a versioned artifact is opened. */
export async function getArtifactVersions(
  conversationId: string,
  artifactId: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ArtifactVersionsResponse> {
  const timeout = AbortSignal.timeout(15_000);
  return requestJson<ArtifactVersionsResponse>(
    fetcher,
    `${PI_API_PREFIX}/artifacts/versions?${new URLSearchParams({ conversationId, artifactId })}`,
    undefined,
    signal ? AbortSignal.any([signal, timeout]) : timeout,
  );
}

/** Reused attachments may have been removed since the original turn. Check before acceptance. */
export async function checkPiAttachment(file: PiPromptAttachment, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<void> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await authorizedFetch(fetcher, piFileDownloadUrl(file.scope, file.path), {
    method: "HEAD", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new PiRequestError(response.status, `Attachment ${file.name ?? file.path} is unavailable (${response.status}). Restore or remove it before sending.`);
}

export type PiModelInfo = {
  provider: string;
  id: string;
  name: string;
  reasoning?: boolean;
  available: boolean;
};

export type PiRuntimeState = {
  available: boolean;
  cwd: string;
  sessionId?: string;
  sessionName?: string;
  running: boolean;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  models: PiModelInfo[];
  tools: string[];
  /** Agent engines this host can launch; absent on hosts that predate harness selection. */
  harnesses?: AgentHarnessStatus[];
  /** "auto" inside a disposable sandbox VM, "request" elsewhere. */
  defaultPermissionMode?: "request" | "auto" | "allow-all";
  sandboxed?: boolean;
  /** Credentials: agents are refused, in every mode. */
  secretPaths?: string[];
  protectedPaths?: string[];
  /** Agents read these freely; changing them always asks (the bot's own code). */
  readOnlyPaths?: string[];
  /** "Always allow" grants per agent: tool names. */
  alwaysAllowed?: Record<string, string[]>;
  /** Per-role working directories and the shared one (paths only). */
  workspace?: { root?: string; shared?: string; agents: Record<string, string> };
  /** Names (never values) of key-like env vars set on the host. */
  envKeys?: string[];
  /** Providers holding a session key in host memory. */
  sessionKeyProviders?: string[];
  error?: string;
};

export type PiProviderProtocol = "openai-compatible" | "anthropic" | "gemini" | "ollama-native";

/** Exact provider definition selected in AgentCanvas and registered into Pi at runtime. */
export type PiProviderDefinition = {
  id: string;
  name: string;
  protocol: PiProviderProtocol;
  baseUrl: string;
  models: string[];
  modelOptions?: Record<string, import("./modelMetadata.ts").ModelOptions>;
  authMode: "required" | "none";
  apiKeyEnvVar?: string;
};

export type PiRuntimeConfiguration = {
  /** Unattended callers use persisted host/environment keys, never a browser temporary key. */
  credentialSource?: "host";
  conversationId?: string;
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  apiKey?: string;
  /** Explicitly clear an in-memory key. Omission means "leave the Pi process key unchanged". */
  clearApiKey?: boolean;
  providerDefinition?: PiProviderDefinition;
};

export type PiPromptInput = {
  observerHandoff?: string;
  referencedConversationIds?: string[];
  members?: string[];
  botId?: string;
  availableBots?: import("./groupParticipants.ts").GroupParticipant[];
  artifactSubmission?: import("../runtime/artifactForm.ts").ArtifactSubmission;
  conversationId?: string;
  /** Correlates this submission with its stored run after a lost response; never auto-replayed. */
  requestId?: string;
  prompt: string;
  attachments?: PiPromptAttachment[];
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  permissionMode?: "request" | "auto" | "allow-all";
  /** Preset agent (and so harness) for this turn. Omitted means the Pi assistant. */
  agentPreset?: AgentPresetId;
  claudeCodeModelSource?: ClaudeCodeModelSource;
  codexModelSource?: ClaudeCodeModelSource;
  /** The interface language the user picked; replies use it unless the user asks otherwise. */
  locale?: AppLocale;
};

export type ProviderTestResult = {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  models: string[];
  error?: string;
};

/** Reach the provider's model list with its key (the session key here, else the host's). */
export async function testProviderConnection(
  provider: PiProviderDefinition,
  apiKey?: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ProviderTestResult> {
  const timeout = AbortSignal.timeout(15_000);
  return requestJson<ProviderTestResult>(fetcher, `${PI_API_PREFIX}/provider/test`, { provider, apiKey },
    signal ? AbortSignal.any([signal, timeout]) : timeout);
}

export type StoredConversationSummary = {
  systemRole?: "observer";
  acceptedRequestIds?: string[];
  botId?: string;
  availableBots?: import("./groupParticipants.ts").GroupParticipant[];
  group?: { members: string[]; participants?: import("./groupParticipants.ts").GroupParticipant[]; hostId?: string; preserveTitle?: boolean; preview?: { author: string; text: string } };
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  agentPreset: AgentPresetId;
  /** Explicit titles are content, never automatic localized roster labels. */
  titleSource?: "summary" | "user";
  eventCount: number;
  snippet?: string;
  textId?: string;
  matches?: import("./conversationSearch.ts").ConversationTextMatch[];
  /** A turn is in flight on the host; reattach with `followPiTurn`. */
  running?: boolean;
  /** Live identity, not a persisted attribute; used to stop only the observed run. */
  activeRunId?: string;
  /** The running turn holds an approval or a question for the user. */
  awaitingUser?: boolean;
};

export async function listStoredConversations(fetcher: typeof fetch = fetch): Promise<{ conversations: StoredConversationSummary[]; unreadable: string[] }> {
  const body = await requestJson<{ conversations: StoredConversationSummary[]; unreadable?: string[] }>(fetcher, `${PI_API_PREFIX}/conversations`, undefined, AbortSignal.timeout(15_000));
  return { ...body, unreadable: body.unreadable ?? [] };
}

export async function searchStoredConversations(query: string, signal: AbortSignal, fetcher: typeof fetch = fetch, cursor?: string) {
  return requestJson<{ conversations: StoredConversationSummary[]; unreadable: string[]; nextCursor?: string }>(fetcher,
    `${PI_API_PREFIX}/conversations?${new URLSearchParams({ query, limit: "100", ...(cursor ? { cursor } : {}) })}`, undefined,
    AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
}

export async function getStoredConversation(
  id: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<StoredConversationSummary & { events: AgentUXEvent[]; incomplete?: boolean; turns?: { runId: string; prompt: string; attachments?: PiPromptAttachment[]; referencedConversationIds?: string[] }[] }> {
  const timeout = AbortSignal.timeout(15_000);
  return requestJson(fetcher, `${PI_API_PREFIX}/conversations/${encodeURIComponent(id)}`, undefined,
    signal ? AbortSignal.any([signal, timeout]) : timeout);
}

/** Title and metadata only; used to pick up the model-written title after a first turn. */
export async function getStoredConversationSummary(id: string, fetcher: typeof fetch = fetch): Promise<StoredConversationSummary> {
  return requestJson(fetcher, `${PI_API_PREFIX}/conversations/${encodeURIComponent(id)}?summary=1`, undefined, AbortSignal.timeout(15_000));
}

export async function updateGroupMembers(conversationId: string, members: string[], availableBots: import("./groupParticipants.ts").GroupParticipant[], hostId?: string, fetcher: typeof fetch = fetch) {
  return requestJson<Awaited<ReturnType<typeof getStoredConversation>>>(fetcher, `${PI_API_PREFIX}/group/members`,
    { conversationId, members, availableBots, hostId }, AbortSignal.timeout(15_000));
}

/** Removes the saved transcript. The host refuses (409) while a run is active in it. */
export async function deleteStoredConversation(id: string, fetcher: typeof fetch = fetch): Promise<void> {
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/conversations/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw await requestError(response, "Delete failed");
}

/** Renames a saved conversation. The host refuses (409) while a run is active in it. */
export async function renameStoredConversation(id: string, title: string, fetcher: typeof fetch = fetch): Promise<string> {
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/conversations/${encodeURIComponent(id)}`, { method: "PATCH",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ title }), signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw await requestError(response, "Rename failed");
  return ((await response.json()) as { title: string }).title;
}

export async function getBrowserState(fetcher: typeof fetch = fetch): Promise<BrowserViewState> {
  return requestJson<BrowserViewState>(fetcher, `${PI_API_PREFIX}/browser/state`, undefined, AbortSignal.timeout(15_000));
}

/** Take over, hand back or close the shared browser (ADR-040). */
export async function browserControl(action: "takeover" | "release" | "stop" | "clear-logins", fetcher: typeof fetch = fetch): Promise<BrowserViewState> {
  return requestJson<BrowserViewState>(fetcher, `${PI_API_PREFIX}/browser/control`, { action }, AbortSignal.timeout(30_000));
}

export async function browserSelectTab(pageId: string, fetcher: typeof fetch = fetch): Promise<BrowserViewState> {
  return requestJson<BrowserViewState>(fetcher, `${PI_API_PREFIX}/browser/control`, { action: "select-tab", pageId }, AbortSignal.timeout(15_000));
}

export async function browserLogin(site: string, url?: string, fetcher: typeof fetch = fetch): Promise<BrowserViewState> {
  return requestJson<BrowserViewState>(fetcher, `${PI_API_PREFIX}/browser/control`, { action: "login", site, url }, AbortSignal.timeout(60_000));
}

export async function sendBrowserInputs(inputs: BrowserInput[], signal: AbortSignal, fetcher: typeof fetch = fetch, target?: { pageId?: string; controlEpoch?: number; inputId?: string }): Promise<void> {
  await requestJson(fetcher, `${PI_API_PREFIX}/browser/input`, { inputs, ...target }, AbortSignal.any([signal, AbortSignal.timeout(10_000)]));
}

/** Server-sent `state` and `frame` events; frames flow only while it is open. */
export const BROWSER_STREAM_URL = `${PI_API_PREFIX}/browser/stream`;

async function vaultRequest(method: "GET" | "POST" | "DELETE", body?: unknown): Promise<VaultState> {
  const response = await controlPlaneFetch(`${PI_API_PREFIX}/vault`, { method, cache: "no-store", signal: AbortSignal.timeout(15_000),
    headers: { "x-raytone-vault": "1", ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) throw await requestError(response, "Vault request failed");
  return response.json();
}
export const getVault = (): Promise<VaultState> => vaultRequest("GET");
export const saveVault = (input: VaultLoginInput, revision: number): Promise<VaultState> => vaultRequest("POST", { item: input, revision });
export const deleteVault = (id: string, revision: number): Promise<VaultState> => vaultRequest("DELETE", { id, revision });

/** Secret answers go directly to the host, never through chat/input or event storage. */
export async function answerVaultRequest(conversationId: string, requestId: string, runId: string, answer: VaultRequestAnswer,
  fetcher: typeof fetch = fetch): Promise<VaultUseResult> {
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/vault/requests/${encodeURIComponent(requestId)}/answer`, {
    method: "POST", headers: { "content-type": "application/json", "x-raytone-vault": "1" }, cache: "no-store",
    body: JSON.stringify({ conversationId, runId, answer }), signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new PiRequestError(response.status, "Vault request could not be completed.");
  return response.json();
}

export async function getMemories(fetcher: typeof fetch = fetch): Promise<MemoryState> {
  return requestJson<MemoryState>(fetcher, `${PI_API_PREFIX}/memories`, undefined, AbortSignal.timeout(15_000));
}

/** Adds a memory (no id) or rewrites one. */
export async function saveMemory(id: string | undefined, text: string, fetcher: typeof fetch = fetch, scope?: MemoryScope, evidence?: MemoryEvidence | null, expectedText?: string, expectedSnapshot?: MemorySnapshot): Promise<MemoryView> {
  const path = id ? `${PI_API_PREFIX}/memories/${encodeURIComponent(id)}` : `${PI_API_PREFIX}/memories`;
  return (await requestJson<{ memory: MemoryView }>(fetcher, path, { text, ...(scope ? { scope } : {}),
    ...(evidence !== undefined ? { evidence } : {}), ...(expectedText !== undefined ? { expectedText } : {}), ...(expectedSnapshot !== undefined ? { expectedSnapshot } : {}) }, AbortSignal.timeout(15_000))).memory;
}

export async function getSkills(): Promise<import("./skillTypes.ts").SkillState> {
  return requestJson(fetch, `${PI_API_PREFIX}/skills`, undefined, AbortSignal.timeout(15_000));
}
export async function getUsage(): Promise<import("./usageTypes.ts").UsageState> {
  return requestJson(fetch, `${PI_API_PREFIX}/usage`, undefined, AbortSignal.timeout(15_000));
}
export async function saveSkill(input: import("./skillTypes.ts").SkillInput, revision: number): Promise<import("./skillTypes.ts").SkillState> {
  return requestJson(fetch, `${PI_API_PREFIX}/skills`, { input, revision }, AbortSignal.timeout(15_000));
}
export async function deleteSkill(id: string, revision: number): Promise<import("./skillTypes.ts").SkillState> {
  return requestJson(fetch, `${PI_API_PREFIX}/skills/remove`, { id, revision }, AbortSignal.timeout(15_000));
}

export async function setMemoryEnabled(enabled: boolean, fetcher: typeof fetch = fetch): Promise<MemoryState> {
  return requestJson<MemoryState>(fetcher, `${PI_API_PREFIX}/memories/settings`, { enabled }, AbortSignal.timeout(15_000));
}

export async function deleteMemory(id: string, fetcher: typeof fetch = fetch): Promise<void> {
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/memories/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw await requestError(response, "Delete failed");
}

export async function listMcpServers(fetcher: typeof fetch = fetch): Promise<McpServerView[]> {
  return (await requestJson<{ servers: McpServerView[] }>(fetcher, `${PI_API_PREFIX}/mcp`, undefined, AbortSignal.timeout(15_000))).servers;
}

/** Adds a server (no id) or changes one. The host lists its tools before answering. */
export async function saveMcpServer(id: string | undefined, input: McpServerInput, fetcher: typeof fetch = fetch): Promise<McpServerView> {
  const path = id ? `${PI_API_PREFIX}/mcp/${encodeURIComponent(id)}` : `${PI_API_PREFIX}/mcp`;
  return (await requestJson<{ server: McpServerView }>(fetcher, path, input, AbortSignal.timeout(60_000))).server;
}

export async function refreshMcpServer(id: string, fetcher: typeof fetch = fetch): Promise<McpServerView> {
  return (await requestJson<{ server: McpServerView }>(fetcher, `${PI_API_PREFIX}/mcp/${encodeURIComponent(id)}/refresh`, {}, AbortSignal.timeout(60_000))).server;
}

export async function deleteMcpServer(id: string, fetcher: typeof fetch = fetch): Promise<void> {
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/mcp/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw await requestError(response, "Delete failed");
}

export async function getPiRuntimeState(fetcher: typeof fetch = fetch, options: { refreshHarnesses?: boolean; signal?: AbortSignal } = {}): Promise<PiRuntimeState> {
  return requestJson<PiRuntimeState>(fetcher, `${PI_API_PREFIX}/state${options.refreshHarnesses ? "?refreshHarnesses=1" : ""}`, undefined, options.signal);
}

export async function getAgentInstallations(signal?: AbortSignal, fetcher: typeof fetch = fetch) {
  return requestJson<import("./engineInstallationTypes.ts").EngineInstallView>(fetcher, `${PI_API_PREFIX}/agent-installations`, undefined, signal);
}

export async function installAgentEngine(engineId: string, requestId: string, fetcher: typeof fetch = fetch) {
  return requestJson<import("./engineInstallationTypes.ts").EngineInstallView>(fetcher, `${PI_API_PREFIX}/agent-installations`, { engineId, requestId }, AbortSignal.timeout(15_000));
}

/** Creates a saved prefix and returns the original submission; never starts the draft. */
export async function branchStoredConversation(id: string, beforeRunId: string, fetcher: typeof fetch = fetch) {
  return requestJson<{ conversationId: string; draft: { prompt: string; attachments: PiPromptAttachment[]; referencedConversationIds?: string[] } }>(fetcher,
    `${PI_API_PREFIX}/conversations/${encodeURIComponent(id)}/branch`, { beforeRunId }, AbortSignal.timeout(15_000));
}

export async function configurePiRuntime(
  input: PiRuntimeConfiguration,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<PiRuntimeState> {
  const timeout = AbortSignal.timeout(15_000);
  return requestJson<PiRuntimeState>(fetcher, `${PI_API_PREFIX}/config`, input,
    signal ? AbortSignal.any([signal, timeout]) : timeout);
}

/** Forgets "always allow" grants for one agent, or for every agent. */
export async function clearApprovalMemory(agentPreset?: string, fetcher: typeof fetch = fetch): Promise<Record<string, string[]>> {
  const body = await requestJson<{ alwaysAllowed: Record<string, string[]> }>(fetcher, `${PI_API_PREFIX}/approvals/clear`, { agentPreset });
  return body.alwaysAllowed;
}

export async function listImChannels(fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<ChannelView[]> {
  const body = await requestJson<{ channels: ChannelView[] }>(fetcher, `${PI_API_PREFIX}/channels`, undefined, signal ?? AbortSignal.timeout(15_000));
  return body.channels;
}

/** Saves one channel; the server reconnects it when credentials or the enabled switch change. */
export async function updateImChannel(platform: ChannelPlatform, patch: ChannelPatch, fetcher: typeof fetch = fetch): Promise<ChannelView[]> {
  const body = await requestJson<{ channels: ChannelView[] }>(fetcher, `${PI_API_PREFIX}/channels/${platform}`, patch, AbortSignal.timeout(15_000));
  return body.channels;
}

export async function listRoutines(fetcher: typeof fetch = fetch, signal?: AbortSignal): Promise<RoutineView[]> {
  const body = await requestJson<{ routines: RoutineView[] }>(fetcher, `${PI_API_PREFIX}/routines`, undefined, signal ?? AbortSignal.timeout(15_000));
  return body.routines;
}

export async function setRoutineEnabled(id: string, enabled: boolean, fetcher: typeof fetch = fetch): Promise<RoutineView> {
  return requestJson<RoutineView>(fetcher, `${PI_API_PREFIX}/routines/${encodeURIComponent(id)}`, { enabled }, AbortSignal.timeout(15_000));
}

export async function updateRoutine(id: string, patch: RoutineDefinitionPatch, fetcher: typeof fetch = fetch): Promise<RoutineView> {
  return requestJson<RoutineView>(fetcher, `${PI_API_PREFIX}/routines/${encodeURIComponent(id)}`, patch, AbortSignal.timeout(15_000));
}

/** "Run now": the clock's own entry, with a one-off occurrence id. */
export async function runRoutineNow(id: string, fetcher: typeof fetch = fetch): Promise<{ runId: string; conversationId: string }> {
  return requestJson(fetcher, `${PI_API_PREFIX}/routines/${encodeURIComponent(id)}/run`, { occurrenceId: `manual-${Date.now().toString(36)}` }, AbortSignal.timeout(30_000));
}

export async function deleteRoutine(id: string, fetcher: typeof fetch = fetch): Promise<void> {
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/routines/${encodeURIComponent(id)}`, { method: "DELETE", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw await requestError(response, "Delete failed");
}

/** Answers a `connect_channel` card. `fields` (the token) goes to the channel store only. */
export async function answerChannelSetup(conversationId: string, requestId: string, action: "submit" | "allow" | "reject" | "skip",
  fields?: Record<string, string>, fetcher: typeof fetch = fetch): Promise<void> {
  await requestJson(fetcher, `${PI_API_PREFIX}/channels/setup`, { conversationId, requestId, action, ...(fields ? { fields } : {}) }, AbortSignal.timeout(30_000));
}

/** Stops one conversation's run; other conversations keep running. */
export async function abortPiRun(conversationId?: string, fetcher: typeof fetch = fetch, runId?: string): Promise<void> {
  await requestJson(fetcher, `${PI_API_PREFIX}/abort`, { conversationId, runId }, AbortSignal.timeout(15_000));
}

export async function startNewPiSession(
  conversationId?: string,
  fetcher: typeof fetch = fetch,
): Promise<PiRuntimeState> {
  return requestJson<PiRuntimeState>(fetcher, `${PI_API_PREFIX}/session/new`, { conversationId });
}

/**
 * Answers a held tool call. Resolves `false` when the host says it is no longer pending (409:
 * answered elsewhere or its run ended); throws on transport failures, which are worth a retry.
 */
export async function resolvePiApproval(
  toolCallId: string,
  decision: PiApprovalDecision,
  conversationId?: string,
  runId?: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<boolean> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await authorizedFetch(fetcher, `${PI_API_PREFIX}/approval`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ toolCallId, decision, conversationId, runId }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  }).catch((error: unknown) => {
    // Only fetch's TypeError means a connection failure; UI bugs must not be classified as offline.
    if (error instanceof TypeError) throw new PiRequestError(0, error.message);
    throw error;
  });
  if (response.status === 409) return false;
  if (!response.ok) throw await requestError(response, "Pi request failed");
  const receipt = await response.json() as { ok?: boolean };
  if (receipt?.ok !== true) throw new PiRequestError(response.status, "Missing approval acknowledgement.");
  return true;
}

/** One user decision, reconciled against the same live request before another delivery attempt. */
export async function submitPiApproval(
  input: { toolCallId: string; decision: PiApprovalDecision; conversationId: string; runId: string },
  options: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<void> {
  const { signal, fetcher = fetch } = options;
  const isAuthError = (error: unknown) => error instanceof PiRequestError && (error.status === 401 || error.status === 403);
  const send = () => { signal?.throwIfAborted(); return resolvePiApproval(input.toolCallId, input.decision, input.conversationId, input.runId, fetcher, signal); };
  try { signal?.throwIfAborted(); await send(); return; }
  catch (error) { signal?.throwIfAborted(); if (isAuthError(error)) throw error; }
  let delay = 500;
  for (;;) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(15_000);
      const query = new URLSearchParams({ toolCallId: input.toolCallId, conversationId: input.conversationId, runId: input.runId });
      const result = await requestJson<{ pending: boolean }>(fetcher, `${PI_API_PREFIX}/approval?${query}`, undefined,
        signal ? AbortSignal.any([signal, timeout]) : timeout);
      if (result.pending === false) return; // Answered elsewhere, stopped, or the host restarted.
      if (result.pending === true) { await send(); return; }
    } catch (error) { signal?.throwIfAborted(); if (isAuthError(error)) throw error; }
    // Only reconciliation polls during disconnection. Never infer approval from a failed read.
    await new Promise<void>((resolve, reject) => {
      const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(signal?.reason); };
      const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, delay);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
    });
    delay = Math.min(delay * 2, 10_000);
  }
}

/** Stream one real Pi turn. Each line is already an AgentUX event, never a Pi SDK object. */
export async function* runPiTurn(
  input: PiPromptInput,
  options: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
): AsyncGenerator<AgentUXEvent> {
  const response = await fetchStream(options.fetcher ?? fetch, `${PI_API_PREFIX}/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: options.signal,
  });
  if (!response.ok) throw await requestError(response, "Pi prompt failed");
  if (!response.body) throw new Error("Pi prompt response has no event stream.");
  yield* readEventStream(response.body, options.signal);
}

/** Group chat: a group-chat turn; the host routes it to one or more members. */
export async function* runGroupTurn(
  input: PiPromptInput,
  options: { signal?: AbortSignal; fetcher?: typeof fetch } = {},
): AsyncGenerator<AgentUXEvent> {
  const response = await fetchStream(options.fetcher ?? fetch, `${PI_API_PREFIX}/group/prompt`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
    signal: options.signal,
  });
  if (!response.ok) throw await requestError(response, "Group prompt failed");
  if (!response.body) throw new Error("Group prompt response has no event stream.");
  yield* readEventStream(response.body, options.signal);
}

/**
 * Reattach to a turn still running on the host (after a reload, a closed tab or a dropped
 * connection): the events after the first `after`, then live ones until the turn ends.
 * If the run finished during reattachment, reads the remaining events from its saved transcript.
 */
export async function* followPiTurn(
  conversationId: string,
  after: number,
  options: { signal?: AbortSignal; fetcher?: typeof fetch; requestId?: string } = {},
): AsyncGenerator<AgentUXEvent> {
  const response = await fetchStream(options.fetcher ?? fetch,
    `${PI_API_PREFIX}/conversations/${encodeURIComponent(conversationId)}/live?after=${after}`,
    { signal: options.signal },
  );
  if (response.status === 409) {
    const saved = await getStoredConversation(conversationId, options.fetcher, options.signal);
    if (options.requestId && !conversationHasRequestReceipt(saved, options.requestId)) {
      throw new PiRequestError(409, "Message receipt is unconfirmed. It was not resent automatically. Check the task before retrying.");
    }
    for (const event of saved.events.slice(Math.max(0, after))) {
      if (options.signal?.aborted) return;
      yield event;
    }
    return;
  }
  if (!response.ok || !response.body) throw await requestError(response, "Pi follow failed");
  let received = !options.requestId;
  for await (const event of readEventStream(response.body, options.signal)) {
    if (event.runId === options.requestId) received = true;
    yield event;
  }
  if (!received && !options.signal?.aborted && conversationId.startsWith("observer:")) {
    received = conversationHasRequestReceipt(await getStoredConversation(conversationId, options.fetcher, options.signal), options.requestId!);
  }
  if (!received && !options.signal?.aborted) {
    throw new PiRequestError(409, "Message receipt is unconfirmed. It was not resent automatically. Check the task before retrying.");
  }
}

/** Bound the connection handshake without putting a deadline on a healthy long-running turn. */
async function fetchStream(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(new Error("Pi connection timed out.")), 15_000);
  try {
    return await authorizedFetch(fetcher, url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout.signal]) : timeout.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function* readEventStream(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<AgentUXEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let sawTerminal = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    for (;;) {
      // The host sends a heartbeat every 5 seconds even during a quiet model/tool call.
      // A dead connection must not hang here forever and bypass the reconnect budget.
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Pi event stream timed out.")), 15_000); }),
      ]);
      clearTimeout(timer);
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const event = parseEventLine(line);
        if (!event) continue;
        if (event.type === "run.finished" || event.type === "run.error") sawTerminal = true;
        yield event;
      }
    }
    buffer += decoder.decode();
    const event = parseEventLine(buffer);
    if (event) {
      if (event.type === "run.finished" || event.type === "run.error") sawTerminal = true;
      yield event;
    }
    // The server closes the stream cleanly only after a terminal event. A stream that
    // just ends (bridge/configuration failed after the 200 headers were flushed) must
    // not read as a successful turn — surface it as a transport error instead.
    if (!sawTerminal && !signal?.aborted) {
      throw new Error("Pi stream ended before a terminal event arrived.");
    }
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** A definitive HTTP rejection differs from a connection failure while a turn may still run. */
export class PiRequestError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "PiRequestError";
    this.status = status;
    if (typeof code === "string") this.code = code;
  }
}

async function requestJson<T = Record<string, unknown>>(
  fetcher: typeof fetch,
  url: string,
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await authorizedFetch(fetcher, url, body === undefined ? (signal ? { signal } : undefined) : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw await requestError(response, "Pi request failed");
  return response.json() as Promise<T>;
}

async function requestError(response: Response, fallback: string): Promise<PiRequestError> {
  const { message, code } = await responseError(response, fallback);
  return new PiRequestError(response.status, message, code);
}

async function responseError(response: Response, fallback: string): Promise<{ message: string; code?: string }> {
  try {
    const body = await response.json() as { error?: unknown; code?: unknown };
    const code = typeof body?.code === "string" ? body.code : undefined;
    if (code?.startsWith("control_")) {
      const lang = typeof document === "undefined" ? "en" : document.documentElement.lang;
      return { message: controlPlaneMessage(lang.startsWith("zh") ? "zh" : lang.startsWith("ja") ? "ja" : "en", code), code };
    }
    return { message: (typeof body?.error === "string" && body.error) || `${fallback}: ${response.status}`, code };
  } catch {
    return { message: `${fallback}: ${response.status} ${response.statusText}`.trim() };
  }
}

function parseEventLine(line: string): AgentUXEvent | undefined {
  const value = line.trim();
  if (!value) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") return undefined;
    return parsed as AgentUXEvent;
  } catch {
    return undefined;
  }
}

export async function steerPiTurn(conversationId: string, runId: string, requestId: string, text: string) {
  await requestJson(fetch, `${PI_API_PREFIX}/steer`, { conversationId, runId, requestId, text }, AbortSignal.timeout(15_000));
}

export type PiDocument = PiFileReference & { content: string; version: string; source?: { conversationId: string; title?: string; artifactId?: string } };
export async function readPiDocument(scope: PiFileScope, path: string): Promise<PiDocument> {
  return requestJson(fetch, `${PI_API_PREFIX}/documents?${new URLSearchParams({ scope, path })}`, undefined, AbortSignal.timeout(15000));
}
export async function savePiDocument(input: { scope: PiFileScope; path?: string; name?: string; content: string; version?: string; conversationId?: string; artifactId?: string }): Promise<PiDocument> {
  const response = await controlPlaneFetch(`${PI_API_PREFIX}/documents`, { method: input.path ? "PUT" : "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw await requestError(response, "Document save failed");
  return response.json();
}

export function listBotConfig(): Promise<BotConfigView> {
  return requestJson(fetch, `${PI_API_PREFIX}/bots`, undefined, AbortSignal.timeout(15_000));
}
export function importBotConfig(profiles: BotProfile[], conversations: Record<string, string>): Promise<BotConfigView> {
  return requestJson(fetch, `${PI_API_PREFIX}/bots/import`, { profiles, conversations }, AbortSignal.timeout(15_000));
}
export function putBotConfig(bot: BotProfile, revision: number): Promise<BotConfigView> {
  return requestJson(fetch, `${PI_API_PREFIX}/bots`, { bot, revision }, AbortSignal.timeout(15_000));
}

/** Host-owned settings; this response never contains API keys or key fragments. */
export type ProviderSettingsView = {
  revision: number;
  providers?: import("../schema/agentuxConfig").AgentFrontendProject["providers"];
  credentials: Record<string, boolean>;
};
export async function getProviderSettings(fetcher: typeof fetch = fetch): Promise<ProviderSettingsView> {
  return requestJson<ProviderSettingsView>(fetcher, `${PI_API_PREFIX}/providers`);
}
export async function saveProviderSettings(input: { providers: NonNullable<ProviderSettingsView["providers"]>; keys: Record<string, string>; removeKeys: string[]; revision: number }, fetcher: typeof fetch = fetch): Promise<ProviderSettingsView> {
  return requestJson<ProviderSettingsView>(fetcher, `${PI_API_PREFIX}/providers`, input);
}

export async function getLearning(): Promise<import("./learning/types.ts").LearningView> {
  return requestJson(fetch, `${PI_API_PREFIX}/learning`, undefined, AbortSignal.timeout(15_000));
}
export async function updateLearning(action: import("./learning/types.ts").LearningAction): Promise<import("./learning/types.ts").LearningView> {
  return requestJson(fetch, `${PI_API_PREFIX}/learning`, action, AbortSignal.timeout(15_000));
}

function authorizedFetch(fetcher: typeof fetch, url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return controlPlaneFetch(url, init, fetcher);
}
