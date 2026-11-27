import type { AppLocale } from "../locales";
import type { HarnessReadinessIssue } from "../../pi/harnessCatalog";
import type { EngineInstallCode, EngineInstallPhase } from "../../pi/engineInstallationTypes";

type InstallCopy = { install: string; reinstall: string; installing: string; installHint: string; installUnavailable: string; builtInInstall: string; compatibleVersion: string; officialSource: string; installComplete: string; installPhases: Record<EngineInstallPhase, string>; installErrors: Record<EngineInstallCode, string> };
const installCopy: Record<AppLocale, InstallCopy> = {
  en: {
    install: "Install", reinstall: "Reinstall", installing: "Installing…", builtInInstall: "Included with this app.",
    compatibleVersion: "Compatible version", officialSource: "Official source", installComplete: "Installation finished. Environment checks refreshed.",
    installHint: "Installs the compatible version from the official source while keeping your sessions and model settings. New tasks cannot start until installation finishes.",
    installUnavailable: "Managed installation is not enabled in this environment. Install CLI engines locally on this machine, or enable the managed installer in your deployment.",
    installPhases: { starting:"Preparing installation…", downloading:"Downloading and installing the official package…", verifying:"Verifying installed files and version…", activating:"Activating the installation…", checking:"Checking the updated environment…", complete:"Completing installation…" },
    installErrors: {
      installer_unavailable:"This host’s managed installer is unavailable. Ask the deployment administrator to check it.",
      installer_busy:"Another installation is running. Wait for it to finish.", runtime_busy:"Wait for running tasks to finish before installing.",
      invalid_request:"Invalid installation request. Reopen settings and try again.", download_failed:"Official package download or dependency installation failed. Check the host’s network and try again.",
      verification_failed:"Installed file or version verification failed. The previous entry was kept.", activation_failed:"Could not activate this installation. The previous entry was kept.",
      install_timeout:"Installation timed out. Check the environment before retrying.", install_failed:"Installation failed. Check the host and try again.",
      interrupted:"Installation was interrupted and will not be replayed. Check the environment before retrying.", cleanup_failed:"Installer process cleanup failed. Ask the host administrator to check it.",
      storage_unavailable:"Installation records could not be saved. Repair host storage before installing again.", request_unconfirmed:"Could not confirm installation status. Reopen settings to check the result before retrying.",
    },
  },
  zh: {
    install: "安装", reinstall: "重新安装", installing: "安装中…", builtInInstall: "随应用内置提供。",
    compatibleVersion: "兼容版本", officialSource: "官方来源", installComplete: "安装完成，已重新检查环境。",
    installHint: "从官方来源安装兼容版本，保留现有会话与模型配置。安装期间暂不可发起新任务。",
    installUnavailable: "当前环境未启用受控安装。请在本机手动安装命令行引擎，或在部署环境中启用受控安装器。",
    installPhases: { starting:"正在准备安装…", downloading:"正在下载和安装官方包…", verifying:"正在校验安装文件和版本…", activating:"正在启用安装入口…", checking:"正在检查安装后的环境…", complete:"正在完成安装…" },
    installErrors: {
      installer_unavailable:"此主机的受控安装器不可用，请由部署管理员检查。", installer_busy:"已有安装正在进行，请等待完成。", runtime_busy:"请等待现有任务结束后再安装。",
      invalid_request:"安装请求无效，请重新打开设置后重试。", download_failed:"官方包下载或依赖安装失败，请检查主机网络后重试。",
      verification_failed:"安装文件或版本校验失败，原入口已保留。", activation_failed:"无法启用新安装，原入口已保留。", install_timeout:"安装超时，请检查当前环境后再试。",
      install_failed:"安装失败，请检查主机后重试。", interrupted:"安装已中断，不会自动补跑。请检查当前环境后重试。", cleanup_failed:"安装子进程清理失败，请由主机管理员检查。",
      storage_unavailable:"无法保存安装记录，请修复主机存储后再安装。", request_unconfirmed:"暂时无法确认安装状态，请重新打开设置查看结果后再试。",
    },
  },
  ja: {
    install: "インストール", reinstall: "再インストール", installing: "インストール中…", builtInInstall: "アプリに内蔵されています。",
    compatibleVersion: "互換バージョン", officialSource: "公式配布元", installComplete: "インストールが完了し、環境を再確認しました。",
    installHint: "公式配布元から互換バージョンをインストールします（会話とモデル設定は保持）。インストール中は新規タスクを開始できません。",
    installUnavailable: "この環境では管理対象のインストールが有効になっていません。このマシンに CLI エンジンを手動でインストールするか、デプロイ環境で管理対象インストーラーを有効にしてください。",
    installPhases: { starting:"インストールを準備中…", downloading:"公式パッケージをダウンロード・インストール中…", verifying:"ファイルとバージョンを確認中…", activating:"インストールを有効化中…", checking:"更新後の環境を確認中…", complete:"インストールを完了中…" },
    installErrors: {
      installer_unavailable:"管理対象インストーラーを利用できません。デプロイ管理者に確認してください。", installer_busy:"別のインストールが進行中です。完了をお待ちください。", runtime_busy:"実行中のタスクが終了してからインストールしてください。",
      invalid_request:"無効な要求です。設定を開き直してください。", download_failed:"公式パッケージの取得または依存関係のインストールに失敗しました。接続を確認してください。",
      verification_failed:"ファイルまたはバージョンの検証に失敗しました。以前のエントリを保持しました。", activation_failed:"有効化に失敗しました。以前のエントリを保持しました。", install_timeout:"時間切れになりました。環境を確認して再試行してください。",
      install_failed:"インストールに失敗しました。ホストを確認してください。", interrupted:"インストールが中断されました。自動再実行しません。環境を確認してください。", cleanup_failed:"インストール子プロセスの終了処理に失敗しました。管理者に確認してください。",
      storage_unavailable:"記録を保存できません。ホストのストレージを修復してください。", request_unconfirmed:"結果を確認できません。設定を開き直して結果を確認してください。",
    },
  },
};
type Copy = { intro: string; scope: string; ready: string; unavailable: string; unknown: string; checking: string; refresh: string; failed: string; sdk: string; cli: string; checked: string; reasons: Record<HarnessReadinessIssue, string> } & InstallCopy;
export const agentEnvironmentCopy: Record<AppLocale, Copy> = {
  en: {
    ...installCopy.en,
    intro: "Check the Agent engines available on this host.",
    scope: "Checks whether each engine can start. Does not verify model keys or run tasks.",
    ready: "Ready", unavailable: "Not ready", unknown: "Not checked", checking: "Checking…", refresh: "Check again",
    failed: "Could not check the host. Previous results are kept; check your connection and authorization, then try again.",
    sdk: "Built-in SDK", cli: "Command-line engine", checked: "Last checked",
    reasons: {
      not_installed: "Executable not found. Install this engine on the host or check its configured path.",
      not_executable: "The host cannot execute this engine. Check its file permissions.",
      version_mismatch: "The installed version does not match this adapter’s requirements.",
      isolation_not_enabled: "Isolated execution has not been enabled for this engine. Validate the deployment before enabling it.",
      isolation_not_ready: "Required isolation checks failed. Ask the host administrator to repair the deployment.",
      check_failed: "The engine check failed. Check its installation and host configuration.",
      runtime_unavailable: "The runtime could not initialize. Check the host dependencies and configuration.",
    },
  },
  zh: {
    ...installCopy.zh,
    intro: "检查当前主机提供的 Agent 引擎。",
    scope: "仅检查引擎安装与启动条件，不验证模型密钥或执行任务。",
    ready: "就绪", unavailable: "未就绪", unknown: "未检查", checking: "检查中…", refresh: "重新检查",
    failed: "无法检查主机，已保留上次结果。请检查连接和页面授权后重试。",
    sdk: "内置 SDK", cli: "命令行引擎", checked: "上次检查",
    reasons: {
      not_installed: "未找到可执行程序，请在主机安装此引擎或检查配置的路径。",
      not_executable: "主机无法执行此引擎，请检查文件权限。",
      version_mismatch: "已安装版本与当前适配器的要求不匹配。",
      isolation_not_enabled: "尚未启用此引擎的隔离运行，请在验证部署后开启。",
      isolation_not_ready: "所需的隔离检查未通过，请让主机管理员修复部署环境。",
      check_failed: "引擎检查失败，请检查安装和主机配置。",
      runtime_unavailable: "运行时无法初始化，请检查主机依赖和配置。",
    },
  },
  ja: {
    ...installCopy.ja,
    intro: "このホストの Agent エンジンを確認します。",
    scope: "エンジンの起動条件のみを確認します。モデルキーの検証やタスク実行は行いません。",
    ready: "準備完了", unavailable: "未準備", unknown: "未確認", checking: "確認中…", refresh: "再確認",
    failed: "ホストを確認できませんでした。前回の結果を保持しています。接続とページの認証を確認して再試行してください。",
    sdk: "内蔵 SDK", cli: "コマンドラインエンジン", checked: "最終確認",
    reasons: {
      not_installed: "実行ファイルが見つかりません。ホストにインストールするか、設定されたパスを確認してください。",
      not_executable: "実行できません。ファイルの権限を確認してください。",
      version_mismatch: "インストール済みのバージョンがアダプターの要件と一致しません。",
      isolation_not_enabled: "このエンジンの分離実行は無効です。デプロイを検証してから有効にしてください。",
      isolation_not_ready: "必要な分離確認に失敗しました。ホスト管理者に修復を依頼してください。",
      check_failed: "エンジンの確認に失敗しました。インストールとホスト設定を確認してください。",
      runtime_unavailable: "ランタイムを初期化できません。ホストの依存関係と設定を確認してください。",
    },
  },
};
