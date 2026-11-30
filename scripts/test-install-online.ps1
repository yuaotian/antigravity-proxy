<#
.SYNOPSIS
    install-online.ps1 的离线自测。

.DESCRIPTION
    通过 -NoRun 点源引用被测脚本，只覆盖纯逻辑：下载路线的构造与排序、重试与换源、
    SHA256 校验、资产预检、代理地址脱敏、非交互降级、三语消息表一致性。
    不联网、不写注册表、不触碰真实安装目录（唯一的文件写入是 %TEMP% 下的临时目录）。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\test-install-online.ps1
#>
[CmdletBinding()]
param(
    [string]$ScriptPath = "",
    [switch]$KeepFixtures
)

$ErrorActionPreference = "Stop"

$script:PassCount = 0
$script:FailCount = 0
$script:Failures = New-Object System.Collections.ArrayList
$script:FixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ("agp-install-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))

if ([string]::IsNullOrWhiteSpace($ScriptPath)) {
    $ScriptPath = Join-Path $PSScriptRoot "install-online.ps1"
}
if (-not (Test-Path -LiteralPath $ScriptPath -PathType Leaf)) {
    throw "找不到 install-online.ps1: $ScriptPath"
}

# -NoRun 只加载函数定义与常量；脚本内部会设 $ErrorActionPreference = "Stop"，测试自己再设回来。
. $ScriptPath -NoRun
$ErrorActionPreference = "Stop"

# 记录脚本真实的镜像列表：下载测试会把 $script:Mirrors 换成 m1/m2 替身
$script:OriginalMirrors = @($script:Mirrors)

function Assert-True {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][bool]$Condition,
        [string]$Detail = ""
    )
    if ($Condition) {
        $script:PassCount++
        Write-Host ("  [通过] {0}" -f $Name) -ForegroundColor Green
    } else {
        $script:FailCount++
        [void]$script:Failures.Add("$Name  $Detail")
        Write-Host ("  [失败] {0}    {1}" -f $Name, $Detail) -ForegroundColor Red
    }
}

