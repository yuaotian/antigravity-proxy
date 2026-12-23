[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('x64', 'x86')]
    [string]$Arch,
    [string]$OutputDir = (Join-Path $PSScriptRoot '..\output')
)

$ErrorActionPreference = 'Stop'
# 复用 doctor 的独立 PE 检查，只读取交付目录，不加载 DLL 或启动安装流程。
. (Join-Path $PSScriptRoot 'doctor.ps1') -NoRun
$root = (Resolve-Path -LiteralPath $OutputDir).ProviderPath
foreach ($file in 'ide\version.dll', 'cli\antigravity_proxy.dll', 'cli\dbghelp.dll', 'cli\agy-acp-proxy.exe') {
    $actual = Get-PeArchitecture (Join-Path $root $file)
    if ($actual -ne $Arch) { throw "$($file)：预期 $Arch，实际 $actual" }
}

foreach ($file in 'ide\config.json', 'cli\config.json') {
    $config = Get-Content -LiteralPath (Join-Path $root $file) -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($config._build.arch -ne $Arch) { throw "$($file)：_build.arch 与预期 $Arch 不符" }
}
Write-Host "[通过] $root ：4 个 PE 和 2 份配置均为 $Arch"
