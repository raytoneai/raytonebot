import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

import type { PiWireEvent } from "../harness/adapters/piAdapter.ts";
import { AGENT_HARNESSES, type AgentHarnessId, type AgentHarnessStatus, type HarnessReadinessIssue } from "./harnessCatalog.ts";
import { createClaudeStreamTranslator, normalizeClaudeTool, type NormalizedTool } from "./cliStreams.ts";
import { createCodexAppServer, type CodexPermissionRequest } from "./codexAppServer.ts";
import { hostToolContent, type HostToolResult, type HostToolSpec, type McpToolkit } from "./mcpServers.ts";
import type { HostTools } from "./memories.ts";
import { WEB_TOOL_SPECS, type WebTools } from "./webAccess.ts";
import { runLimits } from "./hostOperations.ts";
import { MISSING_NATIVE_SESSION } from "./nativeSession.ts";
import { userQuestions, type UserAnswers, type UserQuestion } from "../runtime/userInput.ts";
import { scrubSecretEnv } from "./runtime/childEnv.ts";
import { agentEnvironment, agentIsolationEnabled, cleanupAgentDirectory, prepareAgentDirectory, requireAgentIsolation, spawnAgentProcess } from "./runtime/agentProcess.ts";
import { appendRecentStderr, createChildProcessTerminator, RUNTIME_PROCESS_GROUP } from "./runtime/process.ts";
import { buildClaudeArgs, buildCodexArgs, claudeEnv, claudeSdkServers, cliCommand, dshInstallation, requireDshIsolationOptIn, CLI_HARNESS_COMMANDS, CLAUDE_HOST_MCP, CODEX_PROVIDER_KEY_ENV } from "./cliHarnessConfig.ts";
export { buildClaudeArgs, buildCodexArgs, claudeEnv, cliCommand, CLAUDE_HOST_MCP, CODEX_PROVIDER_KEY_ENV } from "./cliHarnessConfig.ts";

/** Launch Claude Code and Codex CLI for one turn each. Node-only. */

export type CliPermissionMode = "request" | "auto" | "allow-all";

export type CliRunBase = {
  cwd: string;
  prompt: string;
  permissionMode: CliPermissionMode;
  /** The harness's own session id from an earlier turn of this conversation. */
  resumeId?: string;
  signal: AbortSignal;
  emit: (event: PiWireEvent) => void;
  onSessionId: (id: string) => void;
  onNativeTurn?: (turn: { sessionId: string; id: string }) => void;
  onUserInput?: (request: { toolCallId: string; questions: UserQuestion[]; signal: AbortSignal }) => Promise<UserAnswers>;
  /** web_search / web_fetch, executed by the host; the engine's own web tools are turned off. */
  webTools?: WebTools;
  /** The user's MCP servers (ADR-037), called by the host; each call passes the approval gate. */
  mcpTools?: McpToolkit;
  /** Host tools (remember / forget, ADR-038; the browser, ADR-040) in the host's own server beside the web tools; gated too. */
  hostTools?: HostTools;
};

export type ClaudePermissionRequest = {
  toolCallId: string;
  tool: NormalizedTool;
  /** Announce the call as executing; false when it already was. */
  startExecution(): boolean;
};

export type ClaudeRunOptions = CliRunBase & {
  forkAtMessageId?: string;
  /** Display projection from this native session's previous turn; ignored on a cold start. */
  initialTaskPlan?: unknown;
  /** Anthropic-format endpoint (e.g. DeepSeek). Omitted means the local Claude login. */
  provider?: { baseUrl: string; apiKey: string; model: string };
  appendSystemPrompt?: string;
  disallowedTools?: readonly string[];
  /** Directories outside cwd the agent may use (the shared workspace). */
  addDirs?: readonly string[];
  /** Resolve true to allow; a string denies with that message. */
  onPermission(request: ClaudePermissionRequest): Promise<true | string>;
};

