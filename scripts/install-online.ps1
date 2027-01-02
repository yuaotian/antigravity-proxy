<#
.SYNOPSIS
    Antigravity-Proxy Windows 在线安装与维护：完整版、只用 Lite、完全卸载，或仅安装 IDE 插件。

.DESCRIPTION
    无参数时显示操作菜单：1 完整安装（默认），2 只用 Lite，3 完全卸载，0 退出。
    维护模式须先退出客户端与更新程序。脚本先列出范围和候选文件，确认后才改动；共享组件范围冲突时停止。

    一行命令（在 PowerShell 中粘贴执行，默认直连 GitHub，8 秒超时并校验脚本结尾）：

      & { [Net.ServicePointManager]::SecurityProtocol=3072; $u='https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/scripts/install-online.ps1'; $r=[Net.WebRequest]::Create($u); $r.Timeout=8000; $r.ReadWriteTimeout=8000; $p=$r.GetResponse(); try{$t=(New-Object IO.StreamReader($p.GetResponseStream(),[Text.Encoding]::UTF8)).ReadToEnd()}finally{$p.Dispose()}; if(-not $t -or -not $t.TrimEnd().EndsWith('# agp-eof')){throw '脚本不完整或非预期响应'}; $s=[scriptblock]::Create($t); Write-Host $u -ForegroundColor DarkGray; & $s @args }

    需要传参时把参数加在末尾，例如 ... & $s @args } -Product ide -Version 2.5

    流程：
      1. 检测 Antigravity IDE（Antigravity IDE.exe）、Antigravity（Antigravity.exe）、Antigravity CLI（agy.exe）
      2. 获取版本（默认最新：先从最新 Release 的 SHA256SUMS.txt 解析，取不到再查 GitHub API，避免 API 匿名限流）
      3. 下载对应架构的发布包；有 SHA256SUMS.txt 时校验，取不到清单只告警不阻断
      4. 解压到 %LOCALAPPDATA%\antigravity-proxy\<版本>\（安装目录之外，日后 IDE 更新冲掉补丁时可据此修复）
      5. 调用 doctor.ps1 -Action Setup 部署补丁与 config.json（自动找出本机真正可用的代理并识别 SOCKS5 / HTTP 写入；已有 config.json 只在其代理不可用时修正 proxy 三项并备份；IDE 会同时安装配套插件）

    下载顺序：本地代理（环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY 或系统代理，且端口可连）→ 镜像 → 直连 GitHub；
    未检测到可用代理时为 镜像 → 直连。每个请求超时 60 秒，每个下载源最多尝试 3 次，全部失败才结束并提示。

.PARAMETER Version
    指定版本（如 2.5 或 v2.5.1），默认安装最新版本。

.PARAMETER Product
    限定产品：ide（Antigravity IDE）、desktop（Antigravity）、cli（Antigravity CLI）或 all。
    完整安装默认检测到多个时询问；卸载和 Lite 默认处理所有已知安装。

.PARAMETER InstallDir
    限定安装目录（与主程序同级）；维护时仍检查是否存在共用同一插件的其它安装。

.PARAMETER ProxyPort
    透传给 doctor.ps1：本地代理端口，默认自动探测。

.PARAMETER Yes
    跳过普通确认，不跳过归属、占用或恢复校验。单独使用仍按完整版安装。

.PARAMETER Uninstall
    完全退出相关应用后，恢复原入口并卸载本项目的脚本、插件、补丁和守护副本。保留配置与非程序备份。
    默认处理全部已知安装，也可用 Product / InstallDir 限定范围。脚本加载后无需下载发布包。

.PARAMETER Lite
    先在安装目录外核验 Lite 发布包，再执行与卸载相同的恢复与清理，最后只部署 Lite。
    保留已有 config.json（ProxyPort 仅用于首次生成），不安装或推荐配套插件。与 Uninstall、ExtensionOnly 互斥。

.PARAMETER Purge
    配合 -Uninstall（单独给出时等价于 -Uninstall -Purge）：卸载后再删除用户配置、配置备份、日志、安装缓存与项目数据目录。
    这些内容删除后无法恢复；不加此开关时，卸载只清程序性改写与登记，配置和备份保留。与 Lite 互斥。

.PARAMETER ExtensionOnly
    只安装 Antigravity IDE 配套插件：下载 Release 中的插件 VSIX（校验后）并用 IDE 命令行安装，
    不修改 version.dll 与 config.json，IDE 运行中也可执行（只装了 DLL 时由 DLL 的通知引导调用）。

.PARAMETER ExtensionsDir / UserDataDir
    透传给 IDE 命令行的 --extensions-dir / --user-data-dir（便携版或多配置用户）。

.PARAMETER InjectedProxy
    内部参数：由 DLL 启动本脚本、且已把代理补丁注入当前 PowerShell 进程时传入（值为 config.json 中的代理地址，仅用于显示）。
    此时所有流量都经该代理，下载顺序为 GitHub（经代理）→ 镜像（经代理），不再探测其它本地代理。

.PARAMETER NoRun
    只加载函数定义与常量，不执行主流程；供 test-install-online.ps1 点源引用。
#>
[CmdletBinding()]
param(
    [string]$Version = "",
    [ValidateSet("", "all", "ide", "desktop", "cli")]
    [string]$Product = "",
    [string]$InstallDir = "",
    [int]$ProxyPort = 0,
    [switch]$Yes,
    [switch]$ExtensionOnly,
    [string]$ExtensionsDir = "",
    [string]$UserDataDir = "",
    [string]$InjectedProxy = "",
    [switch]$Uninstall,
    [switch]$Lite,
    [switch]$Purge,
    [switch]$NoRun
)

$ErrorActionPreference = "Stop"

# 作为 .ps1 文件运行时才用 exit 返回退出码；经 scriptblock 在线执行时 exit 会关掉用户的 PowerShell 窗口
$script:RunAsFile = [bool]$MyInvocation.MyCommand.Path
$script:ExitCode = 0
# CI / 计划任务 / 无控制台时停止并提示显式传入 -Yes
$script:Interactive = [Environment]::UserInteractive

$script:Repo = "yuaotian/antigravity-proxy"
$script:Root = Join-Path $env:LOCALAPPDATA "antigravity-proxy"
# GitHub 代理站（镜像），与 DLL 更新检查 updates.mirrors 默认值一致；路线顺序见 Get-Routes。
# 实测（2026-11-29）：
#   gh-proxy.com / wget.la  API + Release 均可用
#   rapidgit.jjda.de5.net   官网维护中（503），先保留
#   fastgit.cc / github.ednovas.xyz 只有 Release 下载可用
# 已移除：gitproxy.mrhjx.cn（持续 429 限流）、github.boki.moe（持续 403）
# 注意：经 wget.la 获取本脚本时，它会改写脚本内的 GitHub 地址字面量（加上自身前缀），由 Invoke-Sources 入口统一剥除
$script:Mirrors = @(
    "https://gh-proxy.com/",
    "https://wget.la/",
    "https://rapidgit.jjda.de5.net/",
    "https://fastgit.cc/",
    "https://github.ednovas.xyz/"
)
$script:WebProxy = $null
$script:WebProxyLabel = ""
$script:PreferredRoute = ""
$script:ReleaseAssets = @()
$script:ReleaseAssetsTag = ""
$script:ReleaseHasChecksumsTag = ""
$script:ChecksumsState = ""
$script:RegistryInstallDirs = $null

# ---------------------------------------------------------------------------
# 三语提示：zh* → 中文，ru* → 俄文，其余英文。先看界面语言，不是中/俄时再看区域格式
# （常见情况：英文界面 + 中文区域的用户仍以中文阅读）
# ---------------------------------------------------------------------------

$script:LangIndex = 1
foreach ($cultureName in @([Globalization.CultureInfo]::CurrentUICulture.Name, [Globalization.CultureInfo]::CurrentCulture.Name)) {
    if ($cultureName -like "zh*") { $script:LangIndex = 0; break }
    if ($cultureName -like "ru*") { $script:LangIndex = 2; break }
}

$script:Msg = @{
    Mode            = @('操作：1 完整安装（默认） / 2 只用 Lite / 3 完全卸载 / 0 退出', 'Action: 1 Full install (default) / 2 Lite only / 3 Uninstall / 0 Exit', 'Действие: 1 Полная установка (по умолчанию) / 2 Только Lite / 3 Удалить / 0 Выход')
    ModeConflict    = @('请只选择一种操作：-Uninstall（可加 -Purge）、-Lite 或 -ExtensionOnly。', 'Choose exactly one mode: -Uninstall (optionally with -Purge), -Lite or -ExtensionOnly.', 'Выберите один режим: -Uninstall (можно с -Purge), -Lite или -ExtensionOnly.')
    UninstallTitle  = @('完全卸载 Antigravity Proxy', 'Uninstall Antigravity Proxy', 'Удаление Antigravity Proxy')
    LiteTitle       = @('只用 Lite：恢复宿主后部署精简版', 'Lite only: restore the original application first', 'Только Lite: сначала восстановить приложение')
    MaintainPlan    = @('恢复 {0} 项；清理 {1} 个程序文件或登记。保留用户配置与非程序备份。', 'Restore {0} items; remove {1} program files or registrations. Keep settings and data backups.', 'Восстановить: {0}; удалить файлов и записей: {1}. Настройки и резервные копии данных сохранятся.')
    LitePlan        = @('恢复 {0} 项；核对 {1} 个候选文件或登记。保留配置、备份及与 Lite 包一致的文件。', 'Restore {0} items; check {1} files or registrations. Preserve settings, backups and matching Lite files.', 'Восстановить: {0}; проверить файлов и записей: {1}. Настройки, копии и совпадающие файлы Lite сохранятся.')
    PurgePlan       = @('恢复 {0} 项；清理 {1} 个程序文件或登记；并彻底删除上面列出的用户数据。', 'Restore {0} items; remove {1} program files or registrations; permanently delete the user data listed above.', 'Восстановить: {0}; удалить файлов и записей: {1}; безвозвратно удалить перечисленные данные.')
    PurgeData       = @('彻底清除（-Purge）：以下用户配置、备份、日志与项目数据将一并删除，且无法恢复：', 'Purge (-Purge): these settings, backups, logs and app data will be deleted permanently:', 'Полная очистка (-Purge): эти настройки, копии, журналы и данные приложения будут удалены безвозвратно:')
    PurgeConfirm    = @('确认删除上述用户数据？此操作无法撤销。[y/N]', 'Delete the listed user data? This cannot be undone. [y/N]', 'Удалить перечисленные данные? Отменить это нельзя. [y/N]')
    PurgeAsk        = @('是否同时删除用户配置、备份与数据？[y/N]', 'Also delete settings, backups and app data? [y/N]', 'Также удалить настройки, копии и данные? [y/N]')
    PurgeKept       = @('已保留用户配置与数据（未选择彻底清除）。', 'Settings and app data kept (purge skipped).', 'Настройки и данные сохранены (очистка пропущена).')
    ConfirmChange   = @('将移除上述目标的现有代理组件，确认继续？[y/N]', 'Remove existing proxy components for these targets? [y/N]', 'Удалить компоненты прокси для указанных приложений? [y/N]')
    Busy            = @('请先退出相关应用、等待更新结束并检查文件权限或变更：{0}', 'Close the app, wait for updates and check for changes or locked files: {0}', 'Закройте приложение, дождитесь обновления и проверьте доступ к файлам: {0}')
    UnsafePath      = @('路径越界、含链接或目标有歧义，已停止：{0}', 'Unsafe, linked or ambiguous path: {0}', 'Недопустимый или неоднозначный путь или ссылка: {0}')
    NotOurs         = @('归属不明，已保留：{0}', 'Unverified ownership; preserved: {0}', 'Неизвестное происхождение, сохранено: {0}')
    Shared          = @('与未选中的安装共用组件，请核对范围后一起处理：{0}', 'Shared with another installation. Review and include all affected targets: {0}', 'Общий компонент. Проверьте список и выберите все связанные установки: {0}')
    InvalidJson     = @('清单 JSON 结构异常。', 'Invalid JSON manifest.', 'Некорректный JSON.')
    InvalidData     = @('清单或归档格式异常：{0}', 'Invalid manifest or archive: {0}', 'Повреждён манифест или архив: {0}')
    Restoring       = @('正在还原：{0}', 'Restoring: {0}', 'Восстановление: {0}')
    RestoreFailed   = @('原入口、恢复记录或清理结果未通过校验，已停止。请检查备份和文件：{0}', 'Restoration or removal could not be verified. Check backups and files: {0}', 'Проверка восстановления или удаления не пройдена. Проверьте копии и файлы: {0}')
    LiteInvalid     = @('未找到匹配且可校验的 Lite 包或组件，已停止：{0}', 'Missing or invalid Lite package or component: {0}', 'Пакет или компонент Lite отсутствует или не прошёл проверку: {0}')
    Uninstalled     = @('完全卸载复查通过。已保留配置和非程序备份。', 'Uninstall verified. Settings and data backups retained.', 'Удаление проверено. Настройки и резервные копии данных сохранены.')
    UninstalledPurged = @('完全卸载复查通过；用户配置、备份、日志与项目数据已删除。', 'Uninstall verified; settings, backups, logs and app data removed.', 'Удаление проверено; настройки, копии, журналы и данные приложения удалены.')
    CheckAcp        = @('请核对外部编辑器中的 ACP 命令，避免继续引用已移除的包装器。', 'Check external editors for ACP commands pointing to the removed wrapper.', 'Проверьте ссылки на удалённую обёртку ACP во внешних редакторах.')
    Title           = @("Antigravity Proxy 在线安装", "Antigravity Proxy online installer", "Онлайн-установка Antigravity Proxy")
    SystemProxy     = @("系统代理", "system proxy", "системный прокси")
    ProxyUse        = @("下载优先使用本地代理：{0}（来自 {1}）", "Downloading via local proxy first: {0} (from {1})", "Загрузка сначала через локальный прокси: {0} (из {1})")
    ProxyDown       = @("  本地代理 {0}（来自 {1}）端口无法连接，跳过", "  Local proxy {0} (from {1}) is not reachable, skipped", "  Локальный прокси {0} (из {1}) недоступен, пропущен")
    ProxyNone       = @("未检测到可用的本地 HTTP 代理，依次使用镜像与直连。", "No reachable local HTTP proxy; using mirrors, then direct connection.", "Доступный локальный HTTP-прокси не найден; используются зеркала, затем прямое подключение.")
    ProxyInjected   = @("下载经代理补丁转发到 {0}（与 IDE 相同），失败时改走镜像。", "Downloads go through the proxy patch to {0} (same as the IDE); mirrors are used if that fails.", "Загрузка идёт через патч на прокси {0} (как у IDE); при сбое используются зеркала.")
    ViaProxy        = @("代理 {0}", "proxy {0}", "прокси {0}")
    Direct          = @("直连 github.com", "direct github.com", "напрямую github.com")
    AllRoutesFailed = @("所有下载源均失败（共 {0} 个，每个最多尝试 {1} 次）。请检查网络：开启代理软件（或其「系统代理」）后重新运行。",
                        "All download sources failed ({0} sources, up to {1} attempts each). Check your network: start your proxy app (or its system proxy) and run again.",
                        "Все источники загрузки недоступны ({0} шт., до {1} попыток каждый). Проверьте сеть: запустите прокси-клиент (или его системный прокси) и повторите.")
    Detecting       = @("检测已安装的产品...", "Detecting installed products...", "Поиск установленных продуктов...")
    NoneFound       = @("未检测到 Antigravity IDE / Antigravity / Antigravity CLI。可用 -InstallDir 指定安装目录（与主程序同级）。",
                        "No Antigravity IDE / Antigravity / Antigravity CLI found. Use -InstallDir to specify the install folder (next to the main executable).",
                        "Antigravity IDE / Antigravity / Antigravity CLI не найдены. Укажите каталог установки через -InstallDir (рядом с исполняемым файлом).")
    InstallDirBad   = @("指定目录中没有 Antigravity IDE.exe / Antigravity.exe / agy.exe：{0}",
                        "No Antigravity IDE.exe / Antigravity.exe / agy.exe in: {0}",
                        "В каталоге нет Antigravity IDE.exe / Antigravity.exe / agy.exe: {0}")
    ProductMissing  = @("未检测到指定产品：{0}", "Requested product not found: {0}", "Указанный продукт не найден: {0}")
    SelectPrompt    = @("输入要安装的序号（多个用逗号分隔，直接回车 = 全部）", "Enter numbers to install (comma separated, Enter = all)", "Введите номера для установки (через запятую, Enter = все)")
    NothingSelected = @("未选择任何产品。", "Nothing selected.", "Ничего не выбрано.")
    NonInteractive  = @("当前会话无法读取交互输入，已停止。请显式传入 -Yes（多个产品时可同时指定 -Product）。",
                        "Cannot read interactive input in this session; stopped. Pass -Yes explicitly (and -Product when multiple products exist).",
                        "Невозможно прочитать интерактивный ввод в этом сеансе; остановка. Явно укажите -Yes (и -Product, если продуктов несколько).")
    ArchSkip        = @("{0} 是 {1} 程序，暂无对应补丁，已跳过。", "{0} is a {1} binary; no matching build, skipped.", "{0} — сборка {1}, подходящего патча нет, пропущено.")
    ResolvingTag    = @("获取最新版本...", "Fetching latest version...", "Получение последней версии...")
    # 最新 Release 的校验清单取不到时，改用 GitHub API 获取版本（见 Resolve-ReleaseTag）
    TagViaApi       = @("  未取到最新发布的校验清单，改用 GitHub API 获取版本...",
                        "  Latest checksum list unavailable; querying the GitHub API for the version...",
                        "  Список контрольных сумм последнего релиза недоступен; запрос версии через GitHub API...")
    TagFailed       = @("无法获取最新版本（GitHub 与镜像均不可达）。请检查网络或代理，或用 -Version 指定版本。",
                        "Cannot fetch the latest version (GitHub and mirrors unreachable). Check your network/proxy, or pass -Version.",
                        "Не удалось получить последнюю версию (GitHub и зеркала недоступны). Проверьте сеть/прокси или укажите -Version.")
    VersionBad      = @("版本号格式错误：{0}（应为 2.5 或 2.5.1）", "Invalid version: {0} (expected 2.5 or 2.5.1)", "Неверный формат версии: {0} (ожидается 2.5 или 2.5.1)")
    Plan            = @("即将安装 {0}：", "About to install {0}:", "Будет установлено {0}:")
    Confirm         = @("确认安装？[Y/n]", "Proceed? [Y/n]", "Продолжить? [Y/n]")
    Cancelled       = @("已取消。", "Cancelled.", "Отменено.")
    SumsMissing     = @("未取到校验清单 SHA256SUMS.txt（旧版本未提供或网络问题），跳过完整性校验。",
                        "SHA256SUMS.txt unavailable (older release or network issue); skipping integrity check.",
                        "SHA256SUMS.txt недоступен (старый релиз или проблема сети); проверка целостности пропущена.")
    ChecksumMissing = @("{0} 的校验清单不完整或缺少 {1} 的 SHA256，已停止以避免使用未校验的发布包。",
                        "Checksum list for {0} is incomplete or missing SHA256 for {1}; stopped to avoid using an unverified package.",
                        "Список контрольных сумм для {0} неполный или не содержит SHA256 для {1}; остановка, чтобы не использовать непроверенный пакет.")
    Downloading     = @("下载 {0}", "Downloading {0}", "Загрузка {0}")
    SourceFailed    = @("  {0} 第 {1}/{2} 次失败：{3}", "  {0} attempt {1}/{2} failed: {3}", "  {0}: попытка {1}/{2} не удалась: {3}")
    Truncated       = @("下载不完整（收到 {0} 字节，应为 {1} 字节）", "incomplete download ({0} of {1} bytes)", "загрузка неполная ({0} из {1} байт)")
    NotZip          = @("返回内容不是 zip", "response is not a zip file", "ответ не является zip-архивом")
    HashMismatch    = @("SHA256 与校验清单不一致", "SHA256 does not match the checksum list", "SHA256 не совпадает со списком контрольных сумм")
    Verified        = @("  已下载并通过 SHA256 校验（来源：{0}）", "  Downloaded and SHA256 verified (from {0})", "  Загружено, SHA256 проверен (источник: {0})")
    NotVerified     = @("  已下载（来源：{0}，未校验）", "  Downloaded (from {0}, not verified)", "  Загружено (источник: {0}, без проверки)")
    DownloadFailed  = @("{0} 下载失败：所有下载源均不可用。", "{0}: download failed on all sources.", "{0}: загрузка не удалась ни с одного источника.")
    PkgAssetMissing = @("{0} 未发布该架构的安装包（{1}），请用 -Version 指定其它版本或检查 -Product / 架构。",
                        "{0} has no package for this architecture ({1}); pass another -Version or check -Product / arch.",
                        "В {0} нет пакета для этой архитектуры ({1}); укажите другую -Version или проверьте -Product / архитектуру.")
    Extracted       = @("  已解压到 {0}", "  Extracted to {0}", "  Распаковано в {0}")
    DoctorFallback  = @("  该版本发布包不含 doctor.ps1，改用仓库最新的部署脚本。", "  This release has no doctor.ps1; using the latest one from the repository.", "  В этом релизе нет doctor.ps1; используется последняя версия из репозитория.")
    DoctorMissing   = @("无法获取部署脚本 doctor.ps1。", "Cannot obtain deployment script doctor.ps1.", "Не удалось получить скрипт развёртывания doctor.ps1.")
    Running         = @("{0} 正在运行：补丁文件被占用时部署会失败，运行中的进程也要重启后才生效。",
                        "{0} is running: deployment fails if the patch file is in use, and running processes need a restart.",
                        "{0} запущен: развёртывание не удастся, если файл патча занят; запущенные процессы нужно перезапустить.")
    RunningPrompt   = @("请完全退出 {0} 后按回车继续（输入 s 跳过该产品）", "Fully quit {0}, then press Enter (type s to skip it)", "Полностью закройте {0} и нажмите Enter (введите s, чтобы пропустить)")
    Deploying       = @("部署 {0} → {1}", "Deploying {0} → {1}", "Развёртывание {0} → {1}")
    Summary         = @("安装结果", "Result", "Результат")
    ResultOk        = @("完成", "done", "готово")
    ResultWarn      = @("已部署，有需要留意的提示（见上方输出）", "deployed, with warnings (see output above)", "развёрнуто, есть предупреждения (см. вывод выше)")
    ResultFail      = @("失败（doctor 退出码 {0}）", "failed (doctor exit code {0})", "ошибка (код выхода doctor {0})")
    ResultPackageFail = @("失败（发布包下载失败，未部署）", "failed (release package download failed, nothing deployed)", "ошибка (не удалось загрузить пакет, развёртывание не выполнялось)")
    ResultSkip      = @("已跳过", "skipped", "пропущено")
    NextRestart     = @("重启对应应用后生效。", "Restart the application(s) to take effect.", "Перезапустите приложение(я), чтобы изменения вступили в силу.")
    NextIde         = @("Antigravity IDE：已安装配套插件，点击底部状态栏即可设置代理；IDE 更新冲掉补丁时插件会自动恢复。",
                        "Antigravity IDE: the companion extension is installed; click the status bar to configure the proxy. It restores the patch after IDE updates.",
                        "Antigravity IDE: установлено сопутствующее расширение; нажмите на строку состояния для настройки прокси. Оно восстанавливает патч после обновлений IDE.")
    NextDesktop     = @("Antigravity 客户端：已部署桌面插件 antigravity-proxy-monitor。重启客户端后在「自定义 → 已安装」中确认已启用，标题栏摘要、进度侧卡与 Agy-Proxy 菜单随之出现。",
                        "Antigravity client: the desktop plugin antigravity-proxy-monitor is deployed. After restarting the client, make sure it is enabled under Customizations → Installed; the title-bar summary, progress card and Agy-Proxy menu then appear.",
                        "Клиент Antigravity: развёрнут плагин antigravity-proxy-monitor. После перезапуска клиента убедитесь, что он включён в разделе «Персонализация → Установлено»; затем появятся сводка в заголовке, карточка прогресса и меню Agy-Proxy.")
    PluginIde       = @("IDE 插件", "IDE extension", "Расширение IDE")
    PluginDesktop   = @("桌面插件", "Desktop plugin", "Плагин клиента")
    PluginNone      = @("未安装", "not installed", "не установлен")
    PluginNa        = @("无配套插件", "no companion plugin", "без сопутствующего плагина")
    NextRepair      = @("应用更新后补丁丢失时运行：", "If an app update removes the patch, run:", "Если обновление удалило патч, выполните:")
    PrunedOld       = @("已清理旧版本目录：{0}", "Removed old version folder: {0}", "Удалена папка старой версии: {0}")
    ExtTitle        = @("Antigravity Proxy 配套插件安装（只装插件，不修改 DLL 与配置）", "Antigravity Proxy companion extension install (extension only; DLL and config untouched)", "Установка расширения Antigravity Proxy (только расширение; DLL и конфигурация не меняются)")
    ExtIdeNotFound  = @("未找到 Antigravity IDE（Antigravity IDE.exe）。可用 -InstallDir 指定安装目录。", "Antigravity IDE (Antigravity IDE.exe) not found. Use -InstallDir to specify it.", "Antigravity IDE (Antigravity IDE.exe) не найдена. Укажите каталог через -InstallDir.")
    ExtCliMissing   = @("IDE 命令行工具不存在：{0}", "IDE command-line tool not found: {0}", "Не найден инструмент командной строки IDE: {0}")
    ExtAssetMissing = @("{0} 未提供插件安装包（需要 v2.5 及以上），请用 -Version 指定更新的版本。", "{0} has no extension package (v2.5+ required); pass a newer -Version.", "В {0} нет пакета расширения (нужна v2.5+); укажите более новую -Version.")
    ExtInstalling   = @("安装插件到 {0} ...", "Installing the extension into {0} ...", "Установка расширения в {0} ...")
    ExtInstalled    = @("插件安装完成：运行中的 IDE 会自动加载，无需重启；点击底部状态栏即可设置代理。", "Extension installed. A running IDE loads it automatically, no restart needed; click the status bar to configure the proxy.", "Расширение установлено. Запущенная IDE загрузит его автоматически, перезапуск не нужен; нажмите на строку состояния для настройки прокси.")
    ExtInstallFailed = @("插件安装失败（退出码 {0}）。可在 IDE 扩展视图 → 右上角「…」→「从 VSIX 安装…」，选择：{1}", 'Extension install failed (exit code {0}). Install manually: Extensions view → "…" → "Install from VSIX…", then choose: {1}', "Не удалось установить расширение (код {0}). Установите вручную: «Расширения» → «…» → «Установить из VSIX…», файл: {1}")
}

