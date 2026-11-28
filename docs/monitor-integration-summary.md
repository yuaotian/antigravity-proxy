# 方案 E「静谧工坊·彩笺版」双端会话监控与公开重置公告实施总结

> **交付日期**：2026-11-29  
> **实施范围**：P0 能力勘察 + P1 IDE 监控入口与界面 + P2 只读数据源/公开公告/6 款动效 + P3 桌面客户端 MCP App 插件与 `build.ps1` 打包集成。  
> **安全边界**：本轮未修改本机客户端/IDE 安装目录、未向 `~/.gemini/config/plugins` 自动安装插件、未注册全局 Hook、未读取任何个人会话正文、未修改发布工作流或 `scripts/package-release.ps1`。正式构建产物零 `.tmp/` 依赖。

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
| **Antigravity IDE 插件** | **只读结构已验证 + 合成单测与 VSIX 打包通过**；隔离 IDE 实机渲染待授权验证 | 优先 `node:sqlite` 只读读取 `conversation_summaries.db` + `conversations/<id>.db` (`gen_metadata` protobuf)；无 SQLite 时回退 `brain/<id>/.system_generated/logs/transcript.jsonl` | `gen_metadata` (`f2`/`f3`/`f5`) 与 `transcript.jsonl` (`input_tokens`/`output_tokens`/`cache_read_tokens`) 为互斥口径（`cacheIncludedInInput: false`）；未知口径自动切换并列柱图 (`grouped`) 且不求和；实测 `0` 与缺失 `—` 严格区分。 | 每面板独立 `(hostSource, sessionId)` 绑定，空参不猜第一条，后台他会话不抢占，暂停/离线保留快照与采样时间。 | 复用 `renderWebviewHtml`；静态守卫确认零 `style=""`/`.style.`、零 `.tmp/` 依赖。 |
| **Antigravity Desktop App (`44.9.1`)** | **官方规范已验证 + 合成单测与打包 stdio 冒烟通过**；隔离 App 实机挂载待授权验证 | 复用同一套 `monitor-core` / `announcement-core` / `session-reader`；MCP Server 暴露 `open_session_monitor` (`aux_pane`+`global`) 与 4 个 `visibility: ["app"]` 只读工具 | 同上；通过 `structuredContent` 与 `ui://` 单文件 HTML（~203 KB，远低于 10 MiB 上限）交付；默认拒绝外部网络与持久化浏览器存储，所有持久化留在宿主端。 | 手动打开入参 `{}` 实测返回 `bindState: "unbound"` 与候选列表；显式传参或下拉选择后绑定。 | 自包含单文件 `text/html;profile=mcp-app`，零远程字体/CDN、零 `.tmp/` 依赖。 |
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

## 5. 验收矩阵当前状态（严格区分四种口径）

| 验收项 | 合成测试 / 自动化校验 | 打包产物冒烟校验 | IDE 隔离实机宿主 | Desktop App 隔离实机宿主 |
| --- | --- | --- | --- | --- |
| **M1–M2**（板块顺序、窄栏响应、焦点返回） | 已通过（`desktopPlugin.test.js` + CSS 响应式与弹窗焦点逻辑） | 已通过（VSIX 63 项 / 桌面 HTML 203 KB） | 待授权隔离实机截图验证 | 待授权隔离实机截图验证 |
| **M3–M4**（D2 绑定隔离、真实零/缺失/未知口径/部分覆盖） | **已通过**（`monitorCore.test.js`、`sessionReader.test.js`） | 已通过 | 待授权隔离实机验证 | 待授权隔离实机验证 |
| **N1–N3**（基线、双进程原子认领、banked/离线/预告/配置隔离、6 款预览与减动） | **已通过**（`announcement.test.js` 含双 Node 进程真实并发） | 已通过 | 待授权隔离实机验证 | 待授权隔离实机验证 |
| **H1–H2**（能力协商、空参降级、CSP 零内联 `style`、三语 i18n、零 `.tmp/`） | **已通过**（`i18n.test.js`、`desktopPlugin.test.js`、CTest 10/10、JS 107/107） | **已通过**（`.\build.ps1 -RunTests` + VSIX/桌面打包 `require` 与 stdio 实测） | 待授权隔离实机验证 | 待授权隔离实机验证 |

> **完成口径说明**：当前「合成测试通过」与「编译打包冒烟通过」均已闭环（CTest 10/10 + JS 单测 107/107 + VSIX 714.2 KB 零 `.tmp/` + 桌面 MCP App stdio 冒烟通过）；「IDE 宿主隔离实机通过」与「桌面宿主隔离实机通过」需在获得单独许可后于隔离副本中执行，本轮不以合成测试代替实机宿主签收。
