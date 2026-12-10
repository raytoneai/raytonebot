import { randomUUID } from "node:crypto";
import { invalidateCliHarnessStatus } from "./cliHarness.ts";
import { createObserverService, type ObserverService } from "./observer/service.ts";
import { createObserverStore } from "./observer/store.ts";
import { ObserverError } from "./observer/types.ts";
import { OBSERVER_ID, isObserverId } from "./observer/identity.ts";
import { observerLogRecords, observerRoutineStats } from "./observer/hostInputs.ts";
import type { ObserverAction } from "../runtime/observerClient.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve as resolvePath } from "node:path";
import { isAppLocale } from "../i18n/locales.ts";
import { ArtifactCatalogError, artifactVersionsResponse, listArtifactCatalog, resolvePublishedArtifactIdentity } from "./artifactCatalog.ts";
import { BotConfigError, BotConfigStore } from "./botConfig.ts";
import { createBotSkillsService, SkillsError } from "./botSkills.ts";
import { browserLoginUrl } from "./browser/browserPolicy.ts";
import { createBrowserService, type BrowserService } from "./browser/browserService.ts";
import { ConversationBranchError } from "./conversationBranch.ts";
import { ConversationRequestError } from "./conversationRequestError.ts";
import { conversationSearchPage, SearchPageError } from "./conversationSearchPage.ts";
import {
  createConversationStore,
  defaultDataDir
} from "./conversationStore.ts";
import {
  isAgentPresetId
} from "./harnessCatalog.ts";
import { runtimeLogger, type RunLimits } from "./hostOperations.ts";
import { createChannelManager, type ConnectorFactories } from "./imChannels/channelManager.ts";
import { ChannelSetupError, createChannelSetup } from "./imChannels/channelSetup.ts";
import { CHANNEL_PLATFORMS, type ChannelPlatform } from "./imChannels/types.ts";
import { LearningError } from "./learning/service.ts";
import { createMcpService, McpError } from "./mcpServers.ts";
import { createMemoryService, MemoryError } from "./memories.ts";
import {
  PI_API_PREFIX,
  type PiPromptInput,
  type PiProviderDefinition
} from "./piClient.ts";
import { piErrorTurnEvents, PROMPT_REJECTED } from "./piErrorTurn.ts";
import { ProviderStore, ProviderStoreError } from "./providerStore.ts";
import { sameOriginRequestAllowed } from "./requestOrigin.ts";
import { ControlAuthError, cloudControlContext, createControlPlaneAuth, type ControlPlaneAuth, type ControlAuthorization } from "./controlPlaneAuth.ts";
import { createRoutineService, RoutineError, type RoutineService } from "./routines.ts";
import { requireAgentIsolation } from "./runtime/agentProcess.ts";
import { VaultError, VaultStore } from "./vault.ts";
import { VaultRequestError } from "./vaultRequests.ts";
import { ArtifactVersionError, ArtifactVersionStore } from "./artifactVersions.ts";
import { sendWorkspaceFile } from "./workspaceDownload.ts";
import { createWorkspaceDocument, listWorkspaceFiles, openWorkspaceFile, readWorkspaceDocument, replaceWorkspaceDocument, searchWorkspaceDocuments, uploadWorkspaceFile, WorkspaceFileError } from "./workspaceFiles.ts";
import { resolveWorkspaceLayout, type WorkspaceLayout } from "./workspaceLayout.ts";

import { createPiRuntimeController, type PiBridgeFactory } from "./piRuntimeController.ts";

import { asRecord, errorMessage, normalizeConversationId } from "./piHostUtils.ts";
import { approvalDecision, browserInput, channelPatch, permissionMode, stringField } from "./piHttpInput.ts";
import { createEngineInstallations, EngineInstallError, type EngineInstallBackend } from "./engineInstallations.ts";