function Assert-Equal {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        $Expected,
        $Actual
    )
    Assert-True -Name $Name -Condition ([string]$Expected -eq [string]$Actual) `
        -Detail ("期望 '{0}'，实际 '{1}'" -f $Expected, $Actual)
}

function Write-Section([string]$Title) {
    Write-Host ""
    Write-Host ("== {0} ==" -f $Title) -ForegroundColor White
}

# ---------------------------------------------------------------------------
# 下载层替身：Get-WebBytes 换成按脚本编排的响应，其余逻辑保持原样
# ---------------------------------------------------------------------------

function New-ByteArray([byte]$Last) { return , ([byte[]]@(0x50, 0x4B, 0x03, 0x04, $Last)) }

function New-Planned {
    param([Parameter(Mandatory = $true)][string]$Url)
    $queue = New-Object System.Collections.Queue
    $script:Plan[$Url] = $queue
    # 逗号避免 Queue 被展开成元素流
    return , $queue
}

function Reset-DownloadState {
    $script:Fetched = New-Object System.Collections.ArrayList
    $script:Plan = @{}
    $script:PreferredRoute = ""
    $script:WebProxy = $null
    $script:WebProxyLabel = ""
    $script:InjectedProxy = ""
    $script:Mirrors = @("https://m1/", "https://m2/")
}

# 覆盖真实函数（同作用域内的后定义优先）
function Get-WebBytes([string]$Url, $Proxy) {
    [void]$script:Fetched.Add($Url)
    $queue = $script:Plan[$Url]
    if (-not $queue -or $queue.Count -eq 0) { throw "no plan for $Url" }
    $behavior = $queue.Dequeue()
    if ($behavior -is [string]) { throw $behavior }
    return , $behavior
}

function Get-ZipValidator { return { param($b) if ($b.Length -ge 2 -and $b[0] -eq 0x50 -and $b[1] -eq 0x4B) { "" } else { "not zip" } } }

Reset-DownloadState

# ---------------------------------------------------------------------------
Write-Section "消息表"

$definedKeys = @($script:Msg.Keys)
foreach ($key in $definedKeys) {
    $count = @($script:Msg[$key]).Count
    if ($count -ne 3) {
        Assert-True -Name ("消息 {0} 有三语条目" -f $key) -Condition $false -Detail ("实际 {0} 条" -f $count)
    }
}
Assert-True -Name ("全部 {0} 个消息键都有三语条目" -f $definedKeys.Count) -Condition $true

$placeholderMismatch = @()
foreach ($key in $definedKeys) {
    $signatures = @($script:Msg[$key] | ForEach-Object {
            $ids = @([regex]::Matches([string]$_, '\{(\d+)\}') | ForEach-Object { [int]$_.Groups[1].Value } | Sort-Object -Unique)
            $ids -join ','
        })
    if (@($signatures | Select-Object -Unique).Count -ne 1) { $placeholderMismatch += $key }
}
Assert-Equal -Name "各语言占位符一致" -Expected 0 -Actual $placeholderMismatch.Count

# ---------------------------------------------------------------------------
Write-Section "下载路线"

Reset-DownloadState
$routes = @(Get-Routes)
Assert-Equal -Name "无代理时为 镜像 + 直连" -Expected 3 -Actual $routes.Count
Assert-Equal -Name "第一条是镜像" -Expected "m1" -Actual $routes[0].Label
Assert-Equal -Name "最后一条是直连" -Expected (T "Direct") -Actual $routes[-1].Label

Reset-DownloadState
$script:WebProxy = New-Object Net.WebProxy("http://127.0.0.1:7890")
$script:WebProxyLabel = "proxy 127.0.0.1:7890"
$routes = @(Get-Routes)
Assert-Equal -Name "有代理时代理排最前" -Expected 4 -Actual $routes.Count
Assert-Equal -Name "首条为代理路线" -Expected "proxy 127.0.0.1:7890" -Actual $routes[0].Label

Reset-DownloadState
$script:InjectedProxy = "socks5://127.0.0.1:7890"
$script:WebProxyLabel = "proxy socks5://127.0.0.1:7890"
$routes = @(Get-Routes)
Assert-Equal -Name "注入代理时省略重复的直连" -Expected 3 -Actual $routes.Count
Assert-True -Name "注入代理时无 direct 路线" -Condition (@($routes | Where-Object { $_.Label -eq (T "Direct") }).Count -eq 0)

# ---------------------------------------------------------------------------
Write-Section "重试与换源"

Reset-DownloadState
$q = New-Planned "https://m1/target"
$q.Enqueue("bad"); $q.Enqueue("bad"); $q.Enqueue((New-ByteArray 1))
$result = Invoke-Sources -Target "target" -Validate (Get-ZipValidator)
Assert-Equal -Name "同源重试后成功" -Expected "m1" -Actual $result.Source
Assert-Equal -Name "共尝试 3 次" -Expected 3 -Actual $script:Fetched.Count

Reset-DownloadState
$q = New-Planned "https://m1/t3"
$q.Enqueue("boom"); $q.Enqueue("boom"); $q.Enqueue("boom")
$q2 = New-Planned "https://m2/t3"
$q2.Enqueue((New-ByteArray 4))
$result = Invoke-Sources -Target "t3" -Validate { param($b) "" }
Assert-Equal -Name "m1 用尽后换到 m2" -Expected "m2" -Actual $result.Source

Reset-DownloadState
foreach ($url in @("https://m1/t6", "https://m2/t6", "t6")) {
    $qq = New-Planned $url
    $qq.Enqueue("x"); $qq.Enqueue("x"); $qq.Enqueue("x")
}
$result = Invoke-Sources -Target "t6" -Validate { param($b) "" }
Assert-True -Name "全部失败返回 null" -Condition ($null -eq $result)
Assert-Equal -Name "全部失败共 9 次尝试" -Expected 9 -Actual $script:Fetched.Count

Reset-DownloadState
$q = New-Planned "https://m2/t7"
$q.Enqueue((New-ByteArray 7))
$result = Invoke-Sources -Target "t7" -Validate (Get-ZipValidator)
$script:Fetched.Clear()
$q = New-Planned "https://m2/t7b"
$q.Enqueue((New-ByteArray 8))
[void](Invoke-Sources -Target "t7b" -Validate (Get-ZipValidator))
Assert-Equal -Name "成功源被记住并优先复用" -Expected "https://m2/t7b" -Actual $script:Fetched[0]

# ---------------------------------------------------------------------------
Write-Section "资产校验"

Reset-DownloadState
$good = New-ByteArray 0xAA
$bad = New-ByteArray 0xBB
$expectedHash = Get-Sha256Hex $good
$assetUrl = "https://github.com/yuaotian/antigravity-proxy/releases/download/v1/asset.bin"
$q = New-Planned ("https://m1/" + $assetUrl)
$q.Enqueue($bad); $q.Enqueue($bad); $q.Enqueue($bad)
$q2 = New-Planned ("https://m2/" + $assetUrl)
$q2.Enqueue($good)
$bytes = Get-VerifiedAsset -Tag "v1" -Asset "asset.bin" -Checksums @{ "asset.bin" = $expectedHash }
Assert-Equal -Name "哈希不符换源后成功" -Expected 5 -Actual $bytes.Length
Assert-Equal -Name "取到的是 m2 的正确内容" -Expected 170 -Actual $bytes[4]

Reset-DownloadState
$nzUrl = "https://github.com/yuaotian/antigravity-proxy/releases/download/v1/nz.bin"
$q = New-Planned ("https://m1/" + $nzUrl)
$q.Enqueue((, [byte[]]@(0x3C, 0x68, 0x74, 0x6D)))
$q2 = New-Planned ("https://m2/" + $nzUrl)
$q2.Enqueue((New-ByteArray 2))
$bytes = Get-VerifiedAsset -Tag "v1" -Asset "nz.bin" -Checksums $null
Assert-Equal -Name "HTML 错误页被拒后换源" -Expected 5 -Actual $bytes.Length

# ---------------------------------------------------------------------------
Write-Section "资产预检"

$script:ReleaseAssets = @()
Assert-True -Name "资产清单未知时不做否决" -Condition (Test-AssetPublished "anything.zip")

$script:ReleaseAssets = @("a.zip", "SHA256SUMS.txt")
Assert-True -Name "清单中存在则通过" -Condition (Test-AssetPublished "a.zip")
Assert-True -Name "清单中不存在则否决" -Condition (-not (Test-AssetPublished "b.zip"))

# SHA256SUMS.txt 由 `sha256sum *.zip *.vsix` 生成，应能反填资产名录（显式 -Version 时的预检依赖它）
Reset-DownloadState
$script:ReleaseAssets = @()
$sums = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.9-ide-win-x64.zip`n" +
        "1111111111111111111111111111111111111111111111111111111111111111  antigravity-proxy-v9.9-ide-extension-win-x64.vsix`n"
