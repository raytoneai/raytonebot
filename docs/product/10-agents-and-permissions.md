# 10 Agent 角色、引擎与权限

## 可选 DeepSeek Harness

点击 Logo → 创建 Bot → 引擎选择 **DeepSeek Harness**。名字/头像由已有 Bot 配置保存；不会自动新增第四个内置 Bot。使用该 Bot 选定的模型服务，支持设置中的 OpenAI-compatible 与 Anthropic 服务（包括自定义地址和手填模型），不读取 DSH 桌面客户端登录，不改变其他 Bot 的模型。

安装 `npm install -g @deepseek-ai/dsh@0.2.1-rc.2`，用 `dsh --version` 核对；非 PATH 安装可通过 `RAYTONEBOT_DSH_BIN` 指定实际入口。Linux 隔离部署应由可信部署层安装到 Agent 可读但不可写的路径，并将该入口加入服务 PATH 或通过主机私有环境设置变量；验证隔离契约后还需显式设置 `RAYTONEBOT_DSH_ISOLATED=1`，未设置时隔离模式拒绝启动 DSH。本机模式不需要该开关；安装 Bot 本身不会安装引擎。新入口、审批、思考/文本、工具、产物、停止和历史沿现有界面。本机会话保存在数据目录 `dsh/<conversationId>/sessions/`，Linux 隔离会话保存在 Agent HOME 的 `.raytone-dsh/`；换进程后续接原 id，丢失则报错。

所有 native/host 工具都先经过 RaytoneBot 的审批规则，拒绝不执行；停止先通知 DSH 取消，让长命令及子进程收尾。个人 `~/.dsh` 列为凭据私有路径。首版文本在模型提交后显示；暂不开放原生历史分支、PTC、自主子 Agent 和后台任务。Linux 隔离运行要求部署满足 [运行契约](06-deployment-runbook.md) 并安装固定版本，实际部署状态按各平台验收；Docker 尚未验证。细节见 ADR-050 与 [本地验收记录](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/review-evidence/2026-10-19-dsh/README.md)。

下文描述仓库行为；末尾保留带日期的历史验证记录。各环境的实际部署与验收范围见 [现行部署运维](06-deployment-runbook.md) 与 [历史验收](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/product/08-acceptance.md)。

## 三个预置角色

初始名字：助手 = **Raer**，规划 = **Tonny**，实施 = **Bob**（代码里的角色 id 为 `assistant` / `planner` / `builder`）。用户可改名、改头像或创建 Bot；稳定 Bot ID 与不可变引擎角色决定身份和权限，显示名字不承担路由身份。服务端数据目录的 `bots.json` 是网页、IM、例行任务和群编排的共同配置源（ADR-048/049），浏览器旧配置只用于迁移。引擎图标在 `src/components/shell/HarnessMark.tsx`，见 [来源与许可](../harness-icons.md)。

| 角色 | 引擎 | 用途与限制 | 模型来源 |
| --- | --- | --- | --- |
| 助手（默认） | Pi，进程内 SDK | 日常任务 | 设置里的模型服务 |
| 规划 | Claude Code CLI | 读代码、出计划；禁用 Edit 类工具，Write 仅允许已配置的共享目录 | 配置的 Anthropic 兼容服务或本机 Claude 登录 |
| 实施 | Codex CLI | 改代码、跑命令 | 配置的 Responses 服务或本机 Codex 登录 |

