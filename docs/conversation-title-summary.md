# 会话摘要位（Agent 聊天框标题行 / 输入框旁）

在 Antigravity IDE 右侧 Agent 聊天框里原位显示当前会话的监控数据：

- **标题行摘要**（New Chat 按钮一行，紧跟会话标题）：本会话数据，默认「输入 · 输出 · 上下文占用」。点开是「会话概览」面板。
- **输入框旁摘要**（模型选择与发送按钮之间）：账户与用量数据，默认「5h 额度 · 周额度 | 吐字速度 | 今日 Token」。点开是「额度与用量」面板。
- 两个面板右上角的调节按钮可以切换 **A 文字 / B 胶囊 / C 图标 / D 进度条** 四种风格、切换「万/亿 · K/M」单位、勾选并排序常显字段。

样式稿：[docs/demos/conversation-summary-styles.html](demos/conversation-summary-styles.html)（模拟数据，可直接用浏览器打开）。

---

## 1. 实现链路

宿主没有给第三方扩展开放“在标题行显示摘要、并随面板切换会话”的接口（`antigravityExtensibility` 只有写入类接口，Hook 里的 `conversationId` 指正在执行的会话，不是前台会话）。所以由 DLL 让 IDE 主进程把摘要脚本注入聊天页：

```
version.dll（DllMain，IDE 主进程）
  └─ 把 resources/app/package.json 的 "main" 指向 ./out/agp-summary-entry.mjs
       entry：import "./agp-summary-hook.cjs"; import "./main.js";   ← 静态导入，保证都在 app ready 之前执行
       hook ：监听 did-frame-finish-load，只认 http://127.0.0.1:<端口>/…?extensionView=true 的聊天页
              另：设置页（/settings-standalone）加载后按 i18n-pref.json 注入界面翻译（见下文「设置页界面翻译」）
              读取 ~/.gemini/antigravity-proxy/summary-bridge/bridge-<pid>.json（插件登记）
              → webFrameMain.executeJavaScript(summary-core.js + summary-page.js)
聊天页（jetski iframe）
  └─ summary-page.js：每个标题栏一个窗格
       会话 ID：该窗格 React 组件自身的 cascadeId（按窗格隔离；切换会话、New Chat 立即跟随）
       会话数值：带随机令牌请求插件数据桥 http://127.0.0.1:<桥端口>/v1/session?id=…
       额度：直接调用宿主页面自己的 cloudCodeService.retrieveUserQuotaSummary（与菜单 View Usage 同一接口）
插件（扩展宿主）
  └─ lib/summaryBridge.js：本机回环 HTTP 数据桥；shared/summary-data.js：只读会话库数值
```

| 文件 | 作用 |
|---|---|
| `src/ide/ConversationSummaryPatch.cpp/.hpp` | DllMain 阶段改写 / 还原 IDE 入口（Win32 文件读写） |
| `src/ide/ConversationSummaryLogic.hpp` | 纯逻辑：定位并替换 `main`、校验原入口、生成入口脚本 |
| `src/ide/ConversationSummaryHookJs.hpp` | 入口模板与主进程钩子脚本原文（单测会提取后用 Node 校验） |
| `resources/shared/summary-core.js` | 字段注册表、配置校验、格式化、额度归一化（插件与页面共用） |
| `resources/shared/summary-data.js` | 读取 `conversations/<id>.db` 的 `gen_metadata` 与 `steps.metadata` |
| `resources/ide-extension/lib/summaryBridge.js` | 数据桥（127.0.0.1 随机端口 + 令牌） |
| `resources/ide-extension/media/summary-page.js` | 页面注入脚本（摘要、面板、自定义、自适配） |
| `tests/test_conversation_summary.cpp`、`resources/ide-extension/test/summary.test.js` | 单测 |

## 2. 关键决策与原因