function T([string]$Key) { return $script:Msg[$Key][$script:LangIndex] }

# 交互询问：无控制台或读取失败/EOF 时停止并提示显式传入 -Yes，避免输入异常被当作全选及同意安装。
function Read-Answer([string]$Prompt) {
    if (-not $script:Interactive) {
        Write-Err (T "NonInteractive")
        $script:ExitCode = 3
        return $null
    }
    try {
        $val = Read-Host $Prompt
        if ($null -eq $val) {
            $script:Interactive = $false
            Write-Err (T "NonInteractive")
            $script:ExitCode = 3
            return $null
        }
        return $val
    } catch {
        $script:Interactive = $false
        Write-Err (T "NonInteractive")
        $script:ExitCode = 3
        return $null
    }
}

# 只显示协议和主机端口。PAC 路径、查询串和片段都可能含认证信息。
function Get-DisplayUrl([string]$Url) {
    $redacted = '[redacted]'
    # 未编码的分隔符可能让 Uri 把凭据误判为主机，禁止猜测或回显原文。
    $uri = $null
    if ($Url -notmatch '^(https?|socks[45]h?)://' -or $Url -match '[\\\s]|://@|@.*@|://[^/?#]*[/?#].*@' -or
        -not [Uri]::TryCreate($Url, [UriKind]::Absolute, [ref]$uri) -or
        -not $uri.IsWellFormedOriginalString() -or -not $uri.Host) {
        return $redacted
    }
    return $uri.Scheme + '://' + $uri.Authority
}

function Write-Info([string]$Text) { Write-Host $Text -ForegroundColor Cyan }
function Write-Ok([string]$Text) { Write-Host $Text -ForegroundColor Green }
function Write-Warn([string]$Text) { Write-Host $Text -ForegroundColor Yellow }
function Write-Err([string]$Text) { Write-Host $Text -ForegroundColor Red }
function Write-Dim([string]$Text) { Write-Host $Text -ForegroundColor DarkGray }

# ---------------------------------------------------------------------------
# 下载
# ---------------------------------------------------------------------------

# 每个请求的超时（建连 + 响应头、读写各自计时）与每个下载源的最大尝试次数
$script:RequestTimeoutMs = 60000
$script:MaxAttemptsPerSource = 3

# 本地代理探测：环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY（http 代理）> 系统代理（ProxyEnable=1）；
# 只有端口在 3 秒内能建立 TCP 连接才认为可用，避免配置了却没启动的代理把每个请求都拖到超时。
# 说明：WebRequest 不读环境变量（PS 5.1），也不支持 SOCKS 代理，SOCKS 地址会被跳过。
function Test-TcpPort([string]$HostName, [int]$Port) {
    $client = New-Object Net.Sockets.TcpClient
    try {
        $iar = $client.BeginConnect($HostName, $Port, $null, $null)
        if (-not $iar.AsyncWaitHandle.WaitOne(3000)) { return $false }
        $client.EndConnect($iar)
        return $true
    } catch {
        return $false
    } finally {
        $client.Close()
    }
}

function Initialize-WebProxy {
    # 已注入代理补丁：进程内所有连接都由 DLL 转发到 config.json 中的代理，WebRequest 不能再叠加其它代理
    if (-not [string]::IsNullOrWhiteSpace($InjectedProxy)) {
        $shown = Get-DisplayUrl $InjectedProxy
        $script:WebProxyLabel = (T "ViaProxy") -f $shown
        Write-Dim ((T "ProxyInjected") -f $shown)
        return
    }
    $candidates = @()
    foreach ($name in @("HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY")) {
        $value = [Environment]::GetEnvironmentVariable($name)
        if ([string]::IsNullOrWhiteSpace($value)) { continue }
        $value = $value.Trim()
        if ($value -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') { $value = "http://$value" }
        if ($value -match '^https?://') { $candidates += [pscustomobject]@{ Url = $value; From = $name } }
    }
    try {
        $ie = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction Stop
        if ($ie.ProxyEnable -eq 1 -and -not [string]::IsNullOrWhiteSpace($ie.ProxyServer)) {
            # ProxyServer 可能是 "host:port" 或 "http=host:port;https=host:port;socks=..."，取 https / http 项
            $server = [string]$ie.ProxyServer
            if ($server -match '=') {
                $map = @{}
                foreach ($part in $server -split ';') { if ($part -match '^\s*(\w+)=(.+?)\s*$') { $map[$Matches[1].ToLowerInvariant()] = $Matches[2] } }
                $server = if ($map["https"]) { $map["https"] } elseif ($map["http"]) { $map["http"] } else { "" }
            }
            if ($server) {
                if ($server -notmatch '^[a-zA-Z][a-zA-Z0-9+.-]*://') { $server = "http://$server" }
                $candidates += [pscustomobject]@{ Url = $server; From = (T "SystemProxy") }
            }
        }
    } catch { }

    foreach ($c in $candidates) {
        try {
            $uri = [Uri]$c.Url
            if (-not (Test-TcpPort $uri.Host $uri.Port)) {
                Write-Dim ((T "ProxyDown") -f (Get-DisplayUrl $c.Url), $c.From)
                continue
            }
            $script:WebProxy = New-Object Net.WebProxy($c.Url, $true)
            $shown = Get-DisplayUrl $c.Url
            $script:WebProxyLabel = (T "ViaProxy") -f $shown
            Write-Dim ((T "ProxyUse") -f $shown, $c.From)
            return
        } catch { }
    }
    # 自动配置脚本（PAC）无法预先探测端口，交给系统按脚本选择代理
    try {
        $ie = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings" -ErrorAction Stop
        if (-not [string]::IsNullOrWhiteSpace([string]$ie.AutoConfigURL)) {
            $script:WebProxy = [Net.WebRequest]::GetSystemWebProxy()
            $script:WebProxyLabel = (T "ViaProxy") -f "PAC"
            Write-Dim ((T "ProxyUse") -f (Get-DisplayUrl $ie.AutoConfigURL), (T "SystemProxy"))
            return
        }
    } catch { }
    Write-Dim (T "ProxyNone")
}

function Get-InnerMessage($ErrorRecord) {
    $e = $ErrorRecord.Exception
    while ($e.InnerException) { $e = $e.InnerException }
    return $e.Message
}

# 读取整个响应为字节数组。Proxy 为 $null 表示不走代理（镜像 / 直连），避免系统代理设置干扰。
# 实测镜像（wget.la）偶发在传输中途断开，却不报错、按“正常结束”返回截断的内容；
# 服务器给出 Content-Length 时核对长度，不符按传输失败处理（可重试），避免把截断包误报为“校验不一致”而直接换源
function Get-WebBytes([string]$Url, $Proxy) {
    $req = [Net.WebRequest]::Create($Url)
    $req.Timeout = $script:RequestTimeoutMs
    $req.ReadWriteTimeout = $script:RequestTimeoutMs
    $req.UserAgent = "antigravity-proxy-online-installer"
    $req.Proxy = $Proxy
    $resp = $req.GetResponse()
    try {
        $ms = New-Object IO.MemoryStream
        $resp.GetResponseStream().CopyTo($ms)
        $bytes = $ms.ToArray()
        if ($resp.ContentLength -gt 0 -and $bytes.Length -ne $resp.ContentLength) {
            throw ((T "Truncated") -f $bytes.Length, $resp.ContentLength)
        }
        return , $bytes
    } finally {
        $resp.Close()
    }
}

# 下载路线（按优先级）：本地代理直连 GitHub → 各镜像 → 直连 GitHub。
# 已注入代理补丁时：GitHub（经代理）→ 镜像（经代理）；“直连”与第一条相同，省略。
# 证书始终校验：下载的是可执行补丁与安装包，跳过校验后中间人可同时替换安装包和 SHA256 清单
function Get-Routes {
    $routes = @()
    $injected = -not [string]::IsNullOrWhiteSpace($InjectedProxy)
    if ($injected) {
        $routes += [pscustomobject]@{ Prefix = ""; Proxy = $null; Label = $script:WebProxyLabel }
    } elseif ($script:WebProxy) {
        $routes += [pscustomobject]@{ Prefix = ""; Proxy = $script:WebProxy; Label = $script:WebProxyLabel }
    }
    foreach ($m in $script:Mirrors) { $routes += [pscustomobject]@{ Prefix = $m; Proxy = $null; Label = ([Uri]$m).Host } }
    if (-not $injected) { $routes += [pscustomobject]@{ Prefix = ""; Proxy = $null; Label = (T "Direct") } }
    return $routes
}

# 依次尝试各路线，每条路线最多 MaxAttemptsPerSource 次（超时、断流、5xx、内容不合格都会重试；
# 4xx 说明该源不支持此地址，直接换源）。Validate 返回非空字符串表示内容不合格（错误页 / 哈希不符，
# 镜像断流截断也会表现为哈希不符）。成功的路线提到最前，后续下载优先复用；全部失败时输出汇总并返回 $null
function Invoke-Sources([string]$Target, [scriptblock]$Validate, $State = $null) {
    # 经 wget.la 等镜像获取本脚本时，镜像会把脚本里的 GitHub 地址字面量改写成「镜像前缀 + 原地址」
    # （实测 2026-12：wget.la 改写了全部 Target）。原样拼接会让代理 / 直连路线实际访问镜像、镜像路线变成双层嵌套而全部失败；
    # 这里剥掉被注入的外层前缀（可能多层），路线前缀统一由 Get-Routes 拼接。正常 GitHub 地址的路径不以 http(s):// 开头，不受影响
    while ($Target -match '^https?://[^/]+/(https?://.+)$') { $Target = $Matches[1] }
    $routes = Get-Routes
    if ($script:PreferredRoute) {
        $routes = @($routes | Where-Object { $_.Label -eq $script:PreferredRoute }) + @($routes | Where-Object { $_.Label -ne $script:PreferredRoute })
    }
    foreach ($route in $routes) {
        for ($attempt = 1; $attempt -le $script:MaxAttemptsPerSource; $attempt++) {
            try {
                $bytes = Get-WebBytes ($route.Prefix + $Target) $route.Proxy
                $problem = & $Validate $bytes $State
                if ($problem) {
                    Write-Dim ((T "SourceFailed") -f $route.Label, $attempt, $script:MaxAttemptsPerSource, $problem)
                    if ($attempt -lt $script:MaxAttemptsPerSource) { Start-Sleep -Seconds 2 }
                    continue
                }
                $script:PreferredRoute = $route.Label
                return [pscustomobject]@{ Bytes = $bytes; Source = $route.Label }
            } catch {
                $msg = Get-InnerMessage $_
                Write-Dim ((T "SourceFailed") -f $route.Label, $attempt, $script:MaxAttemptsPerSource, $msg)
                # HTTP 4xx（如镜像不支持该地址返回 404/403）重试同一源不会变好，直接换源；超时、截断与 5xx/429 等才重试
                $status = 0
                for ($e = $_.Exception; $e; $e = $e.InnerException) {
                    if ($e -is [Net.WebException] -and $e.Response) { $status = [int]$e.Response.StatusCode; break }
                }
                if ($status -ge 400 -and $status -lt 500 -and $status -ne 429) { break }
                if ($attempt -lt $script:MaxAttemptsPerSource) { Start-Sleep -Seconds 2 }
            }
        }
    }
    Write-Err ((T "AllRoutesFailed") -f @($routes).Count, $script:MaxAttemptsPerSource)
    return $null
}

function Get-Sha256Hex([byte[]]$Bytes) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes))).Replace("-", "") }
    finally { $sha.Dispose() }
}

