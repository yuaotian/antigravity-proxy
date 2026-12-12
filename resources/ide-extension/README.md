# Antigravity Proxy

**[Features](#features)** · [Getting started](#getting-started) · [Conversation summary](#conversation-summary-in-the-agent-chat) · [Screenshots](#screenshots) · [Install](#install) · [简体中文](#简体中文) · [Русский](#русский)

Companion extension for **Antigravity IDE on Windows**.

It shows the proxy/patch status, egress IP and ISP, Gemini/Antigravity reachability, live logs and a visual
`config.json` editor. If an IDE update removes the proxy patch, the extension restores it from its bundled
payload on the next start.

Using Antigravity via **ACP** in JetBrains, Zed or VS Code? Click **ACP Proxy for Other Editors** in the
sidebar: the extension finds `agy acp` / the ACP Registry `agy_acp_server.exe`, deploys the `agy-acp-proxy.exe`
launcher and writes (JetBrains) or copies (Zed / VS Code) the agent config so those agents use the proxy too.

**Conversation summary at a glance** — in the Agent chat, click the title row or the spot beside the model picker (screenshots use the Chinese UI; the panels follow your language setting).

<table>
  <tr><td colspan="3"><b>Antigravity IDE</b></td></tr>
  <tr>
    <td align="center" width="25%"><img src="https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/ide-extension/ide_%E4%BC%9A%E8%AF%9D%E6%A6%82%E8%A7%88.png" alt="IDE session overview" width="220"/><br/><sub>Session overview (title row)</sub></td>
    <td align="center" width="20%"><img src="https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/ide-extension/ide_%E9%A2%9D%E5%BA%A6%E4%B8%8E%E7%94%A8%E9%87%8F.png" alt="IDE quota and usage" width="170"/><br/><sub>Quota &amp; usage (beside the model)</sub></td>
    <td valign="top">
      <ul>
        <li><b>Title row</b>: input · output · context usage; click for the <i>Session overview</i> with token mix (ring chart), per-turn usage, context window, cache hit, time to first token and a cost estimate;</li>
        <li><b>Beside the model picker</b>: 5-hour / weekly quota, output speed, tokens today; click for <i>Quota &amp; usage</i> with quota per model group, usage for today / this session / 3, 7, 30 days and the share by model;</li>
        <li><b>Customizable</b>: four styles, 万 / 亿 or K / M units, tick and reorder fields;</li>
        <li><b>Cost estimate</b>: built-in prices, synced from models.dev once a day; your own prices win.</li>
      </ul>
    </td>
  </tr>
  <tr><td colspan="3"><b>Desktop client (Antigravity.exe)</b></td></tr>
  <tr>
    <td align="center" width="25%"><img src="https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/cli-extension/cli_%E4%BC%9A%E8%AF%9D%E6%A6%82%E8%A7%88.png" alt="Desktop client session overview" width="190"/><br/><sub>Session overview</sub></td>
    <td align="center" width="20%"><img src="https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/cli-extension/cli_%E9%A2%9D%E5%BA%A6%E4%B8%8E%E7%94%A8%E9%87%8F.png" alt="Desktop client quota and usage" width="190"/><br/><sub>Quota &amp; usage</sub></td>
    <td valign="top">
      <ul>
        <li><b>Same summary</b>: also in the desktop client (the desktop monitor plugin must be connected); each panel can sit in the title bar, beside the model, in the input box or docked on the right;</li>
        <li><b>Floating panels and sidebar</b>: the right sidebar opens automatically when the AI starts working; the side card shows run progress and subagents with their own tokens and cost;</li>
        <li><b>Token breakdown</b>: a ring chart of system prompt, skills, tool definitions, tool calls and more, plus compaction count, skill reads and the subagent share;</li>
        <li><b>MCP call details</b>: click a call to see its parameters and return value; on by default, can be turned off in settings.</li>
      </ul>
    </td>
  </tr>
</table>

## Features

- **Status bar and sidebar** — one status-bar item always shows the most urgent state (patch missing, config error, pending restart, proxy port, reachability); its hover card adds egress IP / ISP, Gemini state and update info. The *Antigravity Proxy* activity-bar view shows status cards, quick actions and a compact live log.
- **Visual proxy settings** — edit `config.json` in a form instead of by hand. Saves are validated with the same rules as `config-web.html`, written atomically and backed up first. *Test connection* runs a full tunnel check (handshake → auth → CONNECT).
- **Local proxy scan** — finds SOCKS5 / HTTP proxies from the current config, the IDE `http.proxy`, the system proxy, `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` and common ports.
- **Patch guard** — if an IDE update removes `version.dll` / `config.json`, the extension restores the missing files from its bundled copy on the next start (existing files are never overwritten). Restart the IDE afterwards.
- **Egress IP and Gemini / Antigravity check** — a three-layer check (network, Gemini API region, Antigravity session), so an available Gemini API is never mistaken for an available Antigravity.
- **Live logs** — a bottom-panel log window with level filter, search, pause and copy.
- **Session monitor** — *Open Session Monitor* shows token usage, cost estimates, prices and summary settings for your conversations (read-only).
- **Conversation summary in the Agent chat** — token, context, speed and quota figures right in the chat title row and next to the model picker (see below).
- **ACP proxy for other editors** — makes `agy acp` used by JetBrains, Zed or VS Code go through the proxy.
- **Extras** — agy terminal with proxy, PowerShell 7 installer, desktop client patch check (Antigravity.exe), desktop UI translation (Simplified Chinese / Russian) and desktop shortcut helpers.
- **Self-update** from GitHub Releases, verified against `SHA256SUMS.txt` before install.
- English, Simplified Chinese and Russian UI.

## Getting started

1. Install the extension (see [Install](#install)) and reload the window. It works together with the `version.dll` patch from the same release; if the DLL or `config.json` is missing, the extension offers a one-click restore from its bundled copy.
2. Click the **Antigravity Proxy** icon in the activity bar, then the **Open Proxy Settings** icon in the view title. On the first run an onboarding card scans for local proxies and fills in a candidate for you (it never saves automatically).
3. Set the proxy address and port, press **Test connection**, then **Save**.
4. Run **Restart IDE to Apply Proxy Settings** (the DLL only reads `config.json` when the process starts). The status bar then shows `Proxy <port>`; hover it for egress IP, Gemini and update details.
5. Every action is also in the Command Palette — type `Antigravity Proxy`.

## Conversation summary in the Agent chat

With the bundled `version.dll`, the Agent chat shows live figures for the current conversation (restart the IDE once after installing the DLL):

- **Title row** — beside the conversation title; shows input · output · context usage by default. Click it to open the *Session overview*: token mix, per-turn usage, context window, cache hit, time to first token and a cost estimate.
- **Beside the model picker** — shows the 5-hour quota · weekly quota · output speed · tokens today by default. Click it to open *Quota & usage*: quota per model group with reset times, usage for today / this session / the last 3, 7 and 30 days, and the share by model.
- **Make it yours** — in either panel use the tune button to choose a style (A text, B pills, C icons, D meters), switch the number unit (万 / 亿 or K / M) and tick or reorder the fields. When the chat is narrow, the last fields fold first.

Except for the MCP call details and the skill-read count in the token breakdown below (desktop client only, on by default and can be turned off), only numbers are read from your local session database (never prompts or replies); quota comes from the IDE's own quota API. Cost is an estimate in USD per million tokens; Antigravity bills by quota, so treat it as a reference.

| Setting | Default | Meaning |
|:--|:--|:--|
| `antigravityProxy.summary.enabled` | `true` | Show the summary in the Agent chat |
| `antigravityProxy.summary.style` | `a` | `a` text, `b` pills, `c` icons, `d` meters |
| `antigravityProxy.summary.unit` | `cn` | `cn` = 万 / 亿, `en` = K / M / B |
| `antigravityProxy.summary.titleFields` | `["io", "ctx"]` | Any of `io` `ctx` `tps` `hit` `total` `ttft` `cost`, in priority order |
| `antigravityProxy.summary.usageFields` | `["q5", "qw", "tps", "today"]` | Any of `q5` `qw` `tps` `today` `todayCost` `qOther` |
| `antigravityProxy.summary.priceSync` | `true` | Sync model prices from models.dev once a day |
| `antigravityProxy.summary.prices` | `{}` | Your own prices (USD per million tokens), e.g. `{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

**Model prices.** Priority: your own `summary.prices` > prices synced from models.dev > built-in defaults. The sync runs at most once a day, only reads the official Google and Anthropic entries, goes through your configured proxy when there is one, and fails silently — the cached or built-in prices are used instead. Models without a matching price show no cost. Set `summary.priceSync` to `false` to turn the sync off.

**Antigravity desktop client.** The same summary can appear in `Antigravity.exe` (the desktop monitor plugin must be connected). Its settings are separate and live in the panel's tune button: placement of the Session overview and of Quota & usage (each one independently: title bar, beside the model, input box or docked on the right), floating panels, auto-show progress and subagents, pinned progress, daily price sync and *MCP call details*.

**MCP call details** (desktop client, on by default; turn it off in the panel's tune button). When on, the *Activity* section of the Session overview lists recent MCP calls; click one to see its parameters and return value. This reads the step content from the local session database, only on demand; nothing is cached or written to disk, secret-looking fields (API keys, tokens, passwords) are masked and long values are truncated.

**Token breakdown** (IDE and desktop client). The Session overview shows a ring chart of where this session's tokens go: system prompt, user messages, skills, thinking, tool definitions, injected content, tool calls and replies, plus the cache hit rate and the number of steps by type. Only numbers, step metadata and step-type counts are read from the local session database, never prompts or replies. Values are per-request estimates (shown with ≈); in long sessions whose context was compacted, the earlier history is grouped under Other. In the desktop client the Activity section also shows how many times skill files were read, the tokens held by rules and the number of compactions, and the overview adds an Of which subagents card. The skill-read count is the one exception that looks at step content in memory (nothing is returned or cached); it follows the MCP call details switch and is unknown in the IDE.

## Screenshots

Screenshots of the conversation summary panels are in the overview near the top of this page; only the live log window is pictured here.

**Live log window**

| English | 简体中文 | Русский |
|:--:|:--:|:--:|
| ![English UI](https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/ide-extension/logview.png) | ![简体中文界面](https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/ide-extension/logview.zh-cn.png) | ![Русский интерфейс](https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/images/ide-extension/logview.ru.png) |

## Install

### Option 0: let an AI install it for you (easiest for beginners)

**Not comfortable with the command line?** Copy the whole prompt below and send it to the AI assistant you already use (ChatGPT, Claude, Gemini, ...). A client that can run commands does the work for you; a chat-only AI walks you through it step by step. Fill in the `____` placeholders, or leave them as they are and let the AI look them up.

```text
You are my Windows install assistant. Please install Antigravity-Proxy (a patch that lets Antigravity use a proxy without TUN mode), step by step, and tell me the result when you are done.

[Project] https://github.com/yuaotian/antigravity-proxy (Windows only; supports Antigravity IDE / desktop / CLI)
[My setup] Installed products: IDE / desktop / CLI (detect them if I am not sure); my proxy address and port: ____ (if I do not know, help me find the port of my local proxy app)

[Steps]
1. Open PowerShell (normal privileges are fine) and run the online installer:
& { [Net.ServicePointManager]::SecurityProtocol=3072; $s=$null; foreach($x in @('https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://gh-proxy.com/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://wget.la/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1')){try{$r=[Net.WebRequest]::Create($x); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if($t -and $t.Contains('exit $script:ExitCode')){$s=[scriptblock]::Create($t); Write-Host $x -ForegroundColor DarkGray; break}}catch{}}; if(-not $s){throw 'Failed to download install script (direct and mirrors unreachable)'}; & $s @args }
   Install only one product: add -Product ide (or desktop / cli) at the end; skip the prompts: add -Yes.
2. The script detects the installed Antigravity products, downloads the release package, verifies it and deploys it. Download order: local proxy -> mirrors -> direct. Mirrors: https://gh-proxy.com/ , https://wget.la/ , https://rapidgit.jjda.de5.net/ , https://fastgit.cc/ , https://github.ednovas.xyz/
3. If the script fails: open https://github.com/yuaotian/antigravity-proxy/releases , download the latest release package (x64 or x86 to match the system), unzip it and run doctor.ps1 -Action Setup from the package in PowerShell.
4. IDE extension only: search for Antigravity Proxy in the Extensions view of Antigravity IDE, or open https://open-vsx.org/extension/yuaotian/antigravity-proxy ; or append -ExtensionOnly -Yes to the command in step 1.
5. Restart Antigravity; in the extension click Open Proxy Settings, enter my proxy address and port, press Test connection first, then Save, and restart once more.

[Rules]
- Before each step, tell me in one sentence what you are about to do; do not touch files unrelated to this project; ask me first before closing or restarting a program I am using.
- If a step fails, show me the full error text and continue with the fallbacks above; do not invent commands.
- When done, tell me in one sentence: which products were installed, the proxy address, and whether I restarted.
```

> The prompt follows this repository's online installer. Mirror availability changes; the script tries the mirrors in turn. If the AI gets stuck, see the options below.

### From Open VSX (recommended)

Open [Antigravity Proxy on Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy), or run:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

If the IDE search index has not caught up yet, download the VSIX from the Open VSX page and use
**Extensions → … → Install from VSIX**.

### From VSIX

Download `antigravity-proxy-v<version>-ide-extension-win-x64.vsix` (or `…-win-x86.vsix`, matching your IDE's architecture) from [GitHub Releases](https://github.com/yuaotian/antigravity-proxy/releases),
or `yuaotian.antigravity-proxy-<version>.vsix` from the Open VSX page, then:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension .\<downloaded-file>.vsix --force
```

Reload the IDE window after installation.

## 简体中文

**Antigravity IDE 的代理配套插件（Windows）。** 提供补丁/代理/连通状态、出口 IP 与运营商、Gemini/Antigravity
可用性、实时日志、可视化配置，以及 IDE 更新后自动恢复 `version.dll`。

在 JetBrains / Zed / VS Code 里经 **ACP** 使用 Antigravity？点击侧栏「外部编辑器 ACP 代理」，插件会自动检测
`agy acp` 与 ACP Registry 版 `agy_acp_server.exe`，部署 `agy-acp-proxy.exe` 并一键写入（JetBrains）或复制（Zed / VS Code）
Agent 配置，让这些编辑器里的 Antigravity 也走代理，全程无需终端。

**主要功能**

- **状态栏与侧栏**：状态栏只显示当前最需要处理的一项（补丁缺失、配置异常、待重启、端口、连通），悬浮卡片里还有出口 IP / 运营商、Gemini 状态和更新信息；活动栏「Antigravity 代理」视图提供状态卡片、快捷操作和紧凑日志。
- **可视化代理设置**：用表单编辑 `config.json`，保存前用与 `config-web.html` 相同的规则校验，原子写入并先备份；「测试连接」会完整走一遍隧道（握手 → 认证 → CONNECT）。
- **本机代理扫描**：从当前配置、IDE `http.proxy`、系统代理、`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` 与常用端口里找出 SOCKS5 / HTTP 代理。
- **补丁守护**：IDE 更新清掉 `version.dll` / `config.json` 后，下次启动自动从插件内置副本补回缺失文件（已存在的文件绝不覆盖），之后重启 IDE 生效。
- **出口 IP 与 Gemini / Antigravity 检测**：网络、Gemini API 区域、Antigravity 会话三层判定，不会把「Gemini API 可用」当成「Antigravity 可用」。
- **实时日志**：底部面板日志窗口，支持级别筛选、搜索、暂停与复制。
- **会话监控**：「打开会话监控面板」查看会话的 Token 用量、折算费用、价目和摘要设置（只读）。
- **Agent 聊天框会话摘要**：在聊天标题行与模型选择旁直接显示 Token、上下文、速度和额度（见下文）。
- **外部编辑器 ACP 代理**：让 JetBrains / Zed / VS Code 里的 `agy acp` 也走代理。
- **其它**：带代理的 agy 终端、PowerShell 7 安装、桌面客户端（Antigravity.exe）补丁检查、桌面界面翻译（简体中文 / 俄文）与桌面快捷方式助手。
- **自更新**：从 GitHub Release 检查新版本，安装前用 `SHA256SUMS.txt` 校验。
- 中文 / English / Русский 三语界面。

**启用与配置**

1. 安装插件后执行 `Reload Window`。插件要与同一发行包里的 `version.dll` 配合使用；DLL 或 `config.json` 缺失时，插件会提示一键从内置副本恢复。
2. 点击活动栏的「Antigravity 代理」图标，再点视图标题栏的「打开代理设置」。首次运行会出现引导卡片并自动扫描本机代理，只帮你填入候选，不会自动保存。
3. 填写代理地址和端口，点「测试连接」，再点「保存」。
4. 执行「重启 IDE 使代理配置生效」（DLL 只在进程启动时读取 `config.json`）。之后状态栏显示 `代理 <端口>`，悬浮可看出口 IP、Gemini 与更新详情。
5. 所有操作都在命令面板里，输入 `Antigravity Proxy` 即可。

**安装（Open VSX）：**

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

也可以打开 [Open VSX 页面](https://open-vsx.org/extension/yuaotian/antigravity-proxy) 下载 VSIX，在扩展视图右上角
`…` → 「从 VSIX 安装」。安装后执行 `Reload Window`。

**Agent 聊天框会话摘要**

配套的 `version.dll` 会让 Agent 聊天框实时显示当前会话的数据（安装 DLL 后重启一次 IDE）：

- **标题行**：紧跟会话标题，默认显示 输入 · 输出 · 上下文占用。点开是「会话概览」：Token 构成、逐轮用量、上下文窗口、缓存命中、首字时长和折算费用。
- **模型选择旁**：默认显示 5 小时额度 · 每周额度 · 吐字速度 · 今日 Token。点开是「额度与用量」：各模型分组的额度与重置时间，今日 / 本会话 / 近 3、7、30 天的用量，以及各模型占比。
- **自定义**：在任一面板点调节按钮，可切换风格（A 文字、B 胶囊、C 图标、D 进度条）、切换数字单位（万 / 亿 或 K / M），并勾选、排序常显字段；聊天区变窄时从末尾开始收起。

除下文的 MCP 调用详情和 Token 统计里的「技能读取次数」（都仅桌面客户端，默认开启，可在设置里关闭）外，插件只从本地会话库读取数值（不读提示词和回复）；额度来自 IDE 自身的额度接口。折算费用按 美元 / 百万 Token 估算，Antigravity 实际按额度计费，仅供参考。

| 设置项 | 默认 | 说明 |
|:--|:--|:--|
| `antigravityProxy.summary.enabled` | `true` | 在 Agent 聊天框显示摘要 |
| `antigravityProxy.summary.style` | `a` | `a` 文字、`b` 胶囊、`c` 图标、`d` 进度条 |
| `antigravityProxy.summary.unit` | `cn` | `cn` = 万 / 亿，`en` = K / M / B |
| `antigravityProxy.summary.titleFields` | `["io", "ctx"]` | 可选 `io` `ctx` `tps` `hit` `total` `ttft` `cost`，顺序即保留优先级 |
| `antigravityProxy.summary.usageFields` | `["q5", "qw", "tps", "today"]` | 可选 `q5` `qw` `tps` `today` `todayCost` `qOther` |
| `antigravityProxy.summary.priceSync` | `true` | 每天从 models.dev 同步一次模型价目 |
| `antigravityProxy.summary.prices` | `{}` | 你自己的价目（美元 / 百万 Token），例如 `{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

**模型价目**：优先级为 你手填的 `summary.prices` > 从 models.dev 同步的价目 > 内置默认价目。同步每天最多一次，只采用 Google 与 Anthropic 官方条目，有配置代理时走代理，失败静默并继续使用缓存或内置价目；没有匹配价目的模型不显示费用。把 `summary.priceSync` 设为 `false` 即可关闭同步。

**桌面客户端**：同样的摘要也可以显示在 `Antigravity.exe` 里（需要桌面监控插件已连接）。它的设置独立于 IDE，在面板的调节按钮里修改：显示位置（「会话概览」与「额度与用量」各自独立选择：标题栏、模型旁、输入框或右侧固定）、悬浮面板、AI 调用时自动显示进度与子智能体、固定显示进度、每日价目同步，以及「MCP 调用详情」。

**MCP 调用详情**（桌面客户端，默认开启，可在设置里关闭）：开启时，「会话概览」的「当前会话活动」里会列出最近的 MCP 调用，点开某一条可查看参数与返回值。这会按需读取本地会话库里的步骤内容；不缓存、不写盘，疑似凭据的字段（API Key、令牌、密码）会被遮蔽，过长内容会被截断。

**Token 统计**（IDE 与桌面客户端）：「会话概览」里新增 Token 统计，用环形图展示本会话的 Token 构成：系统提示词、用户消息、技能注入、模型思考、工具定义、注入内容、工具调用、模型回复，以及缓存命中率和步骤类型分布。数据只读本地会话库里的数值、步骤元数据和步骤类型个数，不读提示词和回复正文（唯一例外是桌面端的「技能读取次数」：它在内存里比对步骤内容，不返回、不缓存，随「MCP 调用详情」开关；IDE 端不做）；各项均为按请求累计的估算，压缩过上下文的长会话里，早期消息会归入「其他」。桌面端的「当前会话活动」里还会显示读取过技能文件的次数、Rules 固定占用的 Token 数和上下文压缩次数，概览里多一张「其中子智能体」卡片（直系子智能体各自的 Token 合计）；个别旧的 IDE 会话库里没有模型请求标记，这类会话的 Token 统计显示「无数据」。

## Русский

**Сопутствующее расширение для прокси в Antigravity IDE (Windows).** Показывает состояние патча/прокси,
внешний IP и провайдера, доступность Gemini/Antigravity, живой журнал, визуальные настройки и восстанавливает
`version.dll` после обновления IDE.

Используете Antigravity через **ACP** в JetBrains, Zed или VS Code? Нажмите «ACP-прокси для других редакторов»
на боковой панели: расширение найдёт `agy acp` / `agy_acp_server.exe` из ACP Registry, развернёт обёртку
`agy-acp-proxy.exe` и запишет (JetBrains) или скопирует (Zed / VS Code) настройки агента, чтобы он тоже шёл через прокси.

**Основные возможности**

- **Строка состояния и боковая панель** — в строке состояния всегда показано самое срочное состояние (патч отсутствует, ошибка конфигурации, нужен перезапуск, порт прокси, доступность); во всплывающей карточке — внешний IP / провайдер, состояние Gemini и сведения об обновлении. Вид «Antigravity Proxy» на панели активности содержит карточки состояния, быстрые действия и компактный живой журнал.
- **Визуальные настройки прокси** — правьте `config.json` в форме, а не вручную. Перед сохранением значения проверяются теми же правилами, что и в `config-web.html`, запись атомарная, с предварительной резервной копией. Проверка соединения проходит туннель целиком (рукопожатие → аутентификация → CONNECT).
- **Поиск локальных прокси** — находит SOCKS5 / HTTP-прокси в текущей конфигурации, `http.proxy` IDE, системном прокси, `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` и на типичных портах.
- **Защита патча** — если обновление IDE удалило `version.dll` / `config.json`, при следующем запуске расширение вернёт недостающие файлы из встроенной копии (существующие файлы никогда не перезаписываются). После этого перезапустите IDE.
- **Внешний IP и проверка Gemini / Antigravity** — трёхуровневая проверка (сеть, регион Gemini API, сессия Antigravity): доступный Gemini API не выдаётся за доступный Antigravity.
- **Живой журнал** — окно журнала в нижней панели с фильтром по уровню, поиском, паузой и копированием.
- **Монитор сессий** — команда «Open Session Monitor» показывает расход токенов, оценку стоимости, цены и настройки сводки для ваших бесед (только чтение).
- **Сводка беседы в чате Agent** — токены, контекст, скорость и квоты прямо в строке заголовка чата и рядом с выбором модели (см. ниже).
- **ACP-прокси для других редакторов** — направляет `agy acp` из JetBrains, Zed или VS Code через прокси.
- **Прочее** — терминал agy с прокси, установщик PowerShell 7, проверка патча настольного клиента (Antigravity.exe), перевод интерфейса настольного клиента (китайский / русский) и помощники для ярлыков рабочего стола.
- **Самообновление** из GitHub Releases с проверкой по `SHA256SUMS.txt` перед установкой.
- Интерфейс на английском, китайском и русском.

**Включение и настройка**

1. Установите расширение и выполните `Reload Window`. Оно работает вместе с `version.dll` из того же релиза; если DLL или `config.json` отсутствуют, расширение предложит восстановить их одним щелчком из встроенной копии.
2. Нажмите значок **Antigravity Proxy** на панели активности, затем значок настроек прокси в заголовке вида. При первом запуске карточка приветствия просканирует локальные прокси и подставит кандидата (автоматически он не сохраняется).
3. Укажите адрес и порт прокси, нажмите проверку соединения, затем сохраните.
4. Перезапустите IDE командой «Restart IDE to Apply Proxy Settings» (DLL читает `config.json` только при запуске процесса). После этого в строке состояния отобразится `Proxy <порт>`; наведите курсор, чтобы увидеть внешний IP, Gemini и сведения об обновлении.
5. Все действия доступны и в палитре команд — введите `Antigravity Proxy`.

**Установка из Open VSX:**

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

Либо скачайте VSIX со [страницы Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy) и выберите
**Extensions → … → Install from VSIX**. После установки выполните `Reload Window`.

**Сводка беседы в чате Agent**

С входящей в комплект `version.dll` чат Agent в реальном времени показывает данные текущей беседы (после установки DLL один раз перезапустите IDE):

- **Строка заголовка** — рядом с названием беседы; по умолчанию: ввод · вывод · занятость контекста. По клику открывается «Обзор сессии»: состав токенов, расход по ходам, окно контекста, попадания в кэш, время до первого токена и оценка стоимости.
- **Рядом с выбором модели** — по умолчанию: квота 5 часов · недельная квота · скорость вывода · токены за сегодня. По клику открывается «Квоты и использование»: квоты по группам моделей со временем сброса, расход за сегодня / за сессию / за последние 3, 7 и 30 дней и доля по моделям.
- **Настройка под себя** — в любой из панелей кнопка настроек позволяет выбрать стиль (A текст, B капсулы, C значки, D шкалы), переключить единицы чисел (万 / 亿 или K / M) и отметить или переупорядочить поля. Когда чат узкий, поля с конца скрываются первыми.

Кроме подробностей вызовов MCP и счётчика чтения навыков в статистике токенов ниже (только в настольном клиенте, включены по умолчанию и отключаются в настройках), из локальной базы сессий читаются только числа (не запросы и не ответы); квоты берутся из собственного API квот IDE. Стоимость — оценка в долларах за миллион токенов; Antigravity тарифицирует по квотам, поэтому используйте её как ориентир.

| Настройка | По умолчанию | Значение |
|:--|:--|:--|
| `antigravityProxy.summary.enabled` | `true` | Показывать сводку в чате Agent |
| `antigravityProxy.summary.style` | `a` | `a` текст, `b` капсулы, `c` значки, `d` шкалы |
| `antigravityProxy.summary.unit` | `cn` | `cn` = 万 / 亿, `en` = K / M / B |
| `antigravityProxy.summary.titleFields` | `["io", "ctx"]` | Любые из `io` `ctx` `tps` `hit` `total` `ttft` `cost`, порядок задаёт приоритет |
| `antigravityProxy.summary.usageFields` | `["q5", "qw", "tps", "today"]` | Любые из `q5` `qw` `tps` `today` `todayCost` `qOther` |
| `antigravityProxy.summary.priceSync` | `true` | Раз в сутки синхронизировать цены моделей с models.dev |
| `antigravityProxy.summary.prices` | `{}` | Ваши цены (доллары за миллион токенов), например `{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

**Цены моделей.** Приоритет: ваши `summary.prices` > цены, синхронизированные с models.dev > встроенные цены. Синхронизация выполняется не чаще раза в сутки, использует только официальные записи Google и Anthropic, идёт через настроенный прокси (если он есть) и при сбое молча откатывается к кэшу или встроенным ценам. Для моделей без подходящей цены стоимость не показывается. Чтобы отключить синхронизацию, задайте `summary.priceSync` = `false`.

**Настольный клиент Antigravity.** Та же сводка может отображаться в `Antigravity.exe` (должен быть подключён плагин монитора для настольного клиента). Его настройки отдельные и находятся в кнопке настроек панели: расположение «Обзора сессии» и «Квот и использования» (каждое независимо: строка заголовка, рядом с моделью, поле ввода или закрепление справа), плавающие панели, автопоказ прогресса и субагентов при вызовах ИИ, закреплённый прогресс, ежедневная синхронизация цен и «Подробности вызовов MCP».

**Подробности вызовов MCP** (настольный клиент, по умолчанию включено; отключается в кнопке настроек панели). Когда опция включена, в разделе «Активность» обзора сессии перечислены последние вызовы MCP; по клику на вызов видны его параметры и возвращаемое значение. Для этого по требованию читается содержимое шагов из локальной базы сессий; ничего не кэшируется и не записывается на диск, поля, похожие на секреты (ключи API, токены, пароли), маскируются, слишком длинные значения обрезаются.

**Статистика токенов** (IDE и настольный клиент). В обзоре сессии кольцевая диаграмма показывает, на что уходят токены сессии: системный промпт, сообщения пользователя, навыки, размышления, определения инструментов, внедрённое содержимое, вызовы инструментов и ответы, а также долю попаданий в кэш и число шагов по типам. Из локальной базы сессий читаются только числа, метаданные шагов и счётчики типов шагов, но не запросы и не ответы. Значения — оценки по каждому запросу (помечены ≈); в длинных сессиях со сжатым контекстом ранняя история попадает в «Прочее». В настольном клиенте в разделе «Активность» дополнительно показываются число чтений файлов навыков, токены, занятые правилами, и число сжатий, а в обзоре добавляется карточка «Из них субагенты». Счётчик чтения навыков — единственное исключение, где содержимое шагов сравнивается в памяти (ничего не возвращается и не кэшируется); он подчиняется переключателю подробностей MCP, а в IDE остаётся неизвестным.

## Links

- Repository: https://github.com/yuaotian/antigravity-proxy
- Documentation: https://github.com/yuaotian/antigravity-proxy/blob/main/docs/ide-extension.md
- Issues: https://github.com/yuaotian/antigravity-proxy/issues
- License: BSD-2-Clause (see `LICENSE.txt`)
