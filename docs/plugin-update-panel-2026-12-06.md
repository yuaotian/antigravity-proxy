# 插件更新面板与匹配精度优化（2026-12-06）

## 一、客户端插件自更新增强

原有自更新已经能检查 GitHub Release、下载 VSIX、校验 SHA256、解压并替换插件目录；本次补齐了用户要的“看得见、能自动重启”：

- **下载进度**：`downloadToFile` 的 `onProgress(bytes)` 接入状态文件，按 300ms 节流写入 `downloaded / total / percent`，设置页轮询展示进度条。
- **更新说明**：Release 的 `name / body / htmlUrl / publishedAt` 写入共享状态（正文限长 20000 字符），面板折叠展示。
- **DLL 同步**：插件目录替换完成后，比对客户端目录的 `version.dll` 与 `payload/version.dll` 哈希；不同则校验架构一致后备份旧文件（`version.dll.agp-old-<时间>`）再替换，避免“插件新、DLL 旧”。
- **自动重启**：新增设置 `autoRestart`（默认关）。开启时安装完成后直接重启客户端；关闭时保持原来的确认弹窗。
- **立即检查**：新增 `monitor_check_update` 工具，`run({ force: true })` 跳过 6 小时节流，供面板按钮使用。

## 二、设置页更新卡（仅桌面客户端）

- 显示当前版本、阶段（检查/下载/解压/安装/待重启/已更新/已是最新/失败）、下载百分比与 `from → to`。
- 展开查看 Release 说明；失败显示错误码。
- 操作：检查更新、重启客户端（仅在待重启时出现）、自动重启开关（写入桌面设置，服务端读取）。
- 进行中阶段每 900ms 轮询一次状态；离开设置页或阶段结束后停止。

宿主接线：桌面新增 `monitor_get_update_status` / `monitor_check_update` / `monitor_restart_client` 三个 app-only 工具，`desktop-bridge` 转发 `getUpdateStatus / checkUpdate / restartClient`；状态读取共享文件 `~/.gemini/antigravity-proxy/desktop-plugin-update.json`，不联网。

## 三、本轮匹配精度

- 新增纯函数 `matchTurn(messages, startMs, endMs)`（`resources/shared/agent-state.js`）：
  - 本轮用户输入取 `startMs` 之前最近一条（容忍 60 秒时钟差）；
  - 以下一条用户输入为上界，取边界内最后一条有正文的助手回复（一轮里的短进度消息不会被误当最终回复）；
  - 边界内没有正文时，退回与 `endMs` 最接近且相差不超过 10 分钟的一条；匹配不到明确显示「未能匹配」。
- 匹配改由宿主完成后返回 `{ user, reply }`，页面只负责渲染；IDE 与桌面共用同一份逻辑。

## 四、验证

- `node --test`：491 项，490 通过、1 跳过（新增更新卡、桌面更新工具、匹配函数用例）。
- CTest 14/14；VSIX 与桌面插件打包冒烟均通过。
- 桌面客户端实测：
  - 设置页出现「插件更新」卡，显示当前版本 2.6.21 与「已是最新」（最新 Release 为 v2.6.20）；
  - 写入模拟的下载状态后，进度条显示 42%，阶段显示「正在下载」；
  - 聊天请求详情仍能显示助手回复，匹配逻辑工作正常。
- 最终 v2.6.21 已装入真实 IDE 与客户端插件目录；本地提交，未推送。
