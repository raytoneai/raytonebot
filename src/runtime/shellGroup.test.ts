import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer, type ViteDevServer } from "vite";
import { DEFAULT_BOTS } from "./botAppearance.ts";

let server: ViteDevServer;
type ShellExtrasModule = typeof import("../components/shell/ShellExtras.tsx");
type ShellExtras = import("../components/shell/ShellExtras.tsx").ShellExtras;
let GroupHeader: ShellExtrasModule["GroupHeader"];
let GroupWelcome: ShellExtrasModule["GroupWelcome"];
let HeaderAgent: ShellExtrasModule["HeaderAgent"];
let ShellExtrasProvider: ShellExtrasModule["ShellExtrasProvider"];
let AgentSwitcher: ShellExtrasModule["AgentSwitcher"];
let SessionSidebar: typeof import("../components/agent-preview/SessionSidebar.tsx")["SessionSidebar"];
let PermissionsSection: typeof import("../components/settings/PermissionsSection.tsx")["PermissionsSection"];
let RoutinesSection: typeof import("../components/settings/RoutinesSection.tsx")["RoutinesSection"];
let AgentEnvironmentSection: typeof import("../components/settings/AgentEnvironmentSection.tsx")["AgentEnvironmentSection"];
let LocaleProvider: typeof import("../i18n/LocaleContext.tsx")["LocaleProvider"];
let settingsCopy: typeof import("../i18n/copy/settings.ts")["settingsCopy"];
let project: typeof import("../exported-project.ts")["project"];
before(async () => {
  server = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] } });
  ({ GroupHeader, GroupWelcome, HeaderAgent, ShellExtrasProvider, AgentSwitcher } = await server.ssrLoadModule("/src/components/shell/ShellExtras.tsx"));
  ({ SessionSidebar } = await server.ssrLoadModule("/src/components/agent-preview/SessionSidebar.tsx"));
  ({ PermissionsSection } = await server.ssrLoadModule("/src/components/settings/PermissionsSection.tsx"));
  ({ RoutinesSection } = await server.ssrLoadModule("/src/components/settings/RoutinesSection.tsx"));
  ({ AgentEnvironmentSection } = await server.ssrLoadModule("/src/components/settings/AgentEnvironmentSection.tsx"));
  ({ LocaleProvider } = await server.ssrLoadModule("/src/i18n/LocaleContext.tsx"));
  ({ settingsCopy } = await server.ssrLoadModule("/src/i18n/copy/settings.ts"));
  ({ project } = await server.ssrLoadModule("/src/exported-project.ts"));
});
after(async () => { await server?.close(); });

const customId = "bot_12345678-1234-1234-1234-123456789abc";
const avatars = { assistant: "woman", planner: "man", builder: "boy", dsh: "woman" } as const;
const render = (view: ReactElement, value: ShellExtras = {}) => renderToStaticMarkup(createElement(ShellExtrasProvider, { value, children: view }));

test("an unavailable engine does not claim it is missing, and a ready engine remains selectable", () => {
  const bots = [{ id: customId, presetId: "dsh" as const, name: "Beluga", appearance: DEFAULT_BOTS.man }];
  for (const [locale, label] of [["zh", "不可用"], ["en", "Unavailable"], ["ja", "利用不可"]] as const) {
    for (const error of ["DSH requires a validated isolated deployment", "Wrong installed version", "Executable not found"]) {
      const markup = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale, children: createElement(AgentSwitcher, {
        avatars, activeId: "dsh", bots, statuses: {}, onSelect() {}, harnesses: [{ id: "dsh", available: false, error }],
      }) }));
      assert.ok(markup.includes(label));
      assert.match(markup, /aria-disabled="true"/);
      assert.doesNotMatch(markup, /未安装|Not installed|未インストール/);
      assert.ok(!markup.includes(error), "host diagnostics are not presented as product copy");
    }
    const ready = renderToStaticMarkup(createElement(LocaleProvider, { initialLocale: locale, children: createElement(AgentSwitcher, {
      avatars, activeId: "dsh", bots, statuses: {}, onSelect() {}, harnesses: [{ id: "dsh", available: true, version: "0.2.1-rc.2" }],
    }) }));
    assert.match(ready, /DeepSeek Harness/);
    assert.doesNotMatch(ready, /aria-disabled="true"/);
  }
});

