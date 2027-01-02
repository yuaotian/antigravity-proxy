<#
.SYNOPSIS
    install-online.ps1 的离线自测。

.DESCRIPTION
    通过 -NoRun 点源引用被测脚本，只覆盖纯逻辑：下载路线、重试换源、镜像前缀剥除、
    SHA256SUMS.txt 解析与校验、资产预检、代理地址脱敏、非交互降级、软链解析与三语消息表。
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

. $ScriptPath -NoRun
$ErrorActionPreference = "Stop"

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
# 下载层替身
# ---------------------------------------------------------------------------

function Start-Sleep { param($Seconds) }

function New-ByteArray([byte]$Last) { return , ([byte[]]@(0x50, 0x4B, 0x03, 0x04, $Last)) }

function New-Planned {
    param([Parameter(Mandatory = $true)][string]$Url)
    $queue = New-Object System.Collections.Queue
    $script:Plan[$Url] = $queue
    return , $queue
}

function Reset-DownloadState {
    $script:Fetched = New-Object System.Collections.ArrayList
    $script:Plan = @{}
    $script:PreferredRoute = ""
    $script:WebProxy = $null
    $script:WebProxyLabel = ""
    $script:InjectedProxy = ""
    $script:ReleaseAssets = @()
    $script:ReleaseAssetsTag = ""
    $script:ReleaseHasChecksumsTag = ""
    $script:ChecksumsState = ""
    $script:Mirrors = @("https://m1/", "https://m2/")
}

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
$badLangCount = @($definedKeys | Where-Object { @($script:Msg[$_]).Count -ne 3 }).Count
Assert-Equal -Name ("全部 {0} 个消息键都有三语条目" -f $definedKeys.Count) -Expected 0 -Actual $badLangCount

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
Write-Section "下载路线与重试"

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
$cleanTarget = "https://github.com/yuaotian/antigravity-proxy/releases/download/v1/x.zip"
$q = New-Planned ("https://m1/" + $cleanTarget)
$q.Enqueue((New-ByteArray 9))
$result = Invoke-Sources -Target ("https://wget.la/https://gh-proxy.com/" + $cleanTarget) -Validate (Get-ZipValidator)
Assert-Equal -Name "剥除被注入的多层镜像前缀" -Expected ("https://m1/" + $cleanTarget) -Actual $script:Fetched[0]

# ---------------------------------------------------------------------------
Write-Section "版本解析与资产校验"

Reset-DownloadState
$script:Version = ""
$latestSumsUrl = "https://github.com/$($script:Repo)/releases/latest/download/SHA256SUMS.txt"
$q = New-Planned ("https://m1/" + $latestSumsUrl)
$q.Enqueue([Text.Encoding]::ASCII.GetBytes("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v2.6.22-ide-win-x64.zip`n"))
$resolvedTag = Resolve-ReleaseTag
Assert-Equal -Name "优先从 SHA256SUMS.txt 解析最新 tag" -Expected "v2.6.22" -Actual $resolvedTag
Assert-Equal -Name "清单命中时不请求 GitHub API" -Expected 1 -Actual $script:Fetched.Count

Reset-DownloadState
foreach ($prefix in @("https://m1/", "https://m2/", "")) {
    $qq = New-Planned ($prefix + $latestSumsUrl)
    $qq.Enqueue("down"); $qq.Enqueue("down"); $qq.Enqueue("down")
}
$qApi = New-Planned ("https://m1/https://api.github.com/repos/$($script:Repo)/releases/latest")
$qApi.Enqueue([Text.Encoding]::UTF8.GetBytes('{"tag_name":"v2.6.23","assets":[{"name":"antigravity-proxy-v2.6.23-ide-win-x64.zip"}]}'))
$resolvedTag = Resolve-ReleaseTag
Assert-Equal -Name "清单失败后回退 GitHub API" -Expected "v2.6.23" -Actual $resolvedTag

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
Assert-Equal -Name "哈希不符换源后成功" -Expected 170 -Actual $bytes[4]