export type CodexRunOptions = CliRunBase & {
  forkBeforeTurnId?: string;
  addDirs?: readonly string[];
  developerInstructions?: string;
  /** A Responses-API provider (e.g. DeepSeek). Omitted means Codex's own login. */
  provider?: { name: string; baseUrl: string; apiKey: string; model: string };
  onPermission(request: CodexPermissionRequest): Promise<true | string>;
};

let statusCache: { generation: number; commandKey: string; at: number; pending: boolean; value: Promise<AgentHarnessStatus[]> } | undefined;
let statusGeneration = 0;

/** Engine-specific requirements supplement the shared bounded CLI probe. */
const harnessRequirements: Partial<Record<AgentHarnessId, () => Pick<AgentHarnessStatus, "issue" | "error"> | undefined>> = {
  dsh: () => {
    try { dshInstallation(); }
    catch (error) { return { issue: (error as NodeJS.ErrnoException).code === "HARNESS_VERSION_MISMATCH" ? "version_mismatch" : "check_failed", error: error instanceof Error ? error.message : String(error) }; }
    try { requireDshIsolationOptIn(); }
    catch (error) { return { issue: "isolation_not_enabled", error: error instanceof Error ? error.message : String(error) }; }
  },
};

/** Whether each CLI can launch here. Cached briefly: settings polls it on every open. */
export function detectCliHarnesses({ refresh = false }: { refresh?: boolean } = {}): Promise<AgentHarnessStatus[]> {
  const commands = AGENT_HARNESSES
    .filter((item): item is typeof item & { id: Exclude<AgentHarnessId, "pi"> } => item.kind === "cli")
    .map(({ id }) => ({ id, command: cliCommand(id) }));
  const commandKey = JSON.stringify([process.env.PATH, commands]);
  if (statusCache?.commandKey === commandKey && (statusCache.pending || (!refresh && Date.now() - statusCache.at < 60_000))) {
    return statusCache.value;
  }
  const probe = ({ id, command }: typeof commands[number]) => new Promise<AgentHarnessStatus>((resolve) => {
    const finish = (result: Omit<AgentHarnessStatus, "id" | "checkedAt">) => resolve({ id, ...result, checkedAt: Date.now() });
    execFile(command, CLI_HARNESS_COMMANDS[id].versionArgs, { timeout: 8_000, maxBuffer: 16 * 1024, env: scrubSecretEnv(process.env) }, (error, stdout) => {
      if (error) {
        const issue: HarnessReadinessIssue = error.code === "ENOENT" ? "not_installed" : error.code === "EACCES" ? "not_executable" : "check_failed";
        finish({ available: false, issue, error: error.message }); return;
      }
      const version = stdout.trim().split("\n")[0].replace(/[\u0000-\u001f\u007f]/g, "").slice(0, 160);
      if (!version) { finish({ available: false, issue: "check_failed", error: "The version command returned no version." }); return; }
      const requirement = harnessRequirements[id]?.();
      if (requirement) { finish({ available: false, version, ...requirement }); return; }
      try { requireAgentIsolation(); }
      catch (error) { finish({ available: false, version, issue: "isolation_not_ready", error: error instanceof Error ? error.message : String(error) }); return; }
      finish({ available: true, version });
    });
  });
  const generation = ++statusGeneration;
  const entry = { generation, commandKey, at: Date.now(), pending: true, value: Promise.all(commands.map(probe)) };
  statusCache = entry;
  void entry.value.finally(() => {
    entry.pending = false;
    if (statusCache?.generation === generation) entry.at = Date.now();
  });
  return entry.value;
}

/** An installation can replace a binary behind an unchanged command path. */
export function invalidateCliHarnessStatus(): void {
  statusCache = undefined;
}

type JsonLine = Record<string, unknown>;

