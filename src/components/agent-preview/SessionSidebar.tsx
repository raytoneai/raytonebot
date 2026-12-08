import { featureText } from "../../i18n/copy/features.ts";
import { ChevronDown, MessagesSquare, PanelLeft, Pencil, Plus, Search, Trash2 } from "lucide-react";
import { AgentAvatar } from "../../avatars/AgentPersona";
import { GroupFace } from "../../avatars/GroupFace";
import { isTouchContextMenu } from "../common/contextMenu";
import { useShellExtras } from "../shell/ShellExtras";
import { createPortal } from "react-dom";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { searchResultKey, useConversationSearch, type SearchSession } from "../../runtime/useConversationSearch";
import { useSearchWindow } from "../../runtime/useSearchWindow";
import { useSearchShortcut } from "../../runtime/useSearchShortcut";
import { scopedConversations, type ConversationScope } from "../../runtime/useConversationNavigation";
import { SelectMenu } from "../ui";
import { conversationHistoryGroup, groupSessionHistory } from "../../runtime/useSessionHistoryGroups";
import { conversationSearchPattern } from "../../pi/conversationSearch";

import { appVersionLabel } from "../../appVersion";
import { useCopy, useLocale } from "../../i18n/LocaleContext";
import type { AgentFrontendProject } from "../../schema/agentuxConfig";
import { BOT_KINDS } from "../../runtime/botProfiles";
import { isAgentPresetId } from "../../pi/harnessCatalog";

export type SessionSidebarItem = SearchSession;

/**
 * Conversation history: new chat, search, and grouped recent sessions.
 * `project.sidebar` controls which controls and groups are visible.
 */
