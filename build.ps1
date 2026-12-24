# ============================================================
#  Antigravity-Proxy 编译脚本
#  PowerShell Build Script for Windows
# ============================================================
# 使用方法:
#   .\build.ps1              # 默认 Release x64 编译
#   .\build.ps1 -Config Debug
#   .\build.ps1 -Arch x86
#   .\build.ps1 -Config Debug -Arch x86
# ============================================================

[CmdletBinding()]
param(
    [ValidateSet("Release", "Debug")]
    [string]$Config = "Release",
    
    [ValidateSet("x64", "x86")]
    [string]$Arch = "x64",
    
    [switch]$StaticRuntime,
    [switch]$DynamicRuntime,
    [switch]$Clean,
    [switch]$RunTests,
    [switch]$SkipTests,
    [switch]$Lite,
    [string]$ExtensionVersion = "",
    [string]$Generator = "",
    [switch]$Help
)

# ============================================================
# 版本信息 (在此处统一管理版本号)
# ============================================================
$Version = "2.6.23"

# ============================================================
# 辅助函数
# ============================================================

function Write-Header {
    param([string]$Message)
    Write-Host ""
    Write-Host "============================================================" -ForegroundColor Cyan
    Write-Host "  $Message" -ForegroundColor Cyan
    Write-Host "============================================================" -ForegroundColor Cyan
}

function Write-Step {
    param([string]$Message)
    Write-Host "[*] $Message" -ForegroundColor Yellow
}

function Write-Success {
    param([string]$Message)
    Write-Host "[✓] $Message" -ForegroundColor Green
}

function Write-Error {
    param([string]$Message)
    Write-Host "[✗] $Message" -ForegroundColor Red
}

function Get-PeArch([string]$Path) {
    try {
        $fs = [IO.File]::Open($Path, 'Open', 'Read', 'ReadWrite')
        try {
            $reader = New-Object IO.BinaryReader($fs)
            $fs.Position = 0x3C
            $fs.Position = $reader.ReadInt32() + 4
            switch ($reader.ReadUInt16()) {
                0x014c { return "x86" }
                0x8664 { return "x64" }
                0xAA64 { return "arm64" }
                default { return "unknown" }
            }
        } finally { $fs.Dispose() }
    } catch {
        return "unknown"
    }
}

function Show-Help {
    Write-Host @"
Antigravity-Proxy 编译脚本

用法:
    .\build.ps1 [参数]

参数:
    -Config <Release|Debug>  编译配置 (默认: Release)
    -Arch   <x64|x86>        目标架构 (默认: x64)
    -StaticRuntime           使用静态运行库 (/MT) (默认启用)
    -DynamicRuntime          使用动态运行库 (/MD)
    -Clean                   清理后重新编译
    -RunTests                构建并运行 CTest 回归测试
    -SkipTests               显式跳过测试步骤（默认行为）
    -Lite                    Lite 精简版：只含代理核心，不改写宿主文件；产物在 output-lite\，详见 docs/lite-build.md
    -Generator <名称>        指定 CMake 生成器（默认交给 CMake 自动选择）
    -Verbose                 输出详细构建日志（PowerShell 通用参数）
    -Help                    显示帮助信息

示例:
    .\build.ps1                      # Release x64 编译
    .\build.ps1 -Config Debug        # Debug x64 编译
    .\build.ps1 -Arch x86            # Release x86 编译
    .\build.ps1 -DynamicRuntime      # 使用动态运行库编译
    .\build.ps1 -Clean -Config Debug # 清理后 Debug 编译
    .\build.ps1 -RunTests            # 编译并运行 CTest
    .\build.ps1 -Verbose             # 显示详细编译输出
"@
}

# ============================================================
# 主逻辑
# ============================================================

if ($Help) {
    Show-Help
    exit 0
}

if ($RunTests -and $SkipTests) {
    Write-Error "RunTests 与 SkipTests 参数互斥"
    exit 1
}

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$BuildDir = Join-Path $ScriptDir "build-$Arch"
$OutputDir = Join-Path $ScriptDir "output"

# 默认启用静态运行库，降低运行库缺失导致的启动失败风险
$UseStaticRuntime = $true
if ($DynamicRuntime) { $UseStaticRuntime = $false }
elseif ($StaticRuntime) { $UseStaticRuntime = $true }
$RuntimeLabel = if ($UseStaticRuntime) { "静态(/MT)" } else { "动态(/MD)" }

# Lite 精简构建（#195）：使用独立的构建与输出目录，避免与完整版的 CMake 缓存、产物互相覆盖
if ($Lite) {
    $BuildDir = Join-Path $ScriptDir "build-$Arch-lite"
    $OutputDir = Join-Path $ScriptDir "output-lite"
}

Write-Header "Antigravity-Proxy 编译开始"
Write-Host "  配置: $Config" -ForegroundColor White
Write-Host "  架构: $Arch" -ForegroundColor White
Write-Host "  运行库: $RuntimeLabel" -ForegroundColor White
Write-Host "  构建目录: $BuildDir" -ForegroundColor White
Write-Host "  详细输出: $(if ($PSBoundParameters.ContainsKey('Verbose')) { '开启' } else { '关闭' })" -ForegroundColor White
Write-Host ""

# ============================================================
# 步骤 1: 检查依赖
# ============================================================

Write-Step "检查依赖项..."

# 检查 CMake
$cmake = Get-Command cmake -ErrorAction SilentlyContinue
if (-not $cmake) {
    Write-Error "CMake 未找到，请确保 CMake 已安装并添加到 PATH"
    exit 1
}
Write-Success "CMake 已找到: $($cmake.Source)"

# 检查 nlohmann/json
$jsonHeader = Join-Path $ScriptDir "include\nlohmann\json.hpp"
if (-not (Test-Path $jsonHeader)) {
    Write-Step "下载 nlohmann/json (单头文件)..."
    $nlohmannDir = Join-Path $ScriptDir "include\nlohmann"
    if (-not (Test-Path $nlohmannDir)) {
        New-Item -ItemType Directory -Path $nlohmannDir -Force | Out-Null
    }
    try {
        Invoke-WebRequest -Uri "https://raw.githubusercontent.com/nlohmann/json/develop/single_include/nlohmann/json.hpp" -OutFile $jsonHeader
        Write-Success "nlohmann/json 下载完成"
    } catch {
        Write-Error "下载失败: $_"
        Write-Host "请手动下载 json.hpp 到 include/nlohmann/ 目录" -ForegroundColor Yellow
        exit 1
    }
} else {
    Write-Success "nlohmann/json 已存在"
}

# ============================================================
# 步骤 2: 清理 (可选)
# ============================================================

if ($Clean -and (Test-Path $BuildDir)) {
    Write-Step "清理构建目录..."
    Remove-Item -Recurse -Force $BuildDir
    Write-Success "构建目录已清理"
}

# ============================================================
# 步骤 3: 创建构建目录
# ============================================================

if (-not (Test-Path $BuildDir)) {
    Write-Step "创建构建目录..."
    New-Item -ItemType Directory -Path $BuildDir | Out-Null
}

# ============================================================
# 步骤 4: CMake 配置
# ============================================================

Write-Step "运行 CMake 配置..."

$cmakeArch = if ($Arch -eq "x64") { "x64" } else { "Win32" }

# 未指定 -Generator 时不传 -G，由 CMake 自行选择已安装的最新 Visual Studio 生成器；
# 仅对 Visual Studio 生成器传 -A，单配置生成器补 -DCMAKE_BUILD_TYPE。
$cmakeGenerator = if (-not [string]::IsNullOrWhiteSpace($Generator)) { $Generator.Trim() } else { "" }
$effectiveGenerator = if ($cmakeGenerator) { $cmakeGenerator } else { [string]$env:CMAKE_GENERATOR }
$isVsGenerator = [string]::IsNullOrWhiteSpace($effectiveGenerator) -or ($effectiveGenerator -match '^Visual Studio\s')
$isMultiConfig = $isVsGenerator -or ($effectiveGenerator -match 'Multi-Config|Xcode')
Write-Host "  CMake 生成器: $(if ($cmakeGenerator) { $cmakeGenerator } else { '(CMake 默认)' })" -ForegroundColor White