/** Spawn one CLI turn, hand each stdout JSON line to `onLine`, and settle when it exits. */
export async function runCliProcess(params: {
  label: string;
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  stdinLines?: unknown[];
  stdinText?: string;
  onLine(line: JsonLine, stdin: NodeJS.WritableStream): void;
  /** Give an engine time to cancel its separately grouped tools before killing the engine. */
  onAbort?(stdin: NodeJS.WritableStream): void;
  /** Called after each line; true closes stdin (Claude keeps it open for permission replies). */
  isFinished?(): boolean;
}): Promise<void> {
  if (params.signal.aborted) return;
  const maxOutputBytes = runLimits().outputBytes;
  const child = spawnAgentProcess(params.command, params.args, {
    cwd: params.cwd,
    env: params.env,
    windowsHide: true,
    detached: RUNTIME_PROCESS_GROUP,
  });
  let exited = false;
  let stderrTail = "";
  let stdinEnded = false;
  const terminate = createChildProcessTerminator(child, () => exited, undefined, { processGroup: true });
  const endInput = () => {
    if (stdinEnded) return;
    stdinEnded = true;
    if (!child.stdin.destroyed && child.stdin.writable) child.stdin.end();
  };
  let abortTimer: ReturnType<typeof setTimeout> | undefined;
  const abort = () => {
    if (!params.onAbort) { terminate("abort"); return; }
    params.onAbort(child.stdin);
    abortTimer = setTimeout(() => terminate("abort"), 5_000);
  };
  params.signal.addEventListener("abort", abort, { once: true });
  child.stdin.on("error", () => {
    if (!exited && !params.signal.aborted) terminate();
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderrTail = appendRecentStderr(stderrTail, chunk);
  });
  // The budget counts complete events, not streaming deltas: Claude's partial messages and Codex's
  // */delta notifications repeat text the final item carries again, and would cap long turns at
  // a fraction of the limit. Raw bytes still bound one unterminated line before readline buffers it.
  let outputBytes = 0;
  let unterminatedBytes = 0;
  let outputLimit = false;
  const exceedOutput = () => {
    outputLimit = true;
    lines.close();
    child.stdout.destroy();
    terminate("abort");
  };
  child.stdout.on("data", (chunk: Buffer) => {
    const newline = chunk.lastIndexOf(10);
    unterminatedBytes = newline < 0 ? unterminatedBytes + chunk.length : chunk.length - newline - 1;
    if (unterminatedBytes > maxOutputBytes) exceedOutput();
  });
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      exited = true;
      resolve({ code, signal });
    });
  });

  for (const line of params.stdinLines ?? []) child.stdin.write(`${JSON.stringify(line)}\n`);
  if (params.stdinText !== undefined) {
    stdinEnded = true;
    child.stdin.end(params.stdinText);
  }

  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  try {
    for await (const raw of lines) {
      const text = String(raw).trim();
      if (!text.startsWith("{")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const line = parsed as JsonLine;
      if (line.type !== "stream_event" && !(typeof line.method === "string" && /delta$/i.test(line.method))) {
        outputBytes += Buffer.byteLength(text);
        if (outputBytes > maxOutputBytes) { exceedOutput(); break; }
      }
      params.onLine(line, child.stdin);
      if (params.isFinished?.()) endInput();
    }
    const result = await exit;
    if (params.signal.aborted) return;
    if (outputLimit) throw new Error(`${params.label} exceeded the ${maxOutputBytes} byte turn output limit.`);
    if (result.code !== 0) {
      const detail = stderrTail.trim() ? `\n${stderrTail.trim()}` : "";
      throw new Error(`${params.label} exited with code ${result.code ?? "null"}${result.signal ? ` (${result.signal})` : ""}${detail}`);
    }
    if (params.isFinished && !params.isFinished()) throw new Error(`${params.label} closed before completing the turn.`);
  } finally {
    if (abortTimer) clearTimeout(abortTimer);
    params.signal.removeEventListener("abort", abort);
    lines.close();
    endInput();
    terminate();
  }
}

/**
 * Run a CLI turn and, when it fails, report the CLI's own reason (its `turn.failed` / `result`)
 * instead of an exit code wrapped around a stderr dump.
 */
