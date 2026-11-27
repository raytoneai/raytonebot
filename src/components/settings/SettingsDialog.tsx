import { ObserverSection } from "./ObserverSection";
import type { ObserverSettingsState } from "../../runtime/useObserver";
import type { ObserverHandoff } from "../../runtime/observerClient";
import type { BotProfile } from "../../runtime/botProfiles";
import type { OutputPanelItem } from "../agent-preview/outputframe/panelItem";
import { controlPlaneCopy, controlPlaneMessage } from "../../i18n/copy/controlPlane";
import { controlPlaneSession } from "../../runtime/controlPlaneSession";
import * as RadixDialog from "@radix-ui/react-dialog";
import { BarChart3, Brain, CalendarClock, Cpu, Info, KeyRound, MessagesSquare, Palette, Plug, Server, ShieldCheck, Terminal, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { featureText } from "../../i18n/copy/features.ts";
import type { LearningSettings } from "../../runtime/useLearning";

import { appVersionLabel } from "../../appVersion";
import { settingsCopy } from "../../i18n/copy/settings";
import { vaultCopy } from "../../i18n/copy/vault";
import { useLocale } from "../../i18n/LocaleContext";
import { type MemoryScope } from "../../pi/memoryTypes";
import { type PiRuntimeState } from "../../pi/piClient";
import type { RoutineDefinitionPatch, RoutineRun } from "../../pi/routineTypes";
import { type ProviderPatch } from "../../runtime/providerSettings";
import type { ImChannelsState } from "../../runtime/useImChannels";
import type { McpServersState } from "../../runtime/useMcpServers";
import type { MemoriesState } from "../../runtime/useMemories";
import { useProviderEditor } from "../../runtime/useProviderEditor";
import type { ProviderSettingsStatus } from "../../runtime/useProviderSettings";
import type { RoutinesState } from "../../runtime/useRoutines";
import { useSettingsNavigation } from "../../runtime/useSettingsNavigation";
import type { SkillsState } from "../../runtime/useSkills";
import type { UsageViewState } from "../../runtime/useUsage";
import type { VaultSettingsState } from "../../runtime/useVault";
import { type AgentFrontendProject, type ProviderConnectionId } from "../../schema/agentuxConfig";
import { type ThemePresetId } from "../../theme/themeTokens";
import { Button, Select } from "../ui";
import { AboutSection } from "./AboutSection";
import { AppearanceSection } from "./AppearanceSection";
import { ChannelsSection } from "./ChannelsSection";
import { LearningSection } from "./LearningSection";
import { McpSection } from "./McpSection";
import { MemorySection, memoryScopeKey } from "./MemorySection";
import { PermissionsSection, type PermissionMode } from "./PermissionsSection";
import { ProvidersSection } from "./ProvidersSection";
import { RoutinesSection } from "./RoutinesSection";
import "./settings.css";
import { SkillsSection } from "./SkillsSection";
import { UsageSection } from "./UsageSection";
import { VaultSection } from "./VaultSection";
import { AgentEnvironmentSection } from "./AgentEnvironmentSection";
import { useAgentEnvironment, type AgentEnvironmentCheck, type AgentInstallerClient } from "../../runtime/useAgentEnvironment";

/**
 * One dialog owns the section rail and provider drafts. Saving persists configuration
 * and explicit credential changes on the host; closing dirty drafts requires a decision.
 */

export type { PermissionMode } from "./PermissionsSection";
export type { ProviderPatch } from "../../runtime/providerSettings";

export type SettingsSectionId = "providers" | "environment" | "permissions" | "channels" | "routines" | "mcp" | "memory" | "vault" | "usage" | "appearance" | "about" | "developer";
type SectionId = SettingsSectionId;

export type SettingsDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  /** Section shown when the dialog opens. */
  initialSection?: SettingsSectionId;
  onSectionChange?: (section: SettingsSectionId) => void;
  initialBotId?: string;
  initialMemoryScope?: MemoryScope;
  project: AgentFrontendProject;
  providerSettingsStatus?: ProviderSettingsStatus;
  runtime?: PiRuntimeState;
  /** Host preflight only. Absent in standalone fixtures and older integrations. */
  onCheckEnvironment?: AgentEnvironmentCheck;
  agentInstaller?: AgentInstallerClient;
  isRunning: boolean;
  savedProviderSettings?: import("../../pi/piClient").ProviderSettingsView;
  sessionKeys: Record<string, string>;
  onSessionKeyChange: (id: ProviderConnectionId, value: string) => void;
  onUpdateProvider: (id: ProviderConnectionId, patch: ProviderPatch) => void;
  onSetDefaultProvider: (id: ProviderConnectionId) => void;
  /** Persist configuration and explicit credential changes on the host before applying. */
  onSaveProviders?: (providers: AgentFrontendProject["providers"], keys: Record<string, string>, removeKeys: string[]) => void | Promise<void>;
  permissionDefault?: PermissionMode;
  onPermissionDefaultChange: (mode: PermissionMode | undefined) => void;
  themePreset: ThemePresetId;
  onThemeChange: (id: ThemePresetId) => void;
  /** IM channels from the host; the section is hidden when absent (fixtures, static previews). */
  imChannels?: ImChannelsState;
  /** Routines from the host (ADR-033); the section is hidden when absent (fixtures, static previews). */
  routines?: RoutinesState;
  /** MCP servers from the host (ADR-037); the section is hidden when absent (fixtures, static previews). */
  mcpServers?: McpServersState;
  /** Text Skills share the existing MCP settings surface. */
  skills?: SkillsState;
  usage?: UsageViewState;
  learning?: LearningSettings;
  observer?: ObserverSettingsState;
  observerBots?: readonly BotProfile[];
  onOpenObserverChat?: () => void;
  onOpenObserverOutput?: (item: OutputPanelItem) => void;
  onObserverHandoff?: (handoff: ObserverHandoff, draft: string) => void;
  /** Cross-conversation memory from the host (ADR-038); the section is hidden when absent (fixtures, static previews). */
  memories?: MemoriesState;
  memoryScopes?: { scope: MemoryScope; label: string }[];
  /** Public login metadata; absent in fixtures and static previews. */
  vault?: VaultSettingsState;
  /** Opens a routine's conversation and closes the dialog. */
  onOpenConversation?: (conversationId: string, target?: Pick<RoutineRun, "runId" | "textId">) => void;
};

