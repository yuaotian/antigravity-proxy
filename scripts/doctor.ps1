<#
.SYNOPSIS
    Antigravity-Proxy 一键部署 / 健康诊断 / 故障修复脚本。

.DESCRIPTION
    一个脚本覆盖三种场景：

      -Action Diagnose  只读体检（默认）。判断补丁是否被 Antigravity 自动更新清空、
                        补丁是否真的被目标进程加载、代理端口是否可达，并结合
                        代理侧与 Antigravity 侧日志给出可执行的结论。
      -Action Setup     首次部署。自动发现安装目录与本机代理端口，写出 config.json，
                        并把补丁文件放入安装目录。
      -Action Repair    故障修复。从安装目录之外的发布包母本补回缺失的补丁文件。

    脚本不会结束任何进程，也不会自动重启应用；需要重启时会明确提示。
    Setup 与 Repair 只做文件复制和 config.json 生成，不写注册表、不创建计划任务、
    不安装任何常驻服务。

.PARAMETER InstallDir
    Antigravity 安装目录（与 Antigravity.exe / agy.exe 同级）。默认自动发现。

.PARAMETER SourceDir
    发布包母本目录，即包含 ide\version.dll 或 cli\dbghelp.dll 的目录。默认自动发现。
    母本必须位于安装目录之外，否则下一次自动更新会把母本连同已部署补丁一起清掉。

.PARAMETER ProxyHost / ProxyPort / ProxyType
    本地代理监听地址。Setup 时若未指定 ProxyPort，脚本按 已有配置 → Windows 系统代理 → 环境变量 → 常用端口
    （Clash / Mihomo 7890、Clash Verge Rev 7897、v2rayN 10808/10809 等）的顺序，逐个识别协议（SOCKS5 / HTTP）
    并建立到 www.gstatic.com:443 的完整隧道，取第一个真正可用的代理写入配置（免配置）。

.PARAMETER OverwriteConfig
    允许覆盖安装目录内已有的 config.json。默认不覆盖，以保留用户配好的端口；
    例外：已有配置的代理验证不通、而探测到了可用代理时，只改 proxy 的 host / port / type
    （改前备份到 %LOCALAPPDATA%\antigravity-proxy\config-backups，最多保留 10 份）。

.PARAMETER WindowHours
    代理、后端日志比对窗口（小时），默认 24。

.PARAMETER TaskPid
    只统计该 PID 在窗口内的代理日志，不据此推断父子进程或业务请求的结果。

.PARAMETER Json
    以 JSON 输出体检结果，便于其它工具或 CI 消费。

.PARAMETER NoRun
    只加载函数定义不执行主流程，供测试脚本点源引用。

.PARAMETER SkipExtension
    Setup / Repair 时不安装配套插件：IDE 目录不装 antigravity-proxy.vsix，客户端目录不装桌面插件
    antigravity-proxy-monitor（从 VSIX 载荷 payload/desktop-plugin 提取）。CLI 没有配套插件。
    Lite 母本自动跳过插件安装、检查和安装建议，无需再指定此开关。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\doctor.ps1

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\doctor.ps1 -Action Setup -ProxyPort 7897

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\doctor.ps1 -Action Repair -Yes
#>
[CmdletBinding()]
param(
    [ValidateSet("Diagnose", "Setup", "Repair")]
    [string]$Action = "Diagnose",
    [string]$InstallDir = "",
    [string]$SourceDir = "",
    [string]$ProxyHost = "",
    [int]$ProxyPort = 0,
    [ValidateSet("", "socks5", "http")]
    [string]$ProxyType = "",
    [switch]$OverwriteConfig,
    [switch]$Yes,
    [ValidateRange(1, 8760)][int]$WindowHours = 24,
    [switch]$Json,
    [switch]$NoRun,
    [switch]$SkipExtension,
    [ValidateRange(0, 2147483647)][int]$TaskPid = 0
)

$ErrorActionPreference = "Stop"

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:Findings = New-Object System.Collections.ArrayList
$script:Verdicts = New-Object System.Collections.ArrayList
$script:Results = New-Object System.Collections.ArrayList
$script:WorstExitCode = 0

$script:LevelColor = @{
    Pass = "Green"
    Info = "Cyan"
    Warn = "Yellow"
    Fail = "Red"
}
$script:LevelLabel = @{
    Pass = "[通过]"
    Info = "[信息]"
    Warn = "[警告]"
    Fail = "[错误]"
}

# 常用本地代理监听端口：Clash / Mihomo、Clash Verge Rev、v2rayN、Shadowsocks 等。
$script:CommonProxyPorts = @(7890, 7897, 7891, 10808, 10809, 1080, 8118)

$script:IdeExeNames = @("Antigravity.exe", "Antigravity IDE.exe")
$script:CliExeNames = @("agy.exe")

# 关键进程名。language_server.exe 是 Antigravity 2.0 之后的新命名，
# language_server_windows_x64 保留旧版兼容。
$script:HostProcessNames = @("Antigravity", "Antigravity IDE", "agy")
$script:ChildProcessNames = @("language_server", "language_server_windows_x64", "node")
$script:TunnelTimeoutPattern = '(?:i/o timeout|timed out|deadline exceeded)\s*\(tunnel\s+'

# ---------------------------------------------------------------------------
# 输出与基础工具
# ---------------------------------------------------------------------------

function Write-Line {
    param([string]$Text, [string]$Color = "Gray")
    if ($Json) { return }
    Write-Host $Text -ForegroundColor $Color
}

function Write-Section {
    param([string]$Title)
    if ($Json) { return }
    Write-Host ""
    Write-Host "== $Title ==" -ForegroundColor White
}

