<p align="center">
  <img src="img/antigravity_logo.png" alt="Antigravity Logo" width="120"/>
</p>

<h1 align="center">Antigravity-Proxy</h1>

<p align="center">
  <a href="#introduction">Introduction</a> ·
  <a href="#installation">Installation</a> ·
  <a href="#antigravity-ide-extension">IDE Extension</a> ·
  <a href="#preview">Preview</a> ·
  <a href="#configuration">Configuration</a> ·
  <a href="#other-editors-acp">Other Editors (ACP)</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="#build">Build</a>
</p>

<p align="center">
  <b>🚀 Run Antigravity through a proxy reliably, without TUN mode</b>
</p>

<p align="center">
  <a href="https://github.com/yuaotian/antigravity-proxy/actions"><img src="https://github.com/yuaotian/antigravity-proxy/actions/workflows/build.yml/badge.svg" alt="Build Status"/></a>
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-BSD--2--Clause-blue.svg" alt="License"/></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x86%20%7C%20x64-lightgrey.svg" alt="Platform"/>
</p>

<p align="center">
  <a href="README.md">🇨🇳 中文</a> |
  <a href="README_RU.md">🇷🇺 Русский</a>
</p>

---

## Introduction

Antigravity-Proxy is a proxy patch (DLL) that works once you put it in the Antigravity install directory:

