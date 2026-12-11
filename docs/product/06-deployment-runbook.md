# 部署与恢复

这份手册供操作者按需查阅，不是 Agent 的预读材料。先确认实例、当前构建和目标提交；不要把本机构建、CI 或公开登录页当作线上验收证据。

| 环境 | 现行入口 |
| --- | --- |
| 本机 | [README](../../README.md)：首次启动、模型配置和浏览器授权 |
| VPS | [发布脚本](../../scripts/vps/apply_release.py)：预配置主机的更新入口；关入口后复查空闲，再停服务、备份和切换 |
| AgentSphere | [部署脚本](../../scripts/agentsphere/deploy.py) 与 [实例工具](../../scripts/agentsphere/sandbox.py)：按实例状态目录查看状态、备份与恢复 |
| AgentMatrix | [部署脚本](../../scripts/agentmatrix/deploy.mjs)：先用 `npm run am:plan` 看发布计划，用 `npm run am:status` 核对实例；不要假定与 AgentSphere 共用备份、隔离或唤醒契约 |

## 发布与回滚

1. 记下当前构建、目标提交、上一个可运行版本和备份位置。发布前确认维护窗口、没有进行中的任务，并验证备份可读；按目标平台脚本操作，不手动绕开空闲与隔离检查。
2. 发布后确认应用与入口健康、部署版本正确。用授权账号从真实入口完成一轮短任务、打开产物并重开历史；浏览器、真实模型或断线恢复未验时单独标明。
3. 新版验收失败时，先停止新任务，再按平台流程退回上一完整版本。代码、静态产物和构建清单一起回退。VPS 发布脚本会在切换失败时尝试恢复旧应用；这不是数据恢复，也不等于回滚已验收。复查版本、健康和历史后再恢复流量。结果不明的任务不自动重放。

## Backup and restore

- 会话和工作区备份与模型凭据分开。模型密文在 `<dataDir>.provider-secrets/providers.enc`；恢复需要匹配的主密钥。Vault 也需单独备份。密文与密钥分开保管，经可信运维渠道恢复，不进仓库、日志、聊天或普通数据包。
- 独立记忆导出／恢复用 [memory-backup.mjs](../../scripts/memory-backup.mjs)；它不恢复 Bot 配置、会话、工作区或凭据。先在隔离目录验证，不覆盖当前实例。
- 恢复演练使用隔离实例。核对数据归属、现行凭据配置及访问边界，再验证历史和一轮新任务。旧版本的实测范围见 [历史验收](https://github.com/raytoneai/raytonebot/blob/2fa0246459c30aeac669e4b196c266e25fe48725/docs/product/08-acceptance.md)；不代表当前实例已验。