function Add-Finding {
    param(
        [Parameter(Mandatory = $true)]
        [ValidateSet("Pass", "Info", "Warn", "Fail")]
        [string]$Level,
        [Parameter(Mandatory = $true)]
        [string]$Code,
        [Parameter(Mandatory = $true)]
        [string]$Message,
        [string]$Hint = ""
    )
    $finding = [pscustomobject]@{
        Level   = $Level
        Code    = $Code
        Message = $Message
        Hint    = $Hint
    }
    [void]$script:Findings.Add($finding)
    if (-not $Json) {
        Write-Host ("  {0} {1}  {2}" -f $script:LevelLabel[$Level], $Code, $Message) `
            -ForegroundColor $script:LevelColor[$Level]
        if (-not [string]::IsNullOrWhiteSpace($Hint)) {
            Write-Host ("         建议: {0}" -f $Hint) -ForegroundColor DarkGray
        }
    }
    # 故意不返回对象：Add-Finding 会被裸调用，返回值会污染流水线并打乱报告排版。
}

function Add-Verdict {
    param([Parameter(Mandatory = $true)][string]$Text)
    if (-not $script:Verdicts.Contains($Text)) {
        [void]$script:Verdicts.Add($Text)
    }
}

function Get-CodeCount {
    param(
        [Parameter(Mandatory = $true)][string]$Code,
        [ValidateSet("All", "Pass", "Info", "Warn", "Fail")][string]$Level = "All"
    )
    $items = $script:Findings | Where-Object { $_.Code -eq $Code }
    if ($Level -ne "All") { $items = $items | Where-Object { $_.Level -eq $Level } }
    return @($items).Count
}

function Get-LevelCount {
    param([Parameter(Mandatory = $true)][ValidateSet("Pass", "Info", "Warn", "Fail")][string]$Level)
    return @($script:Findings | Where-Object { $_.Level -eq $Level }).Count
}

function Get-NormalizedPath {
    param([AllowNull()][string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return "" }
    try {
        return [IO.Path]::GetFullPath($Path).TrimEnd([char[]]@('\', '/'))
    } catch {
        return $Path.TrimEnd([char[]]@('\', '/'))
    }
}

function Test-PathInside {
    param([AllowNull()][string]$Child, [AllowNull()][string]$Parent)
    $childPath = Get-NormalizedPath $Child
    $parentPath = Get-NormalizedPath $Parent
    if ([string]::IsNullOrWhiteSpace($childPath) -or [string]::IsNullOrWhiteSpace($parentPath)) {
        return $false
    }
    return $childPath.Equals($parentPath, 'OrdinalIgnoreCase') -or
        $childPath.StartsWith(($parentPath + '\'), 'OrdinalIgnoreCase') -or
        $childPath.StartsWith(($parentPath + '/'), 'OrdinalIgnoreCase')
}

function Test-FileExists {
    param([AllowNull()][string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    return Test-Path -LiteralPath $Path -PathType Leaf
}

function Get-FileSha256 {
    param([string]$Path)
    if (-not (Test-FileExists $Path)) { return "" }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

# 读取 PE 头判断架构，避免把 x86 补丁放进 x64 主程序目录。
function Get-PeArchitecture {
    param([string]$Path)
    if (-not (Test-FileExists $Path)) { return "缺失" }
    $stream = $null
    try {
        $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
        $reader = New-Object IO.BinaryReader($stream)
        $stream = $null
        try {
            if ($reader.ReadInt16() -ne 0x5A4D) { return "非 PE" }        # "MZ"
            $reader.BaseStream.Position = 0x3C
            $peOffset = $reader.ReadInt32()
            if ($peOffset -le 0 -or ($peOffset + 6) -gt $reader.BaseStream.Length) { return "非 PE" }
            $reader.BaseStream.Position = $peOffset
            if ($reader.ReadInt32() -ne 0x00004550) { return "非 PE" }    # "PE\0\0"
            $machine = $reader.ReadUInt16()
            switch ($machine) {
                0x014c { return "x86" }
                0x8664 { return "x64" }
                0xAA64 { return "ARM64" }
                default { return ("未知 0x{0:X4}" -f $machine) }
            }
        } finally { $reader.Dispose() }
    } catch {
        return "读取失败"
    } finally {
        if ($stream) { $stream.Dispose() }
    }
}

# config-web.html 可能导出带注释的 JSONC，这里做容错解析。
function ConvertFrom-TolerantJson {
    param([AllowNull()][string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
    try { return ($Text | ConvertFrom-Json) } catch { }

    $builder = New-Object Text.StringBuilder
    foreach ($line in ($Text -split "`r?`n")) {
        $lineBuilder = New-Object Text.StringBuilder
        $inString = $false
        $previous = ''
        $index = 0
        while ($index -lt $line.Length) {
            $char = $line[$index]
            if ($inString) {
                [void]$lineBuilder.Append($char)
                if ($char -eq '"' -and $previous -ne '\') { $inString = $false }
                $previous = $char
                $index++
                continue
            }
            if ($char -eq '"') {
                $inString = $true
                [void]$lineBuilder.Append($char)
                $previous = $char
                $index++
                continue
            }
            if ($char -eq '/' -and ($index + 1) -lt $line.Length) {
                $next = $line[$index + 1]
                if ($next -eq '/') { break }
                if ($next -eq '*') {
                    $close = $line.IndexOf('*/', ($index + 2))
                    if ($close -lt 0) { break }
                    $index = $close + 2
                    continue
                }
            }
            [void]$lineBuilder.Append($char)
            $previous = $char
            $index++
        }
        [void]$builder.AppendLine($lineBuilder.ToString())
    }
    $cleaned = [regex]::Replace($builder.ToString(), ',(\s*[}\]])', '$1')
    try { return ($cleaned | ConvertFrom-Json) } catch { return $null }
}

function Read-TextFile {
    param([string]$Path)
    if (-not (Test-FileExists $Path)) { return "" }
    $stream = $null
    try {
        $stream = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
        $reader = New-Object IO.StreamReader($stream, [Text.Encoding]::UTF8)
        $stream = $null
        $text = $reader.ReadToEnd()
        $reader.Dispose()
        return $text
    } catch {
        return ""
    } finally {
        if ($stream) { $stream.Dispose() }
    }
}

function Read-JsonFile {
    param([string]$Path)
    $text = Read-TextFile $Path
    if ([string]::IsNullOrWhiteSpace($text)) { return $null }
    return (ConvertFrom-TolerantJson $text)
}

function Write-JsonFile {
    param([string]$Path, [Parameter(Mandatory = $true)]$Object)
    $text = ($Object | ConvertTo-Json -Depth 20)
    # 先写同目录临时文件再替换：写入中途出错（磁盘满、被占用）时原文件内容不变
    $tmp = "{0}.doctor-{1}.tmp" -f $Path, [guid]::NewGuid().ToString('N').Substring(0, 8)
    try {
        [IO.File]::WriteAllText($tmp, $text, $script:Utf8NoBom)
        # 目标已存在用 Replace（同卷原子替换并保留原文件的 ACL）；传 [NullString] 表示不另留备份（PowerShell 会把 $null 转成空串）
        if (Test-Path -LiteralPath $Path -PathType Leaf) { [IO.File]::Replace($tmp, $Path, [NullString]::Value) }
        else { [IO.File]::Move($tmp, $Path) }
    } catch {
        Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
        throw
    }
}

function Read-FileTail {
    param([string]$Path, [int]$Lines = 500)
    $text = Read-TextFile $Path
    if ([string]::IsNullOrWhiteSpace($text)) { return @() }
    $all = @($text -split "`r?`n")
    if ($all.Count -gt $Lines) {
        return @($all[($all.Count - $Lines)..($all.Count - 1)])
    }
    return $all
}

function Test-TcpPort {
    param([string]$ComputerName = "127.0.0.1", [int]$Port = 0, [int]$TimeoutMs = 1200)
    if ($Port -le 0) { return $false }
    $client = New-Object Net.Sockets.TcpClient
    try {
        $async = $client.ConnectAsync($ComputerName, $Port)
        if (-not $async.Wait($TimeoutMs)) { return $false }
        return $client.Connected
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

# DLL 把 https 当作 http 处理（Config.hpp），比较类型前先归一
function Get-NormalizedProxyType {
    param([string]$Type)
    $t = ([string]$Type).Trim().ToLowerInvariant()
    if ($t -eq "https") { return "http" }
    return $t
}

# 探测端口实际使用的代理协议，返回 "socks5" / "http" / ""（不通或无法判断）。
# 1) 先发 SOCKS5 问候 05 01 00：SOCKS5 / 混合端口会立即回 05 xx；
# 2) 否则另起连接发 CONNECT 127.0.0.1:9（本机 discard 端口通常未监听，HTTP 代理会立即回 502 等错误，不必等上游节点）：
#    回包以 "HTTP/" 开头即 HTTP 代理（407 需要认证也算）。
# 背景：SOCKS5 配到 HTTP 端口（v2rayN 10809、Privoxy 8118 等）是“换了代理软件就不行”的最常见原因。
function Test-ProxyProtocol {
    param([string]$ComputerName = "127.0.0.1", [int]$Port = 0, [int]$TimeoutMs = 2000)
    if ($Port -le 0) { return "" }
    $exchange = {
        param([byte[]]$Request)
        $client = New-Object Net.Sockets.TcpClient
        try {
            $async = $client.ConnectAsync($ComputerName, $Port)
            if (-not $async.Wait($TimeoutMs) -or -not $client.Connected) { return $null }
            $stream = $client.GetStream()
            $stream.ReadTimeout = $TimeoutMs
            $stream.WriteTimeout = $TimeoutMs
            $stream.Write($Request, 0, $Request.Length)
            $buffer = New-Object byte[] 16
            $read = $stream.Read($buffer, 0, $buffer.Length)
            if ($read -le 0) { return $null }
            return , ([byte[]]($buffer[0..($read - 1)]))
        } catch {
            return $null
        } finally {
            $client.Close()
        }
    }
    $reply = & $exchange ([byte[]](5, 1, 0))
    if ($reply -and $reply[0] -eq 5) { return "socks5" }
    $connect = [Text.Encoding]::ASCII.GetBytes("CONNECT 127.0.0.1:9 HTTP/1.1`r`nHost: 127.0.0.1:9`r`n`r`n")
    $reply = & $exchange $connect
    if ($reply -and $reply.Length -ge 5 -and [Text.Encoding]::ASCII.GetString($reply, 0, 5) -eq "HTTP/") { return "http" }
    return ""
}

# 代理隧道验证的目标：与 IDE 插件 proxyProbe.js 的 DEFAULT_TARGET 一致（只做握手、不发业务数据）
$script:ProxyProbeTarget = @{ Host = "www.gstatic.com"; Port = 443 }
# 未指定端口时是否自动探测“真正可用”的代理（测试脚本可关掉，避免依赖本机代理环境）
$script:ProxyAutoDetect = $true
# 自动修正代理前的 config.json 备份目录（测试脚本改到临时目录）
$script:ConfigBackupDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "antigravity-proxy\config-backups"

# 通过代理与目标站点建立完整隧道：SOCKS5 走 RFC 1928 CONNECT（域名交给代理解析，支持 RFC 1929 账密），HTTP 走 CONNECT（支持 Basic 账密）。
# 只判断隧道是否建立（SOCKS5 回 REP=00 / HTTP 回 200），不发送任何业务数据。
# 与 Test-ProxyProtocol 的区别：端口在听、协议也对，但代理没有可用节点（Clash 未开核心、端口被其它程序占用）时这里返回 $false。
function Test-ProxyTunnel {
    param(
        [string]$ComputerName = "127.0.0.1", [int]$Port = 0, [string]$Type = "socks5", [int]$TimeoutMs = 5000,
        [string]$Username = "", [string]$Password = "",
        [string]$TargetHost = $script:ProxyProbeTarget.Host, [int]$TargetPort = $script:ProxyProbeTarget.Port
    )
    if ($Port -le 0) { return $false }
    $client = New-Object Net.Sockets.TcpClient
    try {
        $async = $client.ConnectAsync($ComputerName, $Port)
        if (-not $async.Wait($TimeoutMs) -or -not $client.Connected) { return $false }
        $stream = $client.GetStream()
        $stream.ReadTimeout = $TimeoutMs
        $stream.WriteTimeout = $TimeoutMs
        $buffer = New-Object byte[] 512
        if ((Get-NormalizedProxyType $Type) -eq "http") {
            $auth = ""
            if ($Username) {
                $token = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(("{0}:{1}" -f $Username, $Password)))
                $auth = "Proxy-Authorization: Basic $token`r`n"
            }
            $req = [Text.Encoding]::ASCII.GetBytes(("CONNECT {0}:{1} HTTP/1.1`r`nHost: {0}:{1}`r`n{2}`r`n" -f $TargetHost, $TargetPort, $auth))
            $stream.Write($req, 0, $req.Length)
            $read = $stream.Read($buffer, 0, $buffer.Length)
            if ($read -le 0) { return $false }
            return ([Text.Encoding]::ASCII.GetString($buffer, 0, $read) -match '^HTTP/1\.[01] 200')
        }
        # SOCKS5 问候：有账密时同时声明“无认证 / 用户名密码”两种方式
        $greet = if ($Username) { [byte[]](5, 2, 0, 2) } else { [byte[]](5, 1, 0) }
        $stream.Write($greet, 0, $greet.Length)
        $read = $stream.Read($buffer, 0, 2)
        if ($read -lt 2 -or $buffer[0] -ne 5) { return $false }
        if ($buffer[1] -eq 2) {
            if (-not $Username) { return $false }
            $u = [Text.Encoding]::UTF8.GetBytes($Username)
            $p = [Text.Encoding]::UTF8.GetBytes($Password)
            $authReq = New-Object System.Collections.Generic.List[byte]
            $authReq.Add([byte]1); $authReq.Add([byte]$u.Length); $authReq.AddRange($u); $authReq.Add([byte]$p.Length); $authReq.AddRange($p)
            $arr = $authReq.ToArray()
            $stream.Write($arr, 0, $arr.Length)
            $read = $stream.Read($buffer, 0, 2)
            if ($read -lt 2 -or $buffer[1] -ne 0) { return $false }
        } elseif ($buffer[1] -ne 0) {
            return $false
        }
        $hostBytes = [Text.Encoding]::ASCII.GetBytes($TargetHost)
        $req = New-Object System.Collections.Generic.List[byte]
        $req.AddRange([byte[]](5, 1, 0, 3, $hostBytes.Length))
        $req.AddRange($hostBytes)
        $req.Add([byte](($TargetPort -shr 8) -band 0xFF))
        $req.Add([byte]($TargetPort -band 0xFF))
        $arr = $req.ToArray()
        $stream.Write($arr, 0, $arr.Length)
        $read = $stream.Read($buffer, 0, $buffer.Length)
        return ($read -ge 2 -and $buffer[0] -eq 5 -and $buffer[1] -eq 0)
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

# 解析代理地址：scheme://[user:pass@]host:port 或 host:port；scheme 给出协议提示（socks* → socks5，http* → http）
function ConvertTo-ProxyEndpoint {
    param([string]$Value, [string]$Source)
    $s = ([string]$Value).Trim()
    if (-not $s) { return $null }
    if ($s -notmatch '^(?:(?<scheme>[a-zA-Z][a-zA-Z0-9+.-]*)://)?(?:[^@/]*@)?(?<host>\[[^\]]+\]|[^:/]+):(?<port>\d{1,5})(?:/.*)?$') { return $null }
    $port = [int]$Matches['port']
    if ($port -lt 1 -or $port -gt 65535) { return $null }
    $scheme = ([string]$Matches['scheme']).ToLowerInvariant()
    $hint = ""
    if ($scheme.StartsWith("socks")) { $hint = "socks5" } elseif ($scheme.StartsWith("http")) { $hint = "http" }
    return [pscustomobject]@{ Host = $Matches['host'].Trim('[', ']'); Port = $port; Hint = $hint; Source = $Source; Username = ""; Password = "" }
}

function Get-ProxySourceName {
    param([string]$Source)
    switch ($Source) {
        "config" { return "已有配置" }
        "system" { return "Windows 系统代理" }
        "env" { return "环境变量" }
        default { return "常用端口" }
    }
}

# 候选代理端点（按可信度排序，与 IDE 插件 proxyScan.js 一致）：已有配置 → Windows 系统代理 → 环境变量 → 常用端口
function Get-ProxyCandidates {
    param($ExistingProxy)
    $list = New-Object System.Collections.Generic.List[object]
    $seen = @{}
    $add = {
        param($ep)
        if (-not $ep) { return }
        $key = ("{0}:{1}" -f $ep.Host, $ep.Port).ToLowerInvariant()
        if ($seen.ContainsKey($key)) { return }
        $seen[$key] = $true
        $list.Add($ep)
    }
    if ($ExistingProxy -and [int]$ExistingProxy.port -gt 0) {
        $existingHost = if ([string]::IsNullOrWhiteSpace([string]$ExistingProxy.host)) { "127.0.0.1" } else { [string]$ExistingProxy.host }
        # 已有配置的账密只用于它自己的端点，不发给其它端口
        $user = [string]$ExistingProxy.username; if (-not $user) { $user = [string]$ExistingProxy.user }
        $pass = [string]$ExistingProxy.password; if (-not $pass) { $pass = [string]$ExistingProxy.pass }
        & $add ([pscustomobject]@{ Host = $existingHost; Port = [int]$ExistingProxy.port; Hint = (Get-NormalizedProxyType ([string]$ExistingProxy.type)); Source = "config"; Username = $user; Password = $pass })
    }
    try {
        $ie = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction Stop
        if ($ie.ProxyEnable -eq 1 -and -not [string]::IsNullOrWhiteSpace([string]$ie.ProxyServer)) {
            # ProxyServer 可能是 "host:port"，也可能是 "http=h:p;https=h:p;socks=h:p"
            foreach ($part in ([string]$ie.ProxyServer -split ';')) {
                $p = $part.Trim()
                if (-not $p) { continue }
                $hint = ""
                if ($p -match '^(?<k>[A-Za-z]+)=(?<v>.+)$') {
                    $k = $Matches['k'].ToLowerInvariant()
                    $p = $Matches['v']
                    if ($k -eq "socks") { $hint = "socks5" } elseif ($k -eq "http" -or $k -eq "https") { $hint = "http" } else { continue }
                }
                $ep = ConvertTo-ProxyEndpoint $p "system"
                if ($ep -and $hint -and -not $ep.Hint) { $ep.Hint = $hint }
                & $add $ep
            }
        }
    } catch { }
    foreach ($name in @("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY")) {
        & $add (ConvertTo-ProxyEndpoint ([Environment]::GetEnvironmentVariable($name)) "env")
    }
    foreach ($p in $script:CommonProxyPorts) {
        & $add ([pscustomobject]@{ Host = "127.0.0.1"; Port = [int]$p; Hint = ""; Source = "port"; Username = ""; Password = "" })
    }
    return , $list.ToArray()
}

# 逐个候选找“真正可用”的代理：端口在听 → 识别协议 → 建立到目标站点的完整隧道。
# 混合端口（如 Clash 7890）SOCKS5 与 HTTP 都能用时优先 SOCKS5（支持 UDP 转发，与插件一致）；SOCKS5 隧道不通再试 HTTP。
function Find-WorkingProxy {
    param([object[]]$Candidates, [int]$TimeoutMs = 5000)
    foreach ($c in $Candidates) {
        if (-not $c) { continue }
        if (-not (Test-TcpPort -ComputerName $c.Host -Port $c.Port)) { continue }
        $detected = Test-ProxyProtocol -ComputerName $c.Host -Port $c.Port
        if (-not $detected) { $detected = [string]$c.Hint }
        if (-not $detected) { continue }
        $types = if ($detected -eq "socks5") { @("socks5", "http") } else { @("http") }
        # 已有配置：先试配置里写的协议（混合端口两种都通时不无谓改动它）
        if ($c.Source -eq "config" -and $c.Hint -and ($types -contains $c.Hint)) { $types = @($c.Hint) + @($types | Where-Object { $_ -ne $c.Hint }) }
        foreach ($t in $types) {
            if (Test-ProxyTunnel -ComputerName $c.Host -Port $c.Port -Type $t -TimeoutMs $TimeoutMs -Username ([string]$c.Username) -Password ([string]$c.Password)) {
                return [pscustomobject]@{ Host = $c.Host; Port = [int]$c.Port; Type = $t; Source = $c.Source }
            }
        }
    }
    return $null
}

# 只改已有 config.json 的代理三要素（host / port / type），其它设置保持不变；同一端点才保留账密。
# 改前备份到 $script:ConfigBackupDir（安装目录会被客户端 / IDE 更新重建，备份不能放在那里），文件名带安装目录名与时间，最多保留 10 份。
# 返回备份文件路径；读不到原文件返回空串。
function Update-ConfigProxy {
    param([string]$Path, $Proxy)
    $cfg = Read-JsonFile $Path
    if (-not $cfg) { return "" }
    $old = $cfg.proxy
    New-Item -ItemType Directory -Path $script:ConfigBackupDir -Force | Out-Null
    $owner = (Split-Path -Leaf (Split-Path -Parent $Path)) -replace '[^\w.-]', '_'
    $backup = Join-Path $script:ConfigBackupDir ("{0}-config-{1}.json" -f $owner, (Get-Date -Format "yyyyMMddHHmmssfff"))
    Copy-Item -LiteralPath $Path -Destination $backup -Force
    # 只清理本函数生成的备份（名称以时间结尾，按时间排序）
    Get-ChildItem -LiteralPath $script:ConfigBackupDir -File -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '-config-\d{17}\.json$' } | Sort-Object { $_.Name.Substring($_.Name.Length - 22) } -Descending |
        Select-Object -Skip 10 | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    $newProxy = [pscustomobject]@{ type = $Proxy.Type; host = $Proxy.Host; port = [int]$Proxy.Port }
    $sameEndpoint = $old -and ([string]$old.host -eq [string]$Proxy.Host) -and ([int]$old.port -eq [int]$Proxy.Port)
    if ($sameEndpoint) {
        foreach ($f in @("username", "password", "user", "pass")) {
            if ($old.PSObject.Properties.Name -contains $f) { $newProxy | Add-Member -NotePropertyName $f -NotePropertyValue $old.$f -Force }
        }
    }
    $cfg | Add-Member -NotePropertyName "proxy" -NotePropertyValue $newProxy -Force
    Write-JsonFile -Path $Path -Object $cfg
    return $backup
}

function Confirm-Choice {
    param([string]$Question)
    if ($Yes) { return $true }
    if (-not [Environment]::UserInteractive) { return $true }
    $answer = Read-Host "$Question [y/N]"
    return ($answer -match '^\s*[yY]')
}

function Get-TimeFromLine {
    param([string]$Line, [datetime]$Now = [datetime]::Now)
    if ($Line -match '(?<y>\d{4})-(?<mo>\d{2})-(?<d>\d{2})[ T](?<h>\d{2}):(?<mi>\d{2}):(?<s>\d{2})') {
        try {
            return [datetime]::new(
                [int]$Matches['y'], [int]$Matches['mo'], [int]$Matches['d'],
                [int]$Matches['h'], [int]$Matches['mi'], [int]$Matches['s'])
        } catch { return $null }
    }
    # language_server.log 的 klog 形式: E1015 19:29:32.694
    if ($Line -match '[EWIF](?<mo>\d{2})(?<d>\d{2})\s+(?<h>\d{2}):(?<mi>\d{2}):(?<s>\d{2})') {
        try {
            # klog 省略年份。跨年体检时，上一年 12 月的尾日志仍可能在窗口内。
            $year = $Now.Year
            if ($Now.Month -eq 1 -and [int]$Matches['mo'] -eq 12) { $year-- }
            return [datetime]::new(
                $year, [int]$Matches['mo'], [int]$Matches['d'],
                [int]$Matches['h'], [int]$Matches['mi'], [int]$Matches['s'])
        } catch { return $null }
    }
    return $null
}

# ---------------------------------------------------------------------------
# 目录与母本发现
# ---------------------------------------------------------------------------

function Test-AntigravityDir {
    param([AllowNull()][string]$Dir)
    if ([string]::IsNullOrWhiteSpace($Dir)) { return $false }
    if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { return $false }
    foreach ($exe in ($script:IdeExeNames + $script:CliExeNames)) {
        if (Test-FileExists (Join-Path $Dir $exe)) { return $true }
    }
    return $false
}

function Get-VariantOfDir {
    param([string]$Dir)
    if (Test-FileExists (Join-Path $Dir "agy.exe")) { return "cli" }
    return "ide"
}

function Get-PatchFileNames {
    param([string]$Variant)
    if ($Variant -eq "cli") { return @("dbghelp.dll", "antigravity_proxy.dll") }
    return @("version.dll")
}

# 可选补丁文件（Issue #164）：母本里有就一并部署/恢复，没有也不算失败。
# agy-acp-proxy.exe 只在其它编辑器经 ACP 启动 Agent 时使用；旧版发布包不含它，不能列为必需文件。
function Get-OptionalPatchFileNames {
    param([string]$Variant)
    if ($Variant -eq "cli") { return @("agy-acp-proxy.exe") }
    return @()
}

function Copy-OptionalPatchFiles {
    param([string]$SrcDir, [string]$BaseDir, [string]$Variant)
    foreach ($file in (Get-OptionalPatchFileNames $Variant)) {
        if (-not (Test-FileExists (Join-Path $SrcDir $file))) { continue }
        try {
            $path = Copy-PatchFile -SrcDir $SrcDir -BaseDir $BaseDir -FileName $file
            Add-Finding -Level "Pass" -Code "OptionalPatchDeployed" -Message ("已部署可选文件 {0}" -f $path)
        } catch {
            # 可选文件失败只告警：不影响 agy.exe 本身的代理补丁
            Add-Finding -Level "Warn" -Code "OptionalPatchFailed" `
                -Message ("部署可选文件 {0} 失败: {1}" -f $file, $_.Exception.Message) `
                -Hint "该文件仅供其它编辑器经 ACP 启动 Agent 时使用；被占用时请先关闭正在使用它的编辑器后重试。"
        }
    }
}

function Find-InstallDirs {
    $found = New-Object System.Collections.Generic.List[string]

    function Add-Candidate {
        param([string]$Dir)
        if (-not (Test-AntigravityDir $Dir)) { return }
        $normalized = Get-NormalizedPath $Dir
        if (-not $found.Contains($normalized)) { [void]$found.Add($normalized) }
    }

    $registryRoots = @(
        "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
        "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
    )
    foreach ($root in $registryRoots) {
        Get-ItemProperty -Path $root -ErrorAction SilentlyContinue | ForEach-Object {
            $display = [string]$_.DisplayName
            if ($display -notmatch '(?i)antigravity') { return }
            # 部分安装器（实测第三方「Antigravity Tools」）把路径连同引号写进 InstallLocation：先去掉两端引号与空白
            $location = ([string]$_.InstallLocation).Trim().Trim('"')
            if ([string]::IsNullOrWhiteSpace($location)) { return }
            Add-Candidate $location
            # 部分安装器把 InstallLocation 写成父目录，主程序在一级子目录里。
            # 路径非法时 -Directory 动态参数无法绑定会抛出终止错误（脚本级 ErrorAction=Stop），这里吞掉，不能让整个体检中断
            try {
                Get-ChildItem -LiteralPath $location -Directory -ErrorAction Stop |
                    ForEach-Object { Add-Candidate $_.FullName }
            } catch { }
        }
    }

    $knownPaths = @(@(
        (Join-Path $env:LOCALAPPDATA "Programs\antigravity"),
        (Join-Path $env:ProgramFiles "Antigravity"),
        (Join-Path $env:LOCALAPPDATA "Programs\Antigravity IDE"),
        (Join-Path $env:ProgramFiles "Antigravity IDE"),
        $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} "Antigravity IDE" })
    ) | Where-Object { $_ })
    foreach ($path in $knownPaths) { Add-Candidate $path }

    # 正在运行的主进程最能代表用户实际使用的入口。
    Get-Process -Name $script:HostProcessNames -ErrorAction SilentlyContinue | ForEach-Object {
        try {
            if ($_.Path) { Add-Candidate (Split-Path -Parent $_.Path) }
        } catch { }
    }

    return @($found | Sort-Object)
}

function Get-DoctorStatePath {
    $dir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) "antigravity-proxy"
    return Join-Path $dir "doctor-state.json"
}

function Save-DoctorSource {
    param([string]$BaseDir, [string]$Variant, [string]$SrcDir)
    if ([string]::IsNullOrWhiteSpace($SrcDir) -or [string]::IsNullOrWhiteSpace($BaseDir)) { return }
    if (Test-PathInside $SrcDir $BaseDir) { return }

    $statePath = Get-DoctorStatePath
    $stateDir = Split-Path -Parent $statePath
    if (-not (Test-Path -LiteralPath $stateDir -PathType Container)) {
        New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    }
    $state = Read-JsonFile $statePath
    if (-not $state) { $state = [pscustomobject]@{ sources = @() } }
    if ($state.PSObject.Properties.Name -notcontains "sources") {
        $state | Add-Member -NotePropertyName "sources" -NotePropertyValue @()
    }

    $entry = [pscustomobject]@{
        variant     = $Variant
        install_dir = $BaseDir
        source_dir  = $SrcDir
        saved_at    = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    }
    $kept = @($state.sources | Where-Object {
        -not ($_.variant -eq $Variant -and ([string]$_.install_dir) -eq $BaseDir)
    })
    $merged = @($kept + $entry)
    $state | Add-Member -NotePropertyName "sources" -NotePropertyValue $merged -Force
    Write-JsonFile -Path $statePath -Object $state
}

# 包根目录和显式母本都可能来自 Lite，安装资格以标记文件为准。
function Test-LitePackage([string]$SrcDir = '') {
    $root = if ($script:LiteMarkerDir) { $script:LiteMarkerDir } else { $PSScriptRoot }
    if (Test-FileExists (Join-Path $root 'README-LITE.md')) { return $true }
    if (-not $SrcDir) { return $false }
    $parent = Split-Path -Parent $SrcDir
    return ($parent -and (Test-FileExists (Join-Path $parent 'README-LITE.md')))
}

# 在线目录名只用于阻止标记丢失后回退到完整版，不凭目录名信任或安装其中的文件。
function Get-BoundLiteSource($State, [string]$Dir, [string]$Variant) {
    foreach ($entry in @($State.sources)) {
        if ($entry.install_dir -ne $Dir -or $entry.variant -ne $Variant -or -not $entry.source_dir) { continue }
        $src = Get-NormalizedPath $entry.source_dir
        if ((Test-LitePackage $src) -or $src -match '[\\/](ide|cli)-lite-win-x(64|86)[\\/](ide|cli)$') { return $src }
    }
    return ''
}

function Find-SourceDir {
    param([string]$Variant, [string]$KnownInstallDir)
    $candidates = New-Object System.Collections.Generic.List[string]

    if (Test-LitePackage) {
        # Lite 内的修复工具只认本包或另一个带 Lite 标记的明确来源，缺包时不去其它路径寻找完整版。
        $src = if ($SourceDir) { Get-NormalizedPath $SourceDir } else { Join-Path $PSScriptRoot $Variant }
        if (-not $src -or -not (Test-FileExists (Join-Path (Split-Path -Parent $src) 'README-LITE.md'))) { return '' }
        [void]$candidates.Add($src)
    } elseif (-not [string]::IsNullOrWhiteSpace($SourceDir)) {
        [void]$candidates.Add((Get-NormalizedPath $SourceDir))
    } else {
        # 用户从仓库或另一份 doctor 修复时也按安装目录绑定 Lite，不能误取其它宿主的完整版母本。
        $state = Read-JsonFile (Get-DoctorStatePath)
        $bound = Get-BoundLiteSource $state $KnownInstallDir $Variant
        if ($bound) {
            if (-not (Test-LitePackage $bound) -or (Test-PathInside $bound $KnownInstallDir) -or
                -not (Test-Path -LiteralPath $bound -PathType Container)) { return '' }
            return $bound
        }
        # 发布包内运行（脚本与 ide/ 同级）与源码仓内运行（output/ide）两种布局都要覆盖。
        $roots = @(
            (Join-Path $PSScriptRoot $Variant),
            (Join-Path $PSScriptRoot ("..\output\" + $Variant)),
            (Join-Path (Split-Path -Parent $PSScriptRoot) $Variant),
            (Join-Path (Split-Path -Parent $PSScriptRoot) ("output\" + $Variant))
        )
        foreach ($root in $roots) { [void]$candidates.Add((Get-NormalizedPath $root)) }

        # 上次成功部署时记录的母本位置，让 -Action Repair 不带参数也能直接用。
        if ($state -and $state.sources) {
            foreach ($item in @($state.sources)) {
                if (([string]$item.variant) -ne $Variant) { continue }
                if (Test-LitePackage $item.source_dir) { continue }
                [void]$candidates.Add((Get-NormalizedPath ([string]$item.source_dir)))
            }
        }

        # 兜底：只在两个常用根目录里按名字匹配发布包，不做全盘扫描。
        $scanRoots = @(
            (Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads'),
            ([Environment]::GetFolderPath('LocalApplicationData'))
        )
        foreach ($scanRoot in $scanRoots) {
            Get-ChildItem -LiteralPath $scanRoot -Directory -Filter "*antigravity-proxy*" `
                -ErrorAction SilentlyContinue | ForEach-Object {
                [void]$candidates.Add((Get-NormalizedPath (Join-Path $_.FullName $Variant)))
                [void]$candidates.Add((Get-NormalizedPath $_.FullName))
            }
        }

        [void]$candidates.Add((Get-NormalizedPath $PSScriptRoot))
    }

    foreach ($candidate in $candidates) {
        if ([string]::IsNullOrWhiteSpace($candidate)) { continue }
        if (-not (Test-Path -LiteralPath $candidate -PathType Container)) { continue }
        if (-not [string]::IsNullOrWhiteSpace($KnownInstallDir) -and
            (Test-PathInside $candidate $KnownInstallDir)) { continue }
        foreach ($file in (Get-PatchFileNames $Variant)) {
            if (Test-FileExists (Join-Path $candidate $file)) { return $candidate }
        }
    }
    return ""
}