Reset-DownloadState
$nzUrl = "https://github.com/yuaotian/antigravity-proxy/releases/download/v1/nz.bin"
$q = New-Planned ("https://m1/" + $nzUrl)
$q.Enqueue((, [byte[]]@(0x3C, 0x68, 0x74, 0x6D)))
$q2 = New-Planned ("https://m2/" + $nzUrl)
$q2.Enqueue((New-ByteArray 2))
$bytes = Get-VerifiedAsset -Tag "v1" -Asset "nz.bin" -Checksums $null
Assert-Equal -Name "HTML 错误页被拒后换源" -Expected 5 -Actual $bytes.Length

Reset-DownloadState
$script:ReleaseAssets = @()
Assert-True -Name "资产清单未知时不做否决" -Condition (Test-AssetPublished "anything.zip" "v9.9")
$sums = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.9-ide-win-x64.zip`n" +
        "1111111111111111111111111111111111111111111111111111111111111111  antigravity-proxy-v9.9-ide-extension-win-x64.vsix`n"
$q = New-Planned ("https://m1/https://github.com/$($script:Repo)/releases/download/v9.9/SHA256SUMS.txt")
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($sums))
$map = Get-ReleaseChecksums "v9.9"
Assert-Equal -Name "校验清单解析出 2 项" -Expected 2 -Actual $map.Count
Assert-Equal -Name "校验清单不作为完整资产名录写入 ReleaseAssets" -Expected 0 -Actual $script:ReleaseAssets.Count
Assert-True -Name "未调 API 时不因清单缺项误报未发布" -Condition (Test-AssetPublished "antigravity-proxy-v9.9-cli-win-x64.zip" "v9.9")

# 截断清单（末尾半截行）被拒绝并换源获取完整清单
Reset-DownloadState
$sumsUrl = "https://github.com/$($script:Repo)/releases/download/v9.10/SHA256SUMS.txt"
$truncBadLine = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.10-ide-win-x64.zip`n11111111"
$fullSums = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.10-ide-win-x64.zip`n" +
            "2222222222222222222222222222222222222222222222222222222222222222  antigravity-proxy-v9.10-cli-win-x64.zip`n"
$q = New-Planned ("https://m1/" + $sumsUrl)
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($truncBadLine))
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($truncBadLine))
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($truncBadLine))
$q2 = New-Planned ("https://m2/" + $sumsUrl)
$q2.Enqueue([Text.Encoding]::ASCII.GetBytes($fullSums))
$map = Get-ReleaseChecksums "v9.10"
Assert-Equal -Name "截断半截清单被拒后换源取得完整清单" -Expected 2 -Actual $map.Count
Assert-Equal -Name "截断后换源成功状态为 ok" -Expected "ok" -Actual $script:ChecksumsState

# 在换行处截断的部分有效清单：Resolve-AssetChecksum 优先换源重取包含目标资产的清单
Reset-DownloadState
$partialSums = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.11-ide-win-x64.zip`n"
$fullSums911 = $partialSums +
               "3333333333333333333333333333333333333333333333333333333333333333  antigravity-proxy-v9.11-ide-extension-win-x64.vsix`n"
$sumsUrl911 = "https://github.com/$($script:Repo)/releases/download/v9.11/SHA256SUMS.txt"
$q = New-Planned ("https://m1/" + $sumsUrl911)
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($partialSums))
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($partialSums))
$q.Enqueue([Text.Encoding]::ASCII.GetBytes($partialSums))
$q2 = New-Planned ("https://m2/" + $sumsUrl911)
$q2.Enqueue([Text.Encoding]::ASCII.GetBytes($fullSums911))
$res911 = Resolve-AssetChecksum -Tag "v9.11" -Asset "antigravity-proxy-v9.11-ide-extension-win-x64.vsix" -Checksums @{
    "antigravity-proxy-v9.11-ide-win-x64.zip" = "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855"
}
Assert-Equal -Name "部分有效清单缺目标哈希时换源重取成功" -Expected "verified" -Actual $res911.Status
Assert-Equal -Name "换源重取得到目标 SHA256" -Expected ("3" * 64) -Actual $res911.Hash

