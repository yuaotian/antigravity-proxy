<p align="center">
  <img src="img/antigravity_logo.png" alt="Antigravity Logo" width="120"/>
</p>

<h1 align="center">Antigravity-Proxy</h1>

<p align="center">
  <a href="#简介">简介</a> ·
  <a href="#安装">安装</a> ·
  <a href="#antigravity-ide-插件">IDE 插件</a> ·
  <a href="#界面预览">界面预览</a> ·
  <a href="#配置">配置</a> ·
  <a href="#其它编辑器acp">其它编辑器（ACP）</a> ·
  <a href="#常见问题">常见问题</a> ·
  <a href="#文档">文档</a> ·
  <a href="#编译">编译</a>
</p>

<p align="center">
  <b>🚀 让 Antigravity 不开 TUN 模式也能稳定走代理</b>
</p>

<p align="center">
  <a href="https://github.com/yuaotian/antigravity-proxy/actions"><img src="https://github.com/yuaotian/antigravity-proxy/actions/workflows/build.yml/badge.svg" alt="Build Status"/></a>
  <a href="LICENSE.txt"><img src="https://img.shields.io/badge/license-BSD--2--Clause-blue.svg" alt="License"/></a>
  <img src="https://img.shields.io/badge/platform-Windows%20x86%20%7C%20x64-lightgrey.svg" alt="Platform"/>
</p>

<p align="center">
  <a href="README_EN.md">🇬🇧 English</a> |
  <a href="README_RU.md">🇷🇺 Русский</a>
</p>

---

## 简介

Antigravity-Proxy 是一个放进 Antigravity 安装目录即可生效的代理补丁（DLL）：

