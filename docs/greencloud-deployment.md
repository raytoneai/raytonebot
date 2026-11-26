# Greencloud VPS 试用部署（更新于 2026-11-03）

本次是单用户试用实例，不复用 AgentSphere 或 AgentMatrix 的部署状态。2026-11-01 在 `b4a22ab` 基础上部署本机工作树的 DSH 与发布、隔离加固；Cloudflare Worker 源码在 `scripts/cloudflare/vps-worker.mjs`。未迁移既有会话、工作区或模型密钥。

2026-11-03 先通过 `scripts/vps/apply_release.py` 部署干净的 `main` 提交 `33d0b540ded5b0e816b398147c8b7eb340bd4012`，随后按用户授权发布同一提交上的 DSH 提示修正工作树（manifest `dirty=true`），并在实际 DSH 隔离验收通过后启用 DSH。源码、文档、dist 与 `OBSERVER-BUILD.json` 的 986 个文件哈希一致。新版本私有接口已验证经既有 Basic 入口交换控制会话，开发者权限独立授予及撤销；Observer、后台和云端 L2 均保持关闭。完整验证与边界见下文；本次不代表 [OB-09](product/08-acceptance.md#obs-09) 全部完成。备份恢复契约见 [迁移说明](product/06-deployment-runbook.md#observer-与控制面迁移2026-11-02本机实现)。

当前应用已进一步发布下述 Agent 环境设置工作树（同一 base revision、`dirty=true`），当前清单为 991 个文件；上段 986 文件为此前 DSH 更新快照。

## 2026-11-03 浏览器启动修复

- Chromium 已安装；实际启动却因 Ubuntu AppArmor 的 `unprivileged_userns` 限制退出，空白临时 profile 同样报 `No usable sandbox!`，内核日志有对应 capability 拒绝。版本检查成功不能证明浏览器能够启动。
- 在 `/etc/apparmor.d/raytonebot-chromium` 为当前 `/opt/pw-browsers/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell` 添加精确路径的 `flags=(unconfined)` / `userns,` profile，按 [Chromium 官方定向配置说明](https://chromium.googlesource.com/chromium/src/+/main/docs/security/apparmor-userns-restrictions.md) 加载。全局 `kernel.apparmor_restrict_unprivileged_userns=1` 保持；没有使用 `--no-sandbox`。可执行文件及其所有父目录经检查均为 root 所有、非其他账号可写且无符号链接。
- `scripts/vps/apply_release.py` 现在在确认 Playwright 匹配版本后配置该 profile；版本升级时同步精确路径，不放行通配目录。先校验语法再原子替换，加载失败恢复原 profile；不启用该限制的主机跳过。现有实例可将此脚本复制到 root 私有目录后执行 `python3 -I /root/apply_release.py --browser-apparmor /opt/pw-browsers/chromium_headless_shell-1248/chrome-headless-shell-linux64/chrome-headless-shell`，实际 revision 应与当前应用匹配。
- 本次仅应用主机 profile，未重新发布应用或重启三个服务；它们保持 active。原启动探针由 409 变为 200，GitHub 登录页导航、1280×800 SSE JPEG 实际画面及远程鼠标移动通过；已检查截图。浏览器独立 UID、no-new-privs、renderer seccomp 与 user namespace 及原双栈防火墙检查通过，四个私密文件哈希不变，未清理 profile 或登录数据。VPS 脚本 12 项测试通过；未验证真实账号登录和整机重启。

## 2026-11-03 Agent 环境设置

- 原设置新增「Agent 环境」分类和手动重查；检查沿共享引擎目录、统一结果及主机命令/特有条件注册扩展，不限定示例 Agent，也不提前展示未接入项。复用 `GET /__agentcanvas/pi/state?refreshHarnesses=1` 与既有普通用户授权，完成缓存可强制刷新，正在进行的探针合并。每个 CLI 命令 8 秒限时、16 KiB 输出上限、去秘密环境；不调用模型或自动安装。
- 发布包 SHA-256 `651891636a42a3309d9905e02e4731a10cbc949cb6ac1dee04c4d685f26cb23c`，清单哈希 `3dc123dfa373c6f870eb0f39d2b75e6e4f5707afb4524a09262d96010ea4893e`。991 个源文件/构建产物及 14 个首页资源逐字节校验通过，三个 systemd 服务 active；健康、控制会话/CSRF/developer 撤销复验通过。原 env、Provider 私密文件和 Tunnel token 共四个文件哈希不变，DSH opt-in 保持 `1`。
- 数据备份 `/root/raytonebot-backups/data-1793674450844730391.tgz`，上一个应用 `/home/user/.rtb-release-ypvo0j3b-previous`。没有覆盖用户配置、模型或会话历史。
- 线上普通授权 state 和强制刷新均确认 Pi、Claude Code `2.1.267`、Codex `0.154.0`、DSH `0.2.1-rc.2` 就绪且返回检查时间；Pi 为内置 SDK，不伪造 CLI 版本。实际 Chrome 经原可信入口恢复普通页面会话，设置分类、四行状态/版本、重新检查及四项时间更新通过；未授予浏览器 developer 范围。
- 本机完整 988 项（987 通过、1 项既有跳过）、追加目录身份校验后的 5 项定向、构建复验、本机 HTTP/云入口、4 项 VPS 发布脚本测试与 40 个开发场景通过。三语桌面/390px 验证检查中、失败保留报告、关闭后迟到结果与旧预览兼容。没有发起真实模型调用、完整引擎任务、整机重启或线上回滚/恢复演练；基础就绪与这些能力分开判断。

## 2026-11-03 DSH 隔离启用与提示修正

- 主机已有固定版本 `@deepseek-ai/dsh@0.2.1-rc.2`；问题是隔离 opt-in 未配置，而侧栏把所有 `available=false` 都显示为「未安装」。现在原 AgentSwitcher 和相关三语文案统一显示「不可用」，悬停提示检查安装、版本与主机配置；保持原禁用条件，不展示底层诊断或新增组件。
- 在无活跃任务时临时关闭 Tunnel 和应用，以应用账号、实际服务环境运行 `scripts/check-isolation.mjs` 及增强的 `scripts/check-dsh-local.mjs`；DSH opt-in 先只授予检查进程。实际 DSH 对本机可控 Anthropic 端点完成 16 次协议请求，原生写入/重写/编辑、拒绝后无副作用、宿主工具恰好执行一次、原生进程重启续接、缺失上下文拒绝、停止及 shell 子进程清理均通过，无付费或真实模型调用。
- 实际 DSH 原生 bash 探针确认 UID 为 `raytone-agent`、no-new-privs 生效；env/Tunnel token 不可读、应用和安装不可写，主机模型/访问密钥环境未继承，IPv4/IPv6 宿主端口、直接公网及 DNS 均不可达，仅许可 gateway 可连接。通用七种 Pi 工具及允许的 HTTPS 包下载检查亦通过。
- 检查通过后仅新增 `RAYTONEBOT_DSH_ISOLATED=1`，原 env 的其他行及 Provider/Tunnel 私密文件不变。env 备份在 root 私有的 `/root/raytonebot-env-before-dsh-1793670995182206899`；应用账号所有权和 0600 权限保持。失败恢复配置与服务的兜底已准备，本次没有触发失败回滚。
- 随后发布工作树，包 SHA-256 `7eeab21eaa09028abb3b149e3b8a272a45f868fcea5dfdeef0a3d7357f8fd5d0`、清单哈希 `704a46facc36545469072bd6312963b9e9928639462022f55ffe68d7d8432ca5`；986 个文件和 14 个首页资源逐字节验证通过。数据备份为 `/root/raytonebot-backups/data-1793671172972306221.tgz`，上一个应用为 `/home/user/.rtb-release-jdzio1w5-previous`。更新前后四个私密文件哈希一致，未覆盖 Bot/模型/历史配置；主机 state 的 DSH 为 available=true、版本正确，Beluga 仍绑定 dsh。
- 构建、18 项 DSH/侧栏定向检查、完整 985 项（984 通过、1 项既有跳过）、本机 HTTP/云入口与桌面/手机共 40 个开发场景通过。三语回归覆盖隔离配置缺失、版本错误及程序缺失均显示「不可用」，可用引擎保持可选。实际 Chrome 通过已有可信云入口恢复普通会话授权后，Beluga 显示 DeepSeek Harness 且无禁用状态，历史入口保留；未授予浏览器 developer 范围、未发送真实聊天或模型请求，未做整机重启、线上回滚或数据恢复演练。

## 2026-11-03 更新与验收

- 发布前：`npm run build`、完整 984 项测试（983 通过、1 项既有跳过）、VPS 更新与发布打包 17 项 Python 测试、`node scripts/cloud-preview.mjs --check` 通过。发布包 SHA-256 为 `347ef9b29ce925da65a420d0541fda4f0f635f764b42188922142a2d5b2f66c2`，上传前后相同。
- 发布时无活跃任务。已校验的数据备份为 `/root/raytonebot-backups/data-1793669879272906507.tgz`；旧应用保留在 `/home/user/.rtb-release-ncqm727m-previous`。既有 env、Tunnel token 和 Provider 私密文件共 4 个文件哈希未变，未覆盖用户数据或修改模型配置。
- 三个 systemd 服务均为 active；入口仍只监听 `127.0.0.1:5188`，未认证健康请求 401、认证后 200 且 activeRuns=0。首页及其 14 个直接引用资源与发布文件逐字节一致；私有 state 拒绝无控制会话访问，交换会话后 12 个工具就绪，空请求 400、跨域与错误 CSRF 403、developer 授予/撤销和 logout 均通过。Observer 状态接口 200，L2 不可用，未启用模型分析。
- 以实际应用账号运行 `scripts/check-isolation.mjs`：原生 UID、主机私密文件、应用只读、提权、双栈网络、DNS/系统 broker 与 gateway 边界通过；全部七种 Pi 工具在隔离身份下成功执行，允许的 npm HTTPS 下载通过。
- 首次 Observer 状态检查返回 `observer_manifest_invalid`：11 个归档源码继承本机 0600/0711 权限，改为 root 所有后应用账号不可读。仅补齐这些公开源码的读取位，本机同名文件亦已规范化；源码字节、执行位与写限制不变。复验实际 Observer 接口和完整文件清单通过。
- 公网匿名 GET 返回 Access 登录重定向 302。现有 Chrome 扩展 UI 阻止自动刷新，未完成本次浏览器登录与视觉验收；未发起真实模型轮次、未重启整机或演练线上回滚/数据恢复，未修改 Cloudflare Worker。下文的真实 Pi 模型记录属于 2026-11-01 首次部署证据。

## 入口与边界

Observer L2 由主机执行 `!sandboxed && !process.env.RAYTONEBOT_PUBLIC_ORIGIN` 检查。本 VPS 配置的 `RAYTONEBOT_PUBLIC_ORIGIN` 非空，所以 L2 自动禁用，即使 `RAYTONEBOT_SANDBOX=0` 或已授予 developer 权限也是如此；应保留云入口所需的公开地址配置。具体条件与后续开放要求见 [迁移说明](product/06-deployment-runbook.md#observer-与控制面迁移2026-11-02本机实现)。

`https://BOT_HOSTNAME/` → Cloudflare Access 邮箱一次性验证码 → Worker → Workers VPC Service → Cloudflare Tunnel → VPS 的 `127.0.0.1:5188`。Access 按账户邮箱限制；Worker 核对 Access 身份后，以单独的内部密码访问原有 Basic Auth 入口，并重写受信任的代理 Host。只有通过身份验证的首页顶层 GET 导航可消除 Cloudflare 登录跳转带来的跨站导航标记；接口的 Origin / Fetch-Site 检查保留。Worker 禁用预览 URL。

更新 Worker 前，在 Cloudflare 配置 `PUBLIC_ORIGIN=https://BOT_HOSTNAME`、`ACCESS_AUD` 和 `ACCESS_EMAIL`；缺失或无效时 Worker 返回 403。`ORIGIN_PASSWORD` 是 Cloudflare secret；相同密码保存在 VPS 的 `/home/user/.raytonebot/env`，不要写入仓库或终端记录。Tunnel 使用 `/etc/raytonebot-cloudflared/token`，root 所有、0600。Worker VPC 测试期内免费，正式价格可能改变；Cloudflare 是入口的信任与可用性依赖。

应用以 `user` 运行，执行工具和浏览器分别使用 `raytone-agent` 和 `raytone-browser`。`raytonebot-isolation.service` 启动前执行仓库中的 `setup_isolation.py`，配置文件权限、双栈 nft 和系统 DNS broker ACL；`raytonebot.service` 依赖此服务并运行 supervisor。Tunnel 由 `raytonebot-cloudflared.service` 运行。应用目录 `/home/user/raytonebot` 是 root 所有，工作区 `/home/user/workspace` 与数据目录 `/home/user/.raytonebot/data` 独立。

## 验证与限制

- 本机入口仅监听 `127.0.0.1:5188`；未认证健康检查 401，内部认证后 200。Agent UID 无法读取 env 和 Tunnel token，无法直接连接应用端口；已在当前启动状态检查，未做重启整机演练。
- 浏览器使用 Access 登录后可打开应用；用户随后配置模型，真实 Pi 轮次已验证 `date -u` 与 `web_search` 均成功，测试会话已删除。Claude/Codex CLI 和 Chromium 已验证版本与受限用户可执行，尚未验证这两个引擎的完整真实模型轮次、浏览器任务或完整恢复。
- Tavily 搜索凭据经用户授权从原 AgentSphere 私有环境迁移至 VPS 的 bot 私有 env，已重启应用并验证搜索。首次部署时工作区目录由应用在严格 umask 下创建，Agent 无法进入；现有目录已修复。新的隔离初始化先以应用账号生成完整工作区，再设置组权限；已在 VPS 独立临时目录、`umask 077` 和实际 Agent UID 下验证各角色及 shared 可写，上线后重新检查现有目录可写。尚未通过整机重启验证首次启动流程。
- 项目的 sandbox 模式默认权限为「替我批准」，并非「请求权限」；可在输入框的审批权限中切换。网络规则不是防数据泄露系统，不提供逐 Bot 隔离。
- 登录 Vault 的真实云端凭据使用尚未验收。VPS 数据尚无独立自动备份；普通数据备份不含 Provider/Vault 私密目录和密钥。

## 运维检查

使用已有 SSH 密钥连接后，可检查 `systemctl status raytonebot raytonebot-isolation raytonebot-cloudflared`、`ss -lnt` 和 `journalctl -u raytonebot`。**现有 VPS** 的更新脚本为 `scripts/vps/apply_release.py`；它要求现有的三个 systemd 服务、Node、Claude、Codex、fd、rg、nft、ACL 和与项目匹配的 Playwright Chromium 已就绪。它不是全新 VM 的自动安装器，也不创建 Cloudflare 资源。

若要在隔离环境使用 DSH，须由可信运维验证 UID、网络、文件及实际 DSH 运行契约后，在 `/home/user/.raytonebot/env` 设置 `RAYTONEBOT_DSH_ISOLATED=1`；该开关不替代隔离验证。更新脚本保留既有 env，不会自行启用 DSH；2026-11-03 已完成上述专项验收并配置为 `1`，再次发布时应保留。

从仓库构建后，在本机生成并上传受限发布包及更新脚本（先在本机设置 `VPS_SSH_KEY` 和 `VPS_IP`；不要发送或粘贴 env 内容）：

```bash
npm run build
umask 077
python3 -c 'import sys; sys.path.insert(0, "scripts/agentsphere"); import deploy; sys.stdout.buffer.write(deploy.package())' > /tmp/raytonebot-vps-release.tgz
scp -i "$VPS_SSH_KEY" /tmp/raytonebot-vps-release.tgz scripts/vps/apply_release.py "root@$VPS_IP:/root/"
ssh -i "$VPS_SSH_KEY" "root@$VPS_IP" 'python3 -I /root/apply_release.py /root/raytonebot-vps-release.tgz'
```

发布包只包含 Git 已跟踪源码及 `dist/`，并排除常见私钥和环境文件；新文件必须先 `git add` 才会进入包。跟踪中的文件和前端构建产物仍需由发布者检查是否包含硬编码密钥，过滤规则不是秘密扫描器。`npm run am:deploy` 使用相同的跟踪文件原则；`--clean` 只从 HEAD 构建。

打包会继承本机文件权限，更新脚本改为 root 所有后只移除 group/other 写权限，不会补齐读取位。发布前检查包内公开源码可供应用账号读取；遇到 0600/0711 的已跟踪源码，先对这些文件执行 `chmod a+r` 再重新打包。上线清单检查应以应用账号或真实 Observer 接口执行，root 校验通过不能发现此类读取失败。

更新脚本先准备依赖，在没有正在运行任务时短暂停止 Tunnel、再次检查空闲、停止应用并创建已校验的数据备份，然后替换应用、重新安装隔离并验证健康和角色目录。失败时尝试恢复旧应用和服务；成功后旧应用保留在 `/home/user/.rtb-release-*-previous`，数据备份在 root 私有的 `/root/raytonebot-backups/`。更新不覆盖 `/home/user/.raytonebot/env` 或 Provider/Vault 私密目录；普通数据备份也**不包含**这些私密目录和环境文件，需要另做安全的异地备份。备份没有自动轮换，需监控磁盘。应用和 Cloudflare 配置不等于数据恢复演练。

新隔离脚本会安装 root 所有的固定检查器，供应用通过受限 sudo 校验当前双栈 Agent 和浏览器防火墙规则；规则缺失或与预期不符时，新的隔离操作拒绝启动。已在该 VPS 的 root 私有临时目录验证检查器安装及现有规则，组合更新后以 bot 账号验证检查器成功；规则篡改和失败回滚仅使用自动测试验证，未在线上实际破坏规则或演练回滚。它在操作开始时检查，不能保证启动后规则永不被管理员更改，也不等同于独立虚拟机或逐 Bot 隔离。

## Agent 官方安装能力

环境分类内的安装/重装使用登记的官方 npm 包及兼容版本；Pi 随应用提供。当前计划在 `scripts/vps/engine-installers.json`：Claude Code `@anthropic-ai/claude-code@2.1.267`、Codex `@openai/codex@0.154.0`、DSH `@deepseek-ai/dsh@0.2.1-rc.2`。来源分别为 [Claude Code 官方 npm 安装说明](https://code.claude.com/docs/en/setup#install-with-npm)、[Codex 官方 CLI 文档](https://learn.chatgpt.com/docs/codex/cli)、[DSH 官方仓库](https://github.com/deepseek-ai/deepseek-harness)。版本升级须先验证适配兼容性，不能把版本换成 latest。

首次启用或更新 helper/计划：由可信部署将 `scripts/vps/setup_engine_installer.py`、`engine_installer.py`、`engine-installers.json` 放到同一个 root 私有目录，执行 `python3 -I /root/该目录/setup_engine_installer.py`。它创建无登录的 `raytone-installer` 账号，安装 root 所有 helper 到 `/usr/local/sbin/raytonebot-install-engine`、计划到 `/etc/raytonebot-engine-installers.json`，通过 `visudo -cf` 验证后部署仅允许 `user` 请求登记 ID 的 sudoers。不要从应用账号能替换的父目录直接执行特权安装器或读取计划。主机动态读取能力，无需再次重启应用。

安装仅在没有活跃任务时接受；官方包下载/安装代码用专用低权限 UID 运行，不继承宿主环境和模型/平台凭据。安装输出不进入网页或普通日志；网页仅显示固定阶段与原因码。npm 只为登记的顶层官方包显式允许安装脚本；当前依赖无需另开脚本权限。两类 npm 配置使用独立空文件，不继承个人配置。包安装超时 300 秒，版本检查 15 秒，host 总超时 360 秒。完成树在 `/opt/raytone-engines/` 下 root 只读，`/usr/local/bin/命令` 原子切换，隐藏的 previous 链接及原目录保留；不覆盖普通可执行文件。回退应先确认无运行/安装任务，再由可信管理员将命令链接恢复到保留目标并重查。不要自动删除旧版本。

`<dataDir>/installations/state.json` 记录最近 20 项任务，关闭设置继续，重启中断不重放。正常安装失败保留原命令入口；网络失败、未配置能力或登录/隔离前提问题分别显示，不应一律当作未安装。安装不会更改 env、用户模型、数据或 DSH opt-in。其他部署平台须单独配置同等边界并验收；本功能不自动授予 root 权限。


## 2026-11-03 官方安装实测

- 当前 Settings → Agent 环境已提供安装/重装、官方来源、兼容版本、任务阶段与结果；Pi 随应用提供。普通用户会话即可操作，无需开发者权限。实际 Chrome 点击 DSH 重装成功；关闭/重开设置后状态继续读取。Claude Code 和 Codex 也通过相同认证 HTTP 安装任务完成官方包重装；三种 CLI 均保留原链接，安装后四项就绪。
- 安装器以 `raytone-installer` UID 999 执行 npm，现场 `/proc` 验证 no-new-privs=1、没有主机模型/访问秘密；安装账号不能读 env/Tunnel token，Agent UID 不能调用特权安装器。三棵最终树 root 所有且无组/其他写权限，实际 `raytone-agent` 身份运行三种 CLI 版本检查成功，无安装账号活动进程残留。安装期间真实 health activeInstalls=1，新 prompt 返回 409；请求未进入引擎，没有新增模型轮次。
- DSH 新入口来自 `/opt/raytone-engines/dsh-0.2.1-rc.2-216c17af56bb49489cf594a8a90e41a8/`。以应用实际账号、原沙箱环境运行 `check-isolation.mjs` 和 `check-dsh-local.mjs`：七种 Pi 工具、允许包下载、DSH 原生工具 UID/私密文件/只读安装/环境/双栈网络、审批拒绝、停止子进程及原生上下文重启续接通过；16 次协议请求只到本地模拟 Messages 端点，真实模型调用为零。
- 现场修正：原 Node/npm 归档内部文件所有者为 UID 1001，固定安装器按设计拒绝；将 `/opt/raytone-node24` 规范为 root 所有且无组/其他写权限，逐文件哈希确认 4819 个文件内容不变。npm 11.19.1 拒绝同时以 `/dev/null` 作为 user/global 配置，现用两个独立空文件。Claude 官方包装器需要顶层 postinstall，并在树内硬链接原生二进制：显式允许该包脚本，校验 inode 的全部链接都在安装树内，继续拒绝树外链接；冻结前关闭 staging 目录的其他账号遍历权限，消除校验/接管期间的写入窗口。
- 本机完整回归 994 项（993 通过、1 项既有跳过）；首轮新增 health 字段的断言需同步，另一次浏览器页面导航超时，修正/单独 55 项和限制并发后的完整套件均通过。最终刷新边界小修后 12 项定向及构建通过；VPS Python 8 项、本机/云入口检查、40 个开发场景、三语环境检查页面及英文安装流程的 390px 布局通过。未验证真实模型、各厂商账户登录、整机重启和线上灾难恢复，未修改模型或既有 DSH opt-in。

最终发布包 SHA-256：`3530c671d4abdbe0fe72fcb6740d6c7bf0bcea5dd8337322bfcebc1f3a1d72f0`，上传校验一致；源码/构建清单哈希 `b72ed1768c00d6717b016d6819ff4d77173578485f5488faf01ad9069762e46a`，998 个文件以实际应用账号验证通过。更新前普通数据备份 `/root/raytonebot-backups/data-1793678356807678356.tgz`，前一应用 `/home/user/.rtb-release-m_i1pbqa-previous` 保留。重启后完成任务记录保留，root helper/计划与已发布源码逐字节相同。三个服务 active、健康 activeRuns=0、14 个直接静态资源一致，普通控制会话、CSRF、Observer 原状态复验通过；4 个私密文件哈希仍与安装前一致。本文末尾的发布标识是发布后的本机记录，不计入该发布包自身清单。

## 2026-11-08 安装器残留清理修复发布

- `f49675d`、`fc34110` 已随当前 `main` 推送到 `origin/main`。本次仅将两项修复部署至 `/usr/local/sbin/raytonebot-install-engine`；应用包仍保持原 `3494456`、`dirty=true` 清单，未重新发布前端或其他应用代码。
- 线上 helper 的原哈希与修复前源码一致；固定安装计划也一致。持有安装锁后备份旧文件并原子替换，root 所有及 `0755` 权限保持；更新后以应用账号读取固定安装计划成功。
- VPS 上以应用账号运行安装器 11 项隔离回归通过（模拟进程／权限、临时目录）；三个服务保持 active 且 PID 未变，健康检查 activeRuns/activeInstalls 均为 0。4 个私密文件、安装计划、sudoers、应用清单及三种 CLI 入口未变；没有重装 CLI、调用模型或清理成功备份／旧版本。
- 新 helper SHA-256：`bf27613147e7ed42a10fa8ded13e5e432b0084e76ac7267eacb17b1e6831994b`；旧 helper：`4871d67bc69ad9b13e9bfcc951e36948a6ec42b2bb84cc84314e1c8e6a2d0337`。
- 旧文件及远端验证记录保存在 root 私有目录 `/root/raytone-installer-fc34110-GqvYVNT4/`，回退源为 `previous-engine-installer.py`。需要回退时先确认无运行／安装任务并持有原安装锁，再以 root 原子恢复 helper 并复查权限、安装计划读取与健康；未在线上故意触发故障或演练回退。