# ---------------------------------------------------------------------------
# 运行状态
# ---------------------------------------------------------------------------

function Get-RunningState {
    param([string]$BaseDir, [string]$Variant)

    $patchNames = @((Get-PatchFileNames $Variant) | ForEach-Object { $_.ToLowerInvariant() })
    $result = [pscustomobject]@{
        HostRunning   = 0
        HostInjected  = 0
        ChildRunning  = 0
        ChildInjected = 0
        InjectedPaths = New-Object System.Collections.Generic.HashSet[string]
        Samples       = @()
        EnumerateOk   = $true
    }

    foreach ($name in ($script:HostProcessNames + $script:ChildProcessNames)) {
        $isHost = $script:HostProcessNames -contains $name
        foreach ($proc in (Get-Process -Name $name -ErrorAction SilentlyContinue)) {
            $procPath = ""
            try { $procPath = [string]$proc.Path } catch { }

            # 只统计目标目录树内的进程：多个安装目录共存时不能互相冒名，
            # 系统里无关的 node.exe 也不该被算作后端子进程。
            if ($procPath -and -not (Test-PathInside $procPath $BaseDir)) { continue }

            if ($isHost) { $result.HostRunning++ } else { $result.ChildRunning++ }

            $loadedPath = ""
            try {
                foreach ($module in $proc.Modules) {
                    $moduleName = [IO.Path]::GetFileName($module.FileName).ToLowerInvariant()
                    if ($patchNames -notcontains $moduleName) { continue }
                    # 系统目录里的同名 version.dll 会被每个进程加载，必须按路径区分。
                    if (Test-PathInside $module.FileName $BaseDir) {
                        $loadedPath = $module.FileName
                        [void]$result.InjectedPaths.Add($module.FileName)
                        break
                    }
                }
            } catch {
                $result.EnumerateOk = $false
            }

            if ($loadedPath) {
                if ($isHost) { $result.HostInjected++ } else { $result.ChildInjected++ }
            }
            if ($result.Samples.Count -lt 8) {
                $tag = if ($loadedPath) { "已加载补丁" } else { "未加载补丁" }
                $result.Samples += ("{0} (PID {1}) {2}" -f $proc.ProcessName, $proc.Id, $tag)
            }
        }
    }
    return $result
}

# ---------------------------------------------------------------------------
# 日志证据
# ---------------------------------------------------------------------------

function Get-NewestLogFile {
    param([string]$Directory, [string[]]$Patterns)
    if ([string]::IsNullOrWhiteSpace($Directory)) { return $null }
    if (-not (Test-Path -LiteralPath $Directory -PathType Container)) { return $null }
    $best = $null
    foreach ($pattern in $Patterns) {
        Get-ChildItem -LiteralPath $Directory -Filter $pattern -File -ErrorAction SilentlyContinue |
            ForEach-Object {
                if (-not $best -or $_.LastWriteTime -gt $best.LastWriteTime) { $best = $_ }
            }
    }
    return $best
}

function Measure-LineHits {
    param([string[]]$Lines, [string]$Pattern)
    return @($Lines | Where-Object { $_ -match $Pattern }).Count
}

function Get-LastHitTime {
    param([string[]]$Lines, [string]$Pattern)
    $latest = $null
    foreach ($line in $Lines) {
        if ($line -notmatch $Pattern) { continue }
        $stamp = Get-TimeFromLine $line
        if ($stamp -and (-not $latest -or $stamp -gt $latest)) { $latest = $stamp }
    }
    return $latest
}

# #224：以每行时间为准，不能因日志被其它进程续写就把历史成功当作本次请求的证据。
function Select-WindowLogLines {
    param([string[]]$Lines, [int]$ProcessId = 0)
    $now = Get-Date
    $since = $now.AddHours(-$WindowHours)
    foreach ($line in $Lines) {
        if ($ProcessId -and $line -notmatch "^\[[^\]]+\]\s*\[PID:$ProcessId\]") { continue }
        $stamp = Get-TimeFromLine $line -Now $now
        if ($stamp -and $stamp -ge $since -and $stamp -le $now) { $line }
    }
}