export function SessionSidebar({
  project,
  onCollapse,
  activePrompt,
  sessionPrompts = [],
  activeSessionId,
  sessionItems,
  onSelectSession,
  onNewSession,
  history = false,
  searchCacheScope,
}: {
  history?: boolean;
  searchCacheScope?: string | number | boolean;
  project: AgentFrontendProject;
  onCollapse?: () => void;
  /** The prompt currently shown as the "我" bubble; its session row is highlighted. */
  activePrompt?: string;
  /** Real session prompts supplied by the host. Omitted means there is no history yet. */
  sessionPrompts?: readonly string[];
  /** Identity-based real sessions. When present, these replace the legacy prompt rows. */
  activeSessionId?: string;
  sessionItems?: readonly SessionSidebarItem[];
  /** Click a session to activate its ID (or its prompt for legacy rows). */
  onSelectSession?: (id: string) => void;
  onNewSession?: () => void;
}) {
  const copy = useCopy();
  const { locale } = useLocale();
  const c = copy.workspace.sessionSidebar;
  const extras = useShellExtras();
  const { newButton, search, grouping, footer } = project.sidebar;
  const sidebarRef = useRef<HTMLElement | null>(null);
  const searchTriggerRef = useRef<HTMLButtonElement | null>(null);
  const searchReturnFocus = useRef<HTMLElement | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [historyCollapsed, setHistoryCollapsed] = useState(false);
  const [searchOverlayRoot, setSearchOverlayRoot] = useState<HTMLElement | null>(null);
  const [localQuery, setLocalQuery] = useState("");
  const query = history && extras.navigation ? extras.navigation.query : localQuery;
  const setQuery = history && extras.navigation ? extras.navigation.setQuery : setLocalQuery;
  const deletion = useSessionDeletion(sidebarRef);
  const renaming = useSessionRename(sidebarRef);
  const sessions: readonly SessionSidebarItem[] = onSelectSession
    ? sessionItems ?? sessionPrompts.map((prompt) => ({ id: prompt, title: prompt }))
    : [];
  const hasSessions = sessions.length > 0;
  const footerLabel = c.footerNote.replace("{version}", appVersionLabel);
  // Display-only: when the active prompt does not match, highlight the first supplied
  // session so one conversation always reads as the currently-open one.
  const requestedActiveId = activeSessionId ?? activePrompt;
  // A host that names the open conversation (even a new, unlisted one) gets exactly that; only
  // a host that names none falls back to the first row.
  const effectiveActive = sessions.some((session) => session.id === requestedActiveId) || activeSessionId !== undefined
    ? requestedActiveId
    : sessions[0]?.id;
  const result = useConversationSearch(query, history || searchOpen, sessions, extras.searchConversations, searchCacheScope ?? extras.searchCacheScope);
  const filteredSessions = history && extras.navigation ? scopedConversations(result.sessions, extras.navigation.scope, extras.navigation.activeBotId, extras.sessionBotIds) : result.sessions;
  // Real sessions carry a createdAt; group them by the actual day. Rows without one
  // (legacy prompt rows, demo filler) keep the positional fallback so a populated
  // preview still reads naturally.
  const allTimestamped = sessions.length > 0 && sessions.every((session) => typeof session.createdAt === "number");
  const dayStart = new Date();
  dayStart.setHours(0, 0, 0, 0);
  const today = allTimestamped
    ? sessions.filter((session) => (session.createdAt as number) >= dayStart.getTime())
    : sessions.slice(0, 3);
  const earlier = allTimestamped
    ? sessions.filter((session) => (session.createdAt as number) < dayStart.getTime())
    : sessions.slice(3);
  const searchToday = filteredSessions.filter((session) => session.createdAt === undefined
    ? today.some((entry) => entry.id === session.id) : session.createdAt >= dayStart.getTime());
  const yesterdayStart = new Date(dayStart); yesterdayStart.setDate(yesterdayStart.getDate() - 1);
  const todayIds = new Set(searchToday.map(searchResultKey));
  const searchEarlier = filteredSessions.filter((session) => !todayIds.has(searchResultKey(session)));
  const searchYesterday = searchEarlier.filter(session => (session.createdAt ?? 0) >= yesterdayStart.getTime());
  const searchOlder = searchEarlier.filter(session => (session.createdAt ?? 0) < yesterdayStart.getTime());
  const searchWindow = useSearchWindow(history ? [searchToday, searchYesterday, searchOlder] : [searchToday, searchEarlier], `${history && extras.navigation ? `${extras.navigation.scope}:${extras.navigation.activeBotId}:` : ""}${query}`, history ? { heading: 28, rowGap: 4, groupGap: 16, rowHeight: 48 } : undefined);
  const botGroups = extras.historyGroups ? groupSessionHistory(sessions, extras.sessionBotIds) : undefined;
  const historyWindow = useSearchWindow(botGroups
    ? botGroups.map(group => extras.historyGroups!.expanded[group.id] ? group.items : [])
    : grouping ? [today, earlier] : [sessions], botGroups ? "bots" : String(grouping), botGroups
    ? { heading: 36, rowGap: 3, groupGap: 4, rowHeight: 34, keepEmptyHeadings: true }
    : { heading: grouping ? 20 : 0, rowGap: 3, groupGap: 16, rowHeight: 34 });
  // A modal covers the whole frame, including sidebar controls and the compact drawer.
  const resolveSearchOverlayRoot = () => sidebarRef.current?.closest<HTMLElement>(".preview-frame") ?? null;
  useSearchShortcut(sidebarRef, search && !history, () => {
    if (extras.navigation) {
      extras.navigation.openHistory(); extras.navigation.setScope("all");
      requestAnimationFrame(() => sidebarRef.current?.closest(".preview-frame")?.querySelector<HTMLInputElement>(".session-history-search input")?.focus());
      return;
    }
    searchReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSearchOverlayRoot(resolveSearchOverlayRoot());
    setSearchOpen(true);
  });
  const closeSearch = (selected = false) => {
    setSearchOpen(false);
    const frame = sidebarRef.current?.closest<HTMLElement>(".preview-frame");
    if (selected && sidebarRef.current?.closest(".compact-drawer")) {
      requestAnimationFrame(() => frame?.querySelector<HTMLButtonElement>('.preview-rail-float[data-side="left"]')?.focus());
    } else {
      const previous = searchReturnFocus.current;
      if (previous?.isConnected && !previous.closest("[inert]")) previous.focus({ preventScroll: true });
      else searchTriggerRef.current?.focus({ preventScroll: true });
    }
    searchReturnFocus.current = null;
  };
  const selectSearchResult = (session: SearchSession) => {
    if (extras.onSelectSearchResult) extras.onSelectSearchResult(session);
    else onSelectSession?.(session.id);
    closeSearch(true);
  };
  const searchOverlay = (
    <div className="session-search-overlay" onMouseDown={() => closeSearch()}>
      <div
        className="session-search-popover"
        role="dialog"
        aria-label={c.searchPlaceholder}
        aria-modal="true"
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "Escape") {
            event.stopPropagation();
            closeSearch();
          } else if (["ArrowDown", "ArrowUp", "Home", "End", "Enter"].includes(event.key)) {
            const rows = searchWindow.items;
            const focused = document.activeElement as HTMLElement | null;
            const index = focused?.dataset.searchIndex === undefined ? -1 : Number(focused.dataset.searchIndex);
            const input = focused?.tagName === "INPUT";
            if (event.key === "ArrowDown" && index === rows.length - 1 && index >= 0 && result.hasMore) {
              event.preventDefault();
              void result.loadMore().then(loaded => {
                if (loaded) requestAnimationFrame(() => {
                  if (focused?.isConnected && document.activeElement === focused)
                    searchWindow.focus(Number(focused.dataset.searchIndex) + 1);
                });
              });
              return;
            }
            if (input && event.key === "Enter") {
              event.preventDefault();
              if (result.status !== "loading" && rows[0]) selectSearchResult(rows[0]);
            } else if (rows.length && (index >= 0 || input) && event.key !== "Enter" && (!input || event.key.startsWith("Arrow"))) {
              event.preventDefault();
              const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
                : index < 0 ? (event.key === "ArrowDown" ? 0 : rows.length - 1)
                : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
              searchWindow.focus(next);
            }
          } else if (event.key === "Tab") {
            const focused = document.activeElement as HTMLElement | null;
            const index = focused?.dataset.searchIndex === undefined ? -1 : Number(focused.dataset.searchIndex);
            const next = index + (event.shiftKey ? -1 : 1);
            event.preventDefault();
            if (index < 0 && event.shiftKey) searchWindow.focus(searchWindow.items.length - 1);
            else if (next >= 0 && next < searchWindow.items.length) searchWindow.focus(next);
            else event.currentTarget.querySelector("input")?.focus();
          }
        }}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <label className="session-search">
          <Search size={15} aria-hidden="true" />
          <input
            type="text"
            maxLength={200}
            value={query}
            placeholder={c.searchPlaceholder}
            aria-label={c.searchPlaceholder}
            autoFocus
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <div ref={searchWindow.ref} className="session-search-results" aria-busy={result.status === "loading" || result.more === "loading"}
          onFocusCapture={event => searchWindow.onFocus(event.target.dataset.searchResult)}
          onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) searchWindow.onFocus(); }}
          onScroll={event => {
            searchWindow.onScroll();
            const list = event.currentTarget;
            if (list.scrollHeight - list.scrollTop - list.clientHeight < 180) void result.loadMore();
          }}>
          {searchToday.length > 0 ? <SessionGroup
            label={c.groupToday}
            items={searchToday}
            window={searchWindow.groups[0]}
            query={query}
            activeId={effectiveActive}
            onSelectResult={selectSearchResult}
          /> : null}
          {searchEarlier.length > 0 ? (
            <SessionGroup
              label={c.groupEarlier}
              items={searchEarlier}
              window={searchWindow.groups[1]}
              query={query}
              activeId={effectiveActive}
              onSelectResult={selectSearchResult}
            />
          ) : null}
          <p role="status">{
            result.status === "loading" ? c.searchLoading : result.status === "failed" ? c.searchFailed
              : result.more === "failed" ? c.searchMoreFailed : result.more === "loading" ? c.searchMoreLoading
              : result.status === "partial" ? c.searchPartial : filteredSessions.length
                ? (result.hasMore ? c.searchMoreCount : c.searchCount).replace("{count}", String(filteredSessions.length)) : c.noResults
          }</p>
        </div>
      </div>
    </div>
  );

  useEffect(() => {
    if (searchOpen) {
      setSearchOverlayRoot(resolveSearchOverlayRoot());
    }
  }, [searchOpen]);

  useEffect(() => {
    if (!history || !extras.navigation) return;
    const saved = extras.navigation.scrollTop.current;
    const frame = requestAnimationFrame(() => {
      const list = sidebarRef.current?.querySelector<HTMLElement>(".session-history-list");
      if (list) { list.scrollTop = saved; searchWindow.onScroll(); }
    });
    return () => cancelAnimationFrame(frame);
  }, [history]);

  if (history && extras.navigation) {
    const nav = extras.navigation;
    const select = (session: SearchSession) => {
      if (extras.onSelectSearchResult) extras.onSelectSearchResult(session);
      else onSelectSession?.(session.id);
    };
    return <section ref={sidebarRef} className="session-history-panel" aria-label={c.history}>
      <div className="session-history-toolbar">
        <SelectMenu size="sm" value={nav.scope} ariaLabel={featureText(locale, "Conversation scope")}
          options={[{ value: "current", label: featureText(locale, "This Bot") }, { value: "group", label: c.groupChats }, { value: "all", label: featureText(locale, "All chats") }]}
          onValueChange={value => { nav.scrollTop.current = 0; nav.setScope(value as ConversationScope); }} />
        <label className="workspace-search-field session-history-search"><Search size={15} aria-hidden="true" />
          <input type="search" maxLength={200} value={query} placeholder={c.searchPlaceholder} aria-label={c.searchPlaceholder}
            onChange={event => { nav.scrollTop.current = 0; setQuery(event.target.value); }} />
          {query ? <button className="rail-icon-btn" type="button" aria-label={featureText(locale, "Clear search")}
            onClick={() => setQuery("")}><span aria-hidden="true">×</span></button> : null}
        </label>
      </div>
      {nav.scope === "group" ? <button type="button" className="session-new-group" onClick={nav.onNewGroup}><MessagesSquare size={16} />{featureText(locale, "New group chat")}</button> : null}
      <nav className="session-list session-history-list" ref={searchWindow.ref} aria-busy={result.status === "loading" || result.more === "loading"}
        onScroll={event => { searchWindow.onScroll(); nav.scrollTop.current = event.currentTarget.scrollTop;
          if (event.currentTarget.scrollHeight - event.currentTarget.scrollTop - event.currentTarget.clientHeight < 180) void result.loadMore(); }}
        onFocusCapture={event => searchWindow.onFocus(event.target.dataset.sessionKey)}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) searchWindow.onFocus(); }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing) return;
          const target = event.target as HTMLElement;
          if (event.key === "Delete" && target.dataset.sessionId && deletion.available) { event.preventDefault(); deletion.ask(target.dataset.sessionId); }
          else if (event.key === "F2" && target.dataset.sessionId) { event.preventDefault(); renaming.start(target.dataset.sessionId); }
          else if (target.matches(".session-item") && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
            event.preventDefault(); const index = Number(target.dataset.searchIndex);
            searchWindow.focus(event.key === "Home" ? 0 : event.key === "End" ? searchWindow.items.length - 1 : Math.max(0, Math.min(searchWindow.items.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
          }
        }}>
        {searchToday.length ? <SessionGroup label={c.groupToday} items={searchToday} window={searchWindow.groups[0]} activeId={effectiveActive} query={query}
          onSelect={onSelectSession} onSelectResult={query ? select : undefined} deletion={query ? undefined : deletion} renaming={query ? undefined : renaming} /> : null}
        {searchYesterday.length ? <SessionGroup label={featureText(locale, "Yesterday")} items={searchYesterday} window={searchWindow.groups[1]} activeId={effectiveActive} query={query}
          onSelect={onSelectSession} onSelectResult={query ? select : undefined} deletion={query ? undefined : deletion} renaming={query ? undefined : renaming} /> : null}
        {searchOlder.length ? <SessionGroup label={c.groupEarlier} items={searchOlder} window={searchWindow.groups[2]} activeId={effectiveActive} query={query}
          onSelect={onSelectSession} onSelectResult={query ? select : undefined} deletion={query ? undefined : deletion} renaming={query ? undefined : renaming} /> : null}
        {!filteredSessions.length && result.status !== "loading" ? <p className="session-history-empty">{c.noResults}</p> : null}
        {result.status !== "ready" || result.more === "failed" ? <p role="status">{result.status === "loading" ? c.searchLoading : result.status === "failed" ? c.searchFailed : result.more === "failed" ? c.searchMoreFailed : c.searchPartial}</p> : null}
        {result.hasMore ? <button type="button" className="session-new-group" disabled={result.more === "loading"} onClick={() => void result.loadMore()}>{result.more === "loading" ? c.searchMoreLoading : featureText(locale, "Load more")}</button> : null}
      </nav>
    </section>;
  }
  if (extras.navigation) {
    const currentGroup = extras.groupFaces?.[activeSessionId ?? ""] ?? Object.values(extras.groupFaces ?? {})[0] ?? ["woman", "man", "boy"];
    return <aside ref={sidebarRef} className="session-sidebar session-bot-rail" aria-label={c.ariaLabel}>
      <header className="session-rail-header">
      <button type="button" className="session-rail-brand" onClick={extras.onCreateBot} aria-label={featureText(locale, "Create Bot")} title={featureText(locale, "Create Bot")}>
        <svg viewBox="2 11 52 52" role="img" aria-label="RaytoneBot"><use href="/brand/raytone-bot.svg?v=unified-gold-v8#raytone-logo" /></svg>
        <span className="session-rail-brand-name">RaytoneBot</span>
      </button>
      {onCollapse ? <button type="button" className="rail-icon-btn session-rail-collapse" aria-label={c.collapse} onClick={onCollapse}>
        <SidebarToggleIcon size={17} />
      </button> : null}
      </header>
      <div className="session-rail-bots">{extras.agentSwitcher}
        {extras.onCreateBot ? (
          <button type="button" className="session-rail-create" onClick={extras.onCreateBot} aria-label={featureText(locale, "Create Bot")} title={featureText(locale, "Create Bot")}>
            <Plus size={18} aria-hidden="true" />
            <span>{featureText(locale, "Create Bot")}</span>
          </button>
        ) : null}
        <button type="button" className="shell-group-rail" aria-label={c.groupChats} title={c.groupChats} data-active={extras.navigation.groupActive || undefined}
          onClick={extras.navigation.onSelectGroup ?? (() => extras.navigation!.openHistory(true))}><GroupFace size={36} kinds={currentGroup} /><span>{c.groupChats}</span></button>
      </div>
      {extras.botError ? <p className="shell-bot-error" role="alert">{extras.botError}</p> : null}
      {extras.sidebarFooter}
    </aside>;
  }
  return (
    <aside ref={sidebarRef} className="session-sidebar" data-preview-anchor="sidebar" aria-label={c.ariaLabel}>
      <header className="session-brand">
        {extras.onCreateBot ? <button type="button" className="session-brand-name session-brand-create" onClick={extras.onCreateBot}
          aria-label={featureText(locale, "Create Bot")} title={featureText(locale, "Create Bot")}>
          <svg className="session-brand-logo" viewBox="0 0 280 76" role="img" aria-label={c.brandName}>
            <use href="/brand/raytone-bot.svg?v=unified-gold-v8#raytone-logo" />
          </svg>
        </button> : <span className="session-brand-name">
          <svg className="session-brand-logo" viewBox="0 0 280 76" role="img" aria-label={c.brandName}>
            <use href="/brand/raytone-bot.svg?v=unified-gold-v8#raytone-logo" />
          </svg>
        </span>}
        <span className="session-brand-actions">
          {search ? (
            <div className="session-search-menu">
              <button
                ref={searchTriggerRef}
                className="session-search-trigger"
                type="button"
                aria-label={c.searchPlaceholder}
                title={`${c.searchPlaceholder} (⌘K / Ctrl+K)`}
                aria-keyshortcuts="Meta+K Control+K"
                aria-expanded={searchOpen}
                onClick={() => {
                  const nextOpen = !searchOpen;
                  if (nextOpen) {
                    searchReturnFocus.current = searchTriggerRef.current;
                    setSearchOverlayRoot(resolveSearchOverlayRoot());
                  }
                  setSearchOpen(nextOpen);
                }}
              >
                <span className="native-rail-icon"><SearchIcon size={15} /></span>
                <span className="legacy-rail-icon"><Search size={15} /></span>
              </button>
              {searchOpen ? (
                typeof document === "undefined" || !searchOverlayRoot
                  ? searchOverlay
                  : createPortal(searchOverlay, searchOverlayRoot)
              ) : null}
            </div>
          ) : null}
          {extras.sidebarAction}
          {onCollapse ? (
            <button
              type="button"
              className="rail-icon-btn"
              aria-label={c.collapse}
              onClick={onCollapse}
            >
              <span className="native-rail-icon"><SidebarToggleIcon size={15} /></span>
              <span className="legacy-rail-icon"><PanelLeft size={15} /></span>
            </button>
          ) : null}
        </span>
      </header>

      <div className="session-actions">
        {newButton ? (
          <button className="session-new" type="button" onClick={onNewSession}>
            <NewChatIcon size={15} />
            <span>{c.newSession}</span>
          </button>
        ) : null}
      </div>

      {extras.agentSwitcher}

      {hasSessions ? <button type="button" className="session-history-toggle" aria-expanded={!historyCollapsed}
        onClick={() => setHistoryCollapsed(value => !value)}>
        <span>{c.history}</span><ChevronDown size={14} aria-hidden="true" />
      </button> : null}
      {hasSessions && !historyCollapsed ? (
        <nav className="session-list" data-grouped-by={botGroups ? "bot" : undefined} ref={historyWindow.ref} onScroll={historyWindow.onScroll}
          onFocusCapture={event => historyWindow.onFocus(event.target.dataset.sessionKey)}
          onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) historyWindow.onFocus(); }}
          onKeyDown={event => {
            const target = event.target as HTMLElement;
            if (event.key === "Delete" && target.dataset.sessionId && deletion.available) {
              event.preventDefault();
              deletion.ask(target.dataset.sessionId);
              return;
            }
            if (event.key === "F2" && target.dataset.sessionId && renaming.available(target.dataset.sessionId)) {
              event.preventDefault();
              renaming.start(target.dataset.sessionId);
              return;
            }
            const index = Number(target.dataset.searchIndex);
            if (!Number.isInteger(index) || event.altKey || event.ctrlKey || event.metaKey) return;
            const last = historyWindow.items.length - 1;
            const next = event.key === "Home" ? 0 : event.key === "End" ? last
              : event.key === "ArrowDown" ? Math.min(index + 1, last) : event.key === "ArrowUp" ? Math.max(index - 1, 0)
              : event.key === "Tab" ? index + (event.shiftKey ? -1 : 1) : -1;
            // Tab crosses group headers naturally; within a group, keep virtual rows reachable.
            if (botGroups && event.key === "Tab" && historyWindow.items[next]
              && conversationHistoryGroup(historyWindow.items[index], extras.sessionBotIds) !== conversationHistoryGroup(historyWindow.items[next], extras.sessionBotIds)) return;
            if (next >= 0 && next <= last) { event.preventDefault(); historyWindow.focus(next); }
          }}>
          {botGroups ? botGroups.map((group, index) => {
            const bot = extras.systemBot?.id === group.id ? extras.systemBot : extras.bots?.find(entry => entry.id === group.id);
            return (
            <SessionGroup key={group.id}
              label={bot?.name ?? (group.id === "group" ? c.groupChats : isAgentPresetId(group.id) ? copy.composer.agentSettings.presets[group.id].name : c.groupOther)}
              items={group.items} window={historyWindow.groups[index]} activeId={effectiveActive}
              onSelect={onSelectSession} deletion={deletion} renaming={renaming}
              disclosure={{ expanded: Boolean(extras.historyGroups!.expanded[group.id]),
                onToggle: () => extras.historyGroups!.toggle(group.id),
                icon: group.id === "group" ? <GroupFace size={20} kinds={["woman", "man", "boy"]} />
                  : group.id === "other" ? <MessagesSquare size={18} />
                  : <span onContextMenu={event => { if (bot && bot.id !== "system:observer" && extras.onEditBot) { event.preventDefault(); event.stopPropagation(); if (isTouchContextMenu(event.nativeEvent)) return; extras.onEditBot(bot); } }}><AgentAvatar size={20}
                    appearance={bot?.appearance} presetId={bot?.presetId} kind={bot ? BOT_KINDS[bot.presetId] : extras.sessionAvatars?.[group.items[0].id] ?? "woman"} /></span> }} />
          ); }) : grouping ? (
            <>
              {today.length > 0 ? (
                <SessionGroup label={c.groupToday} items={today} window={historyWindow.groups[0]} activeId={effectiveActive} onSelect={onSelectSession} deletion={deletion} renaming={renaming} />
              ) : null}
              {earlier.length > 0 ? (
                <SessionGroup label={c.groupEarlier} items={earlier} window={historyWindow.groups[1]} activeId={effectiveActive} onSelect={onSelectSession} deletion={deletion} renaming={renaming} />
              ) : null}
            </>
          ) : (
            <SessionGroup items={sessions} window={historyWindow.groups[0]} activeId={effectiveActive} onSelect={onSelectSession} deletion={deletion} renaming={renaming} />
          )}
        </nav>
      ) : null}

      {extras.botError ? <p className="shell-bot-error" role="alert">{extras.botError}</p> : null}
      {extras.sidebarFooter ?? (footer ? <p className="session-footer">{footerLabel}</p> : null)}
    </aside>
  );
}

function SearchIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M32.922 31.1609L27.206 25.4449C29.4053 22.9065 30.6056 19.699 30.6056 16.3068C30.6056 12.5728 29.1515 9.06238 26.5112 6.422C23.8708 3.78173 20.3603 2.32764 16.6263 2.32764C12.8924 2.32764 9.38189 3.7817 6.74158 6.42204C4.10128 9.06238 2.64722 12.5729 2.64722 16.3068C2.64722 20.0408 4.10128 23.5513 6.74162 26.1916C9.38192 28.8319 12.8924 30.286 16.6264 30.286C19.7113 30.286 22.6431 29.2927 25.0582 27.4588L30.8412 33.2417C31.1285 33.529 31.505 33.6727 31.8816 33.6727C32.2581 33.6727 32.6347 33.529 32.922 33.2417C33.4965 32.6671 33.4965 31.7355 32.922 31.1609ZM5.5899 16.3068C5.5899 10.2213 10.5408 5.27036 16.6263 5.27036C22.7119 5.27036 27.6628 10.2213 27.6628 16.3068C27.6628 22.3923 22.7118 27.3432 16.6263 27.3432C10.5408 27.3432 5.5899 22.3923 5.5899 16.3068Z"
        fill="currentColor"
      />
    </svg>
  );
}

function SidebarToggleIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 30 30"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <rect x="1.3" y="1.3" width="27.4" height="27.4" rx="4.7" stroke="currentColor" strokeWidth="2.6" />
      <rect x="10" y="2" width="2.6" height="27" fill="currentColor" />
    </svg>
  );
}

function NewChatIcon({ size }: { size: number }) {
  return (
    <svg
      width={size}
      height={Math.round((size * 33) / 31)}
      viewBox="0 0 31 33"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      focusable="false"
    >
      <path
        d="M14.5283 1.16602C14.9311 1.167 15.3181 1.32338 15.6084 1.60254C15.8856 1.88048 16.042 2.25685 16.042 2.64941C16.042 3.04213 15.8858 3.41928 15.6084 3.69727C15.32 3.97958 14.9319 4.137 14.5283 4.13574H8.5752C8.20402 4.13574 7.8438 4.16084 7.49512 4.2373C7.13512 4.30255 6.78837 4.4061 6.45312 4.54785C6.11477 4.67831 5.79177 4.84543 5.49023 5.04688C5.19163 5.24474 4.91158 5.46955 4.65332 5.71777C4.39838 5.97034 4.16605 6.24527 3.95996 6.53906C3.76077 6.83574 3.58778 7.14927 3.44434 7.47656C3.17373 8.13321 3.03448 8.83666 3.0332 9.54688V18.626C3.03322 18.9858 3.06024 19.3325 3.13672 19.6924C3.21321 20.0388 3.3163 20.3878 3.45801 20.7207C3.73594 21.3949 4.15225 22.0033 4.67969 22.5068C5.20254 23.0196 5.82351 23.4221 6.50488 23.6904C6.83994 23.8321 7.19978 23.9352 7.55957 24.0117C7.91949 24.077 8.27991 24.1152 8.65332 24.1152C9.10834 24.1101 9.54723 24.2859 9.87305 24.6035C10.036 24.7617 10.1671 24.9499 10.2598 25.1572C10.3498 25.362 10.3879 25.5806 10.4014 25.7988L10.4131 27.8955L14.2451 25.1572C15.2238 24.4621 16.3153 24.1152 17.5234 24.1152H22.2686C22.642 24.1152 23.0022 24.077 23.3486 24.0117C23.7083 23.9465 24.0547 23.8457 24.3896 23.7041C24.7226 23.5624 25.0453 23.3956 25.3535 23.2021C25.6504 23.0087 25.934 22.7771 26.1904 22.5342C26.4469 22.2777 26.6781 22.007 26.8828 21.71C27.2907 21.1238 27.572 20.459 27.707 19.7578C27.7835 19.4091 27.8096 19.0621 27.8096 18.7021V14.0088C27.81 13.8137 27.8504 13.6205 27.9277 13.4414C28.0051 13.2624 28.1181 13.1008 28.2598 12.9668C28.4764 12.76 28.748 12.6195 29.042 12.5625C29.3359 12.5055 29.6398 12.5348 29.918 12.6455C30.0979 12.713 30.2645 12.8251 30.4062 12.9668C30.548 13.1008 30.6609 13.2624 30.7383 13.4414C30.8156 13.6205 30.856 13.8137 30.8564 14.0088V18.7021C30.8538 20.3651 30.3473 21.9884 29.4033 23.3574C29.0942 23.818 28.7367 24.2444 28.3369 24.6289C27.9365 25.0146 27.5013 25.3625 27.0381 25.6699C26.5733 25.9774 26.0776 26.2368 25.5596 26.4424C24.5136 26.8646 23.3965 27.0832 22.2686 27.0859H18.5127C17.3181 27.086 16.2244 27.4318 15.248 28.127L10.1699 31.752C9.87101 31.9692 9.51109 32.0862 9.1416 32.0869C8.91658 32.0835 8.69361 32.0399 8.48438 31.957C8.27292 31.8731 8.08075 31.7468 7.91992 31.5859C7.75876 31.4344 7.63182 31.2501 7.54688 31.0459C7.45576 30.8435 7.40765 30.6242 7.40527 30.4023L7.36621 26.9961C6.35406 26.8407 5.37537 26.5137 4.47266 26.0303C4.02423 25.7866 3.59924 25.5022 3.20215 25.1816C2.79973 24.8718 2.42843 24.5235 2.09473 24.1406C1.7621 23.7585 1.4607 23.3499 1.19434 22.9189C0.674521 22.0555 0.313421 21.1058 0.12793 20.1152C0.0407366 19.6237 -0.00186416 19.1252 0 18.626V9.54492C0 8.99367 0.0520703 8.45309 0.15332 7.91309C0.270289 7.37332 0.436663 6.84482 0.643555 6.33203C1.08688 5.31759 1.7194 4.39635 2.50684 3.61816C3.71357 2.43762 5.24381 1.64178 6.90332 1.33203C7.45321 1.21877 8.01377 1.16342 8.5752 1.16602H14.5283ZM24.9854 0C25.378 1.91864e-05 25.7551 0.152551 26.0381 0.424805C26.3209 0.696988 26.4877 1.06774 26.5029 1.45996H26.5049V3.9873H29.1602C29.5534 3.98732 29.9309 4.14382 30.209 4.42188C30.4868 4.69983 30.6425 5.07677 30.6426 5.46973C30.6426 5.86288 30.4869 6.2405 30.209 6.51855C29.9309 6.79661 29.5534 6.95311 29.1602 6.95312H26.5049V9.47949C26.5048 9.88205 26.3451 10.268 26.0605 10.5527C25.7757 10.8376 25.3891 10.998 24.9863 10.998C24.5836 10.998 24.1969 10.8375 23.9121 10.5527C23.6276 10.268 23.4678 9.88202 23.4678 9.47949V6.95312H20.8125C20.4193 6.9531 20.0417 6.7966 19.7637 6.51855C19.4857 6.2405 19.3301 5.86288 19.3301 5.46973C19.3302 5.07677 19.4859 4.69983 19.7637 4.42188C20.0417 4.14382 20.4193 3.98733 20.8125 3.9873H23.4678V1.45996C23.483 1.06771 23.6498 0.696993 23.9326 0.424805C24.2156 0.152534 24.5927 0 24.9854 0Z"
        fill="currentColor"
      />
    </svg>
  );
}