Push-Location $BuildDir
try {
    $cmakeArgs = @("..")
    if ($cmakeGenerator) { $cmakeArgs += @("-G", $cmakeGenerator) }
    if ($isVsGenerator) { $cmakeArgs += @("-A", $cmakeArch) }
    if (-not $isMultiConfig) { $cmakeArgs += "-DCMAKE_BUILD_TYPE=$Config" }
    if ($UseStaticRuntime) {
        $cmakeArgs += "-DSTATIC_RUNTIME=ON"
    } else {
        $cmakeArgs += "-DSTATIC_RUNTIME=OFF"
    }
    # 显式覆盖缓存值，确保 CI 的测试开关不受既有构建目录影响。
    $buildTestsValue = if ($RunTests) { "ON" } else { "OFF" }
    $cmakeArgs += "-DBUILD_TESTS=$buildTestsValue"
    # Lite 精简构建开关：同样显式传值，不受既有缓存影响
    $liteValue = if ($Lite) { "ON" } else { "OFF" }
    $cmakeArgs += "-DAGP_LITE=$liteValue"

    $cmakeResult = & cmake @cmakeArgs 2>&1
    $cmakeFailed = ($LASTEXITCODE -ne 0)

    # 处理项目目录迁移后的旧缓存：自动清理并重试一次
    if ($cmakeFailed) {
        # 兼容 Windows PowerShell 5.1:
        # - 2>&1 可能返回 ErrorRecord 而非纯字符串
        # - 输出可能按控制台宽度换行，导致关键句子被拆断
        $cmakeText = (($cmakeResult | ForEach-Object { $_.ToString() }) -join "`n")
        $cmakeTextNormalized = [regex]::Replace($cmakeText, "\s+", " ")
        $isCacheMismatch = $cmakeTextNormalized -match "CMakeCache\.txt directory .* is different than the directory" -or
                          $cmakeTextNormalized -match "does not match the source .* used to generate cache"

        if ($isCacheMismatch) {
            Pop-Location
            Write-Step "检测到 CMake 缓存路径不匹配，自动清理构建目录后重试..."
            if (Test-Path $BuildDir) {
                Remove-Item -Recurse -Force $BuildDir
            }
            New-Item -ItemType Directory -Path $BuildDir | Out-Null

            Push-Location $BuildDir
            $cmakeResult = & cmake @cmakeArgs 2>&1
            $cmakeFailed = ($LASTEXITCODE -ne 0)
        }
    }

    if ($cmakeFailed) {
        Write-Error "CMake 配置失败"
        Write-Host $cmakeResult -ForegroundColor Red
        exit 1
    }
    Write-Success "CMake 配置完成"
} finally {
    Pop-Location
}

# ============================================================
# 步骤 5: 编译
# ============================================================

Write-Step "开始编译 ($Config $Arch)..."

Push-Location $BuildDir
try {
    $buildArgs = @("--build", ".", "--config", $Config)
    if ($PSBoundParameters.ContainsKey('Verbose')) {
        $buildArgs += "--verbose"
    }
    $buildResult = & cmake @buildArgs 2>&1
    if ($PSBoundParameters.ContainsKey('Verbose')) {
        $buildResult | ForEach-Object { Write-Host $_ }
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Error "编译失败"
        Write-Host $buildResult -ForegroundColor Red
        exit 1
    }
    Write-Success "编译完成"
} finally {
    Pop-Location
}

# ============================================================
# 步骤 5.5: 可选 CTest 回归
# ============================================================

if ($RunTests) {
    Write-Step "运行 CTest 回归测试..."
    Push-Location $BuildDir
    try {
        $ctestResult = & ctest -C $Config --output-on-failure 2>&1
        $ctestFailed = ($LASTEXITCODE -ne 0)
        $ctestResult | ForEach-Object { Write-Host $_ }
        if ($ctestFailed) {
            Write-Error "CTest 回归失败"
            exit 1
        }
        Write-Success "CTest 回归通过"
    } finally {
        Pop-Location
    }

    # 共享配置核心与 IDE 插件的 JS 单元测试（node:test，零依赖）；未安装 Node 时跳过但给出提示
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        Write-Step "运行配置核心 / IDE 插件单元测试 (node --test)..."
        $jsTests = @(
            (Join-Path $ScriptDir "resources\shared\config-core.test.js")
        ) + @(Get-ChildItem -Path (Join-Path $ScriptDir "resources\ide-extension\test") -Filter "*.test.js" -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
        $nodeResult = & $nodeCmd.Source --test @jsTests 2>&1
        $nodeFailed = ($LASTEXITCODE -ne 0)
        $nodeResult | Select-Object -Last 8 | ForEach-Object { Write-Host $_ }
        if ($nodeFailed) {
            # 失败时打印每个失败用例及其后的错误详情（TAP 的 not ok 块 / spec 的 ✖ 块），否则 CI 日志里只看得到汇总数字，偶发失败无从排查
            $nodeLines = @($nodeResult | ForEach-Object { "$_" })
            for ($i = 0; $i -lt $nodeLines.Count; $i++) {
                if ($nodeLines[$i] -match '^\s*not ok |^\s*✖ ') {
                    Write-Host "---- 失败用例 ----"
                    $nodeLines[$i..([Math]::Min($i + 24, $nodeLines.Count - 1))] | ForEach-Object { Write-Host $_ }
                }
            }
            Write-Error "JS 单元测试失败"
            exit 1
        }
        Write-Success "JS 单元测试通过"
    } else {
        Write-Warning "未检测到 Node.js，跳过配置核心 / IDE 插件单元测试"
    }
} elseif ($SkipTests) {
    Write-Step "已按参数跳过测试步骤 (-SkipTests)"
} else {
    Write-Step "默认跳过测试步骤（使用 -RunTests 可构建并运行 CTest）"
}

# ============================================================
# 步骤 6: 查找输出文件
# ============================================================

Write-Step "查找编译产物..."

# 排除 VSIX 暂存目录（其 payload\version.dll 是上一次构建的副本，若被选中会把旧 DLL 当作本次产物循环输出），
# 并按修改时间取最新的编译产物
$isBuildOutput = { $_.FullName -notmatch '\\ide-extension-stage\\' }
$dllPattern = if ($Config -eq "Debug") { "version*.dll" } else { "version.dll" }
$dllPath = Get-ChildItem -Path $BuildDir -Recurse -Filter $dllPattern | Where-Object $isBuildOutput |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
$dbghelpPattern = if ($Config -eq "Debug") { "dbghelp*.dll" } else { "dbghelp.dll" }
$dbghelpPath = Get-ChildItem -Path $BuildDir -Recurse -Filter $dbghelpPattern | Where-Object $isBuildOutput |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1

$acpCandidates = @(Get-ChildItem -Path $BuildDir -Recurse -Filter "agy-acp-proxy.exe" | Where-Object $isBuildOutput)
$acpConfigMatches = @($acpCandidates | Where-Object { $_.FullName -match "\\$Config\\" })
$acpProxyPath = @(if ($acpConfigMatches.Count -gt 0) { $acpConfigMatches } else { $acpCandidates }) |
    Sort-Object LastWriteTime -Descending | Select-Object -First 1

if (-not $dllPath) {
    Write-Error "未找到编译产物 DLL"
    exit 1
}
if (-not $dbghelpPath) {
    Write-Error "未找到 Antigravity CLI dbghelp.dll 劫持产物"
    exit 1
}
if (-not $acpProxyPath) {
    Write-Error "未找到 ACP 启动包装器 agy-acp-proxy.exe"
    exit 1
}

# 非 VS 生成器由当前工具链决定位宽；打包与写 config.json 前校验产物 PE 架构与 -Arch 一致，防止错配产物发布
foreach ($artifact in @($dllPath, $dbghelpPath, $acpProxyPath)) {
    $actualArch = Get-PeArch $artifact.FullName
    if ($actualArch -ne $Arch) {
        Write-Error "编译产物架构 ($actualArch) 与请求的 -Arch $Arch 不一致: $($artifact.FullName)"
        exit 1
    }
}

Write-Success "找到 DLL: $($dllPath.FullName) ($Arch)"
Write-Success "找到 CLI dbghelp.dll: $($dbghelpPath.FullName) ($Arch)"
Write-Success "找到 ACP 启动包装器: $($acpProxyPath.FullName) ($Arch)"

# ============================================================
# 步骤 7: 创建输出目录并复制文件
# ============================================================

