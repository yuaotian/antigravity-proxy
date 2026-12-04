# Lite 精简版发布打包（#195）：只打包代理核心，不含 IDE 插件 VSIX 与桌面插件。
# 与 package-release.ps1 分开维护，避免影响完整版的发布路径；
# 产物命名：antigravity-proxy-<tag>-ide-lite-win-<arch>.zip / antigravity-proxy-<tag>-cli-lite-win-<arch>.zip。
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Version,
    [ValidateSet("x64", "x86")]
    [string]$Arch = "x64",
    [string]$OutputDir = "",
    [Parameter(Mandatory = $true)]
    [string]$DestinationDir
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
    $OutputDir = Join-Path $Root "output-lite"
}

$normalizedVersion = $Version.Trim()
if ($normalizedVersion.StartsWith("v", [System.StringComparison]::OrdinalIgnoreCase)) {
    $normalizedVersion = $normalizedVersion.Substring(1)
}
if ($normalizedVersion -notmatch '^\d+\.\d+(?:\.\d+)?$') {
    throw "发布版本格式错误: $Version（应为 1.2 或 1.2.3）"
}
$tag = "v$normalizedVersion"

$requiredFiles = @(
    "ide\version.dll",
    "ide\config.json",
    "cli\dbghelp.dll",
    "cli\antigravity_proxy.dll",
    "cli\agy-acp-proxy.exe",
    "cli\config.json",
    "config-web.html",
    "使用说明.md",
    # Lite 说明（来自 docs/lite-build.md）：与完整版的差异、使用方法与选择建议
    "README-LITE.md"
)
foreach ($relativePath in $requiredFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $OutputDir $relativePath) -PathType Leaf)) {
        throw "Lite 发布目录缺少必需文件: $relativePath"
    }
}

# 一键部署 / 体检脚本随包发布，母本必须留在安装目录之外
$doctorScriptDir = Join-Path $Root "scripts"
$doctorFiles = @("doctor.ps1", "doctor.bat")
foreach ($doctorFile in $doctorFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $doctorScriptDir $doctorFile) -PathType Leaf)) {
        throw "Lite 发布包缺少随包脚本: scripts\$doctorFile"
    }
}

# Lite 不得带插件，也不得出现跨产品 DLL（IDE 与 CLI 目录不能混放）
$forbiddenFiles = @(
    "ide\antigravity-proxy.vsix",
    "ide\dbghelp.dll",
    "ide\antigravity_proxy.dll",
    "cli\version.dll",
    "version.dll",
    "dbghelp.dll",
    "antigravity_proxy.dll"
)
foreach ($relativePath in $forbiddenFiles) {
    if (Test-Path -LiteralPath (Join-Path $OutputDir $relativePath) -PathType Leaf) {
        throw "Lite 发布目录出现不应存在的文件: $relativePath"
    }
}

New-Item -ItemType Directory -Path $DestinationDir -Force | Out-Null
$stagingRoot = Join-Path $DestinationDir ".package-lite-$Arch-$([guid]::NewGuid().ToString('N'))"
$ideZip = Join-Path $DestinationDir "antigravity-proxy-$tag-ide-lite-win-$Arch.zip"
$cliZip = Join-Path $DestinationDir "antigravity-proxy-$tag-cli-lite-win-$Arch.zip"

try {
    foreach ($product in @("ide", "cli")) {
        $productStage = Join-Path $stagingRoot "$product-package"
        New-Item -ItemType Directory -Path $productStage -Force | Out-Null
        Copy-Item -LiteralPath (Join-Path $OutputDir $product) -Destination (Join-Path $productStage $product) -Recurse -Force
        foreach ($rootFile in @("config-web.html", "使用说明.md", "README-LITE.md")) {
            Copy-Item -LiteralPath (Join-Path $OutputDir $rootFile) -Destination $productStage -Force
        }
        # 配置向导 / 启动器套件（与完整版相同）
        if (Test-Path -LiteralPath (Join-Path $OutputDir "launcher")) {
            Copy-Item -LiteralPath (Join-Path $OutputDir "launcher") -Destination (Join-Path $productStage "launcher") -Recurse -Force
        }
        foreach ($entryFile in @("setup.bat", "setup.sh")) {
            $entryPath = Join-Path $OutputDir $entryFile
            if (Test-Path -LiteralPath $entryPath) {
                Copy-Item -LiteralPath $entryPath -Destination $productStage -Force
            }
        }
        foreach ($doctorFile in $doctorFiles) {
            Copy-Item -LiteralPath (Join-Path $doctorScriptDir $doctorFile) -Destination $productStage -Force
        }
        $zipPath = if ($product -eq "ide") { $ideZip } else { $cliZip }
        Compress-Archive -Path (Join-Path $productStage "*") -DestinationPath $zipPath -Force
        Write-Host "[打包] 已生成 Lite $product 产物: $zipPath"
    }
} finally {
    if (Test-Path -LiteralPath $stagingRoot) {
        Remove-Item -LiteralPath $stagingRoot -Recurse -Force
    }
}

[PSCustomObject]@{
    IdeZip = $ideZip
    CliZip = $cliZip
}