export function createPiHttpHost(options: {
  cwd: string;
  /** Host-owned authorization service; tests inject isolated state, never bypass authentication. */
  controlPlaneAuth?: ControlPlaneAuth;
  /** Host-only isolated runtime fixtures; never configurable over HTTP or inherited by Agents. */
  observerService?: ObserverService;
  observerRuntime?: Pick<Parameters<typeof createObserverService>[0], "explain" | "diagnose" | "repo" | "now" | "idleMs">;
  appRoot?: string;
  sandboxed?: boolean;
  layout?: WorkspaceLayout;
  dataDir?: string;
  bridgeFactory?: PiBridgeFactory;
  limits?: RunLimits;
  channelFactories?: ConnectorFactories;
  /** Runs routines on their schedule (ADR-036); tests that drive runs by hand turn it off. */
  routineClock?: boolean;
  /** The shared browser (ADR-040); tests without one turn it off. */
  browser?: false | BrowserService;
  /** Local testing override; sandbox deployments use the private sibling directory. */
  vaultDir?: string;
  /** Host-owned explicit delivery snapshots; tests may inject a temporary store. */
  artifactVersions?: ArtifactVersionStore;
  /** Host-only test/deployment injection. Never accepts command data from HTTP. */
  installationBackend?: () => EngineInstallBackend | undefined;
}) {
  const layout = options.layout ?? resolveWorkspaceLayout({ fallbackCwd: options.cwd });
  const sandboxed = options.sandboxed ?? process.env.RAYTONEBOT_SANDBOX === "1";
  const dataDir = options.dataDir ?? defaultDataDir();
  const controlPlaneAuth = options.controlPlaneAuth ?? createControlPlaneAuth({ dataDir });
  const observerStore = options.observerService?.store ?? createObserverStore({ dataDir });
  let observer: ObserverService | undefined = options.observerService;
  const artifactVersions = options.artifactVersions ?? new ArtifactVersionStore(`${dataDir}.artifact-versions`);
  const vaultDir = resolvePath(sandboxed ? `${dataDir}.vault` : options.vaultDir ?? process.env.RAYTONEBOT_VAULT_DIR ?? `${dataDir}.vault`);
  const privatePaths = [controlPlaneAuth.root, dataDir, `${dataDir}.provider-secrets`, vaultDir, artifactVersions.root];
  // Bound below: the setup needs the channel manager, which needs the controller.
  let channelSetup: ReturnType<typeof createChannelSetup> | undefined;
  let routines: RoutineService | undefined;
  let installations: ReturnType<typeof createEngineInstallations> | undefined;
  const providers = new ProviderStore(join(`${dataDir}.provider-secrets`, "providers.enc"));
  const vault = new VaultStore(join(vaultDir, "logins.enc"));
  const bots = new BotConfigStore(join(dataDir, "bots.json"));
  const skills = createBotSkillsService({ dataDir });
  const store = createConversationStore(dataDir);
  const mcp = createMcpService({ dataDir, log: runtimeLogger(dataDir) });
  const memory = createMemoryService({ dataDir, log: runtimeLogger(dataDir) });
  const browser = options.browser === false ? undefined : options.browser ?? createBrowserService({ dataDir, log: runtimeLogger(dataDir) });
  const controller = createPiRuntimeController({ ...options, hostMaintenance: () => installations?.busy() ?? false, observerStore, observerHooks: { foregroundStarted: () => observer?.foregroundStarted(), foregroundIdle: () => observer?.foregroundIdle(), completed: (id, version) => observer?.completed(id, version), beforeReuse: async () => observer?.refreshForReuse() }, layout, store, bots, providers, vault, vaultDir, artifactVersions, channelSetup: (run) => channelSetup!.run(run),
    createRoutine: (input) => routines!.create(input), mcpTools: (botId) => mcp.toolkit(botId ? bots.require(botId).mcpServerIds : undefined, serverId => !botId || bots.require(botId).mcpServerIds?.includes(serverId) !== false), memory, skills, browser });
  installations = createEngineInstallations({ dataDir, backend: options.installationBackend, isBusy: () => controller.health().busy || Boolean(observer?.store.state().runs.some(run => run.status === "running")), check: () => {
    invalidateCliHarnessStatus();
    return controller.state(undefined, { refreshHarnesses: true });
  } });
  routines = createRoutineService({ dataDir, bots, runtime: controller, permissionMode: controller.defaultPermissionMode, log: runtimeLogger(dataDir) });
  const stopClock = options.routineClock === false ? undefined : routines.startClock();
  // Starts the enabled channels; the vite plugin creates this host when its server starts.
  const channels = createChannelManager({ bots, runtime: controller, dataDir, defaultPermissionMode: controller.defaultPermissionMode, log: runtimeLogger(dataDir), factories: options.channelFactories });
  channelSetup = createChannelSetup(channels);
  observer ??= createObserverService({ ...options.observerRuntime, hostMaintenance: () => installations?.busy() ?? false, store: observerStore, appRoot: options.appRoot ?? process.cwd(), allowL2: !sandboxed && !process.env.RAYTONEBOT_PUBLIC_ORIGIN, models: () => controller.observerModels(), resolveModel: (provider, model) => controller.observerModel(provider, model), leaseModel: (model, run, usage) => controller.observerModelLease(model, run, usage), conversations: () => controller.observerProjections(), followUpSources: () => controller.observerFollowUpSources(), logs: () => observerLogRecords(dataDir), routines: () => observerRoutineStats(routines!.list()), config: () => ({ models: controller.observerModels(), bots: bots.view().profiles.map(bot => ({ id: bot.id, presetId: bot.presetId, mcpServerIds: bot.mcpServerIds, skillIds: bot.skillIds })), permissionMode: controller.defaultPermissionMode }), usage: () => ({ runs: controller.usage().runs }),
    submitLesson(finding, botId, harness) {
      const bot = bots.require(botId); if (harness !== agentHarness(bot.presetId)) throw new ObserverError("observer_lesson_scope_invalid");
      controller.learning.addObserverCandidate({ conversationId: finding.scope[0]?.conversationId ?? `observer:${finding.observerRunId}`, runId: finding.observerRunId, botId, harness, title: finding.title.slice(0, 80), trigger: finding.proposedAction.description.slice(0, 200), lesson: finding.inference.slice(0, 1200), origin: { kind: "observer", findingId: finding.id, findingRevision: finding.revision, source: finding.scope[0], sources: finding.scope, buildHash: finding.buildStamp.manifestHash, readScopeHash: finding.readScopeHash }, evidenceRefs: finding.evidenceRefs.map(ref => ref.id) });
    } });
  const observerService = observer;
  const stopObserverAuth = controlPlaneAuth.onRevoked(event => observerService.revokeAuthorization(event.authorizedVia));
  let disposal: Promise<void> | undefined;

  return {
    controller,
    controlPlaneAuth,
    observer: observerService,
    async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!url.pathname.startsWith(PI_API_PREFIX)) return false;
      // Defense in depth: the vite plugin guards first; this keeps the controller safe
      // however it is mounted (a cross-origin page must not drive tools in this cwd).
      if (!sameOriginRequestAllowed(req)) {
        sendJson(res, 403, { error: "Cross-origin Pi requests are not allowed.", code: "control_origin_invalid" });
        return true;
      }
      setLocalHeaders(res);
      if (req.method === "OPTIONS") { res.statusCode = 204; res.end(); return true; }
      try {
        const authPath = `${PI_API_PREFIX}/auth`;
        if (url.pathname.startsWith(`${authPath}/`)) {
          if (url.pathname === `${authPath}/exchange` && req.method === "POST") {
            let body: Record<string, unknown>;
            try { body = await readJson(req); } catch { throw new ControlAuthError("control_auth_required"); }
            sendJson(res, 200, controlPlaneAuth.exchange(req, res, body.secret));
          } else if (url.pathname === `${authPath}/session` && req.method === "GET") sendJson(res, 200, controlPlaneAuth.session(req, res));
          else if (url.pathname === `${authPath}/logout` && req.method === "POST") sendJson(res, 200, controlPlaneAuth.logout(req, res));
          else if (url.pathname === `${authPath}/developer/grant` && req.method === "POST") sendJson(res, 200, controlPlaneAuth.changeDeveloper(req, true, res));
          else if (url.pathname === `${authPath}/developer/revoke` && req.method === "POST") sendJson(res, 200, controlPlaneAuth.changeDeveloper(req, false, res));
          else sendJson(res, 405, { error: "Unsupported authorization operation." });
          return true;
        }
        const operationalRead = req.method === "GET" && cloudControlContext(req) && ["health", "routines"].some(path => url.pathname === `${PI_API_PREFIX}/${path}`);
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/health`) {
          if (operationalRead) { controlPlaneAuth.auditCloudRead(req); sendJson(res, 200, controller.health()); }
          else {
            try { controlPlaneAuth.authorize(req, res); sendJson(res, 200, controller.health()); }
            catch (error) { if (!(error instanceof ControlAuthError) || error.status === 503) throw error; sendJson(res, 200, { status: "ok" }); }
          }
          return true;
        }
        const observerConversation = url.pathname.match(new RegExp(`^${PI_API_PREFIX}/conversations/(observer(?::|%3A)[^/]+)(?:/(live|branch))?$`, "i"));
        const requiresDeveloperUrl = url.pathname === `${PI_API_PREFIX}/learning`
          || url.pathname.startsWith(`${PI_API_PREFIX}/observer`)
          || Boolean(observerConversation)
          || ["conversationId", "referencedConversationId"].some(key => isObserverId(url.searchParams.get(key)));
        let authorization: ControlAuthorization | undefined;
        if (operationalRead) controlPlaneAuth.auditCloudRead(req);
        else authorization = controlPlaneAuth.authorize(req, res, requiresDeveloperUrl);
        const readAuthorizedJson = async () => {
          const body = await readJson(req);
          controlPlaneAuth.recheck(req, authorization?.scope === "developer", authorization);
          return body;
        };
        const needsDeveloper = () => {
          if (authorization?.scope === "developer") return authorization;
          authorization = controlPlaneAuth.authorize(req, res, true);
          return authorization;
        };
        if (url.pathname === `${PI_API_PREFIX}/agent-installations`) {
          if (req.method === "GET") sendJson(res, 200, installations!.view());
          else if (req.method === "POST") {
            const body = await readAuthorizedJson();
            if (Object.keys(body).some(key => key !== "engineId" && key !== "requestId")) throw new EngineInstallError("invalid_request");
            sendJson(res, 202, installations!.start(body.engineId, body.requestId));
          } else sendJson(res, 405, { error: "Unsupported installation operation." });
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/observer`) {
          if (req.method === "GET") sendJson(res, 200, await observerService.view());
          else if (req.method === "POST") {
            const body = await readAuthorizedJson();
            if (body.action === "handoff" || body.action === "lesson") bots.require(stringField(body, "botId") ?? "");
            if (body.action === "analyze" && installations!.busy()) throw new EngineInstallError("installer_busy", 409);
            const result = await observerService.update(body as ObserverAction, authorization!, () => controlPlaneAuth.recheck(req, true, authorization));
            sendJson(res, body.action === "analyze" ? 202 : 200, result);
          } else sendJson(res, 405, { error: "Unsupported Observer operation." });
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/observer/follow-up-sources` && req.method === "GET") { sendJson(res, 200, await observerService.followUpSources({ cursor: Number(url.searchParams.get("cursor") ?? 0), limit: Number(url.searchParams.get("limit") ?? 100), query: url.searchParams.get("query") ?? undefined })); return true; }
        const observerFinding = url.pathname.match(new RegExp(`^${PI_API_PREFIX}/observer/findings/([^/]+)$`));
        if (observerFinding && req.method === "GET") { sendJson(res, 200, await observerService.finding(decodeURIComponent(observerFinding[1]), Number(url.searchParams.get("revision")))); return true; }
        if (url.pathname === `${PI_API_PREFIX}/observer/evidence` && req.method === "GET") { sendJson(res, 200, await observerService.evidence(url.searchParams.get("findingId") ?? "", Number(url.searchParams.get("revision")), url.searchParams.get("evidenceId") ?? "")); return true; }
        if (observerConversation) {
          needsDeveloper(); const id = decodeURIComponent(observerConversation[1]);
          if (observerConversation[2] === "branch") throw new ObserverError("observer_native_branch_unavailable", 409);
          if (observerConversation[2] === "live" && req.method === "GET") {
            res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
            const follow = await observerService.follow(id, Math.max(0, Number(url.searchParams.get("after") ?? 0)), event => { if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`); });
            if (!follow) { sendJson(res, 409, { error: "This conversation has no run in progress." }); return true; }
            const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write("\n"); }, 5000);
            res.once("close", () => { clearInterval(heartbeat); follow.stop(); }); await follow.done; clearInterval(heartbeat); follow.stop(); if (!res.writableEnded) res.end(); return true;
          }
          if (req.method === "GET") { const saved = await observerService.conversation(id); if (url.searchParams.get("summary") === "1") { const { events, ...summary } = saved; sendJson(res, 200, { ...summary, eventCount: events.length }); } else sendJson(res, 200, saved); }
          else if (req.method === "DELETE") { await observerService.deleteConversation(id, () => controlPlaneAuth.recheck(req, true, authorization)); sendJson(res, 200, { ok: true }); }
          else if (req.method === "PATCH") { const body = await readAuthorizedJson(); sendJson(res, 200, { title: await observerService.renameConversation(id, stringField(body, "title") ?? "", () => controlPlaneAuth.recheck(req, true, authorization)) }); }
          else sendJson(res, 405, { error: "Unsupported Observer history operation." });
          return true;
        }
        if (["conversationId", "referencedConversationId"].some(key => isObserverId(url.searchParams.get(key)))) needsDeveloper();
        const vaultAnswer = new RegExp(`^${PI_API_PREFIX}/vault/requests/([^/]+)/answer$`).exec(url.pathname);
        if (vaultAnswer) {
          if (req.method !== "POST") { sendJson(res, 405, { error: "Method not allowed." }); return true; }
          if (req.headers["x-raytone-vault"] !== "1" || !req.headers.origin) { sendJson(res, 403, { error: "Confirm Vault use in the RaytoneBot web app." }); return true; }
          if (sandboxed) requireAgentIsolation({ ...process.env, RAYTONEBOT_SANDBOX: "1" });
          let body: Record<string, unknown>;
          try { body = await readAuthorizedJson(); } catch (error) { if (error instanceof ControlAuthError) throw error; throw new VaultRequestError("Invalid Vault request.", 400); }
          const conversationId = stringField(body, "conversationId"), runId = stringField(body, "runId");
          if (!conversationId || !runId) throw new VaultRequestError("Invalid Vault request.", 400);
          if (!controller.resolveVaultInput) throw new VaultRequestError("Vault is unavailable.", 503);
          sendJson(res, 200, await controller.resolveVaultInput(conversationId, vaultAnswer[1], runId, body.answer));
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/vault`) {
          // A custom header prevents cross-site simple requests; this is not same-UID isolation.
          if (req.headers["x-raytone-vault"] !== "1") { sendJson(res, 403, { error: "Open Vault in Settings." }); return true; }
          if (sandboxed) requireAgentIsolation({ ...process.env, RAYTONEBOT_SANDBOX: "1" });
          if (req.method === "GET") sendJson(res, 200, vault.view());
          else if (req.method === "POST" || req.method === "DELETE") {
            let body: Record<string, unknown>;
            try { body = await readAuthorizedJson(); } catch (error) { if (error instanceof ControlAuthError) throw error; throw new VaultError("Invalid Vault request."); }
            sendJson(res, 200, req.method === "POST" ? vault.save(body.item, body.revision) : vault.remove(typeof body.id === "string" ? body.id : "", body.revision));
          } else sendJson(res, 405, { error: "Method not allowed." });
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/providers`) {
          if (req.method === "GET") sendJson(res, 200, providers.view());
          else if (req.method === "POST") {
            if (controller.health().busy) throw new ProviderStoreError("Stop running tasks before saving model services.", 409);
            if (options.sandboxed ?? process.env.RAYTONEBOT_SANDBOX === "1") requireAgentIsolation({ ...process.env, RAYTONEBOT_SANDBOX: "1" });
            let body: Record<string, unknown>;
            try { body = await readAuthorizedJson(); } catch (error) { if (error instanceof ControlAuthError) throw error; throw new ProviderStoreError("Invalid provider save request."); }
            // A turn may have started while the body was arriving. Keep this guard adjacent
            // to the synchronous save/cache invalidation so no running bridge is disposed.
            if (controller.health().busy) throw new ProviderStoreError("Stop running tasks before saving model services.", 409);
            const saved = providers.save(body.providers, body.keys ?? {}, body.removeKeys ?? [], body.revision);
            controller.refreshProviders?.();
            sendJson(res, 200, saved);
          } else sendJson(res, 405, { error: "Unsupported provider operation." });
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/bots` || url.pathname === `${PI_API_PREFIX}/bots/import`) {
          try {
            if (req.method === "GET" && url.pathname.endsWith("/bots")) sendJson(res, 200, bots.view());
            else if (req.method === "POST") {
              const body = await readAuthorizedJson();
              if (url.pathname.endsWith("/import")) {
                const view = bots.import(body.profiles);
                // Older browser-only history bindings become durable without changing an existing identity.
                const bindings = body.conversations;
                if (bindings && typeof bindings === "object" && !Array.isArray(bindings)) {
                  for (const [id, botId] of Object.entries(bindings)) {
                    if (typeof botId !== "string" || !/^[a-zA-Z0-9._:-]{1,160}$/.test(id)) continue;
                    const bot = view.profiles.find(bot => bot.id === botId), saved = store.get(id);
                    if (bot && saved && !saved.botId && !controller.getConversation(id)?.activeRunId && saved.agentPreset === bot.presetId)
                      store.setExtra(id, { botId });
                  }
                }
                sendJson(res, 200, view);
              } else { const saved = bots.save(body.bot, body.revision); controller.refreshTools(); sendJson(res, 200, saved); }
            } else sendJson(res, 405, { error: "Unsupported Bot operation." });
          } catch (error) { if (error instanceof ControlAuthError) throw error;
            if (!(error instanceof BotConfigError)) throw error;
            sendJson(res, error.status, { error: error.message });
          }
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/learning`) {
          try {
            if (req.method === "GET") sendJson(res, 200, controller.learning.state());
            else if (req.method === "POST") sendJson(res, 200, controller.learning.update(await readAuthorizedJson() as unknown as import("./learning/types.ts").LearningAction, authorization));
            else sendJson(res, 405, { error: "Unsupported RSL operation." });
          } catch (error) { if (error instanceof ControlAuthError) throw error; if (!(error instanceof LearningError)) throw error; sendJson(res, error.status, { error: error.message }); }
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/usage`) {
          sendJson(res, 200, controller.usage());
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/skills` || url.pathname === `${PI_API_PREFIX}/skills/remove`) {
          try {
            if (req.method === "GET" && url.pathname.endsWith("/skills")) sendJson(res, 200, skills.state());
            else if (req.method === "POST") {
              const body = await readAuthorizedJson();
              const saved = url.pathname.endsWith("/remove") ? skills.remove(typeof body.id === "string" ? body.id : "", body.revision) : skills.save(body.input, body.revision);
              controller.refreshTools();
              sendJson(res, 200, saved);
            } else sendJson(res, 405, { error: "Unsupported Skills operation." });
          } catch (error) { if (error instanceof ControlAuthError) throw error; if (!(error instanceof SkillsError)) throw error; sendJson(res, error.status, { error: error.message }); }
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/files`) {
          const scope = url.searchParams.get("scope");
          if (req.method === "GET") {
            sendJson(res, 200, await (url.searchParams.get("query") ? searchWorkspaceDocuments(layout, scope, url.searchParams.get("path") ?? "", url.searchParams.get("query"), privatePaths) : listWorkspaceFiles(layout, scope, url.searchParams.get("path") ?? "", privatePaths)));
            return true;
          }
          if (req.method === "POST") {
            sendJson(res, 201, await uploadWorkspaceFile(layout, scope, url.searchParams.get("name"), req, privatePaths, () => controlPlaneAuth.recheck(req)));
            return true;
          }
        }
        if (url.pathname === `${PI_API_PREFIX}/documents`) {
          if (req.method === "GET") {
            const document = await readWorkspaceDocument(layout, url.searchParams.get("scope"), url.searchParams.get("path"), privatePaths);
            const source = controller.listConversations().flatMap(c => (c.documents ?? []).filter(d => d.scope === document.scope && d.path === document.path).map(d => ({ conversationId: c.id, title: c.title, artifactId: d.artifactId })))[0];
            sendJson(res, 200, { ...document, source });
          } else if (req.method === "POST" || req.method === "PUT") {
            const body = await readAuthorizedJson();
            const saved = await controller.withIdleWrite(async () => {
              const id = stringField(body, "conversationId"), artifactId = stringField(body, "artifactId");
              if (id && !controller.getConversation(id)) throw new WorkspaceFileError(404, "Source conversation is unavailable.");
              if (artifactId && artifactId.length > 1000) throw new WorkspaceFileError(400, "Invalid artifact reference.");
              const document = req.method === "PUT"
                ? await replaceWorkspaceDocument(layout, body.scope, body.path, body.content, body.version, privatePaths)
                : await createWorkspaceDocument(layout, body.scope, body.name, body.content, privatePaths);
              if (req.method === "PUT" && !id) {
                for (const source of controller.listConversations()) for (const reference of source.documents ?? []) {
                  if (reference.scope === document.scope && reference.path === document.path) controller.registerDocument(source.id, { ...reference, updatedAt: Date.now() });
                }
              }
              if (id) {
                try { controller.registerDocument(id, { scope: document.scope, path: document.path, name: document.name, artifactId, updatedAt: Date.now() }); }
                catch { throw new WorkspaceFileError(500, `Document saved at ${document.path}, but its source could not be recorded. Check storage before retrying.`); }
              }
              return { status: req.method === "POST" ? 201 : 200,
                body: { ...document, ...(id ? { source: { conversationId: id, title: controller.getConversation(id)?.title, artifactId } } : {}) } };
            });
            sendJson(res, saved.status, saved.body);
          } else sendJson(res, 405, { error: "Unsupported document operation." });
          return true;
        }
        if ((req.method === "GET" || req.method === "HEAD") && url.pathname === `${PI_API_PREFIX}/files/download` && url.searchParams.has("versionId")) {
          const conversationId = stringField(Object.fromEntries(url.searchParams), "conversationId");
          const artifactId = stringField(Object.fromEntries(url.searchParams), "artifactId");
          const versionId = stringField(Object.fromEntries(url.searchParams), "versionId");
          if (!conversationId || !artifactId || !versionId) throw new ArtifactCatalogError("conversationId, artifactId and versionId are required.", 400);
          const identity = await resolvePublishedArtifactIdentity({ store, layout, excluded: privatePaths, bots: bots.catalog(), conversationId, artifactId });
          const entry = await artifactVersions.open({ conversationId: identity.conversationId, artifactId: identity.artifactId, versionId,
            scope: identity.scope, path: identity.path, agent: identity.agent });
          await sendWorkspaceFile(req, res, entry);
          return true;
        }
        if ((req.method === "GET" || req.method === "HEAD") && url.pathname === `${PI_API_PREFIX}/files/download`) {
          const entry = await openWorkspaceFile(layout, url.searchParams.get("scope"), url.searchParams.get("path"), privatePaths);
          await sendWorkspaceFile(req, res, entry);
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/state` && isObserverId(url.searchParams.get("conversationId"))) {
          needsDeveloper(); const view = await observerService.view(); sendJson(res, 200, { available: true, running: view.runState.running, provider: view.model?.provider, model: view.model?.model, models: view.models, tools: ["observer_repo_read", "observer_sessions_search", "observer_aggregate_runs"], systemRole: "observer" }); return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/state`) {
          sendJson(res, 200, await controller.state(url.searchParams.get("conversationId") ?? undefined, { refreshHarnesses: url.searchParams.get("refreshHarnesses") === "1" }));
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/config`) {
          sendJson(res, 200, await controller.configure(await readAuthorizedJson()));
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/channels`) {
          sendJson(res, 200, { channels: channels.list() });
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/channels/setup`) {
          // Carries the bot token: answered from the channel store, never logged or put in events.
          const body = await readAuthorizedJson();
          const action = body.action;
          const conversationId = stringField(body, "conversationId"), requestId = stringField(body, "requestId");
          if (!conversationId || !requestId || (action !== "submit" && action !== "allow" && action !== "reject" && action !== "skip")) {
            sendJson(res, 400, { error: "conversationId, requestId and a valid action are required." });
          } else {
            try {
              sendJson(res, 200, { state: await channelSetup.answer(normalizeConversationId(conversationId), requestId, action, channelPatch(body).fields) ?? null });
            } catch (error) { if (error instanceof ControlAuthError) throw error;
              if (!(error instanceof ChannelSetupError)) throw error;
              sendJson(res, error.status, { error: error.message });
            }
          }
          return true;
        }
        const channelMatch = url.pathname.match(new RegExp(`^${PI_API_PREFIX}/channels/([a-z]+)$`));
        if (req.method === "POST" && channelMatch) {
          const platform = channelMatch[1] as ChannelPlatform;
          if (!CHANNEL_PLATFORMS.includes(platform)) sendJson(res, 404, { error: "Unknown IM channel." });
          else sendJson(res, 200, { channels: channels.update(platform, channelPatch(await readAuthorizedJson())) });
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/routines` || url.pathname.startsWith(`${PI_API_PREFIX}/routines/`)) {
          const [id, action] = url.pathname.slice(`${PI_API_PREFIX}/routines`.length).split("/").filter(Boolean).map(decodeURIComponent);
          try {
            if (req.method === "GET" && !id) sendJson(res, 200, { routines: routines.list() });
            else if (req.method === "POST" && id && action === "run") sendJson(res, 202, await routines.run(id, (await readAuthorizedJson()).occurrenceId));
            else if (req.method === "POST" && id && !action) sendJson(res, 200, routines.update(id, await readAuthorizedJson()));
            else if (req.method === "DELETE" && id && !action) { routines.remove(id); sendJson(res, 200, { ok: true }); }
            else sendJson(res, 404, { error: "Unknown routine request." });
          } catch (error) { if (error instanceof ControlAuthError) throw error;
            if (!(error instanceof RoutineError)) throw error;
            sendJson(res, error.status, { error: error.message });
          }
          return true;
        }
        if (url.pathname.startsWith(`${PI_API_PREFIX}/browser/`)) {
          const action = url.pathname.slice(`${PI_API_PREFIX}/browser/`.length);
          if (!browser) { sendJson(res, 404, { error: "No browser on this host." }); return true; }
          if (req.method === "GET" && action === "state") { sendJson(res, 200, browser.view()); return true; }
          if (req.method === "GET" && action === "stream") {
            // Frames flow only while this stream is open: the Output panel opens it when visible.
            res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", connection: "keep-alive" });
            const stop = browser.watch((event) => {
              if (res.destroyed || res.writableEnded) return;
              // A slow viewer drops frames rather than queueing them.
              if (event.type === "frame" && res.writableLength > 1_000_000) return;
              res.write(`event: ${event.type}\ndata: ${JSON.stringify(event.type === "frame" ? { data: event.data, width: event.width, height: event.height, seq: event.seq, capturedAt: event.capturedAt, pageId: event.pageId, inputId: event.inputId } : event.state)}\n\n`);
            });
            const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n"); }, 15_000);
            res.once("close", () => { clearInterval(heartbeat); stop(); });
            return true;
          }
          if (req.method === "POST" && action === "control") {
            const { action: command, site, url: loginAddress, pageId } = await readAuthorizedJson();
            try {
              if (command === "login") {
                let destination: string;
                try { destination = browserLoginUrl(site, loginAddress); }
                catch (error) { if (error instanceof ControlAuthError) throw error; sendJson(res, 400, { error: errorMessage(error) }); return true; }
                await browser.takeover(destination);
              }
              else if (command === "takeover") await browser.takeover();
              else if (command === "release") await browser.release();
              else if (command === "stop") await browser.stop();
              else if (command === "clear-logins") await browser.clearLogins();
              else if (command === "select-tab" && typeof pageId === "string" && /^[a-zA-Z0-9-]{1,64}$/.test(pageId)) await browser.selectTab(pageId);
              else { sendJson(res, 400, { error: "action must be login, takeover, release, stop, clear-logins or select-tab (pageId required)." }); return true; }
              sendJson(res, 200, browser.view());
            } catch (error) { if (error instanceof ControlAuthError) throw error; sendJson(res, 409, { error: errorMessage(error) }); }
            return true;
          }
          if (req.method === "POST" && action === "input") {
            const body = await readAuthorizedJson();
            const values = Array.isArray(body.inputs) ? body.inputs : [body.input];
            const inputs = values.map(browserInput);
            if (!inputs.length || inputs.length > 64 || inputs.some((input) => !input)) { sendJson(res, 400, { error: "Invalid browser input." }); return true; }
            if ((body.inputId !== undefined && (typeof body.inputId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(body.inputId))) || (body.pageId !== undefined && (typeof body.pageId !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(body.pageId))) ||
              (body.controlEpoch !== undefined && (!Number.isSafeInteger(body.controlEpoch) || Number(body.controlEpoch) < 0))) { sendJson(res, 400, { error: "Invalid browser input target." }); return true; }
            // Freeze even legacy requests once per batch: a tab/control change rejects its remainder.
            const view = browser.view();
            const target = { pageId: typeof body.pageId === "string" ? body.pageId : view.pageId, controlEpoch: typeof body.controlEpoch === "number" ? body.controlEpoch : view.controlEpoch };
            const began = Date.now();
            try {
              for (let index = 0; index < inputs.length; index++) await browser.input(inputs[index]!, target, index === inputs.length - 1 ? body.inputId as string | undefined : undefined);
              runtimeLogger(dataDir)("browser.input_batch", { count: inputs.length, durationMs: Date.now() - began });
              sendJson(res, 200, { ok: true });
            }
            catch (error) { if (error instanceof ControlAuthError) throw error; sendJson(res, 409, { error: errorMessage(error) }); }
            return true;
          }
          sendJson(res, 404, { error: "Unknown browser request." });
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/memories` || url.pathname.startsWith(`${PI_API_PREFIX}/memories/`)) {
          const [id] = url.pathname.slice(`${PI_API_PREFIX}/memories`.length).split("/").filter(Boolean).map(decodeURIComponent);
          try {
            if (req.method === "GET" && !id) sendJson(res, 200, memory.state());
            else if (req.method === "POST" && id === "settings") {
              const before = memory.enabled;
              sendJson(res, 200, memory.setEnabled((await readAuthorizedJson()).enabled));
              // Pi sessions hold their tools: reopen them with or without remember / forget.
              if (memory.enabled !== before) controller.refreshTools();
            }
            else if (req.method === "POST") {
              const body = await readAuthorizedJson();
              const scope = body.scope as import("./memoryTypes.ts").MemoryScope | undefined;
              if (scope?.kind === "bot" && !bots.view().profiles.some(bot => bot.id === scope.id)) throw new MemoryError("Memory Bot is unavailable.", 404);
              if (scope?.kind === "group" && (typeof scope.id !== "string" || !/^[a-zA-Z0-9._:-]{1,160}$/.test(scope.id) || scope.id.includes(".m.") || !store.get(scope.id)?.group)) throw new MemoryError("Memory group is unavailable.", 404);
              const evidence = body.evidence as import("./memoryTypes.ts").MemoryEvidence | null | undefined;
              sendJson(res, id ? 200 : 201, { memory: id ? memory.update(id, body.text, scope, evidence, body.expectedText as string | undefined, body.expectedSnapshot as import("./memoryTypes.ts").MemorySnapshot | undefined) : memory.add(body.text, scope, evidence as import("./memoryTypes.ts").MemoryEvidence | undefined) });
            }
            else if (req.method === "DELETE" && id) { memory.remove(id); sendJson(res, 200, { ok: true }); }
            else sendJson(res, 404, { error: "Unknown memory request." });
          } catch (error) { if (error instanceof ControlAuthError) throw error;
            if (!(error instanceof MemoryError)) throw error;
            sendJson(res, error.status, { error: error.message });
          }
          return true;
        }
        if (url.pathname === `${PI_API_PREFIX}/mcp` || url.pathname.startsWith(`${PI_API_PREFIX}/mcp/`)) {
          // Carries bearer tokens on save: answered from the MCP store, never logged or echoed.
          const [id, action] = url.pathname.slice(`${PI_API_PREFIX}/mcp`.length).split("/").filter(Boolean).map(decodeURIComponent);
          try {
            if (req.method === "GET" && !id) sendJson(res, 200, { servers: mcp.list() });
            else if (req.method === "POST" && !action) { sendJson(res, id ? 200 : 201, { server: await mcp.save(id, await readAuthorizedJson()) }); controller.refreshTools(); }
            else if (req.method === "POST" && id && action === "refresh") { sendJson(res, 200, { server: await mcp.refresh(id) }); controller.refreshTools(); }
            else if (req.method === "DELETE" && id && !action) { mcp.remove(id); sendJson(res, 200, { ok: true }); controller.refreshTools(); }
            else sendJson(res, 404, { error: "Unknown MCP request." });
          } catch (error) { if (error instanceof ControlAuthError) throw error;
            if (!(error instanceof McpError)) throw error;
            sendJson(res, error.status, { error: error.message });
          }
          return true;
        }
        const branchMatch = url.pathname.match(new RegExp(`^${PI_API_PREFIX}/conversations/([^/]+)/branch$`));
        if (req.method === "POST" && branchMatch) {
          const body = await readAuthorizedJson();
          const result = controller.branchConversation(decodeURIComponent(branchMatch[1]), stringField(body, "beforeRunId") ?? "");
          sendJson(res, 201, { conversationId: result.conversation.id, draft: result.draft });
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/steer`) {
          const body = await readAuthorizedJson();
          const conversationId = stringField(body, "conversationId"), runId = stringField(body, "runId");
          const requestId = stringField(body, "requestId"), text = stringField(body, "text")?.trim();
          if (!conversationId || !runId || !requestId || !/^[a-zA-Z0-9_-]{1,100}$/.test(requestId) || !text || text.length > 16000 || text.startsWith("/")) {
            sendJson(res, 400, { error: "A conversation, active run, input id and plain text (up to 16000 characters) are required." });
          } else if (!await controller.steer(conversationId, runId, requestId, text)) {
            sendJson(res, 409, { error: "This run cannot accept input now. Keep the draft or add it to the follow-up queue." });
          } else sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/abort`) {
          const body = await readAuthorizedJson();
          const conversationId = stringField(body, "conversationId"), runId = stringField(body, "runId");
          if (body.conversationId !== undefined && !conversationId?.trim() || body.runId !== undefined && (!runId?.trim() || !conversationId?.trim())) {
            sendJson(res, 400, { error: "A targeted stop requires non-empty conversationId and runId strings." });
          } else if (isObserverId(conversationId)) { needsDeveloper(); sendJson(res, observerService.abort(runId) ? 200 : 409, { stopped: true });
          } else if (!await controller.abort(conversationId, runId)) {
            sendJson(res, 409, { error: "This run is no longer active; no other run was stopped." });
          } else sendJson(res, 200, { ok: true });
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/approval`) {
          res.setHeader("cache-control", "no-store");
          const toolCallId = url.searchParams.get("toolCallId"), conversationId = url.searchParams.get("conversationId"), runId = url.searchParams.get("runId");
          if (!toolCallId || !conversationId || !runId) sendJson(res, 400, { error: "toolCallId, conversationId and runId are required." });
          else sendJson(res, 200, { pending: controller.hasApproval(toolCallId, conversationId, runId) });
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/approval`) {
          const body = await readAuthorizedJson();
          const toolCallId = stringField(body, "toolCallId");
          const decision = approvalDecision(body.decision);
          if (body.runId !== undefined && !stringField(body, "runId")) {
            sendJson(res, 400, { error: "runId must be a non-empty string." });
          } else if (!toolCallId || !decision) {
            sendJson(res, 400, { error: "toolCallId and a valid decision are required." });
          } else if (!controller.resolveApproval(toolCallId, decision, stringField(body, "conversationId"), stringField(body, "runId"))) {
            sendJson(res, 409, { error: "This Pi approval is no longer pending." });
          } else {
            sendJson(res, 200, { ok: true });
          }
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/input`) {
          const body = await readAuthorizedJson();
          const conversationId = stringField(body, "conversationId"), requestId = stringField(body, "requestId");
          if (!conversationId || !requestId) sendJson(res, 400, { error: "conversationId and requestId are required." });
          else {
            try {
              if (!controller.resolveUserInput(conversationId, requestId, body.answers)) sendJson(res, 409, { error: "This question was already answered or is no longer pending." });
              else sendJson(res, 200, { ok: true });
            } catch (error) { if (error instanceof ControlAuthError) throw error; sendJson(res, 400, { error: errorMessage(error) }); }
          }
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/artifacts/versions`) {
          const conversationId = url.searchParams.get("conversationId"), artifactId = url.searchParams.get("artifactId");
          if (!conversationId || !artifactId) throw new ArtifactCatalogError("conversationId and artifactId are required.", 400);
          sendJson(res, 200, await artifactVersionsResponse({ store, versions: artifactVersions, layout, excluded: privatePaths, bots: bots.catalog(), conversationId, artifactId }));
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/artifacts`) {
          sendJson(res, 200, await listArtifactCatalog({ store, layout, excluded: privatePaths, bots: bots.catalog(),
            versions: artifactVersions,
            query: url.searchParams.get("query") ?? undefined, conversationId: url.searchParams.get("conversationId") ?? undefined,
            limit: Number(url.searchParams.get("limit") ?? 50), cursor: url.searchParams.get("cursor") ?? undefined }));
          return true;
        }
        if (req.method === "GET" && url.pathname === `${PI_API_PREFIX}/conversations`) {
          const query = url.searchParams.get("query") ?? undefined;
          if (query && query.length > 200) sendJson(res, 400, { error: "Search query must be at most 200 characters." });
          else {
            const userConversations = controller.listConversations(query).filter(item => !isObserverId(item.id));
            let observerConversations: ReturnType<ObserverService["conversations"]> = [];
            if (controlPlaneAuth.hasDeveloperScope(req)) {
              try {
                await observerService.view();
                if (controlPlaneAuth.hasDeveloperScope(req)) observerConversations = observerService.conversations(query);
              } catch { /* Observer storage/version failures must not hide ordinary conversation history. */ }
            }
            const conversations = [...userConversations, ...observerConversations].sort((a, b) => b.updatedAt - a.updatedAt);
            const page = url.searchParams.has("limit") || url.searchParams.has("cursor")
              ? conversationSearchPage(conversations, query ?? "", Number(url.searchParams.get("limit") ?? 100), url.searchParams.get("cursor") ?? undefined)
              : { conversations };
            sendJson(res, 200, { ...page, unreadable: controller.conversationReadErrors() });
          }
          return true;
        }
        if (req.method === "GET" && url.pathname.startsWith(`${PI_API_PREFIX}/conversations/`) && url.pathname.endsWith("/live")) {
          const id = decodeURIComponent(url.pathname.slice(`${PI_API_PREFIX}/conversations/`.length, -"/live".length));
          const after = Number.parseInt(url.searchParams.get("after") ?? "0", 10);
          res.statusCode = 200;
          res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
          res.setHeader("cache-control", "no-store");
          const follow = controller.followRun(id, Number.isFinite(after) ? after : 0, (event) => {
            if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
          });
          if (!follow) {
            // Nothing running: the saved conversation is complete; the client reads it instead.
            sendJson(res, 409, { error: "This conversation has no run in progress." });
            return true;
          }
          res.flushHeaders();
          const heartbeat = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) res.write("\n");
          }, 5_000);
          res.once("close", () => {
            clearInterval(heartbeat);
            follow.stop();
          });
          await follow.done;
          clearInterval(heartbeat);
          follow.stop();
          if (!res.destroyed && !res.writableEnded) res.end();
          return true;
        }
        if (url.pathname.startsWith(`${PI_API_PREFIX}/conversations/`)) {
          const id = decodeURIComponent(url.pathname.slice(`${PI_API_PREFIX}/conversations/`.length));
          if (req.method === "GET") {
            const conversation = controller.getConversation(id);
            if (conversation && url.searchParams.get("summary") === "1") {
              const { events, cliSession: _cli, piSessionId: _pi, turns: _turns, branch: _branch, ...summary } = conversation;
              sendJson(res, 200, { ...summary, eventCount: events.length });
            } else if (conversation) sendJson(res, 200, conversation);
            else sendJson(res, 404, { error: "Conversation not found." });
            return true;
          }
          if (req.method === "DELETE") {
            controller.deleteConversation(id);
            sendJson(res, 200, { ok: true });
            return true;
          }
          if (req.method === "PATCH") {
            const raw = (await readAuthorizedJson()).title;
            const title = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
            if (!title || title.length > 80) sendJson(res, 400, { error: "A title of 1-80 characters is required." });
            else {
              const saved = controller.renameConversation(id, title);
              if (saved) sendJson(res, 200, { title: saved });
              else sendJson(res, 404, { error: "Conversation not found." });
            }
            return true;
          }
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/provider/test`) {
          const body = await readAuthorizedJson();
          const definition = asRecord(body.provider) as unknown as PiProviderDefinition;
          if (typeof definition.id !== "string" || typeof definition.baseUrl !== "string") {
            sendJson(res, 400, { error: "provider.id and provider.baseUrl are required." });
          } else {
            sendJson(res, 200, await controller.testProvider(definition, stringField(body, "apiKey")));
          }
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/approvals/clear`) {
          const body = await readAuthorizedJson();
          sendJson(res, 200, { alwaysAllowed: controller.clearApprovals(stringField(body, "agentPreset")) });
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/session/new`) {
          const body = await readAuthorizedJson();
          sendJson(res, 200, await controller.newSession(stringField(body, "conversationId")));
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/group/members`) {
          const body = await readAuthorizedJson();
          const id = stringField(body, "conversationId");
          if (!id || !Array.isArray(body.members)) sendJson(res, 400, { error: "conversationId and members are required." });
          else sendJson(res, 200, controller.setGroupMembers(id, body.members as string[], body.availableBots as PiPromptInput["availableBots"], stringField(body, "hostId")));
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/group/prompt`) {
          const body = await readAuthorizedJson();
          const prompt = stringField(body, "prompt")?.trim();
          const conversationId = stringField(body, "conversationId");
          if (!prompt || !conversationId) {
            sendJson(res, 400, { error: "prompt and conversationId are required." });
            return true;
          }
          if (installations!.busy()) throw new EngineInstallError("installer_busy", 409);
          res.statusCode = 200;
          res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
          res.setHeader("cache-control", "no-store");
          res.flushHeaders();
          const requestId = stringField(body, "requestId");
          const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write("\n"); }, 5_000);
          res.once("close", () => clearInterval(heartbeat));
          try {
            await controller.runGroupPrompt({
              referencedConversationIds: body.referencedConversationIds as PiPromptInput["referencedConversationIds"],
              conversationId, requestId, prompt, artifactSubmission: body.artifactSubmission as PiPromptInput["artifactSubmission"], attachments: body.attachments as PiPromptInput["attachments"],
              ...(Array.isArray(body.members) ? { members: body.members as string[] } : {}),
              availableBots: body.availableBots as PiPromptInput["availableBots"], botId: stringField(body, "botId"),
              provider: stringField(body, "provider"),
              model: stringField(body, "model"),
              thinkingLevel: stringField(body, "thinkingLevel"),
              permissionMode: permissionMode(body.permissionMode),
              claudeCodeModelSource: body.claudeCodeModelSource === "local-login" ? "local-login" : "provider",
              codexModelSource: body.codexModelSource === "local-login" ? "local-login" : "provider",
              locale: isAppLocale(body.locale) ? body.locale : undefined,
            }, (event) => { if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`); }, { origin: { kind: "web" }, authorization });
          } catch (error) { if (error instanceof ControlAuthError) throw error;
            for (const event of piErrorTurnEvents({ prompt, message: errorMessage(error), runId: requestId, code: PROMPT_REJECTED })) {
              if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
            }
          } finally {
            clearInterval(heartbeat);
          }
          if (!res.destroyed && !res.writableEnded) res.end();
          return true;
        }
        if (req.method === "POST" && url.pathname === `${PI_API_PREFIX}/prompt`) {
          const body = await readAuthorizedJson();
          if (installations!.busy()) throw new EngineInstallError("installer_busy", 409);
          if (Array.isArray(body.referencedConversationIds) && body.referencedConversationIds.some(isObserverId)) throw new ObserverError("observer_private_reference", 403);
          if (body.botId === OBSERVER_ID || isObserverId(body.conversationId)) {
            const auth = needsDeveloper();
            if (sandboxed || process.env.RAYTONEBOT_PUBLIC_ORIGIN || cloudControlContext(req)) throw new ObserverError("observer_l2_platform_unverified", 403);
            if (body.botId !== OBSERVER_ID || typeof body.conversationId !== "string" || !body.conversationId.startsWith("observer:") || typeof body.prompt !== "string" || !body.prompt.trim() || body.attachments !== undefined && Array.isArray(body.attachments) && body.attachments.length || body.referencedConversationIds !== undefined && Array.isArray(body.referencedConversationIds) && body.referencedConversationIds.length) throw new ObserverError("observer_prompt_invalid");
            res.setHeader("content-type", "application/x-ndjson; charset=utf-8"); res.setHeader("cache-control", "no-store");
            const heartbeat = setInterval(() => { if (res.headersSent && !res.destroyed && !res.writableEnded) res.write("\n"); }, 5000);
            res.once("close", () => clearInterval(heartbeat));
            try { await observerService.run({ question: body.prompt.trim(), conversationId: body.conversationId, clientRequestId: stringField(body, "requestId"), authorization: auth, assertAuthorized: () => controlPlaneAuth.recheck(req, true, auth), onEvent: event => { if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`); } }); }
            finally { clearInterval(heartbeat); }
            if (!res.writableEnded) res.end(); return true;
          }
          const prompt = stringField(body, "prompt")?.trim();
          if (!prompt) {
            sendJson(res, 400, { error: "Pi prompt is required." });
            return true;
          }
          res.statusCode = 200;
          res.setHeader("content-type", "application/x-ndjson; charset=utf-8");
          res.setHeader("cache-control", "no-store");
          res.flushHeaders();
          const conversationId = stringField(body, "conversationId");
          const requestId = stringField(body, "requestId") ?? `run_${randomUUID()}`;
          // A closed tab, reload or dropped connection leaves the run going; the browser can
          // reattach with GET /conversations/:id/live. Only an explicit stop ends it.
          // Proxies in front of the sandbox drop a response that stays silent; a CLI can go quiet
          // for a while (Codex retrying). Blank lines keep it open and are ignored by the client.
          const heartbeat = setInterval(() => {
            if (!res.destroyed && !res.writableEnded) res.write("\n");
          }, 5_000);
          res.once("close", () => clearInterval(heartbeat));
          try {
            await controller.runPrompt({
              referencedConversationIds: body.referencedConversationIds as PiPromptInput["referencedConversationIds"],
              conversationId,
              availableBots: body.availableBots as PiPromptInput["availableBots"], botId: stringField(body, "botId"),
              requestId,
              prompt,
              artifactSubmission: body.artifactSubmission as PiPromptInput["artifactSubmission"],
              attachments: body.attachments as PiPromptInput["attachments"],
              provider: stringField(body, "provider"),
              model: stringField(body, "model"),
              thinkingLevel: stringField(body, "thinkingLevel"),
              permissionMode: permissionMode(body.permissionMode),
              agentPreset: isAgentPresetId(body.agentPreset) ? body.agentPreset : undefined,
              claudeCodeModelSource: body.claudeCodeModelSource === "local-login" ? "local-login" : "provider",
              codexModelSource: body.codexModelSource === "local-login" ? "local-login" : "provider",
              locale: isAppLocale(body.locale) ? body.locale : undefined,
            }, (event) => {
              if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
            }, { origin: { kind: "web" }, authorization, ...(typeof body.observerHandoff === "string" ? { extraHostTools: await observerService.handoffTools(body.observerHandoff, stringField(body, "botId") ?? stringField(body, "agentPreset") ?? "assistant", requestId, () => controller.getConversation(stringField(body, "conversationId") ?? "default")?.activeRunId === requestId) } : {}) });
          } catch (error) { if (error instanceof ControlAuthError) throw error;
            // The 200 headers are already sent. Rejections need a terminal in this stream,
            // but must not be appended to (or stop) the conversation's existing active run.
            for (const event of piErrorTurnEvents({ prompt, message: errorMessage(error), runId: requestId, code: PROMPT_REJECTED })) {
              if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
            }
          } finally {
            clearInterval(heartbeat);
          }
          if (!res.destroyed && !res.writableEnded) res.end();
          return true;
        }
        sendJson(res, 404, { error: "Unknown Pi endpoint." });
      } catch (error) {
        if (error instanceof ObserverError) { if (!res.headersSent) sendJson(res, error.status, { error: error.code, code: error.code }); else if (!res.writableEnded) res.end(); return true; }
        if (error instanceof ControlAuthError) { if (!res.headersSent) sendJson(res, error.status, { error: error.message, code: error.code, trustedEntryAvailable: Boolean(cloudControlContext(req)) }); else res.end(); return true; }
        if (error instanceof EngineInstallError) { if (!res.headersSent) sendJson(res, error.status, { error: error.message, code: error.code }); else res.end(); return true; }
        if (!res.headersSent) sendJson(res, error instanceof VaultRequestError ? error.statusCode : error instanceof ConversationRequestError || error instanceof VaultError || error instanceof ProviderStoreError || error instanceof BotConfigError || error instanceof WorkspaceFileError || error instanceof ConversationBranchError || error instanceof SearchPageError || error instanceof ArtifactCatalogError || error instanceof ArtifactVersionError ? error.status : errorMessage(error).includes("already active") ? 409 : 500, { error: errorMessage(error) });
        else if (!res.destroyed && !res.writableEnded) res.end();
      }
      return true;
    },
    dispose() {
      if (disposal) return disposal;
      stopClock?.();
      stopObserverAuth();
      controlPlaneAuth.dispose();
      channels.dispose();
      disposal = Promise.allSettled([installations!.dispose(), observerService.dispose(), controller.dispose(), browser?.stop()]).then(() => {});
      return disposal;
    },
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > 1_000_000) throw new Error("Pi request body is too large.");
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Pi request body must be a JSON object.");
  return parsed as Record<string, unknown>;
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

function setLocalHeaders(res: ServerResponse) {
  // Intentionally no CORS opt-in. The browser client is same-origin with Vite; allowing another
  // origin to call these endpoints would let an unrelated page drive tools in this cwd.
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
}

function agentHarness(preset: string): string { return preset === "planner" ? "claude-code" : preset === "builder" ? "codex" : preset === "dsh" ? "dsh" : "pi"; }