- Proxies only Antigravity-related processes; other system traffic is left alone;
- No TUN mode and no administrator rights needed;
- Supports SOCKS5 / HTTP proxies (including username/password authentication);
- Supports **Antigravity IDE**, **Antigravity** (desktop) and **Antigravity CLI** (`agy`);
- Proxies Antigravity used via ACP in **JetBrains / Zed / VS Code** and other editors (`agy acp` and `agy_acp_server` from the ACP Registry);
- Antigravity IDE comes with a companion extension: proxy status, visual settings, live logs, egress IP/Gemini checks, [conversation summary in the Agent chat](#conversation-summary-in-the-agent-chat), extension self-update, and automatic patch restore after IDE updates.

## Sponsor

> 📣 **Ad space available**: this README takes paid placements for proxy IP / cloud / dev-tool products — image + link + short copy, booked by the month. Contact WeChat **`JavaRookie666`** (preferred, fastest reply) or Telegram [@yuaotian](https://t.me/yuaotian).

<!-- Apex sponsorship: ongoing, no end date (source only, not rendered) -->

<table>
  <tr>
    <td width="240" align="center" valign="middle">
      <a href="https://apexapi.roixw.com/register?utm_source=antigravity-proxy&amp;utm_medium=antigravity-proxy">
        <img src="img/sponsor/apex-luna-md.png" alt="Apex API relay — GPT groups from a 0.056x rate, $10 monthly plan for new users" width="200"/>
      </a>
    </td>
    <td valign="top">
      <b>Apex API relay</b> (sponsor of this project; the prompt-optimizer perk is on them)<br/>
      The full GPT lineup with rates from <b>0.056x</b> (Lite Deal 0.056x, Value Deal 0.11x, Standard Balanced 0.25x, Fast &amp; Stable 0.35x, Flagship Full-Power 0.45x); Claude groups start at 0.086x.<br/>
      💡 <b>GPT groups from 0.056x</b> (rock-bottom rate)<br/>
      🎁 <b>$10 monthly plan for new users</b> (GPT-AGY perk Luna group only, $10 of credit every week, about $40 a month at most; one month by default, renewed for free afterwards, meant for this project's prompt optimization)<br/>
      <a href="https://apexapi.roixw.com/register?utm_source=antigravity-proxy&amp;utm_medium=antigravity-proxy"><b>👉 Sign up and claim the new-user perk</b></a>
    </td>
  </tr>
</table>

<!-- ipwo ad run: 2026-12-09 ~ 2027-2-09 (source only, not rendered) -->

<table>
  <tr>
    <td width="240" align="center" valign="middle">
      <a href="https://www.ipwo.net/?ref=githubantigravityproxy">
        <img src="img/sponsor/ipwo.jpg" alt="IPWO residential proxies — 195+ regions, 90M+ active residential IPs" width="200"/>
      </a>
    </td>
    <td valign="top">
      <b>IPWO residential proxies</b><br/>
      Covers 195+ countries and regions with 90M+ active residential IPs, offering rotating, static and unlimited plans. Built for cross-border e-commerce, overseas social media operations, SEO monitoring, ad verification and data collection.<br/>
      💡 <b>Static IP from 9.9</b><br/>
      🎟️ Promo code <code>0200</code> (10% off)<br/>
      <a href="https://www.ipwo.net/?ref=githubantigravityproxy"><b>👉 Get IPWO residential proxies</b></a>
    </td>
  </tr>
</table>

<!-- deepsiderapi ad run: 2026-11-26 ~ 2026-12-26 (source only, not rendered) -->

<table>
  <tr>
    <td width="240" align="center" valign="middle">
      <a href="https://www.deepsiderapi.com/?utm_source=antigravity-proxy">
        <img src="img/sponsor/deepsider-api.jpg" alt="deepsiderapi model API — one API for GPT, Claude, Gemini and DeepSeek" width="200"/>
      </a>
    </td>
    <td valign="top">
      <b>deepsiderapi</b><br/>
      Access GPT, Claude, Gemini, DeepSeek and other leading models through a single API. Requests go through the providers’ official channels, not account pools or reverse-engineered endpoints, and real-time usage tracking shows exactly what you spend.<br/>
      💡 <b>Rates from 29% of list price</b><br/>
      📊 Real-time usage tracking<br/>
      <a href="https://www.deepsiderapi.com/?utm_source=antigravity-proxy"><b>👉 Get started with deepsiderapi</b></a>
    </td>
  </tr>
</table>

## Installation

### Option 0: let an AI install it for you (easiest for beginners)

**Not comfortable with the command line?** Copy the whole prompt below and send it to the AI assistant you already use (ChatGPT, Claude, Gemini, ...). A client that can run commands does the work for you; a chat-only AI walks you through it step by step. Fill in the `____` placeholders, or leave them as they are and let the AI look them up.

```text
You are my Windows install assistant. Please install Antigravity-Proxy (a patch that lets Antigravity use a proxy without TUN mode), step by step, and tell me the result when you are done.

[Project] https://github.com/yuaotian/antigravity-proxy (Windows only; supports Antigravity IDE / desktop / CLI)
[My setup] Installed products: IDE / desktop / CLI (detect them if I am not sure); my proxy address and port: ____ (if I do not know, help me find the port of my local proxy app)

[Steps]
1. Open PowerShell (normal privileges are fine) and run the online installer (direct GitHub with 8 s timeout):
& { [Net.ServicePointManager]::SecurityProtocol=3072; $u='https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1'; $r=[Net.WebRequest]::Create($u); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if(-not $t -or -not $t.TrimEnd().EndsWith('# agp-eof')){throw 'Incomplete or unexpected install script'}; $s=[scriptblock]::Create($t); Write-Host $u -ForegroundColor DarkGray; & $s @args }
   Install only one product: add -Product ide (or desktop / cli) at the end; skip the prompts: add -Yes. If direct GitHub times out, ask me before using the mirror command in Option 2.
2. The script detects the installed Antigravity products, downloads the release package, verifies it and deploys it. Download order: local proxy -> mirrors -> direct. Mirrors: https://wget.la/ , https://rapidgit.jjda.de5.net/ , https://fastgit.cc/ , https://gitproxy.mrhjx.cn/ , https://github.boki.moe/ , https://github.ednovas.xyz/
3. If the script fails: open https://github.com/yuaotian/antigravity-proxy/releases , download the latest release package (x64 or x86 to match the system), unzip it and run doctor.ps1 -Action Setup from the package in PowerShell.
4. IDE extension only: search for Antigravity Proxy in the Extensions view of Antigravity IDE, or open https://open-vsx.org/extension/yuaotian/antigravity-proxy ; or append -ExtensionOnly -Yes to the command in step 1.
5. Restart Antigravity; in the extension click Open Proxy Settings, enter my proxy address and port, press Test connection first, then Save, and restart once more.

[Rules]
- Before each step, tell me in one sentence what you are about to do; do not touch files unrelated to this project; ask me first before closing or restarting a program I am using.
- If a step fails, show me the full error text and continue with the fallbacks above; do not invent commands.
- When done, tell me in one sentence: which products were installed, the proxy address, and whether I restarted.
```

> The prompt follows this repository's online installer. Mirror availability changes; the script tries the mirrors in turn. If the AI gets stuck, see the options below.

### Option 1: Antigravity IDE Marketplace (recommended)

For Antigravity IDE, install the extension from Open VSX first:

- [Antigravity Proxy on Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy)
- Search for `Antigravity Proxy` in the Extensions view, or run:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

Reload the IDE window after installation. The extension restores `version.dll` on its first start. If the marketplace search does not find it, use the VSIX / CLI fallback in the "Antigravity IDE Extension" section; if that still fails, use the online script below.

### Option 2: Online install script (desktop / CLI / extension fallback)

Paste and run in PowerShell:

```powershell
& { [Net.ServicePointManager]::SecurityProtocol=3072; $u='https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1'; $r=[Net.WebRequest]::Create($u); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if(-not $t -or -not $t.TrimEnd().EndsWith('# agp-eof')){throw 'Incomplete or unexpected install script'}; $s=[scriptblock]::Create($t); Write-Host $u -ForegroundColor DarkGray; & $s @args }
```

The command fetches the script directly from GitHub (8-second timeout, verifies the script ending, and prints the source URL) without automatically running code from third-party mirrors.

If direct GitHub times out and you choose to use a third-party mirror (`gh-proxy.com` / `wget.la`):

```powershell
& { [Net.ServicePointManager]::SecurityProtocol=3072; $s=$null; foreach($x in @('https://gh-proxy.com/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://wget.la/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1')){try{$r=[Net.WebRequest]::Create($x); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if($t -and $t.TrimEnd().EndsWith('# agp-eof')){$s=[scriptblock]::Create($t); Write-Host $x -ForegroundColor DarkGray; break}}catch{}}; if(-not $s){throw 'Failed to download a valid install script from mirrors'}; & $s @args }
```

The script detects installed products, downloads the matching version and verifies SHA256, and deploys the patch and `config.json`. For Antigravity IDE it also installs the companion extension. An existing `config.json` is not overwritten. Download order: local proxy (environment variable or system proxy, used only if its port is reachable) → mirrors → direct GitHub, with up to 3 attempts per source.

To pass parameters, add them at the end of the command, e.g. `... & $s @args } -Product ide`:

| Parameter | Description |
|:--|:--|
| `-Product ide\|desktop\|cli\|all` | Install only the given product (by default, asks when several are detected) |
| `-Version 2.5` | Install a specific version (default: latest) |
| `-InstallDir <dir>` | Set the install directory manually (the folder containing the main executable) |
| `-ProxyPort 7897` | Set the local proxy port (default: auto-detected) |
| `-Yes` | Install without prompting |
| `-ExtensionOnly` | Install only the IDE companion extension; patch and config are untouched (works while the IDE is running) |
| `-Lite` | Lite only: restore the original entry points and remove the extension and DLL first, then deploy the build that never rewrites host files (keeps `config.json`) |
| `-Uninstall` | Full uninstall: restore entry points, remove the IDE / desktop extensions, the DLL, guard copies and the launcher suite; settings and backups are kept |
| `-Purge` | With `-Uninstall`: also delete `config.json`, config backups, logs, install cache and app data (cannot be undone) |

Run without arguments to pick an action first: 1 full install / 2 Lite only / 3 uninstall / 0 exit. See [docs/lite-build.md](docs/lite-build.md) for the full vs Lite difference.

> If the script cannot be downloaded, turn on "System Proxy" in your proxy app and try again. Fully quit the app you are installing for before deploying (not needed for `-ExtensionOnly`); uninstall and Lite migration also require the app and its updater to be closed.
> Uninstall keeps `config.json`, config backups, logs and account data by default; add `-Purge` when you no longer need them.
> The script works with Windows PowerShell 5.1 built into Windows 10 / 11, and with PowerShell 7.

### Option 3: Download a release package

Download from [Releases](https://github.com/yuaotian/antigravity-proxy/releases) (choose `x86` for 32-bit programs):

| File | For |
|:--|:--|
| `antigravity-proxy-vX-ide-win-x64.zip` | Antigravity IDE (`Antigravity IDE.exe`), Antigravity desktop (`Antigravity.exe`) |
| `antigravity-proxy-vX-cli-win-x64.zip` | Antigravity CLI (`agy.exe`) |
| `antigravity-proxy-vX-ide-extension-win-x64.vsix` | IDE companion extension (already included in `ide/` of the IDE package) |
| `antigravity-proxy-vX-ide-lite-win-x64.zip` / `antigravity-proxy-vX-cli-lite-win-x64.zip` | **Lite build**: proxy core only, no host-file rewriting, no companion extension; use it only when the full build is blocked by EDR / antivirus, see [docs/lite-build.md](docs/lite-build.md) (Chinese) |
| `SHA256SUMS.txt` | Checksum list |

**Extract it outside the install directory** (e.g. `%LOCALAPPDATA%\antigravity-proxy\`); you will need these files later to repair the patch. Then pick one:

- **`setup.bat`**: setup wizard; creates a separate `Antigravity (Proxy)` shortcut that puts back the patch removed by updates on every launch;
- **`doctor.bat`**: one-click deploy / health check / repair (see [docs/doctor.md](docs/doctor.md));
- **Manual copy**: for IDE / desktop, copy all files in `ide/` into the folder containing the main executable; for CLI, copy the files in `cli/` into the folder containing `agy.exe`. Do not mix `ide/` and `cli/`.

Default install directories (if you cannot find it: right-click the shortcut → Open file location):

| Product | Directory |
|:--|:--|
| Antigravity IDE | `%LOCALAPPDATA%\Programs\Antigravity IDE` |
| Antigravity | `%LOCALAPPDATA%\Programs\Antigravity` |
| Antigravity CLI | `%LOCALAPPDATA%\agy\bin` (or run `where agy`) |

Restart the app after deployment.

## Antigravity IDE Extension

### Conversation summary in the Agent chat

See tokens, context, speed and quota right in the Agent chat, without switching to another panel. It needs the bundled `version.dll` (restart the IDE once after installing it); screenshots use the Chinese UI, the panels follow your language setting.

<table>
  <tr>
    <th align="center">Session overview (click the title row)</th>
    <th align="center">Quota &amp; usage (click beside the model)</th>
  </tr>
  <tr>
    <td align="center"><img src="images/ide-extension/ide_%E4%BC%9A%E8%AF%9D%E6%A6%82%E8%A7%88.png" alt="IDE session overview" width="240"/></td>
    <td align="center"><img src="images/ide-extension/ide_%E9%A2%9D%E5%BA%A6%E4%B8%8E%E7%94%A8%E9%87%8F.png" alt="IDE quota and usage" width="190"/></td>
  </tr>
</table>

| Where | What you see |
|:--|:--|
| **Title row** | Input · output · context usage; click for the *Session overview*: token mix (ring chart), per-turn usage, context window, cache hit, time to first token and a cost estimate |
| **Beside the model picker** | 5-hour / weekly quota, output speed, tokens today; click for *Quota & usage*: quota per model group with reset times, usage for today / this session / the last 3, 7 and 30 days, and the share by model |
| **Customizable** | Four styles (text / pills / icons / meters), 万 / 亿 or K / M units, tick and reorder fields |
| **Cost estimate** | Built-in prices, synced from models.dev once a day; your own prices win |

#### Desktop client (Antigravity.exe)

<table>
  <tr>
    <th align="center">Session overview</th>
    <th align="center">Quota &amp; usage</th>
  </tr>
  <tr>
    <td align="center"><img src="images/cli-extension/cli_%E4%BC%9A%E8%AF%9D%E6%A6%82%E8%A7%88.png" alt="Desktop client session overview" width="200"/></td>
    <td align="center"><img src="images/cli-extension/cli_%E9%A2%9D%E5%BA%A6%E4%B8%8E%E7%94%A8%E9%87%8F.png" alt="Desktop client quota and usage" width="200"/></td>
  </tr>
</table>

| Capability | Details |
|:--|:--|
| **Same summary** | Also in the desktop client (the desktop monitor plugin must be connected); *Session overview* and *Quota & usage* can each sit in the title bar, beside the model, in the input box or docked on the right |
| **Floating panels and sidebar** | Floating panels, and the right sidebar opens automatically when the AI starts working; the side card shows run progress and subagents with their own tokens and cost |
| **Token breakdown** | A ring chart of system prompt, skills, tool definitions, tool calls and more, plus compaction count, skill reads and the subagent share |
| **MCP call details** | Click a call to see its parameters and return value; on by default, can be turned off in settings |

### Features

- **Status bar**: one single item at the bottom; click it to open the settings panel. Egress IP/ISP, the Gemini result and extension updates live in the same hover card;
- **Sidebar**: patch/config/proxy/reachability, egress IP, three-layer Gemini result, live logs and quick actions; the update entry is a compact icon in the header (no extra card), and the globe icon switches 中文 / EN / RU instantly;
- **Log window**: built-in bottom panel with level filters, keyword search, pause/copy and open file/folder; the sidebar log area is taller (about 8 more rows);
- **Settings panel**: edit the proxy visually, "Test connection" before saving, old config is backed up automatically; a language selector in the top bar applies immediately;
- **First-run guide**: when the proxy is unavailable, opens the settings and scans for local proxies (current config, IDE proxy settings, system proxy, environment variables, common ports); fill in a found proxy with one click;
- **Gemini check**: three layers (network / Gemini API region / Antigravity session), configurable interval, mirrored in the sidebar;
- **Patch guard**: if an IDE update deletes the patch, it is restored on the next start (you will be asked to restart);
- **Self-update**: local proxy → GitHub mirror → direct, SHA256 verified before install;
- **Conversation summary in the Agent chat**: see [above](#conversation-summary-in-the-agent-chat);
- **Session monitor**: the "Open Session Monitor" command shows token usage, cost estimates, prices and summary settings (read-only);
- **Model prices**: priority is your own prices > official Google / Anthropic prices synced from models.dev once a day > built-in defaults; a failed sync falls back silently and can be turned off with `antigravityProxy.summary.priceSync`;
- **MCP call details** (desktop client, on by default, can be turned off in settings): click an MCP call under "Session activity" to see its parameters and return value; step content is read on demand from the session database, never cached or written to disk, secret-looking fields are masked and long values are truncated;
- **Token breakdown** (IDE and desktop client): the Session overview shows a ring chart of where this session's tokens go (system prompt, user messages, skills, thinking, tool definitions, injected content, tool calls, replies) plus the cache hit rate and step-type counts; values are per-request estimates, and for long sessions whose context was compacted the earlier history is grouped under Other; it reads numbers and step metadata from the local session database, not prompts or replies (the skill-read count, desktop only, is the one exception and follows the MCP call details switch);
- **Independent placement** (desktop client): Session overview and Quota & usage each have their own placement setting, editable from the monitor page and from the panel, and open chats pick it up within about 5 seconds;
- **Desktop plugin upgrade** (IDE extension): when the installed desktop monitor plugin is older than the bundled one and the client is not running, the IDE upgrades it directly (after a full backup) and shows one notice; if the client is running, the IDE offers an upgrade instead (once per bundled version; Never remind skips that version), and the client is only closed after a confirmation dialog; after updating the client DLL you can restart the client with one click;
- **Extension auto-update**: the IDE extension checks for a new version at every startup and then every hour; by default it downloads, verifies the SHA256 and installs the update, then asks you to reload the window (set `antigravityProxy.update.mode` to `notify` to only be told). When the proxy patch (version.dll) bundled with the extension differs from the one the IDE is using, it offers "Update and restart IDE", because new features (such as the prompt optimizer icon) need the new patch;
- UI in Chinese / English / Russian, following the IDE language by default.

### Install the extension (recommended: Open VSX)

**Best option**: open [Antigravity Proxy on Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy), or search for `Antigravity Proxy` in the Extensions view. You can also install it from the marketplace via CLI:

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

Reload the IDE window after installation; the extension restores `version.dll` on its first start.

**If search does not find it / install fails:**

1. Download the VSIX from [Open VSX](https://open-vsx.org/extension/yuaotian/antigravity-proxy) or [GitHub Releases](https://github.com/yuaotian/antigravity-proxy/releases);
2. Extensions view → `…` → "Install from VSIX..."; or:

```powershell
$vsix = Join-Path $env:TEMP "antigravity-proxy-2.6.3.vsix"
[Net.ServicePointManager]::SecurityProtocol = 3072
Invoke-WebRequest "https://open-vsx.org/api/yuaotian/antigravity-proxy/2.6.3/file/yuaotian.antigravity-proxy-2.6.3.vsix" -OutFile $vsix
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension $vsix --force
```

(Replace the version with the current release; you can also download the VSIX from GitHub Releases and pass its path instead.)

**Still failing: online script (extension only, direct GitHub; see Option 2 for explicit mirror command):**

```powershell
& { [Net.ServicePointManager]::SecurityProtocol=3072; $u='https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1'; $r=[Net.WebRequest]::Create($u); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if(-not $t -or -not $t.TrimEnd().EndsWith('# agp-eof')){throw 'Incomplete or unexpected install script'}; $s=[scriptblock]::Create($t); Write-Host $u -ForegroundColor DarkGray; & $s @args } -ExtensionOnly -Yes
```

| Status bar | Meaning |
|:--|:--|
| `Proxy 7890` | Patch is active, proxy port is reachable |
| `Proxy · missing agy.exe` | `target_processes` lacks the IDE backend process, so chat is not proxied; click "Add missing" in the tooltip |
| `Proxy · restart needed` | Config or patch was updated; takes effect after restarting the IDE |
| `Proxy 7890 unreachable` | Proxy app not running or wrong port |
| `Proxy patch missing` / `Proxy config error` | `version.dll` was deleted / `config.json` is missing or cannot be parsed |
| `Proxy disabled` | `proxy.port = 0`, all connections go direct |

| Setting | Default | Description |
|:--|:--|:--|
| `antigravityProxy.language` | `auto` | UI language: `auto` (follow the system / IDE display language; falls back to Simplified Chinese if it cannot be detected) / `zh-cn` / `en` / `ru`; `auto` by default |
| `antigravityProxy.patchGuard.autoRestore` | `true` | Restore a patch removed by an update at startup |
| `antigravityProxy.statusBar.enabled` | `true` | Show the status bar item |
| `antigravityProxy.statusBar.probeIntervalSeconds` | `60` | Proxy reachability check interval (seconds); `0` = check only at startup and after saving |
| `antigravityProxy.summary.enabled` | `true` | Show the conversation summary in the Agent chat (needs the bundled `version.dll`; restart the IDE once after installing it) |
| `antigravityProxy.summary.style` | `a` | Summary style: `a` text / `b` pills / `c` icons / `d` meters |
| `antigravityProxy.summary.unit` | `cn` | Token number units: `cn` = 万 / 亿, `en` = K / M / B |
| `antigravityProxy.summary.titleFields` | `["io", "ctx"]` | Title-row fields; any of `io` `ctx` `tps` `hit` `total` `ttft` `cost`, order = priority |
| `antigravityProxy.summary.usageFields` | `["q5", "qw", "tps", "today"]` | Fields beside the model picker; any of `q5` `qw` `tps` `today` `todayCost` `qOther` |
| `antigravityProxy.summary.priceSync` | `true` | Sync model prices from models.dev once a day (official Google / Anthropic entries only); your own prices win |
| `antigravityProxy.summary.prices` | `{}` | Your own prices (USD per million tokens), e.g. `{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

### Preview

Screenshots and feature notes for the conversation summary are in [Conversation summary in the Agent chat](#conversation-summary-in-the-agent-chat) above.

**Live log window**

| 简体中文 | English | Русский |
|:--:|:--:|:--:|
| ![Chinese UI](images/ide-extension/logview.zh-cn.png) | ![English UI](images/ide-extension/logview.png) | ![Russian UI](images/ide-extension/logview.ru.png) |

> Screenshots taken in Antigravity IDE 1.107.0 (Windows): sidebar and the built-in "Proxy Logs" panel. The IDE chrome follows the IDE language; extension strings follow `antigravityProxy.language`.

See [docs/ide-extension.md](docs/ide-extension.md) for more.

## Configuration

The config file is `config.json` in the install directory. The proxy address is what you will change most often:

```json
{
  "proxy": {
    "host": "127.0.0.1",
    "port": 7890,
    "type": "socks5",
    "username": "",
    "password": ""
  }
}
```

- `type`: `socks5` (recommended) or `http`; set `port` to `0` to connect directly for everything;
- How to edit: the IDE extension settings panel, or open `config-web.html` from the release package in a browser, edit, and export;
- Restart the app after changes;
- For all options (target processes, routing rules, IPv6 / UDP, etc.) see [docs/configuration.md](docs/configuration.md).

## Other Editors (ACP)

When you use Antigravity via ACP in JetBrains, Zed, VS Code (ACP Client extension) or other editors, the agent is started by that editor, so it must go through the launcher wrapper `agy-acp-proxy.exe` to use the proxy:

- **Antigravity IDE users**: click "ACP Proxy for Other Editors" in the extension sidebar. It detects `agy acp` / the Registry `agy_acp_server.exe` and writes the JetBrains config or copies the Zed / VS Code config for you;
- **Manual setup**: change the agent command in your editor to `cli/agy-acp-proxy.exe` from the release package and pass the real agent as arguments, e.g. `["C:\\Users\\<you>\\.gemini\\bin\\agy.exe", "acp"]`;
- How it works, config examples and verification: [docs/acp.md](docs/acp.md) (Chinese).

## Patch Gone After an App Update

Antigravity auto-updates may delete the patch files in the install directory:

- **Antigravity IDE**: the extension restores them on the next start; restart when prompted;
- **Antigravity desktop**: launching from the `Antigravity (Proxy)` shortcut puts them back automatically; or run `doctor.bat -Action Repair` from the release package;
- **Antigravity CLI**: run `doctor.bat -Action Repair` from the release package, or run the online install again.

The release package used by online install is in `%LOCALAPPDATA%\antigravity-proxy\<version>\`; the repair command is also printed at the end of installation.

## FAQ

**Chat fails with `Agent execution terminated due to error` / `User location is not supported`?**
Usually the server does not accept the proxy's egress IP (common with datacenter / hosting IPs). Switch to a regular residential ISP node and try again. If the patch log shows "已注入新建进程" (injected into new process) and "SOCKS5: 隧道建立成功" (tunnel established), the patch itself is working. See [docs/agent-ip-diagnosis.md](docs/agent-ip-diagnosis.md).

**Traffic not proxied, or a blank home page?**
Run `doctor.bat` first (read-only health check). It tells you whether the patch is missing, not loaded, the proxy port is unreachable, or `proxy.type` does not match the port's protocol, and what to do next.

**Errors mention `198.18.x.x` refused / timed out?**
`198.18.x.x` is an internal placeholder address (FakeIP) that the patch assigns to domain names, not the real target. Seeing it in an error usually means **connecting to the proxy failed**: check that the proxy app is running, the port is correct, and `proxy.type` matches the port's protocol (mixed ports accept both; an HTTP-only port needs `http`). `doctor.bat` detects the port's protocol automatically.

**Where are the logs?**
`<install dir>\logs\proxy-YYYYMMDD.log`; if that directory is not writable, `%TEMP%\antigravity-proxy-logs\`.

**Error on startup?**

| Error | Fix |
|:--|:--|
| `0xC0000142` / `0xC000007B` | Patch and program architecture do not match (x86 / x64), use the matching version; or runtime libraries are missing, install the Microsoft runtime bundle [`microsoft/微软常用运行库合集-2025.exe`](microsoft/微软常用运行库合集-2025.exe) |
| `0xC0000135` / missing `VCRUNTIME140_1.dll` | Install the runtime bundle above |
| `0xC0000906` | Blocked by security software; add the install directory to its whitelist |
| `10061` / `10060` in the log | Proxy app not running or wrong port / connection timed out; if the log says the port looks like an HTTP or SOCKS5 port, change `proxy.type` |

**Does it work in WSL?**
No: the patch only works for Windows processes. For alternatives in WSL, see [docs/wsl.md](docs/wsl.md).

For more troubleshooting steps see [docs/troubleshooting.md](docs/troubleshooting.md). If the problem remains, open an [Issue](https://github.com/yuaotian/antigravity-proxy/issues) with your logs and `config.json` (password removed).

## Documentation

| Document (Chinese) | Content |
|:--|:--|
| [docs/configuration.md](docs/configuration.md) | All config options, routing rules, IPv6 / UDP, proxying other programs |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Troubleshooting guide, error codes |
| [docs/doctor.md](docs/doctor.md) | One-click deploy / health check / repair script |
| [docs/ide-extension.md](docs/ide-extension.md) | IDE extension |
| [docs/acp.md](docs/acp.md) | Proxy for Antigravity used via ACP in other editors (agy acp / agy-acp-server) |
| [docs/wsl.md](docs/wsl.md) | WSL alternatives |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | Building, how it works, further development |
| [docs/lite-build.md](docs/lite-build.md) | Lite build: differences from the full build, usage and which one to choose (Chinese) |

## Build

Requires Visual Studio 2022 (Desktop development with C++) and CMake. Run `.\build.ps1` to get all build outputs in `output/`. See [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## License

[BSD-2-Clause](LICENSE.txt). MinHook portions are copyright Tsuda Kageyu (`AUTHORS.txt` lists the MinHook authors).

## About the Author

**煎饼果子（86）**, independent developer.

| Platform | Info |
|------|------|
| **WeChat** | JavaRookie666 |
| **Telegram** | [@yuaotian](https://t.me/yuaotian) |
| **GitHub** | [@yuaotian](https://github.com/yuaotian) |

If this project helps you, feel free to give it a ⭐, share it with friends who need it, or submit an Issue / PR.

<table>
  <tr>
    <td align="center">
      <img src="img/wx_add_qr.png" alt="WeChat QR Code" width="200"/><br/>
      <sub>Add WeChat</sub>
    </td>
    <td align="center">
      <img src="img/wx_gzh_qr.jpg" alt="Official Account QR Code" width="200"/><br/>
      <sub>Official Account</sub>
    </td>
    <td align="center">
      <img src="img/qun-23.jpg" alt="WeChat Group QR Code" width="200"/><br/>
      <sub>🔥 Join WeChat Group</sub>
    </td>
  </tr>
</table>

### Donate

If this project helped you, you can buy the author a coffee ☕

<table>
  <tr>
    <td align="center">
      <img src="img/wx_zsm.jpg" alt="WeChat Reward QR Code" width="200"/><br/>
      <sub>WeChat Reward</sub>
    </td>
    <td align="center">
      <img src="img/zfb.png" alt="Alipay QR Code" width="200"/><br/>
      <sub>Alipay</sub>
    </td>
  </tr>
</table>

## Pseudocode (pseudocode_dll) Source Note

`pseudocode_dll/` contains pseudocode decompiled (Binary Ninja / IDA Hex-Rays) from a DLL published in a forum post. It is used only to investigate crashes on Windows 11 and for study and comparison:

- It is not part of this project's build or release; this project's code is written from scratch and actively maintained, and is not the source code of the original DLL;
- This repository does not distribute the DLL from the original post; to get it, go to the original post: https://linux.do/t/topic/1189424;
- If the original author wants this content removed, please open an Issue and I will act on it right away.

## References and Acknowledgements

- [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) (by WhiteBr1ck, MIT license): an enhancement tool for the Antigravity desktop client. The monitor page's estimated cost and price list, usage dashboard and cache-drop marking drew on its ideas and interactions. Thanks to the author for sharing it as open source;
- agy-powertools only covers the desktop client. The IDE extension side injects and gets its data in a very different way, so that part is researched and implemented by this project itself. Only ideas were borrowed; all code here is written independently and no source was copied directly (if code is ever quoted directly, its MIT copyright notice will be kept);
- The built-in default Gemini prices (USD per million tokens) come from the [Google AI Studio pricing page](https://aistudio.google.com/docs/pricing). The estimated cost is for reference only; Antigravity actually bills by quota.

---

<p align="center">
  <sub>Made with ❤️ by 煎饼果子（86）</sub>
</p>