async function failWithReport(
  translator: { readonly failure: string | undefined },
  run: () => Promise<void>,
  hint?: (failure: string) => string | undefined,
): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!translator.failure) throw error;
  }
  if (translator.failure) {
    const extra = hint?.(translator.failure);
    throw new Error(extra ? `${translator.failure}\n${extra}` : translator.failure);
  }
}

function codexHint(failure: string): string | undefined {
  if (/401|unauthori[sz]ed|missing bearer/i.test(failure)) {
    return "Codex is not signed in on this host. Run `codex login` there, or set OPENAI_API_KEY for the server.";
  }
  return undefined;
}

function writeLine(stdin: NodeJS.WritableStream, value: unknown) {
  if (("destroyed" in stdin && stdin.destroyed) || !stdin.writable) return;
  stdin.write(`${JSON.stringify(value)}\n`);
}

function controlResponse(stdin: NodeJS.WritableStream, requestId: string, response: Record<string, unknown>) {
  writeLine(stdin, { type: "control_response", response: { subtype: "success", request_id: requestId, response } });
}

function isMissingSession(message: string): boolean {
  return /no (conversation|session|thread|rollout)[^\n]*found|not found[^\n]*(session|thread|conversation)/i.test(message);
}

/** One Claude Code turn. Throws with the CLI's own message when the turn fails. */
export async function runClaudeCode(options: ClaudeRunOptions): Promise<void> {
  let emitted = 0;
  const emit = (event: PiWireEvent) => {
    emitted += 1;
    options.emit(event);
  };
  const attempt = async (resumeId: string | undefined) => {
    const translator = createClaudeStreamTranslator(emit, resumeId ? options.initialTaskPlan : undefined);
    const controls = new Map<string, AbortController>();
    let finished = false;
    await failWithReport(translator, () => runCliProcess({
      label: "Claude Code",
      command: cliCommand("claude-code"),
      args: buildClaudeArgs({ ...options, resumeId }),
      cwd: options.cwd,
      // The local login may live in ANTHROPIC_* (a gateway); everything else secret stays out.
      env: claudeEnv(scrubSecretEnv(process.env, ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]), options.provider),
      signal: options.signal,
      stdinLines: [
        {
          type: "control_request",
          request_id: "raytonebot_init",
          request: { subtype: "initialize", hooks: {}, sdkMcpServers: claudeSdkServers(options), supportedDialogKinds: [] },
        },
        { type: "user", message: { role: "user", content: options.prompt }, parent_tool_use_id: null },
      ],
      onLine(line, stdin) {
        const type = line.type;
        if (type === "control_request") {
          const id = String(line.request_id);
          const control = new AbortController();
          controls.set(id, control);
          void answerClaudeControl(line, stdin, translator, { ...options, signal: AbortSignal.any([options.signal, control.signal]) })
            .finally(() => controls.delete(id));
          return;
        }
        if (type === "control_cancel_request") controls.get(String(line.request_id))?.abort();
        if (type === "control_response" || type === "keep_alive" || type === "control_cancel_request") return;
        if (type === "assistant" && !line.parent_tool_use_id && typeof line.uuid === "string") {
          const sessionId = typeof line.session_id === "string" ? line.session_id : translator.sessionId;
          if (sessionId) options.onNativeTurn?.({ sessionId, id: line.uuid });
        }
        translator.push(line);
        if (type === "result") finished = true;
        if (translator.sessionId) options.onSessionId(translator.sessionId);
      },
      isFinished: () => finished,
    }));
  };
  try {
    await attempt(options.resumeId);
  } catch (error) {
    // Missing native context is actionable failure; never retry into a different conversation.
    if (options.resumeId && emitted === 0 && isMissingSession(String(error))) throw new Error(MISSING_NATIVE_SESSION);
    else throw error;
  }
}