| 决策 | 原因 |
|---|---|
| 在 DllMain 里**同步**改写入口 | Electron 启动后很快就读 `package.json`，后台线程赶不上；这里只做几个小文件读写，不加载其它 DLL |
| 改 `package.json` 的 `main`，不改 `out/main.js` 或 workbench 文件 | `package.json` 和 `out/` 下新增文件都不在 `product.json` 的 checksums 清单里，不会触发“安装已损坏”提示；只改一个字段，原文其余字节不变 |
| 入口用 `.mjs` + 两条**静态** import | ESM 的动态 import / 顶层 await 可能晚于 `ready` 事件，静态导入能保证钩子和原入口都在 `ready` 之前执行 |
| 会话 ID 取窗格组件的 `cascadeId` | 地址栏只代表其中一个窗格；组件属性按窗格隔离，切换会话立即变化；多窗格时不用地址栏兜底 |
| New Chat 以“该会话没有生成记录”判定 | 宿主给空白会话也分配了 cascadeId，标题也可能一直叫 New Chat，只有数据能区分 |
| 会话数值按会话 ID 缓存，渲染时按窗格当前 ID 取 | 迟到的旧会话结果只会写进旧会话自己的缓存，不可能显示到已切换的窗格上（防串号） |
| 额度由页面调用宿主自身接口 | 宿主接口需要宿主的令牌，插件拿不到；页面里调用由宿主自行处理凭据，插件不接触任何凭据 |
| 数据桥：随机端口 + 24 字节令牌 + Host / Origin 校验 | 只给本机聊天页用；令牌只写在当前用户目录的登记文件里，读完即从页面全局删除；Host 校验防 DNS 重绑定 |
| 操作（打开监控、编辑价目）发给全部数据桥，只有获得焦点的窗口执行 | 每个 IDE 窗口有自己的扩展宿主，主进程无法把聊天页对应到扩展宿主；用户点击时所在窗口一定是焦点窗口 |
| 会话库缓存指纹包含 `<id>.db-wal` | 宿主先写 WAL，检查点前主库 mtime 与大小都不变；不算 WAL 时刚结束的一轮要几十秒后才出现 |
| 默认不读正文 | 与 `session-reader.js` 一致：只读 `gen_metadata` 数值与 `steps.metadata` 时间戳，不读 `step_payload`；例外只有桌面端的两处，都受 `clientMcpDetail` 控制（默认开启，可在设置里关闭）：「步骤内 MCP 调用详情」与 Token 统计里的「技能读取次数」（见第 4 节）；IDE 端不读正文 |
| 设置只写改动项，改回默认值时删除该项 | 切换风格时不顺带写入字段清单，`settings.json` 保持干净 |

## 3. 数据来源

| 字段 | 来源 |
|---|---|
| 输入 / 输出 / 缓存读取 / 思考 Token、请求轮数、逐轮柱图 | 本地 `gen_metadata` |
| 吐字速度（输出 ÷ 解码耗时）、首字时长、缓存命中 | 本地 `gen_metadata` |
| 上下文占用与上限 | 本地 `gen_metadata`（宿主记录的上下文窗口） |
| 今日 Token、今日各模型占比 | 本地：今天修改过的会话库里、时间戳落在今天的生成记录（本机所有客户端） |
| 5 小时 / 每周额度（所有分组）与重置时间 | 宿主 `retrieveUserQuotaSummary` |
| 折算费用 | 估算：默认使用内置 Gemini 价目（`resources/shared/summary-core.js` 的 `DEFAULT_PRICES`，美元 / 百万 Token，Standard 档文本口径，2026-11-30 对照 https://aistudio.google.com/docs/pricing），设置里 `prices` 的同名项覆盖内置；开启 `priceSync`（默认开）后，每天从 models.dev 同步一次 Google / Anthropic 官方价目，优先级为 用户 `prices` > 同步价目 > 内置默认，同步失败静默回退；未收录的模型不计入并标记 partial，仅供参考 |

上下文按类别（系统提示词 / 技能 / 工具定义 / 消息等）的拆分已在第 4 节「Token 统计」实现，数据来自 `gen_metadata` 里的明细，不读正文。没有做的：子智能体各自的上下文窗口行。

## 4. 设置

插件设置（`settings.json`，面板里的自定义会写回这里）：