# API 确认资产与 SHA256SUMS.txt 均存在，但换源后清单仍缺目标哈希：明确报校验失败且拒绝未校验下载
Reset-DownloadState
$tag912 = "v9.12"
$asset912 = "antigravity-proxy-v9.12-cli-win-x64.zip"
$partial912 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.12-ide-win-x64.zip`n"
$sumsUrl912 = "https://github.com/$($script:Repo)/releases/download/$tag912/SHA256SUMS.txt"
foreach ($prefix in @("https://m1/", "https://m2/", "")) {
    $qq = New-Planned ($prefix + $sumsUrl912)
    $qq.Enqueue([Text.Encoding]::ASCII.GetBytes($partial912))
    $qq.Enqueue([Text.Encoding]::ASCII.GetBytes($partial912))
    $qq.Enqueue([Text.Encoding]::ASCII.GetBytes($partial912))
}
$qApi912 = New-Planned ("https://m1/https://api.github.com/repos/$($script:Repo)/releases/tags/$tag912")
$qApi912.Enqueue([Text.Encoding]::UTF8.GetBytes('{"tag_name":"v9.12","assets":[{"name":"SHA256SUMS.txt"},{"name":"antigravity-proxy-v9.12-ide-win-x64.zip"},{"name":"antigravity-proxy-v9.12-cli-win-x64.zip"}]}'))
$res912 = Resolve-AssetChecksum -Tag $tag912 -Asset $asset912 -Checksums @{
    "antigravity-proxy-v9.12-ide-win-x64.zip" = "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855"
}
Assert-Equal -Name "API 与清单不一致时报告校验失败" -Expected "checksum_error" -Actual $res912.Status
$fetchedBefore = $script:Fetched.Count
$blocked = Get-VerifiedAsset -Tag $tag912 -Asset $asset912 -Checksums $res912.Checksums
Assert-True -Name "清单缺目标哈希时拒绝未校验下载" -Condition ($null -eq $blocked)
Assert-Equal -Name "清单缺目标哈希时未发起资产下载" -Expected $fetchedBefore -Actual $script:Fetched.Count

# API 确认资产不存在：区分于清单不完整，返回 missing_asset
Reset-DownloadState
$tag913 = "v9.13"
$sumsUrl913 = "https://github.com/$($script:Repo)/releases/download/$tag913/SHA256SUMS.txt"
foreach ($prefix in @("https://m1/", "https://m2/", "")) {
    $qq = New-Planned ($prefix + $sumsUrl913)
    $qq.Enqueue([Text.Encoding]::ASCII.GetBytes("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.13-ide-win-x64.zip`n"))
    $qq.Enqueue([Text.Encoding]::ASCII.GetBytes("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.13-ide-win-x64.zip`n"))
    $qq.Enqueue([Text.Encoding]::ASCII.GetBytes("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855  antigravity-proxy-v9.13-ide-win-x64.zip`n"))
}
$qApi913 = New-Planned ("https://m1/https://api.github.com/repos/$($script:Repo)/releases/tags/$tag913")
$qApi913.Enqueue([Text.Encoding]::UTF8.GetBytes('{"tag_name":"v9.13","assets":[{"name":"SHA256SUMS.txt"},{"name":"antigravity-proxy-v9.13-ide-win-x64.zip"}]}'))
$res913 = Resolve-AssetChecksum -Tag $tag913 -Asset "antigravity-proxy-v9.13-ide-extension-win-x64.vsix" -Checksums @{
    "antigravity-proxy-v9.13-ide-win-x64.zip" = "E3B0C44298FC1C149AFBF4C8996FB92427AE41E4649B934CA495991B7852B855"
}
Assert-Equal -Name "API 确认未发布时返回 missing_asset" -Expected "missing_asset" -Actual $res913.Status

