import { HTML_LANG } from "../../i18n/locales";
import { featureText } from "../../i18n/copy/features.ts";
import { Brain, Bug, ChevronRight, FileText, Gauge, Image as ImageIcon, ListPlus, MessageSquareText, Mic, Paperclip, Pencil, Plus, SquarePen, Rocket, Search, Send, ShieldCheck, ShieldHalf, ShieldOff, Sparkles, Square, X } from "lucide-react";
import { AgentAvatar, AgentPersonaProvider } from "../../avatars/AgentPersona";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { composerActivityCopy } from "../../i18n/copy/composerActivity";
import { useShellExtras } from "../shell/ShellExtras";
import { applyMention, mentionMatches, mentionQuery } from "../../runtime/mentionCompletion";
import { isCompositionKey, shouldSubmitComposer } from "../../runtime/composerKeyboard";
import { createQueueEntrance, queueRowEnters, queueSeen, type QueueEntrance } from "../../runtime/queueEntrance";
import type { PiPromptAttachment } from "../../pi/piClient";
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import {
  defaultProviderConnection,
  enabledProviderConnections,
  type AgentFrontendProject,
  type ProviderConnectionId,
} from "../../schema/agentuxConfig";

import { StateIcon } from "../../agentmatrix";
import { useSteeringInput } from "../../runtime/useSteeringInput";
import { useCopy, useLocale } from "../../i18n/LocaleContext";
import { Button, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger, IconButton, SelectMenu, Textarea } from "../ui";

/**
 * Approval modes, least to most permissive. The host enforces approval policy;
 * only `allow-all` gets the danger tone. See docs/product/10-agents-and-permissions.md.
 */
export type PermissionMode = "request" | "auto" | "allow-all";
export type ThinkingBudgetMode = "fast" | "medium" | "expert";

const PERMISSION_MODES: ReadonlyArray<{
  id: PermissionMode;
  Icon: typeof ShieldCheck;
  tone?: "danger";
}> = [
  { id: "request", Icon: ShieldCheck },
  { id: "auto", Icon: ShieldHalf },
  { id: "allow-all", Icon: ShieldOff, tone: "danger" },
];

/** Copy keys per mode, so the trigger and the menu rows can never drift apart. */
const permissionLabelKey = (mode: PermissionMode) =>
  mode === "request"
    ? "toolPermissionRequest" as const
    : mode === "auto"
      ? "toolPermissionAuto" as const
      : "toolPermissionAllowAll" as const;

const permissionHintKey = (mode: PermissionMode) =>
  mode === "request"
    ? "toolPermissionRequestHint" as const
    : mode === "auto"
      ? "toolPermissionAutoHint" as const
      : "toolPermissionAllowAllHint" as const;

export type ComposerSubmitAttachment = (
  { file: File; reference?: never; chatReference?: never }
  | { file?: never; reference: PiPromptAttachment; chatReference?: never }
  | { file?: never; reference?: never; chatReference: { conversationId: string; title: string } }
) & {
  name: string;
  isImage: boolean;
  imageSrc?: string;
};

export type ComposerDraft = {
  prompt: string;
  attachments: (ComposerSubmitAttachment & { id: string })[];
  runOptions?: Partial<ComposerRunOptions>;
};

export type ComposerSubmitContext = {
  attachments: readonly ComposerSubmitAttachment[];
  permissionMode: PermissionMode;
  budgetMode: ThinkingBudgetMode;
  draftSnapshot?: { prompt: string; attachmentIds: string[] };
  /** Clear the draft only after the host accepts the turn. */
  onAccepted?: () => void;
};

export type ComposerRunOptions = Pick<ComposerSubmitContext, "permissionMode" | "budgetMode">;

type SpeechRecognitionEventLike = {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      [index: number]: { transcript: string };
    };
  };
};

type SpeechRecognitionLike = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  abort: () => void;
  start: () => void;
  stop: () => void;
};

type SpeechRecognitionWindow = Window & {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
};