test("group header and welcome tolerate unknown historical IDs while retaining known labels", () => {
  const members = ["assistant", customId];
  const header = render(createElement(GroupHeader, { avatars, members, hostId: "assistant", draft: false, onChange() {} }));
  const welcome = render(createElement(GroupWelcome, { avatars, members, hostId: "assistant", onChange() {} }));
  for (const markup of [header, welcome]) {
    assert.match(markup, /Raer/);
    assert.ok(markup.includes(customId), "unknown member ID remains recognizable");
  }
});

test("group welcome uses historical catalog labels and disables the actual host in second position", () => {
  const members = ["assistant", customId];
  const bots = [
    { id: "assistant", presetId: "assistant" as const, name: "Old assistant", appearance: DEFAULT_BOTS.woman },
    { id: customId, presetId: "planner" as const, name: "Historical planner", appearance: DEFAULT_BOTS.man },
  ];
  const markup = render(createElement(GroupWelcome, { avatars, members, hostId: customId, onChange() {} }), { bots });
  assert.match(markup, /Old assistant/);
  assert.match(markup, /Historical planner/);
  const chips = [...markup.matchAll(/<button\b[^>]*>[\s\S]*?<\/button>/g)].map(match => match[0])
    .filter(button => /^<button\b[^>]*class="shell-member-chip"/.test(button));
  const assistantChip = chips.find(button => button.includes("Old assistant"));
  const hostChip = chips.find(button => button.includes("Historical planner"));
  assert.ok(assistantChip);
  assert.ok(hostChip);
  const openingTag = (button: string) => button.slice(0, button.indexOf(">") + 1);
  assert.doesNotMatch(openingTag(assistantChip), /\bdisabled\b/);
  assert.match(openingTag(hostChip), /\bdisabled\b/);
});

test("group header and welcome remain safe with an empty catalog and only unknown IDs", () => {
  const members = [customId, "bot_22345678-1234-1234-1234-123456789abc"];
  const header = render(createElement(GroupHeader, { avatars, members, hostId: customId, draft: false, onChange() {} }), { bots: [] });
  const welcome = render(createElement(GroupWelcome, { avatars, members, hostId: customId, onChange() {} }), { bots: [] });
  for (const markup of [header, welcome]) {
    assert.ok(markup.includes(members[0]));
    assert.ok(markup.includes(members[1]));
  }
});

test("bot rail renders explicit Create Bot button in all three locales and HeaderAgent omits chevron when opening history", () => {
  const settings = { presetId: "assistant" as const, claudeCodeModelSource: "provider" as const, codexModelSource: "provider" as const };
  const nav = {
    scope: "current" as const, setScope() {}, query: "", setQuery() {}, scrollTop: { current: 0 },
    activeBotId: "assistant", activeSessionId: "s1", sessions: [], onSelect() {}, onNew() {},
    openHistory() {}, onNewGroup() {}, groupActive: false,
  };
  for (const [locale, createLabel] of [["en", "Create Bot"], ["zh", "创建 Bot"], ["ja", "Bot を作成"]] as const) {
    const rail = renderToStaticMarkup(createElement(LocaleProvider, {
      initialLocale: locale,
      children: createElement(ShellExtrasProvider, {
        value: { navigation: nav as never, onCreateBot() {} },
        children: createElement(SessionSidebar, { project }),
      }),
    }));
    assert.match(rail, /class="session-rail-create"/);
    assert.ok(rail.includes(createLabel));
  }
  const historyHeader = renderToStaticMarkup(createElement(LocaleProvider, {
    initialLocale: "en",
    children: createElement(HeaderAgent, {
      avatars, settings, providerLabel: "DeepSeek (deepseek-chat)",
      onChange() {}, onManageProviders() {}, onOpenHistory() {},
    }),
  }));
  assert.doesNotMatch(historyHeader, /shell-header-chevron/);
  assert.match(historyHeader, /shell-header-panel-icon/);
});