function ConvertFrom-ChecksumList([byte[]]$Bytes) {
    $text = [Text.Encoding]::UTF8.GetString($Bytes)
    if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) { $text = $text.Substring(1) }
    $map = @{}
    foreach ($line in ($text -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(\S.*?)\s*$') {
            $map[$Matches[2]] = $Matches[1].ToUpperInvariant()
        } else {
            return @{ Valid = $false; Map = @{}; Reason = "invalid checksum line" }
        }
    }
    if ($map.Count -eq 0) { return @{ Valid = $false; Map = @{}; Reason = "empty checksum list" } }
    return @{ Valid = $true; Map = $map; Reason = "" }
}

function Ensure-ReleaseAssets([string]$Tag) {
    if ([string]::IsNullOrWhiteSpace($Tag)) { return $false }
    if ($script:ReleaseAssetsTag -eq $Tag -and $script:ReleaseAssets.Count -gt 0) { return $true }
    $result = Invoke-Sources -Target "https://api.github.com/repos/$($script:Repo)/releases/tags/$Tag" -State $Tag -Validate {
        param($b, $expectedTag)
        try {
            $json = [Text.Encoding]::UTF8.GetString($b) | ConvertFrom-Json
            if ([string]$json.tag_name -eq $expectedTag -and $null -ne $json.assets) { return "" }
        } catch { }
        return "no release metadata"
    }
    if (-not $result) { return $false }
    $release = [Text.Encoding]::UTF8.GetString($result.Bytes) | ConvertFrom-Json
    $script:ReleaseAssets = @($release.assets | ForEach-Object { [string]$_.name })
    $script:ReleaseAssetsTag = [string]$release.tag_name
    return ($script:ReleaseAssets.Count -gt 0)
}

function Resolve-ReleaseTag {
    if (-not [string]::IsNullOrWhiteSpace($Version)) {
        $v = $Version.Trim() -replace '^[vV]', ''
        if ($v -notmatch '^\d+\.\d+(\.\d+)?$') {
            Write-Err ((T "VersionBad") -f $Version)
            return ""
        }
        return "v$v"
    }
    Write-Info (T "ResolvingTag")
    # 优先从最新 Release 的校验清单解析版本：releases/latest/download 属于 Release 下载路径，不占 api.github.com
    # 匿名配额（60 次/小时/IP，公共镜像与共享代理出口常被耗尽而返回 403），只能下载 Release 的镜像也可用
    # （实测 2026-12：本地代理与 5 个镜像均可取到）。清单行形如「<sha256>  antigravity-proxy-v2.6.21-ide-win-x64.zip」
    $tagPattern = '^antigravity-proxy-(v\d+\.\d+(?:\.\d+)?)-'
    $sums = Invoke-Sources -Target "https://github.com/$($script:Repo)/releases/latest/download/SHA256SUMS.txt" -State $tagPattern -Validate {
        param($b, $pattern)
        $parsed = ConvertFrom-ChecksumList $b
        if (-not $parsed.Valid) { return $parsed.Reason }
        foreach ($assetName in $parsed.Map.Keys) {
            if ($assetName -match $pattern) { return "" }
        }
        return "no tag in checksum list"
    }
    if ($sums) {
        $parsed = ConvertFrom-ChecksumList $sums.Bytes
        foreach ($assetName in $parsed.Map.Keys) {
            if ($assetName -match $tagPattern) {
                $script:ReleaseHasChecksumsTag = $Matches[1]
                return $Matches[1]
            }
        }
    }

    # 兜底：清单取不到（如最新 Release 未附清单）时再查 GitHub API，顺带记下资产清单
    Write-Dim (T "TagViaApi")
    $result = Invoke-Sources -Target "https://api.github.com/repos/$($script:Repo)/releases/latest" -Validate {
        param($b)
        try {
            $json = [Text.Encoding]::UTF8.GetString($b) | ConvertFrom-Json
            if ([string]$json.tag_name -match '^v\d') { return "" }
        } catch { }
        return "no tag_name"
    }
    if (-not $result) {
        Write-Err (T "TagFailed")
        return ""
    }
    $release = [Text.Encoding]::UTF8.GetString($result.Bytes) | ConvertFrom-Json
    # 记下来自 API 的资产清单：只有 API 才能可靠判断某版本是否发布过 SHA256SUMS.txt 或某个资产
    $script:ReleaseAssets = @($release.assets | ForEach-Object { [string]$_.name })
    $script:ReleaseAssetsTag = [string]$release.tag_name
    if ($script:ReleaseAssets -contains "SHA256SUMS.txt") { $script:ReleaseHasChecksumsTag = $script:ReleaseAssetsTag }
    return $script:ReleaseAssetsTag
}

# 旧版安装允许缺清单；Lite 迁移会移除旧组件，缺少校验依据时必须在清理前中止。
# 不再把 SHA256SUMS.txt 当作完整资产名录写入 $script:ReleaseAssets，避免截断清单误判资产未发布。
function Get-ReleaseChecksums([string]$Tag, [string[]]$RequiredAssets = @()) {
    $hasApiAssets = ($script:ReleaseAssetsTag -eq $Tag -and $script:ReleaseAssets.Count -gt 0)
    if ($hasApiAssets -and $script:ReleaseAssets -notcontains "SHA256SUMS.txt") {
        $script:ChecksumsState = "legacy_missing"
        if ($Lite) { throw ((T 'LiteInvalid') -f "$Tag/SHA256SUMS.txt") }
        Write-Warn (T "SumsMissing")
        return $null
    }
    $validateState = @{ Required = @($RequiredAssets | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }); SawValid = $false }
    $result = Invoke-Sources -Target "https://github.com/$($script:Repo)/releases/download/$Tag/SHA256SUMS.txt" -State $validateState -Validate {
        param($b, $st)
        $parsed = ConvertFrom-ChecksumList $b
        if (-not $parsed.Valid) {
            if ([Text.Encoding]::UTF8.GetString($b) -match '(?m)^[0-9a-fA-F]{64}\s') { $st.SawValid = $true }
            return $parsed.Reason
        }
        $st.SawValid = $true
        foreach ($req in $st.Required) {
            if (-not $parsed.Map.ContainsKey($req)) { return "checksum missing for $req" }
        }
        return ""
    }
    if (-not $result) {
        if ($validateState.SawValid) {
            $script:ReleaseHasChecksumsTag = $Tag
            $script:ChecksumsState = "incomplete"
        } elseif ($hasApiAssets -and $script:ReleaseAssets -contains "SHA256SUMS.txt") {
            $script:ReleaseHasChecksumsTag = $Tag
            $script:ChecksumsState = "incomplete"
        } elseif ($script:ReleaseHasChecksumsTag -eq $Tag) {
            $script:ChecksumsState = "incomplete"
        } else {
            $script:ChecksumsState = "unavailable"
        }
        if ($Lite -and $RequiredAssets.Count -eq 0) { throw ((T 'LiteInvalid') -f "$Tag/SHA256SUMS.txt") }
        if ($RequiredAssets.Count -eq 0 -and $script:ChecksumsState -eq "unavailable") {
            Write-Warn (T "SumsMissing")
        }
        return $null
    }
    $parsed = ConvertFrom-ChecksumList $result.Bytes
    $script:ReleaseHasChecksumsTag = $Tag
    $script:ChecksumsState = "ok"
    return $parsed.Map
}

# 发布包是否发布过该资产：仅在 GitHub API 已知该版本资产清单时给出确定答案；未知时返回 $true 交由校验与下载判定
function Test-AssetPublished([string]$Asset, [string]$Tag = "") {
    if ($script:ReleaseAssets.Count -eq 0) { return $true }
    if (-not [string]::IsNullOrWhiteSpace($Tag) -and -not [string]::IsNullOrWhiteSpace($script:ReleaseAssetsTag) -and $script:ReleaseAssetsTag -ne $Tag) {
        return $true
    }
    return ($script:ReleaseAssets -contains $Asset)
}

# 解析目标资产的预期 SHA256：
# - 若清单存在或 API 已确认资产存在但缺少目标哈希，先换源重取包含目标资产的完整清单；
# - 仍缺失时再通过 API 区分「资产确实未发布」「旧版本确实无清单」「清单不完整/与 API 不一致」；
# - 绝不把存在清单但缺哈希的情况降级为未校验下载。
function Resolve-AssetChecksum([string]$Tag, [string]$Asset, $Checksums) {
    if ($Checksums -and $Checksums.ContainsKey($Asset) -and $Checksums[$Asset] -match '^[A-F0-9]{64}$') {
        return @{ Status = "verified"; Hash = $Checksums[$Asset]; Checksums = $Checksums }
    }
    $hasApiAssets = ($script:ReleaseAssetsTag -eq $Tag -and $script:ReleaseAssets.Count -gt 0)
    if ($hasApiAssets) {
        if ($script:ReleaseAssets -notcontains $Asset) {
            return @{ Status = "missing_asset"; Hash = $null; Checksums = $Checksums }
        }
        if ($script:ReleaseAssets -notcontains "SHA256SUMS.txt") {
            return @{ Status = "unverified_legacy"; Hash = $null; Checksums = $null }
        }
    }

    # 优先换源重取包含目标资产哈希的校验清单
    $refreshed = Get-ReleaseChecksums -Tag $Tag -RequiredAssets @($Asset)
    if ($refreshed -and $refreshed.ContainsKey($Asset) -and $refreshed[$Asset] -match '^[A-F0-9]{64}$') {
        return @{ Status = "verified"; Hash = $refreshed[$Asset]; Checksums = $refreshed }
    }

    # 仍缺失时查 GitHub API 核实真实资产名录与是否存在 SHA256SUMS.txt
    if (-not $hasApiAssets) {
        $hasApiAssets = Ensure-ReleaseAssets $Tag
    }
    if ($hasApiAssets) {
        if ($script:ReleaseAssets -notcontains $Asset) {
            return @{ Status = "missing_asset"; Hash = $null; Checksums = $Checksums }
        }
        if ($script:ReleaseAssets -notcontains "SHA256SUMS.txt") {
            return @{ Status = "unverified_legacy"; Hash = $null; Checksums = $null }
        }
        return @{ Status = "checksum_error"; Hash = $null; Checksums = $Checksums }
    }

    # API 不可达：只要有证据表明该版本存在校验清单，就拒绝未校验下载
    if ($null -ne $Checksums -or $script:ReleaseHasChecksumsTag -eq $Tag -or $script:ChecksumsState -eq "incomplete") {
        return @{ Status = "checksum_error"; Hash = $null; Checksums = $Checksums }
    }
    return @{ Status = "unverified_legacy"; Hash = $null; Checksums = $null }
}

# 下载 Release 资产并校验（zip 与 vsix 都是 zip 格式）：镜像出错时可能返回 200 + HTML 错误页，先看魔数 PK；
# 有校验清单时比对 SHA256，不一致换源。成功返回字节数组，全部失败返回 $null
function Get-VerifiedAsset([string]$Tag, [string]$Asset, $Checksums) {
    $hasKnownSums = ($script:ReleaseHasChecksumsTag -eq $Tag -or ($script:ReleaseAssetsTag -eq $Tag -and $script:ReleaseAssets -contains "SHA256SUMS.txt"))
    $expected = if ($Checksums -and $Checksums.ContainsKey($Asset)) { [string]$Checksums[$Asset] } else { "" }
    if (($null -ne $Checksums -or $hasKnownSums) -and $expected -notmatch '^[A-F0-9]{64}$') {
        Write-Err ((T "ChecksumMissing") -f $Tag, $Asset)
        return $null
    }
    Write-Info ((T "Downloading") -f $Asset)
    $result = Invoke-Sources -Target "https://github.com/$($script:Repo)/releases/download/$Tag/$Asset" -State $expected -Validate {
        param($b, $hash)
        if ($b.Length -lt 4 -or $b[0] -ne 0x50 -or $b[1] -ne 0x4B) { return (T "NotZip") }
        if ($hash -and (Get-Sha256Hex $b) -ne $hash) { return (T "HashMismatch") }
        return ""
    }
    if (-not $result) {
        Write-Err ((T "DownloadFailed") -f $Asset)
        return $null
    }
    if ($expected) { Write-Ok ((T "Verified") -f $result.Source) } else { Write-Dim ((T "NotVerified") -f $result.Source) }
    return , $result.Bytes
}

# 下载并解压发布包到 %LOCALAPPDATA%\antigravity-proxy\<tag>\<variant>-win-<arch>，返回包目录；失败返回空串
function Install-ReleasePackage([string]$Tag, [string]$Variant, [string]$Arch, $Checksums) {
    $asset = "antigravity-proxy-$Tag-$Variant-win-$Arch.zip"
    $bytes = Get-VerifiedAsset -Tag $Tag -Asset $asset -Checksums $Checksums
    if (-not $bytes) { return "" }

    $pkgDir = Join-Path $script:Root "$Tag\$Variant-win-$Arch"
    $zipPath = Join-Path $script:Root "$asset.download"
    New-Item -ItemType Directory -Path $script:Root -Force | Out-Null
    [IO.File]::WriteAllBytes($zipPath, $bytes)
    try {
        # 重新安装同一版本时先清空，避免旧文件残留
        if (Test-Path -LiteralPath $pkgDir) { Remove-Item -LiteralPath $pkgDir -Recurse -Force }
        New-Item -ItemType Directory -Path $pkgDir -Force | Out-Null
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $pkgDir)
    } finally {
        Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
    }
    Write-Dim ((T "Extracted") -f $pkgDir)

    # v2.4 及更早的发布包不含 doctor.ps1：从仓库主分支取（同样走直连 + 镜像）
    $doctor = Join-Path $pkgDir "doctor.ps1"
    if (-not (Test-Path -LiteralPath $doctor -PathType Leaf)) {
        Write-Dim (T "DoctorFallback")
        $raw = Invoke-Sources -Target "https://raw.githubusercontent.com/$($script:Repo)/main/scripts/doctor.ps1" -Validate {
            param($b)
            if ([Text.Encoding]::UTF8.GetString($b) -match 'function Invoke-Setup') { return "" }
            return "not doctor.ps1"
        }
        if (-not $raw) {
            Write-Err (T "DoctorMissing")
            return ""
        }
        # 原样写入字节，保留 UTF-8 BOM（PS 5.1 依赖 BOM 识别中文）
        [IO.File]::WriteAllBytes($doctor, $raw.Bytes)
    }
    return $pkgDir
}

# ---------------------------------------------------------------------------
# 产品检测
# ---------------------------------------------------------------------------

# Key 区分产品（ide = Antigravity IDE、desktop = 桌面客户端、cli = Antigravity CLI），配套插件按 Key 检测；
# Variant 只表示下载哪个补丁包：IDE 与桌面客户端都用 ide 包（version.dll），CLI 用 cli 包
$script:Pf86 = ${env:ProgramFiles(x86)}
$script:ProductDefs = @(
    [pscustomobject]@{ Key = "ide"; Name = "Antigravity IDE"; Exe = "Antigravity IDE.exe"; Proc = "Antigravity IDE"; Variant = "ide"
        Dirs = @(@((Join-Path $env:LOCALAPPDATA "Programs\Antigravity IDE"), (Join-Path $env:ProgramFiles "Antigravity IDE"), $(if ($script:Pf86) { Join-Path $script:Pf86 "Antigravity IDE" })) | Where-Object { $_ }) },
    [pscustomobject]@{ Key = "desktop"; Name = "Antigravity"; Exe = "Antigravity.exe"; Proc = "Antigravity"; Variant = "ide"
        Dirs = @(@((Join-Path $env:LOCALAPPDATA "Programs\Antigravity"), (Join-Path $env:ProgramFiles "Antigravity"), $(if ($script:Pf86) { Join-Path $script:Pf86 "Antigravity" })) | Where-Object { $_ }) },
    [pscustomobject]@{ Key = "cli"; Name = "Antigravity CLI"; Exe = "agy.exe"; Proc = "agy"; Variant = "cli"
        Dirs = @((Join-Path $env:LOCALAPPDATA "agy\bin"), (Join-Path $env:LOCALAPPDATA "Programs\Antigravity CLI"), (Join-Path $env:ProgramFiles "Antigravity CLI")) }
)

function Test-PathUnder([string]$Path, [string]$Parent) {
    $p = $Path.TrimEnd('\') + '\'
    return $p.StartsWith($Parent.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)
}

# 读 PE 头判断架构，避免把 x86 补丁放进 x64 程序目录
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

# 仅允许 WinGet 这类单层文件软链。PowerShell 5.1 的硬链接也有 Target，不能据此改选目录。
function Resolve-RealPath([string]$Path) {
    if ($Path -notmatch '^[a-z]:[\\/]') { return '' }
    try {
        if ([IO.DriveInfo]::new($Path).DriveType -notin 'Fixed', 'Removable', 'Ram') { return '' }
        $Path = [IO.Path]::GetFullPath($Path)
        $parent = [IO.Path]::GetDirectoryName($Path)
        Assert-LocalPath $parent
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item.LinkType -eq 'SymbolicLink') {
            $targets = @($item.Target)
            if ($targets.Count -ne 1 -or [string]::IsNullOrWhiteSpace($targets[0])) { return '' }
            $target = $targets[0]
            if (-not [IO.Path]::IsPathRooted($target)) {
                $target = [IO.Path]::Combine($parent, $target)
            }
            if ($target -notmatch '^[a-z]:[\\/]' -or
                [IO.DriveInfo]::new($target).DriveType -notin 'Fixed', 'Removable', 'Ram') { return '' }
            $Path = [IO.Path]::GetFullPath($target)
            Assert-LocalPath $Path
            $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        }
        if (-not $item -or $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return '' }
        return $Path
    } catch { return '' }
}

function Resolve-ProductDir($Def, [string]$Dir) {
    if ($Dir -notmatch '^[a-z]:[\\/].') { return '' }
    try {
        $Dir = [IO.Path]::GetFullPath($Dir)
        $ideManaged = Join-Path $env:USERPROFILE '.gemini'
        if (Test-PathUnder $Dir $ideManaged) { return '' }
        $exe = Resolve-RealPath ([IO.Path]::Combine($Dir, $Def.Exe))
        # 只接受同名可执行文件，不能用链接目标旁的另一个同名文件推断安装归属。
        if (-not $exe -or [IO.Path]::GetFileName($exe) -ne $Def.Exe) { return '' }
        $realDir = [IO.Path]::GetDirectoryName($exe)
        Assert-LocalPath $realDir
        if (Test-PathUnder $realDir $ideManaged) { return '' }
        return $realDir
    } catch { return '' }
}

