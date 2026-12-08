# 移动端独立体验复核

复核范围是四张本地模拟数据截图、导航与编辑器源码，以及已有的 Chromium 测试日志。日志显示 6 项通过。供单用户日常操作的抽屉已恢复 240px 宽，选择 Bot 与 44px 铅笔各有独立点按区域。模拟键盘场景保留了底部操作，桌面窄栏在三个测试宽度保持 72px，鼠标右键和键盘聚焦也仍可进入编辑。

## 发现

1. **P2 · 历史搜索图标遮住占位文字。** `mobile-history.png` 中放大镜压在 “Search chats” 开头。通用规则把图标绝对定位，历史搜索框又把输入内边距设为 0。在历史搜索的现有 flex 容器内让图标回到正常流，或给输入预留图标空间。相关位置为 `src/styles/app.css:7651`、`src/components/shell/workspaceNavigation.css:101` 和 `:208`。
2. **P2 · 手机抽屉缺少可访问的关闭按钮。** 截图和源码都显示抽屉只有导航与设置，外部遮罩虽能点击，却被标为 `aria-hidden`。触屏读屏用户没有抽屉内可操作的关闭项。保留遮罩与 Escape，在现有抽屉标题行提供一个带名称的 44px 关闭按钮。相关位置为 `src/agent-shell.tsx:1991`、`:2001` 和 `src/components/agent-preview/SessionSidebar.tsx:305`。
3. **P2 · 运行中的历史操作在触屏上看起来仍可按。** 源码确认运行中会禁用删除和重命名，但后置触屏规则把所有图标设为 `opacity: 1`，覆盖了 disabled 的 `.4`。保留 44px 尺寸，在触屏规则明确恢复禁用样式。相关位置为 `src/components/agent-preview/SessionSidebar.tsx:670`、`:700` 和 `src/styles/app.css:1208`、`:7597`。
4. **P3 · 取消编辑后焦点返回依赖浏览器是否聚焦触发按钮。** 源码显示抽屉和 Bot 编辑器都从 `document.activeElement` 记录返回目标。若点按没有聚焦按钮，关闭后可能回到 `body` 或上一个控件。这条路径需要实机核验。明确记录点击的按钮，关闭时优先恢复仍可见的触发项，否则返回打开抽屉的按钮。相关位置为 `src/runtime/useCompactDrawer.ts:8`、`:37`、`src/components/shell/BotEditor.tsx:31`、`:52` 和 `src/components/shell/ShellExtras.tsx:269`。
5. **P3 · 相邻步骤仍有较小的触屏目标。** 源码中历史范围选择 28px、搜索框 34px、删除确认与撤销仅 24px 最小高度，编辑器底部两个按钮仍用 34px。限定在触屏历史和 Bot 编辑器补足 44px 最小高度。相关位置为 `src/components/ui/select.css:26`、`src/components/shell/workspaceNavigation.css:208`、`src/styles/app.css:1255` 和 `src/components/shell/BotEditor.tsx:155`。

## 验证缺口

- 移动用例只点第一个 Bot 两次并检查编辑器未打开。加一次不同 Bot 的切换，断言抽屉关闭、当前 Bot 与聊天更新、重新打开后选中标记正确。编辑用例只点 X 并断言卸载，补一条修改名称后点 Cancel，确认名称未提交、原抽屉可继续使用且键盘焦点返回。对应 `src/runtime/mobileNavigation.browser.test.ts:75`、`:94`。
- 历史用例验证一个已完成会话的按钮尺寸和重命名字号。补一条运行中会话的禁用样式和一条历史搜索图标与文字的间距检查。现有截图没有显示横向溢出，只有 390px 英语浅色触屏数据。320px、横屏安全区、深色或较长的中日文标签、系统键盘和实际长按仍需核验。对应 `src/runtime/mobileNavigation.browser.test.ts:59`、`:125`。
- 抽屉保留 220ms 的变换和减弱动态效果规则，桌面侧栏宽度无需回调。用例统一开启减弱动态效果，未覆盖普通速度下的快速开合。源码显示关闭 Bot 对话框会直接卸载，所以通用淡出规则不会执行。普通动态若需继续打磨，先实看打开、取消和立即重开。对应 `src/styles/app.css:7517`、`:7538`、`:8085`，`src/components/shell/ShellExtras.tsx:166` 和 `src/runtime/mobileNavigation.browser.test.ts:60`。
