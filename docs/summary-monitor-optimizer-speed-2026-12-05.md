# 会话概览 / 会话监控：语义优化与吐字速度改版（2026-12-05）

> 对应提交：`8e36c16` `8fae054` `a500f59` `e3d5370` `3c96ded` `fd70a5a` `a574eb2`
> 口径：**口径 A**——内置模型（Antigravity 自带，经语言服务器 `GetModelResponse` 调用）的语义优化消耗计入「会话 / 今日 / 区间」合计；第三方模型的消耗单独计算、不计入。
> 依据：内置调用不产生会话记录（实测见记忆 `ls-internal-model-rpc`），并入不会重复计算。

## 一、会话概览（聊天页弹层）

| 改动 | 位置 |
|---|---|
| 语义优化区块移到概览**最底部**；本会话视图**默认折叠**（标题下一行摘要），新对话今日视图默认展开 | `summary-page.js` `topBody` / `todayBody` / `optUsageView` |
| 展开后按来源分两组：内置模型（计入会话）、第三方模型（单独计），每组次数 / Token / 折算费用 / 耗时 + 细构成条；再附来源·模式、最近记录、口径说明 | `optGroupView` |
| 合计并入内置语义优化：Token、构成、折算费用；请求数仍是聊天轮次；副标题注明「含语义优化 …」 | `summary-core.js` `mergeOptBuiltin`；`sessionData` / `todayData` / `periodData` |
| 第三方费用：models.dev **官方条目**公开价（`model-catalog.js` 缓存 v2 附带 `cost`，v1 旧缓存照常可用并在后台补价）；近似匹配标 ≈；说明「中转实际价格可能不同」 | `model-catalog.js` `costOfEntry` / `price`；`optimizer-usage.js` `makePricer` |
| 客户端页脚：原来的手动排查长文案改为「打开完整监控」按钮（客户端内打开 Agy-Proxy·会话监控）；额度页脚价目提示改为「编辑价目」按钮 | `monitorButton`；`onPopClick` 的 `monitor` / `prices` |
| 吐字速度：卡片可点击，弹层左侧滑出速度明细侧栏（均值 / 中位 / 最快 / 最慢 / 平均首字 / 生成总耗时 + 逐轮柱图 + 逐轮列表）；左侧放不下时覆盖弹层并显示「返回概览」；Esc 先收侧栏 | `loadSpeedTurns` / `renderSpeed` / `positionSpeed` |
| 新对话今日视图：hero 扩为 4 格（Token、费用、吐字速度今日均值、首字），数据来自 `today.avg` | `summary-data.js` `today()` |

## 二、会话监控（完整页）

- 概览新增「语义优化」卡：随时间范围切换，内置（已计入合计）/ 第三方（单独计算）两栏，次数与成功率、Token、费用、耗时、按模型明细；近 30 天没记录时不显示。
- 概览移除「当前会话活动」卡（会话概览已有同类信息），浮层页保留；概览不再为它轮询。
- 热力图日详情新增语义优化一栏（内置 / 第三方分行）。
- 口径 A 在宿主侧统一实现：`usageView.js` `mergePeriodsOpt` / `mergeDailyOpt` 调同一个 `mergeOptBuiltin`，模型表追加带「语义优化」标签的内置行。IDE 与桌面两端注入同一账本（`getOptimizerUsage`）。

## 三、用量账本（数据层）

- 每条运行记录 `parts[]` 带 `pv`（builtin/custom）；整次运行的 `provider` 以实际使用的来源为准（回退链切换后可能只用备用来源）。
- 聚合新增 `byProvider.builtin/custom`（次数、成功率、Token、耗时、费用、是否用目录价 / 近似匹配）。
- 新增按本地自然日分桶 `daily(days)`；`summary` 按需返回（会话概览轮询负载不变）。
- 保留策略由「1 MB / 2000 行」改为 **8 MB 内按时间保留 150 天**，仍超限按字节保留最新约 6 MB（热力图回看 140 天）。

## 四、输入框动画皮肤

- 根因：原实现只挂载一次（`mounted` 永不复位），宿主替换 `agent-input-box` 节点后皮肤与按钮随旧节点消失，且按钮默认只在悬停时显示。
- 修复：宿主层 `attach/unbind/teardown` 把同一画布层搬到新卡片（不重建皮肤、不重复加监听）；挂载层改为 `MutationObserver` + 每帧最多一次检查，优先可见卡片；按钮常驻（.55 透明度，悬停/聚焦/开启为 1）；`destroy` 补齐清理；顺带修复 contenteditable 读取 `value.length` 抛错导致打字反馈失效。
- 源码在预览工程 `E:/tmp/agp-input-skins`，产物由 `build-production.mjs` 生成，不手改产物。

## 五、验证

- JS 单测 461 项：460 通过、0 失败、1 项为项目原有跳过。新增覆盖：按来源拆分与费用、回退后来源归属、按天分桶、缓存 v1→v2、`mergeOptBuiltin`、今日均值、`speedTurns`、`/v1/turns` 路由、用量视图合并与概览渲染、活动卡归属。
- `build.ps1` Release x64 成功（EXIT=0），VSIX 逐项核对含全部改动（summary-page / summary-core / monitor-pages / input-skins / usageView / 桌面插件副本）。
- 真机：隔离 IDE 副本（robocopy + 独立 user-data / extensions，禁用客户端探测与自更新），CDP 实测：
  - 会话视图：语义优化在最底、默认折叠、摘要一行、展开两组正确；页脚为「Open full monitor」；
  - 速度侧栏：37 轮、37 柱、摘要数值齐全，覆盖模式正确；点击侧栏不关弹层；Esc 只收侧栏、弹层仍在；
  - 新对话视图：语义优化在最底且默认展开、分组正确；今日均值存在；
  - 监控页：概览无「当前会话活动」，出现「语义优化」卡（内置 / 第三方两栏与说明）；
  - 皮肤：切换「新对话 → 已有会话 → 新对话」后按钮唯一、位于可见输入框内、皮肤层 canvas 在；关闭态同样跟随；
  - 数据桥：`/v1/turns` 只返回数值（无正文）、非法 ID 400；`/v1/optimizer/usage` 带 `byProvider`；`/v1/today` 带 `avg`。
- 副本验收后已关闭全部进程并确认无残留，真机 IDE / 客户端未被触碰。

## 六、未验证与风险

- 桌面客户端页脚按钮（客户端内跳转会话监控）与客户端侧「语义优化」卡依赖桌面插件新版，未在真实客户端热注入验证；客户端侧代码与 IDE 共用同一份页面与视图模块，风险集中于 `openNavView` 路由可用性（已有侧栏同类入口）。
- 真实第三方 `usage` 口径差异（部分中转 `input_tokens` 是否含缓存）沿用原有解析，未变。
- models.dev 只有转售条目的模型仍按「无匹配价目」显示，不猜价。

## 七、后续（本轮未做，需另行确认）

1. **账号页**：`GetUserStatus` 只读实测、账号信息展示、多窗口额度按账号分组、客户端左下角账号入口。
2. **请求事件**：7 天请求日志（`~/.gemini/antigravity-proxy/request-log/YYYYMMDD.jsonl`）、关键字搜索、请求 / 响应查看器。聊天侧原始 HTTP 体拿不到（DLL 只见 TLS 密文），只能给元数据；语义优化请求可完整记录。
3. **多账号登录与切换**：涉及冒用 OAuth client 与凭据存储，高风险，单独决策。