- Bot 在侧栏切换；点击可开始与它的新对话，打开历史会恢复所属 Bot。上下文存在各引擎自己的会话里，不跨引擎继承。当前选择和 CLI 模型来源偏好保存在浏览器 `raytonebot.agentSettings`，不代替服务端 Bot 配置。
- 点击侧栏 Logo 创建 Bot，右键 Bot 头像编辑名字、外观、职责、性格与长期要求，也可选择该 Bot 的模型、MCP 服务与文本 Skills；聊天顶栏的 ＋ 邀请成员加入原对话，支持同一引擎的多个 Bot。设置包括模型服务、权限、IM 频道、例行任务、MCP/文本 Skills、记忆、Vault、模型用量、开发者模式（RSL）、外观和关于；依赖主机的分区在无对应状态时隐藏。
- 对话列表每行带角色小头像；输入框占位为「给<角色>发消息…」。
- 输入框不再显示模型选择（`composer.modelSwitcher: false`）；模型在设置的「模型服务」里配置。Bot 的可选模型覆盖优先于轮次入口传入的 provider/model；未配置覆盖时保持原选择。Pi 自定义模型可在原 Provider 卡设置上下文/输出上限、text/image 与 reasoning 能力，未填写使用原默认。
- 顶栏显示实际 Bot 模型；设置了覆盖的 Claude/Codex 固定使用模型服务，需在 Bot 编辑器清除覆盖才能切到本机登录。启用可选 Composer 模型菜单时，有覆盖就修改此 Bot，无覆盖才修改全局默认。停用服务保留配置和凭据，但主机拒绝继续执行；不会自动换到其他模型。
- Claude Code 与 DSH 的原生 DeepSeek 路径仅将官方 DeepSeek 根地址或 `/v1` 转换为官方 Anthropic 地址。DSH 对其他服务复用固定版本自带的 `llm-pi-ai` 协议适配器；每轮通过 ACP 明确选择当前模型，包括恢复历史会话。自定义 OpenAI-compatible 地址不按名称推断 Anthropic 接口；Claude Code 仍需明确配置 Anthropic 协议。密钥只送到其绑定地址。
- 引擎角色定义在 `src/pi/harnessCatalog.ts`；Bot 显示配置在 `src/runtime/botProfiles.ts`。创建普通 Bot 复用已有引擎角色，不需要修改 `AGENT_PRESETS` 或增加内置角色。

## Bot 配置与上下文范围（ADR-055）

服务端 `bots.json` 保存 Bot 人设、模型覆盖和能力分配，网页、IM、例行任务和群聊都从主机读取。职责/性格/长期要求进入 `rolePrompt.ts`，可覆盖共享角色的默认表达偏好，不能授予工具或访问权限；用户当前请求优先。同一引擎的两个 Bot 可有不同指令和工具清单，但仍使用该角色的工作目录与基础权限，不是两个独立系统用户、文件沙箱或浏览器 profile。

