# 方案 E「静谧工坊·彩笺版」双端会话监控与公开重置公告实施总结

> **交付日期**：2026-11-29  
> **实施范围**：P0 能力勘察 + P1 IDE 监控入口与界面 + P2 只读数据源/公开公告/6 款动效 + P3 桌面客户端 MCP App 插件与 `build.ps1` 打包集成 + 授权后的隔离副本实机宿主验证与缺陷闭环修复。  
> **安全边界**：全程未修改本机客户端/IDE 正式安装目录、未结束正在运行的宿主进程、未向真实 `~/.gemini/config/plugins` 自动安装插件、未注册全局 Hook、未读取任何个人会话正文或登录凭证、未修改 `.github/workflows/release.yml` 或 `scripts/package-release.ps1`。正式构建产物零 `.tmp/` 依赖。

---

## 1. IDE 插件侧接入入口与符号映射

| 现有符号 / 视图 ID | 文件位置 | 接入落点与边界说明 |
| --- | --- | --- |
| `registerWebviewViewProvider` / `antigravityProxy.sidebar` | `resources/ide-extension/extension.js`、`lib/sidebarView.js` | 保持原活动栏容器不变；在 `media/sidebar.js` 增加方案 E 紧凑「会话监控摘要 + 打开监控」与「公开重置公告轻卡」，并由 `MonitorService` 独立推送 `monitorSummary` / `announcement` 消息，**绝不复用 `logsAppend` / `logsReset`**。 |
| `registerWebviewViewProvider` / `antigravityProxy.logs` / `buildHtml` | `resources/ide-extension/extension.js`、`lib/logView.js` | 原样保留底部日志容器、编辑器兜底 `LogPanel` 与 `buildHtml` 渲染链；监控页内点击「运行日志」直接调用原 `openLogsWindow`。 |
| `createWebviewPanel` / `antigravityProxy.settings` | `resources/ide-extension/lib/configPanel.js` | 参照 `ConfigPanel` 单例模式新建 `lib/monitorPanel.js`（`MonitorPanel`，viewType `antigravityProxy.monitor`，`retainContextWhenHidden: true`）；监控页点击「代理设置」直接打开原 `ConfigPanel`，保留 `config-core.js` 单一校验与写盘边界。 |
| `registerCommand` | `resources/ide-extension/extension.js`、`package.json`、`package.nls*.json` | 新增 `antigravityProxy.openMonitor` 命令（含非 Windows 兜底分支、侧栏 `view/title` 顶栏按钮与三语清单）；同步增加 `antigravityProxy.monitor.pollIntervalSeconds` 与 `announcementIntervalSeconds` 配置项。 |
| `renderWebviewHtml` | `resources/ide-extension/lib/webviewHtml.js` | `MonitorPanel` 直接复用 `renderWebviewHtml` 生成严格 CSP（`default-src 'none'`、`style-src ${webview.cspSource}`、`script-src 'nonce-...'`）与首帧 `data-lang` 注入，前端脚本零内联脚本、零 `style=""` 属性。 |

---

## 2. 桌面客户端融合路径对比与 P0 能力表

### 2.1 三条融合路径评估（基于本机 `Antigravity.exe` 44.9.1 与官方 MCP Apps / Sidecars 文档）

| 路径 | 形态 | 改动点与代价 | 结论 |
| --- | --- | --- | --- |
| **路径 A（已采纳）** | 官方 Antigravity Plugin + **MCP App**（`aux_pane` + `global` 入口） | 零修改 `app.asar` 与安装目录；维护 `resources/desktop-plugin/`（`plugin.json` + `mcp_config.json` + Node stdio MCP Server + 单文件 `ui://` HTML 组装器）；手动打开入参 `{}` 降级未关联态。 | **最优**（KISS/SOLID，与方案 E 定稿一致，抗自动更新） |
| 路径 B | Sidecar + 本地 CDP 内存覆盖注入（参考 AGY-Monitor） | 依赖调试端口与宿主内部 DOM 结构，升级易碎且跨进程注入面广。 | 不采纳 |
| 路径 C | 修改 `app.asar` 或独立原生托盘应用（参考 antigravity-monitor） | 改 asar 破坏签名且更新即清空；独立托盘脱离会话上下文且增加额外二进制分发。 | 不采纳 |