/** One row at a time edits its title in place; the shell saves it on the host. */
function useSessionRename(sidebarRef: RefObject<HTMLElement | null>) {
  const { onRenameSession, runningSessionIds, unsentSessionIds } = useShellExtras();
  const [editing, setEditing] = useState<string>();
  const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle");
  const focusRow = (id: string) => requestAnimationFrame(() => sidebarRef.current
    ?.querySelector<HTMLElement>(`.session-list [data-session-id="${CSS.escape(id)}"]`)?.focus());
  const usable = (id: string) => Boolean(onRenameSession) && !unsentSessionIds?.has(id);
  return {
    /** Unsent drafts have no saved title yet; their first message names them. */
    available: usable,
    editing,
    status,
    running: (id: string) => runningSessionIds?.has(id) ?? false,
    start(id: string) {
      if (!usable(id) || runningSessionIds?.has(id)) return;
      setEditing(id);
      setStatus("idle");
    },
    cancel() {
      if (!editing) return;
      focusRow(editing);
      setEditing(undefined);
      setStatus("idle");
    },
    save(title: string, previous: string) {
      const id = editing;
      if (!id || !onRenameSession || status === "saving") return;
      const next = title.replace(/\s+/g, " ").trim();
      if (!next || next === previous) { focusRow(id); setEditing(undefined); setStatus("idle"); return; }
      setStatus("saving");
      onRenameSession(id, next).then(() => {
        setEditing((current) => current === id ? undefined : current);
        setStatus("idle");
        focusRow(id);
      }, () => setStatus("failed"));
    },
  };
}