| 设置项 | 默认 | 说明 |
|---|---|---|
| `antigravityProxy.summary.enabled` | `true` | 关闭后插件停掉数据桥，页面上的摘要随即移除 |
| `antigravityProxy.summary.style` | `"a"` | `a` 文字 / `b` 胶囊 / `c` 图标 / `d` 进度条 |
| `antigravityProxy.summary.unit` | `"cn"` | `cn` 万/亿，`en` K/M/B |
| `antigravityProxy.summary.titleFields` | `["io","ctx"]` | 可选 `io ctx tps hit total ttft cost`，顺序即窄宽度下的保留优先级 |
| `antigravityProxy.summary.usageFields` | `["q5","qw","tps","today"]` | 可选 `q5 qw tps today todayCost qOther` |
| `antigravityProxy.summary.priceSync` | `true` | 每天从 models.dev 同步一次模型价目（只采用 Google / Anthropic 官方条目）；关闭后不联网，也不使用已缓存的同步价目 |
| `antigravityProxy.summary.prices` | `{}`（实际生效的是内置默认价目、同步价目与此项合并，同名以此项为准） | 例：`{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

DLL 设置（IDE 目录下的 `config.json`）：

```json
{ "ui": { "conversation_summary": false } }
```

设为 `false` 后重启 IDE：DLL 把 `main` 还原为原入口并删除两段脚本。默认 `true`。

### 步骤内 MCP 调用详情（桌面客户端，默认开启）

桌面客户端的摘要面板里有独立开关 `clientMcpDetail`（存于桌面插件的 `summary-settings.json`，不在 IDE 的 `settings.json`），默认开启（可在设置里关闭）。开启时，「会话概览」的「当前会话活动」里会列出最近的 MCP 调用，点开某条才显示参数与返回值。

- 数据通道：桌面数据桥的 `GET /v1/mcp-calls?id=<会话 ID>`，仅桌面桥提供；开关关闭返回 403，会话 ID 非法返回 400，IDE 桥返回 404；固定按 desktop 根读取。
- 读取范围：会话库 `steps` 表里 `step_type=132` 且工具名为 `call_mcp_tool` 的步骤，回看最近 96 个工具步骤，最多返回 24 条；单步正文超过 1 MB 直接跳过。
- 字段位置（来自对真实会话库的只读探查，未见宿主文档，宿主升级后需复核）：`step_payload` 为 protobuf，`5.4.3` 是含 `ServerName` / `ToolName` / `Arguments` 的 JSON，`140.2.6.2.3` 是返回文本。
- 隐私：即读即用，不缓存、不落盘；键名像凭据（apiKey、token、password、secret、authorization、cookie 等）的值整体遮蔽，文本里形如 `key=value` 的凭据与 Bearer 令牌也会遮蔽；参数与返回值各自最多 8000 字符，超出截断并标注。
- 未验证：探查的会话库里没有失败调用样本，`errored` 目前只按 `error_details` 列是否非空判断。
- 界面只用 DOM API 构建（`textContent`），不使用 `innerHTML`；切换会话时同步清空，避免上一会话内容残留。

### Token 统计（会话概览，IDE 与桌面客户端）

「会话概览」里的 Token 统计用环形图展示本会话各类内容占用的 Token，右上角是缓存命中率（两位小数），下方是步骤类型分布。

- 数据通道：数据桥的 `GET /v1/token-breakdown?id=<会话 ID>`，桌面桥与 IDE 桥都提供；桌面桥固定按 desktop 根读取，IDE 桥不传范围（取各根里最新的一份，与 `/v1/session` 同口径）；会话 ID 非法返回 400，缺令牌返回 401。
- 读取范围：`gen_metadata`（逐请求的上下文构成与实测上下文占用）、`steps.metadata`（哪些步骤是模型请求）、`steps.step_type`（只数个数）。不读正文列，唯一例外见下面的「技能读取次数」。
- 口径（估算）：每次请求的上下文 = 固定部分 + 当时已存在的消息。固定部分取最近一次请求的明细并视为每次相同，乘以请求数；消息按所属步骤序号计入它存在期间的每一次请求；一条助手消息里的正文、工具调用与思考只能按字节占比拆分，所以各项都标 ≈。归类：系统提示词 = System Prompt + Rules，技能注入 = Skills + Plugins，工具定义 = Tools + Mcp Tools + Subagents，用户消息 = 以固定标记开头的用户消息，注入内容 = 其余系统注入的消息，工具调用 = 工具返回的消息加上助手消息里的调用部分。
- 校正：宿主压缩过上下文的长会话里，压缩前的请求带的消息已不在最后一次请求的消息列表里，累计会偏低。以每次请求实测的上下文占用为准，缺的部分单独记入「其他（含已压缩的早期消息）」，不按比例摊到别的分类；差距不超过实测上下文的 2% 与 64 Token 中较大者时视为误差忽略。同一生成序号对应多个步骤（压缩时会重复出现）只算一次请求，取最后一个步骤。
- 核对：对 3 个真实会话库核对，总量与各轮实测上下文之和的差距不超过 0.01%。
- 「当前会话活动」里的数值：压缩次数 = `step_type=23` 的步骤个数；技能读取次数 = 工具名以 read 或 view 开头、参数含 `SKILL.md` 的工具步骤个数，只回看最近 1500 个工具步骤，只在内存里比对，不返回、不缓存任何正文，仅桌面端且 `clientMcpDetail` 开启时统计（关闭或在 IDE 端为未知，此时不查询正文列）；Rules 显示固定占用的 Token 数（库里没有条数）。
- 子智能体：桌面端概览里的「其中子智能体」是直系子智能体各自会话库的 Token 合计（`/v1/session`，只读数值列）及占本会话的比例；一个都没取到就不显示该卡片。
- 待复核：步骤类型 14 / 15 / 101 / 132 / 23 的含义、固定项的标签名、技能读取口径都来自对真实会话库的只读探查，宿主没有公开文档，宿主升级后需复核。部分旧的 IDE 会话库的步骤元数据里没有模型请求标记（请求数为 0），这类库显示「无数据」，原因未查明。
- 性能：最大会话库（约 15 MB、73 次请求）单次约 18 到 37 毫秒，不加缓存；概览打开时随活动数据每 10 秒刷新一次（同一会话 8 秒内去抖）。弹层的重建指纹只用内容、不含采样时间，避免整体重建丢掉悬停提示与滚动位置。

### 设置页界面翻译

IDE 钩子在设置页（路由 `/settings-standalone`，与聊天页同属本机 hub 页面）加载后，还会按 `~/.gemini/antigravity-proxy/i18n-pref.json` 的语言注入界面翻译：`zh-cn` / `ru` 注入词典，`off` 还原英文。翻译引擎与词典的路径取自插件写下的常驻登记 `client-hook.json`，只接受插件目录内的固定文件名。

- 与摘要共用 `ui.conversation_summary` 开关：关闭后 IDE 入口还原，钩子随之不再加载。
- 只翻译设置页，聊天页不翻译，避免聊天正文里相同的短词被改动。
- 语言偏好或登记文件变化时，钩子会向已打开的设置页重新下发。
- 语言跟随插件的 `antigravityProxy.language`（默认 `auto`）：中文界面为 `zh-cn`，俄文为 `ru`，英文为 `off`，识别不了时回落简体中文。
- 新 DLL 需要放进 IDE 目录并重启 IDE 才会更新钩子；词典是种子词典，未收录的文案仍显示英文。

## 5. 安全与回退

- 改写顺序：先写钩子与入口并回读校验，最后才改 `package.json`；任一步失败都保持原入口。
- 改写前把原文件备份为 `resources/app/package.json.agp-backup`；入口文件第 3 行记录原入口（`// agp-original-main: ./out/main.js`）。
- 已改写但入口文件丢失时，DLL 依次用入口标记、备份、默认 `./out/main.js` 找回原入口并重新生成，避免 IDE 起不来。
- IDE 升级会覆盖 `package.json`，下次启动自动重新改写。
- 手动还原：把 `package.json` 的 `"main"` 改回 `"./out/main.js"`（或用备份覆盖），删除 `out/agp-summary-entry.mjs` 与 `out/agp-summary-hook.cjs`。
- 钩子内部任何异常都吞掉；没有可用数据桥时只清理页面上的摘要，不注入任何东西。

