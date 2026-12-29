/*
 * 会话摘要位共享核心（纯函数、零依赖、UMD）：
 * 供 IDE 插件宿主侧（设置校验、单测）与注入到 Agent 聊天页面的脚本共用，避免两份逻辑漂移。
 *
 * 内容：字段注册表、摘要配置校验、数字/时长/百分比格式化、宿主额度结构归一化、分段取值。
 * 约定：实测 0 显示 "0"，缺失 null 显示 "—"；额度与上下文偏高时除颜色外还会给出 tone（配图标与文字）。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.AGPSummaryCore = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const STYLES = ["a", "b", "c", "d"];
  const UNITS = ["cn", "en"];

  /**
   * 字段注册表：group 用于底部摘要在不同类别之间加竖线分隔；icon 为页面内置图标名。
   * 标签分中 / 英 / 俄三套，俄文缺失时回退英文，其它语言一律用英文。
   */
  const FIELDS = {
    title: {
      io: { icon: "swap", zh: "输入 · 输出", en: "Input · Output", ru: "Вход · Выход" },
      ctx: { icon: "stacks", zh: "上下文占用", en: "Context usage", ru: "Занятость контекста" },
      tps: { icon: "bolt", zh: "吐字速度（上一轮）", en: "Output speed (last turn)", ru: "Скорость вывода (последний ход)" },
      hit: { icon: "cached", zh: "缓存命中（上一轮）", en: "Cache hit (last turn)", ru: "Попадания в кэш (последний ход)" },
      total: { icon: "data", zh: "本会话 Token 合计", en: "Session tokens", ru: "Токены сессии" },
      ttft: { icon: "timer", zh: "首字时长（上一轮）", en: "Time to first token", ru: "Время до первого токена" },
      cost: { icon: "cost", zh: "本会话折算费用", en: "Session cost estimate", ru: "Оценка стоимости сессии" },
    },
    usage: {
      q5: { icon: "hourglass", zh: "5 小时额度（当前分组）", en: "5-hour quota (current group)", ru: "Квота 5 часов (текущая группа)", group: "q" },
      qw: { icon: "schedule", zh: "每周额度（当前分组）", en: "Weekly quota (current group)", ru: "Недельная квота (текущая группа)", group: "q" },
      tps: { icon: "bolt", zh: "吐字速度（上一轮）", en: "Output speed (last turn)", ru: "Скорость вывода (последний ход)", group: "s" },
      today: { icon: "chart", zh: "今日 Token", en: "Tokens today", ru: "Токены за сегодня", group: "d" },
      todayCost: { icon: "cost", zh: "今日折算费用", en: "Cost today (estimate)", ru: "Стоимость за сегодня (оценка)", group: "d" },
      qOther: { icon: "hourglass", zh: "其他分组 5 小时额度", en: "5-hour quota (other group)", ru: "Квота 5 часов (другая группа)", group: "q" },
    },
    statistics: {
      mcp: { icon: "tools", zh: "MCP 工具调用", en: "MCP tool calls", ru: "Вызовы инструментов MCP" },
      skills: { icon: "lightbulb", zh: "技能调用", en: "Skill invocations", ru: "Вызовы навыков" },
      agents: { icon: "people", zh: "子智能体调用", en: "Subagent invocations", ru: "Вызовы подагентов" },
      compression: { icon: "compress", zh: "压缩", en: "Compression", ru: "Сжатие" },
    },
  };

  const DEFAULT_FIELDS = {
    title: [["io", true], ["ctx", true], ["tps", false], ["hit", false], ["total", false], ["ttft", false], ["cost", false]],
    usage: [["q5", true], ["qw", true], ["tps", true], ["today", true], ["todayCost", false], ["qOther", false]],
  };

  // 桌面客户端的摘要默认更精简（标题栏默认「上下文 · 5h 额度 · 今日 Token」）；字段集合与 IDE 相同，只是默认勾选与顺序不同
  const CLIENT_DEFAULT_FIELDS = {
    title: [["ctx", true], ["io", false], ["tps", false], ["hit", false], ["total", false], ["ttft", false], ["cost", false]],
    usage: [["q5", true], ["today", true], ["qw", false], ["tps", false], ["todayCost", false], ["qOther", false]],
  };

  // 桌面客户端摘要的放置位置：顶部标题栏最右侧（默认）/ 聊天输入框里模型选择的右边 / 聊天输入框最右侧 / 右侧固定面板
  const PLACEMENTS = ["titlebar", "model", "composer", "dock"];
  // 桌面客户端面板语言（持久保存在桌面插件自己的设置里）：auto=跟随界面翻译语言 → 系统语言 → 简体中文；其余为显式选择
  const UI_LANGS = ["auto", "zh", "en", "ru"];
  // 子智能体直系清单的有效期（毫秒）；与 server.js、hostObservations.js、activity-tools.js 的同名常量保持一致
  const SUBAGENT_CALLS_TTL_MS = 35000;
  // 宿主 trajectory 状态码：2 与 4 判为运行中，3 判为停止中，其余为未知（取值沿用 5adb0c6 的判定，未见宿主文档，需随宿主升级复核）
  const TRAJECTORY_RUNNING = [2, 4];
  const TRAJECTORY_STOPPING = 3;

  /** 页面文案（中文 / 英文 / 俄文；其它语言回退英文，缺失的键也回退英文） */
  const TEXT = {
    zh: {
      railObserved: "已观测 {n} 个", railWait: "待确认", railFailed: "执行失败",
      railWarn: "120 秒无变化", railLong: "300 秒无变化", railDown: "观测中断",
      railEnd: "已结束", railObservedTime: "观测时长", railElapsedTime: "本轮用时",
      railPrev: "更早记录", railExpand: "展开", railLess: "收起",
      railCompare: "对比", railAxis: "并行轴", railRows: "紧凑列表",
      railReview: "本轮复盘", railFiles: "文件变更记录", railTest: "测试",
      railAccepted: "用户验收", railUnsure: "未确认", railPartial: "仅已观测片段",
      railHealth: "观测与隐私", railOnline: "桌面桥在线", railRead: "查看脱敏工具详情",
      railCumulative: "子会话累计 · 不计入主任务合计", railStats: "会话累计", railSessionLevel: "会话级 · 仅已观测直系",
      railNoSample: "尚未观测到直系子任务", railLocating: "待定位会话", railUpdated: "最后活动",
      railRecords: "执行记录", railCurrent: "当前动作", railEvidence: "查看执行证据",
      railTime: "时长", railState: "状态", railFromInput: "自输入起",
      railPick: "子任务 {n}",
      // 会话概览「语义优化」区块（提示词优化的消耗）
      optTitle: "语义优化", optTag: "语义优化", optShareNote: "带「语义优化」标签的已计入上方合计；带「第三方·不计入」标签的是第三方模型的消耗，单独计算。", optTitleToday: "今日语义优化", optNotCounted: "提示词优化的消耗，不计入会话 Token", optRuns: "优化次数", optModes: "普通 {n} · 深层 {d}", optFails: "失败或取消 {n}", optTokens: "优化 Token", optCalls: "模型调用 {n} 次", optTime: "优化耗时", optBySource: "来源分布", optClient: "客户端", optSrcVal: "{n} 次 · {t}", optRecent: "最近记录", optDeep: "深层", optNormal: "普通", optCancelled: "已取消", optEstNote: "≈ 表示估算：旧版 Antigravity 语言服务器不返回内置模型的用量，按字数估算（中日韩约 1 字 1 Token，其他约 4 字符 1 Token）；新版语言服务器与自定义接口用其返回的真实用量。",
      optBuiltin: "内置模型", optCustom: "第三方模型", optBuiltinShort: "内置", optCustomShort: "第三方", optCounted: "计入会话", optSeparate: "单独计", optTagCustom: "第三方·不计入", optRunsShort: "次数", optSumLine: "{n} 次 · {t} · {c}", optNone: "未使用", optInTotal: "含语义优化 {v}", optSrcLine: "来源 IDE {i} · 客户端 {c}", optCountedNote: "内置模型（Antigravity 自带，消耗同一份额度）的优化已计入上方合计；第三方模型单独计算，不计入。", optCatalogNote: "第三方模型按 models.dev 公开的官方价折算；中转或供应商的实际价格可能不同，仅供参考。", optCatalogHint: "按 models.dev 官方价，仅供参考", todayAvg: "今日会话均值", openMonitorHint: "在客户端内打开 Agy-Proxy · 会话监控", speedOpen: "查看本会话每轮的吐字速度与耗时", speedTitle: "吐字速度明细", speedAvg: "均值", speedMedian: "中位数", speedMax: "最快", speedMin: "最慢", speedTtftAvg: "平均首字", speedGenTotal: "生成总耗时", speedCol: "速度", speedDur: "耗时", speedOut: "输出", speedBack: "返回概览", speedEmpty: "本会话还没有可计算速度的轮次", speedNote: "耗时 = 首字等待 + 生成；速度 = 输出 Token ÷ 生成时长。只统计主会话本身，不含子智能体与语义优化。",
      switchLanguage: "切换语言", langName: "中文", navProxy: "代理设置", navMonitor: "会话监控", navToggle: "展开或收起 Agy-Proxy 菜单",
      // 客户端左下角账号条与账号浮层（数据来自聊天页同源的 GetUserStatus；宿主没有到期日期，只显示状态与余额）
      accountTitle: "账号", accountName: "账号名称", accountPlan: "套餐", accountCredits: "额度", accountUnknown: "未知",
      accountFree: "Free", accountSubscribed: "已订阅", accountUpgrade: "升级",
      accountOpenPage: "打开账号页", accountSettings: "设置", accountSwitch: "切换账号",
      // 账号切换（仅客户端）：只列已保存登录资料的账号；切换会关闭并重新打开客户端，重启后核验账号
      accountOthers: "其他账号", accountBack: "返回当前账号", accountPick: "单击选择，双击直接切换", accountNoQuota: "额度未知", accountNoOthers: "还没有其他可切换的账号：在客户端退出并登录另一个账号后，回到这里点「保存当前登录」。", accountSaveCurrent: "保存当前登录",
      accountSwitchTo: "切换到 {name}", accountSwitchRestart: "切换并重启", accountCancel: "取消",
      accountSwitchConfirm: "将关闭并重新打开 Antigravity 桌面版，正在生成的回复会中断，请先保存工作。登录资料在客户端完全退出后才写入，取消关闭则不做任何改动；IDE 的 agy 后台会同时重启并换成新账号（IDE 里进行中的回复也会中断）。",
      accountSwitching: "正在切换：客户端即将关闭并重新打开…", accountRestore: "恢复切换前登录", accountSwRestored: "已恢复切换前的登录。", accountSwVerified: "已切换到 {name}，重启后核验一致。",
      accountSwMismatch: "重启后的账号与目标不一致，可恢复切换前登录。", accountSwFailed: "切换未完成（{step}），可恢复切换前登录。", accountSwCancelled: "客户端没有关闭（可能取消了关闭确认），登录资料未改动。",
      accountSwVersion: "客户端 {v} 的登录资料格式尚未核验，暂不提供切换。", accountSwOff: "当前环境不支持账号切换（{reason}）。", accountSwErr: "操作未完成：{reason}",
      accountSwR_identityMismatch: "当前登录资料与显示的账号不一致，已停止", accountSwR_signedOut: "客户端当前没有登录", accountSwR_noIdentity: "无法确认当前登录属于哪个账号", accountSwR_busy: "上一次切换还在进行中", accountSwR_alreadyCurrent: "已经是当前账号",
      // 浏览器添加账号（不退出客户端、不影响当前登录）
      accountAdd: "添加账号", accountAddTip: "在系统浏览器里登录另一个 Google 账号并保存，不影响当前登录",
      accountNoOthersAdd: "还没有其他可切换的账号：点「添加账号」在浏览器登录另一个 Google 账号，保存后即可一键切换。",
      accountLoginWaiting: "已在浏览器打开 Google 登录页…", accountLoginSaving: "正在保存新账号…", accountLoginDone: "已添加 {email}", accountLoginFailed: "添加未完成：{reason}",
      accountLoginR_denied: "取消了授权", accountLoginR_timeout: "5 分钟内没有完成登录", accountLoginR_noSecret: "本机没有找到已安装的 Antigravity",
      accountLoginR_secretRejected: "本机 Antigravity 的客户端密钥不被 Google 接受（可能随客户端升级变化），请更新插件后重试",
      accountLoginR_scopeMissing: "授权时取消勾选了必需的权限", accountLoginR_noRefresh: "Google 没有返回刷新令牌", accountLoginR_invalidGrant: "授权码已失效",
      accountLoginR_network: "无法连接 Google（检查代理）", accountLoginR_listen: "无法开启本机回调端口",
      accountPromptCredits: "提示词额度", accountFlowCredits: "Flow 额度", accountLeft: "剩余 {p}%", accountFull: "剩余 {a} / {m}",
      accountPro: "Pro", accountUltra: "Ultra", accountGeminiWeek: "Gemini 周限", accountClaudeWeek: "Claude 周限", accountReset: "重置：{time}", accountQuotaDisabled: "未启用", accountSharedQuota: "来自宿主的第三方共享分组，并非 Claude 独享额度。",
      accountSampled: "采样于 {time}", accountError: "暂时读不到账号信息", accountLoading: "正在读取账号信息…",
      // 联网自检浮窗
      netTitle: "联网自检", netSubFail: "代理链路异常，Agent 可能无法联网", netSubOk: "代理链路正常", netSubFixing: "正在修复…", netSubDone: "修复完成，重启后生效", netSubNoFix: "没有可自动执行的修复方案", netSubRestarting: "正在重启…", netSubChecking: "正在检测…",
      netStep_dll: "DLL 加载", netStep_config: "配置文件", netStep_port: "代理端口", netStep_protocol: "代理协议",
      netS_ok: "正常", netS_fail: "异常", netS_warn: "注意", netS_run: "进行中", netS_skip: "已跳过",
      net_noDir: "未找到安装目录", net_dllMissing: "安装目录缺少 version.dll", net_dllNotLoaded: "version.dll 已就位，但当前进程尚未加载（需重启）", net_dllBypass: "DLL 读取配置失败，已进入直连（BYPASS）模式", net_needRestart: "配置已修改，重启后生效", net_loaded: "已加载", net_unknown: "暂无加载记录",
      net_configMissing: "config.json 不存在", net_configInvalid: "config.json 无法解析", net_configOk: "{host}:{port} · {type}", net_proxyOff: "已关闭代理（端口为 0）",
      net_portClosed: "{host}:{port} 没有程序在监听，代理软件可能未启动", net_portOk: "端口可连 · {ms} ms",
      net_protocolMismatch: "配置为 {type}，该端口实际是 {alt} 代理", net_handshake: "协议握手失败", net_auth: "代理认证失败", net_tunnel: "代理可连，但无法经代理访问外网", net_tunnelOk: "隧道正常 · {ms} ms", net_skipped: "已跳过",
      netAuto: "自动修复", netManual: "手动修复", netRecheck: "重新检测", netLater: "稍后", netRestartNow: "立即重启", netRestartLater: "稍后重启", netCopy: "复制", netCopied: "已复制", netOpenProxy: "打开代理设置",
      netFix_plan: "检测并寻找可用代理", netFix_write: "写入 config.json（原文件自动备份）", netFix_dll: "恢复 version.dll", netFix_verify: "验证新配置",
      netPropProtocol: "改用 {type} 协议（{host}:{port}）", netPropScan: "改用本机代理 {host}:{port} · {type}", netPropRestart: "只需重启 {app}", netPropDll: "从插件内置文件恢复 version.dll",
      netFixNone: "没有找到可用的本机代理，请按下面的手动步骤处理", netFixFailed: "修复失败：{reason}", netExpired: "方案已过期，请重新检测", netBackup: "原配置已备份",
      netAskRestart: "重启 {app} 后新配置才会生效，现在重启吗？", netAppIde: "IDE", netAppClient: "客户端", netRestartFailed: "重启失败：{reason}", netRestartingHint: "{app} 会正常关闭并自动重新打开",
      netManTitle: "手动修复步骤", netManStart: "确认代理软件（Clash、v2rayN 等）已启动并开启了本地端口", netManPort: "在代理软件里查看实际端口（混合 / SOCKS / HTTP），填到 config.json 的 proxy.port", netManType: "proxy.type 要与端口协议一致：SOCKS 端口填 socks5，HTTP 端口填 http", netManAuth: "代理需要账号密码时，填写 proxy.username 与 proxy.password", netManNode: "代理能连上但出不去：在代理软件里切换可用节点，或检查订阅是否过期", netManInvalid: "config.json 格式有误：在代理设置页修正，或从备份恢复", netManCreate: "在代理设置页点「恢复默认」生成 config.json，再填写代理端口", netManLogs: "查看安装目录 logs 下最新的 proxy-*.log 了解原因", netManDll: "在发布包目录运行 setup.bat 重新安装补丁", netManDllIde: "在 Antigravity Proxy 侧栏点「修复补丁」，或运行发布包里的 setup.bat", netManRestart: "改完后重启 {app} 生效", netManDoctor: "仍未解决：运行发布包里的 doctor.bat 生成诊断报告", netManPath: "配置文件", netManSnippet: "建议写入的代理配置",
      floatTitle: "会话概览：悬浮", floatUsage: "额度与用量：悬浮", autoSide: "有 AI 调用时自动显示进度与子智能体", railPinned: "固定显示进度与子智能体", optOn: "开", optOff: "关", editFields: "编辑字段",
      railTitle: "进度与子智能体", railProgress: "运行进度", railSubagents: "子智能体", railStepN: "步骤 {n}", railStepDone: "已完成", railStepWait: "已记录", railCount: "已完成 {done} / {total}", railSteps: "{n} 步", railSubTotal: "子智能体合计 {v} Token（估算）", subTokens: "其中子智能体", subTokensSub: "{n} 个 · 占本会话 {p}", bridgeAmbiguous: "检测到多个数据桥，无法确定归属，暂不显示（关闭多余的窗口后重试）", railNone: "暂无步骤记录", railNoSubs: "暂无子智能体调用",
      railUnknown: "未取得进度数据（需要较新的桌面插件）", railSubUnknown: "未取得子智能体数据：适配器未启用；展开宿主右侧栏后可读取名称。", railFromHost: "名称来自宿主界面，状态未知。", railHint: "只读取步骤类型、耗时与用量，不读取参数和正文。", subStopped: "已停止", subStopping: "停止中",
      railElapsed: "已用 {t}", railLastRun: "上轮用时 {t}", railStepsOf: "{done} / {total} 步", railDelegated: "委派 {n} 个子智能体", railKidsRunning: "{n} 个子智能体运行中", railEarlier: "更早 {n} 组已折叠", railWaitFirst: "已发送，等待第一步", railKRun: "{n} 运行", railKDone: "{n} 完成", railKStop: "{n} 已停止", subExecSteps: "已执行 {n} 步", openOverview: "打开会话概览", subRecords: "子智能体记录", subRecordsAux: "{n} 条 · 最近在前", subModelLine: "{model} · 输入 {i} · 缓存 {c} · 输出 {o}",
      todayConvs: "{n} 个会话", todayHint: "新对话：显示今日所有会话的合计；开始对话或选择旧对话后，自动切换为本会话。",
      ambiguousClient: "多个桌面服务，当前窗口归属未知；请在桌面监控页编辑本端设置。",
      delegations: "已观测委派", directChildren: "直系子会话（部分）", otherMcp: "其他 MCP（匿名）", eventOk: "成功", eventFailed: "失败",
      overview: "会话概览", usage: "额度与用量", running: "运行中", idle: "空闲", noData: "尚未采到数据", newChat: "新会话",
      sessionTokens: "本会话 Token", speed: "吐字速度", lastAvg: "上一轮 · 会话均值", turnsCount: "共 {n} 轮请求",
      composition: "Token 构成", cacheNotInInput: "缓存不计入输入", input: "输入", cacheRead: "缓存读取", output: "输出",
      perTurn: "逐轮用量", recentTurns: "最近 {n} 轮", context: "上下文窗口", limit: "上限 {v}", mainAgent: "当前会话",
      ctxWarn: "已用 {p}%，接近提醒线", ctxCrit: "已用 {p}%，建议压缩上下文", live: "实时指标", lastVsAvg: "上一轮 / 会话均值",
      cacheHit: "缓存命中", ttft: "首字时长", reqs: "请求轮数", failed: "失败 {n}", cost: "折算费用", avg: "均值 {v}",
      costHint: "按内置价目折算，仅供参考", noPrice: "无匹配价目", updatedAt: "数据更新于 {t}", openMonitor: "打开完整监控",
      quota: "额度", allGroups: "所有分组", currentModel: "当前模型", fiveHour: "5 小时", weekly: "每周",
      resetIn: "{d}后重置 · {t}", full: "满额", today: "今日", thisSession: "本会话", todayUsage: "今日用量", sessionUsage: "本会话用量",
      allClients: "本机所有客户端", tokenTotal: "Token 合计", requests: "{n} 次请求", modelShare: "模型消耗占比", byToken: "按 Token",
      sessionSpeed: "本会话速度", hostData: "宿主数据 · 刷新于 {t}", quotaUnavailable: "暂时拿不到额度数据", editPrices: "编辑价目",
      fields: "摘要显示字段", selected: "已选 {n} 项", fieldsHint: "勾选要在摘要里常显的字段。序号越小越优先保留，宽度不够时从末尾开始收起。",
      reset: "恢复默认", done: "完成", style: "摘要风格", styleA: "文字", styleB: "胶囊", styleC: "图标", styleD: "进度条",
      unit: "单位", customize: "自定义摘要字段", close: "关闭", refresh: "刷新额度", moveUp: "上移", moveDown: "下移",
      bridgeDown: "插件未连接，暂时没有会话数据", turnN: "第 {n} 轮", expand: "按 Enter 展开详情", none: "未选择常显字段",
      d: "天", h: "小时", m: "分", lowQuota: "额度偏低", critQuota: "额度告急",
      lab_ctx: "上下文", lab_tps: "吐字", lab_hit: "缓存", lab_total: "合计", lab_ttft: "首字", lab_cost: "约", lab_week: "周",
      lab_today: "今日", lab_todayCost: "今日约", lab_input: "输入", lab_output: "输出",
      thinkingOf: "输出中含思考 {v}", costPartial: "部分模型未设价目，仅供参考",
      placement: "显示位置", placeTitlebar: "标题栏", placeModel: "模型旁", placeComposer: "输入框", placeDock: "右侧固定",
      noBridgeClient: "桌面监控插件未连接，本端设置与会话数据暂不可用", savePending: "监控插件连接后自动保存本次改动", localMonitorHint: "完整监控：若 Plugins 中没有 Session Monitor，请到「自定义 → 已安装 → Antigravity Proxy Monitor → MCP」核对工具是否启用。", localPricesHint: "可在客户端完整监控的价目页编辑。",
      activity: "当前会话活动", activityScope: "仅最近已观测事件，不含预算或声明", unknown: "未知", agents: "子智能体", skills: "技能", compression: "压缩", hostAppearance: "本端共用外观",
      range3: "3 天", range7: "7 天", range30: "30 天", usage3d: "近 3 天用量", usage7d: "近 7 天用量", usage30d: "近 30 天用量",
      loading: "加载中…", unknownTsNote: "另有 {n} 轮缺时间戳，未计入区间",
      statistics: "统计", mcpToolCalls: "MCP 工具调用", skillInvocations: "技能调用", subagentInvocations: "子智能体调用", sessionCompression: "会话压缩",
      viewMcpDetails: "查看 MCP 工具详情", viewToolCall: "查看工具调用详情", parameters: "参数", returnValue: "返回值", copyAll: "全部复制", copyParameters: "复制参数", copyReturnValue: "复制返回值",
      subagentConfig: "子智能体配置", globalSettings: "全局设置", model: "模型", thinkingLevel: "思考等级", timeout: "超时时间", maxRetries: "最大重试次数", agentOverrides: "单个代理覆盖",
      speedAllModels: "全部模型", speedCount: "{n} 轮", speedMetric: "图表指标", speedMetricTps: "tok/s", speedMetricTtft: "首字 (s)",
      speedNoMetric: "该指标暂无实测值", speedNoModel: "当前可见轮次中没有此模型的记录", speedPlotHint: "最近 {n} 轮 · {unit}",
      railPlacement: "右侧固定栏位置", floatingRail: "悬浮", dockedRight: "固定右侧", autoShowProgress: "AI 调用时自动显示进度", pinProgress: "固定显示进度", placeOverviewOpt: "会话概览：显示位置", placeUsageOpt: "额度与用量：显示位置", priceSyncOpt: "每天联网同步模型价目（models.dev，手填价目优先）", mcpDetailOpt: "步骤内 MCP 调用显示参数与返回值（读取会话正文）", mcpDetailTitle: "MCP 调用详情", mcpDetailOff: "未开启：在设置中打开「步骤内 MCP 调用显示参数与返回值」后可查看", mcpDetailNone: "最近步骤里没有 MCP 调用", mcpNoResult: "未取得返回值", mcpTruncated: "内容过长，已截断", mcpErrored: "出错", tokenStats: "Token 统计", tkTotal: "总用量", tkSystem: "系统提示词", tkUser: "用户消息", tkSkills: "技能注入", tkThinking: "模型思考", tkToolDefs: "工具定义", tkInjected: "注入内容", tkToolCalls: "工具调用", tkReply: "模型回复", tkOther: "其他（含已压缩的早期消息）", stepTypes: "步骤类型（全会话）", stTypeUser: "用户输入", stTypeModel: "模型响应", stTypeSystem: "系统消息", stTypeGeneric: "通用步骤", stTypeN: "类型 {n}",tkHint: "各项均为估算（≈）：按每次请求的上下文构成累计，一条助手消息里的正文、工具调用与思考按字节占比拆分。",
    },
    en: {
      railObserved: "Observed: {n}", railWait: "Input needed", railFailed: "Failed",
      railWarn: "No change for 120s", railLong: "No change for 300s", railDown: "Disconnected",
      railEnd: "Ended", railObservedTime: "Observed", railElapsedTime: "Run duration",
      railPrev: "Earlier", railExpand: "Expand", railLess: "Collapse",
      railCompare: "Compare", railAxis: "Timeline", railRows: "Compact",
      railReview: "Run review", railFiles: "File changes", railTest: "Tests",
      railAccepted: "Acceptance", railUnsure: "Unverified", railPartial: "Observed segment only",
      railHealth: "Observation & privacy", railOnline: "Desktop bridge online", railRead: "View redacted tool details",
      railCumulative: "Per child session · not added to parent", railStats: "Session totals", railSessionLevel: "Session · observed direct children",
      railNoSample: "No direct children observed", railLocating: "Waiting for target pane", railUpdated: "Last activity",
      railRecords: "Steps", railCurrent: "Current action", railEvidence: "Show evidence",
      railTime: "Duration", railState: "Status", railFromInput: "Since input",
      railPick: "Subagent {n}",
      // Session overview: prompt optimizer usage
      optTitle: "Prompt optimization", optTag: "Optimizer", optShareNote: "Rows tagged Optimizer are included in the totals above; rows tagged Third-party · excluded are third-party model usage, counted separately.", optTitleToday: "Prompt optimization today", optNotCounted: "Optimizer usage, not counted in session tokens", optRuns: "Runs", optModes: "quick {n} · deep {d}", optFails: "{n} failed or cancelled", optTokens: "Optimizer tokens", optCalls: "{n} model calls", optTime: "Time spent", optBySource: "By source", optClient: "Client", optSrcVal: "runs {n} · {t}", optRecent: "Recent runs", optDeep: "deep", optNormal: "quick", optCancelled: "Cancelled", optEstNote: "≈ means estimated: older Antigravity language servers do not report built-in model usage, so tokens are estimated from text length (about 1 token per CJK character, otherwise 4 characters per token); newer language servers and custom APIs use the usage they return.",
      optBuiltin: "Built-in models", optCustom: "Third-party models", optBuiltinShort: "built-in", optCustomShort: "3rd-party", optCounted: "in session", optSeparate: "separate", optTagCustom: "Third-party · excluded", optRunsShort: "Runs", optSumLine: "{n} runs · {t} · {c}", optNone: "Not used", optInTotal: "incl. optimizer {v}", optSrcLine: "IDE {i} · Client {c}", optCountedNote: "Optimizer runs on built-in models (Antigravity's own, same quota) are included in the totals above; third-party models are counted separately and excluded.", optCatalogNote: "Third-party models are priced at the official public rates on models.dev; relays and resellers may charge differently. Reference only.", optCatalogHint: "Official models.dev price, reference only", todayAvg: "Today's average", openMonitorHint: "Open Agy-Proxy · Session monitor inside the client", speedOpen: "Per-turn speed and duration for this conversation", speedTitle: "Output speed details", speedAvg: "Average", speedMedian: "Median", speedMax: "Fastest", speedMin: "Slowest", speedTtftAvg: "Avg first token", speedGenTotal: "Total generation", speedCol: "Speed", speedDur: "Time", speedOut: "Output", speedBack: "Back to overview", speedEmpty: "No turns with measurable speed yet", speedNote: "Time = first-token wait + generation; speed = output tokens ÷ generation time. Main conversation only, excluding subagents and the optimizer.",
      switchLanguage: "Switch language", langName: "English", navProxy: "Proxy settings", navMonitor: "Session monitor", navToggle: "Expand or collapse the Agy-Proxy menu",
      accountTitle: "Account", accountName: "Account name", accountPlan: "Plan", accountCredits: "Quota", accountUnknown: "Unknown",
      accountFree: "Free", accountSubscribed: "Subscribed", accountUpgrade: "Upgrade",
      accountOpenPage: "Open account page", accountSettings: "Settings", accountSwitch: "Switch account",
      accountOthers: "Other accounts", accountNoOthers: "No other switchable accounts yet: sign out in the client, sign in to another account, then come back and use Save current sign-in.", accountSaveCurrent: "Save current sign-in",
      accountSwitchTo: "Switch to {name}", accountSwitchRestart: "Switch & restart", accountCancel: "Cancel",
      accountSwitchConfirm: "Antigravity Desktop will close and reopen; any reply being generated is interrupted, so save your work first. Sign-in data is written only after the client has fully exited, and nothing changes if the close is cancelled. The IDE's agy backend is restarted on the new account as well (a reply running in the IDE is interrupted too).",
      accountSwitching: "Switching: the client will close and reopen…", accountRestore: "Restore previous sign-in", accountSwRestored: "The previous sign-in was restored.", accountSwVerified: "Switched to {name}; verified after restart.",
      accountSwMismatch: "The account after restart does not match the target. You can restore the previous sign-in.", accountSwFailed: "Switching did not complete ({step}). You can restore the previous sign-in.", accountSwCancelled: "The client did not close (the close may have been cancelled); sign-in data was not changed.",
      accountSwVersion: "The sign-in format of client {v} has not been verified yet, so switching is unavailable.", accountSwOff: "Account switching is unavailable here ({reason}).", accountSwErr: "Not completed: {reason}",
      accountSwR_identityMismatch: "the stored sign-in does not match the displayed account", accountSwR_signedOut: "the client is not signed in", accountSwR_noIdentity: "the current sign-in cannot be matched to an account", accountSwR_busy: "a previous switch is still in progress", accountSwR_alreadyCurrent: "this is already the current account",
      accountAdd: "Add account", accountAddTip: "Sign in to another Google account in your browser and save it — the current sign-in stays as is",
      accountNoOthersAdd: "No other switchable accounts yet: use Add account to sign in to another Google account in your browser, then switch in one click.",
      accountLoginWaiting: "Google sign-in opened in your browser…", accountLoginSaving: "Saving the new account…", accountLoginDone: "Added {email}", accountLoginFailed: "Not added: {reason}",
      accountLoginR_denied: "authorization was cancelled", accountLoginR_timeout: "sign-in was not finished within 5 minutes", accountLoginR_noSecret: "no installed Antigravity was found",
      accountLoginR_secretRejected: "Google rejected this machine's Antigravity client secret (it can change with a client update); update the plugin and retry",
      accountLoginR_scopeMissing: "required permissions were unchecked", accountLoginR_noRefresh: "Google returned no refresh token", accountLoginR_invalidGrant: "the authorization code expired",
      accountLoginR_network: "cannot reach Google (check the proxy)", accountLoginR_listen: "could not open the local callback port",
      accountPromptCredits: "Prompt credits", accountFlowCredits: "Flow credits", accountLeft: "{p}% left", accountFull: "{a} / {m} left",
      accountPro: "Pro", accountUltra: "Ultra", accountGeminiWeek: "Gemini weekly quota", accountClaudeWeek: "Claude weekly quota", accountReset: "Resets: {time}", accountQuotaDisabled: "Disabled", accountSharedQuota: "From the host's shared third-party group, not a Claude-exclusive quota.",
      accountSampled: "Sampled at {time}", accountError: "Account details are unavailable right now", accountLoading: "Loading account details…",
      // Network self-check float
      netTitle: "Network self-check", netSubFail: "Proxy chain is broken; the Agent may be offline", netSubOk: "Proxy chain is healthy", netSubFixing: "Repairing…", netSubDone: "Repaired; takes effect after a restart", netSubNoFix: "No automatic fix available", netSubRestarting: "Restarting…", netSubChecking: "Checking…",
      netStep_dll: "DLL load", netStep_config: "Config file", netStep_port: "Proxy port", netStep_protocol: "Proxy protocol",
      netS_ok: "OK", netS_fail: "Failed", netS_warn: "Attention", netS_run: "In progress", netS_skip: "Skipped",
      net_noDir: "Install directory not found", net_dllMissing: "version.dll is missing from the install directory", net_dllNotLoaded: "version.dll is in place but not loaded by this process (restart needed)", net_dllBypass: "The DLL failed to read the config and fell back to direct (BYPASS) mode", net_needRestart: "Config changed; takes effect after a restart", net_loaded: "Loaded", net_unknown: "No load record yet",
      net_configMissing: "config.json does not exist", net_configInvalid: "config.json cannot be parsed", net_configOk: "{host}:{port} · {type}", net_proxyOff: "Proxy disabled (port is 0)",
      net_portClosed: "Nothing is listening on {host}:{port}; the proxy app may not be running", net_portOk: "Port reachable · {ms} ms",
      net_protocolMismatch: "Configured as {type}, but the port is actually a {alt} proxy", net_handshake: "Protocol handshake failed", net_auth: "Proxy authentication failed", net_tunnel: "Proxy is reachable but cannot reach the internet", net_tunnelOk: "Tunnel OK · {ms} ms", net_skipped: "Skipped",
      netAuto: "Auto repair", netManual: "Manual steps", netRecheck: "Check again", netLater: "Later", netRestartNow: "Restart now", netRestartLater: "Restart later", netCopy: "Copy", netCopied: "Copied", netOpenProxy: "Open proxy settings",
      netFix_plan: "Diagnose and look for a working proxy", netFix_write: "Write config.json (the old file is backed up)", netFix_dll: "Restore version.dll", netFix_verify: "Verify the new config",
      netPropProtocol: "Switch to the {type} protocol ({host}:{port})", netPropScan: "Use the local proxy {host}:{port} · {type}", netPropRestart: "Only a restart of the {app} is needed", netPropDll: "Restore version.dll from the extension's bundled copy",
      netFixNone: "No working local proxy found; follow the manual steps below", netFixFailed: "Repair failed: {reason}", netExpired: "The plan has expired; check again", netBackup: "The old config was backed up",
      netAskRestart: "The new config takes effect after restarting the {app}. Restart now?", netAppIde: "IDE", netAppClient: "client", netRestartFailed: "Restart failed: {reason}", netRestartingHint: "The {app} will close normally and reopen automatically",
      netManTitle: "Manual steps", netManStart: "Make sure the proxy app (Clash, v2rayN, …) is running with a local port enabled", netManPort: "Look up the actual port in the proxy app (mixed / SOCKS / HTTP) and put it in proxy.port of config.json", netManType: "proxy.type must match the port: socks5 for a SOCKS port, http for an HTTP port", netManAuth: "If the proxy needs credentials, fill in proxy.username and proxy.password", netManNode: "Proxy reachable but no internet: switch to a working node in the proxy app or check whether the subscription expired", netManInvalid: "config.json is malformed: fix it on the proxy settings page or restore a backup", netManCreate: "Click \"Restore defaults\" on the proxy settings page to create config.json, then set the proxy port", netManLogs: "Check the newest proxy-*.log under logs in the install directory for the reason", netManDll: "Run setup.bat from the release package to reinstall the patch", netManDllIde: "Click \"Repair patch\" in the Antigravity Proxy sidebar, or run setup.bat from the release package", netManRestart: "Restart the {app} after the change", netManDoctor: "Still broken: run doctor.bat from the release package to produce a diagnostic report", netManPath: "Config file", netManSnippet: "Suggested proxy config",
      floatTitle: "Overview: floating", floatUsage: "Quota & usage: floating", autoSide: "Show progress & subagents when the AI runs", railPinned: "Pin progress & subagents", optOn: "On", optOff: "Off", editFields: "Edit fields",
      railTitle: "Progress & subagents", railProgress: "Run progress", railSubagents: "Subagents", railStepN: "Step {n}", railStepDone: "Done", railStepWait: "Recorded", railCount: "{done} / {total} done", railSteps: "{n} steps", railSubTotal: "Subagents total {v} tokens (estimate)", subTokens: "Of which subagents", subTokensSub: "{n} · {p} of session", bridgeAmbiguous: "Multiple data bridges detected; ownership can't be determined, so nothing is shown (close the extra windows and retry)", railNone: "No step records", railNoSubs: "No subagent calls",
      railUnknown: "Progress data unavailable (needs a newer desktop plugin)", railSubUnknown: "Subagent data unavailable: the adapter is off; names can be read while the host's right panel is open.", railFromHost: "Names come from the host UI; state unknown.", railHint: "Reads step types, timings and usage only — never parameters or content.", subStopped: "Stopped", subStopping: "Stopping",
      railElapsed: "elapsed {t}", railLastRun: "last run {t}", railStepsOf: "{done} / {total} steps", railDelegated: "delegated {n} subagent(s)", railKidsRunning: "{n} subagent(s) running", railEarlier: "{n} earlier group(s) folded", railWaitFirst: "Sent; waiting for the first step", railKRun: "{n} running", railKDone: "{n} done", railKStop: "{n} stopped", subExecSteps: "{n} steps so far", openOverview: "Open session overview", subRecords: "Subagent records", subRecordsAux: "{n} · newest first", subModelLine: "{model} · input {i} · cache {c} · output {o}",
      todayConvs: "{n} conversations", todayHint: "New chat: totals across all conversations today. Switches to this conversation once you send a message or pick an older one.",
      ambiguousClient: "Multiple desktop services; the owner of this window is unknown. Edit settings in the desktop monitor.",
      delegations: "Observed delegations", directChildren: "Direct subagents (partial)", otherMcp: "Other MCP (anonymous)", eventOk: "Succeeded", eventFailed: "Failed",
      overview: "Session overview", usage: "Quota & usage", running: "Running", idle: "Idle", noData: "No data yet", newChat: "New chat",
      sessionTokens: "Session tokens", speed: "Output speed", lastAvg: "Last turn · session avg", turnsCount: "{n} requests",
      composition: "Token mix", cacheNotInInput: "Cache not counted as input", input: "Input", cacheRead: "Cache read", output: "Output",
      perTurn: "Per turn", recentTurns: "Last {n} turns", context: "Context window", limit: "Limit {v}", mainAgent: "This conversation",
      ctxWarn: "{p}% used, nearing the warning line", ctxCrit: "{p}% used, consider compacting", live: "Live metrics", lastVsAvg: "Last / avg",
      cacheHit: "Cache hit", ttft: "First token", reqs: "Requests", failed: "{n} failed", cost: "Cost estimate", avg: "avg {v}",
      costHint: "Estimated from built-in prices; reference only", noPrice: "No matching price", updatedAt: "Updated {t}", openMonitor: "Open full monitor",
      quota: "Quota", allGroups: "All groups", currentModel: "Current model", fiveHour: "5 hours", weekly: "Weekly",
      resetIn: "Resets in {d} · {t}", full: "Full", today: "Today", thisSession: "Session", todayUsage: "Usage today", sessionUsage: "Session usage",
      allClients: "All local clients", tokenTotal: "Tokens", requests: "{n} requests", modelShare: "By model", byToken: "By tokens",
      sessionSpeed: "Session speed", hostData: "From host · refreshed {t}", quotaUnavailable: "Quota is unavailable right now", editPrices: "Edit prices",
      fields: "Summary fields", selected: "{n} selected", fieldsHint: "Tick the fields to show. Lower numbers stay visible longer when space runs out.",
      reset: "Reset", done: "Done", style: "Style", styleA: "Text", styleB: "Pills", styleC: "Icons", styleD: "Meters",
      unit: "Units", customize: "Customize summary", close: "Close", refresh: "Refresh quota", moveUp: "Move up", moveDown: "Move down",
      bridgeDown: "Extension not connected, no session data", turnN: "Turn {n}", expand: "Press Enter for details", none: "No fields selected",
      d: "d ", h: "h ", m: "m", lowQuota: "Quota low", critQuota: "Quota critical",
      lab_ctx: "Ctx", lab_tps: "", lab_hit: "Cache", lab_total: "Total", lab_ttft: "TTFT", lab_cost: "~", lab_week: "Wk",
      lab_today: "Today", lab_todayCost: "Today ~", lab_input: "In", lab_output: "Out",
      thinkingOf: "Output includes {v} thinking", costPartial: "Some models have no price; estimate only",
      placement: "Position", placeTitlebar: "Title bar", placeModel: "Beside model", placeComposer: "Input box", placeDock: "Docked right",
      noBridgeClient: "Desktop monitor disconnected; local settings and session data are unavailable", savePending: "Your change will be saved once the monitor plugin connects", localMonitorHint: "If Session Monitor is missing from Plugins, check which tools are enabled in Customizations → Installed → Antigravity Proxy Monitor → MCP.", localPricesHint: "Edit prices in the desktop monitor’s price page.",
      activity: "Session activity", activityScope: "Recent observations only, not budgets or declarations", unknown: "Unknown", agents: "Subagents", skills: "Skills", compression: "Compression", hostAppearance: "Appearance shared on this host",
      range3: "3d", range7: "7d", range30: "30d", usage3d: "Usage, last 3 days", usage7d: "Usage, last 7 days", usage30d: "Usage, last 30 days",
      loading: "Loading…", unknownTsNote: "{n} more turns have no timestamp and are not counted",
      statistics: "Statistics", mcpToolCalls: "MCP tool calls", skillInvocations: "Skill invocations", subagentInvocations: "Subagent invocations", sessionCompression: "Session compression",
      viewMcpDetails: "View MCP tool details", viewToolCall: "View tool call details", parameters: "Parameters", returnValue: "Return value", copyAll: "Copy all", copyParameters: "Copy parameters", copyReturnValue: "Copy return value",
      subagentConfig: "Subagent configuration", globalSettings: "Global settings", model: "Model", thinkingLevel: "Thinking level", timeout: "Timeout", maxRetries: "Max retries", agentOverrides: "Agent overrides",
      speedAllModels: "All models", speedCount: "{n} turns", speedMetric: "Chart metric", speedMetricTps: "tok/s", speedMetricTtft: "First token (s)",
      speedNoMetric: "No measurements for this metric", speedNoModel: "No visible turns match this model", speedPlotHint: "Last {n} turns · {unit}",
      railPlacement: "Right rail position", floatingRail: "Floating", dockedRight: "Docked right", autoShowProgress: "Auto-show progress on AI calls", pinProgress: "Pin progress", placeOverviewOpt: "Session overview: position", placeUsageOpt: "Quota & usage: position", priceSyncOpt: "Sync model prices daily from models.dev (your own prices win)", mcpDetailOpt: "Show MCP call parameters and results in steps (reads conversation content)", mcpDetailTitle: "MCP call details", mcpDetailOff: "Off: turn on “Show MCP call parameters and results in steps” in settings to view", mcpDetailNone: "No MCP calls in recent steps", mcpNoResult: "No result captured", mcpTruncated: "Too long, truncated", mcpErrored: "Error", tokenStats: "Token breakdown", tkTotal: "Total", tkSystem: "System prompt", tkUser: "User messages", tkSkills: "Skills", tkThinking: "Thinking", tkToolDefs: "Tool definitions", tkInjected: "Injected", tkToolCalls: "Tool calls", tkReply: "Replies", tkOther: "Other (incl. compacted history)", stepTypes: "Step types (whole session)", stTypeUser: "User input", stTypeModel: "Model response", stTypeSystem: "System message", stTypeGeneric: "Generic step", stTypeN: "Type {n}",tkHint: "All values are estimates (≈): accumulated from each request's context; text, tool calls and thinking inside one assistant message are split by byte share.",
    },
    ru: {
      railObserved: "Видно: {n}", railWait: "Нужен ответ", railFailed: "Ошибка",
      railWarn: "Без изменений 120 с", railLong: "Без изменений 300 с", railDown: "Нет связи",
      railEnd: "Завершено", railObservedTime: "Наблюдение", railElapsedTime: "Время запуска",
      railPrev: "Ранее", railExpand: "Развернуть", railLess: "Свернуть",
      railCompare: "Сравнить", railAxis: "Шкала", railRows: "Список",
      railReview: "Итоги", railFiles: "Изменения файлов", railTest: "Тесты",
      railAccepted: "Приёмка", railUnsure: "Не проверено", railPartial: "Только видимый отрезок",
      railHealth: "Данные и приватность", railOnline: "Мост подключён", railRead: "Показать данные инструментов",
      railCumulative: "За сессию · отдельно от родителя", railStats: "За сессию", railSessionLevel: "Сессия · видимые подагенты",
      railNoSample: "Подагенты не обнаружены", railLocating: "Ожидание панели", railUpdated: "Активность",
      railRecords: "Шаги", railCurrent: "Сейчас", railEvidence: "Показать шаги",
      railTime: "Время", railState: "Статус", railFromInput: "От ввода",
      railPick: "Подагент {n}",
      // Обзор сессии: расход оптимизатора запросов
      optTitle: "Оптимизация запросов", optTag: "Оптимизатор", optShareNote: "Строки с меткой «Оптимизатор» входят в итоги выше; строки «Сторонняя · не входит» — расход сторонних моделей, считается отдельно.", optTitleToday: "Оптимизация запросов сегодня", optNotCounted: "Расход оптимизатора, не входит в токены сессии", optRuns: "Запуски", optModes: "быстрых {n} · глубоких {d}", optFails: "ошибок или отмен: {n}", optTokens: "Токены оптимизатора", optCalls: "вызовов модели: {n}", optTime: "Затрачено времени", optBySource: "По источникам", optClient: "Клиент", optSrcVal: "запусков: {n} · {t}", optRecent: "Последние запуски", optDeep: "глубокий", optNormal: "быстрый", optCancelled: "Отменено", optEstNote: "≈ — оценка: старые языковые серверы Antigravity не сообщают расход встроенных моделей, поэтому токены оцениваются по длине текста (около 1 токена на иероглиф, иначе 4 символа на токен); новые языковые серверы и свои API передают фактический расход.",
      optBuiltin: "Встроенные модели", optCustom: "Сторонние модели", optBuiltinShort: "встроенная", optCustomShort: "сторонняя", optCounted: "в сессии", optSeparate: "отдельно", optTagCustom: "Сторонняя · не входит", optRunsShort: "Запуски", optSumLine: "{n} зап. · {t} · {c}", optNone: "Не использовались", optInTotal: "вкл. оптимизатор {v}", optSrcLine: "IDE {i} · Клиент {c}", optCountedNote: "Запуски оптимизатора на встроенных моделях (свои модели Antigravity, та же квота) входят в итоги выше; сторонние модели считаются отдельно и не входят.", optCatalogNote: "Сторонние модели оценены по официальным публичным ценам models.dev; посредники и перепродавцы могут брать иначе. Только для справки.", optCatalogHint: "Официальная цена models.dev, для справки", todayAvg: "Среднее за сегодня", openMonitorHint: "Открыть Agy-Proxy · Монитор сессий в клиенте", speedOpen: "Скорость и длительность каждого хода этой сессии", speedTitle: "Скорость вывода по ходам", speedAvg: "Среднее", speedMedian: "Медиана", speedMax: "Быстрее всего", speedMin: "Медленнее всего", speedTtftAvg: "Средн. первый токен", speedGenTotal: "Всего генерации", speedCol: "Скорость", speedDur: "Время", speedOut: "Вывод", speedBack: "К обзору", speedEmpty: "Пока нет ходов с измеримой скоростью", speedNote: "Время = ожидание первого токена + генерация; скорость = токены вывода ÷ время генерации. Только основная сессия, без субагентов и оптимизатора.",
      switchLanguage: "Сменить язык", langName: "Русский", navProxy: "Настройки прокси", navMonitor: "Монитор сессий", navToggle: "Развернуть или свернуть меню Agy-Proxy",
      accountTitle: "Аккаунт", accountName: "Имя аккаунта", accountPlan: "Тариф", accountCredits: "Квота", accountUnknown: "Неизвестно",
      accountFree: "Free", accountSubscribed: "Подписка активна", accountUpgrade: "Обновить",
      accountOpenPage: "Открыть страницу аккаунта", accountSettings: "Настройки", accountSwitch: "Сменить аккаунт",
      accountOthers: "Другие аккаунты", accountNoOthers: "Других аккаунтов для смены пока нет: выйдите в клиенте, войдите в другой аккаунт и нажмите «Сохранить текущий вход».", accountSaveCurrent: "Сохранить текущий вход",
      accountSwitchTo: "Переключить на {name}", accountSwitchRestart: "Сменить и перезапустить", accountCancel: "Отмена",
      accountSwitchConfirm: "Antigravity Desktop закроется и откроется снова; текущая генерация прервётся — сохраните работу. Данные входа записываются только после полного выхода клиента; при отмене закрытия ничего не меняется. Фон IDE (agy) тоже перезапустится на новом аккаунте (текущая генерация в IDE прервётся).",
      accountSwitching: "Переключение: клиент закроется и откроется снова…", accountRestore: "Вернуть прежний вход", accountSwRestored: "Прежний вход восстановлен.", accountSwVerified: "Переключено на {name}; проверено после перезапуска.",
      accountSwMismatch: "После перезапуска аккаунт не совпал с целевым. Можно вернуть прежний вход.", accountSwFailed: "Переключение не завершено ({step}). Можно вернуть прежний вход.", accountSwCancelled: "Клиент не закрылся (возможно, закрытие отменено); данные входа не изменены.",
      accountSwVersion: "Формат входа клиента {v} ещё не проверен, смена недоступна.", accountSwOff: "Смена аккаунта здесь недоступна ({reason}).", accountSwErr: "Не выполнено: {reason}",
      accountSwR_identityMismatch: "сохранённый вход не совпадает с показанным аккаунтом", accountSwR_signedOut: "клиент не выполнил вход", accountSwR_noIdentity: "не удалось определить аккаунт текущего входа", accountSwR_busy: "предыдущее переключение ещё выполняется", accountSwR_alreadyCurrent: "это уже текущий аккаунт",
      accountAdd: "Добавить аккаунт", accountAddTip: "Войдите в другой аккаунт Google в браузере и сохраните его — текущий вход не меняется",
      accountNoOthersAdd: "Других аккаунтов пока нет: нажмите «Добавить аккаунт» и войдите в другой аккаунт Google в браузере — затем переключение в один клик.",
      accountLoginWaiting: "Вход Google открыт в браузере…", accountLoginSaving: "Сохраняем новый аккаунт…", accountLoginDone: "Добавлен {email}", accountLoginFailed: "Не добавлено: {reason}",
      accountLoginR_denied: "авторизация отменена", accountLoginR_timeout: "вход не завершён за 5 минут", accountLoginR_noSecret: "установленный Antigravity не найден",
      accountLoginR_secretRejected: "Google отклонил секрет клиента Antigravity на этом компьютере (он может меняться при обновлении клиента); обновите плагин и повторите",
      accountLoginR_scopeMissing: "сняты обязательные разрешения", accountLoginR_noRefresh: "Google не выдал токен обновления", accountLoginR_invalidGrant: "код авторизации истёк",
      accountLoginR_network: "нет связи с Google (проверьте прокси)", accountLoginR_listen: "не удалось открыть локальный порт",
      accountPromptCredits: "Кредиты промптов", accountFlowCredits: "Кредиты Flow", accountLeft: "Осталось {p}%", accountFull: "Осталось {a} / {m}",
      accountPro: "Pro", accountUltra: "Ultra", accountGeminiWeek: "Недельная квота Gemini", accountClaudeWeek: "Недельная квота Claude", accountReset: "Сброс: {time}", accountQuotaDisabled: "Не включено", accountSharedQuota: "Квота общей группы сторонних моделей хоста, а не отдельная квота Claude.",
      accountSampled: "Замер: {time}", accountError: "Сведения об аккаунте сейчас недоступны", accountLoading: "Загрузка сведений об аккаунте…",
      // Плавающее окно самопроверки сети
      netTitle: "Самопроверка сети", netSubFail: "Цепочка прокси не работает; Agent может быть без сети", netSubOk: "Цепочка прокси работает", netSubFixing: "Исправление…", netSubDone: "Исправлено; вступит в силу после перезапуска", netSubNoFix: "Автоматическое исправление недоступно", netSubRestarting: "Перезапуск…", netSubChecking: "Проверка…",
      netStep_dll: "Загрузка DLL", netStep_config: "Файл конфигурации", netStep_port: "Порт прокси", netStep_protocol: "Протокол прокси",
      netS_ok: "Норма", netS_fail: "Ошибка", netS_warn: "Внимание", netS_run: "Выполняется", netS_skip: "Пропущено",
      net_noDir: "Каталог установки не найден", net_dllMissing: "В каталоге установки нет version.dll", net_dllNotLoaded: "version.dll на месте, но не загружена этим процессом (нужен перезапуск)", net_dllBypass: "DLL не смогла прочитать конфигурацию и перешла в прямой режим (BYPASS)", net_needRestart: "Конфигурация изменена; вступит в силу после перезапуска", net_loaded: "Загружена", net_unknown: "Записей о загрузке пока нет",
      net_configMissing: "config.json не существует", net_configInvalid: "Не удаётся разобрать config.json", net_configOk: "{host}:{port} · {type}", net_proxyOff: "Прокси отключён (порт 0)",
      net_portClosed: "На {host}:{port} никто не слушает; возможно, прокси-программа не запущена", net_portOk: "Порт доступен · {ms} мс",
      net_protocolMismatch: "Указан {type}, но на порту на самом деле прокси {alt}", net_handshake: "Ошибка рукопожатия протокола", net_auth: "Ошибка аутентификации прокси", net_tunnel: "Прокси доступен, но выйти в интернет через него нельзя", net_tunnelOk: "Туннель в порядке · {ms} мс", net_skipped: "Пропущено",
      netAuto: "Исправить автоматически", netManual: "Вручную", netRecheck: "Проверить снова", netLater: "Позже", netRestartNow: "Перезапустить", netRestartLater: "Перезапустить позже", netCopy: "Копировать", netCopied: "Скопировано", netOpenProxy: "Открыть настройки прокси",
      netFix_plan: "Диагностика и поиск рабочего прокси", netFix_write: "Запись config.json (старый файл сохраняется в резервной копии)", netFix_dll: "Восстановление version.dll", netFix_verify: "Проверка новой конфигурации",
      netPropProtocol: "Перейти на протокол {type} ({host}:{port})", netPropScan: "Использовать локальный прокси {host}:{port} · {type}", netPropRestart: "Нужен только перезапуск: {app}", netPropDll: "Восстановить version.dll из копии в расширении",
      netFixNone: "Рабочий локальный прокси не найден; выполните шаги ниже вручную", netFixFailed: "Не удалось исправить: {reason}", netExpired: "План устарел; проверьте снова", netBackup: "Старая конфигурация сохранена",
      netAskRestart: "Новая конфигурация вступит в силу после перезапуска ({app}). Перезапустить сейчас?", netAppIde: "IDE", netAppClient: "клиент", netRestartFailed: "Не удалось перезапустить: {reason}", netRestartingHint: "{app} закроется штатно и откроется снова",
      netManTitle: "Шаги вручную", netManStart: "Убедитесь, что прокси-программа (Clash, v2rayN и т. п.) запущена и локальный порт включён", netManPort: "Посмотрите фактический порт в прокси-программе (mixed / SOCKS / HTTP) и укажите его в proxy.port файла config.json", netManType: "proxy.type должен соответствовать порту: socks5 для SOCKS, http для HTTP", netManAuth: "Если прокси требует учётные данные, заполните proxy.username и proxy.password", netManNode: "Прокси доступен, но интернета нет: смените узел в прокси-программе или проверьте подписку", netManInvalid: "config.json повреждён: исправьте его на странице настроек прокси или восстановите из резервной копии", netManCreate: "Нажмите «Сбросить по умолчанию» на странице настроек прокси, чтобы создать config.json, затем укажите порт", netManLogs: "Причину смотрите в последнем proxy-*.log в каталоге logs установки", netManDll: "Запустите setup.bat из пакета выпуска, чтобы переустановить патч", netManDllIde: "Нажмите «Исправить патч» на боковой панели Antigravity Proxy или запустите setup.bat из пакета выпуска", netManRestart: "После изменения перезапустите: {app}", netManDoctor: "Не помогло: запустите doctor.bat из пакета выпуска для отчёта диагностики", netManPath: "Файл конфигурации", netManSnippet: "Предлагаемая конфигурация прокси",
      floatTitle: "Обзор сессии: плавающий", floatUsage: "Квоты и использование: плавающий", autoSide: "Показывать прогресс и субагентов при вызовах ИИ", railPinned: "Закрепить прогресс и субагентов", optOn: "Вкл", optOff: "Выкл", editFields: "Изменить поля",
      railTitle: "Прогресс и субагенты", railProgress: "Ход выполнения", railSubagents: "Субагенты", railStepN: "Шаг {n}", railStepDone: "Готово", railStepWait: "Записан", railCount: "Готово {done} из {total}", railSteps: "шагов: {n}", railSubTotal: "Всего у субагентов: {v} токенов (оценка)", subTokens: "Из них субагенты", subTokensSub: "{n} · {p} сессии", bridgeAmbiguous: "Обнаружено несколько каналов данных; принадлежность определить нельзя, поэтому данные не показываются (закройте лишние окна и повторите)", railNone: "Записей о шагах нет", railNoSubs: "Вызовов субагентов нет",
      railUnknown: "Данные о ходе выполнения недоступны (нужен более новый плагин)", railSubUnknown: "Данные о субагентах недоступны: адаптер не включён; имена можно прочитать при открытой правой панели хоста.", railFromHost: "Имена взяты из интерфейса хоста, состояние неизвестно.", railHint: "Читаются только типы шагов, время и расход — без параметров и содержимого.", subStopped: "Остановлен", subStopping: "Останавливается",
      railElapsed: "прошло {t}", railLastRun: "прошлый запуск {t}", railStepsOf: "{done} / {total} шагов", railDelegated: "делегировано субагентов: {n}", railKidsRunning: "субагентов работает: {n}", railEarlier: "свёрнуто ранних групп: {n}", railWaitFirst: "Отправлено; ожидание первого шага", railKRun: "работает: {n}", railKDone: "готово: {n}", railKStop: "остановлено: {n}", subExecSteps: "выполнено шагов: {n}", openOverview: "Открыть обзор сессии", subRecords: "Записи субагентов", subRecordsAux: "{n} · сначала новые", subModelLine: "{model} · ввод {i} · кэш {c} · вывод {o}",
      todayConvs: "Сессий: {n}", todayHint: "Новый чат: сумма по всем сессиям за сегодня. После первого сообщения или выбора прежней сессии переключится на неё.",
      ambiguousClient: "Найдено несколько настольных служб; владелец окна неизвестен. Измените настройки в настольном мониторе.",
      delegations: "Наблюдаемые делегирования", directChildren: "Прямые субагенты (частично)", otherMcp: "Другой MCP (анонимно)", eventOk: "Успех", eventFailed: "Ошибка",
      overview: "Обзор сессии", usage: "Квоты и использование", running: "Выполняется", idle: "Простаивает", noData: "Данных пока нет", newChat: "Новый чат",
      sessionTokens: "Токены сессии", speed: "Скорость вывода", lastAvg: "Последний ход · среднее по сессии", turnsCount: "Запросов: {n}",
      composition: "Состав токенов", cacheNotInInput: "Кэш не входит во вход", input: "Вход", cacheRead: "Чтение кэша", output: "Выход",
      perTurn: "По ходам", recentTurns: "Последние ходы: {n}", context: "Окно контекста", limit: "Лимит {v}", mainAgent: "Этот диалог",
      ctxWarn: "Занято {p}%, близко к порогу", ctxCrit: "Занято {p}%, стоит сжать контекст", live: "Текущие показатели", lastVsAvg: "Последний / среднее",
      cacheHit: "Попадания в кэш", ttft: "Первый токен", reqs: "Запросы", failed: "Ошибок: {n}", cost: "Оценка стоимости", avg: "в среднем {v}",
      costHint: "Оценка по встроенному прайсу, только для справки", noPrice: "Нет подходящей цены", updatedAt: "Обновлено {t}", openMonitor: "Открыть полный монитор",
      quota: "Квота", allGroups: "Все группы", currentModel: "Текущая модель", fiveHour: "5 часов", weekly: "Неделя",
      resetIn: "Сброс через {d} · {t}", full: "Полная", today: "Сегодня", thisSession: "Сессия", todayUsage: "Использование сегодня", sessionUsage: "Использование сессии",
      allClients: "Все локальные клиенты", tokenTotal: "Токены", requests: "Запросов: {n}", modelShare: "По моделям", byToken: "По токенам",
      sessionSpeed: "Скорость сессии", hostData: "От хоста · обновлено {t}", quotaUnavailable: "Квота сейчас недоступна", editPrices: "Изменить цены",
      fields: "Поля сводки", selected: "Выбрано: {n}", fieldsHint: "Отметьте поля для показа. При нехватке места первыми скрываются поля с большим номером.",
      reset: "Сбросить", done: "Готово", style: "Стиль", styleA: "Текст", styleB: "Плашки", styleC: "Значки", styleD: "Шкалы",
      unit: "Единицы", customize: "Настроить сводку", close: "Закрыть", refresh: "Обновить квоту", moveUp: "Вверх", moveDown: "Вниз",
      bridgeDown: "Расширение не подключено, данных сессии нет", turnN: "Ход {n}", expand: "Нажмите Enter для подробностей", none: "Поля не выбраны",
      d: "д", h: "ч", m: "мин", lowQuota: "Квота на исходе", critQuota: "Квота почти исчерпана",
      lab_ctx: "Контекст", lab_tps: "", lab_hit: "Кэш", lab_total: "Всего", lab_ttft: "TTFT", lab_cost: "~", lab_week: "Нед.",
      lab_today: "Сегодня", lab_todayCost: "Сегодня ~", lab_input: "Вх", lab_output: "Вых",
      thinkingOf: "В выводе рассуждения: {v}", costPartial: "Для некоторых моделей нет цен; только оценка",
      placement: "Расположение", placeTitlebar: "Строка заголовка", placeModel: "Рядом с моделью", placeComposer: "Поле ввода", placeDock: "Панель справа",
      noBridgeClient: "Настольный монитор не подключён: настройки и данные сессии недоступны", savePending: "Изменение сохранится, когда подключится плагин монитора", localMonitorHint: "Если в разделе Plugins нет Session Monitor, проверьте, какие инструменты включены: Персонализация → Установлено → Antigravity Proxy Monitor → MCP.", localPricesHint: "Цены меняются на странице цен настольного монитора.",
      activity: "Активность сессии", activityScope: "Только недавние события, не бюджеты или объявления", unknown: "Неизвестно", agents: "Субагенты", skills: "Навыки", compression: "Сжатие", hostAppearance: "Общий вид в этом приложении",
      range3: "3 дн.", range7: "7 дн.", range30: "30 дн.", usage3d: "Использование за 3 дня", usage7d: "Использование за 7 дней", usage30d: "Использование за 30 дней",
      loading: "Загрузка…", unknownTsNote: "Ещё {n} ходов без времени, не учтены",
      statistics: "Статистика", mcpToolCalls: "Вызовы инструментов MCP", skillInvocations: "Вызовы навыков", subagentInvocations: "Вызовы подагентов", sessionCompression: "Сжатие сессии",
      viewMcpDetails: "Просмотреть детали инструмента MCP", viewToolCall: "Просмотреть детали вызова", parameters: "Параметры", returnValue: "Возвращаемое значение", copyAll: "Копировать всё", copyParameters: "Копировать параметры", copyReturnValue: "Копировать возвращаемое значение",
      subagentConfig: "Конфигурация субагента", globalSettings: "Глобальные параметры", model: "Модель", thinkingLevel: "Уровень обдумывания", timeout: "Истечение времени", maxRetries: "Максимум попыток", agentOverrides: "Переопределение агентов",
      speedAllModels: "Все модели", speedCount: "{n} ход.", speedMetric: "Метрика графика", speedMetricTps: "tok/s", speedMetricTtft: "Первый токен (s)",
      speedNoMetric: "Нет измерений для этой метрики", speedNoModel: "Нет видимых ходов с этой моделью", speedPlotHint: "Последние {n} ход. · {unit}",
      railPlacement: "Позиция правой боковой панели", floatingRail: "Плавающая", dockedRight: "Закреплённая справа", autoShowProgress: "Автоматически показывать прогресс при вызовах ИИ", pinProgress: "Закрепить прогресс", placeOverviewOpt: "Обзор сессии: расположение", placeUsageOpt: "Квоты и использование: расположение", priceSyncOpt: "Раз в сутки синхронизировать цены моделей с models.dev (ваши цены приоритетнее)", mcpDetailOpt: "Показывать параметры и результаты вызовов MCP в шагах (читает содержимое сеанса)", mcpDetailTitle: "Сведения о вызовах MCP", mcpDetailOff: "Выключено: включите «Показывать параметры и результаты вызовов MCP в шагах» в настройках", mcpDetailNone: "В последних шагах нет вызовов MCP", mcpNoResult: "Результат не получен", mcpTruncated: "Слишком длинно, обрезано", mcpErrored: "Ошибка", tokenStats: "Статистика токенов", tkTotal: "Всего", tkSystem: "Системный промпт", tkUser: "Сообщения пользователя", tkSkills: "Навыки", tkThinking: "Размышления", tkToolDefs: "Определения инструментов", tkInjected: "Внедрённое", tkToolCalls: "Вызовы инструментов", tkReply: "Ответы модели", tkOther: "Прочее (в т.ч. сжатая история)", stepTypes: "Типы шагов (вся сессия)", stTypeUser: "Ввод пользователя", stTypeModel: "Ответ модели", stTypeSystem: "Системное сообщение", stTypeGeneric: "Общий шаг", stTypeN: "Тип {n}",tkHint: "Все значения — оценки (≈): суммируются по контексту каждого запроса; текст, вызовы инструментов и размышления внутри одного сообщения делятся по доле байтов.",
    },
  };

  /** 取文案：缺失时回退英文，再回退键名；{x} 占位替换 */
  function t(lang, key, params) {
    const dict = lang === "zh" || lang === "ru" ? TEXT[lang] : TEXT.en;
    let s = dict[key] !== undefined ? dict[key] : (TEXT.en[key] !== undefined ? TEXT.en[key] : key);
    if (params) for (const k of Object.keys(params)) s = s.split(`{${k}}`).join(String(params[k]));
    return s;
  }

  // ============================================================
  // 步骤类型（CORTEX_STEP_TYPE）：编号与名称取自宿主 language_server 内置的 protobuf 枚举描述（只读提取，118 项）。
  // 常用类型给出中 / 英 / 俄名称；其余显示枚举名（转成首字母大写的英文词组）；表里没有的编号显示「类型 N」。
  // 实测会话库里出现的主要是 14 用户输入、15 模型响应、101 系统消息、132 通用步骤（工具调用与子智能体委派都落在这一类）、23 检查点。
  // ============================================================
  const STEP_TYPE_NAMES = Object.freeze({
    0: "UNSPECIFIED", 1: "DUMMY", 2: "FINISH", 3: "PLAN_INPUT", 4: "MQUERY", 5: "CODE_ACTION",
    6: "GIT_COMMIT", 7: "GREP_SEARCH", 8: "VIEW_FILE", 9: "LIST_DIRECTORY", 10: "COMPILE", 13: "VIEW_CODE_ITEM",
    14: "USER_INPUT", 15: "PLANNER_RESPONSE", 17: "ERROR_MESSAGE", 21: "RUN_COMMAND", 23: "CHECKPOINT", 24: "PROPOSE_CODE",
    25: "FIND", 27: "SUGGESTED_RESPONSES", 28: "COMMAND_STATUS", 29: "MEMORY", 31: "READ_URL_CONTENT", 32: "VIEW_CONTENT_CHUNK",
    33: "SEARCH_WEB", 34: "RETRIEVE_MEMORY", 38: "MCP_TOOL", 39: "MANAGER_FEEDBACK", 40: "TOOL_CALL_PROPOSAL", 41: "TOOL_CALL_CHOICE",
    42: "TRAJECTORY_CHOICE", 45: "CLIPBOARD", 47: "VIEW_FILE_OUTLINE", 49: "POST_PR_REVIEW", 51: "LIST_RESOURCES", 52: "READ_RESOURCE",
    53: "LINT_DIFF", 54: "FIND_ALL_REFERENCES", 55: "BRAIN_UPDATE", 56: "OPEN_BROWSER_URL", 57: "RUN_EXTENSION_CODE", 59: "PROPOSAL_FEEDBACK",
    60: "TRAJECTORY_SEARCH", 61: "EXECUTE_BROWSER_JAVASCRIPT", 62: "LIST_BROWSER_PAGES", 63: "CAPTURE_BROWSER_SCREENSHOT", 64: "CLICK_BROWSER_PIXEL", 65: "READ_TERMINAL",
    66: "CAPTURE_BROWSER_CONSOLE_LOGS", 67: "READ_BROWSER_PAGE", 68: "BROWSER_GET_DOM", 73: "CODE_SEARCH", 74: "BROWSER_INPUT", 75: "BROWSER_MOVE_MOUSE",
    76: "BROWSER_SELECT_OPTION", 77: "BROWSER_SCROLL_UP", 78: "BROWSER_SCROLL_DOWN", 79: "BROWSER_CLICK_ELEMENT", 80: "BROWSER_PRESS_KEY", 81: "TASK_BOUNDARY",
    82: "NOTIFY_USER", 83: "CODE_ACKNOWLEDGEMENT", 84: "INTERNAL_SEARCH", 85: "BROWSER_SUBAGENT", 86: "FILE_CHANGE", 87: "MOVE",
    88: "BROWSER_SCROLL", 89: "KNOWLEDGE_GENERATION", 90: "EPHEMERAL_MESSAGE", 91: "GENERATE_IMAGE", 92: "DELETE_DIRECTORY", 93: "COMPILE_APPLET",
    94: "INSTALL_APPLET_DEPENDENCIES", 95: "INSTALL_APPLET_PACKAGE", 96: "BROWSER_RESIZE_WINDOW", 97: "BROWSER_DRAG_PIXEL_TO_PIXEL", 98: "CONVERSATION_HISTORY", 99: "KNOWLEDGE_ARTIFACTS",
    100: "SEND_COMMAND_INPUT", 101: "SYSTEM_MESSAGE", 102: "WAIT", 103: "AGENCY_TOOL_CALL", 104: "CIDER_AGENT_DUMMY", 105: "BUILD_CLEANER",
    106: "BLAZE_BUILD_TARGETS", 107: "BLAZE_TEST_TARGETS", 108: "SET_UP_FIREBASE", 109: "MOMA", 110: "RESTART_DEV_SERVER", 111: "DEPLOY_FIREBASE",
    112: "SHELL_EXEC", 113: "BROWSER_MOUSE_WHEEL", 114: "LINT_APPLET", 116: "KI_INSERTION", 117: "RETRIEVE_CONTENT", 118: "CRITIQUE",
    119: "FINDINGS", 120: "BROWSER_MOUSE_UP", 121: "BROWSER_MOUSE_DOWN", 122: "WORKSPACE_API", 123: "BROWSER_LIST_NETWORK_REQUESTS", 124: "BROWSER_GET_NETWORK_REQUEST",
    125: "BROWSER_REFRESH_PAGE", 126: "EDIT_NOTEBOOK", 127: "INVOKE_SUBAGENT", 128: "WRITE_BLOB", 129: "READ_NOTEBOOK", 130: "PROPOSE_AI_COMMENTS",
    131: "START_CODE_REVIEW", 132: "GENERIC", 133: "SET_UP_CLOUD_SQL", 134: "EXECUTE_NOTEBOOK", 135: "CLOUD_SQL_UPDATE_SCHEMA", 136: "RPC_ACTION",
    137: "CLOUD_SQL_EXECUTE_SQL", 138: "ASK_QUESTION", 139: "DIRECTORY_RULES", 140: "TOOL_SEARCH",
  });
  /** 常用步骤类型的显示名：[中文, English, Русский] */
  const STEP_TYPE_LABELS = Object.freeze({
    2: ["完成", "Finish", "Завершение"],
    3: ["计划输入", "Plan input", "Ввод плана"],
    5: ["代码修改", "Code action", "Правка кода"],
    7: ["文本搜索", "Grep search", "Поиск по тексту"],
    8: ["查看文件", "View file", "Просмотр файла"],
    9: ["列出目录", "List directory", "Список каталога"],
    14: ["用户输入", "User input", "Ввод пользователя"],
    15: ["模型响应", "Model response", "Ответ модели"],
    17: ["错误消息", "Error message", "Сообщение об ошибке"],
    21: ["运行命令", "Run command", "Запуск команды"],
    23: ["检查点", "Checkpoint", "Контрольная точка"],
    25: ["查找文件", "Find", "Поиск файлов"],
    28: ["命令状态", "Command status", "Статус команды"],
    31: ["读取网页", "Read URL", "Чтение URL"],
    33: ["网络搜索", "Web search", "Веб-поиск"],
    38: ["MCP 工具", "MCP tool", "Инструмент MCP"],
    47: ["文件大纲", "File outline", "Структура файла"],
    55: ["更新记忆", "Brain update", "Обновление памяти"],
    65: ["读取终端", "Read terminal", "Чтение терминала"],
    81: ["任务边界", "Task boundary", "Граница задачи"],
    82: ["通知用户", "Notify user", "Уведомление"],
    85: ["浏览器子智能体", "Browser subagent", "Браузерный субагент"],
    86: ["文件变更", "File change", "Изменение файла"],
    90: ["临时消息", "Ephemeral message", "Временное сообщение"],
    98: ["会话历史", "Conversation history", "История диалога"],
    99: ["知识条目", "Knowledge artifacts", "Артефакты знаний"],
    100: ["发送命令输入", "Send command input", "Ввод в команду"],
    101: ["系统消息", "System message", "Системное сообщение"],
    102: ["等待", "Wait", "Ожидание"],
    112: ["执行 Shell", "Shell exec", "Выполнение shell"],
    127: ["委派子智能体", "Invoke subagent", "Вызов субагента"],
    132: ["通用步骤", "Generic step", "Общий шаг"],
    138: ["提问", "Ask question", "Вопрос"],
    139: ["目录规则", "Directory rules", "Правила каталога"],
    140: ["工具搜索", "Tool search", "Поиск инструментов"],
  });

  /** 步骤类型显示名（lang 为 zh / en / ru）；不认识的编号显示「类型 N」，不猜含义 */
  function stepTypeLabel(lang, type) {
    const n = Number(type);
    const row = STEP_TYPE_LABELS[n];
    if (row) return row[lang === "zh" ? 0 : lang === "ru" ? 2 : 1];
    const name = Number.isInteger(n) ? STEP_TYPE_NAMES[n] : undefined;
    if (name) return name.charAt(0) + name.slice(1).toLowerCase().replace(/_/g, " ");
    return t(lang, "stTypeN", { n: Number.isFinite(n) ? n : "?" });
  }

  /** 由语言设置得到页面语言（zh / ru / en；读不到或识别不了的语言一律回落中文，与插件宿主的 resolveLang 口径一致） */
  function resolveLang(value) {
    const v = String(value || "").toLowerCase();
    if (v.startsWith("ru")) return "ru";
    if (v.startsWith("en")) return "en";
    return "zh";
  }

  /**
   * 桌面客户端面板语言的解析（返回 zh / en / ru）：
   * 显式选择（zh / en / ru）优先；auto 时先跟随界面翻译语言（i18n-pref.json：zh-cn / ru），翻译关闭时按系统语言，读不到再回落简体中文。
   * 设计意图：客户端界面本身是英文的，页面 html lang 与宿主下发的 locale 都是 en，不能拿来当默认语言。
   * @param {string} [pref] 设置里的 clientUiLang
   * @param {string} [translation] i18n-pref.json 的语言（zh-cn / ru / off）
   * @param {string} [locale] 系统语言（如 zh-CN）；缺省回落中文
   */
  function resolveUiLang(pref, translation, locale) {
    const p = String(pref || "").toLowerCase();
    if (p === "zh" || p === "en" || p === "ru") return p;
    const tr = String(translation || "").toLowerCase();
    if (tr === "zh-cn") return "zh";
    if (tr === "ru") return "ru";
    return resolveLang(locale);
  }

  function fieldName(kind, id, lang) {
    const f = FIELDS[kind] && FIELDS[kind][id];
    if (!f) return id;
    // 俄文标签缺失时回退英文
    return lang === "zh" ? f.zh : lang === "ru" ? (f.ru || f.en) : f.en;
  }

  /**
   * 校验字段列表：只保留已知字段、去重，并把遗漏的已知字段按默认顺序补在末尾（未勾选）。
   * 接受 ["io","ctx"]（只列勾选项）或 [{id,on}] 两种形式。
   * table 为默认清单（IDE 用 DEFAULT_FIELDS，桌面客户端用 CLIENT_DEFAULT_FIELDS）；未设置时按它给出默认勾选与顺序。
   */
  function sanitizeFields(kind, raw, table) {
    const defaults = (table || DEFAULT_FIELDS)[kind] || [];
    const known = FIELDS[kind] ? Object.keys(FIELDS[kind]) : [];
    const out = [];
    const seen = new Set();
    const list = Array.isArray(raw) ? raw : null;
    if (list) {
      for (const item of list) {
        const id = typeof item === "string" ? item : item && typeof item === "object" ? item.id : "";
        const on = typeof item === "string" ? true : Boolean(item && item.on);
        if (!known.includes(id) || seen.has(id)) continue;
        seen.add(id);
        out.push({ id, on });
      }
    }
    if (!list) {
      return defaults.map(([id, on]) => ({ id, on }));
    }
    for (const [id] of defaults) {
      if (!seen.has(id)) out.push({ id, on: false });
    }
    return out;
  }

  /** 设置里保存的形式：只存勾选项的有序 id 列表 */
  function serializeFields(list) {
    return (Array.isArray(list) ? list : []).filter((x) => x && x.on).map((x) => x.id);
  }

  // ============================================================
  // 内置默认价目
  // ============================================================

  /** 价目键归一化：去掉末尾括号档位（如“(XHigh)”）、转小写、空白改连字符，使“Gemini 4 Neon (XHigh)”与“gemini-4-neon”等价；规则须与 summary-data.js 的 priceFor 保持一致 */
  function normPriceKey(s) {
    return String(s).replace(/\s*\([^)]*\)\s*$/, "").trim().toLowerCase().replace(/\s+/g, "-");
  }

  const price = (input, cacheRead, output) => Object.freeze({ input, cacheRead, output });
  const GEMINI_31_PRO = price(2, 0.2, 12);

  /**
   * 内置默认价目（美元 / 百万 Token，Standard 档文本口径，键为监控里显示的模型 slug）。
   * 来源：https://aistudio.google.com/docs/pricing（2026-11-30 核对，页面没有“最后更新”日期）。
   * 仅供参考：Antigravity 按额度计费；3.1 Pro 只收录 ≤200k 提示档，音频输入与缓存存储费不计；
   * 带促销期的模型（4 系 Carbon / Argon、3.6 / 3.8 Flash）按促销到期后的标准价给出。
   * 未收录的模型不计入费用并标记 partial；用户在 antigravityProxy.summary.prices 里的同名项优先。
   */
  const DEFAULT_PRICES = Object.freeze({
    "gemini-4-carbon": price(4, 0.2, 20),
    "gemini-4-argon": price(4, 0.2, 20),
    "gemini-4-neon": price(3, 0.15, 15),
    "gemini-4-hydrogen": price(1.5, 0.075, 7.5),
    "gemini-3.8-flash": price(1.5, 0.15, 7.5),
    "gemini-3.6-flash": price(1.5, 0.15, 7.5),
    "gemini-3.5-flash-lite": price(0.3, 0.03, 2.5),
    "gemini-3.1-flash-lite": price(0.25, 0.025, 1.5),
    "gemini-3-flash-preview": price(0.5, 0.05, 3),
    "gemini-3.1-pro-preview": GEMINI_31_PRO,
    // 监控里常见的无 preview 后缀写法，价目与上一行相同
    "gemini-3.1-pro": GEMINI_31_PRO,
    "gemini-2.5-flash-lite": price(0.1, 0.01, 0.4),
    // Claude Opus 5.5：来源 https://platform.claude.com/docs/en/about-claude/pricing（2026-11-30 核对）；缓存读取按官网缓存命中价（输入价的 0.05 倍），键名归一化后与监控里的 Claude Opus 5.5 (High) 一致
    "Claude Opus 5.5": price(4, 0.2, 20),
  });

  // 桌面客户端记录的模型名省略代数（如 "Gemini Neon (High)"）；未单独配置别名时继承对应原型号的最终价目
  const PRICE_ALIASES = Object.freeze({
    "gemini-carbon": "gemini-4-carbon",
    "gemini-argon": "gemini-4-argon",
    "gemini-neon": "gemini-4-neon",
    "gemini-hydrogen": "gemini-4-hydrogen",
  });

  /**
   * 校验用户自定义价目（不含内置项）：最多 64 条、名称最长 80 字符、数值非负。
   * 读取设置（sanitizeConfig）与写回设置（扩展宿主 updateSummaryConfig）共用这一份校验，避免两处口径漂移。
   * @param {any} raw
   * @returns {Record<string, { input: number, cacheRead: number, output: number }>}
   */
  function sanitizeUserPrices(raw, limit = 64) {
    /** @type {Record<string, { input: number, cacheRead: number, output: number }>} */
    const out = {};
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      // limit 默认 64（用户自定义价目）；联网同步的价目条数更多，由调用方传入更大的上限
      for (const [k, v] of Object.entries(raw).slice(0, limit)) {
        if (!k || typeof v !== "object" || v === null) continue;
        const n = (x) => (Number.isFinite(Number(x)) && Number(x) >= 0 ? Number(x) : 0);
        out[String(k).slice(0, 80)] = { input: n(v.input), cacheRead: n(v.cacheRead !== undefined ? v.cacheRead : v.cache), output: n(v.output) };
      }
    }
    return out;
  }

  /** 校验整份摘要配置 */
  function sanitizeConfig(raw) {
    const r = raw && typeof raw === "object" ? raw : {};
    const style = STYLES.includes(String(r.style)) ? String(r.style) : "a";
    const unit = UNITS.includes(String(r.unit)) ? String(r.unit) : "cn";
    // 放置位置：合法取值之一，否则回到备用值（旧版单一 clientPlacement），最后回到标题栏
    const place = (v, legacy) => (PLACEMENTS.includes(String(v)) ? String(v) : PLACEMENTS.includes(String(legacy)) ? String(legacy) : "titlebar");
    const titlePlace = place(r.clientTitlePlacement, r.clientPlacement);
    // 用户价目先校验；下方再合并内置默认价目
    const prices = sanitizeUserPrices(r.prices);
    const taken = new Set(Object.keys(prices).map(normPriceKey));
    // 联网同步的价目（models.dev 官方条目，由调用方经 syncedPrices 传入，条数上限 200）：优先级 用户价目 > 同步价目 > 内置默认；priceSync=false 时完全不用
    if (r.priceSync !== false) {
      for (const [k, v] of Object.entries(sanitizeUserPrices(r.syncedPrices, 200))) {
        if (!taken.has(normPriceKey(k))) { prices[k] = v; taken.add(normPriceKey(k)); }
      }
    }
    // 合并内置默认价目：用户项在前、同步项居中、默认项在后（priceFor 按键顺序命中，同名时靠前者优先）；归一化后与前者同名的默认项直接跳过
    for (const [k, v] of Object.entries(DEFAULT_PRICES)) {
      if (!taken.has(normPriceKey(k))) { prices[k] = { input: v.input, cacheRead: v.cacheRead, output: v.output }; taken.add(normPriceKey(k)); }
    }
    // 显式别名：未单独配置别名时，继承对应原型号经过用户/同步/内置合并后的最终价目
    const byNorm = new Map(Object.entries(prices).map(([k, v]) => [normPriceKey(k), v]));
    for (const [alias, canonical] of Object.entries(PRICE_ALIASES)) {
      const aliasKey = normPriceKey(alias);
      if (taken.has(aliasKey)) continue;
      const target = byNorm.get(normPriceKey(canonical));
      if (target) {
        prices[alias] = { input: target.input, cacheRead: target.cacheRead, output: target.output };
        taken.add(aliasKey);
      }
    }
    return {
      enabled: r.enabled !== false,
      style,
      unit,
      titleFields: sanitizeFields("title", r.titleFields),
      usageFields: sanitizeFields("usage", r.usageFields),
      // 桌面客户端独立的一套：放置位置与两组字段（与 IDE 互不影响）
      // 会话概览与额度与用量各自独立的放置位置；新字段没设置时沿用旧版单一的 clientPlacement
      clientTitlePlacement: titlePlace,
      clientUsagePlacement: place(r.clientUsagePlacement, r.clientPlacement),
      // 已弃用：旧版页面只认这个字段，取值与会话概览的位置相同，仅为兼容旧页面而保留
      clientPlacement: titlePlace,
      // 客户端：两个面板各自可设为「悬浮」（都悬浮则合并）；开始运行时自动展开宿主右侧栏（默认开启，可关闭）
      clientTitleFloat: r.clientTitleFloat === true,
      clientUsageFloat: r.clientUsageFloat === true,
      clientAutoSide: r.clientAutoSide !== false,
      // 进度与子智能体侧卡「固定显示」（默认关闭）
      clientRailPinned: r.clientRailPinned === true,
      // 客户端面板语言（默认 auto，见 resolveUiLang）
      clientUiLang: UI_LANGS.includes(String(r.clientUiLang)) ? String(r.clientUiLang) : "auto",
      // 步骤内 MCP 调用的参数与返回值：需要读取会话库的步骤正文列，默认开启（读取后先脱敏再限长），用户可在设置里关闭
      clientMcpDetail: r.clientMcpDetail !== false,
      // 联网同步价目开关（默认开启）：关闭后不联网，也不使用已缓存的同步价目
      priceSync: r.priceSync !== false,
      // 桌面插件自更新：安装完成后是否自动重启客户端（默认关闭，仍会询问）
      autoRestart: r.autoRestart === true,
      clientTitleFields: sanitizeFields("title", r.clientTitleFields, CLIENT_DEFAULT_FIELDS),
      clientUsageFields: sanitizeFields("usage", r.clientUsageFields, CLIENT_DEFAULT_FIELDS),
      prices,
    };
  }

  /** 摘要所用字段清单在配置里的键名：桌面客户端与 IDE 各用一套 */
  function fieldsKey(kind, client) {
    if (client) return kind === "title" ? "clientTitleFields" : "clientUsageFields";
    return kind === "title" ? "titleFields" : "usageFields";
  }

  /** 字段是否依赖插件数据桥（额度类字段由宿主页面自己取，不依赖数据桥） */
  function needsBridge(kind, id) {
    return !(kind === "usage" && (id === "q5" || id === "qw" || id === "qOther"));
  }

  // ============================================================
  // 格式化
  // ============================================================

  function isNum(v) {
    return typeof v === "number" && Number.isFinite(v);
  }

  /** Token 数：万/亿 或 K/M；null→“—”，0→“0” */
  function formatTokens(v, unit) {
    if (!isNum(v) || v < 0) return "—";
    const n = Math.trunc(v);
    if (n === 0) return "0";
    if (unit === "en") {
      if (n < 1000) return String(n);
      if (n < 1e6) { const k = n / 1000; return `${k >= 100 ? Math.round(k) : Number(k.toFixed(1))}K`; }
      if (n < 1e9) { const m = n / 1e6; return `${m >= 100 ? Math.round(m) : Number(m.toFixed(2))}M`; }
      return `${Number((n / 1e9).toFixed(2))}B`;
    }
    if (n < 10000) return n.toLocaleString("en-US");
    if (n < 1e8) { const w = n / 1e4; return `${w >= 1000 ? Math.round(w) : Number(w.toFixed(1))}万`; }
    return `${Number((n / 1e8).toFixed(2))}亿`;
  }

  /** 完整千分位（无障碍名称与提示用） */
  function formatCount(v) {
    if (!isNum(v) || v < 0) return "—";
    return Math.trunc(v).toLocaleString("en-US");
  }

  function formatSpeed(v) {
    return isNum(v) ? v.toFixed(1) : "—";
  }

  /** 与监控概览保持相同型号分族；只把明确的思考档位拆成徽标，不用思考 Token 数猜档位。 */
  function modelStyle(name) {
    const raw = String(name || "").trim();
    const match = raw.match(/^(.*?)\s*\((xhigh|high|medium|low|minimal|none|auto|thinking)\)\s*$/i);
    const base = match ? match[1].trim() : raw;
    /** @type {Array<[RegExp, string]>} */
    const rules = [[/carbon/i, "carbon"], [/argon/i, "argon"], [/neon/i, "neon"], [/hydrogen/i, "hydrogen"],
      [/claude/i, "claude"], [/flash[\s-]*lite/i, "flashlite"], [/flash/i, "flash"], [/\bpro\b/i, "pro"]];
    const family = rules.find(([re]) => re.test(base));
    return { base: base || "—", level: match ? match[2] : "", cls: "g-mc-" + (family ? family[1] : "def") };
  }

  /** 速度摘要复用 output / decodeMs 加权口径；真实 0 保留，缺测不补 0。 */
  function speedStats(rows) {
    const valid = (n) => isNum(n) && n >= 0;
    const values = rows.map((r) => r.tps).filter(valid).sort((a, b) => a - b);
    let output = 0, decode = 0, ttft = 0, ttftN = 0, duration = 0, timeParts = 0;
    for (const row of rows) {
      if (valid(row.output) && valid(row.decodeMs) && row.decodeMs > 0) { output += row.output; decode += row.decodeMs; }
      if (valid(row.ttftMs)) { ttft += row.ttftMs; ttftN += 1; duration += row.ttftMs; timeParts += 1; }
      if (valid(row.decodeMs)) { duration += row.decodeMs; timeParts += 1; }
    }
    const middle = Math.floor(values.length / 2);
    return { mean: decode > 0 ? Math.round((output / decode) * 10000) / 10 : null,
      median: !values.length ? null : values.length % 2 ? values[middle] : (values[middle - 1] + values[middle]) / 2,
      max: values.length ? values.at(-1) : null, min: values.length ? values[0] : null,
      ttftMs: ttftN ? ttft / ttftN : null, durationMs: timeParts ? duration : null, partialTime: timeParts < rows.length * 2 };
  }

  /** 毫秒 → 秒（一位小数） */
  function formatSeconds(ms) {
    return isNum(ms) ? (ms / 1000).toFixed(1) : "—";
  }

  function formatPct(v) {
    return isNum(v) ? `${Number(v.toFixed(1))}%` : "—";
  }

  function formatUsd(v) {
    if (!isNum(v)) return "—";
    return v >= 100 ? `$${v.toFixed(0)}` : `$${v.toFixed(2)}`;
  }

  function formatClock(ms) {
    if (!isNum(ms) || ms <= 0) return "—";
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  /** 重置时间：“2 小时 13 分后重置 · 18:57”；跨天时附月/日 */
  function formatReset(resetMs, nowMs, lang) {
    if (!isNum(resetMs) || resetMs <= 0) return "";
    const diff = Math.max(0, resetMs - nowMs);
    const mins = Math.round(diff / 60000);
    const days = Math.floor(mins / 1440);
    const hours = Math.floor((mins % 1440) / 60);
    const m = mins % 60;
    const L = (k) => t(lang, k);
    const sp = lang === "zh" || lang === "ru" ? " " : "";
    let dur;
    if (days > 0) dur = `${days}${sp}${L("d")}${sp}${hours}${sp}${L("h")}`;
    else if (hours > 0) dur = `${hours}${sp}${L("h")}${sp}${m}${sp}${L("m")}`;
    else dur = `${m}${sp}${L("m")}`;
    const d = new Date(resetMs);
    const p = (n) => String(n).padStart(2, "0");
    const sameDay = new Date(nowMs).toDateString() === d.toDateString();
    const at = sameDay ? `${p(d.getHours())}:${p(d.getMinutes())}` : `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
    return t(lang, "resetIn", { d: dur.trim(), t: at });
  }

  // 额度色阶：剩余 ≥30% 常规，10%–30% 偏低，<10% 告急；上下文占用 ≥55% 提醒，≥80% 建议压缩
  function quotaTone(frac) {
    if (!isNum(frac)) return "normal";
    return frac < 0.1 ? "error" : frac < 0.3 ? "warn" : "normal";
  }

  function ctxTone(frac) {
    if (!isNum(frac)) return "normal";
    return frac >= 0.8 ? "error" : frac >= 0.55 ? "warn" : "normal";
  }

  // ============================================================
  // 宿主额度结构归一化（retrieveUserQuotaSummary 的 response）
  // ============================================================

  /**
   * 把宿主返回的 groups[].buckets[] 归一为 [{ id, name, five, week }]；
   * bucketId 形如 "gemini-5h" / "gemini-weekly" / "3p-5h"，前缀即分组键。
   */
  function normalizeQuota(response) {
    const groups = response && Array.isArray(response.groups) ? response.groups : [];
    const out = [];
    for (const g of groups) {
      const buckets = Array.isArray(g && g.buckets) ? g.buckets : [];
      const item = { id: "", name: String((g && g.displayName) || "").trim(), five: null, week: null };
      for (const b of buckets) {
        const id = String((b && b.bucketId) || "").toLowerCase();
        const m = id.match(/^(.+?)-(5h|weekly|week|daily)$/);
        if (!m) continue;
        item.id = item.id || m[1];
        // 宿主有 protobuf 与扁平两种返回；缺值与真实的零额度保持区分。
        const rem = b.remaining && b.remaining.case === "remainingFraction" ? b.remaining.value : b.remainingFraction;
        const sec = b.resetTime && b.resetTime.seconds !== undefined ? Number(b.resetTime.seconds) : null;
        // Cloud Code REST 接口（插件后台查询其他账号）返回 RFC3339 字符串形式的 resetTime
        const iso = typeof b.resetTime === "string" ? Date.parse(b.resetTime) : NaN;
        const slot = {
          frac: isNum(rem) ? Math.max(0, Math.min(1, rem)) : null,
          resetMs: isNum(sec) && sec > 0 ? sec * 1000 : isNum(b.resetTimeMs) && b.resetTimeMs > 0 ? b.resetTimeMs : isNum(iso) && iso > 0 ? iso : null,
          disabled: Boolean(b.disabled),
        };
        if (m[2] === "5h") item.five = slot;
        else if (m[2] === "weekly" || m[2] === "week") item.week = slot;
      }
      if (item.id && (item.five || item.week)) out.push(item);
    }
    return out;
  }

  /** 当前所选模型属于哪个额度分组：Gemini 模型归 gemini，其余（Claude / GPT 等）归第三方分组 */
  function groupIdForModel(modelLabel, groups) {
    const label = String(modelLabel || "").toLowerCase();
    const ids = (groups || []).map((g) => g.id);
    if (/gemini/.test(label) && ids.includes("gemini")) return "gemini";
    const other = ids.find((id) => id !== "gemini");
    return other || ids[0] || "";
  }

  // ============================================================
  // 摘要分段取值（与具体渲染风格无关）
  // ============================================================

  /**
   * 只投影桌面宿主已加载、父 ID 明确且有子智能体声明的直接调用；不取标题、摘要、角色说明或正文。
   * 摘要 store 不是完整调用历史，即使本次没有匹配也只代表当前快照；最后修改时间不是结束时间。
   * @param {any} summaries
   * @param {string} parentId
   */
  function directSubagentCalls(summaries, parentId) {
    const validId = /^[a-z0-9][a-z0-9_-]{5,80}$/i;
    if (typeof parentId !== "string" || !validId.test(parentId) || !summaries || typeof summaries !== "object" ||
        Array.isArray(summaries) || !Object.prototype.hasOwnProperty.call(summaries, parentId) || !summaries[parentId]) return null;
    const rows = [];
    let inspected = 0;
    for (const id in summaries) {
      if (!Object.prototype.hasOwnProperty.call(summaries, id)) continue;
      if (++inspected > 4096 || rows.length >= 64) break;
      if (id === parentId || !validId.test(id)) continue;
      const entry = summaries[id];
      const meta = entry && entry.trajectoryMetadata;
      if (!meta || (meta.parentConversationId || entry.parentConversationId) !== parentId ||
          !meta.subagentSpec || typeof meta.subagentSpec !== "object") continue;
      // 分叉/旁问同样可能带父键，必须排除，不能只凭不同的 ID 或模型当作子调用。
      if (entry.isSideQuestion || meta.isSideQuestion || entry.trajectoryType === 22 || meta.trajectoryType === 22 ||
          entry.baseTrajectoryIdentifier?.identifier?.value || meta.baseTrajectoryIdentifier?.identifier?.value ||
          entry.parentCascadeId || meta.parentCascadeId) continue;
      const spec = meta.subagentSpec;
      if (!Object.prototype.hasOwnProperty.call(spec, "typeName") && !Object.prototype.hasOwnProperty.call(spec, "role")) continue;
      const seconds = Number((meta.createdAt || entry.createdTime)?.seconds);
      const createdMs = Number.isSafeInteger(seconds) && seconds > 0 && seconds <= 8640000000000 ? seconds * 1000 : null;
      const status = entry.killed ? "stopped" : TRAJECTORY_RUNNING.includes(entry.status) ? "running" : entry.status === TRAJECTORY_STOPPING ? "stopping" : "unknown";
      rows.push({ id, status, createdMs, completedMs: null, stepCount: Number.isSafeInteger(entry.stepCount) && entry.stepCount >= 0 ? entry.stepCount : null });
    }
    return { rows, partial: true };
  }

  /**
   * @param {"title" | "usage"} kind
   * @param {string} id
   * @param {{ lang: string, unit: string, session: any, today: any, quota: any[], groupId: string, isNew: boolean }} ctx
   * @returns {{ lab: string, val: string, unit?: string, frac?: number, tone?: string, aria: string, in?: string, out?: string, pre?: string } | null}
   */
  function fieldValue(kind, id, ctx) {
    const { lang, unit } = ctx;
    const L = (k, p) => t(lang, k, p);
    const s = ctx.session;
    const last = s && s.last;
    if (kind === "title") {
      // 新对话没有本会话数据：只映射「今日全部会话」合计能回答的字段，其余单会话指标（上下文、速度等）不显示，不用 0 充数
      if (ctx.isNew) {
        const td = ctx.today;
        const tt = td && td.totals ? td.totals : null;
        switch (id) {
          case "io": return { lab: "", val: "", pre: L("lab_today"), in: formatTokens(tt ? tt.input : null, unit), out: formatTokens(tt ? tt.output : null, unit), aria: `${L("todayUsage")} ${L("input")} ${formatCount(tt ? tt.input : null)}, ${L("output")} ${formatCount(tt ? tt.output : null)}` };
          case "total": return { lab: L("lab_today"), val: formatTokens(tt ? tt.total : null, unit), aria: `${L("todayUsage")} ${formatCount(tt ? tt.total : null)}` };
          case "cost": return { lab: L("lab_todayCost"), val: formatUsd(td ? td.cost : null), aria: `${L("todayUsage")} ${L("cost")} ${formatUsd(td ? td.cost : null)}` };
          default: return null;
        }
      }
      switch (id) {
        case "io": {
          const i = s && s.totals ? s.totals.input : null;
          const o = s && s.totals ? s.totals.output : null;
          return { lab: "", val: "", in: formatTokens(i, unit), out: formatTokens(o, unit), aria: `${L("input")} ${formatCount(i)}, ${L("output")} ${formatCount(o)}` };
        }
        case "ctx": {
          const used = last ? last.contextTokens : null;
          const lim = last ? last.contextLimit : null;
          if (!isNum(used) || !isNum(lim) || lim <= 0) return { lab: L("lab_ctx"), val: isNum(used) ? formatTokens(used, unit) : "—", aria: `${L("context")} ${isNum(used) ? formatCount(used) : "—"}` };
          const frac = Math.min(1, used / lim);
          const p = Math.round(frac * 100);
          return { lab: L("lab_ctx"), val: `${p}%`, frac, tone: ctxTone(frac), aria: `${L("context")} ${p}%` };
        }
        case "tps": return { lab: L("lab_tps"), val: formatSpeed(last ? last.tps : null), unit: "tok/s", aria: `${L("speed")} ${formatSpeed(last ? last.tps : null)} tok/s` };
        case "hit": return { lab: L("lab_hit"), val: formatPct(last ? last.hitRate : null), aria: `${L("cacheHit")} ${formatPct(last ? last.hitRate : null)}` };
        case "total": return { lab: L("lab_total"), val: formatTokens(s && s.totals ? s.totals.total : null, unit), aria: `${L("sessionTokens")} ${formatCount(s && s.totals ? s.totals.total : null)}` };
        case "ttft": return { lab: L("lab_ttft"), val: formatSeconds(last ? last.ttftMs : null), unit: "s", aria: `${L("ttft")} ${formatSeconds(last ? last.ttftMs : null)} s` };
        case "cost": return { lab: L("lab_cost"), val: formatUsd(s ? s.cost : null), aria: `${L("cost")} ${formatUsd(s ? s.cost : null)}` };
        default: return null;
      }
    }
    const groups = ctx.quota || [];
    const cur = groups.find((g) => g.id === ctx.groupId) || null;
    const other = groups.find((g) => g.id !== ctx.groupId) || null;
    const qv = (g, slotKey, lab) => {
      const slot = g && g[slotKey];
      if (!slot || !isNum(slot.frac)) return { lab, val: "—", aria: `${lab} —` };
      const p = Math.round(slot.frac * 100);
      return { lab, val: `${p}%`, frac: slot.frac, tone: quotaTone(slot.frac), aria: `${g.name || g.id} ${lab} ${p}%` };
    };
    switch (id) {
      case "q5": return qv(cur, "five", "5h");
      case "qw": return qv(cur, "week", L("lab_week"));
      case "qOther": return other ? qv(other, "five", `${(other.name || other.id).slice(0, 1).toUpperCase()}·5h`) : null;
      case "tps": return ctx.isNew ? null : { lab: L("lab_tps"), val: formatSpeed(last ? last.tps : null), unit: "tok/s", aria: `${L("speed")} ${formatSpeed(last ? last.tps : null)} tok/s` };
      case "today": {
        const v = ctx.today && ctx.today.totals ? ctx.today.totals.total : null;
        return { lab: L("lab_today"), val: formatTokens(v, unit), aria: `${L("todayUsage")} ${formatCount(v)}` };
      }
      case "todayCost": return { lab: L("lab_todayCost"), val: formatUsd(ctx.today ? ctx.today.cost : null), aria: `${L("todayUsage")} ${L("cost")} ${formatUsd(ctx.today ? ctx.today.cost : null)}` };
      default: return null;
    }
  }

  // 刷新头页时保留用户已展开的同轮步骤；分页与轮询乱序时，以最新头页状态为准。
  function mergeRunPage(current, page, older = false) {
    if (!page || !Array.isArray(page.rows)) return older ? current : null;
    const same = Number.isSafeInteger(page.runStartIdx) && page.runStartIdx === current?.runStartIdx;
    if (older && (!same || !Number.isSafeInteger(current.nextBeforeIdx) ||
        (page.nextBeforeIdx != null && page.nextBeforeIdx >= current.nextBeforeIdx))) return current;
    // 两次轮询之间跨过整页时不能拼出有空洞的记录，重新从最新游标开始。
    if (!same || (!older && (page.nextBeforeIdx == null || page.nextBeforeIdx > (current.rows[0]?.index ?? -1)))) return page;
    const [first, last] = older ? [page, current] : [current, page];
    const rows = new Map();
    for (const row of [...first.rows, ...last.rows]) rows.set(row.index, row);
    const cursor = older ? page.nextBeforeIdx : current.nextBeforeIdx;
    return { ...last, rows: Array.from(rows.values()).sort((a, b) => b.index - a.index),
      truncated: Number.isSafeInteger(cursor), nextBeforeIdx: cursor ?? null };
  }

  // 子任务的创建时刻不是执行起点；缺完整起止时只画步骤可证的片段，绝不补齐到当前时间。
  function observedSpan(data, running) {
    if (!Array.isArray(data?.rows)) return null;
    const starts = data.rows.map((x) => x.startedMs).filter(isNum);
    const ends = data.rows.map((x) => x.completedMs).filter(isNum);
    const start = data.runStartedMs ?? (starts.length ? Math.min(...starts) : null);
    const open = running && !isNum(data.runCompletedMs) && data.rows.some((x) => x.running && isNum(x.startedMs));
    const end = data.runCompletedMs ?? (open ? data.sampledAt : ends.length ? Math.max(...ends) : null);
    if (!isNum(start) || !isNum(end) || start <= 0 || end < start) return null;
    return { start, end, partial: !isNum(data.runStartedMs) || !isNum(data.runCompletedMs) };
  }

  /** 只投影同宿主同会话的真实活动；Hook 窗口和短时直系子会话快照有不同的新鲜度。 */
  function overviewActivity(host, id, activity, calls, now = Date.now()) {
    const match = (v, ttl) => !!id && v?.hostSource === host && v.sessionId === id && Number.isFinite(v.sampledAt) && v.sampledAt <= now && now - v.sampledAt < ttl;
    const day = 24 * 3600000;
    const a = match(activity, day) && activity.status === "observed" ? activity : null;
    const direct = host === "desktop" && match(calls, SUBAGENT_CALLS_TTL_MS) && calls.partial === true && Array.isArray(calls.rows) ? calls.rows.length : null;
    const count = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;
    const recent = Array.isArray(a?.events) ? a.events.filter((e) => Number.isFinite(e?.at) && e.at <= now && now - e.at < day).slice(0, 3) : [];
    return { sampledAt: a?.sampledAt ?? null, mcp: count(a?.mcpCalls), delegates: count(a?.subagentInvocations), direct,
      events: recent.map((e) => ({ tool: ["ag_proxy_report_progress", "ag_proxy_get_subagents", "invoke_subagent"].includes(e.tool) ? e.tool : "mcp", ok: typeof e.ok === "boolean" ? e.ok : null, at: e.at })) };
  }

  /** 侧栏菜单回位保护（#196）：10 秒窗口内最多回位 3 次，超过视为与别的插件抢位，暂停 60 秒 */
  const NAV_MOVE_WINDOW_MS = 10000;
  const NAV_MOVE_MAX = 3;
  const NAV_MOVE_PAUSE_MS = 60000;

  /**
   * 侧栏菜单位置决策（#196）：只要求菜单与宿主「自定义」项同父且排在其后，不要求紧挨。
   * 别的插件插在中间时不再挪回去，避免两个插件都要求“紧挨宿主项”而互相挤开、反复上下互换；
   * 万一仍然抢位，用窗口内回位次数做频率保护，超限后暂停一段时间。纯函数，由调用方保存 moves / pausedUntil。
   * ctx: { sameParent, after, now, moves, pausedUntil }；返回 { move, reason, moves, pausedUntil }。
   */
  function navPlacementDecision(ctx) {
    const c = ctx || {};
    const now = Number.isFinite(c.now) ? c.now : Date.now();
    const recent = (Array.isArray(c.moves) ? c.moves : []).filter((t) => Number.isFinite(t) && t <= now && now - t < NAV_MOVE_WINDOW_MS);
    const pausedUntil = Number.isFinite(c.pausedUntil) ? c.pausedUntil : 0;
    if (c.sameParent === true && c.after === true) return { move: false, reason: "ok", moves: recent, pausedUntil };
    if (now < pausedUntil) return { move: false, reason: "paused", moves: recent, pausedUntil };
    if (recent.length >= NAV_MOVE_MAX) return { move: false, reason: "contention", moves: recent, pausedUntil: now + NAV_MOVE_PAUSE_MS };
    return { move: true, reason: "move", moves: recent.concat(now), pausedUntil };
  }

  /** 侧栏菜单插入锚点的最大上移层数（#199） */
  /**
   * 口径 A：把内置模型的语义优化消耗并入会话 / 今日 / 区间合计（第三方模型不并入，界面另行单列）。
   * 依据：内置模型经语言服务器 GetModelResponse 调用，消耗与聊天同一份额度，但不产生会话记录，并入不会重复计算。
   * data 为会话摘要 / 今日 / 区间数据（含 totals、cost、costPartial）；sub 为用量账本 byProvider.builtin。
   * 返回新对象（不改入参），附 optBuiltin 小计供界面注明「含语义优化」；sub 为空或没有 Token 时原样返回；请求数（reqs）不变，仍是聊天轮次。纯函数。
   */
  function mergeOptBuiltin(data, sub) {
    if (!data || !sub || !(Number(sub.total) > 0)) return data;
    const t = data.totals || {};
    const plus = (a, b) => (typeof a === "number" ? a : 0) + (Number(b) || 0);
    const totals = { ...t, input: plus(t.input, sub.input), cache: plus(t.cache, sub.cache), output: plus(t.output, sub.output) };
    totals.total = totals.input + totals.cache + totals.output;
    const hasBase = typeof data.cost === "number" && Number.isFinite(data.cost);
    const hasOpt = typeof sub.cost === "number" && Number.isFinite(sub.cost);
    const cost = hasBase || hasOpt ? Math.round(((hasBase ? data.cost : 0) + (hasOpt ? sub.cost : 0)) * 10000) / 10000 : null;
    // 任一部分缺价（或一方有价一方无价）都标部分计价
    const costPartial = Boolean(data.costPartial || sub.costPartial || (cost !== null && (!hasBase || !hasOpt)));
    return { ...data, totals, cost, costPartial, optBuiltin: { runs: sub.runs || 0, calls: sub.calls || 0, total: Number(sub.total) || 0, cost: hasOpt ? sub.cost : null } };
  }

  const NAV_ANCHOR_MAX_UP = 3;

  /**
   * 侧栏菜单插入锚点上移层数（#199）：宿主 2.38.0 起把「自定义」项包进了横向 flex 的 plugin-row，
   * 菜单若直接插在该项之后，会落进这一行，被压成 20px 宽的纯图标窄条。
   * rowFlags 是从父节点开始向上各级祖先「是否为横向 flex 行」；开头连续为 true 的个数就是要上移的层数，最多 3 层，遇到非横向行即停。
   * 旧版宿主没有这层包裹，返回 0，行为不变。纯函数。
   */
  function navAnchorLevels(rowFlags) {
    const flags = Array.isArray(rowFlags) ? rowFlags : [];
    let n = 0;
    while (n < NAV_ANCHOR_MAX_UP && n < flags.length && flags[n] === true) n++;
    return n;
  }

  return Object.freeze({
    mergeOptBuiltin,
    navAnchorLevels,
    navPlacementDecision,
    STYLES,
    UNITS,
    FIELDS,
    DEFAULT_FIELDS,
    CLIENT_DEFAULT_FIELDS,
    PLACEMENTS,
    UI_LANGS,
    fieldsKey,
    needsBridge,
    TEXT,
    t,
    resolveLang,
    resolveUiLang,
    fieldName,
    sanitizeFields,
    serializeFields,
    sanitizeConfig,
    sanitizeUserPrices,
    DEFAULT_PRICES,
    normPriceKey,
    formatTokens,
    formatCount,
    formatSpeed,
    modelStyle,
    speedStats,
    formatSeconds,
    formatPct,
    formatUsd,
    formatClock,
    formatReset,
    quotaTone,
    ctxTone,
    normalizeQuota,
    groupIdForModel,
    directSubagentCalls,
    mergeRunPage,
    observedSpan,
    STEP_TYPE_NAMES,
    stepTypeLabel,
    overviewActivity,
    fieldValue,
  });
});