/** One row at a time asks "delete?" in place; the shell does the deleting. */
function useSessionDeletion(sidebarRef: RefObject<HTMLElement | null>) {
  const { onDeleteSession, runningSessionIds } = useShellExtras();
  const [asking, setAsking] = useState<string>();
  const [status, setStatus] = useState<"idle" | "deleting" | "failed">("idle");
  const focusRow = (id: string) => requestAnimationFrame(() => sidebarRef.current
    ?.querySelector<HTMLElement>(`.session-list [data-session-id="${CSS.escape(id)}"]`)?.focus());
  return {
    available: Boolean(onDeleteSession),
    asking,
    status,
    running: (id: string) => runningSessionIds?.has(id) ?? false,
    ask(id: string) {
      if (!onDeleteSession || runningSessionIds?.has(id)) return;
      setAsking(id);
      setStatus("idle");
    },
    cancel() {
      if (!asking) return;
      focusRow(asking);
      setAsking(undefined);
      setStatus("idle");
    },
    confirm() {
      const id = asking;
      if (!id || !onDeleteSession || status === "deleting") return;
      setStatus("deleting");
      onDeleteSession(id).then(() => {
        setAsking((current) => current === id ? undefined : current);
        setStatus("idle");
      }, () => setStatus("failed"));
    },
  };
}