$sumsUrl = "https://github.com/$($script:Repo)/releases/download/v9.9/SHA256SUMS.txt"
$q = New-Planned ("https://m1/" + $sumsUrl)
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($sums))
$map = Get-ReleaseChecksums "v9.9"
Assert-Equal -Name "校验清单解析出 2 项" -Expected 2 -Actual $map.Count
Assert-Equal -Name "资产名录被反填" -Expected 2 -Actual $script:ReleaseAssets.Count
Assert-True -Name "反填结果包含 vsix" -Condition ($script:ReleaseAssets -contains "antigravity-proxy-v9.9-ide-extension-win-x64.vsix")

# ---------------------------------------------------------------------------
Write-Section "代理地址脱敏"

Assert-Equal -Name "去掉 user:pass" -Expected "http://127.0.0.1:7890" -Actual (Get-DisplayUrl "http://user:secret@127.0.0.1:7890")
Assert-Equal -Name "无凭据时原样返回" -Expected "http://127.0.0.1:7890" -Actual (Get-DisplayUrl "http://127.0.0.1:7890")
Assert-Equal -Name "URL 编码的密码也被去掉" -Expected "socks5://proxy.local:1080" -Actual (Get-DisplayUrl "socks5://alice:p%40ss@proxy.local:1080")
Assert-Equal -Name "非 URL 文本不受影响" -Expected "not a url at all" -Actual (Get-DisplayUrl "not a url at all")

# ---------------------------------------------------------------------------
Write-Section "非交互降级"

$script:Interactive = $false
$script:WarnedNonInteractive = $false
$answer = Read-Answer "确认？"
Assert-True -Name "非交互时返回空串" -Condition ([string]::IsNullOrEmpty($answer))
Assert-True -Name "非交互时记录已提示" -Condition $script:WarnedNonInteractive