## 6. 验收记录（2026-11-29，Antigravity IDE 2.6.0 / VS Code 1.107.0 / Electron 39.2.3，真机）

场景：同一工作区两个窗口，A=`167646d9…`、B=`be9b088d…`，标题都是「TCP 三次握手解释」，指标不同（A 输出 1,023，B 输出 2,721）。

| 步骤 | 结果 |
|---|---|
| 1. 两个窗口分别显示 A、B | 通过：窗口一「1.7万 / 1,023 · 上下文 5%」，窗口二「输入 2万 · 输出 2,721 · 上下文 5%」 |
| 2. B 在窗口二继续输出，窗口一保持 A | 通过：12 秒内每秒采样，窗口二显示运行中，窗口一始终是 A 的数字 |
| 3. 窗口一只点击切到 B（不发消息） | 通过：点击后 187 ms 摘要变为 B 的数字 |
| 4. 点 New Chat，旧数字立即消失，A 的迟到结果不回显 | 通过：会话读取人为延迟 4 秒；点击后 215 ms 摘要消失，之后 6 秒内保持隐藏 |

其它检查：四种风格、两个面板与自定义页实机截图；面板宽度 300 / 360 / 420 / 484 px 依次降级为「图标 / 简写 / 逐段收起 / 完整」，模型选择按钮不被挤压；键盘 Enter 打开、焦点进入面板、Tab 在面板内切换、Esc 收起并把焦点还给摘要；与其它注入工具（词格按钮）共存；多窗口时登记文件随扩展宿主增减，钩子自动重新下发。

