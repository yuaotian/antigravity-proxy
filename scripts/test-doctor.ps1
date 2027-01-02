<#
.SYNOPSIS
    doctor.ps1 的离线自测。全部在 %TEMP% 的临时目录内进行，不触碰真实安装目录、
    不读写注册表、不结束任何进程。

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\test-doctor.ps1
#>
[CmdletBinding()]
param(
    [string]$DoctorPath = "",
    [switch]$KeepFixtures
)

$ErrorActionPreference = "Stop"

$script:PassCount = 0
$script:FailCount = 0
$script:Failures = New-Object System.Collections.ArrayList
$script:FixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ("agp-doctor-test-" + [guid]::NewGuid().ToString('N').Substring(0, 8))

if ([string]::IsNullOrWhiteSpace($DoctorPath)) {
    $DoctorPath = Join-Path $PSScriptRoot "doctor.ps1"
}
if (-not (Test-Path -LiteralPath $DoctorPath -PathType Leaf)) {
    throw "找不到 doctor.ps1: $DoctorPath"
}

# -NoRun 只加载函数定义；$Json = $true 用于抑制体检脚本的彩色控制台输出。
. $DoctorPath -NoRun
$Json = $true
# 自动修正代理前的备份写到夹具目录，不碰本机真实的 %LOCALAPPDATA%\antigravity-proxy\config-backups
$script:ConfigBackupDir = Join-Path $script:FixtureRoot "config-backups"

function Reset-State {
    $script:Findings = New-Object System.Collections.ArrayList
    $script:Verdicts = New-Object System.Collections.ArrayList
}

function Get-Findings {
    return @($script:Findings)
}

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
        [Parameter(Mandatory = $true)]$Expected,
        $Actual
    )
    Assert-True -Name $Name -Condition ([string]$Expected -eq [string]$Actual) `
        -Detail ("期望 '{0}'，实际 '{1}'" -f $Expected, $Actual)
}

function Assert-HasCode {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$Code,
        [ValidateSet("", "Pass", "Info", "Warn", "Fail")][string]$Level = ""
    )
    $items = Get-Findings | Where-Object { $_.Code -eq $Code }
    if ($Level) { $items = $items | Where-Object { $_.Level -eq $Level } }
    $count = @($items).Count
    Assert-True -Name $Name -Condition ($count -gt 0) `
        -Detail ("未找到 Code={0} Level={1}，实际条目: {2}" -f $Code, $Level,
            ((Get-Findings | ForEach-Object { $_.Code + ":" + $_.Level }) -join ", "))
}

function Assert-NoCode {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$Code
    )
    $items = @(Get-Findings | Where-Object { $_.Code -eq $Code })
    Assert-True -Name $Name -Condition ($items.Count -eq 0) `
        -Detail ("不应出现 Code={0}" -f $Code)
}

function New-PeStub {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [ValidateSet("x64", "x86")][string]$Arch = "x64",
        [int]$Size = 512
    )
    $bytes = New-Object byte[] $Size
    $bytes[0] = 0x4D; $bytes[1] = 0x5A                                  # "MZ"
    $bytes[0x3C] = 0x80                                                 # e_lfanew = 0x80
    $bytes[0x80] = 0x50; $bytes[0x81] = 0x45                            # "PE\0\0"
    if ($Arch -eq "x64") {
        $bytes[0x84] = 0x64; $bytes[0x85] = 0x86                        # 0x8664
    } else {
        $bytes[0x84] = 0x4C; $bytes[0x85] = 0x01                        # 0x014C
    }
    [IO.File]::WriteAllBytes($Path, $bytes)
}

function New-Fixture {
    param([ValidateSet("ide", "cli")][string]$Variant = "ide")
    $name = "{0}-{1}" -f $Variant, ([guid]::NewGuid().ToString('N').Substring(0, 6))
    $install = Join-Path $script:FixtureRoot ("install-" + $name)
    $source = Join-Path $script:FixtureRoot ("source-" + $name)
    New-Item -ItemType Directory -Path $install -Force | Out-Null
    New-Item -ItemType Directory -Path $source -Force | Out-Null
    if ($Variant -eq "cli") {
        New-PeStub -Path (Join-Path $install "agy.exe")
        New-PeStub -Path (Join-Path $source "dbghelp.dll")
        New-PeStub -Path (Join-Path $source "antigravity_proxy.dll")
    } else {
        New-PeStub -Path (Join-Path $install "Antigravity.exe")
        New-PeStub -Path (Join-Path $source "version.dll")
    }
    return [pscustomobject]@{ Install = $install; Source = $source }
}

function Write-UserConfig {
    param([string]$Dir, [int]$Port = 7897)
    $config = [pscustomobject]@{
        proxy            = @{ type = "socks5"; host = "127.0.0.1"; port = $Port }
        child_injection  = $true
        target_processes = @("Antigravity.exe", "language_server.exe")
    }
    [IO.File]::WriteAllText((Join-Path $Dir "config.json"), ($config | ConvertTo-Json -Depth 10))
}

# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== 用例 1: PE 架构识别 ==" -ForegroundColor White

$x64 = Join-Path $script:FixtureRoot "arch-x64.dll"
$x86 = Join-Path $script:FixtureRoot "arch-x86.dll"
$junk = Join-Path $script:FixtureRoot "arch-junk.dll"
New-Item -ItemType Directory -Path $script:FixtureRoot -Force | Out-Null
New-PeStub -Path $x64 -Arch "x64"
New-PeStub -Path $x86 -Arch "x86"
[IO.File]::WriteAllText($junk, "not a portable executable at all")

Assert-Equal -Name "x64 桩识别为 x64" -Expected "x64" -Actual (Get-PeArchitecture $x64)
Assert-Equal -Name "x86 桩识别为 x86" -Expected "x86" -Actual (Get-PeArchitecture $x86)
Assert-Equal -Name "非 PE 内容识别为非 PE" -Expected "非 PE" -Actual (Get-PeArchitecture $junk)
Assert-Equal -Name "缺失文件返回缺失" -Expected "缺失" -Actual (Get-PeArchitecture (Join-Path $script:FixtureRoot "nope.dll"))

Write-Host ""
Write-Host "== 用例 2: JSONC 容错解析 ==" -ForegroundColor White

$jsonc = @'
{
  // 行注释
  "proxy": { "type": "socks5", "host": "127.0.0.1", "port": 7897 }, /* 块注释 */
  "note": "字符串里的 // 不应被当成注释",
  "allowed": [80, 443,],
}
'@
$parsed = ConvertFrom-TolerantJson $jsonc
Assert-True -Name "带注释与尾逗号可解析" -Condition ([bool]$parsed)
Assert-Equal -Name "注释后仍能读到端口" -Expected 7897 -Actual $parsed.proxy.port
Assert-Equal -Name "字符串内的双斜杠未被吃掉" -Expected "字符串里的 // 不应被当成注释" -Actual $parsed.note
Assert-Equal -Name "非法内容返回空" -Expected "" -Actual (ConvertFrom-TolerantJson "{ broken")

Write-Host ""
Write-Host "== 用例 3: 路径包含判断 ==" -ForegroundColor White

Assert-True -Name "同目录判定为包含" -Condition (Test-PathInside "C:\app\antigravity" "C:\app\antigravity")
Assert-True -Name "子目录判定为包含" -Condition (Test-PathInside "C:\app\antigravity\resources\bin" "C:\app\antigravity")
Assert-True -Name "大小写不同仍判定为包含" -Condition (Test-PathInside "C:\APP\Antigravity\version.dll" "c:\app\antigravity")
Assert-True -Name "前缀相同的兄弟目录不算包含" -Condition (-not (Test-PathInside "C:\app\antigravity-ide" "C:\app\antigravity"))
Assert-True -Name "空路径不算包含" -Condition (-not (Test-PathInside "" "C:\app\antigravity"))

Write-Host ""
Write-Host "== 用例 4: 补丁文件与架构检查 ==" -ForegroundColor White

Reset-State
$fx = New-Fixture
Test-PatchFiles -BaseDir $fx.Install -Variant "ide" -SrcDir $fx.Source | Out-Null
Assert-HasCode -Name "补丁缺失被判定为错误" -Code "PatchMissing" -Level "Fail"
Assert-True -Name "补丁缺失会给出修复结论" -Condition (@($script:Verdicts).Count -gt 0)

Reset-State
[void](Copy-PatchFile -SrcDir $fx.Source -BaseDir $fx.Install -FileName "version.dll")
Write-UserConfig $fx.Install
Test-PatchFiles -BaseDir $fx.Install -Variant "ide" -SrcDir $fx.Source | Out-Null
Assert-HasCode -Name "补齐后判定补丁齐全" -Code "PatchPresent" -Level "Pass"
Assert-HasCode -Name "同架构通过校验" -Code "ArchMatched" -Level "Pass"
Assert-NoCode -Name "不再报告补丁缺失" -Code "PatchMissing"

Reset-State
New-PeStub -Path (Join-Path $fx.Install "version.dll") -Arch "x86"
Test-PatchFiles -BaseDir $fx.Install -Variant "ide" -SrcDir $fx.Source | Out-Null
Assert-HasCode -Name "x86 补丁配 x64 主程序被拦截" -Code "ArchMismatch" -Level "Fail"

Reset-State
New-PeStub -Path (Join-Path $fx.Install "version.dll") -Arch "x64" -Size 1024
Write-UserConfig $fx.Install
Test-PatchFiles -BaseDir $fx.Install -Variant "ide" -SrcDir $fx.Source | Out-Null
Assert-HasCode -Name "与母本内容不同给出告警" -Code "PatchDiffersFromSource" -Level "Warn"

Write-Host ""
Write-Host "== 用例 5: 配置内容检查 ==" -ForegroundColor White

Reset-State
$badConfig = [pscustomobject]@{
    proxy            = @{ type = "socks5"; host = "127.0.0.1"; port = 1 }
    child_injection  = $true
    child_injection_mode = "filtered"
    target_processes = @("Antigravity.exe", "node.exe")
    proxy_rules      = @{ allowed_ports = @(80) }
}
[IO.File]::WriteAllText((Join-Path $fx.Install "config.json"), ($badConfig | ConvertTo-Json -Depth 10))
Test-ConfigContent -BaseDir $fx.Install -Variant "ide" | Out-Null
Assert-HasCode -Name "代理端口不可达被判定为错误" -Code "ProxyPortUnreachable" -Level "Fail"
Assert-HasCode -Name "未覆盖 language_server 被判定为错误" -Code "TargetProcessesMissingBackend" -Level "Fail"
Assert-HasCode -Name "allowed_ports 缺 443 给出告警" -Code "AllowedPortsMissing443" -Level "Warn"

Reset-State
$noParse = Join-Path $fx.Install "config.json"
[IO.File]::WriteAllText($noParse, "{ this is not json")
Test-ConfigContent -BaseDir $fx.Install -Variant "ide" | Out-Null
Assert-HasCode -Name "无法解析的 config.json 被判定为错误" -Code "ConfigUnreadable" -Level "Fail"

Write-Host ""
Write-Host "== 用例 6: 母本位置安全校验 ==" -ForegroundColor White

Reset-State
$inside = Join-Path $fx.Install "backup"
New-Item -ItemType Directory -Path $inside -Force | Out-Null
New-PeStub -Path (Join-Path $inside "version.dll")
Assert-True -Name "母本在安装目录内被拒绝" -Condition (Stop-IfSourceUnsafe -SrcDir $inside -BaseDir $fx.Install)
Assert-HasCode -Name "给出 SourceInsideInstallDir 错误" -Code "SourceInsideInstallDir" -Level "Fail"
Assert-True -Name "结论里强调母本要放安装目录外" -Condition (
    (@($script:Verdicts | Where-Object { $_ -match '安装目录之外' }).Count -gt 0))

Reset-State
Assert-True -Name "母本在外部时放行" -Condition (-not (Stop-IfSourceUnsafe -SrcDir $fx.Source -BaseDir $fx.Install))

Reset-State
# 强制把母本指定到安装目录内部：此时不能把它当成恢复源，否则更新会连母本一起删掉。
$SourceDir = $inside
$found = Find-SourceDir -Variant "ide" -KnownInstallDir $fx.Install
$SourceDir = ""
Assert-True -Name "母本位于安装目录内时不作为恢复源" -Condition ([string]::IsNullOrWhiteSpace($found)) `
    -Detail ("实际发现: {0}" -f $found)