Write-Step "创建输出目录..."

if (-not (Test-Path $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir | Out-Null
}

$IdeOutputDir = Join-Path $OutputDir "ide"
$CliOutputDir = Join-Path $OutputDir "cli"

# 每次重建两个部署目录，避免旧版根目录 DLL 残留后继续诱导混装。
foreach ($deploymentDir in @($IdeOutputDir, $CliOutputDir)) {
    if (Test-Path -LiteralPath $deploymentDir) {
        Remove-Item -LiteralPath $deploymentDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $deploymentDir | Out-Null
}
Get-ChildItem -LiteralPath $OutputDir -File -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match '^(version|dbghelp|antigravity_proxy).*\.dll$' -or $_.Name -eq 'config.json' } |
    Remove-Item -Force

Copy-Item $dllPath.FullName -Destination (Join-Path $IdeOutputDir "version.dll") -Force
Write-Success "IDE 代理 DLL 已复制到 output\ide"

# CLI 主体使用唯一名称，避免与系统 version.dll 的已加载模块发生冲突。
Copy-Item $dllPath.FullName -Destination (Join-Path $CliOutputDir "antigravity_proxy.dll") -Force
Copy-Item $dbghelpPath.FullName -Destination (Join-Path $CliOutputDir "dbghelp.dll") -Force
Write-Success "CLI shim 与代理主体已复制到 output\cli"

# ACP 启动包装器（Issue #164）：与 antigravity_proxy.dll / config.json 同目录即可工作，随 CLI 包发布；
# IDE 插件 VSIX 的 payload 也会携带一份（见步骤 10.6），由插件部署到 IDE 安装目录。
Copy-Item $acpProxyPath.FullName -Destination (Join-Path $CliOutputDir "agy-acp-proxy.exe") -Force
Write-Success "ACP 启动包装器 agy-acp-proxy.exe 已复制到 output\cli"

# ============================================================
# 步骤 8: 生成配置文件
# ============================================================

Write-Step "生成配置文件..."

$configJson = @{
    "_comment" = "Antigravity-Proxy 配置文件"
    "_version" = $Version
    "_build" = @{
        "date" = (Get-Date -Format "yyyy-MM-dd HH:mm:ss")
        "config" = $Config
        "arch" = $Arch
    }
    # 日志等级：默认 info（克制日志输出）；排障时可改为 debug 以获得更详细信息
    log_level = "info"
    proxy = @{
        host = "127.0.0.1"
        port = 7890
        type = "socks5"
        backup_hosts = @()
    }
    fake_ip = @{
        enabled = $true
        cidr = "198.18.0.0/15"
    }
    timeout = @{
        connect = 5000
        send = 5000
        recv = 5000
    }
    # 更新检查默认关闭；启用后仅异步检查 GitHub Release 并提示打开下载页，不自动下载文件
    updates = @{
        enabled = $false
        check_delay_ms = 15000
        timeout_ms = 5000
        notify_once = $true
        allow_insecure_mirrors = $true
        mirrors = @(
            "https://wget.la/",
            "https://rapidgit.jjda.de5.net/",
            "https://fastgit.cc/",
            "https://gitproxy.mrhjx.cn/",
            "https://github.boki.moe/",
            "https://github.ednovas.xyz/"
        )
    }
    traffic_logging = $false
    # 地域/资格排障时可显式开启；默认不访问外部 IP 查询服务
    diagnostics = @{
        agent_ip_probe = $false
    }
    child_injection = $true
    # 子进程注入模式: filtered(按target_processes过滤) / inherit(注入所有子进程)
    child_injection_mode = "filtered"
    # 子进程注入排除列表（大小写不敏感，支持子串匹配）
    child_injection_exclude = @()
    # 目标进程列表（空数组=注入所有子进程）
    # 兼容 Antigravity 2.0 新增的 language_server.exe，同时覆盖 Antigravity CLI 的 agy.exe。
    target_processes = @("agy.exe", "language_server.exe", "language_server_windows", "Antigravity.exe", "Antigravity IDE.exe", "node.exe")
    proxy_rules = @{
        # 端口白名单: 仅代理 HTTP(80) 和 HTTPS(443)，空数组=代理所有端口
        allowed_ports = @(80, 443)
        dns_mode = "direct"
        ipv6_mode = "proxy"
        # UDP策略: auto(SOCKS5自动代理) / block(阻断) / direct(直连) / proxy(强制SOCKS5代理)
        udp_mode = "auto"
        # UDP代理失败或auto遇到HTTP代理时的策略: block(阻断) / direct(回退直连)
        udp_fallback = "block"
        # 高级路由规则（内网自动直连，无需手动配置）
        routing = @{
            enabled = $true
            priority_mode = "order"
            default_action = "proxy"
            use_default_private = $true
            rules = @()
        }
    }
} | ConvertTo-Json -Depth 5

$configPaths = @(
    (Join-Path $IdeOutputDir "config.json"),
    (Join-Path $CliOutputDir "config.json")
)
foreach ($configPath in $configPaths) {
    $configJson | Out-File -FilePath $configPath -Encoding UTF8
    Write-Success "配置文件已生成: $configPath"
}

# ============================================================
# 步骤 9: 生成使用说明
# ============================================================

Write-Step "生成使用说明..."

$usageDoc = @'
# Antigravity-Proxy 使用说明

## 概述
Antigravity-Proxy 是一个基于 MinHook 的 Windows DLL 代理注入工具。
通过劫持 version.dll，可以透明地将目标进程的网络流量重定向到代理服务器。

## 先看这个：对话报错先排 IP

> **如果 Antigravity 对话时报 `Agent execution terminated due to error`，请先排查代理出口 IP，不要先默认怀疑 DLL 没生效。**

最容易误判的真实场景是：
- DLL 已加载成功
- `language_server_windows_x64.exe` 已注入成功
- `node.exe` 已注入成功
- `oauth2.googleapis.com` / `daily-cloudcode-pa.googleapis.com` 仍能通过 SOCKS5 正常连通
- 但 `%APPDATA%\Antigravity\logs\<最新目录>\ls-main.log` 返回：

```
FAILED_PRECONDITION (code 400): User location is not supported for the API use.
```

这时主因通常不是 DLL，而是：
- 当前代理出口 IP 的国家/ASN/机房属性，被 Antigravity agent mode / Gemini CLI 路径判定为不可用
- 也就是说：**国家支持不等于当前这条 agent 执行链路一定接受这条出口 IP**

设置 `diagnostics.agent_ip_probe=true` 后，DLL 会额外输出诊断日志：
- `[诊断/IP] 当前代理出口探测完成: ...`
- `[诊断/IP] 当前代理出口呈现机房/托管特征...`
- `[诊断/IP] 最新 Antigravity 日志已命中 location 限制错误，同时当前代理出口呈现机房/托管特征...`

建议的排查顺序：
1. 先看 `proxy-YYYYMMDD.log`，确认注入和 SOCKS5 是否成功
2. 再看 `%APPDATA%\Antigravity\logs\<最新目录>\ls-main.log`，确认是否命中 `User location is not supported for the API use.`
3. 如果命中，优先更换**非机房 / 非托管 / 普通 ISP / 住宅**出口，再重试
4. 只有 DLL 日志里根本没有注入成功、或根本没有代理握手成功时，才回头排 DLL

## 快速开始

### 1. 部署方式

#### 方式 A：一键智能向导与防更新覆盖守护（推荐 ⭐）
- **Windows 用户**：解压后直接双击根目录的 `setup.bat` 启动智能配置向导：
  - **原生防更新覆盖**：每次通过快捷方式启动时在 3 毫秒内自动比对，若客户端自动更新抹除了补丁，会瞬间自动热恢复。
  - **多语言与智能感知**：支持中文/英文/俄文自动检测与切换，自动识别 IDE 桌面端或 CLI 命令行端。
  - **在线更新与端口设置**：支持一键检查在线更新（自动保留代理配置），以及通过 `[P]` 选项随时查看或修改本地代理端口。
- **Linux / WSL 用户**：运行 `./setup.sh`（或 `bash launcher/install-linux.sh`）即可安装桌面菜单并启用防更新自愈守护。

#### 方式 B：手动复制部署
- Antigravity 桌面端/IDE：复制 `ide/` 内的全部文件（`version.dll`、`config.json`、`antigravity-proxy.vsix`）到主程序目录；
  Antigravity IDE 启动后若未安装配套插件，会提示一键安装（状态栏 + 可视化设置 + 更新后自动修复）。
- Antigravity CLI：只复制 `cli/` 内的 `dbghelp.dll`、`antigravity_proxy.dll`、`agy-acp-proxy.exe` 与 `config.json` 到 `agy.exe` 目录。
- 其它编辑器（Zed / JetBrains / VS Code）通过 ACP 使用 Antigravity：把 Agent 命令改为 `cli/agy-acp-proxy.exe`，
  参数写真正的 Agent（如 `agy.exe acp` 或 ACP Registry 的 `agy_acp_server.exe`），详见 docs/acp.md；
  Antigravity IDE 用户也可在插件侧栏点击「外部编辑器 ACP 代理」一键配置。

两个目录不得混合复制。桌面端不需要 `dbghelp.dll`。

### 2. 配置代理
编辑 `config.json`，设置代理服务器地址：
``````jsonc
{
    "proxy": {
        "host": "127.0.0.1",       // 代理服务器地址
        "port": 7890,              // 代理服务器端口
        "type": "socks5"           // 代理类型: socks5 或 http
    },
    "log_level": "info",           // 日志等级: debug/info/warn/error (默认 info)
    "fake_ip": {
        "enabled": true,           // 是否启用 FakeIP 系统 (拦截 DNS 解析)
        "cidr": "198.18.0.0/15"    // FakeIP 分配的虚拟 IP 地址范围 (默认为基准测试保留网段)
    },
    "timeout": {
        "connect": 5000,           // 连接超时 (毫秒)
        "send": 5000,              // 发送超时 (毫秒)
        "recv": 5000               // 接收超时 (毫秒)
    },
    "traffic_logging": false,      // 是否记录流量日志 (调试用)
    "diagnostics": {
        "agent_ip_probe": false    // 开启后探测代理出口 IP，并关联 location 日志
    },
    "child_injection": true,       // 是否自动注入子进程
    "child_injection_mode": "filtered",  // 子进程注入模式: filtered(按target_processes过滤) / inherit(注入所有)
    "child_injection_exclude": [],       // 子进程注入排除列表 (大小写不敏感，支持子串匹配)
    "target_processes": [],        // 目标进程列表 (空数组=注入所有子进程)
    "proxy_rules": {
        "allowed_ports": [80, 443],  // 端口白名单: 仅代理 HTTP/HTTPS，空数组=代理所有端口
        "dns_mode": "direct",        // DNS策略: direct(直连) 或 proxy(走代理)
        "ipv6_mode": "proxy",        // IPv6策略: proxy(走代理) / direct(直连) / block(阻止)
        "udp_mode": "auto",          // UDP策略: auto(SOCKS5自动代理) / block(阻断) / direct(直连) / proxy(强制SOCKS5代理)
        "udp_fallback": "block",     // UDP代理失败或auto遇到HTTP代理时: block(阻断) / direct(回退直连)
        "routing": {                 // 高级路由规则 (内网自动直连，一般无需配置)
            "enabled": true,
            "priority_mode": "order",
            "default_action": "proxy",
            "use_default_private": true,
            "rules": []
        }
    }
}
``````

#### 常用代理软件端口参考

| 代理软件 | SOCKS5 端口 | HTTP 端口 | 混合端口 | 说明 |
|----------|-------------|-----------|----------|------|
| Clash / Clash Verge | 7891 | 7890 | 7890 | 混合端口同时支持 SOCKS5 和 HTTP |
| Clash for Windows | 7891 | 7890 | 7890 | 设置 → Ports 查看 |
| Mihomo (Clash Meta) | 7891 | 7890 | 7890 | 配置同 Clash |
| V2RayN | 10808 | 10809 | - | 设置 → Core 基础设置 |
| Shadowsocks | 1080 | - | - | 仅 SOCKS5 |
| Surge | 6153 | 6152 | - | Mac/iOS |
| Qv2ray | 1089 | 8889 | - | 首选项 → 入站设置 |

> **提示**: 推荐使用 SOCKS5 协议，本工具对其支持更完善。

#### 如何确认端口是否开启？
```powershell
# PowerShell 测试端口
Test-NetConnection -ComputerName 127.0.0.1 -Port 7890
```

### 3. 启动目标程序
直接启动目标程序，DLL 会自动加载并重定向网络流量。

## 配置文件说明

| 配置项 | 说明 | 默认值 |
|--------|------|--------|
| log_level | 日志等级 (debug/info/warn/error) | info |
| proxy.host | 代理服务器地址 | 127.0.0.1 |
| proxy.backup_hosts | 备用代理地址列表（主地址不可达时自动切换；支持 IP、host:port 或 socks5/http URL） | [] |
| proxy.port | 代理服务器端口 | 7890 |
| proxy.type | 代理类型 (socks5/http) | socks5 |
| proxy.username | 代理认证用户名（可选，HTTP Basic / SOCKS5 RFC 1929） | 空 |
| proxy.password | 代理认证密码（可选） | 空 |
| fake_ip.enabled | 是否启用 FakeIP 系统 | true |
| fake_ip.cidr | 虚拟 IP 地址范围 | 198.18.0.0/15 |
| timeout.connect | 连接超时 (毫秒) | 5000 |
| timeout.send | 发送超时 (毫秒) | 5000 |
| timeout.recv | 接收超时 (毫秒) | 5000 |
| traffic_logging | 是否记录流量日志 | false |
| diagnostics.agent_ip_probe | 是否启用出口 IP/location 联合诊断 | false |
| child_injection | 是否注入子进程 | true |
| child_injection_mode | 子进程注入模式 (filtered/inherit) | filtered |
| child_injection_exclude | 子进程注入排除列表 | [] |
| target_processes | 目标进程列表 (空=全部) | [] |
| proxy_rules.allowed_ports | 端口白名单 (空=全部代理) | [80, 443] |
| proxy_rules.dns_mode | DNS策略 (direct/proxy) | direct |
| proxy_rules.ipv6_mode | IPv6策略 (proxy/direct/block) | proxy |
| proxy_rules.udp_mode | UDP策略 (auto/block/direct/proxy) | auto |
| proxy_rules.udp_fallback | UDP代理失败降级策略 (block/direct) | block |
| proxy_rules.routing.enabled | 是否启用路由分流 | true |
| proxy_rules.routing.priority_mode | 规则优先级模式 (order/number) | order |
| proxy_rules.routing.default_action | 默认动作 (proxy/direct) | proxy |
| proxy_rules.routing.use_default_private | 是否自动添加内网直连规则 | true |
| proxy_rules.routing.rules | 自定义路由规则列表 | [] |

## v1.1.0 更新说明

### 新增功能
1. **目标进程过滤**: 可配置 `target_processes` 数组，仅对指定进程注入 DLL
2. **回环地址 bypass**: `127.0.0.1`、`localhost` 等本地地址不再走代理
3. **日志中文化**: 所有日志已统一为中文输出
4. **智能路由规则**: 新增 `proxy_rules` 配置，支持端口白名单、DNS/IPv6/UDP 策略
   - `allowed_ports`: 仅指定端口走代理，其他直连
   - `dns_mode`: DNS (53端口) 可选直连或走代理
   - `ipv6_mode`: IPv6 可选走代理/直连/阻止
   - `udp_mode`: 默认 auto；SOCKS5 自动使用 UDP Associate，HTTP 代理按 udp_fallback 处理
   - `udp_fallback`: UDP 代理失败或 auto 遇到非 SOCKS5 代理时的策略，默认阻断以防止流量泄漏

### 配置示例
```json
{
    "target_processes": ["agy.exe", "language_server.exe", "language_server_windows", "Antigravity.exe", "Antigravity IDE.exe", "node.exe"],
    "child_injection_mode": "filtered",
    "child_injection_exclude": ["unwanted_process.exe"]
}
```
- `target_processes` 为空数组或不存在时，注入所有子进程(原行为)
- `child_injection_mode="inherit"` 时注入所有子进程，可用 `child_injection_exclude` 排除特定进程

## 日志文件
DLL 运行时会在当前目录生成 `proxy.log` 日志文件，用于调试。

## WSL 环境说明

> ⚠️ **重要提示**：Antigravity-Proxy (version.dll 劫持方案) **无法代理 WSL 内部的流量**。

这是由技术架构决定的根本性限制：
- DLL 注入只能 Hook Windows PE 进程
- WSL2 运行真正的 Linux 内核，使用 Linux socket() 系统调用
- 即使注入 wsl.exe，也无法 Hook WSL 内部的 language_server_linux_x64

### WSL 替代方案

**方案一：使用 antissh 工具（推荐）**
```bash
# 在 WSL 中执行
curl -O https://raw.githubusercontent.com/ccpopy/antissh/main/antissh.sh
chmod +x antissh.sh && bash ./antissh.sh
```
项目地址：https://github.com/ccpopy/antissh

**方案二：WSL Mirrored 网络模式**
1. 创建 %USERPROFILE%\.wslconfig 文件，内容如下：
```ini
[wsl2]
networkingMode=mirrored
```
2. 执行 `wsl --shutdown` 重启 WSL
3. 在 WSL 中设置环境变量：
```bash
export ALL_PROXY=socks5://127.0.0.1:7890
```
要求：Windows 11 22H2+，WSL 2.0+

**方案三：TUN 模式全局代理**
在 Clash/Mihomo 中开启 TUN 模式，实现全局透明代理。

## 常见问题

### Q: DLL 加载失败？
A: 确保使用正确的架构版本 (x64 程序用 x64 DLL，x86 程序用 x86 DLL)。

### Q: 网络连接失败？
A: 检查代理服务器是否正常运行，且端口配置正确。

### Q: 对话时报 `Agent execution terminated due to error`，但 DLL 日志看起来都正常？
A: 先去看 `%APPDATA%\Antigravity\logs\<最新目录>\ls-main.log`。如果里面出现 `User location is not supported for the API use.`，优先排查代理出口 IP / ASN / 机房属性，而不是继续怀疑 DLL 失效。

### Q: 如何验证 DLL 是否生效？
A: 检查目标程序目录是否生成 `proxy.log` 文件。

### Q: WSL 中的程序不走代理？
A: 这是技术限制，请参考上述"WSL 环境说明"使用替代方案。

## 编译信息
- 编译时间: $(Get-Date -Format "yyyy-MM-dd HH:mm:ss")
- 编译配置: $Config
- 目标架构: $Arch
- 编译版本: $Version
- 开发环境: Windows 11
- 开发者: 煎饼果子@86

---
GitHub: https://github.com/yuaotian/antigravity-proxy
关注公众号「煎饼果子卷AI」获取最新动态
'@

$usagePath = Join-Path $OutputDir "使用说明.md"
$usageDoc | Out-File -FilePath $usagePath -Encoding UTF8
Write-Success "使用说明已生成: $usagePath"

# ============================================================
# 步骤 10: 复制配置工具
# ============================================================

Write-Step "复制配置工具..."
$configWebSrc = Join-Path $PSScriptRoot "resources\config-web\index.html"
$configCoreSrc = Join-Path $PSScriptRoot "resources\shared\config-core.js"
if (Test-Path $configWebSrc) {
    # 配置页源码通过 <script src="../shared/config-core.js"> 引用共享核心；
    # 发布产物需保持“单文件可离线打开”，因此在此把该标签替换为内联脚本。
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $configWebHtml = [IO.File]::ReadAllText($configWebSrc, $utf8NoBom)
    $coreTag = '<script src="../shared/config-core.js"></script>'
    if ($configWebHtml.Contains($coreTag)) {
        if (-not (Test-Path $configCoreSrc)) { throw "缺少共享配置核心: $configCoreSrc" }
        $coreJs = [IO.File]::ReadAllText($configCoreSrc, $utf8NoBom)
        # 用 IndexOf 拼接而非 -replace，避免脚本内容中的 $ 被当作正则替换引用
        $idx = $configWebHtml.IndexOf($coreTag)
        $configWebHtml = $configWebHtml.Substring(0, $idx) + "<script>`r`n" + $coreJs + "`r`n</script>" + $configWebHtml.Substring($idx + $coreTag.Length)
    }
    [IO.File]::WriteAllText((Join-Path $OutputDir "config-web.html"), $configWebHtml, $utf8NoBom)
    Write-Success "配置工具已生成到 output 目录（已内联共享配置核心）"
} else {
    Write-Warning "配置工具源文件不存在: $configWebSrc"
}

# ============================================================
# 步骤 10.5: 复制防更新覆盖启动器与快捷方式安装套件
# ============================================================

Write-Step "整理防更新覆盖启动器与快捷方式工具..."
$LauncherOutDir = Join-Path $OutputDir "launcher"
if (-not (Test-Path $LauncherOutDir)) {
    New-Item -ItemType Directory -Path $LauncherOutDir -Force | Out-Null
}
$launcherExeBuilt = Get-ChildItem -Path $BuildDir -Recurse -Filter "AntigravityLauncher.exe" | Select-Object -First 1
if ($launcherExeBuilt) {
    Copy-Item $launcherExeBuilt.FullName -Destination (Join-Path $LauncherOutDir "AntigravityLauncher.exe") -Force
    Write-Success "原生启动器 AntigravityLauncher.exe 已复制到 output\launcher"
}
$launcherScriptsSrc = Join-Path $PSScriptRoot "scripts\launcher"
if (Test-Path $launcherScriptsSrc) {
    Get-ChildItem -Path $launcherScriptsSrc -File | Where-Object { $_.Name -notmatch '^setup\.(bat|sh)$' } | ForEach-Object {
        Copy-Item $_.FullName -Destination (Join-Path $LauncherOutDir $_.Name) -Force
    }
    foreach ($entryFile in @("setup.bat", "setup.sh")) {
        $eSrc = Join-Path $launcherScriptsSrc $entryFile
        if (Test-Path $eSrc) {
            Copy-Item $eSrc -Destination (Join-Path $OutputDir $entryFile) -Force
        }
    }
    foreach ($oldBat in @("快速安装快捷方式.bat", "一键更新补丁.bat", "install-launcher.bat", "update-patch.bat")) {
        $oldPath = Join-Path $OutputDir $oldBat
        if (Test-Path $oldPath) { Remove-Item -LiteralPath $oldPath -Force -ErrorAction SilentlyContinue }
    }
    Write-Success "跨平台智能配置向导套件 (setup.bat / setup.sh) 已同步到 output 目录"
}

# ============================================================
# 步骤 10.6: 打包 IDE 配置插件 (VSIX)
# ============================================================
# 插件提供：状态栏 + 可视化配置面板 + 补丁守护（IDE 更新清除 version.dll 后自动恢复）。
# 注意：Windows PowerShell 5.1 的 Compress-Archive 会写出反斜杠条目名，VS Code 解包（yauzl）会拒绝，
#       因此这里直接使用 System.IO.Compression 并显式写入 "/" 分隔的条目名。

# 打包冒烟：扫描目录内所有相对 require，断言目标文件存在。
# 共享模块清单是手写的，曾漏掉 request-log.js：源码与单测都正常，打包后插件激活即 Cannot find module。
# 开发期回退路径 ../../shared/* 在打包布局里本就无效（由 lib/shared 或 media 提供），因此跳过。
function Assert-RelativeRequires {
    param([Parameter(Mandatory = $true)][string]$Root)
    if (-not (Test-Path -LiteralPath $Root)) { throw "打包冒烟失败：目录不存在 $Root" }
    $bad = New-Object System.Collections.Generic.List[string]
    Get-ChildItem -LiteralPath $Root -Recurse -File -Filter "*.js" | ForEach-Object {
        $file = $_
        $code = [IO.File]::ReadAllText($file.FullName, [Text.Encoding]::UTF8)
        foreach ($m in [regex]::Matches($code, 'require\(\s*["''](\.[^"'']+)["'']\s*\)')) {
            $spec = $m.Groups[1].Value
            if ($spec -like "../../shared/*") { continue }
            # 桌面插件里 usageView 的 ./monitorShared 是 IDE 侧加载器回退：桌面只走同目录 summary-core，
            # 该加载器本身不进桌面包，属于有意为之。
            if ($spec -eq "./monitorShared") { continue }
            $base = Join-Path $file.DirectoryName $spec
            $hit = @($base, ($base + ".js"), ($base + ".json"), (Join-Path $base "index.js")) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
            if (-not $hit) {
                # 某些模块用 try/catch 依次尝试多个位置（IDE 与桌面插件布局不同），
                # 只要同名文件在包内别处存在，就视为可用的回退路径，不算缺失。
                $leaf = Split-Path -Leaf $spec
                $alt = Get-ChildItem -LiteralPath $Root -Recurse -File -Filter $leaf -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($alt) { continue }
                $bad.Add($file.FullName.Replace($Root, "") + "  ->  " + $spec)
            }
        }
    }
    if ($bad.Count -gt 0) { throw ("打包冒烟失败：以下相对 require 找不到文件`n  " + ($bad -join "`n  ")) }
    Write-Success ("打包冒烟通过：" + (Split-Path -Leaf $Root) + " 内相对 require 均可解析")
}

Write-Step "打包 IDE 配置插件 (VSIX)..."
$extSrc = Join-Path $PSScriptRoot "resources\ide-extension"
if ($Lite) {
    Write-Step "Lite 精简版：不打包 IDE 配套插件 (VSIX)，跳过"
} elseif (Test-Path $extSrc) {
    $extStage = Join-Path $BuildDir "ide-extension-stage"
    if (Test-Path $extStage) { Remove-Item -LiteralPath $extStage -Recurse -Force }
    $extRoot = Join-Path $extStage "extension"
    New-Item -ItemType Directory -Path $extRoot -Force | Out-Null

    # 1) 插件源码（排除单元测试；保留 media 中的图标 SVG 源文件无意义，打包时剔除）
    Copy-Item -LiteralPath (Join-Path $extSrc "extension.js") -Destination $extRoot -Force
    Copy-Item -LiteralPath (Join-Path $extSrc "lib") -Destination $extRoot -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $extSrc "media") -Destination $extRoot -Recurse -Force
    Remove-Item -LiteralPath (Join-Path $extRoot "media\icon.svg") -Force -ErrorAction SilentlyContinue
    # 多语言清单（命令名/设置说明）：package.nls.json 为英文默认，另含 zh-cn / ru
    Get-ChildItem -LiteralPath $extSrc -Filter "package.nls*.json" | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $extRoot -Force
    }

    # 2) 共享配置核心与监控共享模块：严禁依赖 .tmp/，全部来自 resources/shared/
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\config-core.js") -Destination (Join-Path $extRoot "media\config-core.js") -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\monitor-core.js") -Destination (Join-Path $extRoot "media\monitor-core.js") -Force
    # 会话摘要位：纯逻辑核心既给插件宿主用，也由 IDE 主进程钩子注入 Agent 聊天页，因此与 summary-page.js 同放 media/
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\summary-core.js") -Destination (Join-Path $extRoot "media\summary-core.js") -Force
    # 账号信息白名单核心：同样注入聊天页（排在 summary-core 之后、summary-page 之前），插件宿主侧也从 media/ 加载
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\account-core.js") -Destination (Join-Path $extRoot "media\account-core.js") -Force
    $extSharedDir = Join-Path $extRoot "lib\shared"
    New-Item -ItemType Directory -Path $extSharedDir -Force | Out-Null
    # 桌面界面翻译：词典目录与引擎/注入/守护模块（IDE 以守护方式向桌面客户端注入翻译）
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\i18n-dict") -Destination $extSharedDir -Recurse -Force
    foreach ($sharedFile in @("monitor-core.js", "session-reader.js", "client-patch-core.js", "desktop-link-core.js", "i18n-engine-core.js", "dom-translator.js", "i18n-injector-core.js", "i18n-watcher.js", "i18n-pref.js", "summary-data.js", "session-activity.js", "price-sync.js", "prompt-optimizer-core.js", "optimizer-llm.js", "optimizer-project.js", "optimizer-usage.js", "optimizer-history.js", "request-log.js", "account-core.js", "account-archive.js", "account-vault.js", "account-avatar.js", "account-login.js", "account-service.js", "account-refresh.js", "summary-core.js", "agent-state.js", "model-catalog.js", "desktop-update-state.js")) {
        # account-core.js 也要放进 lib/shared：account-archive 等按同目录 require 它（之前只放在 media/，IDE 加载档案模块会失败）
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\$sharedFile") -Destination (Join-Path $extSharedDir $sharedFile) -Force
    }

    # 3) 补丁守护载荷：与本次构建同版本的 version.dll + 默认 config.json
    $payloadDir = Join-Path $extRoot "payload"
    New-Item -ItemType Directory -Path $payloadDir -Force | Out-Null
    foreach ($payloadFile in @("version.dll", "config.json")) {
        $pSrc = Join-Path $IdeOutputDir $payloadFile
        if (-not (Test-Path $pSrc)) { throw "VSIX 载荷缺失: $pSrc" }
        Copy-Item -LiteralPath $pSrc -Destination $payloadDir -Force
    }
    # ACP 启动包装器：插件“外部编辑器 ACP 代理”向导会把它部署到 IDE 安装目录（与 version.dll / config.json 同级）
    $acpPayloadSrc = Join-Path $CliOutputDir "agy-acp-proxy.exe"
    if (-not (Test-Path $acpPayloadSrc)) { throw "VSIX 载荷缺失: $acpPayloadSrc" }
    Copy-Item -LiteralPath $acpPayloadSrc -Destination $payloadDir -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "LICENSE.txt") -Destination (Join-Path $extRoot "LICENSE.txt") -Force

    # 4) 版本号：插件要求 semver（2.5 → 2.5.0）
    $extVersion = if ($ExtensionVersion) { $ExtensionVersion } elseif ($Version -match '^\d+\.\d+$') { "$Version.0" } else { $Version }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $pkgPath = Join-Path $extSrc "package.json"
    $pkgText = [IO.File]::ReadAllText($pkgPath, $utf8NoBom)
    $pkgText = [regex]::Replace($pkgText, '"version":\s*"[^"]*"', ('"version": "' + $extVersion + '"'), 1)
    [IO.File]::WriteAllText((Join-Path $extRoot "package.json"), $pkgText, $utf8NoBom)
    $pkg = $pkgText | ConvertFrom-Json
    # package.json 中的 %key% 占位按英文默认清单解析，供 VSIX 清单（扩展列表展示）使用
    $nlsPath = Join-Path $extSrc "package.nls.json"
    $nls = if (Test-Path $nlsPath) { [IO.File]::ReadAllText($nlsPath, $utf8NoBom) | ConvertFrom-Json } else { $null }
    $resolveNls = {
        param([string]$value)
        if ($nls -and $value -match '^%(.+)%$' -and $nls.PSObject.Properties[$Matches[1]]) { return [string]$nls.($Matches[1]) }
        return $value
    }
    $pkgDescription = & $resolveNls $pkg.description

    # 市场详情页 README：优先使用插件专用三语 README（含 GitHub 直链截图），缺失时回退精简版
    $readmeSrc = Join-Path $extSrc "README.md"
    if (Test-Path $readmeSrc) {
        Copy-Item -LiteralPath $readmeSrc -Destination (Join-Path $extRoot "README.md") -Force
    } else {
        $readme = @"
# Antigravity Proxy

Antigravity-Proxy 的 IDE 配套插件：

- **状态栏**：补丁 / 配置 / 代理连通 / 出口 IP·运营商 / Gemini 可用性
- **左侧栏**：状态卡片、代理出口 IP、Gemini 三层结论、实时日志、插件更新
- **日志窗口**：底部面板，支持级别筛选、关键字搜索、暂停与复制
- **配置面板**：可视化编辑安装目录下的 ``config.json``，保存后一键重启 IDE 生效
- **补丁守护**：IDE 自动更新清除 ``version.dll`` / ``config.json`` 后，启动时自动恢复
- **自更新**：本地代理 → GitHub 镜像 → 直连检查新版本，下载后校验 SHA256 再安装

项目主页：https://github.com/yuaotian/antigravity-proxy
"@
        [IO.File]::WriteAllText((Join-Path $extRoot "README.md"), $readme, $utf8NoBom)
    }

    # 打包前冒烟：确保装进 VSIX 的目录里，所有相对 require 都有对应文件
    Assert-RelativeRequires -Root $extRoot
    # 加载冒烟：同名文件「在包内别处存在」会被上面的检查当成回退放行，但按同目录 require 时仍会失败
    # （2.6.21 曾因 lib/shared 缺 account-core.js 导致插件激活失败）；真实加载一次共享模块入口（纯 Node，不依赖 vscode）
    $smokeNode = Get-Command node -ErrorAction SilentlyContinue
    if ($smokeNode) {
        $smokeOut = & $smokeNode.Source -e "require(process.argv[1])" (Join-Path $extRoot "lib\monitorShared.js") 2>&1
        if ($LASTEXITCODE -ne 0) { throw ("打包冒烟失败：IDE 共享模块加载出错`n" + (($smokeOut | Select-Object -First 6) -join "`n")) }
        Write-Success "打包冒烟通过：IDE 共享模块可正常加载"
    }

    # 5) VSIX 清单与内容类型
    $manifest = @"