- 只代理 Antigravity 相关进程，不接管系统其他流量；
- 不需要 TUN 模式，也不需要管理员权限；
- 支持 SOCKS5 / HTTP 代理（含账号密码认证）；
- 支持 **Antigravity IDE**、**Antigravity**（桌面版）与 **Antigravity CLI**（`agy`）；
- 支持在 **JetBrains / Zed / VS Code** 等编辑器里经 ACP 使用 Antigravity（`agy acp` 与 ACP Registry 的 `agy_acp_server`）时走代理；
- Antigravity IDE 附带配套插件：状态栏代理状态、可视化设置、实时日志、出口 IP/Gemini 检测、[聊天框会话摘要](#聊天框会话摘要)、插件自更新，IDE 更新后自动恢复补丁。

## 赞助商

> 📣 **广告位招租**：本 README 长期开放广告位，面向代理 IP / 云服务 / 开发工具等同类产品，支持「图片 + 跳转链接 + 短文案」，按月投放。合作请联系微信 **`JavaRookie666`**（优先，回复最快），或 Telegram [@yuaotian](https://t.me/yuaotian)。

<!-- Apex 赞助：长期投放，无到期日（仅源码可见，不渲染） -->

<table>
  <tr>
    <td width="240" align="center" valign="middle">
      <a href="https://apexapi.roixw.com/register?utm_source=antigravity-proxy&amp;utm_medium=antigravity-proxy">
        <img src="img/sponsor/apex-luna-md.png" alt="Apex 中转平台 — GPT 分组低至 0.056 倍率，新用户送 10 刀月付套餐" width="200"/>
      </a>
    </td>
    <td valign="top">
      <b>Apex 中转平台</b>（本项目赞助商，「语义优化」的专属福利由它赞助）<br/>
      GPT 全系列分组，倍率低至 <b>0.056x</b>（轻量特价 0.056x、超值特惠 0.11x、标准均衡 0.25x、极速稳连 0.35x、旗舰满血 0.45x），另有 Claude 分组，0.086x 起。<br/>
      💡 <b>GPT 分组低至 0.056x</b>（抄底价）<br/>
      🎁 <b>新用户送 10 刀月付套餐</b>（仅限 GPT-AGY 专属福利 Luna 分组，每周 10 刀，理论每月约 40 刀；默认 1 个月，后续免费续期，专用于本项目语义优化）<br/>
      <a href="https://apexapi.roixw.com/register?utm_source=antigravity-proxy&amp;utm_medium=antigravity-proxy"><b>👉 注册领取新用户福利</b></a>
    </td>
  </tr>
</table>

<!-- ipwo 广告投放期：2026-12-09 ~ 2027-2-09（仅源码可见，不渲染） -->

<table>
  <tr>
    <td width="240" align="center" valign="middle">
      <a href="https://www.ipwo.net/?ref=githubantigravityproxy">
        <img src="img/sponsor/ipwo.jpg" alt="IPWO 住宅代理 — 195+ 地区，9000 万+ 活跃住宅 IP" width="200"/>
      </a>
    </td>
    <td valign="top">
      <b>IPWO 住宅代理</b><br/>
      覆盖 195+ 个国家和地区，拥有 9000 万+ 活跃住宅 IP，支持动态住宅、静态住宅及不限量代理；适用于跨境电商、海外社媒运营、SEO 监控、广告验证及数据采集等场景。<br/>
      💡 <b>静态 IP 低至 9.9</b><br/>
      🎟️ 优惠折扣码 <code>0200</code>（立减 10%）<br/>
      <a href="https://www.ipwo.net/?ref=githubantigravityproxy"><b>👉 立即前往 IPWO 选购</b></a>
    </td>
  </tr>
</table>

<!-- deepsiderapi 广告投放期：2026-11-26 ~ 2026-12-26（仅源码可见，不渲染） -->

<table>
  <tr>
    <td width="240" align="center" valign="middle">
      <a href="https://www.deepsiderapi.com/?utm_source=antigravity-proxy">
        <img src="img/sponsor/deepsider-api.jpg" alt="deepsiderapi 模型 API — 一站式接入 GPT、Claude、Gemini、DeepSeek" width="200"/>
      </a>
    </td>
    <td valign="top">
      <b>deepsiderapi</b><br/>
      一站式接入 GPT、Claude、Gemini、DeepSeek 等全球主流模型 API。采用大厂官方渠道，非号池、非逆向，支持实时用量监控，消费透明、用量清晰。<br/>
      💡 <b>调用价格低至官方定价 2.9 折</b><br/>
      📊 实时用量监控<br/>
      <a href="https://www.deepsiderapi.com/?utm_source=antigravity-proxy"><b>👉 前往 deepsiderapi 接入 API</b></a>
    </td>
  </tr>
</table>

## 安装

### 方式零：让 AI 帮你安装（小白推荐）

不熟悉命令行？把下面整段提示词复制，发给你平时用的 AI 助手（ChatGPT、Claude、Gemini、豆包、Kimi 等）。能执行命令的 AI 客户端会直接帮你装；只能聊天的 AI 会一步步告诉你怎么做。`____` 处填你自己的信息，不知道就保留，让 AI 帮你查。

```text
你是我的 Windows 安装助手。请帮我安装 Antigravity-Proxy（让 Antigravity 不开 TUN 模式也能走代理的补丁），一步一步做，做完告诉我结果。

【项目】https://github.com/yuaotian/antigravity-proxy （仅 Windows；支持 Antigravity IDE / 桌面版 / CLI）
【我的情况】已安装的产品：IDE / 桌面版 / CLI（不确定就帮我检测）；我的代理地址和端口：____（不知道就帮我查本机代理软件的端口）

【步骤】
1. 打开 PowerShell（普通权限即可），运行在线安装脚本：
& { [Net.ServicePointManager]::SecurityProtocol=3072; $s=$null; foreach($x in @('https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://gh-proxy.com/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://wget.la/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1')){try{$r=[Net.WebRequest]::Create($x); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if($t -and $t.Contains('exit $script:ExitCode')){$s=[scriptblock]::Create($t); Write-Host $x -ForegroundColor DarkGray; break}}catch{}}; if(-not $s){throw '无法下载安装脚本（直连与镜像均失败）'}; & $s @args }
   只装某个产品：在命令末尾加 -Product ide（或 desktop / cli）；不想被询问：加 -Yes。
2. 脚本会自动检测已安装的 Antigravity 产品，下载发布包并校验后部署，下载顺序是 本地代理 → 镜像 → 直连。镜像地址：https://gh-proxy.com/ 、https://wget.la/ 、https://rapidgit.jjda.de5.net/ 、https://fastgit.cc/ 、https://github.ednovas.xyz/
3. 脚本失败时：打开 https://github.com/yuaotian/antigravity-proxy/releases ，下载最新发布包（按系统架构选 x64 或 x86），解压后在 PowerShell 里运行包内的 doctor.ps1 -Action Setup。
4. 只需要 IDE 插件时：在 Antigravity IDE 的扩展里搜索 Antigravity Proxy，或打开 https://open-vsx.org/extension/yuaotian/antigravity-proxy 安装；也可以在第 1 步的命令末尾加 -ExtensionOnly -Yes。
5. 重启 Antigravity；在插件里点「打开代理设置」，填入我的代理地址和端口，先点「测试连接」再保存，保存后再重启一次。

【规则】
- 每一步先用一句话告诉我要做什么，再执行；不要改与本项目无关的文件；需要关闭或重启我正在用的程序时，先问我。
- 某一步失败：把完整报错原文给我，并改用上面的备选继续，不要自己编造命令。
- 全部完成后用一句话告诉我：装了哪些产品、代理地址、是否已重启。
```

> 提示词按本仓库的在线安装脚本整理，镜像可用性会变化，脚本会依次尝试。如果 AI 说不清楚，请看下面的方式一到方式三。

### 方式一：Antigravity IDE 插件市场（推荐）

Antigravity IDE 用户优先从 Open VSX 安装插件：

- [Open VSX 市场页面](https://open-vsx.org/extension/yuaotian/antigravity-proxy)
- 在 IDE 扩展视图搜索 `Antigravity Proxy`，或执行：

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

安装后执行 `Reload Window`。插件首次启动会自动补齐 `version.dll`；如果市场搜索不到，按「Antigravity IDE 插件」一节的 VSIX / 命令行兜底；仍然不行再用下面的在线安装脚本。

### 方式二：在线安装脚本（桌面版 / CLI / 插件兜底）

在 PowerShell 中粘贴执行：

```powershell
& { [Net.ServicePointManager]::SecurityProtocol=3072; $s=$null; foreach($x in @('https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://gh-proxy.com/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://wget.la/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1')){try{$r=[Net.WebRequest]::Create($x); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if($t -and $t.Contains('exit $script:ExitCode')){$s=[scriptblock]::Create($t); Write-Host $x -ForegroundColor DarkGray; break}}catch{}}; if(-not $s){throw '无法下载安装脚本（直连与镜像均失败）'}; & $s @args }
```

脚本优先从 GitHub 直连获取（8 秒超时，避免国内网络下直连挂起拖慢首装），失败或脚本不完整时依次回退到 `gh-proxy.com` 与 `wget.la` 镜像，并在终端打印实际采用的脚本来源。`wget.la` 会改写脚本内的下载地址（尽管脚本入口会自动剥除被注入的镜像前缀），仍排在最后作为兜底。

脚本会自动检测已安装的产品，下载对应版本并做 SHA256 校验，部署补丁和 `config.json`，Antigravity IDE 会同时安装配套插件。已有的 `config.json` 不会被覆盖。下载顺序：本机代理（环境变量或系统代理，端口可连才用）→ 镜像 → 直连 GitHub，每个下载源最多重试 3 次。

需要指定参数时加在命令末尾，例如 `... & $s @args } -Product ide`：

| 参数 | 说明 |
|:--|:--|
| `-Product ide\|desktop\|cli\|all` | 只安装指定产品（默认检测到多个时询问） |
| `-Version 2.5` | 安装指定版本（默认最新） |
| `-InstallDir <目录>` | 手动指定安装目录（与主程序同级） |
| `-ProxyPort 7897` | 指定本地代理端口（默认自动探测） |
| `-Yes` | 不询问，直接安装 |
| `-ExtensionOnly` | 只安装 IDE 配套插件，不动补丁与配置（IDE 运行中也可执行） |
| `-Lite` | 只用 Lite：先恢复原入口并卸载插件与 DLL，再部署不改写宿主文件的精简版（保留 `config.json`） |
| `-Uninstall` | 完全卸载：恢复原入口、卸载 IDE / 桌面插件、DLL、守护副本与启动器套件，保留配置与备份 |
| `-Purge` | 配合 `-Uninstall`：连 `config.json`、配置备份、日志、安装缓存与项目数据一起删除（不可恢复） |

不带参数运行会先让你选择：1 完整安装 / 2 只用 Lite / 3 完全卸载 / 0 退出。完整版与 Lite 的差异见 [docs/lite-build.md](docs/lite-build.md)。

> 获取脚本失败时，打开代理软件的「系统代理」后重试。部署前请先完全退出要安装的应用（`-ExtensionOnly` 除外）；卸载与 Lite 迁移同样要求应用和更新程序都已退出。
> 卸载默认保留 `config.json`、配置备份、日志与账号等用户数据；确认不再需要时再加 `-Purge`。
> 脚本兼容 Windows 10 / 11 自带的 Windows PowerShell 5.1，也可在 PowerShell 7 中运行。

### 方式三：下载发布包

从 [Releases](https://github.com/yuaotian/antigravity-proxy/releases) 下载（32 位程序选 `x86`）：

| 文件 | 适用 |
|:--|:--|
| `antigravity-proxy-vX-ide-win-x64.zip` | Antigravity IDE（`Antigravity IDE.exe`）、Antigravity 桌面版（`Antigravity.exe`） |
| `antigravity-proxy-vX-cli-win-x64.zip` | Antigravity CLI（`agy.exe`） |
| `antigravity-proxy-vX-ide-extension-win-x64.vsix` | IDE 配套插件（IDE 包的 `ide/` 里已包含） |
| `antigravity-proxy-vX-ide-lite-win-x64.zip` / `antigravity-proxy-vX-cli-lite-win-x64.zip` | **Lite 精简版**：只含代理核心，不改写宿主文件、无配套插件；完整版被 EDR / 杀软拦截时再用，详见 [docs/lite-build.md](docs/lite-build.md) |
| `SHA256SUMS.txt` | 校验清单 |

**请解压到安装目录之外**（例如 `%LOCALAPPDATA%\antigravity-proxy\`），日后修复补丁时要用到这份文件。然后任选一种：

- **`setup.bat`**：配置向导，创建「Antigravity (代理)」独立启动入口，每次启动自动补回被更新清除的补丁；
- **`doctor.bat`**：一键部署 / 体检 / 修复（详见 [docs/doctor.md](docs/doctor.md)）；
- **手动复制**：IDE / 桌面版把 `ide/` 里的全部文件复制到主程序同级目录；CLI 把 `cli/` 里的文件复制到 `agy.exe` 同级目录。`ide/` 与 `cli/` 不要混放。

默认安装目录（找不到时：右键快捷方式 → 打开文件所在的位置）：

| 产品 | 目录 |
|:--|:--|
| Antigravity IDE | `%LOCALAPPDATA%\Programs\Antigravity IDE` |
| Antigravity | `%LOCALAPPDATA%\Programs\Antigravity` |
| Antigravity CLI | `%LOCALAPPDATA%\agy\bin`（或执行 `where agy` 查看） |

部署后重启应用即可生效。

## Antigravity IDE 插件

### 聊天框会话摘要

在 Agent 聊天框里直接看到 Token、上下文、速度和额度，不用切到别的面板。需要配套的 `version.dll`，安装后重启一次 IDE；截图为中文界面，面板文案随语言设置切换。

<table>
  <tr>
    <th align="center">会话概览（点标题行）</th>
    <th align="center">额度与用量（点模型旁）</th>
  </tr>
  <tr>
    <td align="center"><img src="images/ide-extension/ide_%E4%BC%9A%E8%AF%9D%E6%A6%82%E8%A7%88.png" alt="IDE 会话概览" width="240"/></td>
    <td align="center"><img src="images/ide-extension/ide_%E9%A2%9D%E5%BA%A6%E4%B8%8E%E7%94%A8%E9%87%8F.png" alt="IDE 额度与用量" width="190"/></td>
  </tr>
</table>

| 位置 | 能看到什么 |
|:--|:--|
| **标题行** | 输入 · 输出 · 上下文占用；点开是「会话概览」：Token 构成（环形图）、逐轮用量、上下文窗口、缓存命中、首字时长和折算费用 |
| **模型选择旁** | 5 小时 / 每周额度、吐字速度、今日 Token；点开是「额度与用量」：各模型分组额度与重置时间、今日 / 本会话 / 近 3、7、30 天用量和模型占比 |
| **可自定义** | 4 种风格（文字 / 胶囊 / 图标 / 进度条）、万 / 亿或 K / M 单位、字段勾选与排序 |
| **折算费用** | 内置价目，每天从 models.dev 同步一次，可手填覆盖 |

#### 桌面客户端（Antigravity.exe）

<table>
  <tr>
    <th align="center">会话概览</th>
    <th align="center">额度与用量</th>
  </tr>
  <tr>
    <td align="center"><img src="images/cli-extension/cli_%E4%BC%9A%E8%AF%9D%E6%A6%82%E8%A7%88.png" alt="桌面客户端会话概览" width="200"/></td>
    <td align="center"><img src="images/cli-extension/cli_%E9%A2%9D%E5%BA%A6%E4%B8%8E%E7%94%A8%E9%87%8F.png" alt="桌面客户端额度与用量" width="200"/></td>
  </tr>
</table>

| 能力 | 说明 |
|:--|:--|
| **同一套摘要** | 也能显示在桌面客户端里（需要桌面监控插件已连接）；「会话概览」与「额度与用量」可各自放在标题栏、模型旁、输入框或右侧固定 |
| **悬浮与侧栏** | 支持悬浮面板，AI 开始调用时自动展开右侧栏；侧卡显示运行进度和子智能体，含各自的 Token 与费用 |
| **Token 统计** | 环形图拆分系统提示词、技能、工具定义、工具调用等占用，并统计压缩次数、技能读取次数和子智能体占比 |
| **MCP 调用详情** | 点开可看参数与返回值，默认开启，可在设置里关闭 |

### 功能一览

- **状态栏**：底部只占一个条目，显示代理状态，点击打开设置面板；出口 IP·运营商、Gemini 结论、插件更新都收在同一个悬浮卡片里；
- **左侧栏**：补丁/配置/代理/连通状态、出口 IP、Gemini 三层结论、实时日志与快捷操作；插件更新入口收在顶部图标里，不再占一张卡片；顶部地球图标可直接切换 中 / EN / RU；
- **日志窗口**：底部面板内置，支持级别筛选、关键字搜索、暂停/复制、打开文件/目录；侧栏日志区同步加高，约多显示 8 行；
- **设置面板**：可视化修改代理，保存前可「测试连接」，自动备份旧配置；顶栏新增界面语言下拉，切换后即时生效；
- **首次引导**：代理不可用时自动打开设置并扫描本机代理（当前配置、IDE 代理设置、系统代理、环境变量、常用端口），找到后一键填入；
- **Gemini 检测**：网络 / Gemini API 区域 / Antigravity 会话三层判定，可自定义定时并联动左侧栏；
- **补丁守护**：IDE 更新删掉补丁后，下次启动自动恢复（会提示重启）；
- **自更新**：本地代理 → GitHub 镜像 → 直连检查新版本，下载后校验 SHA256 再安装；
- **Agent 聊天框会话摘要**：详见上方 [聊天框会话摘要](#聊天框会话摘要)；
- **会话监控**：命令「打开会话监控面板」查看会话的 Token 用量、折算费用、价目与摘要设置（只读）；
- **模型价目**：优先级为 你手填的价目 > 每天从 models.dev 同步一次的 Google / Anthropic 官方价目 > 内置默认价目；同步失败静默回退，可用 `antigravityProxy.summary.priceSync` 关闭；
- **MCP 调用详情**（桌面客户端，默认开启，可在设置里关闭）：在「当前会话活动」里点开某次 MCP 调用，查看参数与返回值；按需读取会话库的步骤内容，不缓存、不落盘，疑似凭据的字段会被遮蔽，过长内容会被截断；
- **Token 统计**（IDE 与桌面客户端）：「会话概览」里用环形图展示本会话的 Token 构成（系统提示词、用户消息、技能注入、模型思考、工具定义、注入内容、工具调用、模型回复），并显示缓存命中率和步骤类型分布；各项为按请求累计的估算，压缩过上下文的长会话里早期消息归入「其他」；主体只读会话库里的数值与步骤元数据，不读提示词和回复正文（桌面端的「技能读取次数」是例外，随「MCP 调用详情」开关）；
- **位置独立设置**（桌面客户端）：「会话概览」与「额度与用量」的显示位置各自独立，监控页和面板里都能改，聊天页最迟约 5 秒跟上；
- **桌面插件升级**：桌面监控插件版本落后于安装包时，客户端没在运行就由 IDE 直接升级（先完整备份，完成后通知一次）；客户端在运行则提示「升级桌面插件」，点了才执行（先确认再关闭，备份后覆盖并重开）；更新 DLL 后可一键重启客户端；
- **插件自动更新**：IDE 插件每次启动都检查新版本，之后每小时检查一次；默认自动下载、校验 SHA256 并安装，完成后提示重载窗口（设置 `antigravityProxy.update.mode` 可改为只提示）。插件带的代理补丁（version.dll）与 IDE 在用的不同时，会提示「更新并重启 IDE」——新功能（如提示词语义优化图标）需要新补丁；
- 界面支持中文 / English / Русский，默认跟随 IDE 语言。

### 安装插件（推荐：Open VSX 市场）

**最佳方式**：打开 [Open VSX 市场页面](https://open-vsx.org/extension/yuaotian/antigravity-proxy)，或在 Antigravity IDE 扩展视图搜索 `Antigravity Proxy` 点击安装。也可命令行走市场安装：

```powershell
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension yuaotian.antigravity-proxy
```

安装后执行 `Reload Window`；插件首次启动会自动补齐 `version.dll`。

**如果搜索不到 / 安装失败**：

1. 从 [Open VSX 页面](https://open-vsx.org/extension/yuaotian/antigravity-proxy) 或 [GitHub Releases](https://github.com/yuaotian/antigravity-proxy/releases) 下载 VSIX；
2. 扩展视图右上角 `…` → 「从 VSIX 安装」；或：

```powershell
$vsix = Join-Path $env:TEMP "antigravity-proxy-2.6.3.vsix"
[Net.ServicePointManager]::SecurityProtocol = 3072
Invoke-WebRequest "https://open-vsx.org/api/yuaotian/antigravity-proxy/2.6.3/file/yuaotian.antigravity-proxy-2.6.3.vsix" -OutFile $vsix
& "$env:LOCALAPPDATA\Programs\Antigravity IDE\bin\antigravity-ide.cmd" --install-extension $vsix --force
```

（版本号按当前 Release 替换；也可以从 GitHub Releases 下载后把路径换成实际 VSIX。）

**仍然失败：在线脚本（只装插件，直连优先、失败回退镜像）**：

```powershell
& { [Net.ServicePointManager]::SecurityProtocol=3072; $s=$null; foreach($x in @('https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://gh-proxy.com/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1','https://wget.la/https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1')){try{$r=[Net.WebRequest]::Create($x); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if($t -and $t.Contains('exit $script:ExitCode')){$s=[scriptblock]::Create($t); Write-Host $x -ForegroundColor DarkGray; break}}catch{}}; if(-not $s){throw '无法下载安装脚本（直连与镜像均失败）'}; & $s @args } -ExtensionOnly -Yes
```

| 状态栏 | 含义 |
|:--|:--|
| `代理 7890` | 补丁已生效，代理端口可达 |
| `代理 · 缺少 agy.exe` | `target_processes` 缺少 IDE 后端进程，代理对对话无效；悬浮提示里点「一键补齐」 |
| `代理 · 待重启` | 配置或补丁已更新，重启 IDE 后生效 |
| `代理 7890 不可达` | 代理软件未启动或端口不对 |
| `代理补丁缺失` / `代理配置异常` | `version.dll` 被删除 / `config.json` 缺失或无法解析 |
| `代理已禁用` | `proxy.port = 0`，全部直连 |

| 设置项 | 默认 | 说明 |
|:--|:--|:--|
| `antigravityProxy.language` | `auto` | 界面语言：`auto`（跟随系统 / IDE 显示语言，识别不了回落简体中文）/ `zh-cn` / `en` / `ru`；默认 `auto` |
| `antigravityProxy.patchGuard.autoRestore` | `true` | 启动时自动恢复被更新清除的补丁 |
| `antigravityProxy.statusBar.enabled` | `true` | 是否显示状态栏 |
| `antigravityProxy.statusBar.probeIntervalSeconds` | `60` | 代理连通检测间隔（秒）；`0` 只在启动和保存后检测 |
| `antigravityProxy.summary.enabled` | `true` | 在 Agent 聊天框显示会话摘要（需要配套 `version.dll`，安装后重启一次 IDE） |
| `antigravityProxy.summary.style` | `a` | 摘要风格：`a` 文字 / `b` 胶囊 / `c` 图标 / `d` 进度条 |
| `antigravityProxy.summary.unit` | `cn` | Token 数字单位：`cn` 万 / 亿，`en` K / M / B |
| `antigravityProxy.summary.titleFields` | `["io", "ctx"]` | 标题行字段，可选 `io` `ctx` `tps` `hit` `total` `ttft` `cost`，顺序即保留优先级 |
| `antigravityProxy.summary.usageFields` | `["q5", "qw", "tps", "today"]` | 模型选择旁字段，可选 `q5` `qw` `tps` `today` `todayCost` `qOther` |
| `antigravityProxy.summary.priceSync` | `true` | 每天从 models.dev 同步一次模型价目（只采用 Google / Anthropic 官方条目），手填价目优先 |
| `antigravityProxy.summary.prices` | `{}` | 你自己的价目（美元 / 百万 Token），例如 `{ "Gemini 3 Pro (High)": { "input": 2, "cacheRead": 0.2, "output": 12 } }` |

### 界面预览

聊天框会话摘要的截图与功能说明见上方 [聊天框会话摘要](#聊天框会话摘要)。

**代理日志窗口**

| 简体中文 | English | Русский |
|:--:|:--:|:--:|
| ![简体中文界面](images/ide-extension/logview.zh-cn.png) | ![English UI](images/ide-extension/logview.png) | ![Русский интерфейс](images/ide-extension/logview.ru.png) |

> 截图来自 Antigravity IDE 1.107.0（Windows），左侧栏与底部「代理日志」面板；IDE 自身的菜单语言跟随 IDE 安装，插件文案由 `antigravityProxy.language` 控制。

更多说明见 [docs/ide-extension.md](docs/ide-extension.md)。

## 配置

配置文件是安装目录下的 `config.json`，最常改的是代理地址：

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

- `type`：`socks5`（推荐）或 `http`；`port` 设为 `0` 表示全部直连；
- 修改方式：IDE 插件设置面板，或用浏览器打开发布包里的 `config-web.html` 编辑后导出；
- 修改后需重启应用；
- 完整配置项（目标进程、路由规则、IPv6 / UDP 等）见 [docs/configuration.md](docs/configuration.md)。

## 其它编辑器（ACP）

在 JetBrains、Zed、VS Code（ACP Client 扩展）等编辑器里通过 ACP 使用 Antigravity 时，Agent 由这些编辑器启动，需要经过启动包装器 `agy-acp-proxy.exe` 才会走代理：

- **Antigravity IDE 用户**：插件侧栏点击「外部编辑器 ACP 代理」，自动检测 `agy acp` / Registry 版 `agy_acp_server.exe`，一键写入 JetBrains 配置或复制 Zed / VS Code 配置；
- **手动配置**：把编辑器里的 Agent 命令改为发布包 `cli/agy-acp-proxy.exe`，参数写真正的 Agent，例如 `["C:\\Users\\<你>\\.gemini\\bin\\agy.exe", "acp"]`；
- 原理、配置示例与验证方法见 [docs/acp.md](docs/acp.md)。

## 应用更新后补丁失效

Antigravity 自动更新可能会删除安装目录里的补丁文件：

- **Antigravity IDE**：插件会在下次启动时自动恢复，按提示重启即可；
- **Antigravity 桌面版**：从「Antigravity (代理)」入口启动会自动补回；或运行发布包里的 `doctor.bat -Action Repair`；
- **Antigravity CLI**：运行发布包里的 `doctor.bat -Action Repair`，或重新执行在线安装。

在线安装的发布包位于 `%LOCALAPPDATA%\antigravity-proxy\<版本>\`，安装结束时也会打印修复命令。

## 常见问题

**对话报错 `Agent execution terminated due to error` / `User location is not supported`？**
多数是代理出口 IP 不被服务端接受（常见于机房 / 托管 IP），请换成普通家宽类型的节点再试。补丁日志里能看到「已注入新建进程」和「SOCKS5: 隧道建立成功」就说明补丁本身正常。详见 [docs/agent-ip-diagnosis.md](docs/agent-ip-diagnosis.md)。

**不走代理、主页白屏？**
先运行 `doctor.bat`（只读体检），它会告诉你是补丁丢失、没被加载、代理端口不通，还是 `proxy.type` 与端口协议不符，并给出下一步操作。

**报错里出现 `198.18.x.x` 被拒绝 / 超时？**
`198.18.x.x` 是补丁分配给域名的内部占位地址（FakeIP），不是真实目标；出现在报错里通常说明**连代理失败**：检查代理软件是否启动、端口是否正确、`proxy.type` 是否与端口协议一致（混合端口两者皆可；HTTP 专用端口要填 `http`）。`doctor.bat` 会自动探测端口协议。

**日志在哪？**
`<安装目录>\logs\proxy-YYYYMMDD.log`；目录不可写时在 `%TEMP%\antigravity-proxy-logs\`。

**启动报错？**

| 错误 | 处理 |
|:--|:--|
| `0xC0000142` / `0xC000007B` | 补丁与程序架构不一致（x86 / x64），换对应版本；或缺少运行库，安装 [`microsoft/微软常用运行库合集-2025.exe`](microsoft/微软常用运行库合集-2025.exe) |
| `0xC0000135` / 缺少 `VCRUNTIME140_1.dll` | 安装上面的运行库合集 |
| `0xC0000906` | 被安全软件拦截，把安装目录加入白名单 |
| 日志里 `10061` / `10060` | 代理软件未启动或端口错误 / 连接超时；日志提示「可能是 HTTP 代理端口」/「可能是 SOCKS5 端口」时改 `proxy.type` |

**WSL 里能用吗？**
不能：补丁只作用于 Windows 进程。WSL 的替代方案见 [docs/wsl.md](docs/wsl.md)。

更多排查步骤见 [docs/troubleshooting.md](docs/troubleshooting.md)；仍未解决请提交 [Issue](https://github.com/yuaotian/antigravity-proxy/issues) 并附上日志与 `config.json`（隐去密码）。

## 文档

| 文档 | 内容 |
|:--|:--|
| [docs/configuration.md](docs/configuration.md) | 完整配置项、路由规则、IPv6 / UDP、代理其他程序 |
| [docs/troubleshooting.md](docs/troubleshooting.md) | 故障排查手册、错误码 |
| [docs/doctor.md](docs/doctor.md) | 一键部署 / 体检 / 修复脚本 |
| [docs/ide-extension.md](docs/ide-extension.md) | IDE 插件 |
| [docs/acp.md](docs/acp.md) | 其它编辑器经 ACP 使用 Antigravity 时走代理（agy acp / agy-acp-server） |
| [docs/wsl.md](docs/wsl.md) | WSL 替代方案 |
| [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) | 编译构建、工作原理、二次开发 |
| [docs/lite-build.md](docs/lite-build.md) | Lite 精简版：与完整版的功能差异、使用方法与选择建议（完整版被 EDR / 杀软拦截时使用） |

## 编译

需要 Visual Studio 2022（C++ 桌面开发）与 CMake，执行 `.\build.ps1` 即可在 `output/` 得到全部产物。详见 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。

## 许可证

[BSD-2-Clause](LICENSE.txt)。MinHook 部分版权归 Tsuda Kageyu 所有（`AUTHORS.txt` 为 MinHook 作者名单）。

## 关于作者

**煎饼果子（86）**，独立开发者。

| 平台 | 信息 |
|------|------|
| **微信** | JavaRookie666 |
| **Telegram** | [@yuaotian](https://t.me/yuaotian) |
| **GitHub** | [@yuaotian](https://github.com/yuaotian) |

如果这个项目对你有帮助，欢迎点个 ⭐、分享给需要的朋友，或提交 Issue / PR。

<table>
  <tr>
    <td align="center">
      <img src="img/wx_add_qr.png" alt="微信二维码" width="200"/><br/>
      <sub>添加微信交流</sub>
    </td>
    <td align="center">
      <img src="img/wx_gzh_qr.jpg" alt="公众号二维码" width="200"/><br/>
      <sub>关注公众号</sub>
    </td>
    <td align="center">
      <img src="img/qun-23.jpg" alt="微信群二维码" width="200"/><br/>
      <sub>🔥 加入微信交流群</sub>
    </td>
  </tr>
</table>

### 打赏支持

如果这个项目帮到了你，可以请作者喝杯咖啡 ☕

<table>
  <tr>
    <td align="center">
      <img src="img/wx_zsm.jpg" alt="微信赞赏码" width="200"/><br/>
      <sub>微信赞赏</sub>
    </td>
    <td align="center">
      <img src="img/zfb.png" alt="支付宝收款码" width="200"/><br/>
      <sub>支付宝打赏</sub>
    </td>
  </tr>
</table>

## 伪代码（pseudocode_dll）来源说明

`pseudocode_dll/` 收录了对某论坛帖中发布的 DLL 反编译得到的伪代码（Binary Ninja / IDA Hex-Rays），仅用于排查 Windows 11 下的崩溃问题与学习对照：

- 不参与本项目的构建与发布；本项目代码为从零实现并持续维护，并非原 DLL 的源码；
- 本仓库不分发原帖中的 DLL，如需获取请前往原帖：https://linux.do/t/topic/1189424；
- 若原帖作者希望移除相关内容，请提 Issue，我会第一时间配合。

## 参考与致谢

- [agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)（作者 WhiteBr1ck，MIT 协议）：面向 Antigravity 桌面客户端的增强工具。本项目监控页中的折算费用与价目、用量看板、缓存异常标注等功能参考了它的思路与交互，感谢作者的开源分享；
- agy-powertools 只覆盖桌面客户端，IDE 插件一侧的注入方式与数据链路和它差异很大，由本项目自行研究实现；本项目仅借鉴思路，代码均为自行编写，未直接复制其源码（日后若直接引用，将保留其 MIT 版权声明）；
- 内置的 Gemini 默认价目（美元 / 百万 Token）取自 [Google AI Studio 官方定价页](https://aistudio.google.com/docs/pricing)；折算费用仅供参考，Antigravity 实际按额度计费。

---

<p align="center">
  <sub>Made with ❤️ by 煎饼果子（86）</sub>
</p>