- **MCP 与 Skills**：未配置 `mcpServerIds` 的旧 Bot 仍可使用全部已启用 MCP，`[]` 明确不分配。MCP 实际调用复核启用状态与当前 Bot 分配；分配不代替 connector 审批，也不信任服务自报的只读标记。主机文本 Skills 在 Settings 原 MCP 分区管理，`skillIds` 缺省为空；模型先读索引，再按需 `read_skill`，未分配、已关闭或删除的正文不可读。文本指引不授权动作、不自动执行脚本；Pi 本机原有非扩展资源发现与云端禁用策略另按下文执行。
- **记忆**：Settings Memory 管理 global、指定 Bot 或指定群的记忆；缺省旧记录仍为 global。Agent 只看到全局、自己 Bot 与当前父群的条目，不能指定别的 owner ID。`remember` 默认单聊存当前 Bot、群聊存当前群，`forget` 只能删除当前可见条目；两者仍按 connector 询问。只读 `recall_memories` 按最近修改优先分页读取，覆盖自动提示没放下的旧条目；用 `nextCursor` 继续，数据或查询/范围变化后须从第一页重新读取。关闭记忆后既有工具也不可继续操作。
- **记忆纠正与来源**：明确替换用 `remember({text,replaceId,expectedText,evidence?})` 校验旧文本并原位更新，保留身份和范围，不先删后建；不附新证据会清除旧证据。可选来源 URL/核验日期是提交者记录，不代表主机抓取核验，也不自动检测所有语义冲突。成功压缩或重置原生上下文后，下一次用户轮次重新补发最新记忆；不保证同一轮压缩续跑已补全。[记忆审计与项目交接 Skills](../task-skills/README.md) 需另行安装分配；[记忆导出与恢复](06-deployment-runbook.md#backup-and-restore) 是主机运维命令，不是 Agent 工具或自动备份。
- **旧聊天**：`search_chat_history`/`read_chat_history` 默认只读当前可见会话的公共用户/助手文本；跨会话须由用户在 Composer 引用，授权随已提交轮次保留并继承到分支。工具参数不能自行扩大范围。群成员和委派读取父群，不开放内部子会话；不回读思考、工具原始内容、Vault 等专用秘密输入或原生会话文件。搜索/读取受命中数、窗口和输出长度限制，缺失或越权明确报错。
- **模型用量**：Settings Usage 只展示主机网关确认的 token、耗时、状态与覆盖完整度。HTTP 直连、本机登录等未观察路径可显示未知，缺失不当作零；没有价格与账单估算。详情接口只返回有界元数据，不返回对话或凭据。
- **一层委派**：群主持可向已加入的其他 Bot 委派独立只读任务，每请求/群活动任务最多四项；子任务无命令、写入、浏览器、外部 MCP 或再次委派权限。群内保留 2000 字符摘要，主持通过 `group_tasks` 的 taskId/offset 分页读完整公共答案；取消后的迟到输出不再可用，重启中的任务标为待核对，不自动重放。群重置同时重置成员及委派原生会话，不能只清父聊天。

主机工具对记录范围和能力的限制由代码执行，但不能阻止同 UID 的本机进程或共用 Agent UID 绕过工具直接读可访问文件。要区分产品级 Bot 身份与下面的主机/Agent 硬隔离；此轮没有新增每 Bot 文件系统、进程或网络隔离。

## 可选任务复盘与经验复用（RSL，ADR-056）

设置 →「开发者模式」分别控制后台复盘和批准经验复用，默认都关闭。启用后，主机只从已可靠结束的普通单聊中选择复杂任务或明确纠正，空闲时向原任务模型发送一次无工具的分析请求；前台任务到来会取消后台分析。它会增加模型调用，默认每天最多 5 次，可设为 1–20 次，按 UTC 日切；token 记录可能不完整，不是费用账单。

候选经验必须人工批准，复用还需开启相应开关，并限定同 Bot、同引擎的相关任务。经验存在独立的 `learning/state.json`，不改引擎、代码、人设或用户记忆，也不授予工具权限；关闭或删除不能撤回已经进入原生会话的内容，需要干净上下文时新建对话。队列不跨重启保留，不补跑；真实效果尚未证明。完整预算、范围和验收见 [ADR-056](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/product/07-decisions.md#adr-056rsl-使用受限后台提议与人工批准经验2026-10-29)。

## Observer（ADR-059，本机实现）

[Observer 方案](13-observer.md) 增加仅开发者可见的系统 Bot，整仓与跨 Bot 只读查询由主机能力检查约束；普通 Bot 不因改名、引用 ID 或处于 auto 模式取得该身份。L1 保持无工具统计解释，L2 使用独立受控查询工具，现有 RSL 的无工具复盘及同 Bot/同引擎复用范围保留。

开发者显隐、后台观察与经验复用分别控制，默认关闭；主机检查列表、详情、搜索、流和产物的读取范围。采纳建议不授权写入或部署，批准经验不授权工具。控制面用户会话与 Agent 能力已分离：普通用户凭据不进入 Agent，开发者读写另验范围，撤销会取消手动诊断及私有流；源删除先落标记再清理派生数据。后台按独立授权继续，经验复用仍经 RSL 的单独开关及人工批准。本机同 UID 限制不因新开关消失；云平台的新版本均未验，L2 保持关闭。范围与证据见 [T6.11](03-roadmap.md#t611)。

## 工作区：各自目录 + 共享目录

设置 `RAYTONEBOT_WORKSPACE_ROOT` 后（云端为 `/home/user/workspace`），由 `src/pi/workspaceLayout.ts` 创建：

| 路径 | 用途 |
| --- | --- |
| `agents/assistant/`、`agents/planner/`、`agents/builder/`、`agents/dsh/` | 各角色的工作目录（cwd），含人设 `SOUL.md`。不再生成 `AGENTS.md`：未改过的旧版启动时删除，用户改过的保留 |
| `shared/` | 所有角色可读写的协作目录：`plans/`、`handoffs/<from>-to-<to>.md`、`artifacts/`，含 `README.md`、`USER.md` |

- 工作区布局经角色提示词传给引擎（Codex `developerInstructions`、Claude `--append-system-prompt`、Pi `appendSystemPrompt`，DSH 使用受控 profile）。用户文件列表不显示根目录的 `SOUL.md` 与共享目录根的 `USER.md`/`README.md`（同点文件一样隐藏）；Agent 仍可读写，按路径仍可打开/下载。云端 Pi 禁止 bot 身份自动读取工作区资源，工作区布局由固定代码生成的说明传入，需要其他说明时通过受限 read 工具读取。本机 Pi 保留自动读取。Claude Code 在 `--safe-mode` 下不读，改由 `--append-system-prompt` 告知同样内容。Claude 用 `--add-dir`，Codex 通过逐项文件/命令审批访问共享目录。
- 规划角色只能把文件写进共享目录（其他位置的 Write 直接拒绝，Edit 类工具禁用）。
- 工作区与应用目录分离后，应用代码自动成为受保护路径；每个角色目录与共享目录里的 `.claude/.codex/.agents`、`.git/hooks`、`.mcp.json`、`.npmrc`、`SOUL.md`、`USER.md`，以及 Agent HOME 的 shell 启动文件与 `.npmrc` 也受保护。受保护只管修改，读取不询问。
- 未设置时（本机开发）所有角色共用一个目录，行为与之前一致。

## 引擎接入方式

```
Claude Code / Codex 的 JSON 输出
  → src/pi/cliStreams.ts   翻译成 Pi 的会话事件（纯函数，有真实输出录制的测试）
  → harness/adapters/piAdapter.ts   与 Pi 共用同一个事件适配器
  → AgentUX 事件 → 现有组件
```

Pi、Claude Code、Codex 和可选 DSH 走同一条事件渲染链路。Claude/Codex 进程管理在 `src/pi/cliHarness.ts`，DSH ACP 接入在 `dshHarness.ts` / `dshProtocol.ts`，控制器统一由 `piHost.ts` 分流。

| 项 | Claude Code | Codex CLI |
| --- | --- | --- |
| 启动 | `claude -p --output-format stream-json --include-partial-messages --input-format stream-json --permission-prompt-tool stdio --safe-mode --strict-mcp-config --permission-mode manual --settings {ask:[Bash,Edit,Write…]}` | `codex app-server --stdio`，`initialize → thread/start或resume → turn/start` |
| 逐步审批 | 有：`can_use_tool` 控制请求在执行前到达，由 RaytoneBot 审批闸门回答 | 有：`commandExecution/requestApproval` 与 `fileChange/requestApproval`，仅授权当前动作；未知权限类型拒绝 |
| 多轮续接 | `--resume <session_id>` | `thread/resume` 保留原 native thread id |
| 会话丢失 | 明确报错；不另建会话、不自动重发 | 同左 |
| 停止 | 进程组 SIGTERM，1.5 s 后 SIGKILL（`src/pi/runtime/process.ts`） | 同左 |
| 本机配置隔离 | `--safe-mode`；模型服务模式下 `--setting-sources ""` | 每轮临时 HOME/CODEX_HOME，不加载用户 config；只链接原生 sessions；本机登录模式单独复制 auth.json，云端禁用登录模式 |

可执行文件可用 `RAYTONEBOT_CLAUDE_BIN` / `RAYTONEBOT_CODEX_BIN` 指定。`GET /state` 返回 `harnesses`，原侧栏等入口对 `available=false` 显示「不可用」；程序缺失、版本不匹配或部署配置未就绪均可能导致该状态，不能据此断言「未安装」。

设置中的「Agent 环境」提供现有引擎的基础环境检查、手动重查，以及部署能力已配置时的显式官方安装/重装；区分版本、程序和隔离条件问题。安装使用主机固定兼容版本，要求控制会话及空闲环境，包代码以独立安装账号执行，不能接收任意命令或获得主机密钥；不自动安装、登录、更改模型或隔离权限。后续实际 Agent 共用引擎目录、固定探针、特有前置条件及通用安装任务契约，详见[架构与扩展入口](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/product/02-architecture.md#agent-环境检查2026-11-03)。

代码来源：启动参数与 Claude stdio 审批协议参照 TelegramAgent（`backend/src/claudeCodeRuntime.ts`、`codexCliRuntime.ts`），`process.ts` 原样复制；Claude 环境变量加固清单参照 OpenAgentCore（MIT）。nightly openbot（非商业许可）只借鉴设计，未复制代码。

## 权限模型

权限分类在 `src/pi/permissionPolicy.ts`，闸门在 `src/pi/approvalGate.ts`，各引擎共用。下列 Linux 硬隔离说明适用于配置完成的 AgentSphere 环境；首期 AgentMatrix 部署没有独立 UID/网络隔离，不能直接继承隔离运行的保证。不要从“云端运行”推断具备 microVM 隔离。

| 工具调用类别 | 例子 | 请求权限 | 替我批准 | 全部允许 |
| --- | --- | --- | --- | --- |
| 禁止访问 | 读写 `~/.raytonebot`、`~/.ssh`、`~/.aws`、`~/.codex/auth.json`、`~/.claude*` 凭据；`env`/`printenv`/`/proc/*/environ` | **拒绝** | **拒绝** | **拒绝**（不弹询问，工具结果里告知原因） |
| 受保护 | **修改**（读取不询问）：工作区的 `.claude/.codex/.agents`、`.git/hooks`、`.mcp.json`、`.npmrc`；人设 `SOUL.md`/`USER.md`；Agent HOME 的 `.bashrc/.profile/.zshrc` 等与 `.npmrc`；应用自身代码（工作区分离时）。含会写入的 bash：重定向、`rm/mv/cp`、`sed -i`、`git checkout`、`npm install/build`、`sh -c` 等，相对路径同样识别 | 询问 | 询问 | **询问**（「始终允许」也不能覆盖） |
| 对外/高危（始终） | 各类 publish（npm/pnpm/yarn/bun/cargo/gem/twine/poetry）、`git reset --hard`、`git clean -f`、`rm -rf /`/`~`/`..`、关机、格式化、`crontab -r` | 询问 | 询问 | 直接执行 |
| 对外（仅本机） | `git push`、`git remote add/set-url`、`docker push/login`、`gh` 发布类、部署 CLI、`ssh/scp/rsync` 到远端、`curl` 上传。沙箱内 Agent 出站防火墙只放行模型代理与 npm/PyPI，且无相关凭据，归为修改工作区、失败后把错误交回 Agent | 询问 | 本机询问；沙箱直接执行 | 直接执行 |
| 修改工作区 | 普通 shell、edit、write、装依赖、联网下载 | 询问 | 直接执行 | 直接执行 |
| 只读 | read/grep/find/ls 等；读取应用自身代码、Agent 配置与人设文件 | 直接执行 | 直接执行 | 直接执行 |

- 默认模式：`RAYTONEBOT_SANDBOX=1`（云端沙箱）时为「替我批准」，本机为「请求权限」。主机通过 `/state` 的 `defaultPermissionMode` 告诉前端；用户手动选择后不再跟随。
- 登录 Vault（设置 → Vault，ADR-052）：`vault_request_use` 在主机内部通过现有提问卡逐次授权，三种模式均不跳过。只允许网页单聊、精确 HTTPS origin、当前页面与条目版本；120 秒过期，停止/导航/接管/条目变化失效。秘密通过设置或专用安全输入卡交给主机，可选保存默认关闭；普通问答与 browser_type 不收秘密；填充后用户接管提交。本机同 UID 仅供虚拟账号功能测试，云端隔离与真实登录尚未验收。
- Codex 原生策略固定为 `untrusted` + `read-only`，写动作进入现有审批闸门；安全只读命令可由 Codex 自动执行。`auto` / `allow-all` 由闸门对单次动作作决定，不改为整轮全权限。补丁的每个路径（含重命名目标）都检查，命令按实际 cwd 分类。
- 密钥隔离（`src/pi/runtime/childEnv.ts`）：子进程剥离继承的密钥、E2B 与访问凭据。配置模型服务的任务只拿 bot 模型代理的单轮 token，真实 key 不进入 Agent 环境；Codex 的工具环境进一步仅保留基础变量。云入口读取访问密码后即从进程环境删除。
- 工作区：`RAYTONEBOT_WORKSPACE` 设定 Agent 工作目录；与应用目录不同时，应用代码自动成为受保护路径。
- 「始终允许」按 Agent 记住（`~/.raytonebot/data/approvals.json`），同一 Agent 的新对话、重启后仍有效；不覆盖受保护与对外操作。设置 → 权限里可按 Agent 重置（`POST /approvals/clear`）。
- 进入审批回调的调用三个引擎均经策略拒绝；Codex 原生安全只读调用可以不经过回调。Linux 独立 UID 与文件权限承担硬边界，即使 shell 文本分类没有识别出读凭据行为也不能读 bot env；本机开发不具备这一保证。
- 并行：不同对话可同时运行（上限 3，沙箱 2C/4G）；同一对话同时只有一轮。每个对话一个审批闸门，模式、cwd、「始终允许」互不影响；停止、审批、断开连接只作用于本对话。侧栏 Agent 状态点按角色显示所有在跑的对话（含后台对话等待审批时的「等你确认」）。
- Pi 资源加载（`src/pi/piResources.ts`）：进程内会话不加载任何扩展，项目视为不受信任（忽略 cwd 下的 `.pi/settings.json`、其中的 packages 与 `.pi/extensions`）。沙箱还关闭 AGENTS、skills、prompts、themes 和 SYSTEM/APPEND 文件的自动发现，避免 Agent 把资源链接到 bot 凭据后，由高权限读取器将秘密带入上下文；本机保留这些非扩展资源。需读工作区说明时使用受限工具，不让 bot UID 代读。

### 群主持的一层只读委派

主持可调用 `delegate_task` 把独立的只读子任务交给已经加入群的其他成员；此工具按 connector 审批，已有只读讨论轮次不能调用它来扩大权限。任务落盘后立即返回 ID，主群可继续接收消息，每次请求最多四项、每群最多四项活动委派，实际执行仍受主机总并发三轮及原有时间/输出上限约束。

委派使用新的隐藏会话，宿主设置 `readOnly/delegated`，即使全部允许也不开放写入或命令。只保留受原策略控制的文件读取、网页搜索/读取、计划和已授权的历史/记忆/文本 Skill 读取；不提供外部 MCP、浏览器/Vault、频道、例行任务、记忆修改、用户提问或再次委派。能力由主机参数设置，子 Agent 的提示或工具参数不能解除限制。相同角色的工作区仍共享，不能把只读委派当作新的物理沙箱。

主持用 `group_tasks` 查询或取消；用户也可在原群发送 `/task <id> cancel`。主轮次成功结束保留后台任务，停止来源轮次取消其未完成委派，全局停止覆盖全部；迟到输出不恢复已取消任务。重启后 pending/running 转 needs_review，系统不重放，需核对后新建委派。结果通过原任务记录及独立的群结果轮次显示，不给结束的父轮追加第二个终态。部署及真实模型验证范围见 [历史验收](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/product/08-acceptance.md)。

### Linux 边界与剩余限制

- `setup_isolation.py` 建立 `raytone-agent` UID，加入 `user` 工作组；workspace 与 Agent home 使用 setgid 目录共享文件，上传文件 0660。应用 root 所有、不可改；`~/.raytonebot` 为 bot 所有且 0700。`sudo -u raytone-agent setpriv --no-new-privs` 启动工具，缺少已安装隔离配置时拒绝沙箱任务。
- Pi 的七个文件/命令工具使用相同 SDK 定义，但 execute 在独立 UID worker 内运行；模型循环及计划、提问、联网等主机工具留在 bot，实际可见工具总数随能力配置变化。CLI、Pi worker 原始 stdout 与事件输出都有大小上限。Linux 文件 API 逐级以目录 fd 和 `O_NOFOLLOW` 锚定操作，防止父路径替换指向凭据目录。
- bot 进程内的 gateway 只允许单轮固定 provider/model 路由，禁止转发重定向，token 结束撤销；默认 100 次请求、30 分钟执行预算（不含工具审批与普通问答等待）。云端只支持已配置的 HTTPS OpenAI-compatible / Anthropic 服务。本机的其他 Pi 协议、三引擎 HTTP 服务与 CLI 登录模式保持原路径，因此不声称有代理请求次数上限或真实 key 隔离。
- Agent UID 的 IPv4/IPv6 直连、DNS 与 bot HTTP 端口均被防火墙拒绝；仅 loopback gateway 开放。原生 ACL 另拒绝 Agent 遍历 `/run/dbus`、`/run/systemd`，避免借系统 DNS 服务联网；每次启动 Agent 检查 ACL，丢失即拒绝执行。包下载允许 `registry.npmjs.org`、`pypi.org`、`files.pythonhosted.org` 的 CONNECT，校验 TLS ClientHello SNI、公网 IP，拒绝 ECH 与不匹配握手。任意网页访问、其他下载源默认不可用，确有任务需求时再显式扩域。
- 联网工具（ADR-034）：三个引擎都有 `web_search`（Tavily）和 `web_fetch`，由 bot 进程执行，Agent UID 的防火墙不变。读取只到公网地址（连接时检查、跳转重检），只回文本；归为只读，不经审批。`TAVILY_API_KEY` 只在 bot 环境。Claude Code 自带 WebSearch/WebFetch、Codex 自带 web_search 均关闭。
- 浏览器（ADR-040，含后续有界面模式）：默认使用 Chromium headless shell；AgentSphere 部署可选完整 Chromium + Xvfb（`--headed-browser`），模式在重部署时保留，两种模式都由独立的 `raytone-browser` UID 运行，只能连 bot 的出站代理（127.0.0.1:5191，只到公网 80/443）并在 CDP 端口 5192 回包；配置与下载目录 0700。浏览器工具的审批由 bot 的页面快照判定：读取不问；普通点击/输入/GET 搜索为 `mutating`；用户接管登录过的站点上的写操作为 `connector`，「总是允许」按站点记忆；发送/支付/购买/删除/同意/cookie 横幅、POST 提交、快照不认识的元素为 `outward`；向密码、验证码、卡号字段输入为 `secret`（worker 执行时再检查一次）。下载经大小与文件头检查后写入 Agent 工作区 `downloads/`，可执行文件不保留。
- 白名单代理不解密 TLS，不是 DLP：不能保证阻止白名单站点上传或站点支持的 HTTP Host 域名前置。三个角色和并行任务仍共享 Agent UID，可以访问彼此的工作区与临时 token；当前范围是单用户 bot 与 Agent 的隔离，不是多租户或逐任务隔离。
- macOS 开发不创建系统用户或防火墙，不具备以上硬边界。生产实例未更新之前仍保留旧架构风险。新 UID/原生会话目录已在两个独立 Linux 测试实例间完成恢复演练，三个引擎续接通过；具体范围见 [历史验收](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/product/08-acceptance.md) G 组。

## 验证记录（2026-10-03，本机）

| 场景 | 结果 |
| --- | --- |
| 助手（Pi）+ DeepSeek，界面发起 | 通过：工具调用 + 中文回答，头像与角色名正确 |
| 规划（Claude Code）+ DeepSeek，请求权限 | 通过：Bash 每次执行前等待批准；批准执行、拒绝不执行；只读工具直接运行；并行工具调用正确 |
| 规划（Claude Code）+ 本机登录，多轮续接 | 通过：第二轮记得第一轮内容 |
| 实施（Codex），请求权限 | 通过：先弹写入授权；批准后执行，拒绝后整轮取消且不启动 Codex |
| 替我批准 | 通过：`pwd` 直接执行，`ls ~/.ssh` 被拦截 |
| 本机，工作区布局 | 通过：Codex 在 `shared/handoffs/` 写交接文件，Pi 读出内容 |
| 云端（2026-10-03） | 通过：Pi + DeepSeek 在自己目录工作并写交接；Claude Code + DeepSeek 读交接、把计划写进 `shared/plans/`；规划角色写自己目录被拒绝；浏览器验收聊天与设置页。Codex 未登录，返回 401 及登录提示 |

### DeepSeek 思考档位（2026-10-12）

当前官方端点 `api.deepseek.com` 的 `deepseek-flash` / `deepseek-v4-pro`：输入框「极速 / 中等 / 专家」对应主机 `thinkingLevel: low / medium / high`，模型网关在每轮租约内统一映射为 DeepSeek `low / high / max`。Pi 的 Chat Completions 请求使用 `thinking: {type: enabled}` + `reasoning_effort`；Claude Code 的 Anthropic 请求使用同一开关 + `output_config.effort`；Codex 的 Responses 请求使用 `reasoning.effort`。用户选择覆盖 CLI 默认参数，`count_tokens` 请求不注入思考设置。极速保留轻量思考，不等于关闭。

Pi 为这些模型登记 reasoning 能力，并在换成 loopback 租约时保留原始端点的能力识别。其他模型、第三方代理、CLI 本机登录和未指定档位的请求保持原行为；不根据模型名猜测代理能力。官方参数：[Thinking Mode](https://api-docs.deepseek.com/guides/thinking_mode/)。
