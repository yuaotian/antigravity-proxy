#pragma once

// 客户端更新恢复器脚本（Windows PowerShell 5.1 兼容）。由 ClientUpdateGuard 写到 %LOCALAPPDATA%\antigravity-proxy\client-guard\
// （UTF-8 带 BOM，5.1 才能正确读中文），在识别到更新安装器后启动，与安装器并行运行。
// 单测 resources/ide-extension/test/clientUpdateRestore.test.js 会从本文件提取脚本、在临时目录里实际运行。

namespace ClientUpdateGuard {

// 注意：MSVC 单个字符串字面量上限约 16 KB，本脚本须保持在此以内
inline const char* RestoreScript() {
    return R"AGPPS(# Antigravity Proxy：客户端更新恢复器（由 version.dll 在识别到更新安装器后启动）
# 安装器会先把旧版本文件移走、再解压新版本，version.dll 与 config.json 因此被清掉。
# 这里等新版本主程序落地（主程序先消失再出现，或修改时间变化）后立即放回暂存副本；安装期间持续检查，被删就再放回；
# 安装器退出后再兜底检查一次。只在文件缺失时写入、绝不覆盖已有文件；不干预安装器，任何失败只记日志。
param(
  [int]$InstallerPid,
  [string]$InstallerName,
  [string]$GuardDir,
  [string]$InstallDir,
  [string]$Exe,
  [switch]$ForceRun
)
$ErrorActionPreference = 'Stop'
$logDir = Join-Path (Split-Path -Parent $GuardDir) 'logs'
$logFile = Join-Path $logDir 'client-update-restore.log'
$utf8 = New-Object System.Text.UTF8Encoding $false
$errors = @{}

function Write-Log([string]$msg) {
  try {
    if (-not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Path $logDir -Force | Out-Null }
    if ((Test-Path -LiteralPath $logFile) -and (Get-Item -LiteralPath $logFile).Length -gt 65536) { Remove-Item -LiteralPath $logFile -Force }
    $line = '{0} [恢复器 {1}] {2}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss.fff'), $PID, $msg
    [System.IO.File]::AppendAllText($logFile, $line + "`r`n", $utf8)
  } catch { }
}

# 安装器是否还在运行：优先看启动时拿到的进程对象（避免 PID 被复用）；经 elevate.exe 代启时再按映像名找提权后的安装器
function Test-InstallerAlive {
  if ($script:proc) {
    try { if (-not $script:proc.HasExited) { return $true } } catch { if (Get-Process -Id $InstallerPid -ErrorAction SilentlyContinue) { return $true } }
  }
  if ($InstallerName -and (Get-Process -Name $InstallerName -ErrorAction SilentlyContinue)) { return $true }
  return $false
}

# 主程序修改时间（不存在返回 $null）
function Get-ExeStamp {
  try { if (Test-Path -LiteralPath $Exe -PathType Leaf) { return (Get-Item -LiteralPath $Exe).LastWriteTimeUtc.Ticks } } catch { }
  return $null
}

# 目标缺失才恢复：先复制成同目录临时文件再改名，客户端不会读到写了一半的文件；改名不带 -Force，目标已存在时放弃
function Restore-File([string]$src, [string]$dst) {
  if (-not (Test-Path -LiteralPath $src -PathType Leaf) -or (Test-Path -LiteralPath $dst)) { return }
  $name = Split-Path -Leaf $dst
  $tmp = $dst + '.agp-restore'
  try {
    Copy-Item -LiteralPath $src -Destination $tmp -Force
    Move-Item -LiteralPath $tmp -Destination $dst
    Write-Log ('已恢复 ' + $name)
  } catch {
    Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
    $errors[$name] = 1 + [int]$errors[$name]
    # 同一文件只记前 3 次失败，避免权限不足时每 200 ms 刷一条
    if ($errors[$name] -le 3) { Write-Log ('恢复 ' + $name + ' 失败：' + $_.Exception.Message) }
  }
}

function Restore-All {
  Restore-File (Join-Path $GuardDir 'version.dll') (Join-Path $InstallDir 'version.dll')
  Restore-File (Join-Path $GuardDir 'config.json') (Join-Path $InstallDir 'config.json')
}

Write-Log ('启动：安装器 PID {0}（{1}），安装目录 {2}，ForceRun={3}' -f $InstallerPid, $InstallerName, $InstallDir, [bool]$ForceRun)
$script:proc = $null
try { $script:proc = Get-Process -Id $InstallerPid -ErrorAction Stop } catch { }
$startStamp = Get-ExeStamp
$seenGone = $false
$deadline = (Get-Date).AddMinutes(15)
while ((Get-Date) -lt $deadline -and (Test-InstallerAlive)) {
  $stamp = Get-ExeStamp
  if ($null -eq $stamp) {
    if (-not $seenGone) { Write-Log '旧版本文件已移走，等待新版本落地' }
    $seenGone = $true
  } elseif ($seenGone -or $stamp -ne $startStamp) {
    # 新版本主程序已落地：旧文件清理阶段已结束，此时放回不会干扰安装器的移走 / 删除
    Restore-All
  }
  Start-Sleep -Milliseconds 200
}
if ((Get-Date) -ge $deadline) { Write-Log '等待安装器超过 15 分钟，停止等待' } else { Write-Log '安装器已退出，最后检查一次' }
if ($null -ne (Get-ExeStamp)) { Restore-All }

# 安装器带 --force-run 时本应拉起客户端；等最多 15 秒，没看到客户端进程才经资源管理器代为启动（使用资源管理器的环境，不继承本进程环境）
if ($ForceRun) {
  $base = [System.IO.Path]::GetFileNameWithoutExtension($Exe)
  $running = $false
  for ($i = 0; $i -lt 75 -and -not $running; $i++) {
    $running = [bool](Get-Process -Name $base -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe })
    if (-not $running) { Start-Sleep -Milliseconds 200 }
  }
  if ($running) { Write-Log '客户端已由安装器启动' }
  elseif (Test-Path -LiteralPath $Exe -PathType Leaf) {
    try {
      Start-Process -FilePath (Join-Path $env:SystemRoot 'explorer.exe') -ArgumentList ('"' + $Exe + '"')
      Write-Log '安装器没有启动客户端，已代为启动'
    } catch { Write-Log ('代为启动客户端失败：' + $_.Exception.Message) }
  } else { Write-Log '客户端主程序不存在，不启动' }
}
Write-Log '结束'
)AGPPS";
}

}  // namespace ClientUpdateGuard