<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="$($pkg.name)" Version="$extVersion" Publisher="$($pkg.publisher)" />
    <DisplayName>$($pkg.displayName)</DisplayName>
    <Description xml:space="preserve">$([System.Security.SecurityElement]::Escape($pkgDescription))</Description>
    <Tags>proxy,antigravity,socks5</Tags>
    <Categories>Other</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="$($pkg.engines.vscode)" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="ui" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="https://github.com/yuaotian/antigravity-proxy" />
    </Properties>
    <License>extension/LICENSE.txt</License>
    <Icon>extension/media/icon.png</Icon>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/media/icon.png" Addressable="true" />
  </Assets>
</PackageManifest>
"@
    [IO.File]::WriteAllText((Join-Path $extStage "extension.vsixmanifest"), $manifest, $utf8NoBom)
    $contentTypes = @"
<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension=".json" ContentType="application/json" />
  <Default Extension=".js" ContentType="application/javascript" />
  <Default Extension=".css" ContentType="text/css" />
  <Default Extension=".png" ContentType="image/png" />
  <Default Extension=".svg" ContentType="image/svg+xml" />
  <Default Extension=".ttf" ContentType="font/ttf" />
  <Default Extension=".md" ContentType="text/markdown" />
  <Default Extension=".txt" ContentType="text/plain" />
  <Default Extension=".dll" ContentType="application/octet-stream" />
  <Default Extension=".vsixmanifest" ContentType="text/xml" />