Write-Host ""
Write-Host "== 用例 7: 修复行为 ==" -ForegroundColor White

Reset-State
$fx7 = New-Fixture
$repairOk = Invoke-Repair -BaseDir $fx7.Install -Variant "ide" -SrcDir $fx7.Source
Assert-True -Name "Repair 返回成功" -Condition ([bool]$repairOk)
Assert-HasCode -Name "恢复补丁文件" -Code "PatchRestored" -Level "Pass"
Assert-True -Name "临时文件已清理" -Condition (
    (@(Get-ChildItem -LiteralPath $fx7.Install -Filter "*.tmp" -File -ErrorAction SilentlyContinue).Count -eq 0))
$dllHash = Get-FileSha256 (Join-Path $fx7.Install "version.dll")
$srcHash = Get-FileSha256 (Join-Path $fx7.Source "version.dll")
Assert-Equal -Name "恢复后的 DLL 与母本哈希一致" -Expected $srcHash -Actual $dllHash
# 临时目录里不可能有正在运行的进程，真实机器上的 Antigravity 也不能被算到它名下。
$scopeState = Get-RunningState -BaseDir $fx7.Install -Variant "ide"
Assert-Equal -Name "运行状态按安装目录隔离统计" -Expected 0 -Actual ($scopeState.HostRunning + $scopeState.ChildRunning)
Assert-NoCode -Name "无需重启时不产生重启告警" -Code "RestartRequired"

Reset-State
Write-UserConfig -Dir $fx7.Install -Port 10808
$repeatResult = Invoke-Repair -BaseDir $fx7.Install -Variant "ide" -SrcDir $fx7.Source
Assert-True -Name "补丁都在时 Repair 仍然成功" -Condition ([bool]$repeatResult)
Assert-HasCode -Name "已存在的 DLL 保持不动" -Code "PatchKept" -Level "Info"
Assert-HasCode -Name "保留用户 config.json" -Code "ConfigPreserved" -Level "Info"
$kept = Read-JsonFile (Join-Path $fx7.Install "config.json")
Assert-Equal -Name "用户自定义端口未被重置" -Expected 10808 -Actual $kept.proxy.port

Reset-State
$noSource = Join-Path $script:FixtureRoot "install-nosource"
New-Item -ItemType Directory -Path $noSource -Force | Out-Null
New-PeStub -Path (Join-Path $noSource "Antigravity.exe")
$repairResult = Invoke-Repair -BaseDir $noSource -Variant "ide" -SrcDir ""
Assert-True -Name "缺少母本时 Repair 返回失败" -Condition (-not [bool]$repairResult)
Assert-HasCode -Name "提示 SourceDirNotFound" -Code "SourceDirNotFound" -Level "Fail"

Write-Host ""
Write-Host "== 用例 8: 代理配置模板生成 ==" -ForegroundColor White

Reset-State
$fx8 = New-Fixture
$profile = New-ProxyProfile -ProxyHostValue "127.0.0.1" -ProxyPortValue 7897 -ProxyTypeValue "socks5" -Base $null
Assert-Equal -Name "生成的代理端口正确" -Expected 7897 -Actual $profile.proxy.port
Assert-Equal -Name "默认走 SOCKS5" -Expected "socks5" -Actual $profile.proxy.type
Assert-True -Name "模板覆盖 language_server" -Condition (
    (@($profile.target_processes | Where-Object { [string]$_ -match 'language_server' }).Count -gt 0))
Assert-Equal -Name "子进程注入默认开启" -Expected $true -Actual ([bool]$profile.child_injection)

Reset-State
$userBase = [pscustomobject]@{
    proxy            = @{ type = "http"; host = "127.0.0.1"; port = 7890 }
    log_level        = "debug"
    traffic_logging  = $true
    target_processes = @("Antigravity.exe")
}
$merged = New-ProxyProfile -ProxyHostValue "127.0.0.1" -ProxyPortValue 7897 -ProxyTypeValue "socks5" -Base $userBase
Assert-Equal -Name "代理三要素被改写" -Expected 7897 -Actual $merged.proxy.port
Assert-Equal -Name "协议被改写为 socks5" -Expected "socks5" -Actual $merged.proxy.type
Assert-Equal -Name "保留用户其它字段" -Expected "debug" -Actual $merged.log_level
Assert-True -Name "补齐缺失的 language_server" -Condition (
    (@($merged.target_processes | Where-Object { [string]$_ -match 'language_server' }).Count -gt 0))