async function answerClaudeControl(
  line: JsonLine,
  stdin: NodeJS.WritableStream,
  translator: ReturnType<typeof createClaudeStreamTranslator>,
  options: ClaudeRunOptions,
) {
  const requestId = typeof line.request_id === "string" ? line.request_id : undefined;
  const request = line.request && typeof line.request === "object" ? line.request as Record<string, unknown> : undefined;
  if (!requestId || !request) return;
  if (request.subtype === "mcp_message" && request.server_name === CLAUDE_HOST_MCP && (options.webTools || options.hostTools)) {
    const { webTools: web, hostTools: memory } = options;
    const response = await sdkMcpResponse(record(request.message), { name: CLAUDE_HOST_MCP,
      tools: [...web ? WEB_TOOL_SPECS : [], ...memory?.specs ?? []],
      run: (name, args, signal) => memory?.specs.some((spec) => spec.name === name) ? memory.run(name, args, signal)
        : web ? web.run(name, args, signal) : Promise.resolve({ text: `Unknown tool: ${name}.`, isError: true }) }, options.signal);
    if (!options.signal.aborted) controlResponse(stdin, requestId, { mcp_response: response });
    return;
  }
  const userServer = request.subtype === "mcp_message" ? options.mcpTools?.servers.find((server) => server.id === request.server_name) : undefined;
  if (userServer && options.mcpTools) {
    // Claude asked can_use_tool for `mcp__<server>__<tool>` before this call reaches the host.
    const toolkit = options.mcpTools;
    const response = await sdkMcpResponse(record(request.message), { name: userServer.id, tools: userServer.tools,
      run: (name, args, signal) => toolkit.run(`mcp__${userServer.id}__${name}`, args, signal) }, options.signal);
    if (!options.signal.aborted) controlResponse(stdin, requestId, { mcp_response: response });
    return;
  }
  if (request.subtype !== "can_use_tool") {
    writeLine(stdin, {
      type: "control_response",
      response: { subtype: "error", request_id: requestId, error: `Unsupported control request: ${String(request.subtype)}` },
    });
    return;
  }
  const toolName = typeof request.tool_name === "string" ? request.tool_name : "tool";
  const input = request.input && typeof request.input === "object" ? request.input as Record<string, unknown> : {};
  const toolUseID = typeof request.tool_use_id === "string" ? request.tool_use_id : undefined;
  const toolCallId = toolUseID ?? `claude_permission_${requestId}`;
  if (toolName === "AskUserQuestion") {
    try {
      if (!options.onUserInput) throw new Error("User questions are not connected on this host.");
      const questions = userQuestions(input.questions, "claude");
      const answer = await options.onUserInput({ toolCallId, questions, signal: options.signal });
      if (options.signal.aborted) return;
      controlResponse(stdin, requestId, { behavior: "allow", updatedInput: { ...input,
        answers: answer === null ? {} : Object.fromEntries(questions.map((q) => [q.question, answer[q.id].join(", ")])) },
        ...(toolUseID ? { toolUseID } : {}) });
    } catch (error) {
      if (!options.signal.aborted) controlResponse(stdin, requestId, { behavior: "deny", message: error instanceof Error ? error.message : "User input failed." });
    }
    return;
  }
  let decision: true | string;
  try {
    decision = await options.onPermission({
      toolCallId,
      tool: normalizeClaudeTool(toolName, input),
      startExecution: () => translator.startExecution(toolCallId, normalizeClaudeTool(toolName, input)),
    });
  } catch (error) {
    decision = error instanceof Error ? error.message : "Tool execution was denied.";
  }
  controlResponse(stdin, requestId, decision === true
    ? { behavior: "allow", updatedInput: input, ...(toolUseID ? { toolUseID } : {}) }
    : { behavior: "deny", message: decision, ...(toolUseID ? { toolUseID } : {}) });
}

/** The host's web tools as Claude's `raytone` SDK server. */
export function hostMcpResponse(message: Record<string, unknown>, web: WebTools, signal: AbortSignal): Promise<Record<string, unknown>> {
  return sdkMcpResponse(message, { name: CLAUDE_HOST_MCP, tools: WEB_TOOL_SPECS, run: (name, args, runSignal) => web.run(name, args, runSignal) }, signal);
}