### 2.2 P0 能力核验表

| 宿主 / 来源 | 验证状态 | 会话与指标数据源 | `input` / `output` / `cacheRead` 字段及口径 | 空参 / 绑定规则 (D2) | CSP / 打包验证 |
| --- | --- | --- | --- | --- | --- |
| **Antigravity IDE 插件** | **隔离副本实机宿主已通过**（+ 合成单测与 VSIX 打包通过） | 优先 `node:sqlite` 只读读取 `conversation_summaries.db` + `conversations/<id>.db` (`gen_metadata` protobuf)；无 SQLite 时回退 `brain/<id>/.system_generated/logs/transcript.jsonl`；跨目录迁移自动按 `sessionId` 去重 | `gen_metadata` (`f2`/`f3`/`f5`) 与 `transcript.jsonl` (`input_tokens`/`output_tokens`/`cache_read_tokens`) 为互斥口径（`cacheIncludedInInput: false`）；未知口径自动切换并列柱图 (`grouped`) 且不求和；实测 `0` 与缺失 `—` 严格区分。 | 每面板独立 `(hostSource, sessionId)` 绑定，空参不猜第一条，后台他会话不抢占，暂停/离线保留快照与采样时间。 | 复用 `renderWebviewHtml`；隔离实机零控制台/CSP 错误、应用 DOM 零 `style=""`、零 `.tmp/` 依赖。 |
| **Antigravity Desktop App (`44.9.1`)** | **严格 CSP Headless Chrome + 打包 `server.js` 端到端通过；原版隔离 App 实机受未登录 `onboarding` 门控阻塞（已诚实记录）** | 复用同一套 `monitor-core` / `announcement-core` / `session-reader`；MCP Server 暴露 `open_session_monitor` (`aux_pane`+`global`) 与 4 个 `visibility: ["app"]` 只读工具 | 同上；通过 `structuredContent` 与 `ui://` 单文件 HTML（~208 KB，远低于 10 MiB 上限）交付；默认拒绝外部网络与持久化浏览器存储，所有持久化留在宿主端。 | 手动打开入参 `{}` 实测返回 `bindState: "unbound"` 与候选列表；显式传参或下拉选择后绑定，点击「取消绑定」显式发送 `unbind: true` 解绑。 | 自包含单文件 `text/html;profile=mcp-app`，严格默认 CSP（`default-src 'none'` / `connect-src 'none'`）实测零违规，零远程字体/CDN、零 `.tmp/` 依赖。 |
| **公开重置公告 (`Antigravity Resets`)** | **线上接口实时结构已验证 + 双进程并发认领单测通过** | 宿主通过 `httpClient`（代理优先、直连兜底、仅 HTTPS）请求 `https://antigravity-resets.com/api/v1/status` | 保存 `source`/`id`/`publishedAt`/`type` (`regular`/`banked`)/经 `validateHttpsUrl` 校验的原文链接；区分 `publishedAt` 与 `lastCheckedAt`；失败保留可信缓存与基线游标。 | 跨宿主共享 `%USERPROFILE%\.gemini\antigravity-proxy\monitor-state`，通过 OS 级 `openSync(..., "wx")` 原子认领。 | 仅允许 `https://` 原文外链打开。 |

---

## 3. 动效触发时机、防重复机制与复现验证方式

### 3.1 六款轻庆祝动效与触发规则
- **六款纯 Canvas 本地绘制动效**（`resources/ide-extension/media/celebration.js`，目标时长 ~820ms，局限于公告卡片内部，`pointer-events: none`，零 `style=""` 属性、不抢键盘焦点）：
  1. `ribbons`（彩带）
  2. `stars`（星芒）
  3. `planes`（纸飞机）
  4. `prism`（棱镜涟漪）
  5. `origami`（几何风铃）
  6. `burst`（微礼花）