# 回归（PR #144 集成）：重写代理配置时必须保留用户已有的代理账密，无账密时不凭空写入字段
Reset-State
$existingProxy = [pscustomobject]@{ type = "http"; host = "127.0.0.1"; port = 7890; username = "alice"; password = "s3cret" }
$withAuth = New-ProxyProfile -ProxyHostValue "127.0.0.1" -ProxyPortValue 7897 -ProxyTypeValue "socks5" -Base $null -ExistingProxy $existingProxy
Assert-Equal -Name "保留代理用户名" -Expected "alice" -Actual $withAuth.proxy.username
Assert-Equal -Name "保留代理密码" -Expected "s3cret" -Actual $withAuth.proxy.password
Assert-Equal -Name "账密保留时端口仍被改写" -Expected 7897 -Actual $withAuth.proxy.port
$noAuth = New-ProxyProfile -ProxyHostValue "127.0.0.1" -ProxyPortValue 7897 -ProxyTypeValue "socks5" -Base $null
Assert-True -Name "无已有账密时不写入 username 字段" -Condition (
    -not ($noAuth.proxy.PSObject.Properties.Name -contains "username"))

Write-Host ""
Write-Host "== 用例 9: CLI 目录识别 ==" -ForegroundColor White

Reset-State
$fx9 = New-Fixture -Variant "cli"
Assert-Equal -Name "含 agy.exe 判定为 cli" -Expected "cli" -Actual (Get-VariantOfDir $fx9.Install)
Assert-Equal -Name "桌面端判定为 ide" -Expected "ide" -Actual (Get-VariantOfDir $fx7.Install)
$cliFiles = Get-PatchFileNames "cli"
Assert-True -Name "CLI 恢复 dbghelp.dll" -Condition ($cliFiles -contains "dbghelp.dll")
Assert-True -Name "CLI 恢复 antigravity_proxy.dll" -Condition ($cliFiles -contains "antigravity_proxy.dll")
Assert-True -Name "CLI 不部署 version.dll" -Condition (-not ($cliFiles -contains "version.dll"))

$cliRepair = Invoke-Repair -BaseDir $fx9.Install -Variant "cli" -SrcDir $fx9.Source
Assert-True -Name "CLI Repair 部署两个 DLL" -Condition (
    ((Test-Path -LiteralPath (Join-Path $fx9.Install "dbghelp.dll")) -and
     (Test-Path -LiteralPath (Join-Path $fx9.Install "antigravity_proxy.dll"))))

Write-Host ""
Write-Host "== 用例 10: 日志时间戳解析 ==" -ForegroundColor White

$mainLine = "[2026-10-15 19:25:36.649] [error] electron: Failed to load URL: https://127.0.0.1:7546/ with error: ERR_TIMED_OUT"
$klogLine = "ERROR: logging before google.Init: E1015 19:29:32.694464 61 g3syslog.go:23] failed"
$mainStamp = Get-TimeFromLine $mainLine
$klogStamp = Get-TimeFromLine $klogLine
Assert-True -Name "main.log 时间戳可解析" -Condition ($null -ne $mainStamp)
Assert-Equal -Name "main.log 秒级时间正确" -Expected "19:25:36" -Actual $mainStamp.ToString("HH:mm:ss")
Assert-True -Name "klog 时间戳可解析" -Condition ($null -ne $klogStamp)
Assert-Equal -Name "klog 秒级时间正确" -Expected "19:29:32" -Actual $klogStamp.ToString("HH:mm:ss")
Assert-True -Name "无时间戳行返回空" -Condition ($null -eq (Get-TimeFromLine "plain text"))
$newYear = [datetime]::new(2027, 1, 1, 0, 5, 0)
Assert-Equal -Name '跨年后端日志识别上一年 12 月' -Expected 2026 -Actual (Get-TimeFromLine 'E1231 23:59:57.123' $newYear).Year

Write-Host ""
Write-Host "== 用例 11: 代理日志与后端日志判读 ==" -ForegroundColor White