export function SettingsDialog(props: SettingsDialogProps) {
  const { locale } = useLocale();
  const t = settingsCopy[locale];
  const auth = useSyncExternalStore(controlPlaneSession.subscribe, controlPlaneSession.getSnapshot);
  const authCopy = controlPlaneCopy[locale];
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string>();
  const [confirmRevokeDeveloper, setConfirmRevokeDeveloper] = useState(false);
  const authorize = async (action: () => Promise<void>) => {
    if (authBusy) return;
    setConfirmRevokeDeveloper(false);
    setAuthBusy(true); setAuthError(undefined);
    try { await action(); }
    catch (error) { setAuthError(controlPlaneMessage(locale, error instanceof Error ? error.message : undefined)); }
    finally { setAuthBusy(false); }
  };
  const [section, setSection] = useState<SectionId>(props.initialSection ?? "providers");
  const initialSectionRef = useRef(props.initialSection);
  initialSectionRef.current = props.initialSection;
  const wasOpenRef = useRef(false);
  const onSectionChangeRef = useRef(props.onSectionChange);
  onSectionChangeRef.current = props.onSectionChange;
  const selectSection = (next: SectionId) => {
    setSection(next);
    onSectionChangeRef.current?.(next);
  };
  const environment = useAgentEnvironment(props.open && section === "environment", props.onCheckEnvironment, props.agentInstaller);
  const navigationRef = useSettingsNavigation(props.open, section, locale);
  const [confirmClose, setConfirmClose] = useState(false);
  // Closing settings or changing sections keeps unsaved routine drafts for this page session.
  const [routineDrafts, setRoutineDrafts] = useState<Record<string, RoutineDefinitionPatch | undefined>>({});
  const editor = useProviderEditor(props.project.providers, props.sessionKeys, async (providers, keys, removeKeys) => {
    if (props.onSaveProviders) return props.onSaveProviders(providers, keys, removeKeys);
    // Optional callback keeps standalone fixtures and older hosts compatible.
    for (const provider of providers.connections) {
      const original = props.project.providers.connections.find(item => item.id === provider.id);
      if (JSON.stringify(provider) !== JSON.stringify(original)) props.onUpdateProvider(provider.id, {
        baseUrl: provider.baseUrl, defaultModel: provider.defaultModel, models: provider.models, modelOptions: provider.modelOptions,
        enabled: provider.enabled, added: provider.added, authEnvVar: provider.auth.envVar,
      });
      if (keys[provider.id] !== props.sessionKeys[provider.id]) props.onSessionKeyChange(provider.id, keys[provider.id] ?? "");
    }
    if (providers.defaultProviderId !== props.project.providers.defaultProviderId) props.onSetDefaultProvider(providers.defaultProviderId);
  });
  const saving = editor.status === "saving";
  const requestOpenChange = (open: boolean) => {
    if (!open && saving) return;
    if (!open && editor.dirty) { selectSection("providers"); setConfirmClose(true); return; }
    props.onOpenChange(open);
  };
  useEffect(() => {
    if (props.open && !wasOpenRef.current) {
      selectSection(initialSectionRef.current ?? "providers");
      setConfirmClose(false);
    }
    wasOpenRef.current = props.open;
  }, [props.open]);
  useEffect(() => {
    if (!props.open || section !== "developer" || !auth.authenticated || !auth.developerScope) {
      setConfirmRevokeDeveloper(false);
    }
  }, [props.open, section, auth.authenticated, auth.developerScope]);
  const nav: { id: SectionId; label: string; Icon: typeof Server }[] = [
    { id: "providers", label: t.nav.providers, Icon: Server },
    ...(props.onCheckEnvironment ? [{ id: "environment" as const, label: t.nav.environment, Icon: Cpu }] : []),
    { id: "permissions", label: t.nav.permissions, Icon: ShieldCheck },
    ...(props.imChannels ? [{ id: "channels" as const, label: t.nav.channels, Icon: MessagesSquare }] : []),
    ...(props.routines ? [{ id: "routines" as const, label: t.nav.routines, Icon: CalendarClock }] : []),
    ...(props.mcpServers || props.skills ? [{ id: "mcp" as const, label: props.skills ? (featureText(locale, "MCP & Skills")) : t.nav.mcp, Icon: Plug }] : []),
    ...(props.memories ? [{ id: "memory" as const, label: t.nav.memory, Icon: Brain }] : []),
    ...(props.usage ? [{ id: "usage" as const, label: featureText(locale, "Model usage"), Icon: BarChart3 }] : []),
    ...(props.vault ? [{ id: "vault" as const, label: vaultCopy[locale].nav, Icon: KeyRound }] : []),
    { id: "appearance", label: t.nav.appearance, Icon: Palette },
    ...(props.learning || auth.enabled ? [{ id: "developer" as const, label: featureText(locale, "Developer"), Icon: Terminal }] : []),
    { id: "about", label: t.nav.about, Icon: Info },
  ];

  return (
    <RadixDialog.Root open={props.open} onOpenChange={requestOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="settings-overlay" />
        <RadixDialog.Content className="settings-dialog" aria-describedby={undefined} onCloseAutoFocus={props.onCloseAutoFocus}>
          <nav ref={navigationRef} className="settings-rail" aria-label={t.title}>
            <RadixDialog.Title className="settings-rail-title">{t.title}</RadixDialog.Title>
            <div className="settings-mobile-nav">
              <Select
                aria-label={t.title}
                value={section}
                onChange={(event) => selectSection(event.currentTarget.value as SectionId)}
              >
                {nav.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </Select>
            </div>
            {nav.map(({ id, label, Icon }) => (
              <button
                type="button"
                key={id}
                className="settings-rail-item"
                data-group-start={id === "channels" || id === "appearance" || undefined}
                aria-current={section === id ? "page" : undefined}
                onClick={() => selectSection(id)}
              >
                <Icon size={15} aria-hidden="true" />
                {label}
              </button>
            ))}
            <span className="settings-rail-version">{appVersionLabel}</span>
          </nav>
          <section className="settings-body" aria-label={nav.find((item) => item.id === section)?.label}>
            <header className="settings-body-header">
              <h2>{nav.find((item) => item.id === section)?.label}</h2>
              <RadixDialog.Close className="settings-close" aria-label={t.close}>
                <X size={16} aria-hidden="true" />
              </RadixDialog.Close>
            </header>
            <div className="settings-body-scroll">
              {section === "providers" ? <fieldset className="settings-provider-fields" disabled={saving} aria-label={t.nav.providers}>
                <ProvidersSection t={t} runtime={props.runtime} sessionKeys={editor.keys} isRunning={props.isRunning} providerSettingsStatus={props.providerSettingsStatus} savedProviderSettings={props.savedProviderSettings} project={{ ...props.project, providers: editor.providers }}
                  probeRevision={editor.revision} removeKeys={editor.removeKeys} onToggleRemoveKey={editor.toggleRemoveKey}
                  onUpdateProvider={editor.update} onSessionKeyChange={editor.setKey} onSetDefaultProvider={editor.setDefault} />
              </fieldset> : null}
              {section === "permissions" ? <PermissionsSection t={t} runtime={props.runtime} permissionDefault={props.permissionDefault} onPermissionDefaultChange={props.onPermissionDefaultChange} /> : null}
              {section === "environment" && props.onCheckEnvironment ? <AgentEnvironmentSection state={environment} /> : null}
              {section === "channels" && props.imChannels ? <ChannelsSection t={t} state={props.imChannels} /> : null}
              {section === "routines" && props.routines ? <RoutinesSection key={props.initialBotId ?? "all"} t={t} state={props.routines} initialBotId={props.initialBotId} onOpenConversation={props.onOpenConversation}
                drafts={routineDrafts} onDraft={(id, draft) => setRoutineDrafts(current => ({ ...current, [id]: draft }))} /> : null}
              {section === "mcp" && props.mcpServers ? <McpSection t={t} state={props.mcpServers} /> : null}
              {/* Keep non-secret editors mounted across section changes; hidden removes them from keyboard navigation. */}
              {props.skills ? <div hidden={section !== "mcp"}><SkillsSection state={props.skills} /></div> : null}
              {props.memories ? <div hidden={section !== "memory"}><MemorySection key={props.initialMemoryScope ? memoryScopeKey(props.initialMemoryScope) : "all"} t={t} state={props.memories} scopes={props.memoryScopes} initialScope={props.initialMemoryScope} /></div> : null}
              {section === "developer" ? <>
                {auth.enabled ? <section className="settings-section">
                  <h3>{authCopy.title}</h3>
                  <p role={auth.authenticated ? "status" : "alert"}>{auth.authenticated ? authCopy.authorized : controlPlaneMessage(locale, auth.code)}</p>
                  {authError ? <p className="settings-status" data-tone="error" role="alert">{authError}</p> : null}
                  {!auth.authenticated ? <>
                    <p className="settings-note">{auth.trustedEntryAvailable === false ? authCopy.localReopen : authCopy.reopen}</p>
                    {auth.trustedEntryAvailable === true ? (
                      <div className="settings-provider-actions settings-vault-actions">
                        <Button size="sm" disabled={authBusy} onClick={() => void authorize(() => controlPlaneSession.authorizeTrustedEntry())}>{authCopy.trustedEntry}</Button>
                      </div>
                    ) : null}
                  </> : <>
                    {!auth.developerScope ? <p className="settings-note">{authCopy.grantNote}</p>
                      : confirmRevokeDeveloper ? <p className="settings-note" role="status">{authCopy.revokeNote}</p> : null}
                    <div className="settings-provider-actions settings-vault-actions">
                      {auth.developerScope ? (
                        <Button
                          size="sm"
                          disabled={authBusy}
                          onBlur={() => setConfirmRevokeDeveloper(false)}
                          onClick={() => {
                            if (!confirmRevokeDeveloper) {
                              setConfirmRevokeDeveloper(true);
                              return;
                            }
                            void authorize(() => controlPlaneSession.changeDeveloperScope(false));
                          }}
                        >
                          {confirmRevokeDeveloper ? authCopy.revokeConfirm : authCopy.revoke}
                        </Button>
                      ) : (
                        <Button size="sm" disabled={authBusy} onClick={() => void authorize(() => controlPlaneSession.changeDeveloperScope(true))}>
                          {authCopy.grant}
                        </Button>
                      )}
                      <Button size="sm" disabled={authBusy} onClick={() => void authorize(() => controlPlaneSession.logout())}>{authCopy.logout}</Button>
                    </div>
                  </>}
                </section> : null}
                {props.observer && auth.authenticated && auth.developerScope && props.onOpenObserverChat && props.onOpenObserverOutput && props.onObserverHandoff ? <ObserverSection observer={props.observer} bots={props.observerBots ?? []} onOpenChat={props.onOpenObserverChat} onOpenOutput={props.onOpenObserverOutput} onHandoff={props.onObserverHandoff} onOpenConversation={props.onOpenConversation} /> : null}
                {props.learning && (!auth.enabled || auth.authenticated && auth.developerScope) ? <LearningSection learning={props.learning} /> : null}
              </> : null}
              {section === "usage" && props.usage ? <UsageSection usage={props.usage} /> : null}
              {props.open && section === "vault" && props.vault ? <VaultSection state={props.vault} /> : null}
              {section === "appearance" ? <AppearanceSection t={t} themePreset={props.themePreset} onThemeChange={props.onThemeChange} /> : null}
              {section === "about" ? <AboutSection t={t} runtime={props.runtime} /> : null}
            </div>
            {section === "providers" ? <footer className="settings-save-footer">
              <p className="settings-note">{t.providers.saveScope}{props.runtime?.sandboxed ? ` ${t.providers.sandboxSaveScope}` : ""}</p>
              <div className="settings-save-actions">
                <span className="settings-status" role="status" data-tone={editor.invalid || editor.status === "failed" || editor.status === "conflict" ? "error" : editor.status === "saved" ? "ok" : "muted"}>
                  {editor.invalid ? `${editor.invalid.provider.label}${locale === "en" ? ": " : "："}${editor.invalid.field === "modelOptions" ? (featureText(locale, "Check model options. Output cannot exceed the context window.")) : t.providers.validation[editor.invalid.field!]}`
                    : editor.status === "failed" ? t.providers.saveFailed : editor.status === "conflict" ? t.providers.saveConflict
                    : saving ? t.providers.saving : confirmClose ? t.providers.unsavedClose : props.isRunning ? t.providers.runningHint
                    : editor.dirty ? t.providers.unsaved : editor.status === "saved" ? t.providers.saved : ""}
                </span>
                <span className="settings-spacer" />
                {confirmClose ? <Button size="sm" variant="ghost" autoFocus disabled={saving} onClick={() => setConfirmClose(false)}>{t.providers.keepEditing}</Button> : null}
                <Button size="sm" variant="ghost" disabled={!editor.dirty || saving} onClick={() => {
                  editor.reset(); if (confirmClose) { setConfirmClose(false); props.onOpenChange(false); }
                }}>{confirmClose ? t.providers.discardClose : t.providers.discard}</Button>
                <Button size="sm" variant="primary" disabled={!editor.dirty || Boolean(editor.invalid) || props.isRunning} loading={saving} onClick={async () => {
                  if (await editor.save() && confirmClose) { setConfirmClose(false); props.onOpenChange(false); }
                }}>{confirmClose ? t.providers.saveClose : t.providers.save}</Button>
              </div>
            </footer> : null}
          </section>
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