## 7. 已知限制与风险

- **依赖宿主页面结构**：`@container/titlebar`、`.agy-composer-footer`、`data-testid` 与 React 组件的 `cascadeId` 属性都不是公开接口，IDE 升级后可能失效。失效时只是摘要不显示，不影响聊天。
- **依赖入口改写**：IDE 启动会先加载钩子。钩子已做异常隔离，入口丢失时 DLL 会自愈；仍建议遇到 IDE 启动异常时先用第 5 节的方法还原。
- 额度来自宿主自身接口，宿主刚启动时可能拿不到，页面每 10 秒重试直到成功。
- 跨窗口时宿主自己的会话列表不会实时同步（另一个窗口新建的会话要重载窗口后才出现在列表里），这是宿主行为，与摘要无关。
- 页面文案支持中 / 俄 / 英三语，跟随 `antigravityProxy.language`；读不到或识别不了的语言回落简体中文。
- 折算费用只是按内置价目（可被设置覆盖）估算；Antigravity 实际按额度计费。内置价目不含音频输入与缓存存储费，3.1 Pro 只按 ≤200k 提示档计价，带促销期的模型按促销结束后的标准价计价，历史请求可能偏高或偏低。

## 8. 排障

- 账号未知不表示已退出。先打开聊天页并刷新；在支持切换的版本上，可主动选择「核验并保存当前登录」。核验会保存当前登录的本机加密副本，明确已退出时只恢复已保存账号的切换入口。身份不明时暂不允许切换或移除，多个窗口来源冲突时请先消除冲突。不要公开登录资料或完整调试输出。
- 桌面标题栏的概览和用量应紧挨工具栏。反馈偏位时请注明窗口宽度、是否悬浮，并提供 `window.__agpSummary?.layout()` 的布局快照，不需要会话正文。
- 主进程钩子日志：`~/.gemini/antigravity-proxy/summary-bridge/main-hook.log`
- 插件登记：同目录 `bridge-<扩展宿主 pid>.json`（含随机令牌，只给当前用户读写）
- DLL 日志：搜索「会话摘要位」
- 页面状态（开发者工具中选中聊天页 iframe）：`window.__agpSummary.debug()`，返回窗格 ID、适配结果、数据桥数量（不含令牌）