</Types>
"@
    [IO.File]::WriteAllText((Join-Path $extStage "[Content_Types].xml"), $contentTypes, $utf8NoBom)

    # 6) 写出 VSIX（zip，条目名统一为 "/" 分隔）
    # 输出到 ide\ 目录：随 version.dll 一起部署到安装目录，DLL 在 IDE 主进程中检测到插件未安装时据此提示安装；
    # 必须在载荷复制完成之后写入，避免被当作载荷的一部分。
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $legacyVsix = Join-Path $OutputDir "antigravity-proxy.vsix"
    if (Test-Path $legacyVsix) { Remove-Item -LiteralPath $legacyVsix -Force }  # 清理旧版本输出位置的残留
    $vsixPath = Join-Path $IdeOutputDir "antigravity-proxy.vsix"
    if (Test-Path $vsixPath) { Remove-Item -LiteralPath $vsixPath -Force }
    $zip = [System.IO.Compression.ZipFile]::Open($vsixPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        $stageFull = (Resolve-Path $extStage).Path.TrimEnd('\') + '\'
        Get-ChildItem -LiteralPath $extStage -Recurse -File | ForEach-Object {
            $entryName = $_.FullName.Substring($stageFull.Length).Replace('\', '/')
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $entryName, [System.IO.Compression.CompressionLevel]::Optimal)
        }
    } finally {
        $zip.Dispose()
    }
    $vsixSizeKb = [math]::Round((Get-Item $vsixPath).Length / 1KB, 1)
    Write-Success "IDE 配置插件已打包: output\ide\antigravity-proxy.vsix (v$extVersion, $vsixSizeKb KB)"
} else {
    Write-Warning "IDE 插件源码不存在，跳过 VSIX 打包: $extSrc"
}