# 已知存在清单但 API 不可达且缺目标哈希：拒绝降级为未校验下载
Reset-DownloadState
$tag914 = "v9.14"
$script:ReleaseHasChecksumsTag = $tag914
$sumsUrl914 = "https://github.com/$($script:Repo)/releases/download/$tag914/SHA256SUMS.txt"
foreach ($prefix in @("https://m1/", "https://m2/", "")) {
    $qq = New-Planned ($prefix + $sumsUrl914)
    $qq.Enqueue("down"); $qq.Enqueue("down"); $qq.Enqueue("down")
    $qa = New-Planned ($prefix + "https://api.github.com/repos/$($script:Repo)/releases/tags/$tag914")
    $qa.Enqueue("api down"); $qa.Enqueue("api down"); $qa.Enqueue("api down")
}
$res914 = Resolve-AssetChecksum -Tag $tag914 -Asset "antigravity-proxy-v9.14-cli-win-x64.zip" -Checksums $null
Assert-Equal -Name "已知有清单但 API 不可达时拒绝降级" -Expected "checksum_error" -Actual $res914.Status
$blocked914 = Get-VerifiedAsset -Tag $tag914 -Asset "antigravity-proxy-v9.14-cli-win-x64.zip" -Checksums $null
Assert-True -Name "已知有清单时 Get-VerifiedAsset 拒绝空 Checksums 下载" -Condition ($null -eq $blocked914)

# 旧版本确实没有 SHA256SUMS.txt：保留兼容策略
Reset-DownloadState
$tag24 = "v2.4.0"
$script:ReleaseAssetsTag = $tag24
$script:ReleaseAssets = @("antigravity-proxy-v2.4.0-ide-win-x64.zip")
$res24 = Resolve-AssetChecksum -Tag $tag24 -Asset "antigravity-proxy-v2.4.0-ide-win-x64.zip" -Checksums $null
Assert-Equal -Name "旧版本确实无清单时允许兼容放行" -Expected "unverified_legacy" -Actual $res24.Status

# ---------------------------------------------------------------------------
Write-Section "代理地址脱敏"

Assert-Equal -Name "去掉 user:pass" -Expected "http://127.0.0.1:7890" -Actual (Get-DisplayUrl "http://user:secret@127.0.0.1:7890")
Assert-Equal -Name "URL 编码密码去掉" -Expected "socks5://proxy.local:1080" -Actual (Get-DisplayUrl "socks5://alice:p%40ss@proxy.local:1080")
Assert-Equal -Name "PAC 仅显示主机和协议" -Expected "https://example.com" -Actual (Get-DisplayUrl "https://example.com/proxy.pac?token=secret#private")
$pac = 'https://alice:secret@example.com:8080/private/proxy.pac?key=secret#private'
Assert-Equal -Name "PAC 同时去掉凭据、路径、查询串和片段" -Expected "https://example.com:8080" -Actual (Get-DisplayUrl $pac)
foreach ($ambiguous in @(
    'http://@proxy.local',
    'http://user:p@ss@127.0.0.1:7890',
    'http://user:p/ss@127.0.0.1:7890',
    'http://user:p/a@ss@127.0.0.1:7890/pac',
    'http://user:80/abc@127.0.0.1:7890',
    'https://example.com/@corp/proxy.pac',
    'http://user:80?secret@proxy.local',
    'http://user:80#secret@proxy.local',
    'http://user:80\secret@proxy.local',
    'https://example.com:invalid/proxy.pac?token=secret',
    'user:secret@proxy.local:8080',
    'not a url at all'
)) {
    Assert-Equal -Name "歧义或无效地址统一脱敏" -Expected '[redacted]' -Actual (Get-DisplayUrl $ambiguous)
}
Reset-DownloadState
$script:InjectedProxy = $pac
$log = Initialize-WebProxy 6>&1 | Out-String
Assert-True -Name "代理提示和下载路线标签均不含认证信息" -Condition (
    $log -match 'example.com:8080' -and "$log $script:WebProxyLabel" -notmatch 'alice|secret|private|key=')