function Find-ProductDir($Def, [switch]$AllMatches, [string[]]$ExtraDirs = @()) {
    $candidates = New-Object System.Collections.Generic.List[string]
    # 正在运行的进程最能代表用户实际使用的安装
    Get-Process -Name $Def.Proc -ErrorAction SilentlyContinue | ForEach-Object {
        try { if ($_.Path) { $candidates.Add((Split-Path -Parent $_.Path)) } } catch { }
    }
    if ($Def.Key -eq "cli") {
        Get-Command -Name "agy.exe" -CommandType Application -All -ErrorAction SilentlyContinue |
            ForEach-Object { $candidates.Add((Split-Path -Parent $_.Source)) }
    }
    foreach ($d in $Def.Dirs) { $candidates.Add($d) }
    # 普通安装复用经 Assert-LocalPath 校验过的注册表安装路径；维护模式继续由 Get-MaintenanceTargets 传入 $ExtraDirs。
    if (-not $AllMatches) {
        if ($null -eq $script:RegistryInstallDirs) { $script:RegistryInstallDirs = @(Get-RegistryInstallDirs) }
        foreach ($d in $script:RegistryInstallDirs) { $candidates.Add($d) }
    }
    foreach ($d in $ExtraDirs) { $candidates.Add($d) }

    foreach ($dir in $candidates) {
        $realDir = Resolve-ProductDir $Def $dir
        if (-not $realDir) { continue }
        if (-not $AllMatches) { return $realDir }
        # 维护模式不通过软链扩大清理范围。
        if ($realDir -eq [IO.Path]::GetFullPath($dir).TrimEnd('\')) { $realDir }
    }
    if (-not $AllMatches) { return "" }
}

function Read-JsonSafe([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
    try { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) } catch { return $null }
}

# 目标对应配套插件的一行状态（与 doctor.ps1 的 Get-IdeExtensionState / Get-DesktopPluginState 口径一致，此处只读、只显示）
function Get-CompanionStatus($Target) {
    switch ($Target.Def.Key) {
        "ide" {
            $folder = ".antigravity-ide"
            $product = Read-JsonSafe (Join-Path $Target.Dir "resources\app\product.json")
            if ($product -and $product.dataFolderName -and ([string]$product.dataFolderName) -notmatch '[\\/:*?<>|]') { $folder = [string]$product.dataFolderName }
            $extDir = Join-Path $env:USERPROFILE (Join-Path $folder "extensions")
            $version = ""
            foreach ($e in @(Read-JsonSafe (Join-Path $extDir "extensions.json"))) {
                if ($e -and $e.identifier -and ([string]$e.identifier.id) -ieq "yuaotian.antigravity-proxy") {
                    $path = if ($e.location -and $e.location.fsPath) { [string]$e.location.fsPath } else { "" }
                    if (-not $path -or (Test-Path -LiteralPath $path -PathType Container)) { $version = [string]$e.version }
                }
            }
            return "{0}: {1}" -f (T "PluginIde"), $(if ($version) { "v$version" } else { T "PluginNone" })
        }
        "desktop" {
            $manifest = Read-JsonSafe (Join-Path $env:USERPROFILE ".gemini\config\plugins\antigravity-proxy-monitor\plugin.json")
            $ok = $manifest -and ([string]$manifest.name) -eq "antigravity-proxy-monitor"
            return "{0}: {1}" -f (T "PluginDesktop"), $(if ($ok) { "v" + [string]$manifest.version } else { T "PluginNone" })
        }
        default { return (T "PluginNa") }
    }
}

function New-Target($Def, [string]$Dir) {
    return [pscustomobject]@{ Def = $Def; Dir = $Dir; Arch = (Get-PeArch (Join-Path $Dir $Def.Exe)) }
}

function Find-Targets {
    if (-not [string]::IsNullOrWhiteSpace($InstallDir)) {
        $dir = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\')
        foreach ($def in $script:ProductDefs) {
            $realDir = Resolve-ProductDir $def $dir
            if ($realDir) { return @(New-Target $def $realDir) }
        }
        Write-Err ((T "InstallDirBad") -f $dir)
        return @()
    }
    Write-Info (T "Detecting")
    $found = @()
    foreach ($def in $script:ProductDefs) {
        $dir = Find-ProductDir $def
        if ($dir) { $found += New-Target $def $dir }
    }
    if ($found.Count -eq 0) { Write-Err (T "NoneFound") }
    return $found
}

function Select-Targets($Targets) {
    for ($i = 0; $i -lt $Targets.Count; $i++) {
        $t = $Targets[$i]
        Write-Host ("  [{0}] {1,-16} {2,-6} {3}" -f ($i + 1), $t.Def.Name, $t.Arch, $t.Dir)
        Write-Host ("        {0}" -f (Get-CompanionStatus $t)) -ForegroundColor DarkGray
    }
    if ($Product -and $Product -ne "all") {
        $picked = @($Targets | Where-Object { $_.Def.Key -eq $Product })
        if ($picked.Count -eq 0) { Write-Err ((T "ProductMissing") -f $Product) }
        return $picked
    }
    if ($Product -eq "all" -or $Yes -or $Targets.Count -eq 1) { return $Targets }

    $answer = Read-Answer (T "SelectPrompt")
    if ($null -eq $answer) { return @() }
    if ([string]::IsNullOrWhiteSpace($answer)) { return $Targets }
    $picked = @()
    foreach ($token in ($answer -split '[,，\s]+')) {
        $n = 0
        if ([int]::TryParse($token, [ref]$n) -and $n -ge 1 -and $n -le $Targets.Count) {
            if ($picked -notcontains $Targets[$n - 1]) { $picked += $Targets[$n - 1] }
        }
    }
    if ($picked.Count -eq 0) { Write-Warn (T "NothingSelected") }
    return $picked
}

function Get-RunningFrom($Target) {
    return @(Get-Process -Name $Target.Def.Proc -ErrorAction SilentlyContinue | Where-Object {
        try { $_.Path -and (Test-PathUnder (Split-Path -Parent $_.Path) $Target.Dir) } catch { $false }
    })
}

# 清理旧版本目录（每次安装一份，只增不删）：只处理 $script:Root 下形如 v1.2.3 的目录；
# 保留本次版本、其余版本中最新的一个（上一版本），以及 doctor-state.json 记录的源目录所在版本（doctor -Action Repair 要用）
function Remove-OldPackages([string]$KeepTag) {
    try {
        $keep = @{ $KeepTag.ToLowerInvariant() = $true }
        $state = Read-JsonSafe (Join-Path $script:Root "doctor-state.json")
        $sources = @()
        if ($state -and $state.sources) { $sources = @($state.sources | ForEach-Object { [string]$_.source_dir } | Where-Object { $_ }) }
        $dirs = @(Get-ChildItem -LiteralPath $script:Root -Directory -ErrorAction Stop | Where-Object { $_.Name -match '^v\d+(\.\d+)+$' })
        # 版本号无法解析时整体放弃清理（异常落到 catch），宁可留着也不误删
        $older = @($dirs | Where-Object { -not $keep.ContainsKey($_.Name.ToLowerInvariant()) } | Sort-Object { [version]$_.Name.Substring(1) } -Descending)
        if ($older.Count -gt 0) { $keep[$older[0].Name.ToLowerInvariant()] = $true }
        foreach ($d in $dirs) {
            if ($keep.ContainsKey($d.Name.ToLowerInvariant())) { continue }
            if (@($sources | Where-Object { Test-PathUnder $_ $d.FullName }).Count -gt 0) { continue }
            Remove-Item -LiteralPath $d.FullName -Recurse -Force -ErrorAction SilentlyContinue
            if (-not (Test-Path -LiteralPath $d.FullName)) { Write-Dim ((T "PrunedOld") -f $d.Name) }
        }
    } catch { }
}

# ---------------------------------------------------------------------------
# 卸载和 Lite 迁移共用的本地维护逻辑。在线入口也可以是内存中的脚本块，不能依赖仓库里的其它文件。
# ---------------------------------------------------------------------------

$script:AgpHome = Join-Path $env:USERPROFILE '.gemini\antigravity-proxy'
$script:IdeId = 'yuaotian.antigravity-proxy'
$script:ObsoleteId = '^yuaotian\.antigravity-proxy-\d+(?:\.\d+)+(?:[-+][a-z0-9.-]+)?$'
$script:DesktopId = 'antigravity-proxy-monitor'
$script:Utf8Strict = [Text.UTF8Encoding]::new($false, $true)

# 安装记录和插件登记只能作为线索。所有写入都要在已选根目录内，拒绝系统目录、联接及符号链接。
function Assert-LocalPath([string]$Path, [string]$Parent = '') {
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    if ($full -notmatch '^[A-Za-z]:\\[^:]+$' -or
        $full -match '[. ](\\|$)' -or (Test-PathUnder $full $env:SystemRoot)) { throw ((T 'UnsafePath') -f $Path) }
    if ($Parent) {
        $rootDir = [IO.Path]::GetFullPath($Parent).TrimEnd('\')
        if ($full -eq $rootDir -or -not (Test-PathUnder $full $rootDir)) { throw ((T 'UnsafePath') -f $Path) }
    }
    for ($p = $full; $p.Length -gt 3; $p = [IO.Path]::GetDirectoryName($p)) {
        # 每个插件文件都要复查祖先，直接读属性避免逐层重复调用 PowerShell 提供程序。不存在的路径属性为 -1。
        $attrs = [IO.FileInfo]::new($p).Attributes
        if ([int]$attrs -ne -1 -and ($attrs -band [IO.FileAttributes]::ReparsePoint)) {
            throw ((T 'UnsafePath') -f $p)
        }
    }
}

# 先检查一层再下钻，避免 -Recurse 穿过插件目录内的联接。
function Assert-LocalTree([string]$Dir, [string]$Parent) {
    Assert-LocalPath $Dir $Parent
    $resolved = (Resolve-Path -LiteralPath $Dir).ProviderPath
    if ($resolved -ne [IO.Path]::GetFullPath($Dir)) { throw ((T 'UnsafePath') -f $Dir) }
    foreach ($item in Get-ChildItem -LiteralPath $Dir -Force) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw ((T 'UnsafePath') -f $item.FullName) }
        if ($item.PSIsContainer) { Assert-LocalTree $item.FullName $Dir }
    }
}

# 复用本地路径校验遍历 Uninstall 注册表，供普通安装与维护模式共用（避免未校验路径进入维护范围）。
function Get-RegistryInstallDirs {
    $dirs = New-Object System.Collections.Generic.List[string]
    foreach ($key in @('HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
        $entries = Get-ItemProperty -Path "$key\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue
        foreach ($entry in $entries) {
            $dir = ([string]$entry.InstallLocation).Trim().Trim('"').Trim()
            if ($entry.DisplayName -notlike '*Antigravity*' -or $dir -notmatch '^[a-z]:[\\/][^:*?"<>|]+$') { continue }
            try { $dir = [IO.Path]::GetFullPath($dir); Assert-LocalPath $dir } catch { continue }
            $dirs.Add($dir)
            if (Test-Path -LiteralPath $dir -PathType Container) {
                try {
                    Get-ChildItem -LiteralPath $dir -Directory -ErrorAction Stop | ForEach-Object {
                        try { Assert-LocalPath $_.FullName; $dirs.Add($_.FullName) } catch { }
                    }
                } catch { }
            }
        }
    }
    return $dirs.ToArray()
}

function Get-MaintenanceTargets($State) {
    # 与 doctor 的发现范围对齐，但不把注册表路径或 state 里的 source_dir 直接传给清理函数。
    $extra = @((Join-Path $env:LOCALAPPDATA 'Antigravity'))
    if (${env:ProgramFiles(x86)}) {
        foreach ($name in @('Antigravity', 'Antigravity IDE', 'Antigravity CLI')) { $extra += Join-Path ${env:ProgramFiles(x86)} $name }
    }
    foreach ($record in @($State.sources)) {
        if ($record.install_dir -match '^[a-z]:[\\/].') { $extra += [IO.Path]::GetFullPath($record.install_dir) }
    }
    $extra += @(Get-RegistryInstallDirs)
    $explicit = if ($InstallDir) { [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') } else { '' }
    $seen = @{}
    foreach ($def in $script:ProductDefs) {
        $dirs = @(Find-ProductDir $def -AllMatches -ExtraDirs $extra)
        # 不给 IDE 托管的 agy 新增部署；只有历史手动指定过该目录且仍有补丁时，才单列为维护目标。
        if ($def.Key -eq 'cli') {
            $managed = Join-Path $env:USERPROFILE '.gemini\bin'
            if ($managed -in @($State.sources | Where-Object { $_.variant -eq 'cli' } | ForEach-Object { $_.install_dir }) -and
                (Test-Path -LiteralPath (Join-Path $managed 'agy.exe') -PathType Leaf) -and
                (Test-Path -LiteralPath (Join-Path $managed 'antigravity_proxy.dll') -PathType Leaf)) { $dirs += $managed }
        }
        if ($explicit -and (Test-Path -LiteralPath (Join-Path $explicit $def.Exe) -PathType Leaf)) { $dirs += $explicit }
        foreach ($dir in $dirs) {
            $full = [IO.Path]::GetFullPath($dir).TrimEnd('\')
            if ($seen.ContainsKey($full)) {
                if ($seen[$full] -ne $def.Key -and (-not $explicit -or $full -eq $explicit)) { throw ((T 'UnsafePath') -f $full) }
                continue
            }
            $seen[$full] = $def.Key
            # 旧启动器还会同步内置 bin；仅当有旧补丁时才纳入，避免给未部署的内置 CLI 新增补丁。
            if ($def.Key -ne 'cli') {
                $bin = Join-Path $full 'resources\app\extensions\antigravity\bin'
                if ((Test-Path -LiteralPath (Join-Path $bin 'antigravity_proxy.dll') -PathType Leaf) -or
                    (Test-Path -LiteralPath (Join-Path $bin 'dbghelp.dll') -PathType Leaf)) { $extra += $bin }
            }
            New-Target $def $full
        }
    }
}

function Assert-MaintenanceIdle($Scope) {
    foreach ($target in $Scope.Targets) {
        Assert-LocalPath $target.Dir
        Assert-LocalPath (Join-Path $target.Dir $target.Def.Exe) $target.Dir
        if (-not (Test-Path -LiteralPath (Join-Path $target.Dir $target.Def.Exe) -PathType Leaf)) { throw ((T 'InstallDirBad') -f $target.Dir) }
        if (@(Get-RunningFrom $target).Count) { throw ((T 'Busy') -f $target.Dir) }
    }
    # 安装器结束前恢复器仍可能补写旧 DLL；维护模式即使指定 -Yes 也不强退任何进程。
    if ($Scope.Desktop) {
        $filter = "(Name='powershell.exe' OR Name='pwsh.exe') AND CommandLine LIKE '%restore-after-update.ps1%' OR Name='node.exe' AND CommandLine LIKE '%antigravity-proxy-monitor%server.js%' OR ExecutablePath LIKE '%antigravity-updater%'"
        if (Get-CimInstance -ClassName Win32_Process -Filter $filter) { throw ((T 'Busy') -f 'Antigravity') }
    }
}

# 读取原始 UTF-8 文本（包括 BOM）。恢复时不能把整个宿主清单反序列化再写出。
function Read-ManagedText([string]$Path, [long]$MaxBytes = 16MB) {
    Assert-LocalPath $Path
    if ((Get-Item -LiteralPath $Path -Force).Length -gt $MaxBytes) { throw ((T 'InvalidData') -f $Path) }
    return $script:Utf8Strict.GetString([IO.File]::ReadAllBytes($Path))
}

# 只切分顶层成员，跳过字符串里的逗号、括号和转义。保留原文，避免修改嵌套同名键和其它插件的数据。
function Get-JsonMembers([string]$Text) {
    $json = $Text.TrimStart([char]0xfeff)
    if ($json -notmatch '^\s*[\[{]') { throw (T 'InvalidJson') }
    # 解析器的原始错误可能包含整份用户配置，错误信息只报告清单异常。
    try { $null = ConvertFrom-Json -InputObject $json -ErrorAction Stop } catch { throw (T 'InvalidJson') }
    $depth = 0
    foreach ($tok in [regex]::Matches($Text, '"(?:[^"\\]|\\.)*"|[{}\[\],]')) {
        if ($tok.Value[0] -eq '"') { continue }
        if ($tok.Value -in @('{','[')) {
            if ($depth -eq 0) { $start = $tok.Index + 1; $isObject = $tok.Value -eq '{' }
            $depth++
            continue
        }
        if ($depth -eq 1) {
            $raw = $Text.Substring($start, $tok.Index - $start)
            if ($raw.Trim()) {
                $key = ''
                $prefix = 0
                if ($isObject) {
                    $field = [regex]::Match($raw, '^\s*"((?:[^"\\]|\\.)*)"\s*:\s*')
                    if (-not $field.Success) { throw (T 'InvalidJson') }
                    $key = $field.Groups[1].Value.Replace('\/', '/')
                    $prefix = $field.Length
                }
                [pscustomobject]@{ Key = $key; Raw = $raw; Value = $raw.Substring($prefix); At = $start + $prefix }
            }
            $start = $tok.Index + 1
        }
        if ($tok.Value -ne ',') { $depth-- }
    }
}

# 对齐 ClientHookLogic.hpp，只认归档顶层已打包的 package.json，拒绝越界或过大的记录。
function Read-DesktopPackage([string]$Path) {
    Assert-LocalPath $Path
    $bad = (T 'InvalidData') -f $Path
    $reader = [IO.BinaryReader]::new([IO.File]::OpenRead($Path))
    try {
        if ($reader.ReadUInt32() -ne 4) { throw $bad }
        $headerSize = [long]$reader.ReadUInt32()
        $payload = [long]$reader.ReadUInt32()
        $length = [long]$reader.ReadUInt32()
        if ($length -lt 1 -or $length -gt 32MB -or $payload -lt ($length + 4) -or $headerSize -lt ($payload + 4)) { throw $bad }
        $header = $script:Utf8Strict.GetString($reader.ReadBytes($length)) | ConvertFrom-Json
        $pkg = $header.files.'package.json'
        if ($pkg.unpacked -or $pkg.offset -isnot [string] -or $pkg.offset -notmatch '^\d{1,15}$' -or
            ($pkg.size -isnot [long] -and $pkg.size -isnot [int]) -or $pkg.size -le 0 -or $pkg.size -gt 1MB) { throw $bad }
        $offset = 8L + $headerSize + [long]$pkg.offset
        if ($offset + $pkg.size -gt $reader.BaseStream.Length) { throw $bad }
        $reader.BaseStream.Position = $offset
        $bytes = $reader.ReadBytes($pkg.size)
        if ($bytes.Length -ne $pkg.size) { throw $bad }
        return [pscustomobject]@{ Offset = $offset; Text = $script:Utf8Strict.GetString($bytes); Header = $header; Size = $reader.BaseStream.Length }
    } finally { $reader.Dispose() }
}

# 同目录副本校验后再原子替换。ASAR 只在副本上等长恢复，写入中断不会损坏现有文件。
function Write-RestoredJson([string]$Path, [string]$Before, [string]$After, $Archive = $null, [switch]$BackupOnce) {
    Assert-LocalPath $Path
    $null = ConvertFrom-Json -InputObject $After.TrimStart([char]0xfeff) -ErrorAction Stop
    $tmp = $Path + '.agp-' + [guid]::NewGuid().ToString('N') + '.tmp'
    $previous = $tmp + '.previous'
    $bad = (T 'RestoreFailed') -f $Path
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    try {
        if ($Archive) {
            $bytes = $script:Utf8Strict.GetBytes($After)
            if ($bytes.Length -ne $script:Utf8Strict.GetByteCount($Before)) { throw $bad }
            [IO.File]::Copy($Path, $tmp)
            $copy = Read-DesktopPackage $tmp
            if ($copy.Offset -ne $Archive.Offset -or $copy.Size -ne $Archive.Size -or -not $copy.Text.Equals($Before)) { throw $bad }
            $fs = [IO.File]::Open($tmp, 'Open', 'Write', 'None')
            try {
                $fs.Position = $copy.Offset
                $fs.Write($bytes, 0, $bytes.Length)
                $fs.Flush($true)
            } finally { $fs.Dispose() }
            if (-not (Read-DesktopPackage $tmp).Text.Equals($After)) { throw $bad }
        } else {
            if (-not (Read-ManagedText $Path).Equals($Before)) { throw $bad }
            if ($BackupOnce) {
                # Sidecar 属于共享配置；沿用 sidecarConfig.js 每日首次修改前的备份规则。
                $bak = $Path + '.bak-agp-' + (Get-Date -Format 'yyyyMMdd')
                if (-not (Test-Path -LiteralPath $bak)) { [IO.File]::Copy($Path, $bak) }
            }
            [IO.File]::WriteAllText($tmp, $After, $script:Utf8Strict)
        }
        if (-not $hash -or (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $hash) { throw $bad }
        [IO.File]::Replace($tmp, $Path, $previous)
        try {
            $back = if ($Archive) { (Read-DesktopPackage $Path).Text } else { Read-ManagedText $Path }
            if (-not $back.Equals($After)) { throw $bad }
        } catch {
            [IO.File]::Replace($previous, $Path, [NullString]::Value)
            throw $bad
        }
        Remove-Item -LiteralPath $previous -Force
    } finally {
        if (Test-Path -LiteralPath $tmp -PathType Leaf) { Remove-Item -LiteralPath $tmp -Force }
    }
}

# 预检和实际删除之间可能有应用更新。只删除仍与预览一致的文件；目录只尝试删空目录。
function Add-Removal($Plan, [string]$Root, [string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return }
    Assert-LocalPath $Path $Root
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw ((T 'UnsafePath') -f $Path) }
    $hash = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if (-not $hash) { throw ((T 'Busy') -f $Path) }
    $Plan.Remove[$Path] = @{ Parent = $Root; Hash = $hash }
}

# 文件名本身不作为归属证明；只读源码生成的头注释，绝不运行残留脚本。
function Add-HookRemoval($Plan, [string]$Dir, [string]$Name) {
    $path = Join-Path $Dir $Name
    # PatchFileUtil 的原子写若在替换前中断，可能只留下带相同头注释的临时副本。
    $tmp = "$path.agp-tmp"
    if ((Test-Path -LiteralPath $tmp -PathType Leaf) -and (Read-ManagedText $tmp 1MB) -match '^\uFEFF?//[^\r\n]*antigravity-proxy[^\r\n]*version\.dll') {
        Add-Removal $Plan $Dir $tmp
    }
    if (-not (Test-Path -LiteralPath $path)) { return }
    $text = Read-ManagedText $path 1MB
    if ($text -notmatch '^(?:\uFEFF)?//[^\r\n]*antigravity-proxy[^\r\n]*version\.dll' -and
        $text -notmatch '(?m)^// agp-original-main: ') { throw ((T 'NotOurs') -f $path) }
    Add-Removal $Plan $Dir $path
    if ($text -cmatch '(?m)^// agp-original-main: ([^\r\n]+)') { return $Matches[1] }
}

# 两份原入口记录均存在时必须一致。仅还原本项目的 main，不把旧版本的整份清单写回新客户端。
function Add-EntryRestore($Plan, [string]$Path, [string]$Marker, [string]$Backup, [switch]$Asar) {
    $bad = (T 'RestoreFailed') -f $Path
    $archive = $null
    if ($Asar) {
        $archive = Read-DesktopPackage $Path
        $text = $archive.Text
        $expected = '../agp-m.cjs'
    } else {
        $text = Read-ManagedText $Path 1MB
        $expected = './out/agp-summary-entry.mjs'
    }
    try { $pkg = ConvertFrom-Json -InputObject $text.TrimStart([char]0xfeff) } catch { throw $bad }
    if ($pkg -isnot [pscustomobject]) { throw $bad }
    if ($pkg.main -cne $expected) {
        # 已升级的宿主可能只剩过期备份；仍引用本项目脚本的非标准入口交给用户检查。
        if (($null -ne $pkg.main -and $pkg.main -isnot [string]) -or [string]$pkg.main -match 'agp-(summary-entry|summary-hook|client-hook|client-entry|m)\.[cm]?js') { throw $bad }
        return
    }
    $field = @(Get-JsonMembers $text | Where-Object { $_.Key -ceq 'main' })
    if ($field.Count -ne 1 -or -not $field[0].Value.StartsWith('"' + $expected + '"', [StringComparison]::Ordinal)) { throw $bad }
    # 两种入口记录都不参与启动，按保留策略留在原位置。
    $original = $Marker
    if (Test-Path -LiteralPath $Backup -PathType Leaf) {
        Assert-LocalPath $Backup
        $saved = Read-JsonSafe $Backup
        if ($saved.main -is [string] -and (-not $Asar -or $saved.agpClientHook -eq 1)) {
            if ($Marker -and $Marker -cne $saved.main) { throw $bad }
            if ($Asar -or -not $Marker) { $original = $saved.main }
        }
    }
    if (-not $original -or $original.Contains('..') -or $original -match '(^|/)agp-(summary-entry|summary-hook|client-hook|client-entry|m)\.[cm]?js$') { throw $bad }
    $pad = 0
    if ($Asar) {
        # agp-m.backup.json 只记原始 main；和 RestoreAsarMain 一样校验引号后的填充，保持归档长度不变。
        $relative = $original -creplace '^\./', ''
        if ($relative.Length -gt 200 -or $relative -cnotmatch '^[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)*\.(?:js|mjs|cjs)$') { throw $bad }
        $node = $archive.Header
        foreach ($part in $relative.Split('/')) { $node = $node.files.$part }
        if (-not $node -or $null -eq $node.size) { throw $bad }
        if ($node.unpacked) {
            $unpacked = Join-Path "$Path.unpacked" $relative
            Assert-LocalPath $unpacked "$Path.unpacked"
            if (-not (Test-Path -LiteralPath $unpacked -PathType Leaf)) { throw $bad }
        }
        $pad = $original.Length - $expected.Length
        if ($pad -lt 0 -or -not $field[0].Value.StartsWith('"' + $expected + '"' + (' ' * $pad), [StringComparison]::Ordinal)) { throw $bad }
    } else {
        if ($original -cnotmatch '^\./out/([A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:js|mjs|cjs))$' -or $Matches[1].Length -gt 64) { throw $bad }
        $appDir = Split-Path -Parent $Path
        $file = Join-Path $appDir $original
        Assert-LocalPath $file $appDir
        if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw $bad }
    }
    $at = $field[0].At
    $after = $text.Substring(0, $at) + '"' + $original + '"' + $text.Substring($at + $expected.Length + 2 + $pad)
    if ((ConvertFrom-Json -InputObject $after.TrimStart([char]0xfeff)).main -cne $original) { throw $bad }
    if ($Asar) {
        # 归档带有原始清单的摘要时，用它再排除从其它客户端版本拿到的过期入口记录。
        $integrity = $archive.Header.files.'package.json'.integrity
        if ($integrity.algorithm -eq 'SHA256' -and $integrity.hash -and
            (Get-Sha256Hex $script:Utf8Strict.GetBytes($after)) -ne $integrity.hash) { throw $bad }
    }
    $Plan.Edits.Add(@{ Path = $Path; Before = $text; After = $after; Archive = $archive })
}

function Add-HostRestore($Plan, $Target) {
    if ($Target.Def.Key -eq 'cli') { return }
    $res = Join-Path $Target.Dir 'resources'
    $app = Join-Path $res 'app'
    $pkg = Join-Path $app 'package.json'
    $count = $Plan.Remove.Count
    if ($Target.Def.Key -eq 'ide') {
        $out = Join-Path $app 'out'
        $marker = Add-HookRemoval $Plan $out 'agp-summary-entry.mjs'
        $null = Add-HookRemoval $Plan $out 'agp-summary-hook.cjs'
        if (Test-Path -LiteralPath $pkg -PathType Leaf) {
            Add-EntryRestore $Plan $pkg $marker "$pkg.agp-backup"
        } elseif ($count -ne $Plan.Remove.Count) { throw ((T 'RestoreFailed') -f $pkg) }
        return
    }
    $asar = Join-Path $res 'app.asar'
    $marker = Add-HookRemoval $Plan $res 'agp-m.cjs'
    $null = Add-HookRemoval $Plan $res 'agp-client-hook.cjs'
    if (Test-Path -LiteralPath $asar -PathType Leaf) {
        Add-EntryRestore $Plan $asar $marker (Join-Path $res 'agp-m.backup.json') -Asar
    }
    # overlay 和 asar 可能存在切换中断的残留。只撤销带本项目标记的覆盖清单，先清清单再清脚本。
    if (Test-Path -LiteralPath $pkg) {
        Assert-LocalPath $pkg $res
        $overlay = Read-JsonSafe $pkg
        if ($overlay.agpClientHook -eq 1 -and $overlay.main -ceq 'agp-client-entry.cjs') {
            Add-Removal $Plan $app $pkg
        } elseif ($overlay.agpClientHook -or $overlay.main -match 'agp-' -or
            (Test-Path -LiteralPath (Join-Path $app 'agp-client-entry.cjs')) -or (Test-Path -LiteralPath (Join-Path $app 'agp-client-hook.cjs'))) {
            throw ((T 'NotOurs') -f $pkg)
        }
    }
    $null = Add-HookRemoval $Plan $app 'agp-client-entry.cjs'
    $null = Add-HookRemoval $Plan $app 'agp-client-hook.cjs'
    if ($count -ne $Plan.Remove.Count) {
        if (-not (Test-Path -LiteralPath $asar -PathType Leaf)) { throw ((T 'RestoreFailed') -f $asar) }
        if ($Plan.Remove.Contains($pkg) -or $Plan.Remove.Contains((Join-Path $app 'agp-client-entry.cjs'))) { $Plan.EmptyDirs[$app] = $res }
    }
}

# 只认本项目构建时留下的组合标识。version.dll / dbghelp.dll 是常用文件名，不能按名称或架构直接删。
function Test-ProjectBinary([string]$Path, [string]$Name) {
    Assert-LocalPath $Path
    if ((Get-Item -LiteralPath $Path -Force).Length -gt 64MB -or (Get-PeArch $Path) -notin @('x64','x86')) { return $false }
    $bytes = [IO.File]::ReadAllBytes($Path)
    if ($bytes.Length -lt 64 -or $bytes[0] -ne 77 -or $bytes[1] -ne 90) { return $false }
    $pe = [BitConverter]::ToInt32($bytes, 60)
    if ($pe -lt 64 -or $pe -gt ($bytes.Length - 6) -or [BitConverter]::ToUInt32($bytes, $pe) -ne 0x4550) { return $false }
    # 同时识别源码中的窄字符日志与 UTF-16 文件名，始终只读二进制，不加载待卸载的模块。
    $text = [Text.Encoding]::ASCII.GetString($bytes).Replace([string][char]0, '')
    switch ($Name) {
        'dbghelp.dll' { return $text.Contains('\antigravity_proxy.dll') -and $text.Contains('\dbghelp.dll') }
        'agy-acp-proxy.exe' { return $text.Contains('agy-acp-proxy') -and $text.Contains('antigravity_proxy.dll') }
        'AntigravityLauncher.exe' { return $text.Contains('Antigravity-Proxy') -and $text.Contains('app_path.txt') }
        default { return $text.Contains('Antigravity-Proxy DLL') -and ($text.Contains('AntigravityProxy_LogFileMutex') -or $text.Contains('antigravity-proxy-logs')) }
    }
}

function Test-ProjectVsix([string]$Path) {
    Assert-LocalPath $Path
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [IO.Compression.ZipFile]::OpenRead($Path)
    try {
        $metadata = $zip.GetEntry('extension/package.json')
        if (-not $metadata -or $metadata.Length -gt 1MB) { return $false }
        $reader = [IO.StreamReader]::new($metadata.Open())
        try { $id = $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
        return ($id.publisher -eq 'yuaotian' -and $id.name -eq 'antigravity-proxy')
    } finally { $zip.Dispose() }
}

function Get-PatchNames([string]$Variant) {
    if ($Variant -eq 'cli') { return @('dbghelp.dll','antigravity_proxy.dll','agy-acp-proxy.exe') }
    return @('version.dll')
}

# 旧副本可能是此前被替换的第三方文件；按和当前文件相同的规则逐个核验，永远不把它当成原版还原。
function Add-PatchRemovals($Plan, [string]$Dir, [string[]]$Names, [switch]$Active) {
    if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { return }
    Assert-LocalPath $Dir
    foreach ($name in $Names) {
        $pattern = '^' + [regex]::Escape($name) + '(?:\.agp-old-(?:\d{14}|\d{17})|\.doctor-[a-f0-9]{8}\.tmp|\.agp-\d+-\d+\.tmp|\.agp-(?:tmp|restore))?$'
        foreach ($item in Get-ChildItem -LiteralPath $Dir -File -Filter "$name*" -Force) {
            if ($item.Name -notmatch $pattern) { continue }
            $path = $item.FullName
            $ours = if ($name.EndsWith('.vsix')) { Test-ProjectVsix $path } else { Test-ProjectBinary $path $name }
            if (-not $ours -and $Plan.PayloadHashes.Count) {
                $ours = $Plan.PayloadHashes[(Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash] -eq $name
            }
            if (-not $ours) {
                if ($Active -and $item.Name -eq $name) { throw ((T 'NotOurs') -f $path) }
                $Plan.Preserved.Add($path)
                continue
            }
            Add-Removal $Plan $Dir $path
        }
    }
}

# 精确剔除所选记录，其它成员沿用原始 JSON（包括长整数和未知字段），数组即使只剩一项也仍是数组。
function Remove-JsonRows([string]$Text, [scriptblock]$Drop) {
    $rows = @(Get-JsonMembers $Text)
    $keep = @(foreach ($row in $rows) { if (-not (& $Drop $row)) { $row.Raw } })
    if ($keep.Count -eq $rows.Count) { return $Text }
    $open = $Text.IndexOfAny([char[]]'[{')
    return $Text.Substring(0, $open + 1) + ($keep -join ',') + $Text.Substring($Text.TrimEnd().Length - 1)
}

function Add-RegistryEdit($Plan, [string]$Path, [string]$Key, [scriptblock]$Drop) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return }
    $text = Read-ManagedText $Path
    if ($Key -eq 'sidecars' -and -not $text.Contains($script:DesktopId)) { return }
    try { $members = @(Get-JsonMembers $text | Where-Object { $_.Key -ceq $Key }) }
    catch { throw ((T 'InvalidData') -f $Path) }
    if (-not $members.Count) { return }
    if ($members.Count -ne 1) { throw ((T 'InvalidData') -f $Path) }
    $member = $members[0]
    $opening = if ($Key -eq 'sidecars') { '{' } else { '[' }
    if (-not $member.Value.StartsWith($opening)) { throw ((T 'InvalidData') -f $Path) }
    $clean = Remove-JsonRows $member.Value $Drop
    if ($clean -ceq $member.Value) { return }
    $after = $text.Substring(0, $member.At) + $clean + $text.Substring($member.At + $member.Value.Length)
    $Plan.Edits.Add(@{ Path = $Path; Before = $text; After = $after; BackupOnce = ($Key -eq 'sidecars') })
}

function Get-ExtensionRoots($Targets) {
    # 与 IdeExtensionPrompt.cpp 的路径优先级相同，既支持便携模式，也支持 IDE 已经卸掉的残留。
    if ($ExtensionsDir) { return [IO.Path]::GetFullPath($ExtensionsDir).TrimEnd('\') }
    if ($env:VSCODE_PORTABLE) { return (Join-Path $env:VSCODE_PORTABLE 'extensions') }
    $folders = @(foreach ($target in $Targets) {
        if ($target.Def.Key -ne 'ide') { continue }
        $productJson = Read-JsonSafe (Join-Path $target.Dir 'resources\app\product.json')
        $folder = [string]$productJson.dataFolderName
        if (-not $folder -or $folder -match '[\\/:*?"<>|]' -or $folder -in @('.','..')) { $folder = '.antigravity-ide' }
        $folder
    })
    if ($folders.Count -eq 0) { $folders = @('.antigravity-ide') }
    foreach ($folder in ($folders | Sort-Object -Unique)) { Join-Path $env:USERPROFILE "$folder\extensions" }
}

# 以安装清单标识核对插件。只移除打包的程序目录和入口；配置、未知顶层文件、插件数据均留在原处。
function Add-PluginFiles($Plan, [string]$Dir, [switch]$Desktop) {
    if (-not (Test-Path -LiteralPath $Dir -PathType Container)) { return }
    $parent = Split-Path -Parent $Dir
    Assert-LocalTree $Dir $parent
    # 上次卸载后用户额外放的非程序文件可能让目录保留下来；不要把它重新视为已安装插件。
    $entries = @(Get-ChildItem -LiteralPath $Dir -Force)
    if (-not @($entries | Where-Object { $_.Name -in @('plugin.json','package.json','server.js','extension.js','hooks.json') }).Count) {
        Add-PatchRemovals $Plan (Join-Path $Dir 'payload') @('version.dll','agy-acp-proxy.exe') -Active
        Add-PatchRemovals $Plan (Join-Path $Dir 'payload\desktop-plugin\payload') @('version.dll') -Active
        return
    }
    if ($Desktop) {
        $metadata = Read-JsonSafe (Join-Path $Dir 'plugin.json')
        if ($metadata.name -cne $script:DesktopId) { throw ((T 'NotOurs') -f $Dir) }
        $folders = @('assets','media','payload','rules','shared','sidecars')
        $top = '^(?:plugin\.json|mcp_config\.json|hooks\.json|rules\.json|panel-desktop\.css|(?:server|ui-builder|desktop-bridge|usage-client|desktop-summary|activity-tools|activity-hook|proxy-console|panel-bridge|patch-guard|self-update)\.js)$'
    } else {
        $metadata = Read-JsonSafe (Join-Path $Dir 'package.json')
        if ($metadata.publisher -ne 'yuaotian' -or $metadata.name -ne 'antigravity-proxy') { throw ((T 'NotOurs') -f $Dir) }
        $folders = @('lib','media','payload')
        $top = '^(?:extension\.js|package(?:\.nls(?:\.[a-z-]+)?)?\.json|license\.txt|readme(?:\.[a-z-]+)?\.md|changelog\.md|\.vsixmanifest)$'
    }
    foreach ($item in $entries) {
        if ($item.PSIsContainer -and $item.Name -in $folders) {
            $Plan.EmptyDirs[$item.FullName] = $Dir
            foreach ($child in Get-ChildItem -LiteralPath $item.FullName -Force -Recurse) {
                if ($child.PSIsContainer) { $Plan.EmptyDirs[$child.FullName] = $Dir; continue }
                # 即使用户把自定义配置或笔记留在资源目录，也不按扩展名一概删除。
                if ($child.Extension -notmatch '^\.(?:js|cjs|mjs|css|ttf|woff2?|png|svg|html|dll|exe)$' -and
                    $child.FullName -notmatch '\\(?:i18n-dict\\[a-z-]+\.json|payload\\config\.json|(?:plugin|mcp_config|hooks|sidecar)\.json|(?:AGENTS|README)\.md|(?:LICENSE(?:-CODE)?|README)\.txt)$') { continue }
                if ($child.Extension -in @('.dll','.exe')) {
                    if ($child.Name -notin @('version.dll','agy-acp-proxy.exe') -or $child.Directory.Name -ne 'payload') { throw ((T 'NotOurs') -f $child.FullName) }
                    $Plan.PayloadHashes[(Get-FileHash -LiteralPath $child.FullName -Algorithm SHA256).Hash] = $child.Name
                }
                Add-Removal $Plan $Dir $child.FullName
            }
        } elseif (-not $item.PSIsContainer -and $item.Name -match $top) { Add-Removal $Plan $Dir $item.FullName }
    }
    $Plan.EmptyDirs[$Dir] = $parent
}

function Add-IdeExtensions($Plan, $Scope) {
    $ide = @($Scope.AllTargets | Where-Object { $_.Def.Key -eq 'ide' })
    foreach ($rootDir in Get-ExtensionRoots $ide) {
        if (-not (Test-Path -LiteralPath $rootDir -PathType Container)) { continue }
        Assert-LocalPath $rootDir
        $dirs = @{}
        $list = Join-Path $rootDir 'extensions.json'
        $obsolete = Join-Path $rootDir '.obsolete'
        $pending = $false
        if (Test-Path -LiteralPath $obsolete -PathType Leaf) {
            $pending = @(Get-JsonMembers (Read-ManagedText $obsolete) | Where-Object { $_.Key -match $script:ObsoleteId }).Count -gt 0
        }
        $registered = $false
        if (Test-Path -LiteralPath $list) {
            $text = Read-ManagedText $list
            if ($text.TrimStart([char]0xfeff).TrimStart()[0] -ne '[') { throw ((T 'InvalidData') -f $list) }
            foreach ($row in Get-JsonMembers $text) {
                $entry = $row.Raw | ConvertFrom-Json
                if ($entry.identifier.id -ne $script:IdeId) { continue }
                $registered = $true
                $path = [string]$entry.location.fsPath
                if (-not $path -and $entry.relativeLocation) { $path = Join-Path $rootDir $entry.relativeLocation }
                if ($path) {
                    $path = [IO.Path]::GetFullPath($path).TrimEnd('\')
                    if ((Split-Path -Parent $path) -ne $rootDir -or
                        ((Split-Path -Leaf $path) -notmatch $script:ObsoleteId -and (Split-Path -Leaf $path) -ne $script:IdeId)) { throw ((T 'UnsafePath') -f $path) }
                    $dirs[$path] = $true
                }
            }
        }
        # .obsolete 只代表待删除；即使已不在活动清单中，旧版本的两层 DLL 也要核对。
        foreach ($dir in Get-ChildItem -LiteralPath $rootDir -Directory -Force -Filter "$($script:IdeId)*") {
            if ($dir.Name -eq $script:IdeId -or $dir.Name -match $script:ObsoleteId) { $dirs[$dir.FullName] = $true }
        }
        if ($registered -or $pending -or $dirs.Count) {
            $before = $Plan.Remove.Count
            foreach ($dir in $dirs.Keys) { Add-PluginFiles $Plan $dir }
            if (-not $registered -and -not $pending -and $Plan.Remove.Count -eq $before) { continue }
            if (-not $Scope.Ide -or $Scope.OtherIde) { throw ((T 'Shared') -f $rootDir) }
            $owner = $ide | Where-Object { $rootDir -in @(Get-ExtensionRoots @($_)) } | Select-Object -First 1
            $Plan.Extensions.Add(@{ RootDir = $rootDir; IdeDir = [string]$owner.Dir; Registered = ($registered -and $Plan.Remove.Count -gt $before) })
        }
    }
}

# 先用 IDE 支持的卸载接口；没有宿主或旧版不支持时仅注销这个 ID。随后仍检查待删版本及其实际文件。
function Unregister-IdeExtension($Extension) {
    $dir = $Extension.RootDir
    if ($Extension.Registered -and $Extension.IdeDir) {
        # 与 desktop-link-core.js 一致，只走 IDE 自带命令行，路径以数组传递，不经 cmd 拼接。
        $exe = Join-Path $Extension.IdeDir 'Antigravity IDE.exe'
        $cli = Join-Path $Extension.IdeDir 'resources\app\out\cli.js'
        Assert-LocalPath $cli $Extension.IdeDir
        if ((Test-Path -LiteralPath $cli -PathType Leaf) -and (Get-AuthenticodeSignature -LiteralPath $exe).Status -eq 'Valid') {
            $cliArgs = @('--extensions-dir', $dir)
            if ($UserDataDir) { $cliArgs += @('--user-data-dir', [IO.Path]::GetFullPath($UserDataDir)) }
            $prev = $ErrorActionPreference
            $oldNodeMode = $env:ELECTRON_RUN_AS_NODE
            try {
                $ErrorActionPreference = 'Continue'
                $env:ELECTRON_RUN_AS_NODE = '1'
                $help = & $exe $cli --help 2>&1 | Out-String
                if ($LASTEXITCODE -eq 0 -and $help -match '--uninstall-extension\b') {
                    & $exe $cli --uninstall-extension $script:IdeId @cliArgs 2>&1 | Out-Null
                    if ($LASTEXITCODE -ne 0) { throw ((T 'RestoreFailed') -f $dir) }
                }
            } finally {
                $env:ELECTRON_RUN_AS_NODE = $oldNodeMode
                $ErrorActionPreference = $prev
            }
        }
    }
    foreach ($name in @('extensions.json','.obsolete')) {
        $path = Join-Path $dir $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
        $text = Read-ManagedText $path
        if ($name -eq 'extensions.json') {
            $clean = Remove-JsonRows $text { param($r) ($r.Raw | ConvertFrom-Json).identifier.id -eq $script:IdeId }
        } else {
            $clean = Remove-JsonRows $text { param($r) $r.Key -match $script:ObsoleteId }
        }
        if ($clean -cne $text) { Write-RestoredJson $path $text $clean }
    }
}

# 用户级守护和安装目录相互独立，单独卸载 DLL 后它们可能补回完整版。这里只清程序与失效登记。
function Add-CompanionCleanup($Plan, $Scope) {
    if ($Scope.Ide -or ($Scope.Desktop -and $Scope.OtherIde)) { Add-IdeExtensions $Plan $Scope }
    if ($Scope.Desktop) {
        $plugin = Join-Path $env:USERPROFILE ".gemini\config\plugins\$($script:DesktopId)"
        $guard = Join-Path $script:Root 'client-guard'
        if ($Scope.OtherDesktop -and ((Test-Path -LiteralPath $plugin) -or (Test-Path -LiteralPath $guard))) {
            throw ((T 'Shared') -f $plugin)
        }
        Add-PluginFiles $Plan $plugin -Desktop
        Add-PatchRemovals $Plan $guard @('version.dll') -Active
        $restorer = Join-Path $guard 'restore-after-update.ps1'
        if (Test-Path -LiteralPath $restorer -PathType Leaf) {
            if ((Read-ManagedText $restorer 1MB) -notmatch '^\uFEFF?# Antigravity Proxy：客户端更新恢复器') { throw ((T 'NotOurs') -f $restorer) }
            Add-Removal $Plan $guard $restorer
        }
        # 守护目录完全由本项目的 DLL / 桌面插件创建：除 DLL 外的暂存配置也要清掉，
        # 其中的 config.json 是安装目录配置的副本，可能含代理账号密码，不能留到卸载之后。
        foreach ($name in @('config.json', 'default-config.json')) {
            $snapshot = Join-Path $guard $name
            if (-not (Test-Path -LiteralPath $snapshot -PathType Leaf)) { continue }
            # 只接受 JSON 快照；内容是别的东西说明不是本项目写的，按归属不明报错留待人工核对
            try { $null = Read-ManagedText $snapshot 1MB | ConvertFrom-Json } catch { throw ((T 'NotOurs') -f $snapshot) }
            Add-Removal $Plan $guard $snapshot
        }
        # 快照写到一半中断时留下的临时文件（config.json.<pid>.tmp）
        foreach ($tmp in Get-ChildItem -LiteralPath $guard -File -Filter 'config.json.*.tmp' -ErrorAction SilentlyContinue) {
            Add-Removal $Plan $guard $tmp.FullName
        }
        $Plan.EmptyDirs[$guard] = $script:Root
        if (-not $Scope.OtherDesktop) {
            Add-RegistryEdit $Plan (Join-Path $env:USERPROFILE '.gemini\config\config.json') 'sidecars' {
                param($r) $r.Key -ceq 'antigravity-proxy-monitor/i18n-injector'
            }
        }
    }
    $bridges = @()
    if ($Scope.Ide -and -not $Scope.OtherIde) { $bridges += 'summary-bridge' }
    if ($Scope.Desktop -and -not $Scope.OtherDesktop) { $bridges += 'desktop-summary-bridge' }
    foreach ($name in $bridges) {
        $dir = Join-Path $script:AgpHome $name
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        Assert-LocalPath $dir $script:AgpHome
        foreach ($file in Get-ChildItem -LiteralPath $dir -File -Filter 'bridge-*.json') {
            if ($file.Name -match '^bridge-(\d{1,9})\.json$' -and -not (Get-Process -Id ([int]$Matches[1]) -ErrorAction SilentlyContinue)) {
                Add-Removal $Plan $dir $file.FullName
            }
        }
    }
    if ($bridges.Count -eq 2) {
        # 旧的 client-hook.json 含用户偏好，不能按新版纯翻译登记处理。
        $reg = Join-Path $script:AgpHome 'client-i18n-hook.json'
        if ((Read-JsonSafe $reg).i18n.core -match 'antigravity-proxy.*i18n-engine-core\.js$') { Add-Removal $Plan $script:AgpHome $reg }
    }
}

# 在插件暂存、更新与备份目录里只检查固定位置的载荷，不清空整份备份或用户数据。
function Get-CacheChildren([string]$Root, [string]$Pattern) {
    if (-not (Test-Path -LiteralPath $Root -PathType Container)) { return }
    Assert-LocalPath $Root
    foreach ($child in Get-ChildItem -LiteralPath $Root -Directory -Force) {
        if ($child.Name -match $Pattern) {
            Assert-LocalPath $child.FullName $Root
            $child.FullName
        }
    }
}

# IDE 的用户数据根目录：便携版走 --user-data-dir，与插件和 doctor 的算法保持一致。
function Get-IdeUserRoot {
    if ($UserDataDir) { return [IO.Path]::GetFullPath($UserDataDir) }
    if ($env:VSCODE_PORTABLE) { return (Join-Path $env:VSCODE_PORTABLE 'user-data') }
    return (Join-Path $env:APPDATA 'Antigravity IDE')
}

function Add-CacheRemovals($Plan, $Scope) {
    $tagPattern = '^v\d+\.\d+(?:\.\d+)?$'
    $vsix = 'antigravity-proxy.vsix'
    $protected = @($Scope.State.sources | Where-Object { $_.install_dir -notin $Scope.StateDirs -and $_.source_dir } | ForEach-Object { [IO.Path]::GetFullPath($_.source_dir) })
    foreach ($tagDir in Get-CacheChildren $script:Root $tagPattern) {
        if ($Scope.Ide -and -not $Scope.OtherIde) { Add-PatchRemovals $Plan $tagDir @($vsix) }
        foreach ($pkg in Get-CacheChildren $tagDir '^(ide|cli)(?:-lite)?-win-x(?:64|86)$') {
            if ($Lite -and (Split-Path -Leaf $pkg) -match '-lite-win-') { continue }
            if (@($protected | Where-Object { Test-PathUnder $_ $pkg }).Count) { continue }
            $variant = (Split-Path -Leaf $pkg).Split('-')[0]
            if ($variant -eq 'cli' -and (-not $Scope.Cli -or $Scope.OtherCli)) { continue }
            if ($variant -eq 'ide' -and ($Scope.OtherIde -or $Scope.OtherDesktop -or -not ($Scope.Ide -or $Scope.Desktop))) { continue }
            # 解压缓存里的启动器套件同样是本项目产物，与 DLL 一起清
            Add-LauncherFiles $Plan $pkg
            $names = @(Get-PatchNames $variant)
            if ($variant -eq 'ide') {
                # 兼容曾把 VSIX 放在包根目录的版本。
                Add-PatchRemovals $Plan $pkg @($vsix)
                $names += $vsix
            }
            Add-PatchRemovals $Plan (Join-Path $pkg $variant) $names
        }
    }
    if ($Scope.Desktop -and -not $Scope.OtherDesktop) {
        foreach ($rootDir in @($script:Root, $script:AgpHome)) {
            foreach ($stage in Get-CacheChildren (Join-Path $rootDir 'desktop-plugin-src') '^(?:[0-9a-f]{16}|[0-9a-f]{64})$') {
                # doctor 以 plugin.json 判断缓存可复用，单删 DLL 会令后续完整版安装取到不完整的缓存。
                Add-PluginFiles $Plan $stage -Desktop
            }
        }
        foreach ($bak in Get-CacheChildren (Join-Path $script:AgpHome 'plugin-backup') '^(?:doctor-\d{8}-\d{6}|\d{14}-[0-9a-f]{4})$') {
            Add-PatchRemovals $Plan (Join-Path $bak "$($script:DesktopId)\payload") @('version.dll')
            Add-PatchRemovals $Plan (Join-Path $bak 'payload') @('version.dll')
        }
        # 插件的跨进程状态与自更新锁：维护模式已确认插件进程不在运行，可以安全清掉。
        foreach ($name in @('desktop-plugin-update.json', 'desktop-plugin-update.lock')) {
            $stateFile = Join-Path $script:AgpHome $name
            if (Test-Path -LiteralPath $stateFile -PathType Leaf) { Add-Removal $Plan $script:AgpHome $stateFile }
        }
    }
    $updateRoots = @()
    if ($Scope.Desktop -and -not $Scope.OtherDesktop) { $updateRoots += Join-Path $script:AgpHome 'desktop-plugin-updates' }
    if ($Scope.Ide -and -not $Scope.OtherIde) {
        $updateRoots += Join-Path (Get-IdeUserRoot) "User\globalStorage\$($script:IdeId)\updates"
    }
    foreach ($updates in $updateRoots) {
        foreach ($dir in Get-CacheChildren $updates $tagPattern) {
            $tag = Split-Path -Leaf $dir
            Add-PatchRemovals $Plan $dir @("antigravity-proxy-$tag-ide-extension-win-x64.vsix", "antigravity-proxy-$tag-ide-extension-win-x86.vsix")
            $payload = Join-Path $dir 'extract\extension\payload'
            $extracted = Split-Path -Parent $payload
            if (Test-Path -LiteralPath (Join-Path $extracted 'package.json') -PathType Leaf) {
                Add-PluginFiles $Plan $extracted
            } else {
                Add-PatchRemovals $Plan $payload @('version.dll','agy-acp-proxy.exe')
                Add-PatchRemovals $Plan (Join-Path $payload 'desktop-plugin\payload') @('version.dll')
            }
        }
    }
}

# 恢复翻译插件留下的快捷方式参数；清单给出的路径也要限定在桌面/开始菜单且目标仍指向所选客户端。
function Get-ShortcutRoots {
    foreach ($name in @('Desktop','Programs','CommonDesktopDirectory','CommonPrograms')) {
        $folder = [Environment]::GetFolderPath($name)
        if ($folder) { $folder }
    }
    Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'
}

# 启动器套件：发布包目录里的 launcher\AntigravityLauncher.exe 及其状态文件（图标、语言偏好、更新脚本），
# 以及包根目录的 app_path.txt / agy_path.txt。调用方已确认启动器属于本项目、绑定目录在本次范围内。
function Add-LauncherFiles($Plan, [string]$Pkg) {
    $launcherDir = Join-Path $Pkg 'launcher'
    $root = if (Test-Path -LiteralPath $launcherDir -PathType Container) { $launcherDir } else { $Pkg }
    $exe = Join-Path $root 'AntigravityLauncher.exe'
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or -not (Test-ProjectBinary $exe 'AntigravityLauncher.exe')) { return }
    Add-Removal $Plan $root $exe
    foreach ($name in @('lang.pref', 'antigravity.ico')) {
        $path = Join-Path $root $name
        if (Test-Path -LiteralPath $path -PathType Leaf) { Add-Removal $Plan $root $path }
    }
    # update-patch.ps1 由启动器生成，只在内容能确认与本项目有关时删
    $update = Join-Path $root 'update-patch.ps1'
    if ((Test-Path -LiteralPath $update -PathType Leaf) -and (Read-ManagedText $update 1MB) -match 'Antigravity') {
        Add-Removal $Plan $root $update
    }
    # 包根目录的绑定记录：只在值是空或盘符路径时处理，避免误删同名的其它文件
    foreach ($name in @('app_path.txt', 'agy_path.txt')) {
        $binding = Join-Path $Pkg $name
        if (-not (Test-Path -LiteralPath $binding -PathType Leaf)) { continue }
        $value = (Read-ManagedText $binding 64KB).TrimStart([char]0xfeff).Trim()
        if ($value -eq '' -or $value -match '^[A-Za-z]:\\') { Add-Removal $Plan $Pkg $binding }
    }
    if ($root -ne $Pkg) { $Plan.EmptyDirs[$root] = $Pkg }
}

function Add-ShortcutCleanup($Plan, $Scope) {
    if (-not ($Scope.Ide -or $Scope.Desktop)) { return }
    $roots = @(Get-ShortcutRoots)
    $paths = @{}
    $manifest = Join-Path $script:AgpHome 'shortcut-backup.json'
    if ($Scope.Desktop -and -not $Scope.OtherDesktop -and (Test-Path -LiteralPath $manifest)) {
        Assert-LocalPath $manifest $script:AgpHome
        $saved = Read-JsonSafe $manifest
        foreach ($row in $saved.patched) {
            if ($row.path -and $row.original -is [string] -and $row.original -notmatch '--remote-debugging-port') { $paths[$row.path] = 'patched' }
        }
        foreach ($p in $saved.created) { if ($p -is [string]) { $paths[$p] = 'created' } }
    }
    foreach ($rootDir in $roots) {
        foreach ($name in @('Antigravity (代理).lnk','Antigravity (Proxy).lnk','Antigravity (Прокси).lnk','Antigravity.lnk')) {
            $p = Join-Path $rootDir $name
            if (-not $paths.ContainsKey($p) -and (Test-Path -LiteralPath $p -PathType Leaf)) { $paths[$p] = 'launcher' }
        }
    }
    if (-not $paths.Count) { return }
    $shell = New-Object -ComObject WScript.Shell
    try {
        foreach ($p in $paths.Keys) {
            if ($p -notmatch '^[a-z]:\\.+\.lnk$') { continue }
            $file = [IO.Path]::GetFullPath($p)
            $allowed = $roots | Where-Object { Test-PathUnder $file $_ } | Select-Object -First 1
            if (-not $allowed -or -not (Test-Path -LiteralPath $file -PathType Leaf)) { continue }
            Assert-LocalPath $file $allowed
            $link = $shell.CreateShortcut($file)
            $target = $link.TargetPath
            if (-not $target) { continue }
            if ((Split-Path -Leaf $target) -eq 'AntigravityLauncher.exe') {
                if (-not (Test-Path -LiteralPath $target -PathType Leaf) -or -not (Test-ProjectBinary $target 'AntigravityLauncher.exe')) { continue }
                $pkg = Split-Path -Parent $target
                if ((Split-Path -Leaf $pkg) -eq 'launcher') { $pkg = Split-Path -Parent $pkg }
                $binding = Join-Path $pkg 'app_path.txt'
                if (-not $Scope.All -and (-not (Test-Path -LiteralPath $binding) -or (Read-ManagedText $binding 64KB).TrimStart([char]0xfeff).Trim() -notin $Scope.Dirs)) { continue }
                if ($Lite -and (Test-Path -LiteralPath (Join-Path $pkg 'README-LITE.md'))) { continue }
                Add-Removal $Plan $allowed $file
                # 快捷方式已确认指向本项目启动器且绑定目录在本范围内，启动器套件本身也一并清掉
                Add-LauncherFiles $Plan $pkg
            } elseif ($paths[$p] -ne 'launcher' -and (Split-Path -Leaf $target) -eq 'Antigravity.exe' -and (Split-Path -Parent $target) -in $Scope.Dirs) {
                $before = [string]$link.Arguments
                $after = ($before -creplace '(^| +)--remote-debugging-port=0(?= |$)', '').Trim()
                if ($after -ceq $before.Trim()) { continue }
                if ($paths[$p] -eq 'created' -and -not $after -and (Split-Path -Leaf $file) -eq 'Antigravity.lnk') {
                    Add-Removal $Plan $allowed $file
                } else { $Plan.Shortcuts.Add(@{ File = $file; Target = $target; Before = $before; After = $after }) }
            }
        }
    } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell) }
}

function Get-MaintenanceScope {
    Assert-LocalPath $script:Root
    if ($UserDataDir) { Assert-LocalPath $UserDataDir }
    if ($ExtensionsDir) { Assert-LocalPath $ExtensionsDir }
    $statePath = Join-Path $script:Root 'doctor-state.json'
    Assert-LocalPath $statePath $script:Root
    $state = Read-JsonSafe $statePath
    if ((Test-Path -LiteralPath $statePath) -and -not $state) { throw ((T 'InvalidData') -f $statePath) }
    $allTargets = @(Get-MaintenanceTargets $state)
    $wanted = if ($InstallDir) { [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') } else { '' }
    $targets = @($allTargets | Where-Object {
        (-not $wanted -or $_.Dir -eq $wanted) -and (-not $Product -or $Product -eq 'all' -or $_.Def.Key -eq $Product)
    })
    if ($wanted -and -not $targets.Count) { throw ((T 'InstallDirBad') -f $wanted) }
    if ($Lite -and -not $targets.Count) { throw (T 'NoneFound') }
    $all = -not $wanted -and (-not $Product -or $Product -eq 'all')
    $scope = @{ All = $all; State = $state; AllTargets = $allTargets; Targets = $targets; Dirs = @($targets | ForEach-Object { $_.Dir }); LiteFiles = @{} }
    $scope.StateDirs = @($scope.Dirs)
    if ($Uninstall -and $all) {
        # 宿主先被用户卸掉时，只撤回指向本脚本版本缓存的失效绑定；绝不据此删除记录指向的外部文件。
        foreach ($record in @($state.sources)) {
            if (-not $record.source_dir -or $record.install_dir -notmatch '^[a-z]:[\\/].') { continue }
            $src = [IO.Path]::GetFullPath($record.source_dir)
            if ((Test-PathUnder $src $script:Root) -and $src.Substring($script:Root.Length) -match '^\\v\d+\.\d+(?:\.\d+)?\\(ide|cli)(?:-lite)?-win-x(?:64|86)\\\1$' -and
                -not (Test-Path -LiteralPath $record.install_dir)) { $scope.StateDirs += $record.install_dir }
        }
    }
    foreach ($key in @('ide','desktop','cli')) {
        $scope[$key] = $all -or $Product -eq $key -or @($targets | Where-Object { $_.Def.Key -eq $key }).Count -gt 0
        $scope["Other$key"] = @($allTargets | Where-Object { $_.Def.Key -eq $key -and $_.Dir -notin $scope.Dirs }).Count -gt 0
    }
    return $scope
}

function Keep-VerifiedLiteFiles($Plan, $Scope) {
    # 同版本重跑时保留已与本次校验包逐字节一致的文件，不要先删再补。
    foreach ($path in $Scope.LiteFiles.Keys) {
        if ($Plan.Remove[$path].Hash -eq $Scope.LiteFiles[$path]) { $Plan.Remove.Remove($path) }
    }
}

function New-MaintenancePlan($Scope) {
    $plan = @{
        Edits = [Collections.Generic.List[object]]::new(); Shortcuts = [Collections.Generic.List[object]]::new()
        Remove = [ordered]@{}; EmptyDirs = @{}; PayloadHashes = @{}; Extensions = [Collections.Generic.List[object]]::new()
        Preserved = [Collections.Generic.List[string]]::new()
    }
    Assert-MaintenanceIdle $Scope
    foreach ($target in $Scope.Targets) {
        if ($Lite -and $target.Arch -notin @('x64','x86')) { throw ((T 'ArchSkip') -f $target.Def.Name, $target.Arch) }
        if ($Lite) {
            $config = Join-Path $target.Dir 'config.json'
            Assert-LocalPath $config $target.Dir
            if (Test-Path -LiteralPath $config -PathType Container) { throw ((T 'UnsafePath') -f $config) }
            if ((Test-PathUnder $script:Root $target.Dir) -or (Test-PathUnder $target.Dir $script:Root)) { throw ((T 'UnsafePath') -f $target.Dir) }
        }
        Add-HostRestore $plan $target
    }
    Add-CompanionCleanup $plan $Scope
    Add-ShortcutCleanup $plan $Scope
    foreach ($target in $Scope.Targets) {
        $names = @(Get-PatchNames $target.Def.Variant)
        if ($target.Def.Variant -eq 'ide') { $names += @('antigravity-proxy.vsix','agy-acp-proxy.exe') }
        Add-PatchRemovals $plan $target.Dir $names -Active
        # 手动复制或旧版混装的另一产品 DLL 只在归属明确时处理，不触碰宿主自带的调试库。
        $other = if ($target.Def.Variant -eq 'cli') { @('version.dll','antigravity-proxy.vsix') } else { @('dbghelp.dll','antigravity_proxy.dll') }
        Add-PatchRemovals $plan $target.Dir $other
    }
    Add-CacheRemovals $plan $Scope
    if ($Lite) { Keep-VerifiedLiteFiles $plan $Scope } else {
        Add-RegistryEdit $plan (Join-Path $script:Root 'doctor-state.json') 'sources' {
            param($r) ($r.Raw | ConvertFrom-Json).install_dir -in $Scope.StateDirs
        }
    }
    return $plan
}

function Assert-FileAvailable([string]$Path) {
    try { [IO.File]::Open($Path, 'Open', 'ReadWrite', 'None').Dispose() }
    catch { throw ((T 'Busy') -f $Path) }
}

# 下载和确认可能花费较久。动手前重新核对，所有宿主入口恢复并回读后，才可删除任意入口脚本。
function Invoke-CleanupPlan($Plan, $Scope) {
    Assert-MaintenanceIdle $Scope
    $statePath = Join-Path $script:Root 'doctor-state.json'
    foreach ($edit in $Plan.Edits) {
        Assert-LocalPath $edit.Path
        Assert-FileAvailable $edit.Path
        $current = if ($edit.Archive) { (Read-DesktopPackage $edit.Path).Text } else { Read-ManagedText $edit.Path }
        if (-not $current.Equals($edit.Before)) { throw ((T 'Busy') -f $edit.Path) }
    }
    foreach ($path in $Plan.Remove.Keys) {
        Assert-LocalPath $path $Plan.Remove[$path].Parent
        Assert-FileAvailable $path
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $Plan.Remove[$path].Hash) { throw ((T 'Busy') -f $path) }
    }
    foreach ($edit in $Plan.Edits) {
        if ($edit.Path -eq $statePath) { continue }
        Write-Info ((T 'Restoring') -f $edit.Path)
        Write-RestoredJson @edit
    }
    foreach ($shortcut in $Plan.Shortcuts) {
        Assert-LocalPath $shortcut.File
        $shell = New-Object -ComObject WScript.Shell
        try {
            $link = $shell.CreateShortcut($shortcut.File)
            if ($link.TargetPath -ne $shortcut.Target -or $link.Arguments -cne $shortcut.Before) { throw ((T 'Busy') -f $shortcut.File) }
            $link.Arguments = $shortcut.After
            $link.Save()
        } finally { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($shell) }
    }
    foreach ($extension in $Plan.Extensions) { Unregister-IdeExtension $extension }
    Assert-MaintenanceIdle $Scope
    # 若等待确认或卸载期间宿主又把 main 指回钩子，先保住脚本，不留下断开的入口。
    $check = @{ Edits = [Collections.Generic.List[object]]::new(); Remove = [ordered]@{}; EmptyDirs = @{} }
    foreach ($target in $Scope.Targets) {
        Add-HostRestore $check $target
        if ($check.Edits.Count) { throw ((T 'RestoreFailed') -f $target.Dir) }
    }
    foreach ($file in $check.Remove.Keys) {
        if ($Plan.Remove[$file].Hash -ne $check.Remove[$file].Hash) { throw ((T 'Busy') -f $file) }
    }
    foreach ($path in $Plan.Remove.Keys) {
        # IDE 自己的卸载器可能已经删除了这些文件。
        if (-not (Test-Path -LiteralPath $path)) { continue }
        Assert-LocalPath $path $Plan.Remove[$path].Parent
        if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ne $Plan.Remove[$path].Hash) { throw ((T 'Busy') -f $path) }
        Remove-Item -LiteralPath $path -Force -ErrorAction Stop
    }
    foreach ($dir in ($Plan.EmptyDirs.Keys | Sort-Object Length -Descending)) {
        if (-not (Test-Path -LiteralPath $dir -PathType Container)) { continue }
        Assert-LocalPath $dir $Plan.EmptyDirs[$dir]
        if (-not (Get-ChildItem -LiteralPath $dir -Force | Select-Object -First 1)) { [IO.Directory]::Delete($dir, $false) }
    }
    # 最后再撤销修复源，避免中途出错后丢失自定义安装目录的发现依据。
    foreach ($edit in $Plan.Edits) { if ($edit.Path -eq $statePath) { Write-RestoredJson @edit } }
    Assert-MaintenanceClean $Scope
}

function Assert-MaintenanceClean($Scope) {
    # 用同一套只读检查覆盖入口、扩展登记和守护残留，任何一项仍需处理都不能宣告成功或安装 Lite。
    $left = New-MaintenancePlan $Scope
    if ($left.Remove.Count -or $left.Edits.Count -or $left.Extensions.Count -or $left.Shortcuts.Count) {
        $paths = @($left.Remove.Keys) + @($left.Edits | ForEach-Object { $_.Path }) + @($left.Extensions | ForEach-Object { $_.RootDir }) + @($left.Shortcuts | ForEach-Object { $_.File })
        throw ((T 'RestoreFailed') -f ($paths -join ', '))
    }
}

# -Purge：彻底清除本项目写入的用户数据。这些是用户资产而非程序产物，所以不进清理计划，
# 而是单独列出路径、单独确认后再删：安装目录 config.json、配置备份、日志、安装缓存与项目数据目录。
function Get-PurgePaths($Scope) {
    $items = [Collections.Generic.List[object]]::new()
    foreach ($target in $Scope.Targets) {
        $config = Join-Path $target.Dir 'config.json'
        if (Test-Path -LiteralPath $config -PathType Leaf) { $items.Add(@{ Path = $config; Root = $target.Dir }) }
    }
    # 安装缓存 / 日志 / 状态与项目数据目录整树删除；两者都是本项目专用的固定路径。
    foreach ($rootDir in @($script:Root, $script:AgpHome)) {
        Assert-LocalPath $rootDir
        if (Test-Path -LiteralPath $rootDir -PathType Container) {
            $items.Add(@{ Path = $rootDir.TrimEnd('\'); Root = (Split-Path -Parent $rootDir) })
        }
    }
    # IDE 插件的全局存储（配置备份、价格同步、更新缓存）跟随插件归属一并清除。
    if ($Scope.Ide -and -not $Scope.OtherIde) {
        $store = Join-Path (Get-IdeUserRoot) "User\globalStorage\$($script:IdeId)"
        if (Test-Path -LiteralPath $store -PathType Container) { $items.Add(@{ Path = $store; Root = (Split-Path -Parent $store) }) }
    }
    return $items
}

# 只删列出的已知路径：目录先整树校验（遇到联接即中止），删完回读确认，避免报告成功却仍残留。
function Invoke-PurgeData($Items) {
    foreach ($item in @($Items)) {
        $path = $item.Path
        if (-not (Test-Path -LiteralPath $path)) { continue }
        if (Test-Path -LiteralPath $path -PathType Container) {
            Assert-LocalTree $path $item.Root
            # -Recurse -Force 才能删掉只读的日志/缓存文件；上面的整树校验已排除联接，不会删到目录外
            Remove-Item -LiteralPath $path -Recurse -Force -ErrorAction Stop
        } else {
            Assert-LocalPath $path $item.Root
            Remove-Item -LiteralPath $path -Force -ErrorAction Stop
        }
        if (Test-Path -LiteralPath $path) { throw ((T 'RestoreFailed') -f $path) }
        Write-Dim ('  ' + $path)
    }
}

# 与完整版共用下载与校验，但不清空旧缓存、不回退主分支 doctor，也不运行包内的安装向导。
# Lite 区分外层资产名与包内目录：ide-lite-win-x64/ide 或 cli-lite-win-x64/cli。
function Get-LitePackage([string]$Tag, [string]$Variant, [string]$Arch, $Checksums) {
    $key = "$Variant-lite-win-$Arch"
    $asset = "antigravity-proxy-$Tag-$key.zip"
    $bad = (T 'LiteInvalid') -f $asset
    if ($Tag -notmatch '^v\d+\.\d+(?:\.\d+)?$' -or $Variant -notin @('ide','cli') -or $Arch -notin @('x86','x64') -or
        -not $Checksums -or $Checksums[$asset] -notmatch '^[a-f0-9]{64}$') { throw $bad }
    $bytes = Get-VerifiedAsset $Tag $asset $Checksums
    if (-not $bytes) { throw $bad }
    $dir = Join-Path $script:Root "$Tag\$key"
    Assert-LocalPath $dir $script:Root
    $required = @('README-LITE.md', 'doctor.ps1', "$Variant/config.json")
    foreach ($name in Get-PatchNames $Variant) { $required += "$Variant/$name" }
    Add-Type -AssemblyName System.IO.Compression
    $stream = [IO.MemoryStream]::new($bytes, $false)
    $zip = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Read)
    $hashes = @{}
    $pending = @{}
    try {
        foreach ($entry in $zip.Entries) {
            $rel = $entry.FullName.Replace('\','/')
            if ($rel -match '(?:\.vsix$|(?:^|/)desktop-plugin/)' -or ($rel -match '\.dll$' -and $rel -cnotin $required)) { throw $bad }
            if ($rel -cnotin $required) { continue }
            if ($hashes.ContainsKey($rel) -or $entry.Length -le 0 -or $entry.Length -gt 64MB) { throw $bad }
            $dst = Join-Path $dir $rel
            Assert-LocalPath $dst $dir
            $inputStream = $entry.Open()
            $data = [IO.MemoryStream]::new()
            try { $inputStream.CopyTo($data); $content = $data.ToArray() }
            finally { $data.Dispose(); $inputStream.Dispose() }
            if ($rel -eq 'doctor.ps1') {
                # 只解析、不执行。旧版 doctor 如果不支持显式跳过两种插件，则本次迁移不动宿主。
                $scriptText = $script:Utf8Strict.GetString($content).TrimStart([char]0xfeff)
                $parseErrors = $null
                $ast = [Management.Automation.Language.Parser]::ParseInput($scriptText, [ref]$null, [ref]$parseErrors)
                $params = @($ast.ParamBlock.Parameters | ForEach-Object { $_.Name.VariablePath.UserPath })
                if ($parseErrors.Count -or 'SkipExtension' -notin $params -or 'Json' -notin $params) { throw $bad }
            }
            if ($rel -match '/(?:version|antigravity_proxy)\.dll$') {
                # 与 build.ps1 的 Lite 收尾检查一致，不能仅凭文件名接受混入完整版的包。
                $body = [Text.Encoding]::UTF8.GetString($content)
                if (-not $body.Contains('lite 精简版') -or $body -cmatch 'executeJavaScript|agp-m\.cjs|agpClientHook') { throw $bad }
            }
            $hashes[$rel] = Get-Sha256Hex $content
            $candidate = $dst
            if (-not (Test-Path -LiteralPath $candidate)) {
                [void][IO.Directory]::CreateDirectory((Split-Path -Parent $dst))
                $candidate = $dst + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
                $pending[$dst] = $candidate
                [IO.File]::WriteAllBytes($candidate, $content)
            }
            if ((Get-FileHash -LiteralPath $candidate -Algorithm SHA256).Hash -ne $hashes[$rel]) { throw ((T 'LiteInvalid') -f $dst) }
            if ($rel -match '\.(?:dll|exe)$' -and ((Get-PeArch $candidate) -ne $Arch -or -not (Test-ProjectBinary $candidate (Split-Path -Leaf $dst)))) { throw $bad }
        }
        if ($hashes.Count -ne $required.Count) { throw $bad }
        # 全包通过校验才把本次临时文件转正；缺包、错包或损坏时不污染可重试的缓存。
        foreach ($dst in $pending.Keys) {
            Assert-LocalPath $dst $dir
            [IO.File]::Move($pending[$dst], $dst)
        }
    } finally {
        $zip.Dispose(); $stream.Dispose()
        foreach ($tmp in $pending.Values) {
            if (Test-Path -LiteralPath $tmp -PathType Leaf) { Assert-LocalPath $tmp $dir; Remove-Item -LiteralPath $tmp -Force }
        }
    }
    return @{ Dir = $dir; Hashes = $hashes }
}

# 已发布的 Lite 包可能仍会输出插件相关建议；显式跳过两种插件，在线层只取结构化结果中的诊断代码。
function Invoke-PackageDoctor($Target, [string]$PkgDir, [switch]$LiteOnly) {
    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = 'Setup'
    if ($LiteOnly -and (Test-Path -LiteralPath (Join-Path $Target.Dir 'config.json') -PathType Leaf)) { $action = 'Repair' }
    $doctorArgs = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $PkgDir 'doctor.ps1'),
        '-Action', $action, '-InstallDir', $Target.Dir, '-SourceDir', (Join-Path $PkgDir $Target.Def.Variant), '-Yes'
    )
    if ($ProxyPort -gt 0 -and $action -eq 'Setup') { $doctorArgs += @('-ProxyPort', [string]$ProxyPort) }
    if (-not $LiteOnly) {
        & $powershell @doctorArgs | Out-Host
        return $LASTEXITCODE
    }
    $doctorArgs += @('-SkipExtension', '-Json')
    $raw = & $powershell @doctorArgs
    $code = $LASTEXITCODE
    try { $report = ($raw -join "`n") | ConvertFrom-Json } catch { throw ((T 'LiteInvalid') -f $PkgDir) }
    if (-not $report.results -or $report.exit_code -ne $code) { throw ((T 'LiteInvalid') -f $PkgDir) }
    foreach ($finding in $report.results.findings) {
        if ($finding.Level -in @('Warn','Fail')) { Write-Warn ("  {0}: {1}" -f $Target.Dir, $finding.Code) }
    }
    return $code
}

function Install-LiteTarget($Target, $Package) {
    $config = Join-Path $Target.Dir 'config.json'
    $oldHash = if (Test-Path -LiteralPath $config -PathType Leaf) { (Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash }
    foreach ($rel in $Package.Hashes.Keys) {
        $file = Join-Path $Package.Dir $rel
        Assert-LocalPath $file $Package.Dir
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Package.Hashes[$rel]) { throw ((T 'LiteInvalid') -f $file) }
    }
    $code = Invoke-PackageDoctor $Target $Package.Dir -LiteOnly
    if ($code -notin @(0,1)) { throw ((T 'ResultFail') -f $code) }
    $variant = $Target.Def.Variant
    foreach ($name in Get-PatchNames $variant) {
        $file = Join-Path $Target.Dir $name
        Assert-LocalPath $file $Target.Dir
        if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $Package.Hashes["$variant/$name"]) { throw ((T 'LiteInvalid') -f $file) }
    }
    if (-not (Test-Path -LiteralPath $config -PathType Leaf) -or ($oldHash -and (Get-FileHash -LiteralPath $config -Algorithm SHA256).Hash -ne $oldHash)) {
        throw ((T 'RestoreFailed') -f $config)
    }
    # 复查修复来源，防止本次工作正常而下一次 Repair 再用回完整版。
    $statePath = Join-Path $script:Root 'doctor-state.json'
    $bound = @((Read-JsonSafe $statePath).sources | Where-Object { $_.install_dir -eq $Target.Dir -and $_.variant -eq $variant })
    if ($bound.Count -ne 1 -or $bound[0].source_dir -ne (Join-Path $Package.Dir $variant)) { throw ((T 'RestoreFailed') -f $statePath) }
    if ($code -eq 1) { Write-Warn (T 'ResultWarn') } else { Write-Ok ("  Lite: " + (T 'ResultOk')) }
    return $code
}

function Invoke-Maintenance {
    $script:ExitCode = 3
    try {
        if ($Lite) { Write-Info (T 'LiteTitle') } else { Write-Info (T 'UninstallTitle') }
        $scope = Get-MaintenanceScope
        $plan = New-MaintenancePlan $scope
        foreach ($path in $plan.Preserved) { Write-Warn ((T 'NotOurs') -f $path) }
        foreach ($target in $scope.Targets) { Write-Host ("  {0} ({1})  {2}" -f $target.Def.Name, $target.Arch, $target.Dir) }
        foreach ($ext in $plan.Extensions) { Write-Dim ("  {0}  {1}" -f $script:IdeId, $ext.RootDir) }
        foreach ($edit in $plan.Edits) { Write-Dim ('  ' + $edit.Path) }
        foreach ($shortcut in $plan.Shortcuts) { Write-Dim ('  ' + $shortcut.File) }
        foreach ($path in $plan.Remove.Keys) {
            if ($path -match '\.(dll|exe|[cm]js|vsix|lnk|ps1)$|[\\/](plugin|package)\.json$|\.agp-old-') { Write-Dim ('  ' + $path) }
        }
        # -Purge 删除的是用户资产，必须先逐条列出再确认，不能混进程序文件清单
        $purgeItems = @()
        if ($Purge) {
            $purgeItems = @(Get-PurgePaths $scope)
            Write-Host (T 'PurgeData') -ForegroundColor White
            foreach ($item in $purgeItems) { Write-Dim ('  ' + $item.Path) }
        }
        $planKey = if ($Purge) { 'PurgePlan' } elseif ($Lite) { 'LitePlan' } else { 'MaintainPlan' }
        Write-Host ((T $planKey) -f ($plan.Edits.Count + $plan.Shortcuts.Count), $plan.Remove.Count)
        if (-not $Yes -and (Read-Host (T 'ConfirmChange')) -notmatch '^\s*(y|yes|是|д|да)\s*$') {
            Write-Warn (T 'Cancelled')
            $script:ExitCode = 0
            return
        }
        $script:ExitCode = 2
        $packages = @{}
        if ($Lite) {
            # 必须把所有架构的包都准备好；任一下载失败时尚未动宿主或卸载插件。
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
            Initialize-WebProxy
            $tag = Resolve-ReleaseTag
            if (-not $tag) { return }
            $checksums = Get-ReleaseChecksums $tag
            foreach ($t in $scope.Targets) {
                $variant = $t.Def.Variant
                $key = "$variant-lite-win-$($t.Arch)"
                if (-not $packages.ContainsKey($key)) {
                    $liteAsset = "antigravity-proxy-$tag-$key.zip"
                    $check = Resolve-AssetChecksum -Tag $tag -Asset $liteAsset -Checksums $checksums
                    if ($check.Status -ne "verified") { throw ((T 'LiteInvalid') -f $liteAsset) }
                    $checksums = $check.Checksums
                    $packages[$key] = Get-LitePackage $tag $variant $t.Arch $checksums
                }
                foreach ($name in Get-PatchNames $variant) {
                    $scope.LiteFiles[(Join-Path $t.Dir $name)] = $packages[$key].Hashes["$variant/$name"]
                }
            }
            Keep-VerifiedLiteFiles $plan $scope
        }
        Invoke-CleanupPlan $plan $scope
        # 外部编辑器配置归用户管理，只在其可能引用的已部署路径被移除且不会补回时提示。
        foreach ($target in $scope.Targets) {
            $acp = Join-Path $target.Dir 'agy-acp-proxy.exe'
            if ($plan.Remove.Contains($acp) -and -not $scope.LiteFiles.ContainsKey($acp)) { Write-Warn (T 'CheckAcp'); break }
        }
        if (-not $Lite) {
            $purged = $false
            if ($Purge) {
                # -Yes 已表示接受破坏性操作；否则在卸载完成后再单独确认一次
                if ($Yes -or (Read-Host (T 'PurgeConfirm')) -match '^\s*(y|yes|是|д|да)\s*$') {
                    Invoke-PurgeData $purgeItems
                    $purged = $true
                } else {
                    Write-Warn (T 'PurgeKept')
                }
            }
            Write-Ok (T $(if ($purged) { 'UninstalledPurged' } else { 'Uninstalled' }))
            $script:ExitCode = 0
            return
        }
        $result = 0
        foreach ($t in $scope.Targets) {
            Write-Info ((T 'Deploying') -f 'Lite', $t.Dir)
            $code = Install-LiteTarget $t $packages["$($t.Def.Variant)-lite-win-$($t.Arch)"]
            $result = [Math]::Max($result, [int]$code)
        }
        Assert-MaintenanceClean $scope
        $script:ExitCode = $result
        Write-Ok (T 'NextRestart')
    } catch {
        Write-Err $_.Exception.Message
    }
}

# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------

function Invoke-OnlineInstall {
    Write-Host ""
    Write-Host (T "Title") -ForegroundColor White
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    # 先做本地检测与参数校验：目录无效时立即退出，不必先探测代理
    $targets = @(Find-Targets)
    if ($targets.Count -eq 0) { $script:ExitCode = 3; return }
    $targets = @(Select-Targets $targets)
    if ($targets.Count -eq 0) { $script:ExitCode = 3; return }

    # 只有 x64 / x86 有对应补丁
    $supported = @()
    foreach ($t in $targets) {
        if ($t.Arch -eq "x64" -or $t.Arch -eq "x86") { $supported += $t }
        else { Write-Warn ((T "ArchSkip") -f $t.Def.Name, $t.Arch) }
    }
    if ($supported.Count -eq 0) { $script:ExitCode = 3; return }

    # 确定要下载了，再探测代理（会输出代理日志）
    Initialize-WebProxy

    $tag = Resolve-ReleaseTag
    if (-not $tag) { $script:ExitCode = 3; return }

    Write-Host ""
    Write-Host ((T "Plan") -f $tag) -ForegroundColor White
    foreach ($t in $supported) { Write-Host ("  - {0} ({1})  {2}" -f $t.Def.Name, $t.Arch, $t.Dir) }
    if (-not $Yes) {
        $answer = Read-Answer (T "Confirm")
        if ($null -eq $answer) { $script:ExitCode = 3; return }
        if ($answer -and $answer -notmatch '^\s*(y|yes|是|д|да)\s*$') {
            Write-Warn (T "Cancelled")
            return
        }
    }

    Write-Host ""
    $checksums = Get-ReleaseChecksums $tag
    $packages = @{}
    $results = @()

    foreach ($t in $supported) {
        $name = $t.Def.Name
        # 同一架构的 IDE 与桌面版共用 ide 包，只下载一次
        $pkgKey = "$($t.Def.Variant)-$($t.Arch)"
        if (-not $packages.ContainsKey($pkgKey)) {
            $pkgAsset = "antigravity-proxy-$tag-$($t.Def.Variant)-win-$($t.Arch).zip"
            if (-not (Test-AssetPublished $pkgAsset $tag)) {
                Write-Err ((T "PkgAssetMissing") -f $tag, $pkgAsset)
                $packages[$pkgKey] = ""
            } else {
                $check = Resolve-AssetChecksum -Tag $tag -Asset $pkgAsset -Checksums $checksums
                if ($check.Status -eq "missing_asset") {
                    Write-Err ((T "PkgAssetMissing") -f $tag, $pkgAsset)
                    $packages[$pkgKey] = ""
                } elseif ($check.Status -eq "checksum_error") {
                    Write-Err ((T "ChecksumMissing") -f $tag, $pkgAsset)
                    $packages[$pkgKey] = ""
                } else {
                    if ($check.Status -eq "verified") { $checksums = $check.Checksums }
                    elseif ($script:ChecksumsState -ne "legacy_missing" -and $script:ChecksumsState -ne "unavailable") { Write-Warn (T "SumsMissing") }
                    $packages[$pkgKey] = Install-ReleasePackage -Tag $tag -Variant $t.Def.Variant -Arch $t.Arch -Checksums $check.Checksums
                }
            }
        }
        $pkgDir = $packages[$pkgKey]
        if (-not $pkgDir) {
            $results += [pscustomobject]@{ Name = $name; Status = "nopkg"; Code = 0; Pkg = ""; Key = $t.Def.Key }
            continue
        }

        if ((Get-RunningFrom $t).Count -gt 0) {
            Write-Warn ((T "Running") -f $name)
            if (-not $Yes) {
                $answer = Read-Answer ((T "RunningPrompt") -f $name)
                if ($null -eq $answer) { $script:ExitCode = 3; return }
                if ($answer -match '^\s*s') {
                    $results += [pscustomobject]@{ Name = $name; Status = "skip"; Code = 0; Pkg = $pkgDir; Key = $t.Def.Key }
                    continue
                }
            }
        }

        Write-Host ""
        Write-Info ((T "Deploying") -f $name, $t.Dir)
        # 已确认过安装，doctor 用 -Yes 免二次确认；在独立进程中运行（doctor 末尾会 exit）
        $code = Invoke-PackageDoctor $t $pkgDir
        $status = switch ($code) { 0 { "ok" } 1 { "warn" } default { "fail" } }
        $results += [pscustomobject]@{ Name = $name; Status = $status; Code = $code; Pkg = $pkgDir; Key = $t.Def.Key }
    }

    Write-Host ""
    Write-Host ("==== {0} ====" -f (T "Summary")) -ForegroundColor White
    foreach ($r in $results) {
        switch ($r.Status) {
            "ok"     { Write-Ok   ("  {0}: {1}" -f $r.Name, (T "ResultOk")) }
            "warn"   { Write-Warn ("  {0}: {1}" -f $r.Name, (T "ResultWarn")) }
            "skip"   { Write-Warn ("  {0}: {1}" -f $r.Name, (T "ResultSkip")) }
            "nopkg"  { Write-Err  ("  {0}: {1}" -f $r.Name, (T "ResultPackageFail")) }
            default  { Write-Err  ("  {0}: {1}" -f $r.Name, ((T "ResultFail") -f $r.Code)) }
        }
    }

    $deployed = @($results | Where-Object { $_.Status -eq "ok" -or $_.Status -eq "warn" })
    if ($deployed.Count -gt 0) {
        Write-Host ""
        Write-Host (T "NextRestart")
        # 只有发布包带插件（v2.5 起 ide\antigravity-proxy.vsix）时 doctor 才会安装，避免误报
        $ideWithExtension = @($deployed | Where-Object {
            $_.Key -eq "ide" -and (Test-Path -LiteralPath (Join-Path $_.Pkg "ide\antigravity-proxy.vsix"))
        })
        if ($ideWithExtension.Count -gt 0) { Write-Host (T "NextIde") }
        $desktopWithPlugin = @($deployed | Where-Object {
            $_.Key -eq "desktop" -and (Test-Path -LiteralPath (Join-Path $env:USERPROFILE ".gemini\config\plugins\antigravity-proxy-monitor\plugin.json"))
        })
        if ($desktopWithPlugin.Count -gt 0) { Write-Host (T "NextDesktop") }
        Write-Host (T "NextRepair")
        foreach ($pkg in @($deployed | ForEach-Object { $_.Pkg } | Select-Object -Unique)) {
            Write-Dim ("  powershell -ExecutionPolicy Bypass -File `"{0}`" -Action Repair" -f (Join-Path $pkg "doctor.ps1"))
        }
        # 新版本已部署成功（doctor 也已记下新的源目录）后再清理旧版本目录
        Remove-OldPackages $tag
    }
    if (@($results | Where-Object { $_.Status -eq "fail" -or $_.Status -eq "nopkg" }).Count -gt 0) { $script:ExitCode = 2 }
}

# 只装插件：IDE 运行中 version.dll 被占用，完整部署（doctor Setup 先替换 DLL）会失败，因此单独下载 VSIX 安装
function Invoke-ExtensionOnlyInstall {
    Write-Host ""
    Write-Host (T "ExtTitle") -ForegroundColor White
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    # 先做本地检测与参数校验：目录 / 命令行工具缺失时立即退出，不必先探测代理
    $def = $script:ProductDefs | Where-Object { $_.Key -eq "ide" } | Select-Object -First 1
    $dir = if (-not [string]::IsNullOrWhiteSpace($InstallDir)) { Resolve-ProductDir $def ([IO.Path]::GetFullPath($InstallDir)) } else { Find-ProductDir $def }
    if (-not $dir -or -not (Test-Path -LiteralPath (Join-Path $dir $def.Exe) -PathType Leaf)) {
        Write-Err (T "ExtIdeNotFound")
        $script:ExitCode = 3
        return
    }
    $cli = Join-Path $dir "bin\antigravity-ide.cmd"
    if (-not (Test-Path -LiteralPath $cli -PathType Leaf)) {
        Write-Err ((T "ExtCliMissing") -f $cli)
        $script:ExitCode = 3
        return
    }
    $arch = Get-PeArch (Join-Path $dir $def.Exe)
    if ($arch -ne "x64" -and $arch -ne "x86") {
        Write-Warn ((T "ArchSkip") -f $def.Name, $arch)
        $script:ExitCode = 3
        return
    }

    Initialize-WebProxy

    $tag = Resolve-ReleaseTag
    if (-not $tag) { $script:ExitCode = 3; return }
    $asset = "antigravity-proxy-$tag-ide-extension-win-$arch.vsix"
    $checksums = Get-ReleaseChecksums $tag
    if (-not (Test-AssetPublished $asset $tag)) {
        Write-Err ((T "ExtAssetMissing") -f $tag)
        $script:ExitCode = 3
        return
    }
    $check = Resolve-AssetChecksum -Tag $tag -Asset $asset -Checksums $checksums
    if ($check.Status -eq "missing_asset") {
        Write-Err ((T "ExtAssetMissing") -f $tag)
        $script:ExitCode = 3
        return
    }
    if ($check.Status -eq "checksum_error") {
        Write-Err ((T "ChecksumMissing") -f $tag, $asset)
        $script:ExitCode = 2
        return
    }
    if ($check.Status -eq "unverified_legacy" -and $script:ChecksumsState -ne "legacy_missing" -and $script:ChecksumsState -ne "unavailable") {
        Write-Warn (T "SumsMissing")
    }
    $bytes = Get-VerifiedAsset -Tag $tag -Asset $asset -Checksums $check.Checksums
    if (-not $bytes) { $script:ExitCode = 2; return }

    # 安装包留在本机母本目录，安装失败时可手动「从 VSIX 安装」
    $vsixDir = Join-Path $script:Root $tag
    New-Item -ItemType Directory -Path $vsixDir -Force | Out-Null
    $vsix = Join-Path $vsixDir "antigravity-proxy.vsix"
    [IO.File]::WriteAllBytes($vsix, $bytes)

    $cliArgs = @("--install-extension", $vsix, "--force")
    if (-not [string]::IsNullOrWhiteSpace($ExtensionsDir)) { $cliArgs += @("--extensions-dir", $ExtensionsDir) }
    if (-not [string]::IsNullOrWhiteSpace($UserDataDir)) { $cliArgs += @("--user-data-dir", $UserDataDir) }
    Write-Info ((T "ExtInstalling") -f $dir)
    # IDE 命令行成功时也会向 stderr 输出告警（PS 5.1 下会被包装成错误记录），这里只按退出码判定
    $prevErrorAction = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        & $cli @cliArgs 2>&1 | ForEach-Object { Write-Dim ("  " + [string]$_) }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevErrorAction
    }
    if ($code -eq 0) {
        Write-Ok (T "ExtInstalled")
        Remove-OldPackages $tag
    } else {
        Write-Err ((T "ExtInstallFailed") -f $code, $vsix)
        $script:ExitCode = 2
    }
}

if ($NoRun) { return }
# 只有裸入口显示菜单；旧版 DLL 的 -ExtensionOnly 和静默安装参数均保持直达。
if (-not $PSBoundParameters.Count -and [Environment]::UserInteractive) {
    $choice = Read-Host (T 'Mode')
    switch ($choice.Trim()) {
        '2' { $Lite = $true }
        '3' {
            $Uninstall = $true
            # 卸载默认保留配置与备份；只有明确选择才彻底清除
            if ((Read-Host (T 'PurgeAsk')) -match '^\s*(y|yes|是|д|да)\s*$') { $Purge = $true }
        }
        '1' { }
        ''  { }
        default { Write-Warn (T 'Cancelled'); return }
    }
}
# -Purge 只清用户数据，必须伴随卸载；单独给出时等价于 -Uninstall -Purge
if ($Purge) { $Uninstall = $true }
if (($ExtensionOnly -and ($Uninstall -or $Lite)) -or ($Lite -and $Uninstall)) {
    Write-Err (T 'ModeConflict')
    $script:ExitCode = 3
} elseif ($Uninstall -or $Lite) {
    Invoke-Maintenance
} elseif ($ExtensionOnly) { Invoke-ExtensionOnlyInstall } else { Invoke-OnlineInstall }
if ($script:RunAsFile) { exit $script:ExitCode }
# agp-eof
