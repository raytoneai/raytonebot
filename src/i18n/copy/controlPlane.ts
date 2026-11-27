import type { AppLocale } from "../locales.ts";
export const controlPlaneCopy: Record<AppLocale, {
  title: string; authorized: string; required: string; expired: string; unavailable: string;
  reopen: string; localReopen: string; trustedEntry: string; logout: string;
  grant: string; grantNote: string; revoke: string; revokeConfirm: string; revokeNote: string;
  scopeRequired: string; settings: string;
}> = {
  en: {
    title: "Host authorization",
    authorized: "This page is authorized.",
    required: "Host authorization is required.",
    expired: "Host authorization expired. Running output continues to stream, but re-authorizing is required before you can send, stop, or approve.",
    unavailable: "Host authorization is unavailable.",
    reopen: "Open a fresh one-time entry from the host to authorize this page. Unconfirmed actions are never resent automatically.",
    localReopen: "In the interactive terminal running npm run dev, press a then Enter to open a fresh authorization entry (or restart npm run dev). Unconfirmed actions are never resent automatically.",
    trustedEntry: "Authorize through trusted cloud entry",
    logout: "Sign out of this host",
    grant: "Authorize developer access",
    grantNote: "Developer access enables Observer diagnostics and RSL task review.",
    revoke: "Revoke developer access",
    revokeConfirm: "Confirm revoke (reloads page)",
    revokeNote: "Revoking developer access reloads the page and clears unsaved view state.",
    scopeRequired: "Developer access is required to view and manage task reviews.",
    settings: "Open authorization settings",
  },
  zh: {
    title: "主机授权",
    authorized: "当前页面已授权。",
    required: "当前页面需要主机授权。",
    expired: "主机授权已过期。进行中的输出仍可查看，重新授权后才能继续发送、停止或审批。",
    unavailable: "主机授权暂不可用。",
    reopen: "请从主机重新打开一次性入口来授权本页面。结果未确认的操作不会自动重发。",
    localReopen: "在运行 npm run dev 的交互式终端中按 a 并回车打开新的授权入口（或重新启动 npm run dev）。结果未确认的操作不会自动重发。",
    trustedEntry: "通过可信云入口授权",
    logout: "退出主机授权",
    grant: "授权开发者访问",
    grantNote: "授权开发者访问后，将开放 Observer 诊断与 RSL 任务复盘。",
    revoke: "撤销开发者访问",
    revokeConfirm: "确认撤销？页面将重新加载",
    revokeNote: "撤销开发者访问会重新加载页面并清空未保存的视图状态。",
    scopeRequired: "查看和管理任务复盘需要开发者授权。",
    settings: "打开授权设置",
  },
  ja: {
    title: "ホストの認証",
    authorized: "このページは認証済みです。",
    required: "ホストの認証が必要です。",
    expired: "ホストの認証が期限切れです。実行中の出力は引き続き表示されますが、送信・停止・承認を行うには再認証が必要です。",
    unavailable: "ホストの認証を利用できません。",
    reopen: "ホストから新しい一回限りの入口を開いて、このページを認証してください。結果が未確認の操作を自動再送することはありません。",
    localReopen: "npm run dev を実行している対話ターミナルで a を押して Enter を押すと、新しい認証入口が開きます（または npm run dev を再起動してください）。結果が未確認の操作を自動再送することはありません。",
    trustedEntry: "信頼済みクラウド入口で認証",
    logout: "ホストからログアウト",
    grant: "開発者アクセスを許可",
    grantNote: "開発者アクセスを許可すると、Observer 診断と RSL タスクレビューを利用できます。",
    revoke: "開発者アクセスを取り消す",
    revokeConfirm: "取り消しを確定（ページを再読み込み）",
    revokeNote: "開発者アクセスを取り消すとページが再読み込みされ、未保存の表示状態はクリアされます。",
    scopeRequired: "タスクレビューの表示と管理には開発者アクセスが必要です。",
    settings: "認証設定を開く",
  },
};
export function controlPlaneMessage(locale: AppLocale, code?: string) {
  const t = controlPlaneCopy[locale];
  return code === "control_session_expired" ? t.expired : code === "control_auth_unavailable" ? t.unavailable : code === "control_developer_required" ? t.scopeRequired : t.required;
}