Reset-DownloadState

# ---------------------------------------------------------------------------
Write-Section "非交互处理"

$script:Interactive = $false
$script:ExitCode = 0
$answer = Read-Answer "确认？"
Assert-True -Name "非交互时返回 null" -Condition ($null -eq $answer)
Assert-Equal -Name "非交互时退出码为 3" -Expected 3 -Actual $script:ExitCode

$script:Interactive = $true
$script:ExitCode = 0
function Read-Host { param($Prompt) throw "no console" }
try {
    $answer = Read-Answer "确认？"
    Assert-True -Name "Read-Host 抛错时返回 null" -Condition ($null -eq $answer)
    Assert-True -Name "Read-Host 抛错后切回非交互" -Condition (-not $script:Interactive)
    Assert-Equal -Name "Read-Host 抛错后退出码为 3" -Expected 3 -Actual $script:ExitCode
} finally {
    Remove-Item Function:\Read-Host -ErrorAction SilentlyContinue
}

$script:Yes = $false
$script:Product = ""
$fakeTargets = @(
    [pscustomobject]@{ Def = [pscustomobject]@{ Key = "ide"; Name = "IDE" }; Dir = "C:\a"; Arch = "x64" },
    [pscustomobject]@{ Def = [pscustomobject]@{ Key = "cli"; Name = "CLI" }; Dir = "C:\b"; Arch = "x64" }
)
$picked = @(Select-Targets $fakeTargets)
Assert-Equal -Name "非交互多产品未传 -Yes 时停止不选" -Expected 0 -Actual $picked.Count

$script:Product = "cli"
$picked = @(Select-Targets $fakeTargets)
Assert-Equal -Name "非交互时 -Product 仍生效" -Expected 1 -Actual $picked.Count

$script:Yes = $true
$script:Product = ""
$picked = @(Select-Targets $fakeTargets)
Assert-Equal -Name "非交互传 -Yes 时多产品全选" -Expected 2 -Actual $picked.Count
$script:Yes = $false

# ---------------------------------------------------------------------------
Write-Section "本地路径与符号链接"

$sysThrew = $false
try { Assert-LocalPath (Join-Path $env:SystemRoot "System32\x") } catch { $sysThrew = $true }
Assert-True -Name "Assert-LocalPath 拒绝系统目录" -Condition $sysThrew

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
    $relShim = Join-Path $shimDir 'agy-rel.exe'
    try {
        New-Item -ItemType SymbolicLink -Path $relShim -Target '..\real\agy.exe' -ErrorAction Stop | Out-Null
        Assert-Equal -Name "相对软链按链接所在目录解析" -Expected $realExe -Actual (Resolve-RealPath $relShim)
    } catch {
        Write-Host "  [跳过] 无法创建相对符号链接" -ForegroundColor DarkGray
    }
} else {
    Write-Host "  [跳过] 当前环境无法创建符号链接（需要开发者模式或管理员权限）" -ForegroundColor DarkGray
}
Assert-Equal -Name "普通文件不跟随 Target 原样返回" -Expected $realExe -Actual (Resolve-RealPath $realExe)
Assert-Equal -Name "不存在的路径解析失败" -Expected '' -Actual (Resolve-RealPath (Join-Path $linkRoot 'missing.exe'))

