# Lite 精简版（AGP_LITE）

Lite 是只保留「代理核心」的构建：Winsock Hook、FakeIP、子进程注入、SOCKS5 / HTTP 转发。它不含任何会改写宿主文件的模块，也没有配套 IDE 插件，适合完整版被 EDR / 杀软拦截的环境（见 #195）。

编译时去掉了四个模块及其内嵌的 JS 脚本：会话摘要钩子、桌面客户端钩子、客户端更新守护、IDE 插件安装提示。所以 DLL 加载时不会改写 `app.asar` / `package.json`，不会往安装目录写 `.cjs` / `.js`，DLL 里也没有 `executeJavaScript` 这类脚本文本。

## 下载哪个包

| 文件 | 适用 |
|:--|:--|
| `antigravity-proxy-vX-ide-lite-win-x64.zip` | Antigravity IDE、Antigravity 桌面版 |
| `antigravity-proxy-vX-cli-lite-win-x64.zip` | Antigravity CLI（`agy.exe`） |

32 位程序选 `x86`。Lite 不含 VSIX，也不发布到 Open VSX。

## 使用方法

1. 解压到安装目录之外（例如 `%LOCALAPPDATA%\antigravity-proxy-lite\`），以后修复补丁还要用到这份文件；
2. 完全退出 Antigravity；
3. 部署：双击 `doctor.bat`（一键部署 / 体检 / 修复，详见仓库 `docs/doctor.md`）；或手动复制：IDE / 桌面版把 `ide\` 里的全部文件复制到主程序同级目录，CLI 把 `cli\` 里的文件复制到 `agy.exe` 同级目录，两个目录不要混放；
4. 编辑安装目录里的 `config.json`（`proxy.host` / `port` / `type`），或用包里的 `config-web.html` 编辑后导出，改完重启应用；
5. 验证：打开 `<安装目录>\logs\proxy-YYYYMMDD.log`，应能看到「lite 精简版」字样和「SOCKS5: 隧道建立成功」。

## 和完整版的差异

| 功能 | 完整版 | Lite |
|:--|:--:|:--:|
| 代理核心（Winsock Hook、FakeIP、子进程注入、UDP / IPv6 策略） | ✅ | ✅ |
| `doctor.bat` / `setup.bat` / `config-web.html` / `agy-acp-proxy.exe` | ✅ | ✅ |
| IDE 插件：状态栏、可视化设置、实时日志、出口 IP / Gemini 检测、插件自更新 | ✅ | ❌ |
| 聊天框会话摘要（Token / 上下文 / 额度）、提示词语义优化 | ✅ | ❌ |
| 桌面版监控插件、界面翻译、客户端代理设置页 | ✅ | ❌ |
| 应用更新后自动恢复补丁 | ✅ 插件 / 更新守护自动恢复 | ❌ 用 `setup.bat` 创建的「Antigravity (代理)」入口启动时补回，或手动运行 `doctor.bat -Action Repair` |
| 启动时改写宿主文件（`app.asar` / `package.json`） | 有（可在 `config.json` 关闭） | 无 |
| 修改代理 | 可视化面板 | 手改 `config.json` |

## 更推荐哪个

- **默认推荐完整版**：状态栏、可视化设置、会话摘要和更新后自动恢复补丁，日常使用体验好得多。
- **只在这些情况选 Lite**：完整版的 DLL 被 EDR / 杀软拦截（例如 CrowdStrike Falcon）；只想要代理、不希望 DLL 改写任何宿主文件；服务器或受限环境里只需要稳定的代理。
- Lite 仍是未签名的侧载 DLL，**不保证**不被拦截。先在测试机验证，仍被拦截时请让 IT 按 `SHA256SUMS.txt` 里的哈希放行。

## 注意事项

- 不要给用 Lite 的 IDE 再装 Open VSX 上的完整版插件：插件自带完整版 `version.dll`，发现与 IDE 在用的不同时会提示「更新并重启 IDE」，确认后会换成完整版；
- 完整版换 Lite：先在完整版的 `config.json` 里设置 `"ui": { "client_hook": false, "conversation_summary": false }`，重启一次应用，让完整版 DLL 还原它改过的入口并删除钩子脚本，再换成 Lite（Lite 不会清理这些改动）；
- 这步还原也可以交给在线脚本：`install-online.ps1 -Lite` 会先做与「完全卸载」相同的恢复与清理（含入口、插件、DLL、守护副本），再部署 Lite 并校验 `config.json` 未被改动；反向清理用 `-Uninstall`（加 `-Purge` 才会删配置与数据）；
- Lite 换完整版：用完整版的 `ide\` 覆盖即可；
- Lite 与完整版同源同版本号，只是编译开关不同，`config.json` 通用，`ui.*` 在 Lite 中被忽略。

## 自行编译

```powershell
.\build.ps1 -Lite -Config Release -Arch x64
```

产物在 `output-lite\`，对应 CMake 选项 `-DAGP_LITE=ON`。构建脚本会检查 DLL 里没有钩子脚本的特征串，发现就报错中止。