function SessionGroup({
  label,
  items,
  query,
  activeId,
  onSelect,
  onSelectResult,
  window,
  deletion,
  renaming,
  disclosure,
}: {
  label?: string;
  items: readonly SessionSidebarItem[];
  query?: string;
  activeId?: string;
  onSelect?: (id: string) => void;
  onSelectResult?: (session: SearchSession) => void;
  window?: ReturnType<typeof useSearchWindow>["groups"][number];
  /** History rows only; search results do not delete. */
  deletion?: ReturnType<typeof useSessionDeletion>;
  renaming?: ReturnType<typeof useSessionRename>;
  disclosure?: { expanded: boolean; onToggle: () => void; icon: ReactNode };
}) {
  const rowsId = useId();
  const avatars = useShellExtras().sessionAvatars;
  const groupFaces = useShellExtras().groupFaces;
  const groupPreviews = useShellExtras().groupPreviews;
  const { bots, sessionBotIds, onEditBot, navigation } = useShellExtras();
  const c = useCopy().workspace.sessionSidebar;
  const { locale } = useLocale();
  const pattern = conversationSearchPattern(query ?? "");
  return (
    <section className="session-group" data-bot-group={disclosure ? "true" : undefined} data-windowed={window ? "true" : undefined} style={window ? { height: window.height } : undefined}>
      {disclosure ? (
        <button type="button" className="session-bot-toggle" aria-expanded={disclosure.expanded} aria-controls={rowsId}
          data-active={items.some(item => item.id === activeId)} onClick={disclosure.onToggle}>
          <span className="session-bot-face" aria-hidden="true">{disclosure.icon}</span>
          <span className="session-bot-name">{label}</span>
          <span className="session-bot-count">{items.length}</span>
          <ChevronDown size={13} className="session-bot-chevron" aria-hidden="true" />
        </button>
      ) : label ? <h4>{label}</h4> : null}
      <div id={rowsId} className="session-group-rows" hidden={disclosure && !disclosure.expanded}>
      {(window ? window.rows.map(row => row.item) : items).map((session, position) => {
        const row = window?.rows[position];
        const { id, title, snippet, role } = session;
        const bot = bots?.find(entry => entry.id === (sessionBotIds?.[id] ?? session.agentPreset));
        const active = id === activeId;
        const match = snippet && pattern?.exec(snippet);
        if (deletion?.asking === id) return (
          <div key={searchResultKey(session)} className="session-item-shell" data-active={active}
            style={row ? { position: "absolute", top: row.offset } : undefined}>
            <span className="session-item-bg" aria-hidden="true" />
            <div className="session-item session-item-confirm" role="group" aria-label={`${c.deleteSession}: ${title}`}
              onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); deletion.cancel(); } }}>
              <span className="session-item-label" role="status">
                {deletion.status === "failed" ? c.deleteFailed : c.deletePrompt}
              </span>
              <button type="button" className="session-confirm-delete" autoFocus disabled={deletion.status === "deleting"}
                onClick={deletion.confirm}>{c.deleteConfirm}</button>
              <button type="button" className="session-confirm-cancel" onClick={deletion.cancel}>{c.deleteCancel}</button>
            </div>
          </div>
        );
        if (renaming?.editing === id) return (
          <div key={searchResultKey(session)} className="session-item-shell" data-active={active}
            style={row ? { position: "absolute", top: row.offset } : undefined}>
            <span className="session-item-bg" aria-hidden="true" />
            <div className="session-item session-item-confirm session-item-renaming" role="group" aria-label={`${c.renameSession}: ${title}`}>
              <input className="session-rename-input" defaultValue={title} maxLength={80} autoFocus
                aria-label={c.renameSession} aria-invalid={renaming.status === "failed" || undefined}
                disabled={renaming.status === "saving"} onFocus={(event) => event.currentTarget.select()}
                onKeyDown={(event) => {
                  event.stopPropagation();
                  if (event.key === "Escape") renaming.cancel();
                  if (event.key === "Enter" && !event.nativeEvent.isComposing) renaming.save(event.currentTarget.value, title);
                }}
                onBlur={(event) => { if (renaming.status !== "failed") renaming.save(event.currentTarget.value, title); }} />
              {renaming.status === "failed" ? <span className="session-item-label" role="status">{c.renameFailed}</span> : null}
            </div>
          </div>
        );
        const running = deletion?.running(id) ?? false;
        const preview = !onSelectResult && !snippet ? groupPreviews?.[id] : undefined;
        return (
          <div key={searchResultKey(session)} className="session-item-shell" data-active={active}
            style={row ? { position: "absolute", top: row.offset } : undefined}>
            <span className="session-item-bg" aria-hidden="true" />
            <button
              className="session-item"
              type="button"
              data-active={active}
              data-search-result={onSelectResult ? searchResultKey(session) : undefined}
              data-session-key={searchResultKey(session)}
              data-session-id={deletion?.available || renaming?.available(id) ? id : undefined}
              aria-keyshortcuts={[deletion?.available && !running ? "Delete" : "", renaming?.available(id) && !running ? "F2" : ""].filter(Boolean).join(" ") || undefined}
              data-search-index={row?.index}
              aria-current={active ? "true" : undefined}
              title={preview ? `${title}\n${preview}` : undefined}
              onClick={() => onSelectResult ? onSelectResult(session) : onSelect?.(id)}
            >
              {disclosure ? null : groupFaces?.[id] ? (
                <span className="session-item-avatar" data-group="true" aria-hidden="true"><GroupFace size={navigation ? 28 : 20} kinds={groupFaces?.[id] ?? ["woman", "man", "boy"]} /></span>
              ) : avatars?.[id] && !navigation ? (
                <span className="session-item-avatar" aria-hidden="true" onContextMenu={event => { if (bot && onEditBot) { event.preventDefault(); event.stopPropagation(); if (isTouchContextMenu(event.nativeEvent)) return; onEditBot(bot); } }}><AgentAvatar size={18} kind={avatars[id]} presetId={bot?.presetId} appearance={bot?.appearance} /></span>
              ) : null}
              <span className="session-item-label">{preview || title}{role ? <span className="session-search-author"> {role === "user" ? c.searchUser : c.searchAgent}</span> : null}{snippet ? <span className="session-search-snippet">{
                match ? <>{snippet.slice(0, match.index)}<mark>{match[0]}</mark>{snippet.slice(match.index + match[0].length)}</> : snippet
              }</span> : null}</span>
              {navigation && !snippet && session.createdAt ? <time className="session-item-time">{new Date(session.createdAt).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit", hour12: false })}</time> : null}
            </button>
            {deletion?.available ? (
              <button type="button" className="session-item-delete" tabIndex={-1} disabled={running}
                aria-label={`${c.deleteSession}: ${title}`} title={running ? c.deleteRunning : c.deleteSession}
                onClick={() => deletion.ask(id)}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
            ) : null}
            {renaming?.available(id) ? (
              <button type="button" className="session-item-delete session-item-rename" tabIndex={-1} disabled={running}
                aria-label={`${c.renameSession}: ${title}`} title={running ? c.renameRunning : c.renameSession}
                onClick={() => renaming.start(id)}>
                <Pencil size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        );
      })}
      </div>
    </section>
  );
}
