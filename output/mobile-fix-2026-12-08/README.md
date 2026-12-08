# 移动端修复与 VPS 验证 — 2026-12-08

后续已完成登录后的线上浏览器复核并补充 UX 修复，最新发布与验证边界见 [浏览器复核记录](../mobile-browser-review-2026-12-08/README.md)。

已部署到 <https://raytonebot.flamington2k.workers.dev/>。附件中的诊断作为待验证反馈处理；本次先在实际 `AgentApp` 的模拟后端页面复现，再修改和验证。

## 已修复

- 桌面 72px 侧栏规则限定为 `.preview-frame` 的直接子元素，手机抽屉内侧栏恢复满宽 240px，消除白边和被挤压的文字。
- 触屏抽屉的编辑铅笔改为独立的 44px 行内按钮，不再覆盖头像。隐藏的铅笔不接收指针事件，键盘聚焦后仍可使用。
- Bot 列表、顶部头像和历史头像的触屏 contextmenu 不再直接打开编辑；桌面右键及已有键盘编辑入口保留。
- Bot 编辑器复用现有 `--app-viewport-height`，随可见视口缩小；历史操作按钮扩大至 44px，重命名输入框使用 16px 字号。
- 抽屉增加左侧安全区内边距；中英日提示改为通过铅笔编辑。

没有应用附件中尚未证实的其他推测性修改，也没有更改模型或后端运行逻辑。保留工作区原有修改；没有提交或推送 Git。新增 helper 和浏览器测试已加入 Git 索引，供现有发布打包器收录。

## 本地验证

- `node --test src/runtime/mobileNavigation.browser.test.ts src/runtime/headerAgent.browser.test.ts`：6/6 通过，见 [browser.log](browser.log)。
- `npm run build`：类型检查和构建通过，仅有构建产物体积提示，见 [build.log](build.log)。
- `npm run check:contracts`：边界检查及 3 个测试通过，见 [contracts.log](contracts.log)。
- `git diff --check`、`git diff --cached --check` 通过。

浏览器测试覆盖：390×844 触屏抽屉宽度与按钮分离；头像中心及右侧点击只选择 Bot；独立铅笔打开编辑；合成触屏 contextmenu 及旧式事件回退；模拟可见视口缩小后编辑器底部可见；历史按钮尺寸与重命名字号；1280、820、661px 框架宽度下桌面侧栏保持 72px；桌面右键和隐藏铅笔行为。

截图均来自模拟数据的本地实际组件页面，不是真机或线上截图：

- [手机抽屉](mobile-drawer.png)
- [模拟键盘视口](mobile-keyboard.png)
- [手机历史操作](mobile-history.png)
- [桌面窄栏](desktop-rail.png)

## VPS 部署与检查

现有发布脚本完成数据备份、应用替换和健康检查，见 [deploy.log](deploy.log)。发布来自当前工作区，基准提交 `5640cccacc55d20b632c5d7403fc88687394b225`，包含未提交修改。

- 发布清单：`466d437953c4b32b76e7e44b8357ce06de6013e19b40a499b6c3ff512acd8c16`，详见 [release.json](release.json)。
- 校验 1,061 个发布文件与 11 个首页静态资源。
- 4 个私有配置文件指纹一致，Bot / Provider 配置未变。
- 身份验证、CSRF、Origin 检查通过；检查时 activeRuns 为 0。
- `raytonebot`、`raytonebot-isolation`、`raytonebot-cloudflared` 均 active。
- 公网匿名访问返回 Cloudflare Access 登录跳转（302）。
- 数据备份：`/root/raytonebot-backups/data-1796754833597673382.tgz`。
- 上一应用目录：`/home/user/.rtb-release-36du0wej-previous`。

最终结果见 [vps-final.log](vps-final.log)。与部署前应用目录比较，`src/pi/` 无变化。

## 单独记录的问题与验证边界

部署后 Observer 接口返回 **403 `observer_suspected_secret`**，表示其疑似敏感文本保护触发；不能据此断言确有凭据泄露，也不能确定部署前是否已经触发。未读取相关私有历史、删除数据或放宽保护。普通服务与发布校验通过，不代表 Observer 功能通过。

没有进行 iPhone / Android 真机测试、原生长按或系统键盘测试、非零硬件安全区验证，亦未完成登录后的公网视觉验证。模拟键盘测试证明布局适配和可滚动，不证明系统自动滚动行为。没有重跑全量测试或付费模型试验；此前已记录的 `harnessReadiness` 基线失败不在本次修复范围。
