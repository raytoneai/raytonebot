# 06 AgentSphere 部署运维手册

> AgentMatrix 承载路径见 [../agentmatrix-deployment.md](../agentmatrix-deployment.md)（首次实施分支为 `am-hosting`，脚本现已在 `main`）：
> `npm run am:deploy` 用 SDK 0.11.0 创建 Workspace/Environment/Session，并在机器内执行
> `scripts/agentmatrix/bootstrap.sh`。下文仍是 AgentSphere 生产栈的操作手册。

平台：AgentSphere 生产栈（E2B fork，Firecracker microVM，单台 OVH 裸金属，无故障自愈）。原始使用指南：本机 `~/Desktop/agentsphere-sandbox-quickstart.md`。首次部署记录：[../agentsphere-deployment.md](../agentsphere-deployment.md)。

## Observer 与控制面迁移（2026-11-02，本机实现）

此次没有更新远端实例。新版本私有 HTTP API 要求用户控制会话；原 Basic/handoff 云入口验证后，页面显式交换短期 HttpOnly 会话，写请求另带内存 CSRF。开发者权限需在原设置页单独授予。部署脚本的 state 探针复用已有云入口认证并交换一次控制会话，不保留匿名写兼容。health 运维探针保持已有云入口保护。不要把浏览器控制凭据放进 Agent、环境变量或诊断日志。

本机 `npm run dev` 的交互终端直接打开一次性授权页面，`a`/`o` + Enter 可重新打开；地址 fragment 交换后立即移除，不打印入口密钥。非交互启动不发放入口。本机同 UID 不是物理隔离边界。

发布包增加跟踪的 `docs/`、`AGENTS.md`、`README.md` 和 `tsconfig.control.json`，`OBSERVER-BUILD.json` 按实际归档字节记录逐文件哈希、清单哈希、commit/dirty/buildId；自身不参与哈希。远端无需 `.git`。包校验失败不允许取证，回滚必须同时还原代码、dist 和清单，不能只替换前端。

普通备份仅纳入 `<dataDir>/observer/state.json` 与 `manifests/<hash>.json`，包含报告、版本依赖和删除标记；排除原始模型上下文、临时文件及同级控制面凭据。恢复后目录/文件为 0700/0600，后台关闭，未完成运行标中断，不补跑队列。备份前仍须停止写入；旧离线备份和模型服务留存不代表已擦除。