- **真实事件触发条件（全部满足才播放一次）**：
  1. 已存在基线（首次拉取可信公告 A 只建立基线，不播放）；
  2. 新公告 B 满足 `source === "verified"`、`type === "regular"`、HTTPS 原文链接有效且发布时间严格晚于基线；
  3. 当前仍在有效期（默认 72 小时）内，过期不补播；
  4. 存在至少一个可见的监控视图，且该视图所属进程通过 `fs.openSync(claimPath, "wx")` 原子认领 `antigravity-resets:<id>` 成功；
  5. 首次合格事件优先使用 `ribbons`，后续合格事件避开与上次重复；文案播报「已同步最新额度重置公告」。
- **绝不触发的场景**：首次基线、重复/乱序旧公告、`banked` 储备额度（仅提示查阅领取说明）、`upcomingReset` 预告、非 `verified` 示例源、离线/超时、恢复默认配置/保存配置、查看详情（仅写已读态）、预览动效（纯前端轮换，不写磁盘）。
- **减少动态效果（`prefers-reduced-motion: reduce`）**：不创建粒子、不绘制 Canvas，仅更新 `aria-live="polite"` 状态文案。

### 3.2 复现与验证方式
1. **自动化一键复现（无需修改本机环境）**：
   ```powershell
   node --test resources/ide-extension/test/announcement.test.js resources/ide-extension/test/monitorCore.test.js resources/ide-extension/test/sessionReader.test.js resources/ide-extension/test/desktopPlugin.test.js resources/ide-extension/test/i18n.test.js
   ```
   - `announcement.test.js` 覆盖：A 建基线不播 → B 首次播 `ribbons` → 重开/刷新不重播 → C 不与上次重复 → **双独立 Node 进程并发竞争认领 B 仅 1 胜出** → `banked`/预告/旧公告/示例源/过期/离线/恢复默认配置全不触发 → 预览 6 款与已读均不改认领 → 减动模式 `playedParticles=false`。
2. **界面交互复现（IDE 监控页 / 侧栏 / 桌面辅助栏）**：
   - 点击公告卡片「预览动效」按钮：依次轮换演示 6 款局部 Canvas 动效，不改已读与认领状态；
   - 开启系统「减少动画效果」后再点预览或触发新常规公告：仅显示/朗读状态文案，无粒子绘制；
   - 点击「详情」查看双栏边界说明，按 `Esc` 或「关闭」验证焦点返回原触发按钮。

---

## 4. 新增与改动文件清单

- **共享核心**：
  - `resources/shared/monitor-core.js`（新增）
  - `resources/shared/announcement-core.js`（新增）
  - `resources/shared/session-reader.js`（新增）
- **IDE 插件侧**：
  - `resources/ide-extension/lib/monitorShared.js`（新增）
  - `resources/ide-extension/lib/monitorService.js`（新增）
  - `resources/ide-extension/lib/monitorPanel.js`（新增）
  - `resources/ide-extension/media/celebration.js`（新增）
  - `resources/ide-extension/media/monitor.js`（新增）
  - `resources/ide-extension/media/monitor.css`（新增）
  - `resources/ide-extension/extension.js`、`lib/sidebarView.js`、`media/sidebar.js`、`media/sidebar.css`、`media/panel.css`、`media/logview.css`、`media/i18n.js`、`package.json`、`package.nls*.json`（更新）
- **桌面 MCP App 插件侧**：
  - `resources/desktop-plugin/plugin.json`、`mcp_config.json`、`server.js`、`ui-builder.js`、`desktop-bridge.js`、`assets/logo.svg`（新增）
- **构建与测试**：
  - `build.ps1`（更新：VSIX 显式纳入共享监控模块；新增 `output/desktop-plugin/` 打包步骤）
  - `resources/ide-extension/test/i18n.test.js`（更新：纳入 `media/monitor.js`、`media/celebration.js`）
  - `resources/ide-extension/test/monitorCore.test.js`、`announcement.test.js`、`sessionReader.test.js`、`desktopPlugin.test.js`（新增）

---

## 5. 隔离实机验证发现并修复的真实缺陷（闭环复验）

在获得隔离副本实机验证授权后，采用 `robocopy` 临时副本 + 独立 `--user-data-dir` / `--extensions-dir` + 独立合成 `USERPROFILE` 沙盒 + CDP 自动化驱动，先后发现并修复了以下单元测试未能暴露的 10 处真实问题，且均已通过二次构建与全量复验：