/** A minimal MCP server over Claude's control channel: initialize, tools/list, tools/call. */
export async function sdkMcpResponse(message: Record<string, unknown>, server: {
  name: string;
  tools: readonly HostToolSpec[];
  run(name: string, args: unknown, signal: AbortSignal): Promise<HostToolResult>;
}, signal: AbortSignal): Promise<Record<string, unknown>> {
  const id = message.id ?? 0;
  const params = record(message.params);
  const result = (value: unknown) => ({ jsonrpc: "2.0", id, result: value });
  switch (message.method) {
    case "initialize":
      return result({ protocolVersion: typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: { tools: {} }, serverInfo: { name: server.name, version: "0.1.0" } });
    case "tools/list":
      return result({ tools: server.tools });
    case "tools/call": {
      const output = await server.run(String(params.name), params.arguments, signal)
        .catch((error) => ({ text: error instanceof Error ? error.message : "Tool failed.", isError: true }));
      return result({ content: hostToolContent(output), isError: output.isError });
    }
    default:
      // Notifications get an empty result; anything else is not part of this server.
      return message.id === undefined || message.method === "ping" ? result({})
        : { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${String(message.method)}` } };
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** One native app-server turn. Only individual approvals can authorize tool effects. */
export async function runCodex(options: CodexRunOptions): Promise<void> {
  let emitted = 0;
  const emit = (event: PiWireEvent) => {
    emitted += 1;
    options.emit(event);
  };
  const attempt = async (resumeId: string | undefined) => {
    const baseEnv = agentEnvironment(scrubSecretEnv(process.env, options.provider ? [] : ["OPENAI_API_KEY", "CODEX_API_KEY"]));
    const nativeHome = baseEnv.HOME ?? homedir();
    const sessions = join(nativeHome, ".codex", "sessions");
    mkdirSync(sessions, { recursive: true });
    const isolatedHome = mkdtempSync("/tmp/raytone-codex-");
    const codexHome = join(isolatedHome, ".codex");
    mkdirSync(codexHome);
    symlinkSync(sessions, join(codexHome, "sessions"), "dir");
    const auth = join(nativeHome, ".codex", "auth.json");
    if (!options.provider && existsSync(auth)) symlinkSync(auth, join(codexHome, "auth.json"));
    prepareAgentDirectory(isolatedHome);
    const env = { ...baseEnv, HOME: isolatedHome, CODEX_HOME: codexHome,
      ...(options.provider ? { [CODEX_PROVIDER_KEY_ENV]: options.provider.apiKey } : {}) };
    // Desktop/session routing markers must not attach product runs to the user's app-server.
    for (const key of Object.keys(env)) {
      if (key.startsWith("CODEX_") && key !== "CODEX_HOME" && key !== "CODEX_API_KEY") delete env[key as keyof typeof env];
    }
    const protocol = createCodexAppServer({ ...options, resumeId, emit, model: options.provider?.model });
    try {
      await failWithReport(protocol, () => runCliProcess({
        label: "Codex CLI",
        command: cliCommand("codex"),
        args: buildCodexArgs({ ...options, resumeId }, nativeHome),
        cwd: options.cwd,
        env,
        signal: options.signal,
        stdinLines: [protocol.initialize],
        onLine(line, stdin) {
          protocol.push(line, (message) => writeLine(stdin, message));
        },
        isFinished: () => protocol.finished,
      }), codexHint);
    } finally {
      if (agentIsolationEnabled()) cleanupAgentDirectory(isolatedHome);
      else rmSync(isolatedHome, { recursive: true, force: true });
    }
  };
  try {
    await attempt(options.resumeId);
  } catch (error) {
    if (options.resumeId && emitted === 0 && isMissingSession(String(error))) throw new Error(MISSING_NATIVE_SESSION);
    else throw error;
  }
}