export function ComposerFrame({
  project,
  modelOptions,
  onSubmit,
  onProviderChange,
  onModelChange,
  isRunning = false,
  onStop,
  providerSettingsControl,
  welcomeGreeting,
  isWelcome = false,
  defaultPermissionMode = "request",
}: {
  project: AgentFrontendProject;
  modelOptions: readonly string[];
  onSubmit: (prompt: string, context?: ComposerSubmitContext) => void | Promise<boolean | void>;
  onProviderChange: (providerId: ProviderConnectionId) => void;
  onModelChange: (model: string) => void;
  isRunning?: boolean;
  onStop?: () => void;
  providerSettingsControl?: ReactNode;
  welcomeGreeting?: string;
  isWelcome?: boolean;
  defaultPermissionMode?: PermissionMode;
}) {
  const copy = useCopy();
  const { locale } = useLocale();
  const steerLabel = locale === "zh" ? "调整当前任务" : locale === "ja" ? "現在のタスクを調整" : "Adjust current task";
  const { diagnostic, composerPlaceholder, composerDraft, composerOptions, composerFocus, stopStatus, composerQueue, welcomeGroup, composerMentions, composerActivity, onBrowseWorkspace, providerSelection, chatReferences, navigation, setupNotice } = useShellExtras();
  const reduceMotion = useReducedMotion();
  const workingPersona = composerActivity?.persona;
  const activityCopy = composerActivityCopy[locale];
  const activityState = stopStatus === "pending" ? "stopping" : workingPersona?.state ?? "thinking";
  const activityLabel = activityState in activityCopy ? activityCopy[activityState as keyof typeof activityCopy] : activityCopy.thinking;
  const promptShortcuts = [
    { label: copy.composer.frame.shortcuts.inspectFiles, Icon: Search },
    { label: copy.composer.frame.shortcuts.fixTest, Icon: Bug },
    { label: copy.composer.frame.shortcuts.explainChange, Icon: MessageSquareText },
  ] as const;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (composerFocus) textareaRef.current?.focus(); }, [composerFocus]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const speechRecognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const [localDraft, setLocalDraft] = useState<ComposerDraft>({ prompt: "", attachments: [] });
  const draft = composerDraft?.value ?? localDraft;
  const updateDraft = composerDraft?.onChange ?? setLocalDraft;
  const { steering, notice: steeringNotice, submit: submitSteering } = useSteeringInput(composerQueue?.onSteer, updateDraft, locale, composerQueue?.inputScope);
  const promptValue = draft.prompt;
  const attachedFiles = draft.attachments;
  const attachedChats = new Set(attachedFiles.flatMap(attachment => attachment.chatReference ? [attachment.chatReference.conversationId] : []));
  const chatReferenceLabel = featureText(locale, "Reference chat");
  const setPromptValue = (value: SetStateAction<string>) => updateDraft((current) => ({
    ...current, prompt: typeof value === "function" ? value(current.prompt) : value,
  }));
  const setAttachedFiles = (value: SetStateAction<ComposerDraft["attachments"]>) => updateDraft((current) => ({
    ...current, attachments: typeof value === "function" ? value(current.attachments) : value,
  }));
  const [localPermissionMode, setLocalPermissionMode] = useState<PermissionMode>(defaultPermissionMode);
  const permissionMode = composerOptions?.value.permissionMode ?? localPermissionMode;
  const setPermissionMode = (value: PermissionMode) => composerOptions
    ? composerOptions.onChange({ permissionMode: value }) : setLocalPermissionMode(value);
  // Only a follow-up the user just added gets the queue's entrance; a queue restored with a
  // conversation, and another conversation's queue, render settled (see runtime/queueEntrance.ts).
  // Read from a ref by the row's ref callback and written by the effect below, so the two renders
  // an enqueue produces cannot clear it.
  const queueIds = composerQueue?.items.map((item) => item.id) ?? [];
  const queueScope = composerQueue?.inputScope;
  const queueEntrance = useRef<QueueEntrance>(createQueueEntrance());
  useEffect(() => { queueSeen(queueEntrance.current, queueScope, queueIds); });
  const permissionModeChosen = useRef(false);
  // The host reports its default after mount; follow it until the user picks a mode.
  useEffect(() => {
    if (!permissionModeChosen.current) setLocalPermissionMode(defaultPermissionMode);
  }, [defaultPermissionMode]);
  const [localBudgetMode, setLocalBudgetMode] = useState<ThinkingBudgetMode>("medium");
  const budgetMode = composerOptions?.value.budgetMode ?? localBudgetMode;
  const setBudgetMode = (value: ThinkingBudgetMode) => composerOptions
    ? composerOptions.onChange({ budgetMode: value }) : setLocalBudgetMode(value);
  const [isListening, setIsListening] = useState(false);
  // Group chat "@" completion: the caret decides which "@word" is being typed.
  const [caret, setCaret] = useState<number>();
  const [mentionIndex, setMentionIndex] = useState(0);
  const [mentionDismissed, setMentionDismissed] = useState<number>();
  const mention = composerMentions?.length && caret !== undefined ? mentionQuery(promptValue, caret) : undefined;
  const mentionOptions = mention && mention.start !== mentionDismissed ? mentionMatches(composerMentions ?? [], mention.query) : [];
  const mentionActive = mentionOptions.length ? Math.min(mentionIndex, mentionOptions.length - 1) : 0;
  useEffect(() => setMentionIndex(0), [mention?.start, mention?.query]);
  const trackCaret = (textarea: HTMLTextAreaElement) => setCaret(textarea.selectionStart === textarea.selectionEnd ? textarea.selectionStart : undefined);
  function pickMention(name: string) {
    if (!mention) return;
    const next = applyMention(promptValue, mention, name);
    setPromptValue(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => textareaRef.current?.setSelectionRange(next.caret, next.caret));
  }
  function mentionKeys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (mentionOptions.length && !isCompositionKey(event.nativeEvent)) {
      const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
      if (step) {
        event.preventDefault();
        setMentionIndex((mentionActive + step + mentionOptions.length) % mentionOptions.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !event.shiftKey) {
        event.preventDefault();
        pickMention(mentionOptions[mentionActive].handle ?? mentionOptions[mentionActive].name);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setMentionDismissed(mention?.start);
        return;
      }
    }
    submitOnEnter(event);
  }
  const restoringDrafts = composerDraft?.status === "loading";
  const stopFeedback = stopStatus === "pending" ? copy.composer.frame.stopping : stopStatus === "failed" ? copy.composer.frame.stopFailed : undefined;
  const draftStatus = composerDraft?.status;
  // Autosave is silent; restoration and failures still explain blocked or unsafe navigation.
  const draftFeedback = providerSelection?.error ?? (draftStatus && draftStatus !== "saving" && draftStatus !== "saved"
    ? copy.composer.frame.draftStatus[draftStatus] : undefined);
  const canSubmit = !restoringDrafts && (promptValue.trim().length > 0 || attachedFiles.length > 0);
  // While a turn runs, a new message joins the queue instead of turning Send into Stop.
  const canQueue = isRunning && canSubmit && Boolean(composerQueue?.canEnqueue);
  const queueStatus = composerQueue?.paused ? copy.composer.frame.queue.paused[composerQueue.paused]
    : isRunning ? copy.composer.frame.queue.waiting : copy.composer.frame.queue.sending;
  const isMinimalStyle = project.theme.stylePreset === "illustrated";
  const showCombinedModelBudget = isMinimalStyle && Boolean(project.composer.thinkingBudget || project.composer.modelSwitcher);
  const hasToolsAfterUpload = Boolean(project.composer.thinkingBudget || project.composer.modelSwitcher);
  const enabledProviders = enabledProviderConnections(project);
  const defaultProvider = defaultProviderConnection(project);
  const selectedProviderId = providerSelection?.selected?.providerId ?? defaultProvider.id;
  const selectedModel = providerSelection?.selected?.model ?? defaultProvider.defaultModel;
  const selectedOptions = providerSelection?.selected
    ? project.providers.connections.find(provider => provider.id === selectedProviderId)?.models ?? [] : modelOptions;
  const modelValues = selectedOptions.includes(selectedModel) ? selectedOptions : [selectedModel, ...selectedOptions];
  const providerModelValue = `${selectedProviderId}::${selectedModel}`;
  const providerModelOptions = enabledProviders.flatMap((provider) => {
    const providerModels = provider.id === selectedProviderId
      ? modelValues
      : (provider.models.length > 0 ? provider.models : [provider.defaultModel]);
    return providerModels.map((model) => ({
      value: `${provider.id}::${model}`,
      label: model,
    }));
  });
  const budgetOptions = [
    {
      value: "fast",
      label: copy.composer.frame.thinkingBudgetFast,
      hint: copy.composer.frame.thinkingBudgetFastHint,
      Icon: Rocket,
    },
    {
      value: "medium",
      label: copy.composer.frame.thinkingBudgetMedium,
      hint: copy.composer.frame.thinkingBudgetMediumHint,
      Icon: Gauge,
    },
    {
      value: "expert",
      label: copy.composer.frame.thinkingBudgetExpert,
      hint: copy.composer.frame.thinkingBudgetExpertHint,
      Icon: Brain,
    },
  ] as const;
  const selectedBudget = budgetOptions.find((option) => option.value === budgetMode) ?? budgetOptions[1];
  const SelectedBudgetIcon = selectedBudget.Icon;
  const PermissionModeIcon = PERMISSION_MODES.find((mode) => mode.id === permissionMode)?.Icon ?? ShieldCheck;
  const combinedModelBudgetLabel = [
    project.composer.modelSwitcher ? defaultProvider.defaultModel : undefined,
    project.composer.thinkingBudget ? selectedBudget.label : undefined,
  ].filter(Boolean).join(" ");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (restoringDrafts || steering) return;
    if (canQueue) {
      composerQueue!.onEnqueue({ permissionMode, budgetMode });
      textareaRef.current?.focus({ preventScroll: true });
      return;
    }
    if (isRunning) {
      textareaRef.current?.focus({ preventScroll: true });
      onStop?.();
      return;
    }
    const attachments = attachedFiles.map(({ id: _id, ...attachment }) => attachment);
    const prompt = promptValue.trim() || attachments.map((file) => file.name).join(", ");
    if (prompt) {
      const submittedIds = new Set(attachedFiles.map((file) => file.id));
      let accepted = false;
      const onAccepted = () => {
        if (accepted) return;
        accepted = true;
        setAttachedFiles((current) => current.filter((file) => !submittedIds.has(file.id)));
        setPromptValue((current) => current === promptValue ? "" : current);
      };
      if (await onSubmit(prompt, { attachments, permissionMode, budgetMode, onAccepted,
        draftSnapshot: { prompt: promptValue, attachmentIds: [...submittedIds] } }) !== false) onAccepted();
    }
  }

  function submitOnEnter(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (
      !shouldSubmitComposer(event.nativeEvent, window.matchMedia("(hover: none) and (pointer: coarse)").matches) ||
      (isRunning && !canQueue) ||
      !canSubmit
    ) {
      return;
    }
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

  function fillShortcut(prompt: string) {
    const textarea = textareaRef.current;
    if (!textarea) {
      return;
    }
    setPromptValue(prompt);
    textarea.focus();
  }

  function selectProviderModel(value: string) {
    if (isRunning) {
      // A live run owns the runtime model; switching mid-run would fight the host's
      // configuration guard (and unsettle the running turn). Choose applies to the next run.
      return;
    }
    const [providerId, model] = value.split("::");
    if (!providerId || !model) {
      return;
    }
    if (providerSelection) {
      providerSelection.onChange(providerId as ProviderConnectionId, model);
      return;
    }
    if (providerId !== defaultProvider.id) {
      onProviderChange(providerId as ProviderConnectionId);
    }
    if (model !== defaultProvider.defaultModel) {
      onModelChange(model);
    }
  }

  function toggleVoiceInput() {
    if (isListening) {
      speechRecognitionRef.current?.stop();
      setIsListening(false);
      return;
    }

    const speechWindow = window as SpeechRecognitionWindow;
    const Recognition = speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!Recognition) {
      textareaRef.current?.focus();
      return;
    }

    const recognition = new Recognition();
    speechRecognitionRef.current = recognition;
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = HTML_LANG[locale];
    recognition.onstart = () => setIsListening(true);
    recognition.onend = () => setIsListening(false);
    recognition.onerror = () => setIsListening(false);
    recognition.onresult = (event) => {
      let finalTranscript = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (result?.isFinal) {
          finalTranscript += result[0]?.transcript ?? "";
        }
      }
      const text = finalTranscript.trim();
      if (!text) {
        return;
      }
      setPromptValue((current) => `${current}${current.trim().length > 0 ? " " : ""}${text}`);
      textareaRef.current?.focus();
    };

    try {
      recognition.start();
    } catch {
      setIsListening(false);
    }
  }

  useEffect(() => () => {
    speechRecognitionRef.current?.abort();
  }, []);

  const chatReferenceItems = chatReferences ? (chatReferences.length ? chatReferences.map(chat => <DropdownMenuItem key={chat.id}
                disabled={attachedChats.has(chat.id) || attachedChats.size >= 5} textValue={chat.title || chat.id}
                onSelect={() => setAttachedFiles(current => {
                  const references = current.filter(attachment => attachment.chatReference);
                  if (references.length >= 5 || references.some(attachment => attachment.chatReference?.conversationId === chat.id)) return current;
                  return [...current, { id: crypto.randomUUID(), name: chat.title || chat.id, isImage: false, chatReference: { conversationId: chat.id, title: chat.title || chat.id } }];
                })}>
                <MessageSquareText size={14} aria-hidden="true" />
                <span className="ui-dropdown-menu__item-label" style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{chat.title || chat.id}</span>
                {attachedChats.has(chat.id) ? <span aria-hidden="true">✓</span> : null}
              </DropdownMenuItem>) : <DropdownMenuItem disabled>{featureText(locale, "No saved chats to reference")}</DropdownMenuItem>) : null;

  return (
    <form
      className="composer-frame"
      data-preview-anchor="composer"
      data-welcome={isWelcome ? "true" : undefined}
      data-has-tools-after-upload={hasToolsAfterUpload ? "true" : "false"}
      onSubmit={submit}
    >
      {isWelcome && !workingPersona && welcomeGroup ? welcomeGroup : isWelcome && !workingPersona && welcomeGreeting ? (
        <div className="composer-greeting">
          <span className="composer-greeting-avatar" aria-hidden="true">
            <AgentAvatar size={76} live interactive fallback={<StateIcon slot="author.agent" size={40} />} />
          </span>
          <h2 className="composer-greeting-text">{welcomeGreeting}</h2>
        </div>
      ) : null}
      {composerActivity && (!isWelcome || workingPersona) ? (
        <div className="composer-activity-slot" key={composerActivity.scope}>
          <AnimatePresence initial={false}>
            {workingPersona ? (
              <motion.div className="composer-activity" key="working" data-state={activityState}
                initial={{ opacity: 0, transform: reduceMotion ? "none" : "translateY(6px)" }}
                animate={{ opacity: 1, transform: reduceMotion ? "none" : "translateY(0px)" }}
                exit={{ opacity: 0, transform: reduceMotion ? "none" : "translateY(3px)", transition: { duration: 0.12 } }}
                transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}>
                <AgentPersonaProvider persona={workingPersona}>
                  <span className="composer-activity-face" aria-hidden="true">
                    <AgentAvatar size={42} live />
                    <span className="composer-activity-bubbles"><i /><i /><i /></span>
                  </span>
                </AgentPersonaProvider>
                <span className="composer-activity-caption" role="status">
                  <span className="composer-activity-name">{workingPersona.name}</span>
                  <span>{activityLabel}</span>
                </span>
              </motion.div>
            ) : null}
          </AnimatePresence>
        </div>
      ) : null}
      {project.composer.promptShortcuts ? (
        <div className="prompt-shortcuts" aria-label={copy.composer.frame.promptShortcutsLabel}>
          {promptShortcuts.map(({ label, Icon }) => (
            <Button key={label} variant="ghost" type="button" disabled={restoringDrafts} onClick={() => fillShortcut(label)}>
              <Icon size={13} />
              {label}
            </Button>
          ))}
        </div>
      ) : null}
      {composerQueue?.items.length ? (
        <section className="composer-queue" aria-label={copy.composer.frame.queue.label}>
          <div className="composer-queue-header">
            <strong>{copy.composer.frame.queue.title(composerQueue.items.length)}</strong>
            <span role="status">{queueStatus}</span>
            {composerQueue.paused ? (
              <Button className="composer-queue-resume" variant="secondary" size="sm" type="button" onClick={composerQueue.onResume}>
                {copy.composer.frame.queue.resume}
              </Button>
            ) : null}
          </div>
          <ol className="composer-queue-list">
            {composerQueue.items.map((item, index) => (
              <li
                className="composer-queue-item"
                key={item.id}
                // Set imperatively rather than as a prop: enqueueing renders twice, and React strips a
                // prop that goes back to undefined on the second render, which cancelled the animation
                // before its first frame. React leaves an attribute it does not own alone, so the
                // entrance survives until onAnimationEnd clears it.
                ref={(node) => {
                  if (node && queueRowEnters(queueEntrance.current, queueScope, item.id) && node.getAttribute("data-entering") !== "true") {
                    node.setAttribute("data-entering", "true");
                  }
                }}
                onAnimationEnd={(event) => {
                  if (event.target === event.currentTarget) event.currentTarget.removeAttribute("data-entering");
                }}
              >
                <span className="composer-queue-index" aria-hidden="true">{index + 1}</span>
                <span className="composer-queue-text" title={item.prompt}>{item.prompt}</span>
                {item.attachmentCount ? (
                  <span className="composer-queue-files" aria-label={copy.composer.frame.queue.files(item.attachmentCount)}>
                    <Paperclip size={12} aria-hidden="true" />{item.attachmentCount}
                  </span>
                ) : null}
                <IconButton
                  className="icon-button composer-queue-action"
                  size="sm"
                  label={composerQueue.canEdit ? copy.composer.frame.queue.edit : copy.composer.frame.queue.editBlocked}
                  disabled={!composerQueue.canEdit}
                  onClick={() => {
                    composerQueue.onEdit(item.id);
                    textareaRef.current?.focus();
                  }}
                >
                  <Pencil size={13} />
                </IconButton>
                <IconButton className="icon-button composer-queue-action" size="sm" label={copy.composer.frame.queue.remove} onClick={() => composerQueue.onRemove(item.id)}>
                  <X size={13} />
                </IconButton>
              </li>
            ))}
          </ol>
        </section>
      ) : null}
      {isWelcome && setupNotice ? (
        <div className="composer-setup-notice" role="status">
          <span>{setupNotice.message}</span>
          <Button size="sm" variant="secondary" type="button" onClick={setupNotice.onAction}>
            {setupNotice.actionLabel}
          </Button>
        </div>
      ) : null}
      <div className="composer-shell">
        <div className="composer-prompt-row">
          {attachedFiles.length > 0 ? (
            <div className="prompt-context" data-preview-anchor="prompt-context" aria-label={copy.composer.frame.promptContextLabel}>
              <div className="context-chips">
                {attachedFiles.map((file) => (
                  <span className="context-chip" key={file.id}>
                    {file.chatReference ? <MessageSquareText size={13} /> : file.isImage ? <ImageIcon size={13} /> : <FileText size={13} />}
                    <span>{file.name}</span>
                    <button
                      className="context-chip-remove"
                      type="button"
                      aria-label={`${file.name} ✕`}
                      onClick={() => setAttachedFiles((current) => current.filter((f) => f.id !== file.id))}
                    >
                      <X size={12} />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ) : null}
          {diagnostic ? <p className="settings-note" role="note">{diagnostic.note}</p> : null}
          <Textarea
            ref={textareaRef}
            autoGrow
            name="prompt"
            enterKeyHint="enter"
            aria-keyshortcuts="Control+Enter Meta+Enter"
            placeholder={composerPlaceholder ?? copy.composer.frame.placeholder}
            rows={2}
            readOnly={restoringDrafts}
            value={promptValue}
            onChange={(event) => {
              setPromptValue(event.currentTarget.value);
              trackCaret(event.currentTarget);
            }}
            onSelect={(event) => trackCaret(event.currentTarget)}
            onBlur={() => setCaret(undefined)}
            onKeyDown={mentionKeys}
            aria-autocomplete={composerMentions?.length ? "list" : undefined}
            aria-expanded={composerMentions?.length ? mentionOptions.length > 0 : undefined}
            aria-controls={mentionOptions.length ? "composer-mentions" : undefined}
            aria-activedescendant={mentionOptions.length ? `composer-mention-${mentionOptions[mentionActive].id}` : undefined}
          />
          {mentionOptions.length ? (
            <ul className="composer-mentions" id="composer-mentions" role="listbox" aria-label={copy.composer.frame.mentionLabel}>
              {mentionOptions.map((member, index) => (
                <li
                  key={member.id}
                  id={`composer-mention-${member.id}`}
                  role="option"
                  aria-selected={index === mentionActive}
                  className="composer-mention"
                  // Keep the textarea focused: picking must not blur it and close the list.
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => setMentionIndex(index)}
                  onClick={() => pickMention(member.handle ?? member.name)}
                >
                  <AgentAvatar size={20} kind={member.kind} />
                  <span className="composer-mention-name">{member.name}{member.handle && member.handle !== member.name ? ` (@${member.handle})` : ""}</span>
                  <span className="composer-mention-role">{member.presetId ? copy.composer.frame.mentionRoles[member.presetId] : ""}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className="composer-actions">
          <div className="composer-tools">
          {navigation ? <IconButton type="button" label={copy.workspace.sessionSidebar.newSession} onClick={navigation.onNew} disabled={restoringDrafts}>
            <SquarePen size={18} />
          </IconButton> : null}
          {project.composer.fileUpload ? (
            <>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                hidden
                onChange={async (event) => {
                  const input = event.currentTarget;
                  const picked = Array.from(input.files ?? []);
                  if (picked.length > 0) {
                    const timestamp = Date.now();
                    const nextFiles = await Promise.all(picked.map(async (file, index) => ({
                      id: `${file.name}-${timestamp}-${index}`,
                      file,
                      name: file.name,
                      isImage: file.type.startsWith("image/"),
                      imageSrc: await imagePreviewSource(file),
                    })));
                    setAttachedFiles((current) => [
                      ...current,
                      ...nextFiles,
                    ]);
                  }
                  input.value = "";
                }}
              />
              {navigation ? <DropdownMenu>
                <DropdownMenuTrigger asChild><IconButton type="button" label={copy.composer.frame.attachFiles} disabled={restoringDrafts}><Paperclip size={18} /></IconButton></DropdownMenuTrigger>
                <DropdownMenuContent align="start" sideOffset={10}>
                  <DropdownMenuItem onSelect={() => fileInputRef.current?.click()}><Paperclip size={16} />{copy.composer.frame.attachFiles}</DropdownMenuItem>
                  {chatReferences ? <DropdownMenuSub><DropdownMenuSubTrigger><MessageSquareText size={16} />{chatReferenceLabel}</DropdownMenuSubTrigger>
                    <DropdownMenuSubContent style={{ maxHeight: "min(360px, var(--radix-dropdown-menu-content-available-height))", overflowY: "auto", maxWidth: "min(320px, calc(100vw - 32px))" }}>
                      <DropdownMenuLabel>{chatReferenceLabel} · {attachedChats.size}/5</DropdownMenuLabel>
              {chatReferenceItems}
                    </DropdownMenuSubContent></DropdownMenuSub> : null}
                </DropdownMenuContent>
              </DropdownMenu> : <IconButton
                className="icon-button composer-upload"
                label={copy.composer.frame.attachFiles}
                disabled={restoringDrafts}
                type="button"
                onClick={() => fileInputRef.current?.click()}
              >
                <><span className="composer-upload-icon composer-upload-icon-clip" aria-hidden="true"><Paperclip size={16} /></span><span className="composer-upload-icon composer-upload-icon-plus" aria-hidden="true"><Plus size={20} /></span></>
              </IconButton>}
            </>
          ) : null}
          {!navigation && chatReferences ? <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton type="button" label={chatReferenceLabel} disabled={restoringDrafts}><MessageSquareText size={16} /></IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" sideOffset={10} style={{ maxHeight: "min(360px, var(--radix-dropdown-menu-content-available-height))", overflowY: "auto", maxWidth: "min(360px, calc(100vw - 32px))" }}>
              <DropdownMenuLabel>{chatReferenceLabel} · {attachedChats.size}/5</DropdownMenuLabel>
              {chatReferenceItems}
            </DropdownMenuContent>
          </DropdownMenu> : null}
          {!navigation && !isWelcome && onBrowseWorkspace ? <IconButton type="button" label={copy.workspace.outputFrame.files} disabled={restoringDrafts} onClick={onBrowseWorkspace}><FileText size={16} /></IconButton> : null}
          {project.composer.toolToggle && !diagnostic ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  className="permission-mode-trigger"
                  type="button"
                  aria-label={copy.composer.frame.tools}
                  disabled={restoringDrafts}
                >
                  <PermissionModeIcon size={15} />
                  <span>{copy.composer.frame[permissionLabelKey(permissionMode)]}</span>
                  {isMinimalStyle ? null : <ChevronRight className="composer-menu-chevron" size={14} aria-hidden="true" />}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent
                className={["permission-mode-menu", isMinimalStyle ? "minimal-composer-menu" : undefined]
                  .filter(Boolean)
                  .join(" ")}
                align="start"
                sideOffset={10}
              >
                {PERMISSION_MODES.map(({ id, Icon, tone }) => (
                  <DropdownMenuItem
                    key={id}
                    className="permission-mode-item"
                    data-tone={tone}
                    onSelect={() => {
                      permissionModeChosen.current = true;
                      setPermissionMode(id);
                    }}
                  >
                    <Icon size={18} />
                    <span className="permission-mode-copy">
                      <strong>{copy.composer.frame[permissionLabelKey(id)]}</strong>
                      <span>{copy.composer.frame[permissionHintKey(id)]}</span>
                    </span>
                    {permissionMode === id ? <span className="permission-mode-check" aria-hidden="true">✓</span> : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {project.composer.thinkingBudget && !showCombinedModelBudget ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  className="budget-mode-trigger"
                  type="button"
                  aria-label={copy.composer.frame.thinkingBudget}
                  disabled={restoringDrafts}
                >
                  <SelectedBudgetIcon size={15} />
                  <span>{selectedBudget.label}</span>
                  <ChevronRight className="composer-menu-chevron" size={14} aria-hidden="true" />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="budget-mode-menu" align="start" sideOffset={10}>
                {budgetOptions.map(({ value, label, hint, Icon }) => (
                  <DropdownMenuItem
                    key={value}
                    className="budget-mode-item"
                    onSelect={() => setBudgetMode(value)}
                  >
                    <Icon size={18} />
                    <span className="budget-mode-copy">
                      <strong>{label}</strong>
                      <span>{hint}</span>
                    </span>
                    {budgetMode === value ? <span className="budget-mode-check" aria-hidden="true">✓</span> : null}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {project.composer.modelSwitcher && !showCombinedModelBudget ? (
            <SelectMenu
              size="sm"
              align="end"
              disabled={isRunning}
              ariaLabel={`${copy.composer.frame.provider} / ${copy.composer.frame.model}`}
              className="provider-model-picker provider-model-menu"
              value={providerModelValue}
              onValueChange={selectProviderModel}
              options={providerModelOptions}
              triggerContent={(
                <>
                  <Sparkles className="provider-model-icon" size={15} aria-hidden="true" />
                  <span className="provider-model-summary">
                    <em>{selectedModel}</em>
                  </span>
                  <ChevronRight className="composer-menu-chevron" size={14} aria-hidden="true" />
                </>
              )}
            />
          ) : null}
          {providerSettingsControl}
          </div>
          <div className="composer-submit-controls">
            {showCombinedModelBudget ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    className="combined-model-budget-trigger"
                    type="button"
                    aria-label={combinedModelBudgetLabel}
                    disabled={restoringDrafts}
                  >
                    {project.composer.modelSwitcher ? (
                      <span className="combined-model-budget-model">{selectedModel}</span>
                    ) : null}
                    {project.composer.thinkingBudget ? (
                      <span className="combined-model-budget-budget">{selectedBudget.label}</span>
                    ) : null}
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent className="combined-model-budget-menu combined-model-budget-root-menu" align="end" sideOffset={10}>
                  {project.composer.modelSwitcher ? (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger className="combined-model-budget-summary-item">
                        <span className="combined-model-budget-row-label">{copy.composer.frame.model}</span>
                        <span className="combined-model-budget-row-value">{selectedModel}</span>
                        <ChevronRight className="composer-menu-chevron" size={14} aria-hidden="true" />
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="combined-model-budget-menu combined-model-budget-submenu" sideOffset={8}>
                        <DropdownMenuLabel className="combined-model-budget-label">{copy.composer.frame.model}</DropdownMenuLabel>
                        {providerModelOptions.map(({ value, label }) => (
                          <DropdownMenuItem
                            key={value}
                            className="combined-model-budget-item"
                            disabled={isRunning}
                            onSelect={() => selectProviderModel(value)}
                          >
                            <span className="combined-model-budget-copy">
                              <strong>{label}</strong>
                            </span>
                            {providerModelValue === value ? <span className="combined-model-budget-check" aria-hidden="true">✓</span> : null}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : null}
                  {project.composer.thinkingBudget ? (
                    <DropdownMenuSub>
                      <DropdownMenuSubTrigger className="combined-model-budget-summary-item">
                        <span className="combined-model-budget-row-label">{copy.composer.frame.reasoningStrength}</span>
                        <span className="combined-model-budget-row-value">{selectedBudget.label}</span>
                        <ChevronRight className="composer-menu-chevron" size={14} aria-hidden="true" />
                      </DropdownMenuSubTrigger>
                      <DropdownMenuSubContent className="combined-model-budget-menu combined-model-budget-submenu" sideOffset={8}>
                        <DropdownMenuLabel className="combined-model-budget-label">{copy.composer.frame.reasoningStrength}</DropdownMenuLabel>
                        {budgetOptions.map(({ value, label, hint }) => (
                          <DropdownMenuItem
                            key={value}
                            className="combined-model-budget-item"
                            onSelect={() => setBudgetMode(value)}
                          >
                            <span className="combined-model-budget-copy">
                              <strong>{label}</strong>
                              <span>{hint}</span>
                            </span>
                            {budgetMode === value ? <span className="combined-model-budget-check" aria-hidden="true">✓</span> : null}
                          </DropdownMenuItem>
                        ))}
                      </DropdownMenuSubContent>
                    </DropdownMenuSub>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            {project.composer.mic ? (
              <IconButton
                className="icon-button composer-voice"
                data-listening={isListening ? "true" : undefined}
                label={copy.composer.frame.voiceInput}
                disabled={restoringDrafts}
                type="button"
                onClick={toggleVoiceInput}
              >
                <span className="composer-voice-idle" aria-hidden="true">
                  <Mic size={16} />
                </span>
                <span className="composer-voice-wave" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
              </IconButton>
            ) : null}
            {canQueue && composerQueue?.onSteer && attachedFiles.length === 0 ? (
              <Button className="composer-steer" variant="ghost" size="sm" type="button" disabled={steering} aria-label={steerLabel} title={featureText(locale, "Applies before the next model call; does not stop current output")} onClick={() => void submitSteering(promptValue)}>{locale === "zh" ? "插话" : locale === "ja" ? "補足" : "Adjust"}</Button>
            ) : null}
            {canQueue ? (
              <Button className="composer-queue-add" variant="primary" size="sm" type="submit" disabled={steering}>
                <ListPlus size={16} aria-hidden="true" />
                {copy.composer.frame.queue.add}
              </Button>
            ) : null}
            <Button
              className="send-button"
              variant={isRunning ? "danger" : "primary"}
              disabled={isRunning ? stopStatus === "pending" : !canSubmit}
              type={isRunning ? "button" : "submit"}
              onClick={isRunning ? (event) => {
                // Abort can turn this into a submit button before the click's default action.
                event.preventDefault();
                textareaRef.current?.focus({ preventScroll: true });
                onStop?.();
              } : undefined}
            >
              {isRunning ? <Square size={15} /> : <Send size={16} />}
              {isRunning ? stopStatus === "pending" ? copy.composer.frame.stopping : copy.composer.frame.stop : copy.composer.frame.send}
            </Button>
          </div>
        </div>
      </div>
      {steeringNotice ? <small className="composer-draft-status" role="status">{steeringNotice}</small> : null}
      {stopFeedback || draftFeedback ? (
        <small className="composer-draft-status" role="status">
          {[stopFeedback, draftFeedback].filter(Boolean).join(" ")}
        </small>
      ) : null}
    </form>
  );
}

function imagePreviewSource(file: File): Promise<string | undefined> {
  if (!file.type.startsWith("image/") || typeof FileReader === "undefined") {
    return Promise.resolve(undefined);
  }

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : undefined);
    reader.onerror = () => resolve(undefined);
    reader.readAsDataURL(file);
  });
}