function Test-ProxyLogs {
    param([string]$BaseDir)
    Write-Section "代理侧日志"

    $items = @(
        (Get-NewestLogFile (Join-Path $BaseDir "logs") @("proxy-*.log", "proxy.log")),
        (Get-NewestLogFile $BaseDir @("proxy-*.log", "proxy.log"))
    ) | Where-Object { $_ }

    if ($items.Count -eq 0) {
        Add-Finding -Level "Warn" -Code "ProxyLogMissing" `
            -Message "安装目录内没有 proxy 日志，无法确认 Hook 是否安装成功。" `
            -Hint "启动一次 Antigravity 再体检；若仍无日志，基本可以判定补丁没有被进程加载。"
        return $false
    }

    $logItem = $items | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    $logAgeMinutes = [int]((Get-Date) - $logItem.LastWriteTime).TotalMinutes
    $tail = @(Read-FileTail -Path $logItem.FullName -Lines 1500)
    $lines = @(Select-WindowLogLines $tail -ProcessId $TaskPid)
    $scope = if ($TaskPid) { "PID $TaskPid" } else { '本安装目录的进程' }
    Add-Finding -Level "Info" -Code "ProxyLogFile" `
        -Message ("读取 {0}（{1} 行，{2} 分钟前写入），{3} 最近 {4} 小时内有 {5} 行。" -f $logItem.Name, $tail.Count, $logAgeMinutes, $scope, $WindowHours, $lines.Count)
    if (-not $lines.Count) { return $false }

    $hookOk = (Measure-LineHits $lines "所有 API Hook 安装成功|Hook 安装成功") -gt 0
    $hookBad = (Measure-LineHits $lines "Hook 安装失败|MinHook 初始化失败|安装 Hook 失败") -gt 0
    $tunnelOk = (Measure-LineHits $lines "隧道建立成功|代理隧道就绪") -gt 0
    $tunnelBad = (Measure-LineHits $lines "隧道建立失败|握手失败|$script:TunnelTimeoutPattern") -gt 0
    $fakeIpRefused = (Measure-LineHits $lines '^(?=.*198\.1[89]\.)(?=.*(?:actively refused|连接被拒绝|积极拒绝))') -gt 0
    $crash = (Measure-LineHits $lines "0xc0000409|0xc0e90007") -gt 0

    if ($hookBad) {
        Add-Finding -Level "Fail" -Code "HookInstallFailed" -Message "日志显示 Hook 安装失败。" `
            -Hint "按 docs/host-network-hook-regression-fix.md 排查，并确认 DLL 与主程序架构一致。"
    } elseif ($hookOk) {
        Add-Finding -Level "Pass" -Code "HookInstalled" -Message "日志显示网络 Hook 已安装。"
    } elseif (-not $TaskPid) {
        Add-Finding -Level "Warn" -Code "HookNotObserved" -Message "日志中没有 Hook 安装成功记录。" `
            -Hint "确认 version.dll 与 config.json 来自同一次构建，并完全退出后重启 Antigravity。"
    }

    if ($tunnelBad) {
        Add-Finding -Level "Fail" -Code "TunnelFailed" -Message "$scope 有隧道失败记录。" `
            -Hint "核对失败时间、代理状态和目标服务响应。"
    } elseif ($tunnelOk) {
        Add-Finding -Level "Pass" -Code "TunnelEstablished" -Message "$scope 曾建立代理隧道；此记录不代表具体请求成功。"
    }

    if ($crash) {
        Add-Finding -Level "Fail" -Code "ProcessCrashObserved" -Message "日志中出现崩溃特征码。" `
            -Hint "参考 Issue #146：挂载 DLL 后 0xC0000409。"
    }

    if ($fakeIpRefused) {
        Add-Finding -Level "Warn" -Code "FakeIpRefused" -Message "日志中出现 198.18/19 段连接被拒绝。" `
            -Hint "FakeIP 映射未命中会出现该症状（Issue #154），可先把 fake_ip.enabled 设为 false 验证。"
    }

    return ($hookOk -and $tunnelOk -and -not ($hookBad -or $tunnelBad -or $crash))
}