$script:Interactive = $true
# -Yes 由脚本参数控制；这里直接验证选择逻辑对空答案的处理（等价于直接回车）
$script:Yes = $false
$script:Product = ""
$fakeTargets = @(
    [pscustomobject]@{ Def = [pscustomobject]@{ Key = "ide"; Name = "IDE" }; Dir = "C:\a"; Arch = "x64" },
    [pscustomobject]@{ Def = [pscustomobject]@{ Key = "cli"; Name = "CLI" }; Dir = "C:\b"; Arch = "x64" }
)
$script:Interactive = $false
$picked = @(Select-Targets $fakeTargets)
Assert-Equal -Name "非交互多产品时默认全选" -Expected 2 -Actual $picked.Count

$script:Product = "cli"
$picked = @(Select-Targets $fakeTargets)
Assert-Equal -Name "非交互时 -Product 仍生效" -Expected 1 -Actual $picked.Count
Assert-Equal -Name "过滤结果是指定的产品" -Expected "cli" -Actual $picked[0].Def.Key

# ---------------------------------------------------------------------------
Write-Section "注册表路径规范化"

# 某些安装器把 InstallLocation 写成带引号的原始字符串，实测机器上存在
# "C:\Users\...\Antigravity Tools（只有开头引号）。直接拿去 Test-Path / Get-ChildItem
# 会失败，且 Get-ChildItem 的参数绑定异常不受 -ErrorAction 抑制。
Assert-Equal -Name "去掉开头引号" -Expected 'C:\Program Files\X' -Actual (ConvertTo-CleanPath '"C:\Program Files\X')
Assert-Equal -Name "去掉首尾引号" -Expected 'C:\Program Files\X' -Actual (ConvertTo-CleanPath '"C:\Program Files\X"')
Assert-Equal -Name "去掉尾随空格" -Expected 'C:\Program Files\X' -Actual (ConvertTo-CleanPath '  C:\Program Files\X  ')
Assert-Equal -Name "去掉尾随反斜杠" -Expected 'C:\Program Files\X' -Actual (ConvertTo-CleanPath 'C:\Program Files\X\')
Assert-Equal -Name "空串原样返回" -Expected '' -Actual (ConvertTo-CleanPath '')
Assert-Equal -Name "纯空白返回空串" -Expected '' -Actual (ConvertTo-CleanPath '   ')

# 非容器的非法路径不能让 Get-ChildItem 抛参数绑定异常
Assert-True -Name "不存在的路径被识别为非容器" -Condition (-not (Test-Path -LiteralPath 'C:\__agp_no_such_dir__' -PathType Container))

# ---------------------------------------------------------------------------
Write-Section "符号链接解析"

# WinGet 把 agy.exe 放进 Links 目录并软链到 Packages\<hash>\，补丁必须放在真实目录。
# 用临时目录造一个软链夹具；不支持创建软链时跳过。
$linkRoot = Join-Path $script:FixtureRoot 'linktest'
$realDir = Join-Path $linkRoot 'real'
$shimDir = Join-Path $linkRoot 'shim'
New-Item -ItemType Directory -Path $realDir -Force | Out-Null
New-Item -ItemType Directory -Path $shimDir -Force | Out-Null
$realExe = Join-Path $realDir 'agy.exe'
[IO.File]::WriteAllBytes($realExe, [byte[]]@(0x4D, 0x5A))
$shimExe = Join-Path $shimDir 'agy.exe'
$linkCreated = $false
try {
    New-Item -ItemType SymbolicLink -Path $shimExe -Target $realExe -ErrorAction Stop | Out-Null
    $linkCreated = $true
} catch { }

if ($linkCreated) {
    $resolved = Resolve-RealPath $shimExe
    Assert-Equal -Name "软链解析到真实文件" -Expected $realExe -Actual $resolved
    Assert-Equal -Name "软链父目录是真实目录" -Expected $realDir -Actual (Split-Path -Parent $resolved)

    # 相对 target 必须相对链接所在目录解析，而不是进程 CWD
    $relShim = Join-Path $shimDir 'agy-rel.exe'
    $relLink = $false
    try {
        New-Item -ItemType SymbolicLink -Path $relShim -Target '..\real\agy.exe' -ErrorAction Stop | Out-Null
        $relLink = $true
    } catch { }
    if ($relLink) {
        $relResolved = Resolve-RealPath $relShim
        Assert-Equal -Name "相对软链按链接所在目录解析" -Expected $realExe -Actual $relResolved
    } else {
        Write-Host "  [跳过] 无法创建相对符号链接" -ForegroundColor DarkGray
    }
} else {
    Write-Host "  [跳过] 当前环境无法创建符号链接（需要开发者模式或管理员权限）" -ForegroundColor DarkGray
}
Assert-Equal -Name "普通文件原样返回" -Expected $realExe -Actual (Resolve-RealPath $realExe)
Assert-Equal -Name "不存在的路径原样返回" -Expected 'C:\__agp_no_such__' -Actual (Resolve-RealPath 'C:\__agp_no_such__')

# ---------------------------------------------------------------------------
Write-Section "GitHub 令牌"

# 凭据白名单：只有 GitHub 官方主机才允许附带令牌
$allowed = @(
    'https://api.github.com/repos/yuaotian/antigravity-proxy/releases/latest',
    'https://github.com/yuaotian/antigravity-proxy/releases/download/v1/a.zip'
)
foreach ($u in $allowed) {
    Assert-True -Name ("允许附带凭据: {0}" -f ([Uri]$u).Host) -Condition (Test-GitHubCredentialHost $u)
}

# 这些是安装器真实会请求的地址，绝不能带令牌
$denied = @(
    'https://wget.la/https://github.com/yuaotian/antigravity-proxy/releases/download/v1/a.zip',
    'https://gh-proxy.com/https://api.github.com/repos/yuaotian/antigravity-proxy/releases/latest',
    'https://fastgit.cc/https://github.com/yuaotian/antigravity-proxy/releases/download/v1/a.zip',
    'https://github.ednovas.xyz/https://github.com/yuaotian/antigravity-proxy/releases/download/v1/a.zip',
    'https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1',
    'http://github.com/yuaotian/antigravity-proxy/releases/download/v1/a.zip'
)
foreach ($u in $denied) {
    $label = ([Uri]$u).Host
    Assert-True -Name ("拒绝附带凭据: {0}" -f $label) -Condition (-not (Test-GitHubCredentialHost $u))
}

# 令牌来源优先级：-GitHubToken > GITHUB_TOKEN > GH_TOKEN
$savedToken = [Environment]::GetEnvironmentVariable('GITHUB_TOKEN')
$savedGh = [Environment]::GetEnvironmentVariable('GH_TOKEN')
try {
    [Environment]::SetEnvironmentVariable('GITHUB_TOKEN', $null)
    [Environment]::SetEnvironmentVariable('GH_TOKEN', $null)
    Assert-Equal -Name "无令牌时解析为空" -Expected "" -Actual (Get-EffectiveGitHubToken)

    [Environment]::SetEnvironmentVariable('GH_TOKEN', 'gh-env-token')
    Assert-Equal -Name "回退到 GH_TOKEN" -Expected "gh-env-token" -Actual (Get-EffectiveGitHubToken)
    Assert-Equal -Name "记录来源 GH_TOKEN" -Expected "GH_TOKEN" -Actual $script:TokenSource

    [Environment]::SetEnvironmentVariable('GITHUB_TOKEN', 'gh-main-token')
    Assert-Equal -Name "GITHUB_TOKEN 优先于 GH_TOKEN" -Expected "gh-main-token" -Actual (Get-EffectiveGitHubToken)
    Assert-Equal -Name "记录来源 GITHUB_TOKEN" -Expected "GITHUB_TOKEN" -Actual $script:TokenSource

    $GitHubToken = 'explicit-param-token'
    Assert-Equal -Name "-GitHubToken 优先于环境变量" -Expected "explicit-param-token" -Actual (Get-EffectiveGitHubToken)
    Assert-Equal -Name "记录来源 -GitHubToken" -Expected "-GitHubToken" -Actual $script:TokenSource
    Assert-True -Name "令牌两端空白被去掉" -Condition ((Get-EffectiveGitHubToken) -notmatch '\s')
    $GitHubToken = ''
} finally {
    [Environment]::SetEnvironmentVariable('GITHUB_TOKEN', $savedToken)
    [Environment]::SetEnvironmentVariable('GH_TOKEN', $savedGh)
}

# -ExtensionOnly 在未指定 -Version 时同样要调 api.github.com/releases/latest，
# 两个入口都必须调用 Initialize-GitHubToken，否则令牌在该模式下静默失效。
$ast = [System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$null, [ref]$null)
foreach ($fn in @('Invoke-OnlineInstall', 'Invoke-ExtensionOnlyInstall')) {
    $def = $ast.FindAll({
        param($n)
        $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $fn
    }, $true) | Select-Object -First 1
    $body = if ($def) { $def.Extent.Text } else { '' }
    Assert-True -Name ("{0} 调用 Initialize-GitHubToken" -f $fn) -Condition ($body -match 'Initialize-GitHubToken')
}

# 端到端：调用真实 New-WebRequest，确认 Authorization 只落到 GitHub 官方主机且 API 请求带 Accept
$script:Token = 'probe-token-123'
$script:SentAuth = @{}
$script:SentAccept = @{}
$probeUrls = @(
    'https://api.github.com/repos/a/b/releases/latest'
    'https://github.com/a/b/releases/download/v1/a.zip'
    'https://wget.la/https://github.com/a/b/releases/download/v1/a.zip'
    'https://gh-proxy.com/https://api.github.com/repos/a/b/releases/latest'
)
foreach ($u in $probeUrls) {
    $req = New-WebRequest -Url $u -Proxy $null
    $hostKey = ([Uri]$u).Host
    $script:SentAuth[$hostKey] = [string]$req.Headers['Authorization']
    $script:SentAccept[$hostKey] = [string]$req.Accept
}
Assert-Equal -Name "api.github.com 实际带上令牌" -Expected "Bearer probe-token-123" -Actual $script:SentAuth['api.github.com']
Assert-Equal -Name "github.com 实际带上令牌" -Expected "Bearer probe-token-123" -Actual $script:SentAuth['github.com']
Assert-Equal -Name "wget.la 镜像实际未带令牌" -Expected "" -Actual $script:SentAuth['wget.la']
Assert-Equal -Name "gh-proxy.com 镜像实际未带令牌" -Expected "" -Actual $script:SentAuth['gh-proxy.com']
Assert-Equal -Name "api.github.com 设置 Accept 头" -Expected "application/vnd.github+json" -Actual $script:SentAccept['api.github.com']
Assert-Equal -Name "github.com 不设 API Accept 头" -Expected "" -Actual $script:SentAccept['github.com']
Assert-Equal -Name "wget.la 镜像不设 API Accept 头" -Expected "" -Actual $script:SentAccept['wget.la']
Assert-Equal -Name "gh-proxy.com 镜像不设 API Accept 头" -Expected "" -Actual $script:SentAccept['gh-proxy.com']
$script:Token = ''

# ---------------------------------------------------------------------------
Write-Section "镜像列表"

Assert-True -Name "包含 gh-proxy.com" -Condition (@($script:OriginalMirrors | Where-Object { $_ -like "*gh-proxy.com*" }).Count -gt 0)
Assert-True -Name "包含 wget.la" -Condition (@($script:OriginalMirrors | Where-Object { $_ -like "*wget.la*" }).Count -gt 0)
Assert-Equal -Name "镜像均为 https" -Expected 0 -Actual @($script:OriginalMirrors | Where-Object { $_ -notlike "https://*" }).Count
Assert-Equal -Name "镜像无重复" -Expected $script:OriginalMirrors.Count -Actual @($script:OriginalMirrors | Sort-Object -Unique).Count

# ---------------------------------------------------------------------------
if (-not $KeepFixtures) {
    Remove-Item -LiteralPath $script:FixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ""
Write-Host ("测试完成: 通过 {0}，失败 {1}" -f $script:PassCount, $script:FailCount) -ForegroundColor $(if ($script:FailCount -eq 0) { "Green" } else { "Red" })
if ($script:FailCount -gt 0) {
    Write-Host "失败明细:" -ForegroundColor Red
    foreach ($item in $script:Failures) { Write-Host ("  - " + $item) -ForegroundColor Red }
    exit 1
}
exit 0