L1/L2、后台与 RSL 默认关闭，Observer 模型须显式选择。本轮 sandbox/VPS 的新版本 UID、网络、取消、更新回滚及恢复均未实测；所有云环境 L2 由主机保持关闭，既有 `ISOLATION_READY` 变量不自动放行。平台验证清单见 [OB-09](08-acceptance.md#obs-09)，本机证据见 [验收记录](../../output/observer-2026-11-02/README.md)。

L2 的实际开放条件是 `!sandboxed && !process.env.RAYTONEBOT_PUBLIC_ORIGIN`，见 [HTTP host](../../src/pi/piHttpHost.ts)。因此只要 `RAYTONEBOT_PUBLIC_ORIGIN` 为非空值，VPS 上即使未设 sandbox 模式也会禁用 L2；授予 developer 权限或设置 `ISOLATION_READY` 不会覆盖该限制。该变量同时供云入口的公开地址、Host/Origin 和认证校验使用，应保留正确配置。L2 的逐平台开放需另行完成权限与部署验收，不能通过删除云入口配置来启用。

## 必须记住的平台事实

| 事实 | 后果 |
| --- | --- |
| **只能用 E2B SDK 1.x**（实测 Python `e2b==1.11.1`；Node `e2b@^1`）；2.x 报 `404: method not allowed` | 部署脚本锁定 1.x |
| 必须设 `E2B_DOMAIN=agentsphere.run`，否则 SDK 连官方 e2b.dev | 脚本启动时断言 |
| 不能用 e2b CLI 登录 | 只用 SDK 脚本 |
| 到 timeout 时：自动暂停实例被暂停，普通实例被回收；`set_timeout(n)` 从调用时起算，但不超过本次启动/恢复后的 50 h（超出时返回成功而不生效） | 用 `sandbox.py create` 建自动暂停实例；窗口用尽前暂停再带 timeout 恢复以重算（见 09） |
| 单机、`SANDBOX_RECOVERY_ENABLED=false` | 沙箱随时可能消失；数据必须定期拉回本机 |
| 公网端口地址 `https://<port>-<sandboxId>.agentsphere.run` | 应用 `RAYTONEBOT_PUBLIC_ORIGIN` 与之一致 |
| 模板 `agentmatrix-v1`：2C/4G、Linux x86_64、Node 24 | 无需在沙箱装 Node |

## 凭据放哪里

| 凭据 | 位置 | 禁止 |
| --- | --- | --- |
| `E2B_API_KEY`（团队 key，可创建任意沙箱） | 本机 shell 环境，或受信任的沙箱外登录服务私有环境 | 写进仓库、沙箱、前端、文档 |
| 访问密码（Basic Auth，用户名 `raytonebot`） | 所选 `--state-dir` 内的 `access.json`（默认 `.agentsphere/`）；沙箱内 600 权限 env 文件 | 写进仓库或文档 |
| 模型 API key | 沙箱 `~/.raytonebot/env`（M1 起）；或设置页保存到 `~/.raytonebot/data.provider-secrets/`（加密、0700/0600） | 写进 `exported-project.ts` 或 bundle |

`.gitignore` 已排除 `.agentsphere/`、`.env*`、`backups/`。

### 临时密码测试入口

独立测试使用新的 `--state-dir` 和新的沙箱，不复用正式实例的数据。该目录的私有 `access.json` 除 24 位以上随机 `password` 外，设置 `passwordLogin: true` 和 32 字节随机 hex `handoffSecret`；部署脚本据此启用 `RAYTONEBOT_PASSWORD_LOGIN=1`。未显式启用的实例保持原认证方式。

访问页面显示密码表单，`POST /__raytone/login` 只接受同源表单、限制正文 4 KiB 和每实例每分钟 30 次尝试。登录复用原签名 HttpOnly / Secure / SameSite 会话，并通过原入口片段显式触发普通用户控制会话交换；静态资源与 API 同样受保护，CSRF 校验不变。Basic Auth 仍供运维检查。此入口不需要 Cloudflare Access，也不是多用户账户系统：持有同一密码的测试者共享该测试实例的数据和权限。

可用 `sandbox.py --state-dir <测试目录> create --timeout 172800` 创建 48 小时窗口，再按下述部署命令发布。到期暂停，访问不会自动唤醒；提前结束用同目录的 `pause`。模型配置和凭据是否复制须按本次授权处理，默认不迁移正式历史、工作区或 Vault。实例地址及访问密码仅保存在私有状态目录，不写入文档。

## 欢迎/管理服务（control，ADR-041）

在一台常驻主机上，从仓库根目录运行（需要 `npm ci`、`e2b<2` 的 Python venv，以及 git）：

```bash
E2B_API_KEY=... CONTROL_PUBLIC_ORIGIN=https://raytone.example.com CONTROL_HOST=127.0.0.1 \
  node control/server.ts        # 默认端口 5199，数据在 ~/.raytone-control（CONTROL_DATA_DIR）
node control/server.ts import --owner <用户 id>   # 把 .agentsphere/ 里现有的实例交给某个用户；启动时会重新部署一次，写入交接密钥
```

- 前面要放 HTTPS 反向代理。`CONTROL_PUBLIC_ORIGIN` 必须是用户实际访问的地址，POST 的同源校验和 bot 401 页面上「回到欢迎页」的链接都依赖它。
- `CONTROL_DEV_USER=<id>` 会跳过登录（原型阶段），这时服务只能监听回环地址。
- 模型 key 有两种来法：control 进程环境里有就用它；没有就保留沙箱里原有的值（与直接执行 `deploy.py` 相同）。
- 备份在 `bots/<id>/backups/`，保留最近 7 份。恢复仍然手动执行：`sandbox.py --state-dir bots/<id> restore FILE`，然后再部署一次。
- 交接密钥丢失或 control 数据目录丢失时，bot 只剩 Basic Auth 可用；重新 import 并部署即可恢复。

## 实例定位

- 本机 `.agentsphere/deployment.json` 记录 sandboxId、到期时间、PID / supervisorPid；`.agentsphere/verification.json` 记录最近检查结果。两个文件都是本机记录，不代表此刻在线。
- 选择对应的 `--state-dir` 后运行 `sandbox.py status` 查询实际状态（命令见下文）；公网地址按上表由端口与 sandboxId 组成，暂停后的恢复见下文。
- 历史实例与部署结果保留在进度和验收日志中，不再把固定 URL 当作当前入口。AgentMatrix 使用独立的 `.agentmatrix/deployment.json` 与 `npm run am:status`。

2026-10-30 已认领实例的本机权威状态位于 `.agentsphere/control-dev/bots/bd8639aea7f/`；本次 backup/deploy 使用该 `--state-dir`，保留访问密码和交接身份。仓库根 `.agentsphere/deployment.json` 是较早记录，不用它覆盖 control 的访问状态。最新应用与真实模型检查见[本次记录](../../output/local-sandbox-2026-10-30/README.md)；实际运行状态仍须查询。

## 持久化（2026-10-03 实测）

| 选项 | 结果 |
| --- | --- |
| 超时自动暂停：创建时传 `{"autoPause": true, "autoResume": {"enabled": true}}` | ✅ 生命周期变为 `onTimeout: pause`；**只能在创建时设置**，已有沙箱无法修改（PATCH/PUT 均 404） |
| 暂停 `POST /sandboxes/{id}/pause` / 恢复 `POST /sandboxes/{id}/resume` | ✅ 整机内存快照：进程 PID、tmpfs、文件、端口都保留，恢复约 1.2 s，URL 不变 |
| 访问 URL 自动唤醒 | ❌ 暂停时公网 URL 返回 502，SDK `connect` 也失败；需调用 resume |
| 单次 timeout 上限 | 50 小时（`Timeout cannot be greater than 50 hours`） |
| 暂停后保留期限 | 未知（平台未说明；单机、无故障自愈），所以仍需定期 `backup` |

应用层：对话（`~/.raytonebot/data/conversations/*.json`）、Pi 模型上下文（`data/pi-sessions/<对话>/`）、Claude/Codex 会话 id 都落盘，重启或重新部署后侧栏、记录和上下文都恢复（本机与云端均验证）。

先选定实例状态目录。以下使用上节记录的已认领实例；操作其他实例时改为其目录，创建新实例时使用独立的新目录。函数可在 bash 或 zsh 中调用，避免把 Python 路径和参数拼成一个字符串。

```bash
RAYTONE_STATE_DIR=".agentsphere/control-dev/bots/bd8639aea7f"
raytone_sandbox() {
  "$HOME/.venvs/agentsphere/bin/python" scripts/agentsphere/sandbox.py --state-dir "$RAYTONE_STATE_DIR" "$@"
}
raytone_sandbox status
raytone_sandbox status --logs 30
```

其余操作按需单独执行：

| 命令 | 用途 |
| --- | --- |
| `raytone_sandbox create` | 在独立状态目录新建自动暂停沙箱（默认 50 h），然后部署 |
| `raytone_sandbox wake` / `raytone_sandbox pause` / `raytone_sandbox renew 86400` | 恢复、暂停或续期 |
| `raytone_sandbox backup` | 空闲时备份对话、原生会话、工作区及已保存的交付版本；不含 env、Provider/Vault 密钥 |
| `raytone_sandbox backup --scheduled` | 外部定时入口；暂停、忙碌或重复触发时跳过，不自动唤醒 |
| `raytone_sandbox restore FILE` | 用实际备份路径替换 FILE；恢复后以同一 `--state-dir` 运行 `deploy.py --skip-build` |

备份应在任务空闲时执行：严格读取、tar 失败及 gzip 校验会阻止损坏包被当作成功，但这不是跨文件事务快照。`data` 与 `workspace` 必须存在；CLI 原生目录可缺省，覆盖旧 `/home/user` 及隔离后的 `/home/raytone-agent` 下 `.claude/projects`、`.claude/tasks`、`.codex/sessions` 以及隔离 Agent HOME 下的 `.raytone-dsh`。Claude task id 对应的任务文件必须与 session 一起迁移；只恢复产品计划快照不能恢复原生任务状态。包不包含 env、CLI 登录凭据或整个 home。自定义 `CODEX_HOME` / `CLAUDE_CONFIG_DIR` 需另行迁移。

恢复后被替换的数据保留在 `/home/user/.rtb-restore-previous`（root 所有、0700，Agent 不可读；取回需 `sudo`），下一次恢复时覆盖。恢复先验证路径、链接与归档完整性并暂存，再停止 supervisor、cloud-preview 及其子进程，替换包内目录；替换失败回滚。独立 Claude/Codex 进程存在时拒绝恢复，需先停止。备份 worker 使用远端 `sudo -n` 读取不同 UID 的会话并停止写入进程，恢复按目录重设 bot/Agent 的 owner 和工作区共享 group。新实例恢复隔离后的包前，先部署以建立 Agent 系统用户。旧包不含 CLI 目录时保留目标中的这些目录；新旧原生会话目录都有非空内容时迁移拒绝覆盖，需人工决定保留哪份。需要远端 Python 支持 `tarfile.data_filter`（模板已实测支持）。新实例仍须单独配置模型 key/访问密码。2026-10-04 已把独立 UID 版 source 备份恢复到另一个测试实例，验证原生 session IDs、输出文件、bot/Agent 目录 owner 一致，三个引擎在新进程无工具续接旧口令全部通过；操作前两个实例的原始备份均已保留，生产实例未覆盖。

## 部署（2026-10-03 起用脚本）

```bash
export E2B_DOMAIN=agentsphere.run E2B_API_KEY=...      # 只在本机
export DEEPSEEK_API_KEY=...                            # 可选，写入沙箱 env 文件
"$HOME/.venvs/agentsphere/bin/python" scripts/agentsphere/deploy.py --state-dir "$RAYTONE_STATE_DIR"
```

`RAYTONE_STATE_DIR` 须先按上节设为目标实例目录。可选参数为 `--sandbox ID`、`--timeout 86400`、`--skip-build`，不要把语法说明的方括号作为实参复制。

隔离验收使用 `--sandbox <测试实例> --state-dir <独立目录>`；目录内放测试访问密码，部署结果也只写该目录，避免改动生产 `.agentsphere/deployment.json`。

脚本：本机构建 → 上传（不含 `node_modules`、`.agentsphere`、`.env*`）→ 停止旧 supervisor 与完整进程树 → 替换应用、锁文件变化时才 `npm ci` → 写 `~/.raytonebot/env`（600）并验证 Linux 隔离配置 → `setsid nohup` 启动 supervisor → 从公网 URL 自检（鉴权 401、外站 403、`/health`、`/state`、沙箱模式、工作区布局）→ 更新 `.agentsphere/deployment.json` 与 `verification.json`。隔离后的应用由 root 保护，部署先临时转回 bot 属主安装，完成后重新保护；任何 setup 失败都不启动应用。

沙箱目录：

```
/home/user/raytonebot/            应用（部署覆盖，受保护）
/home/user/.raytonebot/env        bot 凭据配置（受保护）
/home/user/.raytonebot/data/      对话、Pi 会话、设置与归档（受保护）
/home/user/.raytonebot/logs/     runtime.jsonl 与 supervisor.jsonl（元数据日志）
/home/user/workspace/agents/{assistant,planner,builder}/   各角色工作目录
/home/user/workspace/shared/      所有 Agent 共享的协作目录
/home/raytone-agent/              非特权 Agent HOME 与原生 CLI 会话
```

`agentmatrix-v1` 模板已自带 Claude Code（2.1.267）与 Codex CLI（0.154.0）。隔离后的云端 CLI 只使用模型服务与临时 token，不支持 CLI 本机登录；DeepSeek key 保留在 bot 进程，由网关代理请求。本机 macOS 开发仍可选择本机 CLI 登录。部署仅在缺少时安装原生 `ripgrep`、`fd-find`、`acl`，避免 Agent 从受限网络自行下载工具。模板的 fd 8.3.1 缺少 Pi 需要的 `--no-require-git`；能力检查未通过时，部署使用官方 [fd 10.3.0](https://github.com/sharkdp/fd/releases/tag/v10.3.0) 并核对固定 SHA-256，下载或校验失败即终止。Agent 的网络白名单不因此扩宽。

## 日常操作（手工版）

本机准备一次：

```bash
python3 -m venv ~/.venvs/agentsphere && ~/.venvs/agentsphere/bin/pip install 'e2b<2'
export E2B_DOMAIN=agentsphere.run
export E2B_API_KEY=...        # 从 quickstart 取，不要写入任何仓库文件
```

查看 / 续期 / 销毁：

```python
from e2b import Sandbox
sb = Sandbox.connect("<sandboxId>")
print(sb.get_info().end_at)
sb.set_timeout(3600)          # 从现在起约 1 小时
# sb.kill()                   # 销毁，未拉回的文件全部丢失 —— 先问人、先备份
```

## 脚本一览

放在 `scripts/agentsphere/`，Python + `e2b<2`，全部从环境变量读凭据，状态写 `.agentsphere/deployment.json`。

| 命令 | 状态 | 行为 |
| --- | --- | --- |
| `deploy.py [--sandbox ID] [--state-dir 目录] [--timeout 秒] [--skip-build]` | 已实现 | 见上文“部署”；发布包含已跟踪源码和构建产物，新文件需先 `git add`，仍须检查源码与 bundle 内是否硬编码密钥 |
| `sandbox.py create` | 已实现 | 新建自动暂停沙箱（默认 50 h） |
| `sandbox.py status [--logs 1..200]` | 已实现 | 平台状态、到期时间、认证后的 `/health`；可读最近 supervisor/runtime 元数据日志，暂停实例不连接也不唤醒 |
| `sandbox.py wake` / `pause` / `renew [秒]` | 已实现 | 恢复 / 暂停 / `set_timeout` |
| `sandbox.py backup [--scheduled]` | 已实现 | 对话、工作区、旧/新 Agent HOME 的原生会话拉回 `backups/<id>-<时间>.tgz`；定时模式加互斥锁并跳过暂停或忙碌实例，health 不可用时非零退出 |
| `sandbox.py restore <文件>` | 已实现 | 验证并暂存后停止旧进程、替换数据，失败回滚，之后运行 `deploy.py --skip-build` |
| `kill` | 未实现 | 先自动 `backup`，再销毁，需 `--yes` |

自检必须覆盖 [08](08-acceptance.md) 的 C 组：未登录 401、错误密码 401、跨站 403、登录后页面与资源 200、Pi state 200 且含七个文件/命令工具与 `update_plan`、空 prompt 400。提问、联网及其他主机工具按能力配置增加，不将总数固定为 7 或 8。

## 部署注意事项（来自实测）

- 后台用 `setsid nohup python3 scripts/supervisor.py` 脱离 SDK 命令会话，记录 supervisor PID；不要另起不受守护的 preview。停止/部署/恢复用归档 worker 的固定进程树检查，同时停 supervisor，避免旧进程又被自动拉起。
- Vite 的 Host 检查早于插件路由，云域名必须写进 `preview.allowedHosts`（`cloud-preview.mjs` 已处理）。
- 远程 `pkill -f`/`pgrep -f` 的模式会匹配执行它的 shell 自身，要写成 `[c]loud-preview` 形式。
- e2b SDK 在命令非零退出时直接抛异常，脚本需捕获后再判断。
- 沙箱 `/tmp` 里旧文件属主可能不同，上传包放到 `/home/user` 下并每次换名。
- 云入口代理会断开长时间无输出的响应；服务端在运行期间每 5 秒写一个空行心跳。
- 云入口要求 `RAYTONEBOT_PUBLIC_ORIGIN`（裸 HTTPS origin）和 `RAYTONEBOT_PASSWORD`（≥24 字符）；缺任一拒绝启动。
- Codex 内置浏览器与受控 Chrome 访问该域名曾报 `ERR_BLOCKED_BY_CLIENT`；视觉验收改用本机普通浏览器手动打开。不要为绕过它关闭鉴权。

## 续期策略（已定：自动暂停 + 按需唤醒）

沙箱每次运行最多 50 小时，到期自动暂停而不销毁；打开前若 URL 返回 502，先执行 `sandbox.py wake`。长任务前可 `renew`。2026-10-04 已确定由外部负责注册/登录的 bot web server 承担唤醒入口；它在认证后调用现有 `sandbox.py wake`。本项目不新增账号服务，也不在用户电脑启用 launchd/cron。沙箱外方案见根目录 `issue.md` #1。

早期备选（已不采用，保留作参考）：

1. **按需重建**：用时 `deploy --new`，用完 `backup` + `kill`。最省钱，每次约几分钟启动。
2. **本机定时续期**：本机 cron/launchd 每 30–50 分钟 `renew`。电脑关机后实例会过期——与“电脑关机仍在”的目标冲突。
3. **长 timeout**：平台接受 `set_timeout(86400)`（24 小时，2026-10-03 实测）；更长的上限未验证。部署时直接设长并定期 `backup`。

关掉浏览器后任务在云端继续跑（2026-10-03 起）；但沙箱暂停期间 Agent 不运行，单次运行窗口最长 50 小时，长任务前先 `renew`；`renew` 延不过启动/恢复后 50 h，接近时改用暂停后带 timeout 恢复（见 [09](09-lessons.md)）。

### 显式交付版本的备份（2026-11-01）

`backup_data.py` 将可选目录 `/home/user/.raytonebot/data.artifact-versions/` 与普通 data/workspace 一起归档。版本元数据和字节必须一起恢复；恢复时拒绝该目录内的链接，并重设目录 0700、文件 0600。旧备份不含该目录仍可恢复，但不能据此补回过去未保存的交付版本。Provider 密钥和 Vault 仍不在普通备份中。本次仅本机归档/恢复测试，不代表线上已部署或跨实例验证完成。

## 守护、日志与外部备份定时器

`scripts/supervisor.py` 仅用 Python 标准库：Node 意外退出后 1 秒重启，5 分钟内最多重启 3 次，超限退出并记 `restart_limit`，等排查后重新部署。正常停止不重启。Linux child-subreaper 在 Node 崩溃时收回并停止遗留的独立 CLI 进程组，避免新旧任务同时写文件；清理失败就停止重启。守护进程本身故障或沙箱暂停不会由它自愈，外部 `status`/health 负责发现。

`supervisor.jsonl` 仅记启动、退出、重试、清理结果与 PID/退出码，2 MiB 后保留一份轮转日志。子进程原始 stdout/stderr 不落盘；`runtime.jsonl` 由应用记录脱敏运行元数据，不写 prompt、工具参数、模型 key 或访问密码。需要启动期栈信息时，在受信任终端前台运行现有 cloud-preview；不要把整个进程环境或模型响应复制到日志。

外部 web server 的已有定时器可定时调用下面命令；当前只提供入口，**未注册或启用任何系统定时器**。运行身份需拥有项目状态 `.agentsphere/deployment.json`、访问密码、外部环境中的 E2B key，以及已有 `e2b<2` Python 环境。

```bash
/path/to/python /path/to/RaytoneBot/scripts/agentsphere/sandbox.py backup --scheduled
```

外部定时器自行注入环境变量并收集 JSON 结果。命令不唤醒暂停实例、不续期、不删除旧包；忙碌时等待下次调度，health 不可达或备份损坏时非零退出供外部告警。若需要跨文件强一致快照，再增加维护锁。备份归档可能包含用户敏感文件，应限制外部存储访问；E2B key 始终不进入沙箱。

外部 web server 完成用户认证后调用 `sandbox.py wake`，再自行等待 `/health` 恢复后转入 bot。外部任务调度入口（`external_jobs.py`，提交 `96cc8cd`）已于 2026-10-04 移出主线：在外部服务实际接入前不保留无调用方的调度代码，接入时从该提交取回并按其持久任务存储重做（ADR-016）。

## 完整浏览器登录试验（2026-10-17）

首次在独立测试实例及独立状态目录运行 `deploy.py --sandbox <测试实例> --state-dir <独立目录> --headed-browser`。安装完整 Chromium、Xvfb/xauth；浏览器仍使用 `raytone-browser`、5191 代理、5192 CDP，仅 X Unix socket，不开放桌面端口。

每实例模式保存在该状态目录 `deployment.json.browserMode`（`headed`/`headless`），后续省略参数会沿用。优先级：显式 `--headed-browser` / `--headless-browser` → 同实例状态 → 旧实例现有 env 的 `RAYTONEBOT_BROWSER_HEADED` → 无信息时默认 headless；另一个实例的状态不继承。模式在 env 应用后立即原子保存，最后公网检查失败也不会下次悄悄退回；`deployedAt` 等成功 metadata 仍只在全部验收通过后更新。无效模式或无法读取旧 env 会明确失败。生产实例不因本变更自动切换。

首次人工登录前，可在测试实例运行 `set -a; . ~/.raytonebot/env; set +a; cd /home/user/raytonebot; RAYTONEBOT_BROWSER_TRIAL_EMPTY=1 node scripts/agentsphere/headed_browser_check.mjs`：检查 UA/webdriver、Chrome 沙箱、真实接管/流、cookie/localStorage 跨重启保存与清除、私网代理拒绝、公开登录页与停止后进程清理。**该检查会清理测试 profile，不得对已有用户登录的实例运行**。人工登录不进入脚本；密码与验证码由用户接管输入。


## 模型密钥持久化（2026-10-23，本机验收，待线上复验）

设置页保存后使用 `~/.raytonebot/data.provider-secrets/providers.enc` 与 `master.key`，它们不在应用发布目录，不随 redeploy 或同实例暂停恢复被替换。可用稳定 `RAYTONEBOT_CREDENTIAL_MASTER_KEY`（64 hex）代替 master.key，部署脚本保留已有值；丢失或更换主密钥会令原密文不可读，不可随部署重新随机生成。

常规 backup_data.py 仅归档 data/workspace 等白名单目录，不含这个同级私密目录。销毁/新建前须由可信运维另存密文与匹配主密钥，分开保管；恢复到相同位置，目录 0700、文件 0600 且 bot UID 所有。不要把秘密放进发布包或工作区，不把普通备份成功当作秘密已经可恢复。详细限制见 [Provider 存储](12-provider-credentials-proposal.md)。