1. **桌面端解绑失效（`resources/desktop-plugin/desktop-bridge.js`）**：点击「取消绑定」未向 `monitor_get_snapshot` 显式传 `unbind: true`，导致服务端维持旧绑定；已修复并补回归单测。
2. **侧栏公告轻卡纵向被压扁（`resources/ide-extension/media/sidebar.css`）**：`.sb-scroll` 为 flex 纵向容器，`.sb-ann-card` 含 `overflow: hidden` 且 `.card` 缺少 `flex-shrink: 0` 导致实机 IDE 中公告卡被压缩裁切；补齐 `flex-shrink: 0` 后实测完整展示（高度 `145px`）。
3. **后台轮询中断播放中 Canvas 动效（`resources/ide-extension/media/celebration.js`、`monitor.js`）**：3–5 秒周期 `monitorUpdate` 到达若恰逢 0.82s 动效播放中，整页 `render()` 会清空重建 `#ann-canvas`；已增加 `isPlaying()` / `onEnd` 延迟重绘机制，复验 6/6 款动效均绘制有效像素且不被打断。
4. **原版 `language_server` 跨目录迁移造成重复会话项（`resources/shared/session-reader.js`）**：隔离 IDE 启动时会把 `antigravity-ide/conversations/<id>.db` 同步索引或复制到 `antigravity/`，导致同时出现 `desktop::<id>` 与 `ide::<id>`；已增加物理目录反查与 `sessionId` 跨根去重，复验 4 条合成会话零重复。
5. **深色与高对比度主题语义对比度偏暗（`resources/ide-extension/media/monitor.css`）**：补充 `:root[data-theme="dark"]`、`body.host-ide.vscode-dark` 与 `body.host-ide.vscode-high-contrast` 高亮语义色板。
6. **切换语言时公告播报条残留旧语言（`resources/ide-extension/media/monitor.js`）**：改为存储语义状态 `{ kind, effectId }` 并在 `render()` 时实时按当前语言翻译。
7. **桌面端图标圆点占位（`resources/ide-extension/media/monitor.js`）**：将桌面模式 `•` 占位符替换为轻量纯几何内联 `<svg>`（零外链字体、零 `style=""`、零 Emoji）。
8. **启动自动拉取公告未尊重 `announcementIntervalSeconds=0`（`resources/ide-extension/extension.js`）**：启动 7.5s 延时拉取前检查设置值，为 `0` 时仅响应手动刷新。
9. **失联 `stale` 会话下拉框显示跳回占位项（`resources/ide-extension/media/monitor.js`）**：当已绑定键不在候选项列表时补回对应 `<option>`。
10. **验收脚本断言边界校准**：校验范围聚焦 `#app` 内部以排除 VS Code 宿主在 `<html>` 上自动注入的 `--vscode-*` 变量与内联 `<script>` 文本。

---

## 6. 验收矩阵当前状态（严格区分四种口径）