Reset-State
$fx11 = New-Fixture
New-Item -ItemType Directory -Path (Join-Path $fx11.Install "logs") -Force | Out-Null
$toolLog = Join-Path $fx11.Install "logs\proxy-20261015.log"
$recent = (Get-Date).AddMinutes(-1).ToString('yyyy-MM-dd HH:mm:ss')
$old = (Get-Date).AddHours(-2).ToString('yyyy-MM-dd HH:mm:ss')
[IO.File]::WriteAllText($toolLog, @"
[$recent] [信息] 当前进程 Antigravity.exe 使用全量模式：安装网络与进程创建 Hook
[$recent] [信息] 所有 API Hook 安装成功 (Phase 1-3)
[$recent] [信息] SOCKS5: 隧道建立成功, sock=1980, 目标=172.217.117.4:443
"@, $script:Utf8NoBom)
$healthy = Test-ProxyLogs $fx11.Install
Assert-True -Name "健康 proxy 日志返回 true" -Condition ([bool]$healthy)
Assert-HasCode -Name "识别 Hook 安装成功" -Code "HookInstalled" -Level "Pass"
Assert-HasCode -Name "识别隧道建立成功" -Code "TunnelEstablished" -Level "Pass"

Reset-State
[IO.File]::WriteAllText($toolLog, @"
[$recent] [错误] SOCKS5: 隧道建立失败, 目标=142.250.0.4:443
[$recent] [错误] ConnectEx 失败: 由于目标计算机积极拒绝，无法连接。 198.18.0.12:443
"@, $script:Utf8NoBom)
$broken = Test-ProxyLogs $fx11.Install
Assert-True -Name "异常 proxy 日志返回 false" -Condition (-not [bool]$broken)
Assert-HasCode -Name "识别隧道建立失败" -Code "TunnelFailed" -Level "Fail"
Assert-HasCode -Name "识别 FakeIP 段被拒绝" -Code "FakeIpRefused" -Level "Warn"

Reset-State
$emptyInstall = Join-Path $script:FixtureRoot "install-nolog"
New-Item -ItemType Directory -Path $emptyInstall -Force | Out-Null
New-PeStub -Path (Join-Path $emptyInstall "Antigravity.exe")
[void](Test-ProxyLogs $emptyInstall)
Assert-HasCode -Name "没有 proxy 日志时给出告警" -Code "ProxyLogMissing" -Level "Warn"

# #224：父进程连通、命令终端没有记录，不能推出该命令成功，也不能凭空报错。
& {
    $WindowHours = 1
    $InstallDir = $fx11.Install
    $SourceDir = $fx11.Source
    $savedAppData = $env:APPDATA
    $timeout = '502 with body: Backend error: dial tcp 192.0.2.4:443: i/o timeout (tunnel example.test:443)'
    function Test-CompanionPlugins { }
    function Test-TcpPort { return $true }
    function Test-ProxyProtocol { return 'socks5' }
    function Get-RunningState {
        return [pscustomobject]@{ HostRunning=1; HostInjected=1; ChildRunning=1; ChildInjected=1; EnumerateOk=$true; Samples=@(); InjectedPaths=@() }
    }
    try {
        $env:APPDATA = $script:FixtureRoot
        $lsDir = Join-Path $env:APPDATA 'Antigravity/logs'
        New-Item -ItemType Directory -Path $lsDir -Force | Out-Null
        $lsLog = Join-Path $lsDir 'language_server.log'
        New-PeStub -Path (Join-Path $InstallDir 'version.dll')
        Write-JsonFile -Path (Join-Path $InstallDir 'config.json') -Object @{
            proxy = @{ host='127.0.0.1'; port=10808; type='socks5' }; child_injection_mode='inherit'; target_processes=@()
            proxy_rules = @{ allowed_ports=@(443) }
        }
        [IO.File]::WriteAllText($toolLog, @"
[$recent] [PID:5320][TID:1] 所有 API Hook 安装成功
[$recent] [PID:5320][TID:1] 代理隧道就绪
[$old] [PID:19928][TID:1] 代理隧道就绪
[$old] [PID:19928][TID:1] 代理隧道建立失败
[$recent] [PID:199280][TID:1] 代理隧道就绪
[$recent] [PID:5320][TID:1] 代理隧道就绪 child_pid=19928
[PID:19928][TID:1] 代理隧道就绪
"@, $script:Utf8NoBom)
        [IO.File]::WriteAllText($lsLog, "[$old] $timeout", $script:Utf8NoBom)
        Invoke-Diagnose
        Assert-HasCode -Name '父进程成功仅代表日志样本' -Code TunnelEstablished -Level Pass
        Assert-HasCode -Name '未选 PID：不推断插件命令连通' -Code TaskTunnelUnverified -Level Info
        Assert-NoCode -Name '过期后端记录不报健康' -Code BackendHealthy
        Assert-Equal -Name '正常代理没有额外告警' -Expected 0 -Actual (Get-LevelCount Warn)
        $summary = & { $Json = $false
            Complete-TargetReport $InstallDir 'ide' $SourceDir } 6>&1 | Out-String
        Assert-True -Name '无故障时结论仍说明验证边界' -Condition ($summary -match '不代表具体业务请求成功' -and $summary -notmatch '一切正常')
        Assert-True -Name 'inherit 说明不承诺覆盖全部进程' -Condition (-not ((Get-Findings).Message -match '所有子进程|全部子进程'))
        $TaskPid = 19928
        Invoke-Diagnose
        Assert-NoCode -Name '其它 PID、旧记录和无日期行不代表本次隧道' -Code TunnelEstablished
        Assert-NoCode -Name '旧失败不污染新一轮诊断' -Code TunnelFailed
        Assert-True -Name '指定 PID 缺记录时 JSON 可区分未验证' -Condition ($script:Results[-1].findings.Code -contains 'TaskTunnelUnverified')
        Assert-Equal -Name '未观察到目标 PID 不凭空制造失败' -Expected 0 -Actual $script:WorstExitCode
        [IO.File]::AppendAllText($toolLog, [Environment]::NewLine + "[$recent] [PID:19928][TID:2] 代理隧道就绪", $script:Utf8NoBom)
        Invoke-Diagnose
        Assert-HasCode -Name '指定 PID 命中时有隧道证据' -Code TunnelEstablished -Level Pass
        Assert-NoCode -Name '命中后清除未验证标记' -Code TaskTunnelUnverified
        [IO.File]::WriteAllText($lsLog, "[$recent] $timeout", $script:Utf8NoBom)
        Invoke-Diagnose
        Assert-HasCode -Name '代理有成功记录也必须保留后端 502 隧道超时' -Code BackendTunnelTimeout -Level Fail
        Assert-NoCode -Name '后端隧道超时不直接归因于直连' -Code BackendDirectDial
        Assert-NoCode -Name '后端隧道超时时不报健康' -Code BackendHealthy
        Assert-Equal -Name '有明确超时记录时退出码为 1' -Expected 1 -Actual $script:WorstExitCode
        Assert-True -Name '诊断结果不回显请求原文' -Condition (($script:Results | ConvertTo-Json -Depth 10) -notmatch 'example[.]test')
        Reset-State
        [void](Test-AppLogs -PatchLoaded $true -Product 'cli')
        Assert-NoCode -Name '独立 CLI 不读取桌面后端超时记录' -Code BackendTunnelTimeout
        [IO.File]::AppendAllText($toolLog, [Environment]::NewLine + "[$recent] [PID:19928][TID:2] $timeout", $script:Utf8NoBom)
        [void](Test-ProxyLogs $InstallDir)
        Assert-HasCode -Name '同一 PID 的隧道失败优先于成功记录' -Code TunnelFailed -Level Fail
        Assert-NoCode -Name '同一 PID 存在失败时不显示隧道通过' -Code TunnelEstablished
    } finally {
        $env:APPDATA = $savedAppData
        $script:WorstExitCode = 0
        $script:Results.Clear()
    }
}

Write-Host ""
Write-Host "== 用例 12: 安装目录发现参数校验 ==" -ForegroundColor White

Reset-State
# doctor.ps1 的参数变量在点源后就是本脚本的变量，测试里直接赋值即可影响函数内的读取。
$InstallDir = Join-Path $script:FixtureRoot "does-not-exist"
[void](Resolve-TargetDirs)
Assert-HasCode -Name "不存在的目录被判为参数错误" -Code "InstallDirInvalid" -Level "Fail"

Reset-State
$InstallDir = $fx7.Install
$targets = @(Resolve-TargetDirs)
Assert-Equal -Name "-InstallDir 指向合法目录时只体检该目录" -Expected 1 -Actual $targets.Count

Reset-State
$InstallDir = ""

Write-Host ""
Write-Host "== 用例 13: IDE 配套插件安装（仅 Antigravity IDE 目录） ==" -ForegroundColor White

# 桌面版 / CLI 目录：插件不适用，必须静默跳过（不产生任何 Extension* 条目）
Reset-State
$fx13 = New-Fixture
Install-IdeExtension -BaseDir $fx13.Install
Assert-True -Name "桌面版目录不尝试安装插件" -Condition (
    @(Get-Findings | Where-Object { $_.Code -like "Extension*" }).Count -eq 0)

# IDE 目录 + -SkipExtension：明确记录已跳过
Reset-State
$ide13 = Join-Path $script:FixtureRoot "install-ide-ext"
New-Item -ItemType Directory -Path $ide13 -Force | Out-Null
New-PeStub -Path (Join-Path $ide13 "Antigravity IDE.exe")
$SkipExtension = $true
Install-IdeExtension -BaseDir $ide13
$SkipExtension = $false
Assert-HasCode -Name "-SkipExtension 时记录跳过" -Code "ExtensionSkipped" -Level "Info"

# IDE 目录但缺少 bin\antigravity-ide.cmd：有 VSIX 时告警并给出手动安装指引；无 VSIX（未构建）时提示未找到
Reset-State
Install-IdeExtension -BaseDir $ide13
$extCodes = @(Get-Findings | Where-Object { $_.Code -like "Extension*" } | ForEach-Object { $_.Code })
Assert-True -Name "缺少 IDE 命令行时不会误报安装成功" -Condition (
    ($extCodes -contains "ExtensionCliMissing" -or $extCodes -contains "ExtensionVsixNotFound") -and
    -not ($extCodes -contains "ExtensionInstalled"))

# 回归：真实 IDE 2.6.0 命令行安装成功时也会向 stderr 输出告警；PS 5.1 + $ErrorActionPreference=Stop 下
# 曾把它当成终止错误，导致部署在插件安装处中断。模拟 stderr 告警 + 退出码，验证只按退出码判定
$bin13 = Join-Path $ide13 "bin"
New-Item -ItemType Directory -Path $bin13 -Force | Out-Null
$fakeCli13 = Join-Path $bin13 "antigravity-ide.cmd"
$fakeVsix13 = Join-Path $script:FixtureRoot "fake-extension.vsix"
Set-Content -LiteralPath $fakeVsix13 -Value "stub" -Encoding ASCII
function Find-ExtensionVsix { return $fakeVsix13 }

Reset-State
Set-Content -LiteralPath $fakeCli13 -Encoding ASCII -Value "@echo off`r`necho [createInstance] warning from IDE cli 1>&2`r`necho installed`r`nexit /b 0"
$threw13 = $false
try { Install-IdeExtension -BaseDir $ide13 } catch { $threw13 = $true }
Assert-True -Name "IDE 命令行输出 stderr 告警时不中断部署" -Condition (-not $threw13)
Assert-HasCode -Name "stderr 告警 + 退出码 0 判定为安装成功" -Code "ExtensionInstalled" -Level "Pass"

Reset-State
Set-Content -LiteralPath $fakeCli13 -Encoding ASCII -Value "@echo off`r`necho install failed 1>&2`r`nexit /b 3"
Install-IdeExtension -BaseDir $ide13
Assert-HasCode -Name "退出码非 0 判定为安装失败并告警" -Code "ExtensionInstallFailed" -Level "Warn"

Reset-State

Write-Host ""
Write-Host "== 用例 14: 代理协议探测与类型错配 ==" -ForegroundColor White

# 在独立 runspace 中起一个只会一种协议的本地假代理：socks5 只回 SOCKS5 问候；http 对任何请求都回 HTTP 502
function Start-FakeProxy {
    param([ValidateSet("socks5", "http")][string]$Kind)
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript({
        param($listener, $kind)
        while ($true) {
            try { $client = $listener.AcceptTcpClient() } catch { break }
            try {
                $stream = $client.GetStream()
                $stream.ReadTimeout = 3000
                $buffer = New-Object byte[] 512
                $read = $stream.Read($buffer, 0, $buffer.Length)
                if ($kind -eq "socks5") {
                    if ($read -gt 0 -and $buffer[0] -eq 5) { $stream.Write([byte[]](5, 0), 0, 2) }
                } else {
                    $resp = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 502 Bad Gateway`r`nContent-Length: 0`r`n`r`n")
                    $stream.Write($resp, 0, $resp.Length)
                }
                Start-Sleep -Milliseconds 50
            } catch { } finally { $client.Close() }
        }
    }).AddArgument($listener).AddArgument($Kind)
    [void]$ps.BeginInvoke()
    return [pscustomobject]@{ Port = $listener.LocalEndpoint.Port; Listener = $listener; Shell = $ps }
}

function Stop-FakeProxy {
    param($Fake)
    try { $Fake.Listener.Stop() } catch { }
    try { $Fake.Shell.Stop(); $Fake.Shell.Dispose() } catch { }
}

$fakeSocks = Start-FakeProxy -Kind "socks5"
$fakeHttp = Start-FakeProxy -Kind "http"
try {
    Assert-Equal -Name "仅 SOCKS5 的端口识别为 socks5" -Expected "socks5" -Actual (Test-ProxyProtocol -Port $fakeSocks.Port)
    Assert-Equal -Name "仅 HTTP 的端口识别为 http" -Expected "http" -Actual (Test-ProxyProtocol -Port $fakeHttp.Port)
    $closedListener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $closedListener.Start(); $closedPort = $closedListener.LocalEndpoint.Port; $closedListener.Stop()
    Assert-Equal -Name "未监听端口返回空" -Expected "" -Actual (Test-ProxyProtocol -Port $closedPort)

    # Diagnose：socks5 配到 HTTP 端口 → ProxyTypeMismatch（Fail）
    Reset-State
    $fx14 = New-Fixture
    $mismatch = [pscustomobject]@{
        proxy            = @{ type = "socks5"; host = "127.0.0.1"; port = $fakeHttp.Port }
        child_injection  = $true
        target_processes = @("Antigravity.exe", "language_server.exe")
    }
    [IO.File]::WriteAllText((Join-Path $fx14.Install "config.json"), ($mismatch | ConvertTo-Json -Depth 10))
    Test-ConfigContent -BaseDir $fx14.Install -Variant "ide" | Out-Null
    Assert-HasCode -Name "socks5 配到 HTTP 端口被判定为错误" -Code "ProxyTypeMismatch" -Level "Fail"

    # 类型正确（https 归一为 http）时不误报
    Reset-State
    $mismatch.proxy.type = "https"
    [IO.File]::WriteAllText((Join-Path $fx14.Install "config.json"), ($mismatch | ConvertTo-Json -Depth 10))
    Test-ConfigContent -BaseDir $fx14.Install -Variant "ide" | Out-Null
    Assert-NoCode -Name "https 按 http 处理，不误报类型错配" -Code "ProxyTypeMismatch"

    # Setup：未指定类型时按探测结果写入
    Reset-State
    Remove-Item -LiteralPath (Join-Path $fx14.Install "config.json") -Force
    $ProxyPort = $fakeHttp.Port
    $resolved = Resolve-ProxySettings $fx14.Install
    $ProxyPort = 0
    Assert-Equal -Name "Setup 对 HTTP 端口自动写入 http" -Expected "http" -Actual $resolved.Type
    Assert-HasCode -Name "记录协议探测结果" -Code "ProxyTypeDetected" -Level "Info"

    # Setup：显式类型与端口不符时告警（不擅自改写）
    Reset-State
    $ProxyPort = $fakeSocks.Port; $ProxyType = "http"
    $resolved = Resolve-ProxySettings $fx14.Install
    $ProxyPort = 0; $ProxyType = ""
    Assert-Equal -Name "显式指定的类型保持不变" -Expected "http" -Actual $resolved.Type
    Assert-HasCode -Name "显式类型与端口不符时告警" -Code "ProxyTypeMismatch" -Level "Warn"
} finally {
    Stop-FakeProxy $fakeSocks
    Stop-FakeProxy $fakeHttp
}

Write-Host ""
Write-Host "== 用例 14b: 免配置——候选来源 + 隧道验证 + 已有代理失效时自动修正 ==" -ForegroundColor White

# 会完成隧道握手的假代理：socks5 对问候回 05 00、对 CONNECT 回成功；http 对 CONNECT 回 200。
# dead：问候正常但 CONNECT 被拒（模拟“端口在听、协议对，但没有可用节点”的 Clash）
function Start-TunnelProxy {
    param([ValidateSet("socks5", "http", "dead")][string]$Kind)
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $ps = [PowerShell]::Create()
    [void]$ps.AddScript({
        param($listener, $kind)
        while ($true) {
            try { $client = $listener.AcceptTcpClient() } catch { break }
            try {
                $stream = $client.GetStream()
                $stream.ReadTimeout = 3000
                $buffer = New-Object byte[] 512
                $read = $stream.Read($buffer, 0, $buffer.Length)
                # http 类型只会 HTTP：收到 SOCKS5 问候也按 HTTP 回 502（与真实 HTTP 代理一致）
                if ($read -gt 0 -and $buffer[0] -eq 5 -and $kind -ne "http") {
                    $stream.Write([byte[]](5, 0), 0, 2)
                    $read = $stream.Read($buffer, 0, $buffer.Length)
                    if ($read -gt 0) {
                        $rep = if ($kind -eq "dead") { 5 } else { 0 }
                        $stream.Write([byte[]](5, $rep, 0, 1, 0, 0, 0, 0, 0, 0), 0, 10)
                    }
                } elseif ($read -gt 0) {
                    $text = [Text.Encoding]::ASCII.GetString($buffer, 0, $read)
                    $status = if ($kind -eq "http" -and $text.StartsWith("CONNECT www.gstatic.com:443")) { "200 Connection established" } else { "502 Bad Gateway" }
                    $resp = [Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $status`r`n`r`n")
                    $stream.Write($resp, 0, $resp.Length)
                }
                Start-Sleep -Milliseconds 50
            } catch { } finally { $client.Close() }
        }
    }).AddArgument($listener).AddArgument($Kind)
    [void]$ps.BeginInvoke()
    return [pscustomobject]@{ Port = $listener.LocalEndpoint.Port; Listener = $listener; Shell = $ps }
}

$tunSocks = Start-TunnelProxy -Kind "socks5"
$tunHttp = Start-TunnelProxy -Kind "http"
$tunDead = Start-TunnelProxy -Kind "dead"
$origCandidates = ${function:Get-ProxyCandidates}
try {
    Assert-True -Name "SOCKS5 隧道建立成功" -Condition (Test-ProxyTunnel -Port $tunSocks.Port -Type "socks5" -TimeoutMs 3000)
    Assert-True -Name "HTTP CONNECT 隧道建立成功" -Condition (Test-ProxyTunnel -Port $tunHttp.Port -Type "http" -TimeoutMs 3000)
    Assert-True -Name "端口在听但 CONNECT 被拒：判为不可用" -Condition (-not (Test-ProxyTunnel -Port $tunDead.Port -Type "socks5" -TimeoutMs 3000))
    Assert-True -Name "HTTP 代理回 502：判为不可用" -Condition (-not (Test-ProxyTunnel -Port $tunDead.Port -Type "http" -TimeoutMs 3000))

    $ep = ConvertTo-ProxyEndpoint "socks5://u:p@127.0.0.1:7891" "env"
    Assert-Equal -Name "代理地址解析：端口" -Expected 7891 -Actual $ep.Port
    Assert-Equal -Name "代理地址解析：协议提示" -Expected "socks5" -Actual $ep.Hint
    Assert-True -Name "非法地址返回空" -Condition ($null -eq (ConvertTo-ProxyEndpoint "not a proxy" "env"))

    # 按候选顺序取第一个真正可用的：dead 排在前面也要跳过
    $cands = @(
        [pscustomobject]@{ Host = "127.0.0.1"; Port = $tunDead.Port; Hint = ""; Source = "config"; Username = ""; Password = "" },
        [pscustomobject]@{ Host = "127.0.0.1"; Port = $tunHttp.Port; Hint = ""; Source = "port"; Username = ""; Password = "" }
    )
    $found = Find-WorkingProxy -Candidates $cands -TimeoutMs 3000
    Assert-Equal -Name "跳过没有节点的端口，选中可用的 HTTP 代理" -Expected $tunHttp.Port -Actual $found.Port
    Assert-Equal -Name "可用代理的协议为 http" -Expected "http" -Actual $found.Type

    # Resolve-ProxySettings：已有配置指向 dead 端口 → 自动找到可用代理，并标记“已有配置不可用”
    Reset-State
    $fx14b = New-Fixture
    $cfg14b = [pscustomobject]@{
        log_level        = "debug"
        proxy            = @{ type = "socks5"; host = "127.0.0.1"; port = $tunDead.Port; username = "olduser"; password = "oldpass" }
        child_injection  = $true
        target_processes = @("Antigravity.exe", "language_server.exe")
    }
    $cfgPath = Join-Path $fx14b.Install "config.json"
    [IO.File]::WriteAllText($cfgPath, ($cfg14b | ConvertTo-Json -Depth 10))
    # 候选来源换成固定列表（不依赖本机系统代理 / 环境变量 / 常用端口）
    Set-Item -Path function:Get-ProxyCandidates -Value {
        param($ExistingProxy)
        return , @(
            [pscustomobject]@{ Host = "127.0.0.1"; Port = [int]$ExistingProxy.port; Hint = "socks5"; Source = "config"; Username = ""; Password = "" },
            [pscustomobject]@{ Host = "127.0.0.1"; Port = $tunSocks.Port; Hint = ""; Source = "port"; Username = ""; Password = "" }
        )
    }
    $resolved = Resolve-ProxySettings $fx14b.Install
    Assert-True -Name "自动探测结果已验证" -Condition ($resolved.Verified -eq $true)
    Assert-Equal -Name "已有配置的代理判为不可用" -Expected $false -Actual $resolved.ExistingWorks
    Assert-Equal -Name "选中可用的 SOCKS5 端口" -Expected $tunSocks.Port -Actual $resolved.Port
    Assert-Equal -Name "协议为 socks5" -Expected "socks5" -Actual $resolved.Type
    Assert-HasCode -Name "记录自动探测结果" -Code "ProxyAutoDetected" -Level "Info"

    # 只改 proxy 三要素：其它字段保留；换了端点不带旧账密；生成备份
    $backup = Update-ConfigProxy -Path $cfgPath -Proxy $resolved
    $after = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
    Assert-True -Name "生成备份文件" -Condition ($backup -and (Test-Path -LiteralPath $backup))
    # 备份放在安装目录之外（安装目录会被应用更新重建），安装目录里不留 .bak-* 与临时文件
    Assert-True -Name "备份在 config-backups 目录" -Condition ((Split-Path -Parent $backup) -eq $script:ConfigBackupDir)
    Assert-Equal -Name "安装目录无备份与临时文件" -Expected 0 -Actual @(Get-ChildItem -LiteralPath $fx14b.Install -File | Where-Object { $_.Name -match '\.bak-|\.tmp$' }).Count
    Assert-Equal -Name "备份里是旧端口" -Expected $tunDead.Port -Actual ([int]((Get-Content -LiteralPath $backup -Raw | ConvertFrom-Json).proxy.port))
    Assert-Equal -Name "新端口已写入" -Expected $tunSocks.Port -Actual ([int]$after.proxy.port)
    Assert-Equal -Name "其它设置保持不变" -Expected "debug" -Actual ([string]$after.log_level)
    Assert-True -Name "换了端点不保留旧账密" -Condition (-not ($after.proxy.PSObject.Properties.Name -contains "username"))

    # 已有配置本身可用：判为可用（Setup 不会改动它）
    Reset-State
    $cfg14b.proxy = @{ type = "socks5"; host = "127.0.0.1"; port = $tunSocks.Port }
    [IO.File]::WriteAllText($cfgPath, ($cfg14b | ConvertTo-Json -Depth 10))
    $resolved = Resolve-ProxySettings $fx14b.Install
    Assert-Equal -Name "已有配置可用时 ExistingWorks 为真" -Expected $true -Actual $resolved.ExistingWorks
    Assert-Equal -Name "来源为已有配置" -Expected "config" -Actual $resolved.Source

    # 端点通但协议写错（socks5 配到 HTTP 端口，最常见的错配）：判为不可用，只把 type 改成 http，同一端点保留账密
    Reset-State
    $cfg14b.proxy = @{ type = "socks5"; host = "127.0.0.1"; port = $tunHttp.Port; username = "keepuser"; password = "keeppass" }
    [IO.File]::WriteAllText($cfgPath, ($cfg14b | ConvertTo-Json -Depth 10))
    $resolved = Resolve-ProxySettings $fx14b.Install
    Assert-Equal -Name "协议写错时 ExistingWorks 为假" -Expected $false -Actual $resolved.ExistingWorks
    Assert-Equal -Name "协议写错时选中同一端点" -Expected $tunHttp.Port -Actual $resolved.Port
    Assert-Equal -Name "协议写错时改为 http" -Expected "http" -Actual $resolved.Type
    $null = Update-ConfigProxy -Path $cfgPath -Proxy $resolved
    $after = Get-Content -LiteralPath $cfgPath -Raw | ConvertFrom-Json
    Assert-Equal -Name "修正后文件里的协议为 http" -Expected "http" -Actual ([string]$after.proxy.type)
    Assert-Equal -Name "同一端点保留账号" -Expected "keepuser" -Actual ([string]$after.proxy.username)

    # 关闭自动探测：回到旧逻辑（不做隧道验证）
    Reset-State
    $script:ProxyAutoDetect = $false
    $resolved = Resolve-ProxySettings $fx14b.Install
    Assert-True -Name "关闭自动探测时不标记已验证" -Condition ($resolved.Verified -eq $false)
} finally {
    $script:ProxyAutoDetect = $true
    Set-Item -Path function:Get-ProxyCandidates -Value $origCandidates
    Stop-FakeProxy $tunSocks
    Stop-FakeProxy $tunHttp
    Stop-FakeProxy $tunDead
}

Write-Host ""

Write-Host "== 用例 15: Antigravity IDE 配置缺少 agy.exe ==" -ForegroundColor White

Reset-State
$ide15 = Join-Path $script:FixtureRoot "install-ide-agy"
New-Item -ItemType Directory -Path $ide15 -Force | Out-Null
New-PeStub -Path (Join-Path $ide15 "Antigravity IDE.exe")
$noAgy = [pscustomobject]@{
    proxy                = @{ type = "socks5"; host = "127.0.0.1"; port = 1 }
    child_injection      = $true
    child_injection_mode = "filtered"
    target_processes     = @("Antigravity IDE.exe", "language_server.exe", "node.exe")
}
[IO.File]::WriteAllText((Join-Path $ide15 "config.json"), ($noAgy | ConvertTo-Json -Depth 10))
Test-ConfigContent -BaseDir $ide15 -Variant "ide" | Out-Null
Assert-HasCode -Name "IDE 配置缺少 agy.exe 被判定为错误" -Code "TargetProcessesMissingAgy" -Level "Fail"

Reset-State
$noAgy.target_processes = @("agy.exe", "Antigravity IDE.exe", "language_server.exe", "node.exe")
[IO.File]::WriteAllText((Join-Path $ide15 "config.json"), ($noAgy | ConvertTo-Json -Depth 10))
Test-ConfigContent -BaseDir $ide15 -Variant "ide" | Out-Null
Assert-NoCode -Name "包含 agy.exe 时不报错" -Code "TargetProcessesMissingAgy"

Reset-State
Test-ConfigContent -BaseDir $fx.Install -Variant "ide" | Out-Null
Assert-NoCode -Name "桌面版目录不检查 agy.exe" -Code "TargetProcessesMissingAgy"

Reset-State

# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== 用例 16: 产品识别与配套插件状态（IDE 插件 / 桌面插件 / 客户端钩子） ==" -ForegroundColor White

# 用临时目录充当用户目录，避免读到本机真实安装的插件
$realProfile = $env:USERPROFILE
$home16 = Join-Path $script:FixtureRoot "home16"
New-Item -ItemType Directory -Path $home16 -Force | Out-Null
$env:USERPROFILE = $home16
try {
    $desk16 = Join-Path $script:FixtureRoot "install-desktop16"
    $ide16 = Join-Path $script:FixtureRoot "install-ide16"
    $cli16 = Join-Path $script:FixtureRoot "install-cli16"
    foreach ($d in @($desk16, $ide16, $cli16)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    New-PeStub -Path (Join-Path $desk16 "Antigravity.exe")
    New-PeStub -Path (Join-Path $ide16 "Antigravity IDE.exe")
    New-PeStub -Path (Join-Path $cli16 "agy.exe")
    Assert-Equal -Name "Antigravity.exe 识别为客户端" -Expected "desktop" -Actual (Get-ProductOfDir $desk16)
    Assert-Equal -Name "Antigravity IDE.exe 识别为 IDE" -Expected "ide" -Actual (Get-ProductOfDir $ide16)
    Assert-Equal -Name "agy.exe 识别为 CLI" -Expected "cli" -Actual (Get-ProductOfDir $cli16)
    Assert-Equal -Name "客户端仍使用 ide 补丁包" -Expected "ide" -Actual (Get-VariantOfDir $desk16)

    # 客户端：没有桌面插件、入口未改写
    Reset-State
    Test-CompanionPlugins -BaseDir $desk16
    Assert-HasCode -Name "缺少桌面插件时告警" -Code "DesktopPluginMissing" -Level "Warn"
    Assert-HasCode -Name "入口未改写时提示" -Code "ClientHookNotApplied" -Level "Info"
    Assert-HasCode -Name "非默认安装目录时提示摘要不可用" -Code "ClientDirNonDefault" -Level "Warn"

    # 桌面插件文件不完整
    $plug16 = Join-Path $home16 ".gemini\config\plugins\antigravity-proxy-monitor"
    New-Item -ItemType Directory -Path $plug16 -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $plug16 "plugin.json"), '{"name":"antigravity-proxy-monitor","version":"9.9.9"}')
    Reset-State
    Test-CompanionPlugins -BaseDir $desk16
    Assert-HasCode -Name "桌面插件缺少关键文件时判为不完整" -Code "DesktopPluginPartial" -Level "Warn"

    # 桌面插件完整 + 入口已改写（asar 方式）
    foreach ($f in @("mcp_config.json", "server.js", "media\summary-page.js", "shared\summary-core.js")) {
        $fp = Join-Path $plug16 $f
        New-Item -ItemType Directory -Path (Split-Path -Parent $fp) -Force | Out-Null
        [IO.File]::WriteAllText($fp, "x")
    }
    New-Item -ItemType Directory -Path (Join-Path $desk16 "resources") -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $desk16 "resources\agp-m.cjs"), "x")
    [IO.File]::WriteAllText((Join-Path $desk16 "resources\agp-client-hook.cjs"), "x")
    Reset-State
    Test-CompanionPlugins -BaseDir $desk16
    Assert-HasCode -Name "桌面插件完整时判为已安装" -Code "DesktopPluginInstalled" -Level "Pass"
    Assert-HasCode -Name "入口已改写时通过" -Code "ClientHookApplied" -Level "Pass"
    Assert-Equal -Name "读取桌面插件版本" -Expected "9.9.9" -Actual (Get-DesktopPluginState).Version

    # IDE 插件：extensions.json 登记且目录存在 → 已安装；.obsolete 标记待删 → 未安装
    Reset-State
    Test-CompanionPlugins -BaseDir $ide16
    Assert-HasCode -Name "IDE 未装插件时告警" -Code "IdeExtensionMissing" -Level "Warn"
    $ext16 = Join-Path $home16 ".antigravity-ide\extensions"
    $extDir16 = Join-Path $ext16 "yuaotian.antigravity-proxy-3.0.0"
    New-Item -ItemType Directory -Path $extDir16 -Force | Out-Null
    $entry = @(@{ identifier = @{ id = "yuaotian.antigravity-proxy" }; version = "3.0.0"; location = @{ fsPath = $extDir16 } })
    [IO.File]::WriteAllText((Join-Path $ext16 "extensions.json"), (ConvertTo-Json -InputObject $entry -Depth 5))
    Reset-State
    Test-CompanionPlugins -BaseDir $ide16
    Assert-HasCode -Name "IDE 插件登记且目录存在时判为已安装" -Code "IdeExtensionInstalled" -Level "Pass"
    Assert-Equal -Name "读取 IDE 插件版本" -Expected "3.0.0" -Actual (Get-IdeExtensionState -BaseDir $ide16).Version
    [IO.File]::WriteAllText((Join-Path $ext16 ".obsolete"), '{"yuaotian.antigravity-proxy-3.0.0":true}')
    Assert-True -Name ".obsolete 标记的版本不算已安装" -Condition (-not (Get-IdeExtensionState -BaseDir $ide16).Installed)

    # CLI 没有配套插件：不产生任何插件条目
    Reset-State
    Test-CompanionPlugins -BaseDir $cli16
    Assert-True -Name "CLI 不检查配套插件" -Condition (@(Get-Findings).Count -eq 0)

    # 版本比较：只在发布包更新时才提示升级，避免降级
    Assert-Equal -Name "新版本比较为 1" -Expected 1 -Actual (Compare-SemVer "2.6.11" "2.6.8")
    Assert-Equal -Name "旧版本比较为 -1" -Expected -1 -Actual (Compare-SemVer "2.6.8" "2.6.11")
    Assert-Equal -Name "无法解析时为 0" -Expected 0 -Actual (Compare-SemVer "" "2.6.8")
} finally {
    $env:USERPROFILE = $realProfile
}
Reset-State

# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== 用例 16b: Lite 精简包跳过配套插件检查（包根目录带 README-LITE.md） ==" -ForegroundColor White

# 标记目录指向夹具：Test-CompanionPlugins 优先读 $script:LiteMarkerDir，避免在仓库 scripts 目录下造文件
$realProfile16b = $env:USERPROFILE
$home16b = Join-Path $script:FixtureRoot "home16b"
New-Item -ItemType Directory -Path $home16b -Force | Out-Null
$env:USERPROFILE = $home16b
try {
    $mark16b = Join-Path $script:FixtureRoot "lite-marker16b"
    $ide16b = Join-Path $script:FixtureRoot "install-ide16b"
    $desk16b = Join-Path $script:FixtureRoot "install-desktop16b"
    foreach ($d in @($mark16b, $ide16b, $desk16b)) { New-Item -ItemType Directory -Path $d -Force | Out-Null }
    New-PeStub -Path (Join-Path $ide16b "Antigravity IDE.exe")
    New-PeStub -Path (Join-Path $desk16b "Antigravity.exe")
    $script:LiteMarkerDir = $mark16b

    # 没有 README-LITE.md：行为与完整版一致
    Reset-State
    Test-CompanionPlugins -BaseDir $ide16b
    Assert-HasCode -Name "无 Lite 标记时 IDE 未装插件仍告警" -Code "IdeExtensionMissing" -Level "Warn"
    Assert-NoCode -Name "无 Lite 标记时不出现 LitePackage" -Code "LitePackage"

    # 有 README-LITE.md：只记录一条 Info，不再报插件与入口相关的告警
    [IO.File]::WriteAllText((Join-Path $mark16b "README-LITE.md"), "lite")
    Reset-State
    Test-CompanionPlugins -BaseDir $ide16b
    Assert-HasCode -Name "Lite 包（IDE）记录 LitePackage" -Code "LitePackage" -Level "Info"
    Assert-NoCode -Name "Lite 包不报 IDE 缺插件" -Code "IdeExtensionMissing"

    Reset-State
    Test-CompanionPlugins -BaseDir $desk16b
    Assert-HasCode -Name "Lite 包（桌面版）记录 LitePackage" -Code "LitePackage" -Level "Info"
    Assert-NoCode -Name "Lite 包不报缺少桌面插件" -Code "DesktopPluginMissing"
    Assert-NoCode -Name "Lite 包不报客户端入口未改写" -Code "ClientHookNotApplied"
    Assert-NoCode -Name "Lite 包不报客户端目录非默认" -Code "ClientDirNonDefault"
} finally {
    $script:LiteMarkerDir = $null
    $env:USERPROFILE = $realProfile16b
}
Reset-State

# ---------------------------------------------------------------------------
Write-Host ""
Write-Host "== 用例 17: 原子写入、配置备份上限与 DLL 改名换入 ==" -ForegroundColor White
$fx17 = New-Fixture
$json17 = Join-Path $fx17.Install "config.json"
Write-JsonFile -Path $json17 -Object @{ a = 1 }
Write-JsonFile -Path $json17 -Object @{ a = 2 }
Assert-Equal -Name "覆盖写入生效" -Expected 2 -Actual ((Get-Content -LiteralPath $json17 -Raw | ConvertFrom-Json).a)
# 目标只读时替换失败：原文件内容不变、不留临时文件
(Get-Item -LiteralPath $json17).IsReadOnly = $true
$threw = $false
try { Write-JsonFile -Path $json17 -Object @{ a = 3 } } catch { $threw = $true }
(Get-Item -LiteralPath $json17).IsReadOnly = $false
Assert-True -Name "写入失败时抛错" -Condition $threw
Assert-Equal -Name "写入失败时原文件不变" -Expected 2 -Actual ((Get-Content -LiteralPath $json17 -Raw | ConvertFrom-Json).a)
Assert-Equal -Name "写入失败不留临时文件" -Expected 0 -Actual @(Get-ChildItem -LiteralPath $fx17.Install -Filter "*.tmp").Count

# 配置备份最多 10 份（只清理本工具生成的备份）
New-Item -ItemType Directory -Path $script:ConfigBackupDir -Force | Out-Null
1..12 | ForEach-Object { Set-Content -LiteralPath (Join-Path $script:ConfigBackupDir ("old-config-20200101000000{0:d3}.json" -f $_)) -Value "{}" }
Set-Content -LiteralPath (Join-Path $script:ConfigBackupDir "mine.json") -Value "{}"
Set-Content -LiteralPath $json17 -Value '{"proxy":{"type":"socks5","host":"127.0.0.1","port":1}}'
$null = Update-ConfigProxy -Path $json17 -Proxy ([pscustomobject]@{ Type = "http"; Host = "127.0.0.1"; Port = 2 })
$baks = @(Get-ChildItem -LiteralPath $script:ConfigBackupDir -File | Where-Object { $_.Name -match '-config-\d{17}\.json$' })
Assert-Equal -Name "配置备份最多保留 10 份" -Expected 10 -Actual $baks.Count
Assert-True -Name "最新一份备份保留" -Condition (@($baks | Where-Object { $_.Name -like ("{0}-config-*" -f (Split-Path -Leaf $fx17.Install)) }).Count -eq 1)
Assert-True -Name "非本工具命名的文件不碰" -Condition (Test-Path -LiteralPath (Join-Path $script:ConfigBackupDir "mine.json"))

# DLL 改名换入：内容相同不动；不同则旧文件改名保留、新文件换入；旧文件最多 3 份
$dll17 = Join-Path $fx17.Install "version.dll"
New-PeStub -Path $dll17 -Arch "x86"
$before = Get-FileSha256 $dll17
[void](Copy-PatchFile -SrcDir $fx17.Source -BaseDir $fx17.Install -FileName "version.dll")
Assert-Equal -Name "换入后与母本一致" -Expected (Get-FileSha256 (Join-Path $fx17.Source "version.dll")) -Actual (Get-FileSha256 $dll17)
$olds = @(Get-ChildItem -LiteralPath $fx17.Install -Filter "version.dll.agp-old-*")
Assert-Equal -Name "旧 DLL 改名保留一份" -Expected 1 -Actual $olds.Count
Assert-Equal -Name "改名保留的是旧内容" -Expected $before -Actual (Get-FileSha256 $olds[0].FullName)
[void](Copy-PatchFile -SrcDir $fx17.Source -BaseDir $fx17.Install -FileName "version.dll")
Assert-Equal -Name "内容相同时不再改名" -Expected 1 -Actual @(Get-ChildItem -LiteralPath $fx17.Install -Filter "version.dll.agp-old-*").Count
foreach ($s in @("20200101000001", "20200101000002", "20200101000003")) { Set-Content -LiteralPath (Join-Path $fx17.Install "version.dll.agp-old-$s") -Value "x" }
New-PeStub -Path $dll17 -Arch "x86"
[void](Copy-PatchFile -SrcDir $fx17.Source -BaseDir $fx17.Install -FileName "version.dll")
Assert-Equal -Name "旧 DLL 最多保留 3 份" -Expected 3 -Actual @(Get-ChildItem -LiteralPath $fx17.Install -Filter "version.dll.agp-old-*").Count

# 真实场景：目标 DLL 正被本进程加载（只能改名、不能覆盖），改名换入仍然成功
$sysDll = Join-Path $env:SystemRoot "System32\version.dll"
if (Test-Path -LiteralPath $sysDll) {
    $loadDir = Join-Path $script:FixtureRoot ("loaded-" + [guid]::NewGuid().ToString('N').Substring(0, 6))
    $srcDir17 = Join-Path $script:FixtureRoot ("loadsrc-" + [guid]::NewGuid().ToString('N').Substring(0, 6))
    New-Item -ItemType Directory -Path $loadDir, $srcDir17 -Force | Out-Null
    Copy-Item -LiteralPath $sysDll -Destination (Join-Path $loadDir "agp-loaded.dll")
    Copy-Item -LiteralPath (Join-Path $fx17.Source "version.dll") -Destination (Join-Path $srcDir17 "agp-loaded.dll")
    if (-not ("AgpTest.Native" -as [type])) {
        Add-Type -Namespace AgpTest -Name Native -MemberDefinition '[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern IntPtr LoadLibraryW(string path); [DllImport("kernel32.dll")] public static extern bool FreeLibrary(IntPtr h);'
    }
    $h = [AgpTest.Native]::LoadLibraryW((Join-Path $loadDir "agp-loaded.dll"))
    try {
        Assert-True -Name "测试 DLL 已加载" -Condition ($h -ne [IntPtr]::Zero)
        $direct = $false
        try { Copy-Item -LiteralPath (Join-Path $srcDir17 "agp-loaded.dll") -Destination (Join-Path $loadDir "agp-loaded.dll") -Force -ErrorAction Stop; $direct = $true } catch { }
        Assert-True -Name "已加载的 DLL 不能直接覆盖（前提成立）" -Condition (-not $direct)
        $swapOk = $true
        try { [void](Copy-PatchFile -SrcDir $srcDir17 -BaseDir $loadDir -FileName "agp-loaded.dll") } catch { $swapOk = $false }
        Assert-True -Name "已加载的 DLL 可改名换入" -Condition $swapOk
        Assert-Equal -Name "换入后是新内容" -Expected (Get-FileSha256 (Join-Path $srcDir17 "agp-loaded.dll")) -Actual (Get-FileSha256 (Join-Path $loadDir "agp-loaded.dll"))
    } finally {
        if ($h -ne [IntPtr]::Zero) { [void][AgpTest.Native]::FreeLibrary($h) }
    }
}
Reset-State

# ---------------------------------------------------------------------------
if (-not $KeepFixtures) {
    Remove-Item -LiteralPath $script:FixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
} else {
    Write-Host ("测试夹具保留在: {0}" -f $script:FixtureRoot) -ForegroundColor Yellow
}

Write-Host ""
Write-Host ("测试完成: 通过 {0}，失败 {1}" -f $script:PassCount, $script:FailCount) -ForegroundColor $(if ($script:FailCount -eq 0) { "Green" } else { "Red" })
if ($script:FailCount -gt 0) {
    Write-Host "失败明细:" -ForegroundColor Red
    foreach ($item in $script:Failures) { Write-Host ("  - " + $item) -ForegroundColor Red }
    exit 1
}
exit 0