function Test-AppLogs {
    param([bool]$PatchLoaded, [string]$Product = 'desktop')
    # 桌面、IDE 与独立 CLI 使用不同宿主，不能用桌面后端日志替其它产品下结论。
    $roots = switch ($Product) {
        'desktop' { Join-Path $env:APPDATA 'Antigravity\logs' }
        'ide' {
            Join-Path $env:APPDATA 'Antigravity IDE\logs'
            Join-Path ([Environment]::GetFolderPath('UserProfile')) '.antigravity-ide\logs'
        }
        default { return }
    }
    Write-Section "Antigravity 侧日志"
    $logDir = $roots | Where-Object { Test-Path -LiteralPath $_ -PathType Container } | Select-Object -First 1
    if (-not $logDir) {
        Add-Finding -Level "Info" -Code "AppLogMissing" -Message "未找到 Antigravity 日志目录，跳过日志比对。"
        return
    }

    # language_server.log 可来自上次启动；main.log 是累积追加的，独立按半小时判断。
    $lsLogPath = Join-Path $logDir "language_server.log"
    $mainLogPath = Join-Path $logDir "main.log"

    if (Test-FileExists $lsLogPath) {
        $lsItem = Get-Item -LiteralPath $lsLogPath
        $lsAgeMinutes = [int]((Get-Date) - $lsItem.LastWriteTime).TotalMinutes
        $lsLines = @(Select-WindowLogLines (Read-FileTail -Path $lsLogPath -Lines 2000))
        Add-Finding -Level "Info" -Code "BackendLogFile" `
            -Message ("language_server.log 最近 {0} 小时内有 {1} 行，{2} 分钟前写入；不按任务 PID 归因。" -f $WindowHours, $lsLines.Count, $lsAgeMinutes)

        # #224：隧道错误里的 dial tcp 是上游返回的错误文本，不证明本地后端在直连。
        $tunnelTimeouts = Measure-LineHits $lsLines $script:TunnelTimeoutPattern
        $otherLines = $lsLines -notmatch $script:TunnelTimeoutPattern
        $directDial = Measure-LineHits $otherLines "dial tcp \d+\.\d+\.\d+\.\d+:443"
        $oauthFail = Measure-LineHits $otherLines "Failed to get OAuth token"
        $backendTimeout = Measure-LineHits $otherLines "connectex|connection attempt failed|由于连接方在一段时间后"
        if ($tunnelTimeouts) {
            Add-Finding -Level "Fail" -Code "BackendTunnelTimeout" `
                -Message ("后端日志出现 {0} 条隧道超时记录。" -f $tunnelTimeouts) `
                -Hint '请按故障时间核对任务报错和代理日志；其它连接成功不能排除此故障。'
        }

        if ($directDial -gt 0 -or $oauthFail -gt 0) {
            Add-Finding -Level "Fail" -Code "BackendDirectDial" `
                -Message ("时间窗口内后端连接失败 {0} 次（dial tcp / 取 OAuth token）。" -f [Math]::Max($directDial, $oauthFail)) `
                -Hint "language_server.exe 是 Go 进程，只读环境变量、不读 Windows 系统代理，必须由补丁接管才会走代理。"
            if (-not $PatchLoaded) {
                Add-Verdict "后端在直连 Google：补丁缺失或未被加载，这就是主页白屏 / 无法登录的直接原因。"
            } else {
                Add-Verdict "补丁显示已加载但后端仍然直连：核对 child_injection、target_processes 是否覆盖 language_server.exe。"
            }
        } elseif ($backendTimeout -gt 0) {
            Add-Finding -Level "Warn" -Code "BackendTimeout" `
                -Message ("时间窗口内有 {0} 条后端连接超时记录。" -f $backendTimeout)
        } elseif ($lsLines.Count -and -not $tunnelTimeouts) {
            Add-Finding -Level "Pass" -Code "BackendHealthy" -Message "在所查后端日志中未发现直连或超时记录。"
        }

        $locationBlock = Measure-LineHits $lsLines "User location is not supported"
        if ($locationBlock -gt 0) {
            Add-Finding -Level "Fail" -Code "LocationRejected" `
                -Message ("日志命中 User location is not supported {0} 次。" -f $locationBlock) `
                -Hint "这通常不是补丁问题，而是代理出口 IP 被判不可用，参考 docs/agent-ip-diagnosis.md 更换住宅 / 普通 ISP 出口。"
            Add-Verdict "命中 location 限制：优先换出口 IP，不要继续排查注入。"
        }
    }

    if (Test-FileExists $mainLogPath) {
        $mainLines = Read-FileTail -Path $mainLogPath -Lines 2000
        $timeoutCount = Measure-LineHits $mainLines "ERR_TIMED_OUT|ERR_NETWORK_CHANGED"
        if ($timeoutCount -gt 0) {
            $lastHit = Get-LastHitTime $mainLines "ERR_TIMED_OUT|ERR_NETWORK_CHANGED"
            $isFresh = $false
            if ($lastHit) {
                $isFresh = ((Get-Date) - $lastHit).TotalMinutes -le 30
            }
            if ($isFresh) {
                Add-Finding -Level "Warn" -Code "RendererLoadTimeout" `
                    -Message ("main.log 在最近半小时内仍有 {0} 次本地页面加载超时（最近一次 {1:HH:mm:ss}）。" -f $timeoutCount, $lastHit) `
                    -Hint "本地端口本身可用，多由后端取不到数据引起；补丁恢复并重启后应消失（对应 Issue #150）。"
            } else {
                $label = if ($lastHit) { "{0:MM-dd HH:mm:ss}" -f $lastHit } else { "时间未知" }
                Add-Finding -Level "Info" -Code "RendererLoadTimeoutHistory" `
                    -Message ("main.log 累计 {0} 条本地页面加载超时，最近一次在 {1}，属于历史记录。" -f $timeoutCount, $label)
            }
        } else {
            Add-Finding -Level "Pass" -Code "RendererHealthy" -Message "main.log 没有本地页面加载超时记录。"
        }
    }
}

# ---------------------------------------------------------------------------
# 补丁与配置检查
# ---------------------------------------------------------------------------

function Test-PatchFiles {
    param([string]$BaseDir, [string]$Variant, [string]$SrcDir)

    $patchFiles = Get-PatchFileNames $Variant
    $missing = @($patchFiles | Where-Object { -not (Test-FileExists (Join-Path $BaseDir $_)) })

    if ($missing.Count -gt 0) {
        Add-Finding -Level "Fail" -Code "PatchMissing" `
            -Message ("安装目录缺少补丁文件: {0}" -f ($missing -join ", ")) `
            -Hint "Antigravity 后台静默自更新会重建安装目录并清掉这些文件，运行 -Action Repair 从母本补回。"
        Add-Verdict "补丁文件被更新冲掉：运行 doctor.ps1 -Action Repair 补回，然后完全退出并重新打开 Antigravity。"
    } else {
        Add-Finding -Level "Pass" -Code "PatchPresent" `
            -Message ("补丁文件齐全: {0}" -f ($patchFiles -join ", "))
    }

    $exeNames = if ($Variant -eq "cli") { $script:CliExeNames } else { $script:IdeExeNames }
    $exePath = $null
    foreach ($exe in $exeNames) {
        $candidate = Join-Path $BaseDir $exe
        if (Test-FileExists $candidate) { $exePath = $candidate; break }
    }
    $exeArch = if ($exePath) { Get-PeArchitecture $exePath } else { "缺失" }

    foreach ($file in $patchFiles) {
        $filePath = Join-Path $BaseDir $file
        if (-not (Test-FileExists $filePath)) { continue }
        $dllArch = Get-PeArchitecture $filePath
        if ($dllArch -in @("非 PE", "读取失败", "缺失")) {
            Add-Finding -Level "Fail" -Code "PatchFileInvalid" `
                -Message ("{0} 不是有效 PE 文件，可能被截断或替换。" -f $file) `
                -Hint "用 -Action Repair 从母本重新复制。"
            continue
        }
        if ($exeArch -ne "缺失" -and $dllArch -ne $exeArch) {
            Add-Finding -Level "Fail" -Code "ArchMismatch" `
                -Message ("架构不匹配: 主程序 {0}，{1} 为 {2}。" -f $exeArch, $file, $dllArch) `
                -Hint "x64 主程序必须配 x64 补丁，重新下载对应架构的发布包。"
            Add-Verdict "补丁与主程序架构不一致，先换成同架构发布包。"
        } else {
            Add-Finding -Level "Pass" -Code "ArchMatched" `
                -Message ("{0} 与主程序架构一致 ({1})。" -f $file, $dllArch)
        }
    }

    if (-not [string]::IsNullOrWhiteSpace($SrcDir)) {
        foreach ($file in $patchFiles) {
            $installedHash = Get-FileSha256 (Join-Path $BaseDir $file)
            $sourceHash = Get-FileSha256 (Join-Path $SrcDir $file)
            if ($installedHash -and $sourceHash -and ($installedHash -ne $sourceHash)) {
                Add-Finding -Level "Warn" -Code "PatchDiffersFromSource" `
                    -Message ("{0} 与母本内容不同，可能版本不一致。" -f $file) `
                    -Hint "确认两者来自同一次构建；需要以母本覆盖时运行 -Action Repair -OverwriteConfig。"
            }
        }
    }

    if (-not (Test-FileExists (Join-Path $BaseDir "config.json"))) {
        Add-Finding -Level "Fail" -Code "ConfigMissing" `
            -Message "安装目录缺少 config.json，DLL 只能退回内置默认值。" `
            -Hint "运行 -Action Setup 生成，或从 config-web.html 导出后放到同一目录。"
        return $false
    }
    return ($missing.Count -eq 0)
}

function Test-ConfigContent {
    param([string]$BaseDir, [string]$Variant, [string]$SrcDir, [switch]$LostLite)

    $configPath = Join-Path $BaseDir "config.json"
    if (-not (Test-FileExists $configPath)) {
        # 文件根本不存在的场景由 Test-PatchFiles 报 ConfigMissing，这里不再重复判成"解析失败"。
        Add-Finding -Level "Info" -Code "ConfigNotDeployed" `
            -Message "安装目录内没有 config.json，跳过配置内容检查。"
        return $null
    }

    $config = Read-JsonFile $configPath
    if (-not $config) {
        Add-Finding -Level "Fail" -Code "ConfigUnreadable" `
            -Message "config.json 无法解析，DLL 可能根本没读到配置。" `
            -Hint "用 config-web.html 重新导出；手写注释导致的语法错误是常见原因。"
        Add-Verdict "config.json 解析失败，先修好配置文件。"
        return $null
    }
    Add-Finding -Level "Pass" -Code "ConfigParsed" -Message "config.json 解析成功。"

    if (-not $config.proxy -or [string]::IsNullOrWhiteSpace([string]$config.proxy.host) -or -not $config.proxy.port) {
        Add-Finding -Level "Fail" -Code "ConfigProxyMissing" -Message "config.json 缺少 proxy.host / proxy.port。" `
            -Hint "运行 -Action Setup 补齐代理地址。"
        return $config
    }

    $proxyHost = [string]$config.proxy.host
    $proxyPort = [int]$config.proxy.port
    if (Test-TcpPort -ComputerName $proxyHost -Port $proxyPort) {
        Add-Finding -Level "Pass" -Code "ProxyPortReachable" `
            -Message ("本地代理端口可达: {0}:{1}（{2}）" -f $proxyHost, $proxyPort, $config.proxy.type)
        # 端口通但协议不符时 DLL 每次握手都失败，应用侧只看到 “198.18.x.x 被拒绝 / 超时”，必须在这里点明
        $configuredType = Get-NormalizedProxyType ([string]$config.proxy.type)
        $detectedType = Test-ProxyProtocol -ComputerName $proxyHost -Port $proxyPort
        if ($detectedType -and $configuredType -and $detectedType -ne $configuredType) {
            Add-Finding -Level "Fail" -Code "ProxyTypeMismatch" `
                -Message ("端口 {0} 实际是 {1} 代理，但 config.json 的 proxy.type = {2}。" -f $proxyPort, $detectedType, $config.proxy.type) `
                -Hint ("把 proxy.type 改为 {0}（或改用代理软件的混合端口），保存后重启应用。" -f $detectedType)
            Add-Verdict ("代理类型与端口不符：把 proxy.type 改为 {0}。" -f $detectedType)
        }
    } else {
        $listenCandidates = @($script:CommonProxyPorts | Where-Object { Test-TcpPort -ComputerName $proxyHost -Port $_ })
        $hint = "代理软件可能未启动，或端口不是这个。"
        if ($listenCandidates.Count -gt 0) {
            $hint = ("本机实际在听的相关端口: {0}，把它们写进 config.json 的 proxy.port。" -f ($listenCandidates -join ", "))
        }
        Add-Finding -Level "Fail" -Code "ProxyPortUnreachable" `
            -Message ("无法连接 {0}:{1}。" -f $proxyHost, $proxyPort) -Hint $hint
        Add-Verdict "代理端口不通：先确认代理软件监听端口，再同步到 config.json。"
    }

    if ($config.PSObject.Properties.Name -contains "child_injection" -and -not [bool]$config.child_injection) {
        Add-Finding -Level "Warn" -Code "ChildInjectionDisabled" `
            -Message "child_injection = false，language_server 子进程不会被接管。" `
            -Hint "文档实测：关闭后可以登录但 Agent 执行失败，建议恢复为 true。"
    }
    if ([string]$config.child_injection_mode -eq "inherit") {
        Add-Finding -Level "Info" -Code "ChildInjectionInherit" `
            -Message "child_injection_mode = inherit 是配置意图，不代表每个子进程均已加载补丁。" `
            -Hint "范围偏大，推荐 filtered 并显式列出关键进程。"
    }

    $targets = @($config.target_processes)
    # 与 DLL 一致：未写 child_injection_mode 时按 filtered 处理（Config.hpp 默认值），否则缺省配置会跳过下面的覆盖检查
    $injectionMode = ([string]$config.child_injection_mode).Trim().ToLowerInvariant()
    if (-not $injectionMode) { $injectionMode = "filtered" }
    if ($targets.Count -eq 0) {
        Add-Finding -Level "Info" -Code "TargetProcessesEmpty" `
            -Message "target_processes 为空，未按进程名限定目标；实际加载情况以运行状态为准。"
    } elseif ($injectionMode -eq "filtered") {
        $covered = @($targets | Where-Object { ([string]$_).ToLowerInvariant().Contains("language_server") })
        if ($covered.Count -eq 0) {
            Add-Finding -Level "Fail" -Code "TargetProcessesMissingBackend" `
                -Message ("target_processes = [{0}] 未覆盖 language_server。" -f ($targets -join ", ")) `
                -Hint "Antigravity 2.0 起语言服务进程改名为 language_server.exe，缺它后端仍会直连（见 docs/antigravity-2.0-issue-85.md）。"
            Add-Verdict "target_processes 未覆盖 language_server.exe：后端不会走代理，请补齐进程名。"
        } else {
            Add-Finding -Level "Pass" -Code "TargetProcessesCovered" `
                -Message ("target_processes 覆盖关键进程: {0}" -f ($targets -join ", "))
        }
        # IDE 2.6 起后端改为 agy.exe --hub（~/.gemini/bin），旧配置缺它时后端直连，表现为一直转圈 / 超时（Issue #159）
        $hasAgy = @($targets | Where-Object { ([string]$_) -ieq "agy.exe" }).Count -gt 0
        if ((Test-FileExists (Join-Path $BaseDir "Antigravity IDE.exe")) -and -not $hasAgy) {
            $hint = 'Antigravity IDE 2.6 起后端为 agy.exe。在 target_processes 中加入 "agy.exe" 后重启 IDE。'
            if (-not $LostLite -and -not (Test-LitePackage $SrcDir)) { $hint += 'IDE 插件状态栏可一键补齐。' }
            Add-Finding -Level "Fail" -Code "TargetProcessesMissingAgy" `
                -Message ("target_processes = [{0}] 缺少 agy.exe。" -f ($targets -join ", ")) `
                -Hint $hint
            Add-Verdict "target_processes 缺少 agy.exe：IDE 2.6 的后端不会走代理，请补齐后重启 IDE。"
        }
    }

    $allowedPorts = @($config.proxy_rules.allowed_ports)
    if ($allowedPorts.Count -gt 0 -and -not ($allowedPorts -contains 443)) {
        Add-Finding -Level "Warn" -Code "AllowedPortsMissing443" `
            -Message ("allowed_ports = [{0}] 不含 443，HTTPS 不会走代理。" -f ($allowedPorts -join ", "))
    }

    if ($config.fake_ip -and [bool]$config.fake_ip.enabled) {
        Add-Finding -Level "Info" -Code "FakeIpEnabled" `
            -Message ("FakeIP 已启用（{0}）。" -f $config.fake_ip.cidr) `
            -Hint "应用报错里出现 198.18.x.x 被拒绝 / 超时，通常是连代理失败（端口或 proxy.type 不对，见上方检查），并非 FakeIP 本身的问题；代理确认正常后仍异常再尝试关闭 FakeIP。"
    }

    return $config
}

# ---------------------------------------------------------------------------
# 部署与修复
# ---------------------------------------------------------------------------

function Copy-PatchFile {
    param([string]$SrcDir, [string]$BaseDir, [string]$FileName)

    $src = Join-Path $SrcDir $FileName
    $dst = Join-Path $BaseDir $FileName
    if (-not (Test-FileExists $src)) { throw "母本缺少文件: $src" }

    $temp = Join-Path $BaseDir ("{0}.doctor-{1}.tmp" -f $FileName, [guid]::NewGuid().ToString('N').Substring(0, 8))
    $old = ""
    try {
        Copy-Item -LiteralPath $src -Destination $temp -Force
        $srcHash = Get-FileSha256 $src
        $tempHash = Get-FileSha256 $temp
        if ($srcHash -ne $tempHash) { throw "写入后 SHA256 与母本不一致" }
        if (Test-FileExists $dst) {
            if ((Get-FileSha256 $dst) -eq $srcHash) {
                # 内容已一致：不动目标文件（可能正被运行中的进程加载）
                Remove-Item -LiteralPath $temp -Force
                return $dst
            }
            if ($FileName -match '\.(dll|exe)$') {
                # 运行中的 DLL / EXE 不能覆盖、但可以改名：旧文件改名保留，再换入新文件（与 client-patch-core.js updateClientDll 同一做法），
                # 新文件在应用下次启动时加载；不再要求先完全退出应用
                # 时间精确到毫秒：同一秒内连续换入两次时不撞名
                $old = Join-Path $BaseDir ("{0}.agp-old-{1}" -f $FileName, (Get-Date -Format "yyyyMMddHHmmssfff"))
                Rename-Item -LiteralPath $dst -NewName (Split-Path -Leaf $old)
            }
        }
        Move-Item -LiteralPath $temp -Destination $dst -Force
    } catch {
        # 换入失败：把改名保留的旧文件改回原名
        if ($old -and -not (Test-FileExists $dst) -and (Test-FileExists $old)) { Rename-Item -LiteralPath $old -NewName $FileName -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
        throw
    }
    if ($old) {
        # 只保留最近 3 份改名的旧文件；仍被运行中的进程占用而删不掉时跳过
        Get-ChildItem -LiteralPath $BaseDir -File -Filter ("{0}.agp-old-*" -f $FileName) -ErrorAction SilentlyContinue |
            Sort-Object Name -Descending | Select-Object -Skip 3 |
            ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    }
    return $dst
}

function Stop-IfSourceUnsafe {
    param([string]$SrcDir, [string]$BaseDir)
    if ([string]::IsNullOrWhiteSpace($SrcDir)) { return $false }
    if (Test-PathInside $SrcDir $BaseDir) {
        Add-Finding -Level "Fail" -Code "SourceInsideInstallDir" `
            -Message ("补丁母本位于安装目录内部: {0}" -f $SrcDir) `
            -Hint "请把发布包解压到安装目录之外（例如 %LOCALAPPDATA%\antigravity-proxy\ 或独立下载目录）。自动更新会重建安装目录，放在里面的母本会和已部署补丁一起被删除，届时无法恢复。"
        Add-Verdict "母本目录必须放在安装目录之外，否则每次自动更新都会连同母本一起被删掉。"
        return $true
    }
    return $false
}

function Report-RestartNeed {
    param([bool]$AnyRunning)
    if ($AnyRunning) {
        Add-Finding -Level "Warn" -Code "RestartRequired" `
            -Message "检测到 Antigravity 相关进程正在运行，补丁只在进程创建时注入。" `
            -Hint "请完全退出应用（含系统托盘后台进程）后重新打开，否则本次修复不会生效。"
        Add-Verdict "文件已就绪，但必须完全退出并重新打开 Antigravity 才会生效。"
    }
}

# ---------------------------------------------------------------------------
# IDE 配套插件（状态栏 + 配置面板 + 补丁守护）
# 插件安装在 ~/.antigravity-ide/extensions，不受 IDE 自动更新影响；更新冲掉 version.dll 后
# 插件会在下次启动时自动补回，因此部署 DLL 时顺带安装插件即可长期免维护。
# ---------------------------------------------------------------------------

function Find-ExtensionVsix {
    # 插件与 version.dll 同在 ide\ 目录：发布包内（doctor.ps1 同级的 ide\）与源码仓内（scripts\ → output\ide\）；
    # 末两项兼容旧版发布包（插件曾放在包根目录）
    $candidates = @(
        (Join-Path $PSScriptRoot "ide\antigravity-proxy.vsix"),
        (Join-Path $PSScriptRoot "..\output\ide\antigravity-proxy.vsix"),
        (Join-Path $PSScriptRoot "antigravity-proxy.vsix"),
        (Join-Path $PSScriptRoot "..\output\antigravity-proxy.vsix")
    )
    foreach ($c in $candidates) {
        if (Test-FileExists $c) { return (Get-NormalizedPath $c) }
    }
    return ""
}

# Setup 和 Repair 共用门禁，先判断再查找 VSIX 及桌面插件，避免旁边的完整版缓存串入 Lite。
function Install-Companions([string]$BaseDir, [string]$SrcDir) {
    if (Test-LitePackage $SrcDir) { return }
    Install-IdeExtension -BaseDir $BaseDir
    Install-DesktopPlugin -BaseDir $BaseDir
}

function Install-IdeExtension {
    param([string]$BaseDir)

    # 仅 Antigravity IDE（VS Code 二开）能加载插件；桌面版 Antigravity.exe 与 CLI 直接跳过
    if (-not (Test-FileExists (Join-Path $BaseDir "Antigravity IDE.exe"))) { return }
    if ($SkipExtension) {
        Add-Finding -Level "Info" -Code "ExtensionSkipped" -Message "已按参数跳过 IDE 配套插件安装（-SkipExtension）。"
        return
    }
    $vsix = Find-ExtensionVsix
    if (-not $vsix) {
        Add-Finding -Level "Info" -Code "ExtensionVsixNotFound" `
            -Message "未找到 antigravity-proxy.vsix，跳过 IDE 配套插件安装。" `
            -Hint "插件提供状态栏、可视化配置与「更新后自动恢复补丁」，安装包位于 IDE 发布包的 ide\ 目录，也可单独下载 Release 资产 *-ide-extension-*.vsix。"
        return
    }
    $cli = Join-Path $BaseDir "bin\antigravity-ide.cmd"
    # 注意：PowerShell 把中文弯引号视为字符串定界符，提示文案统一使用「」
    $manualHint = "也可在 IDE 中打开扩展视图 → 右上角「…」 → 从 VSIX 安装，选择: $vsix"
    if (-not (Test-FileExists $cli)) {
        Add-Finding -Level "Warn" -Code "ExtensionCliMissing" -Message "IDE 命令行工具不存在: $cli" -Hint $manualHint
        return
    }
    # 已安装且不比发布包旧时不重装：--force 会把新版本降级成发布包里的旧版本
    $installed = Get-IdeExtensionState -BaseDir $BaseDir
    $bundled = Get-VersionFromJsonText (Get-ZipEntryText -Zip $vsix -Entry "extension/package.json")
    if ($installed.Installed -and $bundled -and (Compare-SemVer $bundled $installed.Version) -le 0) {
        Add-Finding -Level "Info" -Code "ExtensionPresent" -Message ("IDE 配套插件已安装 v{0}（发布包内为 v{1}），无需重装。" -f $installed.Version, $bundled)
        return
    }
    # IDE 命令行会向 stderr 输出无害告警（实测 2.6.0：antigravityAnalytics ... NOT registered）。PS 5.1 下 2>&1
    # 会把每行 stderr 包装成 NativeCommandError，在脚本级 $ErrorActionPreference=Stop 时直接中断整个部署；
    # 这里临时改为 Continue，只以退出码判定成败
    $prevErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        $output = & $cli --install-extension $vsix --force 2>&1 | ForEach-Object { [string]$_ }
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevErrorAction
    }
    if ($exitCode -eq 0) {
        Add-Finding -Level "Pass" -Code "ExtensionInstalled" `
            -Message "已安装 IDE 配套插件（底部状态栏 + 配置面板 + 补丁守护）；运行中的 IDE 会自动加载，未运行则下次启动生效。"
    } else {
        $tail = (@($output) | Select-Object -Last 2) -join " "
        Add-Finding -Level "Warn" -Code "ExtensionInstallFailed" `
            -Message ("IDE 配套插件安装失败（退出码 {0}）：{1}" -f $exitCode, $tail) -Hint $manualHint
    }
}

# ---------------------------------------------------------------------------
# 产品识别与配套插件（IDE 插件 / 桌面插件 / 客户端钩子）
# IDE（Antigravity IDE.exe）与桌面客户端（Antigravity.exe）共用 ide\ 补丁包（version.dll），但配套插件不同：
#   - IDE：VSIX 插件 yuaotian.antigravity-proxy（装在 IDE 用户数据目录的 extensions 下）；
#   - 客户端：桌面插件 antigravity-proxy-monitor（~/.gemini/config/plugins 下），以及 DLL 启动时改写的客户端入口（会话摘要与界面翻译靠它挂载）。
# 补丁变体（Get-VariantOfDir：ide / cli）只决定补丁文件；这里的产品类型（ide / desktop / cli）只用于识别与配套插件。
# ---------------------------------------------------------------------------

$script:IdeExtensionId = "yuaotian.antigravity-proxy"
$script:DesktopPluginName = "antigravity-proxy-monitor"

function Get-ProductOfDir {
    param([string]$Dir)
    if ([string]::IsNullOrWhiteSpace($Dir)) { return "unknown" }
    if (Test-FileExists (Join-Path $Dir "agy.exe")) { return "cli" }
    if (Test-FileExists (Join-Path $Dir "Antigravity IDE.exe")) { return "ide" }
    if (Test-FileExists (Join-Path $Dir "Antigravity.exe")) { return "desktop" }
    return "unknown"
}

function Get-ProductLabel {
    param([string]$Product)
    switch ($Product) {
        "ide" { return "Antigravity IDE（Antigravity IDE.exe）" }
        "desktop" { return "Antigravity 客户端（Antigravity.exe）" }
        "cli" { return "Antigravity CLI（agy.exe）" }
        default { return "未知产品" }
    }
}

function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-FileExists $Path)) { return $null }
    try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# 读取 zip（VSIX）里单个条目的文本；读不到返回空串
function Get-ZipEntryText {
    param([string]$Zip, [string]$Entry)
    if (-not (Test-FileExists $Zip)) { return "" }
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
        $archive = [System.IO.Compression.ZipFile]::OpenRead($Zip)
        try {
            $item = $archive.GetEntry($Entry)
            if (-not $item) { return "" }
            $reader = New-Object IO.StreamReader($item.Open(), [Text.Encoding]::UTF8)
            try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
        } finally { $archive.Dispose() }
    } catch { return "" }
}

# 版本比较：a 比 b 新返回 1，相同 0，更旧 -1；任一无法解析返回 0（不据此做升降级判断）
function Compare-SemVer {
    param([string]$A, [string]$B)
    $pa = $null; $pb = $null
    if (-not [version]::TryParse(($A -replace '[^0-9.].*$', ''), [ref]$pa)) { return 0 }
    if (-not [version]::TryParse(($B -replace '[^0-9.].*$', ''), [ref]$pb)) { return 0 }
    return $pa.CompareTo($pb)
}

function Get-VersionFromJsonText {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return "" }
    try { return [string]($Text | ConvertFrom-Json).version } catch { return "" }
}