test("PermissionsSection hides ghost DSH workspace row when DSH is unavailable and unused, and shows DeepSeek Harness when active", () => {
  const baseRuntime = {
    available: true, cwd: "/ws", running: false, models: [], tools: [],
    workspace: { root: "/ws", shared: "/ws/shared", agents: { assistant: "/ws/a", planner: "/ws/p", builder: "/ws/b", dsh: "/ws/d" } },
    harnesses: [{ id: "dsh" as const, available: false }],
  };
  const hiddenMarkup = renderToStaticMarkup(createElement(LocaleProvider, {
    initialLocale: "en",
    children: createElement(ShellExtrasProvider, {
      value: { bots: [{ id: "assistant", presetId: "assistant", name: "Raer", appearance: DEFAULT_BOTS.woman }] },
      children: createElement(PermissionsSection, { t: settingsCopy.en, runtime: baseRuntime, onPermissionDefaultChange() {} }),
    }),
  }));
  assert.doesNotMatch(hiddenMarkup, /\/ws\/d/);
  assert.doesNotMatch(hiddenMarkup, /DeepSeek/);

  const shownMarkup = renderToStaticMarkup(createElement(LocaleProvider, {
    initialLocale: "en",
    children: createElement(ShellExtrasProvider, {
      value: { bots: [{ id: "assistant", presetId: "assistant", name: "Raer", appearance: DEFAULT_BOTS.woman }] },
      children: createElement(PermissionsSection, {
        t: settingsCopy.en,
        runtime: { ...baseRuntime, harnesses: [{ id: "dsh" as const, available: true }] },
        onPermissionDefaultChange() {},
      }),
    }),
  }));
  assert.match(shownMarkup, /\/ws\/d/);
  assert.match(shownMarkup, /DeepSeek Harness/);
});

test("RoutinesSection omits empty settings-list and AgentEnvironmentSection hoists checkedAt while keeping auth alerts", () => {
  const emptyRoutines = renderToStaticMarkup(createElement(LocaleProvider, {
    initialLocale: "en",
    children: createElement(RoutinesSection, {
      t: settingsCopy.en,
      state: { routines: [], setEnabled: async () => {}, runNow: async () => {}, update: async () => true, remove: async () => {} },
      drafts: {},
      onDraft() {},
    }),
  }));
  assert.doesNotMatch(emptyRoutines, /class="settings-list"/);

  const now = Date.now();
  for (const locale of ["en", "zh", "ja"] as const) {
    const envMarkup = renderToStaticMarkup(createElement(LocaleProvider, {
      initialLocale: locale,
      children: createElement(AgentEnvironmentSection, {
        state: {
          busy: false,
          failed: false,
          refresh: async () => {},
          engines: [
            { id: "pi", available: true, checkedAt: now },
            { id: "claude-code", available: true, checkedAt: now },
            { id: "codex", available: true, checkedAt: now },
            { id: "dsh", available: false, checkedAt: now },
          ],
          installation: { supported: false, plans: [] },
          installationAuthError: "control_session_expired",
          install: async () => {},
        },
      }),
    }));
    const timeMatches = envMarkup.match(/<time\b/g) ?? [];
    assert.equal(timeMatches.length, 1, `${locale}: checkedAt renders once in header`);
    assert.match(envMarkup, /settings-environment-checked/);
    assert.match(envMarkup, /role="alert"/, `${locale}: preserves Wave 1 installationAuthError alert`);
    assert.doesNotMatch(envMarkup, /Included with this app\.|随应用内置提供|アプリに内蔵されています/);
    assert.doesNotMatch(envMarkup, /deployment administrator|部署管理员|デプロイ管理者/);
    assert.match(envMarkup, /Codex CLI/);
    assert.match(envMarkup, /DeepSeek Harness/);
  }
});