# 只替换文件元数据和发现来源，无需创建软链的权限也能执行真实的解析和选址逻辑。
& {
    $managedExe = Join-Path $linkRoot '.gemini\bin\agy.exe'
    $otherExe = Join-Path $realDir 'other.exe'
    $secondExe = Join-Path $linkRoot 'second\agy.exe'
    $mockDir = Join-Path $linkRoot 'mock'
    $mockExe = Join-Path $mockDir 'agy.exe'
    foreach ($path in @($managedExe, $otherExe, $secondExe, $mockExe)) {
        [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($path))
        [IO.File]::WriteAllBytes($path, [byte[]]@(0x4D, 0x5A))
    }
    $cli = [pscustomobject]@{ Key = 'cli'; Exe = 'agy.exe'; Proc = 'agy'; Dirs = @($mockDir) }
    $links = @{ $mockExe = $realExe; $secondExe = $realExe }
    function Get-Item([string]$LiteralPath) {
        if ($links.ContainsKey($LiteralPath)) {
            return [pscustomobject]@{
                LinkType = 'SymbolicLink'; Target = $links[$LiteralPath]
                Attributes = [IO.FileAttributes]::ReparsePoint; PSIsContainer = $false
            }
        }
        Microsoft.PowerShell.Management\Get-Item -LiteralPath $LiteralPath -Force -ErrorAction Stop
    }
    function Get-Process { }
    function Get-Command { [pscustomobject]@{ Source = $mockExe } }
    $savedProfile = $env:USERPROFILE
    $savedRegDirs = $script:RegistryInstallDirs
    try {
        $env:USERPROFILE = $linkRoot
        $script:RegistryInstallDirs = @()
        Assert-Equal -Name "单层软链选到真实目录" -Expected $realDir -Actual (Find-ProductDir $cli)
        Assert-Equal -Name "维护模式不跟随软链扩大范围" -Expected 0 -Actual @(Find-ProductDir $cli -AllMatches).Count
        $links[$mockExe] = '..\real\agy.exe'
        Assert-Equal -Name "相对软链按所在目录解析" -Expected $realDir -Actual (Find-ProductDir $cli)
        foreach ($case in @(
            @{ Name = 'IDE 托管目录'; Target = $managedExe },
            @{ Name = '多级链接'; Target = $secondExe },
            @{ Name = '循环链接'; Target = $mockExe },
            @{ Name = '疑似同目录另一产品'; Target = $otherExe },
            @{ Name = '系统目录'; Target = (Join-Path $env:SystemRoot 'System32\agy.exe') },
            @{ Name = '非本地路径'; Target = '\\example.invalid\share\agy.exe' },
            @{ Name = '目录目标'; Target = $realDir },
            @{ Name = '目标文件不存在'; Target = (Join-Path $linkRoot 'missing\agy.exe') },
            @{ Name = '目标为空'; Target = '' },
            @{ Name = '多个目标'; Target = @($realExe, $managedExe) }
        )) {
            $links[$mockExe] = $case.Target
            Assert-Equal -Name ("不回退到链接目录（{0}）" -f $case.Name) -Expected '' -Actual (Find-ProductDir $cli)
        }
        $junction = Join-Path $linkRoot 'junction'
        New-Item -ItemType Junction -Path $junction -Target $realDir -ErrorAction Stop | Out-Null
        try {
            $links[$mockExe] = Join-Path $junction 'agy.exe'
            Assert-Equal -Name "最终安装目录为联接时跳过" -Expected '' -Actual (Find-ProductDir $cli)
            Assert-Equal -Name "候选目录为联接时跳过" -Expected '' -Actual (Resolve-ProductDir $cli $junction)
        } finally {
            [IO.Directory]::Delete($junction)
        }
        $links[$mockExe] = $managedExe
        $cli.Dirs = @($realDir)
        Assert-Equal -Name "跳过托管目标后继续检查下一候选" -Expected $realDir -Actual (Find-ProductDir $cli)
        $InstallDir = $mockDir
        Assert-Equal -Name "显式指定链接目录也排除托管目标" -Expected 0 -Actual @(Find-Targets).Count
    } finally {
        $env:USERPROFILE = $savedProfile
        $script:RegistryInstallDirs = $savedRegDirs
    }
}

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