# IDE 配套插件状态：读 IDE 用户数据目录下 extensions\extensions.json（目录名取 product.json 的 dataFolderName，
# 与 DLL 侧 IdeExtensionLogic.hpp 的 ParseDataFolderName 一致），缺失时退回扫描插件目录；.obsolete 里标记待删的版本不算已安装
function Get-IdeExtensionState {
    param([string]$BaseDir)
    $folder = ".antigravity-ide"
    $product = Read-JsonFile (Join-Path $BaseDir "resources\app\product.json")
    if ($product -and $product.dataFolderName -and ([string]$product.dataFolderName) -notmatch '[\\/:*?<>|]' -and ([string]$product.dataFolderName) -notin @(".", "..")) {
        $folder = [string]$product.dataFolderName
    }
    $extDir = Join-Path $env:USERPROFILE (Join-Path $folder "extensions")
    $state = [pscustomobject]@{ Installed = $false; Version = ""; Path = ""; ExtensionsDir = $extDir }
    $obsolete = Read-JsonFile (Join-Path $extDir ".obsolete")
    $isObsolete = {
        param([string]$Leaf)
        if (-not $obsolete -or [string]::IsNullOrWhiteSpace($Leaf)) { return $false }
        return [bool]($obsolete.PSObject.Properties | Where-Object { $_.Name -ieq $Leaf -and $_.Value -eq $true })
    }
    $list = Read-JsonFile (Join-Path $extDir "extensions.json")
    foreach ($e in @($list)) {
        if (-not $e -or -not $e.identifier -or ([string]$e.identifier.id) -ine $script:IdeExtensionId) { continue }
        $path = ""
        if ($e.location -and $e.location.fsPath) { $path = [string]$e.location.fsPath }
        elseif ($e.relativeLocation) { $path = Join-Path $extDir ([string]$e.relativeLocation) }
        if ($path -and -not (Test-Path -LiteralPath $path -PathType Container)) { continue }
        if (& $isObsolete (Split-Path -Leaf $path)) { continue }
        $state.Installed = $true
        $state.Version = [string]$e.version
        $state.Path = $path
    }
    if (-not $state.Installed -and (Test-Path -LiteralPath $extDir -PathType Container)) {
        $dirs = Get-ChildItem -LiteralPath $extDir -Directory -Filter "$($script:IdeExtensionId)-*" -ErrorAction SilentlyContinue |
            Where-Object { -not (& $isObsolete $_.Name) } | Sort-Object Name -Descending
        $dir = @($dirs) | Select-Object -First 1
        if ($dir) {
            $state.Installed = $true
            $state.Path = $dir.FullName
            $pkg = Read-JsonFile (Join-Path $dir.FullName "package.json")
            if ($pkg) { $state.Version = [string]$pkg.version }
        }
    }
    return $state
}

function Get-DesktopPluginDir {
    return Join-Path $env:USERPROFILE ".gemini\config\plugins\$($script:DesktopPluginName)"
}

# 桌面插件状态：目录、plugin.json 的 name / version，以及客户端会话摘要必需的文件
function Get-DesktopPluginState {
    $dir = Get-DesktopPluginDir
    $state = [pscustomobject]@{ Installed = $false; Version = ""; Path = $dir; Problem = "" }
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { $state.Problem = "missing"; return $state }
    $manifest = Read-JsonFile (Join-Path $dir "plugin.json")
    if (-not $manifest -or ([string]$manifest.name) -ne $script:DesktopPluginName) { $state.Problem = "invalid"; return $state }
    $state.Version = [string]$manifest.version
    foreach ($f in @("mcp_config.json", "server.js", "media\summary-page.js", "shared\summary-core.js")) {
        if (-not (Test-FileExists (Join-Path $dir $f))) { $state.Problem = "partial"; return $state }
    }
    $state.Installed = $true
    return $state
}

# 客户端入口改写状态：asar 方式在 resources\ 下有 agp-m.cjs + agp-client-hook.cjs；overlay 方式在 resources\app\ 下
# （文件名与 src/ide/ClientHookAsarLogic.hpp、ClientHookLogic.hpp 一致）
function Get-ClientHookState {
    param([string]$BaseDir)
    $res = Join-Path $BaseDir "resources"
    if ((Test-FileExists (Join-Path $res "agp-m.cjs")) -and (Test-FileExists (Join-Path $res "agp-client-hook.cjs"))) { return "asar" }
    if ((Test-FileExists (Join-Path $res "app\agp-client-entry.cjs")) -and (Test-FileExists (Join-Path $res "app\agp-client-hook.cjs"))) { return "overlay" }
    return "none"
}

function Get-BundledExtensionVersion {
    $vsix = Find-ExtensionVsix
    if (-not $vsix) { return "" }
    return Get-VersionFromJsonText (Get-ZipEntryText -Zip $vsix -Entry "extension/package.json")
}