| 验收项 | 合成测试 / 自动化校验 | 打包产物冒烟校验 | IDE 隔离实机宿主（`Antigravity IDE` 副本 + CDP） | Desktop 隔离实机（严格区分 Chrome CSP 宿主 vs 原版隔离 App） |
| --- | --- | --- | --- | --- |
| **M1–M2**（板块顺序、窄栏/矮窗无溢出、折叠/展开、弹窗 Esc 焦点返回、复用原设置/日志） | **已通过**（`desktopPlugin.test.js`） | **已通过**（VSIX 716.5 KB / 桌面 HTML 212.7 KB） | **已通过**：板块顺序精确一致；侧栏 `299px`（公告卡 `145px` 无裁切）、主视图 `623px` 及窄矮 `153×493` 均零横向溢出、窄视口自动收起导轨；公告折叠/展开、请求展开、详情弹窗 `Esc` 焦点回到 `#ann-detail-btn`、原 `ConfigPanel` 与 `LogViewProvider` 均实机打开通过 | **Chrome 严格 CSP + 打包 `server.js` 已通过**：`320×580` / `360×640` / `400×640` / `960×720` 全零横向溢出，`<= 680px` 隐藏导轨、弹窗 Esc 焦点返回、只读代理与日志抽屉通过；**原版隔离 App 见下方说明** |
| **M3–M4**（D2 绑定隔离、后台不抢占、真实 `0` / 缺失 `—` / 部分覆盖、防正文泄露） | **已通过**（`monitorCore.test.js`、`sessionReader.test.js`） | **已通过** | **已通过**：初始空参未关联（`—`）；绑定 `ide::syn-ide-001` 准确过滤分叉克隆父行（`3,600 / 1,270 / 7,800`）；后台写入 `syn-ide-002.db` 不抢占已选会话；切至 `syn-desk-partial` 准确呈现 `0 / 42 / —` 与「部分覆盖」徽章且零正文泄露 | **Chrome 严格 CSP + 打包 `server.js` 已通过**：空参 `{}` 启动 `unbound`、绑定 `syn-desk-sql`（`1,460 / 440 / 5,500`）与点击「取消绑定」回到 `unbound` 全部通过 |
| **N1–N3**（基线、双进程原子认领、banked/离线/预告/配置隔离、6 款 Canvas 像素绘制与减动） | **已通过**（`announcement.test.js` 含双进程并发） | **已通过** | **已通过**：基线 A 不触发、新常规公告 B 仅产生 1 条真实认领记录；6/6 款 Canvas 动效均实测绘制非空像素且不改磁盘状态与认领记录；CDP 模拟 `prefers-reduced-motion: reduce` 下 Canvas 保持隐藏仅播报无障碍文案；点击详情仅写 `readIds` 不改 `claims/` | **Chrome 严格 CSP + 打包 `server.js` 已通过**：Canvas 像素绘制、减动模式无粒子、以及**真实打包版 `output/desktop-plugin/server.js` 与独立 IDE 子进程并发竞争仅 1 胜出**（自动避开上次动效）均已实测通过 |
| **H1–H2**（能力协商、空参降级、CSP 零报错与零应用内联 `style`、三语/三主题、零 `.tmp/`） | **已通过**（CTest 10/10、JS 107/107、`i18n.test.js`） | **已通过**（`.\build.ps1 -RunTests` 退出码 0） | **已通过**：零 console 错误、零 CSP 违规、应用 DOM 零 `style=""`；实机切换浅色中文、深色英文（`rgb(31, 31, 31)`）、高对比度俄文（`rgb(0, 0, 0)`）并核对截图，零裸 i18n key | **Chrome 严格 CSP（`default-src 'none'`）已通过**：MCP `2025-11-25` 握手、零 console/CSP 报错、浅中/深英/浅俄（含动态播报条实时重译）零裸 key；**原版隔离 `Antigravity.exe`（44.9.1）**：独立副本与独立 `USERPROFILE` 成功拉起并开放 CDP，但无个人 Google 凭据停留在 `https://127.0.0.1:<port>/onboarding` 登录门控页，未进入已登录工作台，因此**原生桌面工作台 `aux_pane` 实机挂载仍待用户在已登录环境自行安装/启用后复核** |

> **诚实完成口径**：
> - **合成测试**：✅ 已通过（CTest 10/10 + JS 单测 107/107）。
> - **构建与打包冒烟**：✅ 已通过（`output/ide/antigravity-proxy.vsix` 716.5 KB 零 `.tmp/`；`output/desktop-plugin` 完整自包含）。
> - **IDE 宿主隔离实机**：✅ 已通过（隔离副本 `Antigravity IDE` 经 CDP 全项验证与浅/深/高对比度三语截图复核）。
> - **桌面宿主实机**：⚠️ **分层结论**——真实 Headless Chrome 严格复现 Antigravity MCP App 默认 CSP + 打包版 `server.js` + 双宿主跨进程原子认领 **已全部通过**；原版隔离副本 `Antigravity.exe`（44.9.1）已验证可独立拉起不冲突，但因严守隔离约束未注入个人 Google 登录态，停留在 `/onboarding` 登录门控页，故**尚未完成原版桌面已登录工作台内 `aux_pane` 实际挂载签收**（不以 Chrome 验证替代原生工作台签收）。