# ============================================================
# 步骤 10.7: 打包桌面客户端 MCP App 插件 (antigravity-proxy-monitor)
# ============================================================
# 不触碰客户端安装目录与 ~/.gemini/config/plugins；产物输出至 output\desktop-plugin\，完全自包含且零 .tmp/ 依赖。
$desktopPluginSrc = Join-Path $PSScriptRoot "resources\desktop-plugin"
if ($Lite) {
    Write-Step "Lite 精简版：不整理桌面客户端 MCP App 插件，跳过"
} elseif (Test-Path $desktopPluginSrc) {
    Write-Step "整理桌面客户端 MCP App 插件..."
    $desktopPluginOut = Join-Path $OutputDir "desktop-plugin"
    if (Test-Path -LiteralPath $desktopPluginOut) { Remove-Item -LiteralPath $desktopPluginOut -Recurse -Force }
    New-Item -ItemType Directory -Path $desktopPluginOut -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "plugin.json") -Destination $desktopPluginOut -Force
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "mcp_config.json") -Destination $desktopPluginOut -Force
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "server.js") -Destination $desktopPluginOut -Force
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "ui-builder.js") -Destination $desktopPluginOut -Force
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "desktop-bridge.js") -Destination $desktopPluginOut -Force
    # 客户端自带设置、只读活动采集及使用规则，桌面监控不依赖 IDE 的安装目录。
    # proxy-console.js / panel-bridge.js / panel-desktop.css：客户端「Agy-Proxy」代理设置页（复用 IDE 配置面板）
    # patch-guard.js：客户端补丁守护（客户端更新清掉 version.dll / config.json 后用 payloadersion.dll 与配置快照恢复）
    foreach ($file in @("usage-client.js", "desktop-summary.js", "activity-tools.js", "activity-hook.js", "hooks.json", "proxy-console.js", "panel-bridge.js", "panel-desktop.css", "patch-guard.js", "self-update.js")) {
        Copy-Item -LiteralPath (Join-Path $desktopPluginSrc $file) -Destination $desktopPluginOut -Force -ErrorAction Stop
    }
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "rules") -Destination $desktopPluginOut -Recurse -Force -ErrorAction Stop
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "assets") -Destination $desktopPluginOut -Recurse -Force
    # 补丁守护用的 DLL 副本：与本次构建的 IDE 补丁同一份（同版本、同架构），客户端更新清掉 version.dll 后由插件恢复
    $dpPayloadDir = Join-Path $desktopPluginOut "payload"
    New-Item -ItemType Directory -Path $dpPayloadDir -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $IdeOutputDir "version.dll") -Destination (Join-Path $dpPayloadDir "version.dll") -Force -ErrorAction Stop

    # 同步插件版本号
    $utf8NoBomDesktop = New-Object System.Text.UTF8Encoding($false)
    $dpJsonPath = Join-Path $desktopPluginOut "plugin.json"
    $dpJsonText = [IO.File]::ReadAllText($dpJsonPath, $utf8NoBomDesktop)
    $dpVersion = if ($Version -match '^\d+\.\d+$') { "$Version.0" } else { $Version }
    $dpJsonText = [regex]::Replace($dpJsonText, '"version":\s*"[^"]*"', ('"version": "' + $dpVersion + '"'), 1)
    [IO.File]::WriteAllText($dpJsonPath, $dpJsonText, $utf8NoBomDesktop)

    # 复制共享后端模块与前端静态资源
    $dpSharedDir = Join-Path $desktopPluginOut "shared"
    $dpMediaDir = Join-Path $desktopPluginOut "media"
    New-Item -ItemType Directory -Path $dpSharedDir -Force | Out-Null
    New-Item -ItemType Directory -Path $dpMediaDir -Force | Out-Null
    # 监控读取绑定会话的步骤元数据时，两端复用同一套只读解码逻辑。
    foreach ($sf in @("config-core.js", "monitor-core.js", "session-reader.js", "summary-data.js", "summary-core.js", "account-core.js", "account-archive.js", "account-vault.js", "account-avatar.js", "account-login.js", "account-service.js", "account-refresh.js", "session-activity.js", "price-sync.js", "client-patch-core.js", "i18n-engine-core.js", "dom-translator.js", "i18n-injector-core.js", "i18n-watcher.js", "i18n-pref.js", "desktop-link-core.js", "prompt-optimizer-core.js", "optimizer-llm.js", "optimizer-project.js", "optimizer-usage.js", "optimizer-history.js", "request-log.js", "agent-state.js", "model-catalog.js", "desktop-update-state.js")) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\$sf") -Destination (Join-Path $dpSharedDir $sf) -Force
    }
    # configStore / core / proxyProbe / proxyScan：「Agy-Proxy」代理设置页在客户端里读写 config.json、探测协议与扫描本机代理
    # optimizerRoutes.js：数据桥的提示词优化路由，summaryBridge.js 按同目录引用
    foreach ($hf in @("httpClient.js", "tunnel.js", "summaryBridge.js", "optimizerRoutes.js", "hostObservations.js", "usageView.js", "configStore.js", "core.js", "proxyProbe.js", "proxyScan.js", "netDoctor.js", "loadStatus.js", "githubRelease.js", "desktopPluginDeploy.js")) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\ide-extension\lib\$hf") -Destination (Join-Path $dpSharedDir $hf) -Force
    }
    # prompt-optimizer-page.js：提示词优化页面，客户端主进程钩子存在才加载；input-skins.js：输入框动画皮肤
    foreach ($mf in @("i18n.js", "monitor.css", "monitor-pages.js", "monitor.js", "summary-page.js", "prompt-optimizer-page.js", "input-skins.js", "panel.css", "panel.js")) {
        Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\ide-extension\media\$mf") -Destination (Join-Path $dpMediaDir $mf) -Force
    }
    # 代理设置页的图标样式 codicon.css；内联的是 assets/codicon-console.ttf 精简字体，这里的完整字体只在精简字体缺失时作后备
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\ide-extension\media\codicons") -Destination $dpMediaDir -Recurse -Force
    # 界面翻译 Sidecar（由客户端托管生命周期）与词典目录
    Copy-Item -LiteralPath (Join-Path $desktopPluginSrc "sidecars") -Destination $desktopPluginOut -Recurse -Force
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot "resources\shared\i18n-dict") -Destination $dpSharedDir -Recurse -Force
    Write-Success "桌面客户端 MCP App 插件已生成: output\desktop-plugin (v$dpVersion)"
    # 与 VSIX 同一套冒烟：桌面插件的共享模块清单同样是手写的
    Assert-RelativeRequires -Root $desktopPluginOut
}