# 桌面插件安装源：源码仓构建产物 output\desktop-plugin 优先；否则从 VSIX 载荷 extension/payload/desktop-plugin 解压到
# 安装目录之外的暂存目录（按 VSIX 哈希区分版本，已解压过就复用）
function Find-DesktopPluginSource {
    foreach ($c in @((Join-Path $PSScriptRoot "desktop-plugin"), (Join-Path $PSScriptRoot "..\output\desktop-plugin"))) {
        if (Test-FileExists (Join-Path $c "plugin.json")) { return (Get-NormalizedPath $c) }
    }
    $vsix = Find-ExtensionVsix
    if (-not $vsix) { return "" }
    $hash = Get-FileSha256 $vsix
    if (-not $hash) { return "" }
    $stage = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ("antigravity-proxy\desktop-plugin-src\" + $hash.Substring(0, 16))
    if (Test-FileExists (Join-Path $stage "plugin.json")) { return $stage }
    $prefix = "extension/payload/desktop-plugin/"
    try {
        Add-Type -AssemblyName System.IO.Compression.FileSystem -ErrorAction Stop
        $archive = [System.IO.Compression.ZipFile]::OpenRead($vsix)
        try {
            $stageFull = [IO.Path]::GetFullPath($stage).TrimEnd('\') + '\'
            foreach ($entry in $archive.Entries) {
                if (-not $entry.FullName.StartsWith($prefix) -or $entry.FullName.EndsWith("/")) { continue }
                $rel = $entry.FullName.Substring($prefix.Length).Replace('/', '\')
                $target = [IO.Path]::GetFullPath((Join-Path $stage $rel))
                # 防止条目名带 ..\ 越出暂存目录
                if (-not $target.StartsWith($stageFull, 'OrdinalIgnoreCase')) { continue }
                New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
                [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true)
            }
        } finally { $archive.Dispose() }
    } catch {
        return ""
    }
    if (Test-FileExists (Join-Path $stage "plugin.json")) { return $stage }
    return ""
}

# 体检：按产品类型报告配套插件与客户端钩子状态（只读）
function Test-CompanionPlugins {
    param([string]$BaseDir, [string]$SrcDir)
    $product = Get-ProductOfDir $BaseDir
    # 体检只报告版本，不推荐安装完整版。
    if (Test-LitePackage $SrcDir) {
        Add-Finding -Level "Info" -Code "LitePackage" -Message "当前为 Lite 精简包，仅检查代理。"
        return
    }
    if ($product -eq "ide") {
        $ext = Get-IdeExtensionState -BaseDir $BaseDir
        $bundled = Get-BundledExtensionVersion
        if ($ext.Installed) {
            if ($bundled -and $ext.Version -and (Compare-SemVer $bundled $ext.Version) -gt 0) {
                Add-Finding -Level "Info" -Code "IdeExtensionOutdated" `
                    -Message ("IDE 配套插件已安装 v{0}，发布包内有更新的 v{1}。" -f $ext.Version, $bundled) `
                    -Hint "运行 -Action Repair 安装发布包内的版本；插件在 IDE 内也会自动检查更新。"
            } else {
                Add-Finding -Level "Pass" -Code "IdeExtensionInstalled" -Message ("IDE 配套插件已安装 v{0}" -f $ext.Version)
            }
        } else {
            Add-Finding -Level "Warn" -Code "IdeExtensionMissing" `
                -Message ("未安装 IDE 配套插件（检查目录: {0}）" -f $ext.ExtensionsDir) `
                -Hint "运行 -Action Repair 安装；插件提供状态栏、可视化配置、会话摘要，以及「更新后自动补回补丁」。"
        }
        return
    }
    if ($product -ne "desktop") { return }

    $plugin = Get-DesktopPluginState
    $src = Find-DesktopPluginSource
    $bundled = if ($src) { Get-VersionFromJsonText (Get-Content -LiteralPath (Join-Path $src "plugin.json") -Raw -Encoding UTF8) } else { "" }
    switch ($plugin.Problem) {
        "missing" {
            Add-Finding -Level "Warn" -Code "DesktopPluginMissing" `
                -Message "未安装桌面插件 antigravity-proxy-monitor：客户端标题栏摘要、进度侧卡、会话监控与 Agy-Proxy 设置页都不会出现。" `
                -Hint "运行 -Action Repair 自动安装（来源为发布包内 antigravity-proxy.vsix 的载荷），之后重启客户端，并在「自定义 → 已安装」中确认已启用。"
        }
        "invalid" {
            Add-Finding -Level "Warn" -Code "DesktopPluginInvalid" `
                -Message ("桌面插件目录存在，但 plugin.json 无效或不是本插件: {0}" -f $plugin.Path) `
                -Hint "运行 -Action Repair 重新安装（会先把旧目录备份到 ~/.gemini/antigravity-proxy/plugin-backup）。"
        }
        "partial" {
            Add-Finding -Level "Warn" -Code "DesktopPluginPartial" `
                -Message ("桌面插件 v{0} 文件不完整: {1}" -f $plugin.Version, $plugin.Path) `
                -Hint "运行 -Action Repair 补齐。"
        }
        default {
            if ($bundled -and (Compare-SemVer $bundled $plugin.Version) -gt 0) {
                Add-Finding -Level "Info" -Code "DesktopPluginOutdated" `
                    -Message ("桌面插件已安装 v{0}，发布包内有更新的 v{1}。" -f $plugin.Version, $bundled) `
                    -Hint "运行 -Action Repair 更新（旧版会先备份）；装有 IDE 插件时也会自动同步。"
            } else {
                Add-Finding -Level "Pass" -Code "DesktopPluginInstalled" -Message ("桌面插件已安装 v{0}" -f $plugin.Version)
            }
        }
    }

    $hook = Get-ClientHookState -BaseDir $BaseDir
    if ($hook -eq "none") {
        Add-Finding -Level "Info" -Code "ClientHookNotApplied" `
            -Message "客户端入口尚未被改写：会话摘要与界面翻译还没有挂载。" `
            -Hint "放入 version.dll 后完全退出并重新打开一次客户端，DLL 会在启动时自动改写；若 config.json 的 ui.client_hook 为 false 则属预期。"
    } else {
        Add-Finding -Level "Pass" -Code "ClientHookApplied" -Message ("客户端入口已改写（方式: {0}），启动时会挂载会话摘要与界面翻译。" -f $hook)
    }
    # 桌面插件只在默认安装目录下能证明自己由客户端启动（resources/shared/client-patch-core.js 的 findClientDirs）
    $defaultDir = Get-NormalizedPath (Join-Path $env:LOCALAPPDATA "Programs\antigravity")
    if (-not (Get-NormalizedPath $BaseDir).Equals($defaultDir, 'OrdinalIgnoreCase')) {
        Add-Finding -Level "Warn" -Code "ClientDirNonDefault" `
            -Message ("客户端不在默认安装目录（{0}）：当前版本的桌面插件无法确认自己由该客户端启动，标题栏摘要不会显示。" -f $defaultDir) `
            -Hint "代理本身不受影响；需要会话摘要时请把客户端安装到默认目录。"
    }
}

# Setup / Repair：客户端目录缺少桌面插件或版本与发布包不同时安装（旧目录先备份到插件目录之外）；失败只告警不阻断
function Install-DesktopPlugin {
    param([string]$BaseDir)
    if ((Get-ProductOfDir $BaseDir) -ne "desktop") { return }
    if ($SkipExtension) {
        Add-Finding -Level "Info" -Code "DesktopPluginSkipped" -Message "已按参数跳过桌面插件安装（-SkipExtension）。"
        return
    }
    $before = Get-DesktopPluginState
    $src = Find-DesktopPluginSource
    if (-not $src) {
        if (-not $before.Installed) {
            Add-Finding -Level "Info" -Code "DesktopPluginSourceNotFound" `
                -Message "未找到桌面插件安装源（发布包 ide\ 目录下的 antigravity-proxy.vsix），跳过桌面插件安装。" `
                -Hint "重新下载完整发布包后运行 -Action Repair；或在装有 IDE 插件的机器上由插件自动部署。"
        }
        return
    }
    $bundled = Get-VersionFromJsonText (Get-Content -LiteralPath (Join-Path $src "plugin.json") -Raw -Encoding UTF8)
    # 已安装且不比发布包旧：不动（避免用旧发布包把新版本降级）
    if ($before.Installed -and (Compare-SemVer $bundled $before.Version) -le 0) {
        Add-Finding -Level "Info" -Code "DesktopPluginPresent" -Message ("桌面插件已安装 v{0}（发布包内为 v{1}），无需安装。" -f $before.Version, $bundled)
        return
    }
    $dest = Get-DesktopPluginDir
    try {
        if (Test-Path -LiteralPath $dest) {
            # 备份放在插件目录之外，避免客户端把备份当成插件扫描
            $backup = Join-Path $env:USERPROFILE (".gemini\antigravity-proxy\plugin-backup\doctor-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
            New-Item -ItemType Directory -Path $backup -Force | Out-Null
            Copy-Item -LiteralPath $dest -Destination $backup -Recurse -Force
            # 只保留最近 3 份 doctor-<时间> 备份（名称即时间，按名称排序）；IDE 插件的备份另行计数，不在这里清理
            Get-ChildItem -LiteralPath (Split-Path -Parent $backup) -Directory -ErrorAction SilentlyContinue |
                Where-Object { $_.Name -match '^doctor-\d{8}-\d{6}$' } | Sort-Object Name -Descending | Select-Object -Skip 3 |
                ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
        }
        New-Item -ItemType Directory -Path $dest -Force | Out-Null
        # /MIR：目标与安装源保持一致（插件目录只放本插件文件，用户数据在 plugin_data 下，不受影响）
        $null = & robocopy $src $dest /MIR /R:1 /W:1 /NFL /NDL /NJH /NJS /NP
        if ($LASTEXITCODE -ge 8) { throw ("robocopy 退出码 {0}" -f $LASTEXITCODE) }
        $global:LASTEXITCODE = 0
    } catch {
        Add-Finding -Level "Warn" -Code "DesktopPluginInstallFailed" `
            -Message ("安装桌面插件失败: {0}" -f $_.Exception.Message) `
            -Hint ("可手动把 {0} 的内容复制到 {1}，然后重启客户端。" -f $src, $dest)
        return
    }
    $after = Get-DesktopPluginState
    if ($after.Installed) {
        Add-Finding -Level "Pass" -Code "DesktopPluginInstalled" `
            -Message ("已安装桌面插件 v{0}: {1}" -f $after.Version, $dest) `
            -Hint "重启客户端后生效；若「自定义 → 已安装」中显示未启用，请手动启用 Antigravity Proxy Monitor。"
    } else {
        Add-Finding -Level "Warn" -Code "DesktopPluginInstallFailed" -Message ("桌面插件安装后校验未通过（{0}）: {1}" -f $after.Problem, $dest)
    }
}

function Invoke-Repair {
    param([string]$BaseDir, [string]$Variant, [string]$SrcDir)

    Write-Section "修复"
    if ([string]::IsNullOrWhiteSpace($SrcDir)) {
        Add-Finding -Level "Fail" -Code "SourceDirNotFound" `
            -Message "没有找到可用的补丁母本目录。" `
            -Hint "用 -SourceDir 指向解压后的发布包目录（内含 ide\version.dll 或 cli\dbghelp.dll），并保留它在安装目录之外作为长期恢复源。"
        Add-Verdict "缺少母本：重新下载对应版本发布包，解压到安装目录之外，再运行 -Action Repair。"
        return $false
    }
    if (Stop-IfSourceUnsafe $SrcDir $BaseDir) { return $false }

    $state = Get-RunningState -BaseDir $BaseDir -Variant $Variant
    Add-Finding -Level "Info" -Code "RepairSource" -Message ("母本目录: {0}" -f $SrcDir)

    $patchFiles = Get-PatchFileNames $Variant
    $missing = @($patchFiles | Where-Object { -not (Test-FileExists (Join-Path $BaseDir $_)) })
    if ($missing.Count -eq 0 -and -not $OverwriteConfig) {
        Add-Finding -Level "Info" -Code "NothingToRepair" `
            -Message "补丁文件都在，无需补写。" `
            -Hint "如果仍不生效，问题多半在进程加载或代理配置，看体检结论中的 DllLoaded / ProxyPortReachable。"
    }

    foreach ($file in $patchFiles) {
        $exists = Test-FileExists (Join-Path $BaseDir $file)
        if ($exists -and -not $OverwriteConfig) {
            Add-Finding -Level "Info" -Code "PatchKept" `
                -Message ("{0} 已存在，保持不动（需要用母本覆盖时加 -OverwriteConfig）。" -f $file)
            continue
        }
        try {
            $path = Copy-PatchFile -SrcDir $SrcDir -BaseDir $BaseDir -FileName $file
            Add-Finding -Level "Pass" -Code "PatchRestored" -Message ("已恢复 {0}" -f $path)
        } catch {
            Add-Finding -Level "Fail" -Code "PatchRestoreFailed" `
                -Message ("恢复 {0} 失败: {1}" -f $file, $_.Exception.Message) `
                -Hint "提示被占用说明旧 DLL 仍在内存：请先完全退出 Antigravity；提示权限不足请以管理员运行或把应用装到用户目录。"
            return $false
        }
    }
    # 可选文件（ACP 启动包装器）：缺失时顺带补回，失败只告警
    Copy-OptionalPatchFiles -SrcDir $SrcDir -BaseDir $BaseDir -Variant $Variant

    $configDst = Join-Path $BaseDir "config.json"
    $configSrc = Join-Path $SrcDir "config.json"
    if ((Test-FileExists $configSrc) -and (-not (Test-FileExists $configDst) -or $OverwriteConfig)) {
        try {
            [void](Copy-PatchFile -SrcDir $SrcDir -BaseDir $BaseDir -FileName "config.json")
            Add-Finding -Level "Pass" -Code "ConfigRestored" -Message "已恢复 config.json。"
        } catch {
            Add-Finding -Level "Fail" -Code "ConfigRestoreFailed" `
                -Message ("恢复 config.json 失败: {0}" -f $_.Exception.Message)
            return $false
        }
    } elseif (Test-FileExists $configDst) {
        Add-Finding -Level "Info" -Code "ConfigPreserved" `
            -Message "保留安装目录内已有的 config.json，避免把你配好的端口重置回默认值。"
    }

    Install-Companions $BaseDir $SrcDir
    Report-RestartNeed -AnyRunning (($state.HostRunning + $state.ChildRunning) -gt 0)
    return $true
}

function New-ProxyProfile {
    param(
        [string]$ProxyHostValue,
        [int]$ProxyPortValue,
        [string]$ProxyTypeValue,
        [AllowNull()]$Base,
        # 安装目录内已有 config.json 的 proxy 对象；用于在重写配置时保留代理认证字段（PR #144）
        [AllowNull()]$ExistingProxy = $null
    )

    # 以母本 config.json 为模板，只改写代理三要素，保留上游其它默认值。
    $root = $Base
    if (-not $root) {
        $root = [pscustomobject]@{
            log_level               = "info"
            child_injection         = $true
            child_injection_mode    = "filtered"
            child_injection_exclude = @()
            traffic_logging         = $false
            fake_ip                 = @{ enabled = $false; cidr = "198.18.0.0/15" }
            timeout                 = @{ connect = 10000; recv = 15000; send = 10000 }
            diagnostics             = @{ agent_ip_probe = $false }
            proxy_rules             = @{
                allowed_ports = @(80, 443)
                dns_mode      = "direct"
                ipv6_mode     = "proxy"
                udp_mode      = "auto"
                udp_fallback  = "block"
                routing       = @{
                    enabled             = $true
                    priority_mode       = "order"
                    default_action      = "proxy"
                    use_default_private = $true
                    rules               = @()
                }
            }
            target_processes        = @(
                "Antigravity.exe", "Antigravity IDE.exe", "agy.exe",
                "language_server.exe", "language_server_windows", "node.exe"
            )
        }
    }

    $names = @($root.PSObject.Properties.Name)
    $proxyObj = [pscustomobject]@{
        type = $ProxyTypeValue
        host = $ProxyHostValue
        port = $ProxyPortValue
    }
    # 保留用户已配置的代理认证字段（含 user/pass 别名），避免 -OverwriteConfig 重写配置时账密被清空。
    if ($ExistingProxy) {
        foreach ($authField in @("username", "password", "user", "pass")) {
            if ($ExistingProxy.PSObject.Properties.Name -contains $authField) {
                $proxyObj | Add-Member -NotePropertyName $authField -NotePropertyValue $ExistingProxy.$authField -Force
            }
        }
    }
    $root | Add-Member -NotePropertyName "proxy" -NotePropertyValue $proxyObj -Force

    if ($names -notcontains "target_processes") {
        $root | Add-Member -NotePropertyName "target_processes" -NotePropertyValue @(
            "Antigravity.exe", "Antigravity IDE.exe", "agy.exe",
            "language_server.exe", "language_server_windows", "node.exe"
        )
    } else {
        # 已含 language_server 就保持用户列表，只补上缺失的关键名。
        $targets = @($root.target_processes | ForEach-Object { [string]$_ })
        $coversBackend = @($targets | Where-Object { $_.ToLowerInvariant().Contains("language_server") }).Count -gt 0
        if (-not $coversBackend) {
            $merged = $targets + @("language_server.exe")
            $root | Add-Member -NotePropertyName "target_processes" -NotePropertyValue $merged -Force
        }
    }
    if ($names -notcontains "child_injection") {
        $root | Add-Member -NotePropertyName "child_injection" -NotePropertyValue $true
    }
    if ($names -notcontains "child_injection_mode") {
        $root | Add-Member -NotePropertyName "child_injection_mode" -NotePropertyValue "filtered"
    }
    return $root
}

function Resolve-ProxySettings {
    param([string]$BaseDir, [string]$SrcDir)

    $hostValue = $ProxyHost
    $portValue = $ProxyPort
    $typeValue = $ProxyType

    $existing = Read-JsonFile (Join-Path $BaseDir "config.json")
    $existingProxy = $null
    if ($existing -and $existing.proxy) { $existingProxy = $existing.proxy }

    # 免配置（在线脚本走的就是这里）：没指定端口时，按 已有配置 → 系统代理 → 环境变量 → 常用端口 的顺序，
    # 逐个做“协议识别 + 到 www.gstatic.com:443 的完整隧道”验证，取第一个真正可用的代理。
    # 旧逻辑只看端口在不在听，会选中没开核心的 Clash 或被别的程序占用的端口。
    $verified = $null
    $existingWorks = $null
    if ($portValue -eq 0 -and [string]::IsNullOrWhiteSpace($hostValue) -and $script:ProxyAutoDetect) {
        $verified = Find-WorkingProxy -Candidates (Get-ProxyCandidates -ExistingProxy $existingProxy)
        # 已有配置的代理是否可用：找到的可用代理就是它本身、且协议与配置一致才算可用（候选顺序里它排第一）。
        # 端点通但协议写错（如 socks5 配到 HTTP 端口）时判为不可用，交给自动修正只改 type（同一端点保留账密）
        if ($existingProxy -and [int]$existingProxy.port -gt 0) {
            $existingWorks = [bool]($verified -and $verified.Source -eq "config" -and $verified.Type -eq (Get-NormalizedProxyType ([string]$existingProxy.type)))
        }
    }
    if ($verified) {
        if ([string]::IsNullOrWhiteSpace($typeValue)) { $typeValue = $verified.Type }
        Add-Finding -Level "Info" -Code "ProxyAutoDetected" `
            -Message ("探测到可用代理 {0}:{1}（{2}，来源：{3}），已验证能连通 {4}:{5}。" -f $verified.Host, $verified.Port, $verified.Type, (Get-ProxySourceName $verified.Source), $script:ProxyProbeTarget.Host, $script:ProxyProbeTarget.Port)
        return [pscustomobject]@{ Host = $verified.Host; Port = [int]$verified.Port; Type = $typeValue; Existing = $existingProxy; Verified = $true; ExistingWorks = $existingWorks; Source = $verified.Source }
    }

    if ($existingProxy) {
        if ([string]::IsNullOrWhiteSpace($hostValue)) { $hostValue = [string]$existingProxy.host }
        if ($portValue -eq 0) { $portValue = [int]$existingProxy.port }
        if ([string]::IsNullOrWhiteSpace($typeValue)) { $typeValue = [string]$existingProxy.type }
    }
    if ([string]::IsNullOrWhiteSpace($hostValue)) { $hostValue = "127.0.0.1" }

    $listening = @($script:CommonProxyPorts | Where-Object { Test-TcpPort -ComputerName $hostValue -Port $_ })
    if ($portValue -eq 0) {
        if ($listening.Count -gt 0) {
            $portValue = $listening[0]
            Add-Finding -Level "Info" -Code "ProxyPortAutoDetected" `
                -Message ("自动探测到本机代理端口 {0}（候选: {1}）" -f $portValue, ($listening -join ", "))
        } elseif ($Yes -or -not [Environment]::UserInteractive) {
            $portValue = 7890
            Add-Finding -Level "Warn" -Code "ProxyPortGuessed" `
                -Message "探测不到任何常用代理端口，暂用 7890。" `
                -Hint "确认代理软件已启动，或用 -ProxyPort 指定真实端口后重跑 -Action Setup。"
        } else {
            $typed = Read-Host "未探测到代理端口，请输入本地代理端口"
            if ($typed -match '^\d+$') { $portValue = [int]$typed } else { $portValue = 7890 }
        }
    } elseif ($listening.Count -gt 0 -and -not ($listening -contains $portValue)) {
        Add-Finding -Level "Warn" -Code "ProxyPortNotListening" `
            -Message ("指定端口 {0} 当前不可达，本机在听的是 {1}。" -f $portValue, ($listening -join ", ")) `
            -Hint "确认代理软件端口设置，或改用探测到的端口。"
    }
    # 按端口实际协议确定类型：未指定时采用探测结果（探测不出才默认 socks5）；已指定但与端口不符时告警
    $detectedType = Test-ProxyProtocol -ComputerName $hostValue -Port $portValue
    if ([string]::IsNullOrWhiteSpace($typeValue)) {
        if ($detectedType) {
            $typeValue = $detectedType
            Add-Finding -Level "Info" -Code "ProxyTypeDetected" `
                -Message ("探测到端口 {0} 的代理协议为 {1}。" -f $portValue, $detectedType)
        } else {
            $typeValue = "socks5"
        }
    } elseif ($detectedType -and (Get-NormalizedProxyType $typeValue) -ne $detectedType) {
        $editor = if (Test-LitePackage $SrcDir) { 'config.json' } else { 'IDE 插件 / config-web.html' }
        Add-Finding -Level "Warn" -Code "ProxyTypeMismatch" `
            -Message ("端口 {0} 实际是 {1} 代理，但代理类型设为 {2}。" -f $portValue, $detectedType, $typeValue) `
            -Hint ("把 proxy.type 改为 {0}（已有 config.json 时加 -OverwriteConfig 重写，或在 {1} 中修改）。" -f $detectedType, $editor)
    }

    # Existing：回传已有 proxy 对象，供 New-ProxyProfile 保留代理认证字段（username/password）
    return [pscustomobject]@{ Host = $hostValue; Port = $portValue; Type = $typeValue; Existing = $existingProxy; Verified = $false; ExistingWorks = $existingWorks; Source = "" }
}

function Invoke-Setup {
    param([string]$BaseDir, [string]$Variant, [string]$SrcDir)

    Write-Section "首次部署"
    if ([string]::IsNullOrWhiteSpace($SrcDir)) {
        Add-Finding -Level "Fail" -Code "SourceDirNotFound" `
            -Message "没有找到补丁母本，无法部署。" `
            -Hint "请在解压后的发布包目录内运行本脚本，或用 -SourceDir 指定。"
        return $false
    }
    if (Stop-IfSourceUnsafe $SrcDir $BaseDir) { return $false }

    $state = Get-RunningState -BaseDir $BaseDir -Variant $Variant
    $proxy = Resolve-ProxySettings $BaseDir $SrcDir
    $template = Read-JsonFile (Join-Path $SrcDir "config.json")
    $profile = New-ProxyProfile -ProxyHostValue $proxy.Host -ProxyPortValue $proxy.Port `
        -ProxyTypeValue $proxy.Type -Base $template -ExistingProxy $proxy.Existing

    Write-Line ("目标目录 : {0}" -f $BaseDir) "White"
    Write-Line ("补丁母本 : {0}" -f $SrcDir) "White"
    Write-Line ("产品类型 : {0}" -f $Variant) "White"
    Write-Line ("代理设置 : {0}:{1} ({2})" -f $proxy.Host, $proxy.Port, $proxy.Type) "White"
    Write-Line ("部署文件 : {0}" -f (((Get-PatchFileNames $Variant) + "config.json") -join ", ")) "White"

    if (($state.HostRunning + $state.ChildRunning) -gt 0) {
        Add-Finding -Level "Warn" -Code "AppRunningDuringSetup" `
            -Message "检测到 Antigravity 相关进程正在运行。" `
            -Hint "部署会照常写入文件（正在使用的 DLL 会改名保留后换入新文件），但正在运行的进程要重启后才加载新补丁；若仍提示文件被占用，请先完全退出应用。"
    }

    if (-not $Yes -and [Environment]::UserInteractive) {
        if (-not (Confirm-Choice "确认执行部署")) {
            Add-Finding -Level "Info" -Code "Cancelled" -Message "用户取消部署。"
            return $false
        }
    }

    foreach ($file in (Get-PatchFileNames $Variant)) {
        try {
            $path = Copy-PatchFile -SrcDir $SrcDir -BaseDir $BaseDir -FileName $file
            Add-Finding -Level "Pass" -Code "PatchDeployed" -Message ("已部署 {0}" -f $path)
        } catch {
            Add-Finding -Level "Fail" -Code "PatchDeployFailed" `
                -Message ("部署 {0} 失败: {1}" -f $file, $_.Exception.Message) `
                -Hint "文件被占用时请先完全退出 Antigravity；权限不足时以管理员运行，或把应用安装到用户目录。"
            return $false
        }
    }
    # 可选文件（ACP 启动包装器）：随 CLI 补丁一起部署，失败只告警
    Copy-OptionalPatchFiles -SrcDir $SrcDir -BaseDir $BaseDir -Variant $Variant

    $configDst = Join-Path $BaseDir "config.json"
    if ((Test-FileExists $configDst) -and -not $OverwriteConfig) {
        # 迁移到 Lite 时无论代理是否暂时离线，都保留原配置及其注释。
        if (Test-LitePackage $SrcDir) {
            Add-Finding -Level 'Info' -Code 'ConfigPreserved' -Message 'Lite 已保留现有 config.json。'
        } elseif ($proxy.Verified -and $proxy.ExistingWorks -eq $false) {
            # 免配置：已有 config.json 的代理连不通，而探测到了真正可用的代理——只改 proxy 的 host / port / type（其它设置不动），改前备份
            try {
                $backup = Update-ConfigProxy -Path $configDst -Proxy $proxy
                if ($backup) {
                    Add-Finding -Level "Pass" -Code "ProxyAutoFixed" `
                        -Message ("已有配置的代理不可用，已改为探测到的可用代理 {0}:{1}（{2}）。原文件备份为 {3}" -f $proxy.Host, $proxy.Port, $proxy.Type, $backup)
                } else {
                    Add-Finding -Level "Warn" -Code "ConfigPreserved" `
                        -Message "安装目录已有 config.json 但无法解析，未改动（需要重写请加 -OverwriteConfig）。"
                }
            } catch {
                Add-Finding -Level "Warn" -Code "ProxyAutoFixFailed" `
                    -Message ("更新 config.json 的代理设置失败: {0}" -f $_.Exception.Message) `
                    -Hint ("可在 IDE 插件中把代理改为 {0}:{1}（{2}）。" -f $proxy.Host, $proxy.Port, $proxy.Type)
            }
        } else {
            Add-Finding -Level "Info" -Code "ConfigPreserved" `
                -Message "安装目录已有 config.json，未覆盖（需要按新代理端口重写请加 -OverwriteConfig）。"
        }
    } else {
        try {
            Write-JsonFile -Path $configDst -Object $profile
            Add-Finding -Level "Pass" -Code "ConfigWritten" -Message ("已写出 {0}" -f $configDst)
        } catch {
            Add-Finding -Level "Fail" -Code "ConfigWriteFailed" `
                -Message ("写入 config.json 失败: {0}" -f $_.Exception.Message)
            return $false
        }
    }

    Install-Companions $BaseDir $SrcDir
    Report-RestartNeed -AnyRunning (($state.HostRunning + $state.ChildRunning) -gt 0)
    if (-not (Test-PathInside $SrcDir $BaseDir)) {
        Add-Verdict "部署完成：启动 Antigravity 后再次运行本脚本体检，确认补丁已被进程加载。"
    }
    return $true
}

# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

function Resolve-TargetDirs {
    if (-not [string]::IsNullOrWhiteSpace($InstallDir)) {
        $specified = Get-NormalizedPath $InstallDir
        if (-not (Test-AntigravityDir $specified)) {
            Add-Finding -Level "Fail" -Code "InstallDirInvalid" `
                -Message ("指定目录不是 Antigravity 安装目录: {0}" -f $specified) `
                -Hint "应传入与 Antigravity.exe（CLI 场景为 agy.exe）同级的目录。"
            return @()
        }
        return @($specified)
    }

    $dirs = Find-InstallDirs
    if ($dirs.Count -eq 0) {
        Add-Finding -Level "Fail" -Code "InstallDirNotFound" `
            -Message "未发现 Antigravity 安装目录。" `
            -Hint "用 -InstallDir 指定实际在用的安装目录。"
        Add-Verdict "找不到安装目录：确认应用安装位置后用 -InstallDir 指定。"
        return @()
    }
    if ($dirs.Count -gt 1) {
        Add-Finding -Level "Warn" -Code "InstallDirAmbiguous" `
            -Message ("发现多个安装目录: {0}" -f ($dirs -join " | ")) `
            -Hint "补丁要放在实际启动使用的那个目录；用 -InstallDir 固定后体检更准确。"
    }
    return $dirs
}

function Complete-TargetReport {
    param([string]$BaseDir, [string]$Variant, [string]$SrcDir)

    Write-Section "结论"
    if ($Json) {
        [void]$script:Results.Add([pscustomobject]@{
            install_dir = $BaseDir
            product     = $(Get-ProductOfDir $BaseDir)
            variant     = $Variant
            source_dir  = $SrcDir
            findings    = @($script:Findings)
            verdicts    = @($script:Verdicts)
        })
        return
    }

    if ($script:Verdicts.Count -gt 0) {
        foreach ($verdict in $script:Verdicts) {
            Write-Host ("  -> {0}" -f $verdict) -ForegroundColor Cyan
        }
    } else {
        $fail = Get-LevelCount "Fail"
        $warn = Get-LevelCount "Warn"
        if ($fail -eq 0 -and $warn -eq 0) {
            Write-Host "  已检查项目未发现错误，不代表具体业务请求成功。" -ForegroundColor Green
        } elseif ($fail -eq 0) {
            Write-Host "  未发现阻断性问题，存在需要留意的告警。" -ForegroundColor Green
        } else {
            Write-Host ("  存在 {0} 项错误，请按上面标记为 [错误] 的条目处理。" -f $fail) -ForegroundColor Red
        }
    }
}

function Invoke-Diagnose {
    $dirs = Resolve-TargetDirs
    if ($dirs.Count -eq 0) {
        $script:WorstExitCode = 3
        Complete-TargetReport -BaseDir "" -Variant "" -SrcDir ""
        return
    }

    foreach ($dir in $dirs) {
        $variant = Get-VariantOfDir $dir
        $srcDir = Find-SourceDir -Variant $variant -KnownInstallDir $dir
        $script:Findings = New-Object System.Collections.ArrayList
        $script:Verdicts = New-Object System.Collections.ArrayList

        Write-Section "目标: $dir"
        $product = Get-ProductOfDir $dir
        Add-Finding -Level "Info" -Code "TargetVariant" `
            -Message ("产品: {0}；补丁包: {1}；母本: {2}" -f (Get-ProductLabel $product), $variant, $(if ($srcDir) { $srcDir } else { "未发现" }))
        # 配套插件：IDE 看 VSIX 插件，客户端看桌面插件与客户端入口改写状态
        # 已绑定的 Lite 缓存若被用户清空，仍只提示修复代理，避免推荐会带回完整版的插件。
        $lostLite = -not $srcDir -and -not $SourceDir -and (Get-BoundLiteSource (Read-JsonFile (Get-DoctorStatePath)) $dir $variant)
        if ($lostLite) {
            Add-Finding -Level 'Warn' -Code 'LiteSourceMissing' -Message 'Lite 母本缺失，请重新获取对应版本的 Lite 包。'
        } else { Test-CompanionPlugins -BaseDir $dir -SrcDir $srcDir }

        [void](Test-PatchFiles -BaseDir $dir -Variant $variant -SrcDir $srcDir)
        [void](Test-ConfigContent -BaseDir $dir -Variant $variant -SrcDir $srcDir -LostLite:$lostLite)
        $filesMissing = (Get-CodeCount "PatchMissing" -Level "Fail") -gt 0

        Write-Section "运行状态"
        $state = Get-RunningState -BaseDir $dir -Variant $variant
        if (($state.HostRunning + $state.ChildRunning) -eq 0) {
            Add-Finding -Level "Info" -Code "AppNotRunning" `
                -Message "目标进程未运行，无法验证补丁是否被加载。" `
                -Hint "启动 Antigravity 后再体检一次；补丁只在进程创建时注入。"
        } else {
            foreach ($sample in $state.Samples) { Write-Line ("    " + $sample) "DarkGray" }
            foreach ($path in $state.InjectedPaths) { Write-Line ("    补丁路径: " + $path) "DarkGray" }

            if ($state.HostInjected -eq 0 -and $state.HostRunning -gt 0) {
                Add-Finding -Level "Fail" -Code "DllNotLoaded" `
                    -Message ("{0} 个主进程正在运行，但没有一个从安装目录加载补丁 DLL。" -f $state.HostRunning) `
                    -Hint "文件在但没加载，通常是应用没重启，或文件放到了别的安装目录；确认与主程序同级后完全退出并重开。"
                Add-Verdict "补丁未被进程加载：完全退出 Antigravity，确认文件与主程序同级后重新打开。"
            } elseif ($state.ChildRunning -gt 0 -and $state.ChildInjected -eq 0) {
                Add-Finding -Level "Fail" -Code "ChildNotInjected" `
                    -Message "主进程已加载补丁，但 language_server / node 子进程没有被注入。" `
                    -Hint "检查 child_injection、child_injection_mode 与 target_processes（docs/antigravity-2.0-issue-85.md）。"
                Add-Verdict "后端子进程未被注入：Go 进程仍会直连，主页会停在白屏。"
            } elseif ($state.HostInjected -gt 0) {
                if ($filesMissing) {
                    Add-Finding -Level "Warn" -Code "DllLoadedFromDeletedFile" `
                        -Message ("补丁已被 {0} 个主进程加载，但安装目录里已经找不到补丁文件。" -f $state.HostInjected) `
                        -Hint "典型场景：自动更新删掉了文件，当前进程还在使用内存中的旧镜像，下次启动就会失效。请现在运行 -Action Repair 补回。"
                    Add-Verdict "补丁文件已丢失、旧副本仍在内存里运行：趁现在还能用，立刻运行 -Action Repair 补回文件。"
                } else {
                    Add-Finding -Level "Pass" -Code "DllLoaded" `
                        -Message ("已检查的进程中，{0} 个主进程和 {1} 个后端子进程加载了补丁；未检查插件命令终端。" -f $state.HostInjected, $state.ChildInjected)
                }
            }
            if (-not $state.EnumerateOk) {
                Add-Finding -Level "Info" -Code "ModuleEnumPartial" `
                    -Message "部分进程的模块列表无法枚举，运行状态判断可能不完整。" `
                    -Hint "以管理员身份重新运行可获得更准确的判断。"
            }
        }

        $loadedHealthy = (Get-CodeCount "DllLoaded" -Level "Pass") -gt 0
        [void](Test-ProxyLogs $dir)
        if (-not $TaskPid -or ((Get-CodeCount 'TunnelEstablished') + (Get-CodeCount 'TunnelFailed')) -eq 0) {
            $reason = if ($TaskPid) { "所查日志中没有 PID $TaskPid 的隧道结果" } else { '未指定任务 PID' }
            Add-Finding -Level 'Info' -Code 'TaskTunnelUnverified' `
                -Message "$reason，插件 CLI 任务的隧道状态未验证。" `
                -Hint '复现后可用 -TaskPid <进程号> -WindowHours 1 核对。请保留任务时间和脱敏报错，体检不读取终端输出。'
        }
        [void](Test-AppLogs -PatchLoaded $loadedHealthy -Product $product)

        if ([string]::IsNullOrWhiteSpace($srcDir) -and (Get-CodeCount "PatchMissing" -Level "Fail") -gt 0) {
            Add-Finding -Level "Warn" -Code "NoLocalSourceCopy" `
                -Message "安装目录内补丁缺失，且本机没有可用的发布包母本。" `
                -Hint "重新下载对应架构的 Release 包，解压到安装目录之外（例如 %LOCALAPPDATA%\antigravity-proxy\）作为长期恢复源，再运行 -Action Repair。"
            Add-Verdict "本机没有母本副本：把发布包解压到安装目录之外保存，之后每次更新后用 -Action Repair 一键补回。"
        }

        if ((Get-LevelCount "Fail") -gt 0) {
            $script:WorstExitCode = [Math]::Max($script:WorstExitCode, 1)
        }
        Complete-TargetReport -BaseDir $dir -Variant $variant -SrcDir $srcDir
    }
}

function Invoke-RepairAction {
    $dirs = Resolve-TargetDirs
    if ($dirs.Count -eq 0) {
        $script:WorstExitCode = 3
        Complete-TargetReport -BaseDir "" -Variant "" -SrcDir ""
        return
    }

    foreach ($dir in $dirs) {
        $variant = Get-VariantOfDir $dir
        $srcDir = Find-SourceDir -Variant $variant -KnownInstallDir $dir
        $script:Findings = New-Object System.Collections.ArrayList
        $script:Verdicts = New-Object System.Collections.ArrayList

        Write-Section "目标: $dir"
        $ok = $false
        if ($Action -eq "Setup") {
            $ok = Invoke-Setup -BaseDir $dir -Variant $variant -SrcDir $srcDir
        } else {
            $ok = Invoke-Repair -BaseDir $dir -Variant $variant -SrcDir $srcDir
        }

        Write-Section "修复后复检"
        [void](Test-PatchFiles -BaseDir $dir -Variant $variant -SrcDir $srcDir)
        $lostLite = -not $srcDir -and -not $SourceDir -and (Get-BoundLiteSource (Read-JsonFile (Get-DoctorStatePath)) $dir $variant)
        [void](Test-ConfigContent -BaseDir $dir -Variant $variant -SrcDir $srcDir -LostLite:$lostLite)

        if ($ok -and -not [string]::IsNullOrWhiteSpace($srcDir)) {
            Save-DoctorSource -BaseDir $dir -Variant $variant -SrcDir $srcDir
        }

        if (-not $ok) {
            Write-Section "结论"
            Write-Host "  未能自动完成，请按上面各条目的建议逐项处理。" -ForegroundColor Red
            $script:WorstExitCode = [Math]::Max($script:WorstExitCode, 2)
        } elseif ((Get-LevelCount "Fail") -gt 0) {
            $script:WorstExitCode = [Math]::Max($script:WorstExitCode, 1)
        }
        Complete-TargetReport -BaseDir $dir -Variant $variant -SrcDir $srcDir
    }
}

if (-not $NoRun) {
    if (-not $Json) {
        Write-Host "Antigravity-Proxy 体检 / 一键部署" -ForegroundColor White
        Write-Host ("模式: {0}    时间: {1}" -f $Action, (Get-Date -Format "yyyy-MM-dd HH:mm:ss")) -ForegroundColor DarkGray
    }

    if ($Action -eq "Diagnose") {
        Invoke-Diagnose
    } else {
        Invoke-RepairAction
    }

    if ($Json) {
        $payload = [pscustomobject]@{
            action    = $Action
            generated = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
            results   = @($script:Results)
            exit_code = $script:WorstExitCode
        }
        Write-Output ($payload | ConvertTo-Json -Depth 12)
    }

    if (-not $Json) {
        Write-Host ""
        switch ($script:WorstExitCode) {
            0 { Write-Host "退出码 0：未发现阻断性问题。" -ForegroundColor Green }
            1 { Write-Host "退出码 1：存在需要修复的问题（可运行 -Action Repair）。" -ForegroundColor Yellow }
            2 { Write-Host "退出码 2：自动修复未完成。" -ForegroundColor Red }
            3 { Write-Host "退出码 3：环境或参数问题（安装目录 / 母本缺失）。" -ForegroundColor Red }
        }
    }
    exit $script:WorstExitCode
}
