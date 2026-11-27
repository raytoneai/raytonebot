/**
 * The agent engines RaytoneBot can drive, and the preset roles built on them.
 * Browser-safe: no Node imports.
 *
 * Every harness ends in the same AgentUX events (CLI streams are translated to Pi's session
 * vocabulary and run through `piAdapter`), so switching roles never changes the UI.
 */
export type AgentHarnessId = "pi" | "claude-code" | "codex" | "dsh";

/** Shared display/probe catalog. A new engine adds an entry and its host adapter here. */
export const AGENT_HARNESSES: readonly { id: AgentHarnessId; label: string; kind: "sdk" | "cli" }[] = [
  { id: "pi", label: "Pi", kind: "sdk" },
  { id: "claude-code", label: "Claude Code", kind: "cli" },
  { id: "codex", label: "Codex CLI", kind: "cli" },
  { id: "dsh", label: "DeepSeek Harness", kind: "cli" },
];

export type HarnessReadinessIssue = "not_installed" | "not_executable" | "version_mismatch" | "isolation_not_enabled" | "isolation_not_ready" | "check_failed" | "runtime_unavailable";

/** A preset agent: one harness plus the job it is best at. Labels live in i18n copy. */
export type AgentPresetId = "assistant" | "planner" | "builder" | "dsh";

/** Initial display names only. Runtime identity and permissions always use IDs. */
export const DEFAULT_BOT_NAMES: Record<AgentPresetId, string> = { assistant: "Raer", planner: "Tonny", builder: "Bob", dsh: "DeepSeek" };

export type AgentPreset = {
  id: AgentPresetId;
  harness: AgentHarnessId;
  /** Engine tools withheld from this role; enforced by the engine, never only described in a prompt. */
  disallowedTools?: readonly string[];
};

export const AGENT_PRESETS: readonly AgentPreset[] = [
  // Default: Pi answers fastest and runs in-process.
  { id: "assistant", harness: "pi" },
  // Claude Code in plan mode: reads and plans, never edits.
  { id: "planner", harness: "claude-code", disallowedTools: ["Edit", "MultiEdit", "NotebookEdit"] },
  // Codex CLI: implements in the workspace.
  { id: "builder", harness: "codex" },
  { id: "dsh", harness: "dsh" },
];

export const DEFAULT_AGENT_PRESET_ID: AgentPresetId = "assistant";

/** Where a CLI harness gets its model: the configured provider (e.g. DeepSeek) or its local login. */
export type ClaudeCodeModelSource = "provider" | "local-login";
export type CliModelSource = ClaudeCodeModelSource;

export type AgentSettings = {
  presetId: AgentPresetId;
  claudeCodeModelSource: ClaudeCodeModelSource;
  /** Codex speaks only the Responses API, which DeepSeek and OpenAI serve; no login needed. */
  codexModelSource: CliModelSource;
};

export type AgentHarnessStatus = {
  id: AgentHarnessId;
  available: boolean;
  version?: string;
  error?: string;
  /** Public reason code; the settings UI never renders raw process errors. */
  issue?: HarnessReadinessIssue;
  checkedAt?: number;
};

export const DEFAULT_AGENT_SETTINGS: AgentSettings = {
  presetId: DEFAULT_AGENT_PRESET_ID,
  claudeCodeModelSource: "provider",
  codexModelSource: "provider",
};

export function isAgentHarnessId(value: unknown): value is AgentHarnessId {
  return typeof value === "string" && AGENT_HARNESSES.some(engine => engine.id === value);
}

export function isAgentPresetId(value: unknown): value is AgentPresetId {
  return AGENT_PRESETS.some((preset) => preset.id === value);
}

export function agentPreset(id: AgentPresetId): AgentPreset {
  return AGENT_PRESETS.find((preset) => preset.id === id) ?? AGENT_PRESETS[0];
}

/** Whether a run with these settings uses the provider connection configured in settings. */
export function settingsUseProvider(settings: AgentSettings): boolean {
  const { harness } = agentPreset(settings.presetId);
  if (harness === "pi" || harness === "dsh") return true;
  if (harness === "claude-code") return settings.claudeCodeModelSource === "provider";
  return settings.codexModelSource === "provider";
}

/**
 * Anthropic-format endpoints for providers that offer one, so Claude Code can run on them.
 * Claude Code appends `/v1/messages` itself; these must not end in `/v1`.
 */
export function anthropicBaseUrlForProvider(provider: {
  id: string;
  protocol: string;
  baseUrl: string;
}): string | undefined {
  if (provider.protocol === "anthropic") return provider.baseUrl.replace(/\/v1\/?$/, "");
  // A provider ID does not authorize sending a custom endpoint's credentials elsewhere.
  if (provider.id === "deepseek" && /^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(provider.baseUrl)) {
    return "https://api.deepseek.com/anthropic";
  }
  return undefined;
}

const STORAGE_KEY = "raytonebot.agentSettings";

export function loadAgentSettings(): AgentSettings {
  if (typeof window === "undefined") return DEFAULT_AGENT_SETTINGS;
  try {
    const parsed = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}") as Partial<AgentSettings>;
    return {
      presetId: isAgentPresetId(parsed.presetId) ? parsed.presetId : DEFAULT_AGENT_SETTINGS.presetId,
      claudeCodeModelSource: parsed.claudeCodeModelSource === "local-login" ? "local-login" : "provider",
      codexModelSource: parsed.codexModelSource === "local-login" ? "local-login" : "provider",
    };
  } catch {
    return DEFAULT_AGENT_SETTINGS;
  }
}

export function saveAgentSettings(settings: AgentSettings) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Private mode or quota: the choice still applies for this page.
  }
}