# ============================================================
# 步骤 10.8: 将桌面插件包并入 VSIX 载荷 (payload/desktop-plugin)
# ============================================================
# N-01：IDE 插件发现桌面客户端缺少桌面插件时，用户确认后据此安装（优先 agy plugin install，无 agy 时只补缺复制）。
# 仅单向包含（VSIX 内含桌面插件）；桌面插件侧不再内置 VSIX，避免互相包含造成无限嵌套。
if ((Test-Path variable:desktopPluginOut) -and (Test-Path variable:vsixPath) -and (Test-Path -LiteralPath $desktopPluginOut) -and (Test-Path -LiteralPath $vsixPath)) {
    Write-Step "将桌面插件并入 VSIX 载荷 (payload/desktop-plugin)..."
    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $dpRootFull = (Resolve-Path -LiteralPath $desktopPluginOut).Path.TrimEnd('\') + '\'
    $zipUpd = [System.IO.Compression.ZipFile]::Open($vsixPath, [System.IO.Compression.ZipArchiveMode]::Update)
    try {
        foreach ($dpFile in (Get-ChildItem -LiteralPath $desktopPluginOut -Recurse -File)) {
            $dpEntry = "extension/payload/desktop-plugin/" + $dpFile.FullName.Substring($dpRootFull.Length).Replace('\', '/')
            [void][System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zipUpd, $dpFile.FullName, $dpEntry, [System.IO.Compression.CompressionLevel]::Optimal)
        }
    } finally {
        $zipUpd.Dispose()
    }
    $zipChk = [System.IO.Compression.ZipFile]::OpenRead($vsixPath)
    try {
        $vsixEntries = @($zipChk.Entries | ForEach-Object { $_.FullName })
    } finally {
        $zipChk.Dispose()
    }
    foreach ($need in @("plugin.json", "mcp_config.json", "server.js", "ui-builder.js", "desktop-summary.js", "proxy-console.js", "panel-bridge.js", "panel-desktop.css", "media/panel.js", "media/panel.css", "media/codicons/codicon.ttf", "assets/codicon-console.ttf", "patch-guard.js", "self-update.js", "payload/version.dll", "shared/configStore.js", "shared/proxyProbe.js", "shared/proxyScan.js", "shared/netDoctor.js", "shared/loadStatus.js", "activity-tools.js", "activity-hook.js", "hooks.json", "rules/AGENTS.md", "media/summary-page.js", "media/prompt-optimizer-page.js", "media/input-skins.js", "shared/summary-core.js", "shared/account-core.js", "shared/account-vault.js", "shared/account-avatar.js", "shared/account-login.js", "shared/account-service.js", "shared/account-refresh.js", "shared/summaryBridge.js", "shared/optimizerRoutes.js", "shared/prompt-optimizer-core.js", "shared/optimizer-llm.js", "shared/optimizer-project.js", "shared/optimizer-usage.js", "shared/optimizer-history.js", "shared/model-catalog.js", "shared/session-activity.js", "shared/price-sync.js", "shared/usageView.js", "shared/hostObservations.js", "sidecars/i18n-injector/sidecar.json", "sidecars/i18n-injector/main.js", "shared/i18n-watcher.js", "shared/desktop-update-state.js", "shared/githubRelease.js", "shared/desktopPluginDeploy.js", "shared/i18n-dict/zh-cn.json")) {
        if ($vsixEntries -notcontains "extension/payload/desktop-plugin/$need") { throw "VSIX 载荷缺失: payload/desktop-plugin/$need" }
    }
    if (@($vsixEntries | Where-Object { $_ -match '(^|/)\.tmp/' }).Count -gt 0) { throw "VSIX 不得包含 .tmp/ 内容" }
    $vsixSizeKb = [math]::Round((Get-Item $vsixPath).Length / 1KB, 1)
    Write-Success "桌面插件已并入 VSIX 载荷（共 $($vsixEntries.Count) 个条目, $vsixSizeKb KB）"
}

# ============================================================
# 完成
# ============================================================

# ============================================================
# Lite 收尾：写入说明文件，并校验 DLL 中没有宿主改写钩子的特征串
# ============================================================
# README-LITE.md 来自 docs/lite-build.md（与完整版的功能差异、使用方法与选择建议），由 package-release-lite.ps1 随包发布。
# 特征串校验防止以后有人在 Lite 里误引入 src/ide 的内嵌脚本，使精简版失去意义；发现即中止构建。
if ($Lite) {
    Write-Step "Lite 精简版：写入 README-LITE.md 并校验产物..."
    $liteDocSrc = Join-Path $PSScriptRoot "docs\lite-build.md"
    if (-not (Test-Path -LiteralPath $liteDocSrc)) { throw "缺少 Lite 说明源文件: $liteDocSrc" }
    Copy-Item -LiteralPath $liteDocSrc -Destination (Join-Path $OutputDir "README-LITE.md") -Force

    # 按 Latin-1 逐字节转成字符串再做普通子串查找（内嵌脚本在 DLL 里是单字节字符串常量）
    $liteDllText = [Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes((Join-Path $IdeOutputDir "version.dll")))
    foreach ($liteSig in @("executeJavaScript", "agp-m.cjs", "agpClientHook")) {
        if ($liteDllText.Contains($liteSig)) { throw "Lite 产物校验失败：version.dll 中含有钩子特征串 '$liteSig'，请检查 CMake 的 AGP_LITE 是否生效" }
    }
    Write-Success "Lite 产物校验通过：DLL 中无宿主改写钩子特征串"
}

Write-Header "编译完成!"
Write-Host ""
Write-Host "输出目录: $OutputDir" -ForegroundColor Green
Write-Host ""
Write-Host "生成的文件:" -ForegroundColor White
Get-ChildItem $OutputDir -Recurse -File | ForEach-Object {
    $relativePath = $_.FullName.Substring($OutputDir.Length).TrimStart('\')
    Write-Host "  - $relativePath" -ForegroundColor Gray
}
Write-Host ""
Write-Host "下一步: 桌面端复制 output\ide；CLI 复制 output\cli。请勿混装两个目录。" -ForegroundColor Yellow
Write-Host ""
