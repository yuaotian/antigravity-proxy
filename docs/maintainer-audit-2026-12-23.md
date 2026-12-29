# 维护巡检与验收记录（2026-12-23 UTC）

审查基线 `ea432d6`。按确认清单处理 8 个 Issue、8 个 PR，逐项回读正文、作者、标签和评审状态。
处置后仍有 **8 个开放 Issue、6 个开放 PR**；6 个 PR 均为 `CHANGES_REQUESTED`。没有发布版本或部署到真实客户端。

## GitHub 处置回执

| 条目（链接直达回复或评审） | 结果 | 后续 |
| --- | --- | --- |
| [#210](https://github.com/yuaotian/antigravity-proxy/issues/210#issuecomment-7999573538) | 回复并追加 question | 区分账号资料获取与登录判定；待版本和脱敏状态码 |
| [#214](https://github.com/yuaotian/antigravity-proxy/issues/214#issuecomment-7999581920) | 回复，保留 enhancement | 新版账号切换需先核验兼容性 |
| [#216](https://github.com/yuaotian/antigravity-proxy/issues/216#issuecomment-7999583516) | 回复并追加 question | 按桌面 2.41.3 跟踪；等插件、DLL 和摘要状态 |
| [#217](https://github.com/yuaotian/antigravity-proxy/issues/217#issuecomment-7651300390) | 保留 bug，链接为已有回复，未重复留言 | 动画按钮需避开跨工作区横幅 |
| [#219](https://github.com/yuaotian/antigravity-proxy/issues/219#issuecomment-7999587608) | 回复，保留 question | 先验证 v2.6.23；尚未确认重复 #221 |
| [#222](https://github.com/yuaotian/antigravity-proxy/issues/222#issuecomment-7999589110) | 回复，保留 bug | HTTP 已适配，另查缺失布局节点和摘要放置 |
| [#224](https://github.com/yuaotian/antigravity-proxy/issues/224#issuecomment-7999590619) | 回复，保留 question | 报告中的 tag 与提交不匹配，等官方构建复现信息 |
| [#231](https://github.com/yuaotian/antigravity-proxy/issues/231#issuecomment-7999592213) | 回复并追加 enhancement | 评估可选的账号/代理关联和失败回滚 |
| [#205](https://github.com/yuaotian/antigravity-proxy/pull/205#issuecomment-7999607310) | 补充评论，保留原阻塞评审 | 缓存键遗漏布局位置；统一圆环阈值 |
| [#209](https://github.com/yuaotian/antigravity-proxy/pull/209#issuecomment-7999608880) | 补充评论，保留原阻塞评审 | 隔离主备认证；避免凭据进入日志或跨端点发送 |
| [#211](https://github.com/yuaotian/antigravity-proxy/pull/211#pullrequestreview-6482722973) | 正式要求修改 | 同步镜像文档并复查 x86 桌面测试失败，未归因于安装器 |
| [#212](https://github.com/yuaotian/antigravity-proxy/pull/212#pullrequestreview-6482730207) | 批准并锁定提交 squash 合并 | 见下方构建验收 |
| [#218](https://github.com/yuaotian/antigravity-proxy/pull/218#pullrequestreview-6482723645) | 正式要求修改 | 固定读取 63 行与 #211 的第 66 行注释结尾冲突 |
| [#223](https://github.com/yuaotian/antigravity-proxy/pull/223#issuecomment-7999613833) | 补充评论，保留原阻塞评审 | 等待配置加载并按实际选择的字段组编辑 |
| [#228](https://github.com/yuaotian/antigravity-proxy/pull/228#pullrequestreview-6482725232) | 正式要求修改 | 细化认证文本匹配、多 Cookie 覆盖和持久化测试 |
| [#230](https://github.com/yuaotian/antigravity-proxy/pull/230#issuecomment-7999617064) | 解释原因并关闭，未合并 | Gemini 目录不在 doctor 支持名单；另有 PS 5.1 编码风险 |

## #212 合并验收

- [PR 提交](https://github.com/yuaotian/antigravity-proxy/commit/33bd08434d420531923e896ef23bde19ff4bf660) 与 [主线合并提交](https://github.com/yuaotian/antigravity-proxy/commit/775f0e2cd98a33769ebc2b30440322ff796787ed) 的 Git tree 相同（`87ce2f2efe52060505c1bee26b4069e39f9ce0d2`）。相对基线只改了 [build.ps1](https://github.com/yuaotian/antigravity-proxy/pull/212/files)，生成器选择在 214–225 行，打包前架构检查在 388–394 行。
- [合并后 CI](https://github.com/yuaotian/antigravity-proxy/actions/runs/51377839734) 的 x64、x86 完整版和 Lite 构建步骤均成功。以下是另行执行的本地结果，不把 CI 计入本地测试数。
- 两个隔离目录分别核对源码与 `775f0e2` 一致，避免共用输出目录。Windows、CMake 3.31.2、Node 24.14.0。完整版使用默认生成器，Lite 显式指定 Visual Studio 17 2022。

| 本地检查 | x64 | x86 |
| --- | --- | --- |
| 完整版 Release、VSIX 打包、桌面插件 stdio 离线验收 | 通过 | 通过 |
| CTest | 15/15 | 15/15 |
| 构建内 Node 测试（同一套用例） | 526 通过、2 跳过 | 526 通过、2 跳过 |
| Lite Release 及精简特征检查 | 通过 | 通过 |
| 完整版与 Lite 最终文件核对 | 8 个 PE、4 份配置通过 | 8 个 PE、4 份配置通过 |

新增 [test-build-arch.ps1](../scripts/test-build-arch.ps1) 复用 [doctor.ps1](../scripts/doctor.ps1) 的 `Get-PeArchitecture`，独立核对最终交付目录，并检查 IDE、CLI 的 `_build.arch`。反向传入错误架构时，x64 完整版和 x86 Lite 均按预期返回 1。此反例验证验收脚本，不等于实际用错工具链编译。doctor 离线自测在 Windows PowerShell 5.1、PowerShell 7 各 163/163。

### 浏览器验收与限制

默认跳过的浏览器测试在 Chrome、Edge 首次都失败。旧断言读取 `.g-account-plan`，而 [accountCard / accountAvatar](../resources/ide-extension/media/monitor-pages.js) 已把 Pro/Ultra 放在头像角标。仅调整 [浏览器断言](../resources/ide-extension/test/monitorNavigationBrowser.test.js) 同时检查卡片档位和 PRO 角标，不改产品逻辑。两浏览器复测通过。开启 Chrome 后重跑与构建相同的 Node 测试集：**527 通过，0 失败，1 跳过**。未开启写入系统凭据库的 `AGP_TEST_WINCRED`。浏览器使用离线模拟宿主，不代表真实账户、网络、登录或客户端验收。

**仍需优先处理 #228。** 在合并基线上，向 [request-log.js](../resources/shared/request-log.js) 的 `normalizeEntry()` 传入合成认证文本，Bearer / Basic 在 system、消息、请求正文、响应文本共 8 个位置仍残留测试标记。没有采集真实请求头或凭据。上述测试通过不表示此缺陷已修复。

## 复测命令

在独立的干净检出目录中按架构分别执行；另一份目录将 `x64` 换为 `x86`。不同架构不要共用 `output` 和 `output-lite`。显式生成器需与本机安装版本一致。

~~~powershell
pwsh -NoProfile -File ./build.ps1 -Config Release -Arch x64 -RunTests
pwsh -NoProfile -File ./build.ps1 -Config Release -Arch x64 -Lite -SkipTests -Generator 'Visual Studio 17 2022'
powershell.exe -NoProfile -File ./scripts/test-build-arch.ps1 -Arch x64 -OutputDir ./output
pwsh -NoProfile -File ./scripts/test-build-arch.ps1 -Arch x64 -OutputDir ./output-lite
node ./scripts/verify-monitor-package.cjs ./output/desktop-plugin
powershell.exe -NoProfile -File ./scripts/test-doctor.ps1
pwsh -NoProfile -File ./scripts/test-doctor.ps1
$env:AGP_TEST_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test resources/shared/config-core.test.js 'resources/ide-extension/test/*.test.js'
~~~
