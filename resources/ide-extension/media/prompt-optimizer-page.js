/*
 * 提示词语义优化 · 聊天页注入脚本（IDE 聊天页与桌面客户端主界面共用）。
 *
 * 加载方式：version.dll 的主进程钩子在会话摘要脚本之前注入本文件（可选第三个脚本），并下发
 *   window.__AGP_OPT_HOST = { kind: "ide" | "client" } 与 window.__AGP_OPT_BRIDGES = [{ port, token, pid }]；
 *   页面启动时读取后立即删除这两个全局变量。同版本重复注入只更新数据桥，版本变化才替换旧实例。
 * 职责：
 * - 在输入框工具栏的模型按钮旁放一个优化图标：单击按默认模式优化，箭头 / 右键弹出菜单（普通 / 深层 / 设置）；
 * - 设置弹层（「设置」页签）：模型来源（内置 / 自定义）、模型与思考等级、接口地址 / Key / 可搜索的模型下拉 / 协议与自适应探测、测试连接，
 *   默认模式、轮数、动画与预览；高级折叠里是思考识别、超时、代理与代理测试、优化历史开关与保留天数；
 * - 「历史优化」页签：按天列出 IDE 与客户端两端的优化记录（单页不超过 50 MB，可加载下一个文件），搜索 / 筛选 / ↑↓ Enter Esc 键盘操作，
 *   详情里能回看完整流程：每步耗时、关键字、每轮检索命中的代码片段与判断、每次模型调用的完整提示词与回复；
 * - 优化过程：输入框上方的步骤浮条 + 与步骤绑定的进度动画（环形描边 / 分段步进 / 水位填充 / 数字雨 / 霓虹故障 / 全息扫描 / 星图连线 / 终端日志；
 *   都由同一个进度值驱动：完成部分定格，只有当前段在推进，步骤切换时触发各自的过渡效果）；设置里可随机或预览；
 * - 完成后用编辑器自身的输入事件替换内容（进入 Lexical 撤销栈），5 秒内可点红色“撤销”或按 Ctrl+Z 还原；
 * - 新对话先优化后发送：记住宿主返回的运行 ID，等出现会话 ID 后请宿主把这次消耗归到该会话（宿主核对会话创建时间）。
 * 约束：只用 DOM API 构建界面（不使用 innerHTML）；API Key 与语言服务器令牌只在宿主进程，页面只拿到打码后的配置。
 */
(function () {
  "use strict";

  // 版本 1：首个版本
  // 版本 2：新增 5 套进度动画（数字雨 / 霓虹故障 / 全息扫描 / 星图连线 / 终端日志）、随机与预览；新对话的优化用量归属会话
  // 版本 3：设置弹层重做（分区 + 状态条 + 可搜索的模型下拉 + 高级折叠），新增「历史优化」页签（按天分页、搜索筛选、流程详情）
  // 版本 4：写入输入框修复（Ctrl+A 同步 Lexical 选区、按核对结果分支、失败恢复原文并回报宿主）；进度显示理解度 / 思考与生成字数；
  //         第三方思考等级（models.dev）、失败时改用（降级回退链）、礼物入口
  const VERSION = "4";
  const prev = window.__agpOptimizer;
  const bridgesIn = Array.isArray(window.__AGP_OPT_BRIDGES) ? window.__AGP_OPT_BRIDGES : [];
  const hostIn = window.__AGP_OPT_HOST && typeof window.__AGP_OPT_HOST === "object" ? window.__AGP_OPT_HOST : null;
  try { delete window.__AGP_OPT_BRIDGES; } catch { window.__AGP_OPT_BRIDGES = undefined; }
  try { delete window.__AGP_OPT_HOST; } catch { window.__AGP_OPT_HOST = undefined; }
  if (prev && prev.version === VERSION) {
    prev.setBridges(bridgesIn);
    return;
  }
  if (prev && typeof prev.destroy === "function") {
    try { prev.destroy(); } catch { /* 旧实例清理失败不影响新实例 */ }
  }

  // ============================================================
  // 常量
  // ============================================================

  const ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
  const UNDO_MS = 5000;
  const STEPS = Object.freeze({ normal: ["connect", "tree", "thinking", "optimize"], deep: ["connect", "tree", "keywords", "search", "thinking", "optimize"] });
  /** 各步骤的预估耗时：当前段的光点按它缓慢逼近本段终点（永不越过），真实事件到达时才进入下一段 */
  const EST_MS = Object.freeze({ project: 400, connect: 900, tree: 900, keywords: 6000, search: 6000, thinking: 14000, optimize: 700 });
  const CIRCLED = "①②③④⑤⑥⑦⑧⑨";
  /** 具体的动画风格（“随机”从中抽一套）；auto 不在其中：普通 = 环形，深层 = 步进 */
  const ANIM_LIST = Object.freeze(["ring", "steps", "fill", "matrix", "cyber", "hud", "stars", "term"]);
  /** 新对话的运行等待归属会话的有效期 */
  const LINK_TTL_MS = 30 * 60 * 1000;
  const SVGNS = "http://www.w3.org/2000/svg";
  /** 自绘星芒图标（大四角星 + 两颗小星），viewBox 0 -960 960 960 */
  const ICON_SPARK = "M380-720Q410-490 640-460Q410-430 380-200Q350-430 120-460Q350-490 380-720ZM730-870Q743-773 840-760Q743-747 730-650Q717-747 620-760Q717-773 730-870ZM760-350Q771-271 850-260Q771-249 760-170Q749-249 670-260Q749-271 760-350Z";
  /** 下拉箭头与对勾：与摘要页面相同的 Material Symbols 路径（Apache-2.0） */
  const ICON_CHEV = "M480-344 240-584l56-56 184 184 184-184 56 56-240 240Z";
  const ICON_CHECK = "M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z";
  /** 运行中图标换成实心方块（点击即取消） */
  const ICON_STOP = "M300-300v-360h360v360H300Z";

  // ============================================================
  // 文案（中 / 英 / 俄）
  // ============================================================

  const STR = {
    zh: {
      iconTitle: "语义优化：{mode}（右键或点箭头选择模式；快捷键 {key}，加 Shift 为深层）", iconBusy: "正在优化，点击取消（Esc）",
      modeNormal: "普通优化", modeDeep: "深层优化", menuSettings: "优化设置…", deepRounds: "理解即停 · 最多 {n} 轮", isDefault: "默认",
      "step.project": "确认项目路径", "step.connect": "连接模型", "step.tree": "获取项目结构", "step.keywords": "提取专属关键字",
      "step.search": "检索上下文 · 第 {r} 轮（上限 {n}）", "step.thinking": "正在思考", "step.generating": "正在生成", "step.optimize": "正在优化",
      short_connect: "连接", short_tree: "结构", short_keywords: "关键字", short_search: "检索", short_thinking: "思考", short_optimize: "优化",
      infoFiles: "{n} 个源码文件", infoHits: "命中 {n} 处", cancelHint: "Esc 取消",
      undoDone: "已优化", undoBtn: "撤销", undoHint: "或按 Ctrl+Z", undone: "已恢复原文", cancelled: "已取消优化",
      emptyInput: "请先在输入框写下需求", changed: "输入框内容已变化，未替换优化结果", copy: "复制结果", copied: "已复制到剪贴板",
      richWarn: "输入框里有 @ 引用等特殊内容，替换后会变成纯文本", replace: "仍然替换", discard: "放弃",
      writeFail: "无法写入输入框，结果已复制到剪贴板", failed: "优化失败：{msg}", openSettings: "设置",
      title: "提示词优化设置", srcBuiltin: "Antigravity 内置", srcCustom: "自定义接口",
      model: "模型", level: "思考等级", quota: "剩余额度 {p}%", testing: "测试中…", testOk: "可用 · {ms} ms · 回复「{r}」",
      url: "接口地址", urlPh: "https://api.example.com/v1", key: "API Key", keyPh: "sk-…", clearKey: "清除",
      protocol: "协议", pAuto: "自适应（探测并选最低延迟）", pChat: "Chat Completions", pAnthropic: "Anthropic Messages", pResponses: "Responses",
      probe: "探测协议", probing: "探测中…", probeBest: "最佳：{p} · {ms} ms", 
      fetchModels: "拉取模型", modelsN: "共 {n} 个模型", thinkingModel: "思考模型", thAuto: "自动识别", thOn: "是", thOff: "否",
      timeout: "超时（秒）", proxy: "代理", pxFollow: "跟随代理配置（config.json）", pxCustom: "自定义代理", pxDirect: "直连", pxPh: "socks5://127.0.0.1:7890",
      pxOk: "代理可用 · {ms} ms", defMode: "默认模式", rounds: "深层最大轮数", anim: "进度动画",
      aAuto: "自动（普通 = 环形，深层 = 步进）", aRing: "环形进度描边", aSteps: "分段步进条", aFill: "水位填充",
      aRandom: "随机（每次换一套）", aMatrix: "数字雨", aCyber: "霓虹故障", aHud: "全息扫描", aStars: "星图连线", aTerm: "终端日志",
      previewTag: "预览 · 不调用模型", previewModel: "演示模型",
      privacy: "优化时会把输入内容与项目目录结构（深层模式还包括检索到的代码片段）发送给所选模型；内置模型会消耗 Antigravity 额度。每次优化的 Token 消耗会记在本机，并显示在会话概览里。",
      saved: "已保存", close: "关闭", loading: "加载中…", noModels: "没有可用的模型",
      menuHistory: "优化历史…", tabSettings: "设置", tabHistory: "历史优化", secModel: "模型",
      secOpt: "优化", stAuto: "自动", stBuiltin: "Antigravity 内置 · {m}", stCustom: "自定义接口 · {m}",
      stIncomplete: "未配置完整：请填写接口地址、API Key 与模型", keySavedChip: "已保存 {hint}", keyChange: "更换", keySave: "保存",
      keyCancel: "取消", modelPick: "选择或输入模型", modelSearch: "搜索或直接输入模型名", modelUse: "使用“{m}”",
      noModelsYet: "还没有模型列表，可直接输入模型名后回车", resolved2: "{p} · {root} · {s} · {th}", thinkingYes: "思考模型", thinkingNo: "非思考模型",
      probeNone: "尚未探测协议：点“测试连接”，或点协议旁的刷新按钮探测", probeAll: "全部 {n} 项", probeHide: "收起", fastest: "最快",
      testConn: "测试连接", builtinHint: "使用 Antigravity 账号额度，无需 API Key", roundsHint: "理解度达到 95% 即停止，最多 {n} 轮", previewTitle: "预览动画（不调用模型、不改输入）",
      advanced: "高级", advHintCustom: "思考识别 · 超时 · 代理 · 历史", advHintBuiltin: "优化历史", seconds: "秒",
      pxTestShort: "测试", histRecord: "记录优化历史", histKeep: "保留", daysN: "{n} 天",
      openDir: "打开历史目录", histNote: "保存在 DLL 日志目录下的 prompt-optimizer 文件夹：每天一组 JSON（YYYYMMDD_NN.json，单个文件最大 50 MB），过期自动删除。", hSearch: "搜索输入内容或模型", fAll: "全部",
      fDeep: "深层", fNormal: "普通", fFail: "失败", today: "今天",
      yesterday: "昨天", olderDay: "前一天", newerDay: "后一天", dayOpt: "{d} · {n} 个文件 · {s}",
      hEmpty: "还没有优化记录", hEmptyOff: "优化历史已关闭，可在“设置 → 高级”里打开", hNoMatch: "没有符合条件的记录", hLoaded: "已加载 {n} 条 · {f}",
      hLoadNext: "加载下一个文件", kSelect: "选择", kOpen: "查看", kClose: "关闭",
      back: "返回列表", srcClient: "客户端", rOk: "成功", rCancelled: "已取消",
      rError: "失败", hCalls: "调用 {n} 次", hTime: "耗时 {t}", hIO: "输入 {i} / 输出 {o}",
      hRounds: "{r} 轮 · 命中 {n}", hRound: "检索 · 第 {r} 轮", hGenerate: "生成提示词", hFlow: "流程",
      hTreeGit: "来自 git", hTreeWalk: "遍历目录", hTrunc: "（已截断）", hKw: "关键字：{k}",
      hPartial: "（部分结果）", hPathHit: "文件路径命中", hJudgeOk: "信息已足够", hJudgeMore: "继续检索：{k}",
      hFallback: "模型没有给出可用关键字，已改为从输入中提取", hInput: "原始输入", hOutput: "优化结果", hError: "错误详情",
      hModelCalls: "模型调用（{n} 次）", pKeywords: "提取关键字", pJudge: "判断上下文是否足够", pFinal: "生成优化结果",
      hSystem: "系统提示词", hPrompt: "用户消息", hReply: "模型回复", copyJson: "复制 JSON",
      openFile: "打开文件位置",
      // 写入输入框的回报（历史详情）
      hApply: "写入输入框", applyOk: "已写入（{m}）", applyFail: "写入失败", applyRestored: "已恢复原文",
      applySkipChanged: "输入框内容已变化，未写入", applySkipRich: "输入框含 @ 引用，选择了不替换",
      "applyR.ok": "成功", "applyR.noop": "无变化", "applyR.caret": "插在了光标处", "applyR.other": "内容被改动", "applyR.noSel": "选区不在输入框",
      // 进度（第 6 条）、理解度与停止原因（第 7 条）、会话（第 8 条）
      infoConf: "理解度 {p}%", infoThink: "已思考 {n} 字", infoGen: "已生成 {n} 字", infoSent: "已发送 ≈{n} tokens",
      hConf: "理解度 {p}%", hGaps: "待确认：{g}", hConv: "会话 {id} · {n} 轮往来", hFallbackUsed: "回退：{from} → {to}（{code}）",
      "stop.confident": "理解度已达 95%", "stop.userOnly": "剩余问题需开发者确认", "stop.noKeywords": "没有新的检索方向", "stop.noHits": "本轮没有新命中",
      "stop.budget": "上下文预算已满", "stop.maxRounds": "达到最大轮数", "stop.judgeFail": "判断失败，按已理解处理",
      // 第三方思考等级（第 2 条）
      thLvOff: "关闭", thLvOn: "开启", catLoading: "正在查询 models.dev 模型目录…", catNone: "models.dev 未收录该模型，不发送思考参数",
      catNoThink: "非思考模型", catMatch: "models.dev：{id}{approx}", catApprox: "（近似匹配）", catCtx: "上下文 {n}", catHint: "默认以 High 为主",
      // 降级回退（第 1 条）
      fbTitle: "失败时改用", fbAdd: "＋ 添加备用模型…", fbEmpty: "未设置：主模型失败时直接报错", fbCount: "{n}/{max}",
      fbUp: "上移", fbDown: "下移", fbRemove: "移除", fbGBuiltin: "Antigravity 内置", fbGCustom: "自定义接口（同一地址与 Key）",
      fbHint: "主模型失败（语言服务器不可用、超时、额度不足、接口报错等）时按顺序改用；上限 = 内置模型数 + 第三方模型数",
      // 礼物入口（第 3 条）
      giftTitle: "领取赠送额度", giftList: "限时福利", giftRefresh: "刷新（立即重新获取礼物与图片）", giftPrev: "上一个", giftNext: "下一个", giftSlide: "第 {i} 个，共 {n} 个", giftImgFail: "图片加载失败", giftCopy: "复制邀请码", giftNoUrl: "领取链接即将公布", "err.noPromoUrl": "活动链接暂未公布",
      "err.noInput": "输入框为空", "err.noProject": "当前对话不在任何项目中，无法优化（请在项目里打开对话）",
      "err.noHub": "找不到本机 Antigravity 语言服务器，请确认客户端或 IDE 正在运行", "err.notConfigured": "模型未配置完整，请在优化设置中填写",
      "err.modelMissing": "所选模型不存在或已下线，请在优化设置中重新选择", "err.modelDisabled": "所选模型当前不可用，请换一个模型",
      "err.auth": "API Key 无效或没有权限", "err.notFound": "接口地址或模型不存在（404）", "err.rateLimited": "请求过于频繁或额度不足（429）",
      "err.http": "接口返回错误", "err.network": "网络连接失败", "err.timeout": "请求超时", "err.badUrl": "接口地址格式不正确",
      "err.emptyResult": "模型没有返回内容", "err.truncated": "模型输出被截断（达到长度上限），未写入输入框", "err.lsUnsupported": "当前 Antigravity 版本不支持内置模型调用，请改用自定义接口",
      "err.lsError": "内置模型调用失败", "err.disabled": "提示词优化已关闭", "err.inputTooLong": "输入内容过长（超过 32000 字）",
      "err.busy": "已有优化正在进行", "err.badConfig": "设置值不合法", "err.noModel": "请先填写模型名", "err.noProxy": "没有可用的代理配置",
      "err.noBridge": "插件数据桥未连接（请确认 Antigravity Proxy 插件已启用）", "err.noHistoryDir": "找不到可用的历史目录", "err.unsupported": "当前宿主不支持此操作", "err.internal": "内部错误", "err.default": "未知错误",
    },
    en: {
      iconTitle: "Optimize prompt: {mode} (right-click or arrow to choose; shortcut {key}, add Shift for deep)", iconBusy: "Optimizing — click to cancel (Esc)",
      modeNormal: "Quick optimize", modeDeep: "Deep optimize", menuSettings: "Optimizer settings…", deepRounds: "Stops once understood · up to {n} rounds", isDefault: "default",
      "step.project": "Locating project", "step.connect": "Connecting to model", "step.tree": "Reading project structure", "step.keywords": "Extracting keywords",
      "step.search": "Searching context · round {r} (max {n})", "step.thinking": "Thinking", "step.generating": "Generating", "step.optimize": "Applying",
      short_connect: "Connect", short_tree: "Tree", short_keywords: "Keywords", short_search: "Search", short_thinking: "Think", short_optimize: "Apply",
      infoFiles: "{n} source files", infoHits: "{n} hits", cancelHint: "Esc to cancel",
      undoDone: "Optimized", undoBtn: "Undo", undoHint: "or press Ctrl+Z", undone: "Original restored", cancelled: "Optimization cancelled",
      emptyInput: "Type your request in the input box first", changed: "The input changed meanwhile; the result was not applied", copy: "Copy result", copied: "Copied to clipboard",
      richWarn: "The input contains @ mentions or other rich content; replacing turns it into plain text", replace: "Replace anyway", discard: "Discard",
      writeFail: "Could not write into the input box; the result was copied to the clipboard", failed: "Optimization failed: {msg}", openSettings: "Settings",
      title: "Prompt optimizer settings", srcBuiltin: "Antigravity built-in", srcCustom: "Custom API",
      model: "Model", level: "Thinking level", quota: "{p}% quota left", testing: "Testing…", testOk: "OK · {ms} ms · replied “{r}”",
      url: "API base URL", urlPh: "https://api.example.com/v1", key: "API key", keyPh: "sk-…", clearKey: "Clear",
      protocol: "Protocol", pAuto: "Adaptive (probe and pick the fastest)", pChat: "Chat Completions", pAnthropic: "Anthropic Messages", pResponses: "Responses",
      probe: "Probe", probing: "Probing…", probeBest: "Best: {p} · {ms} ms", 
      fetchModels: "Fetch models", modelsN: "{n} models", thinkingModel: "Thinking model", thAuto: "Auto-detect", thOn: "Yes", thOff: "No",
      timeout: "Timeout (s)", proxy: "Proxy", pxFollow: "Follow proxy config (config.json)", pxCustom: "Custom proxy", pxDirect: "Direct", pxPh: "socks5://127.0.0.1:7890",
      pxOk: "Proxy OK · {ms} ms", defMode: "Default mode", rounds: "Max deep rounds", anim: "Progress animation",
      aAuto: "Auto (quick = ring, deep = steps)", aRing: "Progress ring", aSteps: "Step bar", aFill: "Fill level",
      aRandom: "Random (a different one each time)", aMatrix: "Digital rain", aCyber: "Neon glitch", aHud: "Hologram scan", aStars: "Constellation", aTerm: "Terminal log",
      previewTag: "Preview · no model call", previewModel: "Demo model",
      privacy: "Optimizing sends the input text and the project tree (plus matched code snippets in deep mode) to the selected model; built-in models use your Antigravity quota. Token usage of each run is recorded locally and shown in the session overview.",
      saved: "Saved", close: "Close", loading: "Loading…", noModels: "No models available",
      menuHistory: "Optimization history…", tabSettings: "Settings", tabHistory: "History", secModel: "Model",
      secOpt: "Optimization", stAuto: "auto", stBuiltin: "Antigravity built-in · {m}", stCustom: "Custom API · {m}",
      stIncomplete: "Not configured: fill in the API URL, API key and model", keySavedChip: "Saved {hint}", keyChange: "Change", keySave: "Save",
      keyCancel: "Cancel", modelPick: "Choose or type a model", modelSearch: "Search or type a model name", modelUse: "Use “{m}”",
      noModelsYet: "No model list yet; type a model name and press Enter", resolved2: "{p} · {root} · {s} · {th}", thinkingYes: "thinking model", thinkingNo: "non-thinking",
      probeNone: "Protocol not probed yet: click “Test connection” or the refresh button next to Protocol", probeAll: "All {n}", probeHide: "Hide", fastest: "fastest",
      testConn: "Test connection", builtinHint: "Uses your Antigravity quota; no API key needed", roundsHint: "Stops once understanding reaches 95%; at most {n} rounds", previewTitle: "Preview the animation (no model call, input untouched)",
      advanced: "Advanced", advHintCustom: "Thinking · timeout · proxy · history", advHintBuiltin: "History", seconds: "s",
      pxTestShort: "Test", histRecord: "Record history", histKeep: "Keep", daysN: "{n} days",
      openDir: "Open history folder", histNote: "Stored in the prompt-optimizer folder under the DLL log directory: one set of JSON files per day (YYYYMMDD_NN.json, up to 50 MB each), deleted automatically when expired.", hSearch: "Search input or model", fAll: "All",
      fDeep: "Deep", fNormal: "Quick", fFail: "Failed", today: "Today",
      yesterday: "Yesterday", olderDay: "Previous day", newerDay: "Next day", dayOpt: "{d} · {n} files · {s}",
      hEmpty: "No optimizations recorded yet", hEmptyOff: "History is turned off; enable it under Settings → Advanced", hNoMatch: "No matching records", hLoaded: "{n} loaded · {f}",
      hLoadNext: "Load next file", kSelect: "select", kOpen: "open", kClose: "close",
      back: "Back to list", srcClient: "App", rOk: "Succeeded", rCancelled: "Cancelled",
      rError: "Failed", hCalls: "{n} calls", hTime: "{t}", hIO: "in {i} / out {o}",
      hRounds: "{r} rounds · {n} hits", hRound: "Search · round {r}", hGenerate: "Generate prompt", hFlow: "Flow",
      hTreeGit: "from git", hTreeWalk: "directory walk", hTrunc: "(truncated)", hKw: "Keywords: {k}",
      hPartial: "(partial)", hPathHit: "Matched by file path", hJudgeOk: "Context is sufficient", hJudgeMore: "Searching more: {k}",
      hFallback: "The model returned no usable keywords; they were extracted from the input instead", hInput: "Original input", hOutput: "Optimized result", hError: "Error details",
      hModelCalls: "Model calls ({n})", pKeywords: "Extract keywords", pJudge: "Judge context", pFinal: "Generate result",
      hSystem: "System prompt", hPrompt: "User message", hReply: "Model reply", copyJson: "Copy JSON",
      openFile: "Show file location",
      hApply: "Writing into the input box", applyOk: "Written ({m})", applyFail: "Write failed", applyRestored: "original restored",
      applySkipChanged: "The input changed meanwhile; not written", applySkipRich: "The input had @ mentions; replacement declined",
      "applyR.ok": "ok", "applyR.noop": "no effect", "applyR.caret": "inserted at the caret", "applyR.other": "content changed", "applyR.noSel": "selection outside the input",
      infoConf: "understanding {p}%", infoThink: "thought {n} chars", infoGen: "generated {n} chars", infoSent: "sent ≈{n} tokens",
      hConf: "understanding {p}%", hGaps: "To confirm: {g}", hConv: "conversation {id} · {n} turns", hFallbackUsed: "Fallback: {from} → {to} ({code})",
      "stop.confident": "understanding reached 95%", "stop.userOnly": "remaining questions need the developer", "stop.noKeywords": "no new search direction", "stop.noHits": "no new hits this round",
      "stop.budget": "context budget full", "stop.maxRounds": "max rounds reached", "stop.judgeFail": "judging failed; treated as understood",
      thLvOff: "Off", thLvOn: "On", catLoading: "Looking up the models.dev catalog…", catNone: "Not in the models.dev catalog; no thinking parameters are sent",
      catNoThink: "non-thinking model", catMatch: "models.dev: {id}{approx}", catApprox: " (approximate)", catCtx: "context {n}", catHint: "defaults to High",
      fbTitle: "On failure use", fbAdd: "+ Add a fallback model…", fbEmpty: "None: fail when the main model fails", fbCount: "{n}/{max}",
      fbUp: "Move up", fbDown: "Move down", fbRemove: "Remove", fbGBuiltin: "Antigravity built-in", fbGCustom: "Custom API (same URL and key)",
      fbHint: "Tried in order when the main model fails (no language server, timeout, out of quota, API error…); limit = built-in models + third-party models",
      giftTitle: "Claim free credit", giftList: "Gifts", giftRefresh: "Refresh (fetch gifts and images now)", giftPrev: "Previous", giftNext: "Next", giftSlide: "{i} of {n}", giftImgFail: "Image failed to load", giftCopy: "Copy code", giftNoUrl: "Claim link coming soon", "err.noPromoUrl": "The claim link is not available yet",
      "err.noInput": "The input box is empty", "err.noProject": "This conversation is not in a project, so it cannot be optimized",
      "err.noHub": "Cannot find the local Antigravity language server; make sure the app or IDE is running", "err.notConfigured": "The model is not fully configured; open the optimizer settings",
      "err.modelMissing": "The selected model no longer exists; choose another one in the settings", "err.modelDisabled": "The selected model is currently unavailable",
      "err.auth": "Invalid API key or no permission", "err.notFound": "API URL or model not found (404)", "err.rateLimited": "Rate limited or out of quota (429)",
      "err.http": "The API returned an error", "err.network": "Network error", "err.timeout": "Request timed out", "err.badUrl": "Invalid API URL",
      "err.emptyResult": "The model returned nothing", "err.truncated": "The model output was cut off (length limit); nothing was written", "err.lsUnsupported": "This Antigravity version does not support built-in model calls; use a custom API",
      "err.lsError": "Built-in model call failed", "err.disabled": "The prompt optimizer is turned off", "err.inputTooLong": "The input is too long (over 32000 characters)",
      "err.busy": "Another optimization is running", "err.badConfig": "Invalid setting", "err.noModel": "Enter a model name first", "err.noProxy": "No proxy configured",
      "err.noBridge": "The plugin bridge is not connected (make sure the Antigravity Proxy plugin is enabled)", "err.noHistoryDir": "No usable history folder", "err.unsupported": "Not supported by this host", "err.internal": "Internal error", "err.default": "Unknown error",
    },
    ru: {
      iconTitle: "Оптимизировать запрос: {mode} (ПКМ или стрелка — выбор режима; клавиши {key}, с Shift — глубокая)", iconBusy: "Идёт оптимизация — нажмите для отмены (Esc)",
      modeNormal: "Быстрая оптимизация", modeDeep: "Глубокая оптимизация", menuSettings: "Настройки оптимизации…", deepRounds: "До понимания · не более {n} раундов", isDefault: "по умолчанию",
      "step.project": "Определение проекта", "step.connect": "Подключение к модели", "step.tree": "Чтение структуры проекта", "step.keywords": "Извлечение ключевых слов",
      "step.search": "Поиск контекста · раунд {r} (макс. {n})", "step.thinking": "Размышление", "step.generating": "Генерация", "step.optimize": "Применение",
      short_connect: "Связь", short_tree: "Дерево", short_keywords: "Слова", short_search: "Поиск", short_thinking: "Мысль", short_optimize: "Итог",
      infoFiles: "файлов: {n}", infoHits: "совпадений: {n}", cancelHint: "Esc — отмена",
      undoDone: "Оптимизировано", undoBtn: "Отменить", undoHint: "или Ctrl+Z", undone: "Исходный текст восстановлен", cancelled: "Оптимизация отменена",
      emptyInput: "Сначала введите запрос в поле ввода", changed: "Поле ввода изменилось — результат не применён", copy: "Копировать результат", copied: "Скопировано",
      richWarn: "В поле есть @-упоминания или другое форматирование; после замены останется только текст", replace: "Всё равно заменить", discard: "Отказаться",
      writeFail: "Не удалось записать в поле ввода; результат скопирован в буфер обмена", failed: "Ошибка оптимизации: {msg}", openSettings: "Настройки",
      title: "Настройки оптимизации запросов", srcBuiltin: "Встроенные Antigravity", srcCustom: "Свой API",
      model: "Модель", level: "Уровень размышления", quota: "Осталось квоты: {p}%", testing: "Проверка…", testOk: "Работает · {ms} мс · ответ «{r}»",
      url: "Адрес API", urlPh: "https://api.example.com/v1", key: "API-ключ", keyPh: "sk-…", clearKey: "Удалить",
      protocol: "Протокол", pAuto: "Адаптивный (проверить и выбрать быстрейший)", pChat: "Chat Completions", pAnthropic: "Anthropic Messages", pResponses: "Responses",
      probe: "Проверить протоколы", probing: "Проверка…", probeBest: "Лучший: {p} · {ms} мс", 
      fetchModels: "Получить модели", modelsN: "моделей: {n}", thinkingModel: "Модель с размышлением", thAuto: "Автоопределение", thOn: "Да", thOff: "Нет",
      timeout: "Тайм-аут (с)", proxy: "Прокси", pxFollow: "Как в настройках прокси (config.json)", pxCustom: "Свой прокси", pxDirect: "Напрямую", pxPh: "socks5://127.0.0.1:7890",
      pxOk: "Прокси работает · {ms} мс", defMode: "Режим по умолчанию", rounds: "Макс. раундов (глубокий)", anim: "Анимация прогресса",
      aAuto: "Авто (быстрый = кольцо, глубокий = шаги)", aRing: "Кольцо прогресса", aSteps: "Шкала шагов", aFill: "Заливка",
      aRandom: "Случайная (каждый раз другая)", aMatrix: "Цифровой дождь", aCyber: "Неоновый глитч", aHud: "Голографический скан", aStars: "Созвездие", aTerm: "Журнал терминала",
      previewTag: "Просмотр · без вызова модели", previewModel: "Демо-модель",
      privacy: "При оптимизации текст запроса и структура проекта (в глубоком режиме — и найденные фрагменты кода) отправляются выбранной модели; встроенные модели расходуют квоту Antigravity. Расход токенов каждого запуска сохраняется локально и показывается в обзоре сессии.",
      saved: "Сохранено", close: "Закрыть", loading: "Загрузка…", noModels: "Нет доступных моделей",
      menuHistory: "История оптимизаций…", tabSettings: "Настройки", tabHistory: "История", secModel: "Модель",
      secOpt: "Оптимизация", stAuto: "авто", stBuiltin: "Встроенная Antigravity · {m}", stCustom: "Свой API · {m}",
      stIncomplete: "Не настроено: укажите адрес API, ключ и модель", keySavedChip: "Сохранён {hint}", keyChange: "Заменить", keySave: "Сохранить",
      keyCancel: "Отмена", modelPick: "Выберите или введите модель", modelSearch: "Поиск или имя модели", modelUse: "Использовать «{m}»",
      noModelsYet: "Списка моделей пока нет; введите имя модели и нажмите Enter", resolved2: "{p} · {root} · {s} · {th}", thinkingYes: "с размышлением", thinkingNo: "без размышления",
      probeNone: "Протокол ещё не проверен: нажмите «Проверить связь» или кнопку обновления рядом с протоколом", probeAll: "Все {n}", probeHide: "Скрыть", fastest: "быстрейший",
      testConn: "Проверить связь", builtinHint: "Расходует квоту Antigravity; API-ключ не нужен", roundsHint: "Остановка при понимании ≥ 95%; не более {n} раундов", previewTitle: "Просмотр анимации (без вызова модели, текст не меняется)",
      advanced: "Дополнительно", advHintCustom: "Размышление · тайм-аут · прокси · история", advHintBuiltin: "История", seconds: "с",
      pxTestShort: "Проверить", histRecord: "Вести историю", histKeep: "Хранить", daysN: "{n} дн.",
      openDir: "Открыть папку истории", histNote: "Хранится в папке prompt-optimizer рядом с журналами DLL: набор JSON-файлов на каждый день (YYYYMMDD_NN.json, до 50 МБ каждый), устаревшие удаляются автоматически.", hSearch: "Поиск по тексту или модели", fAll: "Все",
      fDeep: "Глубокие", fNormal: "Быстрые", fFail: "Ошибки", today: "Сегодня",
      yesterday: "Вчера", olderDay: "Предыдущий день", newerDay: "Следующий день", dayOpt: "{d} · файлов: {n} · {s}",
      hEmpty: "Записей пока нет", hEmptyOff: "История выключена; включите её в «Настройки → Дополнительно»", hNoMatch: "Нет подходящих записей", hLoaded: "Загружено: {n} · {f}",
      hLoadNext: "Загрузить следующий файл", kSelect: "выбор", kOpen: "открыть", kClose: "закрыть",
      back: "К списку", srcClient: "Приложение", rOk: "Успешно", rCancelled: "Отменено",
      rError: "Ошибка", hCalls: "вызовов: {n}", hTime: "{t}", hIO: "вход {i} / выход {o}",
      hRounds: "раундов: {r} · совпадений: {n}", hRound: "Поиск · раунд {r}", hGenerate: "Генерация запроса", hFlow: "Ход выполнения",
      hTreeGit: "из git", hTreeWalk: "обход каталогов", hTrunc: "(обрезано)", hKw: "Ключевые слова: {k}",
      hPartial: "(частично)", hPathHit: "Совпадение по пути файла", hJudgeOk: "Контекста достаточно", hJudgeMore: "Ищем дальше: {k}",
      hFallback: "Модель не вернула подходящих ключевых слов; они извлечены из текста запроса", hInput: "Исходный текст", hOutput: "Результат", hError: "Подробности ошибки",
      hModelCalls: "Вызовы модели ({n})", pKeywords: "Ключевые слова", pJudge: "Оценка контекста", pFinal: "Генерация результата",
      hSystem: "Системный запрос", hPrompt: "Сообщение пользователя", hReply: "Ответ модели", copyJson: "Копировать JSON",
      openFile: "Показать файл",
      hApply: "Запись в поле ввода", applyOk: "Записано ({m})", applyFail: "Не удалось записать", applyRestored: "исходный текст восстановлен",
      applySkipChanged: "Поле ввода изменилось; запись не выполнена", applySkipRich: "В поле были @-упоминания; замена отклонена",
      "applyR.ok": "успешно", "applyR.noop": "без изменений", "applyR.caret": "вставлено у курсора", "applyR.other": "текст изменён", "applyR.noSel": "выделение вне поля",
      infoConf: "понимание {p}%", infoThink: "размышление: {n} симв.", infoGen: "сгенерировано: {n} симв.", infoSent: "отправлено ≈{n} токенов",
      hConf: "понимание {p}%", hGaps: "Уточнить: {g}", hConv: "диалог {id} · обменов: {n}", hFallbackUsed: "Резерв: {from} → {to} ({code})",
      "stop.confident": "понимание достигло 95%", "stop.userOnly": "остальное должен уточнить разработчик", "stop.noKeywords": "нет новых направлений поиска", "stop.noHits": "в этом раунде нет новых совпадений",
      "stop.budget": "бюджет контекста исчерпан", "stop.maxRounds": "достигнут предел раундов", "stop.judgeFail": "оценка не удалась; считаем понятным",
      thLvOff: "Выкл.", thLvOn: "Вкл.", catLoading: "Поиск в каталоге models.dev…", catNone: "Модели нет в каталоге models.dev; параметры размышления не отправляются",
      catNoThink: "модель без размышления", catMatch: "models.dev: {id}{approx}", catApprox: " (приблизительно)", catCtx: "контекст {n}", catHint: "по умолчанию High",
      fbTitle: "При сбое", fbAdd: "+ Добавить резервную модель…", fbEmpty: "Не задано: при сбое основной модели — ошибка", fbCount: "{n}/{max}",
      fbUp: "Выше", fbDown: "Ниже", fbRemove: "Удалить", fbGBuiltin: "Встроенные Antigravity", fbGCustom: "Свой API (тот же адрес и ключ)",
      fbHint: "Используются по порядку при сбое основной модели (нет языкового сервера, тайм-аут, нет квоты, ошибка API…); предел = встроенные + сторонние модели",
      giftTitle: "Получить бесплатный пакет", giftList: "Подарки", giftRefresh: "Обновить (загрузить подарки и изображения заново)", giftPrev: "Назад", giftNext: "Далее", giftSlide: "{i} из {n}", giftImgFail: "Не удалось загрузить изображение", giftCopy: "Копировать код", giftNoUrl: "Ссылка скоро появится", "err.noPromoUrl": "Ссылка акции пока недоступна",
      "err.noInput": "Поле ввода пустое", "err.noProject": "Этот диалог не относится к проекту, оптимизация невозможна",
      "err.noHub": "Не найден локальный языковой сервер Antigravity; убедитесь, что приложение или IDE запущены", "err.notConfigured": "Модель настроена не полностью; откройте настройки",
      "err.modelMissing": "Выбранная модель больше недоступна; выберите другую", "err.modelDisabled": "Выбранная модель сейчас недоступна",
      "err.auth": "Неверный API-ключ или нет доступа", "err.notFound": "Адрес API или модель не найдены (404)", "err.rateLimited": "Слишком много запросов или закончилась квота (429)",
      "err.http": "API вернул ошибку", "err.network": "Ошибка сети", "err.timeout": "Превышено время ожидания", "err.badUrl": "Неверный адрес API",
      "err.emptyResult": "Модель ничего не вернула", "err.truncated": "Ответ модели обрезан (достигнут лимит длины); в поле ввода ничего не записано", "err.lsUnsupported": "Эта версия Antigravity не поддерживает вызов встроенных моделей; используйте свой API",
      "err.lsError": "Ошибка вызова встроенной модели", "err.disabled": "Оптимизация запросов выключена", "err.inputTooLong": "Слишком длинный текст (более 32000 символов)",
      "err.busy": "Уже выполняется другая оптимизация", "err.badConfig": "Недопустимое значение настройки", "err.noModel": "Сначала укажите имя модели", "err.noProxy": "Прокси не настроен",
      "err.noBridge": "Мост плагина не подключён (проверьте, что плагин Antigravity Proxy включён)", "err.noHistoryDir": "Папка истории недоступна", "err.unsupported": "Не поддерживается в этом окружении", "err.internal": "Внутренняя ошибка", "err.default": "Неизвестная ошибка",
    },
  };
  const lang = (() => {
    const l = String(navigator.language || "en").toLowerCase();
    return l.startsWith("zh") ? "zh" : l.startsWith("ru") ? "ru" : "en";
  })();
  /** @param {string} key @param {Record<string, any>} [p] */
  const T = (key, p) => {
    const s = STR[lang][key] ?? STR.en[key] ?? key;
    return p ? s.replace(/\{(\w+)\}/g, (_, k) => (p[k] === undefined ? "" : String(p[k]))) : s;
  };
  const errText = (code) => (STR[lang][`err.${code}`] || STR.en[`err.${code}`] ? T(`err.${code}`) : T("err.default"));

  // ============================================================
  // 状态
  // ============================================================

  const state = {
    /** @type {{ port: number, token: string }[]} */
    bridges: [],
    bridgeIdx: 0,
    /** 打码后的配置（来自数据桥） */
    config: /** @type {any} */ (null),
    /** @type {Map<Element, { footer: Element, slot: HTMLElement }>} 输入框工具栏 → 窗格 */
    panes: new Map(),
    /** @type {any} 进行中的优化 */
    run: null,
    /** @type {any} 撤销窗口 */
    undo: null,
    /** @type {HTMLElement | null} */
    menu: null,
    /** @type {any} 设置弹层 */
    settings: null,
    /** @type {HTMLElement | null} 设置里的模型下拉（挂在 body 上，避免被弹层的滚动区裁掉） */
    dd: null,
    /** @type {HTMLElement | null} 失败 / 提示浮条 */
    note: null,
    noteTimer: 0,
    raf: 0,
    destroyed: false,
    /** @type {{ runId: string, footer: Element, known: Set<string>, at: number }[]} 新对话里完成、等待归属会话的运行 */
    pendingLinks: [],
    client: hostIn ? hostIn.kind === "client" : location.protocol === "https:",
  };
  const reducedMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const isLight = () => !(document.body && document.body.classList.contains("dark"));
  const hubPort = () => Number(location.port) || 0;

  // ============================================================
  // DOM 工具（不使用 innerHTML）
  // ============================================================

  /** @param {string} tag @param {Record<string, any> | null} [attrs] @param {...any} children */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = String(v);
        else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
        else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else if (k === "value") /** @type {any} */ (el).value = v;
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  /** @param {string} d @param {number} [size] */
  function svgIcon(d, size = 16) {
    const svg = document.createElementNS(SVGNS, "svg");
    svg.setAttribute("viewBox", "0 -960 960 960");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", "agp-opt-ic");
    const p = document.createElementNS(SVGNS, "path");
    p.setAttribute("d", d);
    p.setAttribute("fill", "currentColor");
    svg.append(p);
    return svg;
  }

  // ============================================================
  // 样式：颜色取宿主主题变量；动画只改 transform / opacity 与进度自定义属性
  // ============================================================

  const STYLE_ID = "agp-optimizer-style";
  const STYLE_TEXT = `
.agp-opt-scope{--o-fg:var(--color-foreground,#abb2bf);--o-fg2:var(--color-secondary-foreground,#8d939c);--o-fg3:var(--color-muted-foreground,#666c75);
--o-bg:var(--color-background,#1e2227);--o-tile:var(--color-card,#24282e);--o-hover:var(--color-secondary,#2d3238);
--o-line:color-mix(in srgb,var(--o-fg) 14%,transparent);--o-track:color-mix(in srgb,var(--o-fg) 16%,transparent);
--o-accent:var(--color-link,#61afef);--o-accent2:color-mix(in srgb,var(--o-accent) 55%,#c678dd);--o-ok:#3fb68b;--o-crit:var(--color-error,#f14c4c);
--o-shadow:0 12px 32px rgba(0,0,0,.45);font-family:var(--font-sans,"Segoe UI",system-ui,sans-serif);font-size:12px;line-height:1.45;color:var(--o-fg);box-sizing:border-box}
.agp-opt-scope.agp-opt-light{--o-shadow:0 12px 32px rgba(60,64,67,.2);--o-ok:#1a8f66}
.agp-opt-scope *,.agp-opt-scope *::before,.agp-opt-scope *::after{box-sizing:border-box}
.agp-opt-scope button,.agp-opt-scope input,.agp-opt-scope select{font:inherit;color:inherit}
.agp-opt-scope button:focus-visible,.agp-opt-scope input:focus-visible,.agp-opt-scope select:focus-visible{outline:2px solid var(--o-accent);outline-offset:1px}
.agp-opt-ic{flex:0 0 auto;display:inline-block;vertical-align:middle}
.agp-opt-slot{flex:0 0 auto;display:inline-flex;align-items:center;margin-left:2px}
.agp-opt-slot[hidden]{display:none!important}
.agp-opt-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:24px;min-width:24px;padding:0 4px;border:0;border-radius:6px 0 0 6px;background:transparent;color:var(--o-fg2);cursor:pointer}
.agp-opt-caret{appearance:none;display:inline-flex;align-items:center;justify-content:center;height:24px;width:14px;padding:0;border:0;border-radius:0 6px 6px 0;background:transparent;color:var(--o-fg3);cursor:pointer}
.agp-opt-btn:hover,.agp-opt-caret:hover,.agp-opt-caret[aria-expanded="true"]{background:var(--o-hover);color:var(--o-fg)}
.agp-opt-slot[data-busy="1"] .agp-opt-btn{color:var(--o-accent)}
.agp-opt-pop{position:fixed;z-index:2147483001;background:var(--o-bg);border:1px solid var(--o-line);border-radius:10px;box-shadow:var(--o-shadow);overflow:auto}
.agp-opt-menu{padding:4px;min-width:220px}
.agp-opt-mi{appearance:none;display:flex;align-items:center;gap:8px;width:100%;padding:6px 8px;border:0;border-radius:6px;background:transparent;text-align:left;cursor:pointer}
.agp-opt-mi:hover,.agp-opt-mi:focus-visible{background:var(--o-hover)}
.agp-opt-mi .agp-opt-sub{margin-left:auto;color:var(--o-fg3);font-size:11px}
.agp-opt-mi .agp-opt-ck{width:14px;color:var(--o-accent)}
.agp-opt-sep{height:1px;margin:4px 6px;background:var(--o-line)}
.agp-opt-set{display:flex;flex-direction:column;overflow:hidden;padding:0}
.agp-opt-sh{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:10px 8px 8px 12px}
.agp-opt-shic{flex:0 0 auto;display:grid;place-items:center;width:28px;height:28px;border-radius:8px;background:color-mix(in srgb,var(--o-accent) 16%,transparent);color:var(--o-accent)}
.agp-opt-sht{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}
.agp-opt-sht>b{font-size:13px;font-weight:600}
.agp-opt-sht .agp-opt-sub{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;color:var(--o-fg3)}
.agp-opt-sht .agp-opt-sub>span{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-opt-sdot{flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:var(--o-ok)}
.agp-opt-sdot[data-s="off"]{background:var(--o-fg3)}
.agp-opt-sdot[data-s="err"]{background:var(--o-crit)}
.agp-opt-ib{appearance:none;flex:0 0 auto;display:inline-grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--o-fg2);cursor:pointer}
.agp-opt-ib:hover:not(:disabled){background:var(--o-hover);color:var(--o-fg)}
.agp-opt-ib:disabled{opacity:.4;cursor:default}
.agp-opt-ib.agp-opt-ib-sm{width:22px;height:22px}
.agp-opt-tabs{flex:0 0 auto;display:flex;gap:16px;padding:0 12px;border-bottom:1px solid var(--o-line)}
.agp-opt-tabs button{appearance:none;border:0;border-bottom:2px solid transparent;background:none;height:32px;padding:0;color:var(--o-fg2);cursor:pointer}
.agp-opt-tabs button:hover{color:var(--o-fg)}
.agp-opt-tabs button[aria-selected="true"]{color:var(--o-fg);border-bottom-color:var(--o-accent);font-weight:600}
.agp-opt-main{flex:1 1 auto;min-height:0;display:flex;flex-direction:column}
.agp-opt-sb{flex:1 1 auto;min-height:0;overflow:auto;scrollbar-width:thin;scrollbar-color:var(--o-track) transparent}
.agp-opt-pre,.agp-opt-dd ul{scrollbar-width:thin;scrollbar-color:var(--o-track) transparent}
.agp-opt-pad{padding:10px 12px 12px;display:flex;flex-direction:column;gap:8px}
.agp-opt-sech{font-weight:600;color:var(--o-fg)}
.agp-opt-sech.agp-opt-gap{margin-top:6px;padding-top:10px;border-top:1px solid var(--o-line)}
.agp-opt-row{display:flex;align-items:center;gap:8px;min-height:28px}
.agp-opt-row>label{flex:0 0 74px;color:var(--o-fg2)}
.agp-opt-f{flex:1 1 auto;min-width:0;display:flex;gap:6px;align-items:center}
.agp-opt-f>.agp-opt-in,.agp-opt-f>.agp-opt-sel,.agp-opt-f>.agp-opt-combo{flex:1 1 auto;min-width:0}
.agp-opt-f>.agp-opt-seg{flex:0 1 auto;min-width:0}
.agp-opt-f>.agp-opt-sel.agp-opt-narrow{flex:0 0 auto;width:92px}
.agp-opt-grow{flex:1 1 auto;min-width:0}
.agp-opt-in,.agp-opt-sel{width:100%;height:28px;padding:0 8px;border:1px solid var(--o-line);border-radius:7px;background:var(--o-tile);outline:none}
.agp-opt-in:focus,.agp-opt-sel:focus{border-color:var(--o-accent)}
.agp-opt-combo{appearance:none;display:flex;align-items:center;gap:6px;height:28px;padding:0 8px;border:1px solid var(--o-line);border-radius:7px;background:var(--o-tile);cursor:pointer;text-align:left}
.agp-opt-combo:hover{border-color:color-mix(in srgb,var(--o-accent) 50%,var(--o-line))}
.agp-opt-combo>span{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-opt-combo>span[data-empty="1"]{color:var(--o-fg3)}
.agp-opt-seg{display:inline-flex;max-width:100%;padding:2px;border-radius:7px;background:var(--o-tile);border:1px solid var(--o-line)}
.agp-opt-seg button{appearance:none;min-width:0;border:0;border-radius:5px;height:22px;padding:0 10px;background:transparent;color:var(--o-fg2);cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agp-opt-seg button:hover{color:var(--o-fg)}
.agp-opt-seg button[aria-pressed="true"]{background:var(--o-bg);color:var(--o-fg);font-weight:600;box-shadow:0 0 0 1px var(--o-line)}
.agp-opt-seg.agp-opt-full{display:flex}
.agp-opt-seg.agp-opt-full button{flex:1 1 0}
.agp-opt-act{appearance:none;flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border:1px solid var(--o-line);border-radius:7px;background:transparent;cursor:pointer;white-space:nowrap}
.agp-opt-act:hover:not(:disabled){background:var(--o-hover)}
.agp-opt-act:disabled{opacity:.55;cursor:default}
.agp-opt-act.agp-opt-primary{height:24px;padding:0 9px;border-color:transparent;background:var(--o-accent);color:var(--o-bg);font-weight:600}
.agp-opt-act.agp-opt-primary:hover:not(:disabled){background:color-mix(in srgb,var(--o-accent) 85%,var(--o-fg))}
.agp-opt-lnk{appearance:none;flex:0 0 auto;display:inline-flex;align-items:center;gap:4px;border:0;padding:0;background:none;color:var(--o-accent);cursor:pointer;white-space:nowrap}
.agp-opt-lnk:hover{text-decoration:underline}
.agp-opt-lnk.agp-opt-lnk2{color:var(--o-fg3)}
.agp-opt-aux{flex:0 1 auto;min-width:0;font-size:11px;color:var(--o-fg3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-opt-res{margin:-2px 0 0 82px;font-size:11px;color:var(--o-fg2);word-break:break-word}
.agp-opt-res[data-tone="ok"]{color:var(--o-ok)}
.agp-opt-res[data-tone="err"]{color:var(--o-crit)}
.agp-opt-strip2{display:flex;align-items:center;gap:8px;min-height:34px;padding:5px 5px 5px 10px;border-radius:8px;background:var(--o-tile);font-size:11px;color:var(--o-fg2)}
.agp-opt-strip2[data-tone="ok"] .agp-opt-stx{color:var(--o-ok)}
.agp-opt-strip2[data-tone="err"] .agp-opt-stx{color:var(--o-crit)}
.agp-opt-stx{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-opt-chip{display:inline-flex;align-items:center;gap:4px;height:20px;max-width:100%;padding:0 7px;border-radius:10px;background:var(--o-tile);color:var(--o-fg2);font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agp-opt-chip[data-k="deep"]{background:color-mix(in srgb,var(--o-accent) 18%,transparent);color:var(--o-accent)}
.agp-opt-chip[data-k="err"]{background:color-mix(in srgb,var(--o-crit) 16%,transparent);color:var(--o-crit)}
.agp-opt-stepper{display:inline-flex;align-items:center;flex:0 0 auto;border:1px solid var(--o-line);border-radius:7px;overflow:hidden}
.agp-opt-stepper button{appearance:none;border:0;width:26px;height:26px;background:var(--o-tile);color:var(--o-fg2);cursor:pointer}
.agp-opt-stepper button:hover:not(:disabled){background:var(--o-hover);color:var(--o-fg)}
.agp-opt-stepper button:disabled{opacity:.4;cursor:default}
.agp-opt-stepper span{min-width:30px;text-align:center;font-variant-numeric:tabular-nums}
.agp-opt-switch{appearance:none;flex:0 0 auto;position:relative;width:30px;height:16px;padding:0;border:0;border-radius:8px;background:var(--o-track);cursor:pointer}
.agp-opt-switch::after{content:"";position:absolute;left:2px;top:2px;width:12px;height:12px;border-radius:50%;background:var(--o-bg);transition:left .15s}
.agp-opt-switch[aria-checked="true"]{background:var(--o-accent)}
.agp-opt-switch[aria-checked="true"]::after{left:16px}
.agp-opt-fold{appearance:none;display:flex;align-items:center;gap:6px;width:100%;height:32px;margin-top:6px;padding:0;border:0;border-top:1px solid var(--o-line);background:none;color:var(--o-fg2);font-weight:600;cursor:pointer}
.agp-opt-fold:hover{color:var(--o-fg)}
.agp-opt-fold .agp-opt-aux{margin-left:auto;font-weight:400}
.agp-opt-sf{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:7px 12px;border-top:1px solid var(--o-line);font-size:11px;color:var(--o-fg3)}
.agp-opt-g2{flex:1 1 0;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-opt-good{color:var(--o-ok)}
.agp-opt-bad{color:var(--o-crit)}
.agp-opt-sf .agp-opt-good,.agp-opt-sf .agp-opt-bad{flex:0 1 auto;min-width:0;max-width:60%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-opt-kbd{padding:0 4px;border:1px solid var(--o-line);border-radius:3px;color:var(--o-fg3);font:10px var(--font-mono,ui-monospace,Consolas,monospace)}
.agp-opt-box{border:1px solid var(--o-line);border-radius:7px;overflow:hidden}
.agp-opt-boxh{display:flex;align-items:center;gap:6px;min-height:26px;padding:2px 4px 2px 8px;background:var(--o-tile);font-size:11px;color:var(--o-fg2)}
.agp-opt-pre{margin:0;padding:6px 8px;max-height:180px;overflow:auto;white-space:pre-wrap;word-break:break-all;font:11px/1.5 var(--font-mono,ui-monospace,"Cascadia Mono",Consolas,monospace);color:var(--o-fg);user-select:text}
.agp-opt-dd{position:fixed;z-index:2147483002;display:flex;flex-direction:column;background:var(--o-bg);border:1px solid var(--o-line);border-radius:8px;box-shadow:var(--o-shadow);overflow:hidden}
.agp-opt-dd>.agp-opt-in{flex:0 0 auto;margin:6px;width:calc(100% - 12px)}
.agp-opt-dd ul{list-style:none;min-height:0;margin:0;padding:0 4px 4px;overflow:auto}
.agp-opt-dd li{display:block;height:26px;line-height:26px;padding:0 8px;border-radius:5px;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agp-opt-dd li:hover,.agp-opt-dd li[aria-selected="true"]{background:var(--o-hover)}
.agp-opt-dd li[data-cur="1"]{color:var(--o-accent);font-weight:600}
.agp-opt-ddn{padding:10px;color:var(--o-fg3);text-align:center}
.agp-opt-htb{flex:0 0 auto;display:flex;align-items:center;gap:6px;padding:8px 12px 6px}
.agp-opt-search{position:relative;flex:1 1 auto;min-width:0;display:flex}
.agp-opt-search>.agp-opt-in{padding-left:26px}
.agp-opt-search>svg{position:absolute;left:8px;top:7px;color:var(--o-fg3);pointer-events:none}
.agp-opt-htb .agp-opt-seg{flex:0 0 auto}
.agp-opt-htb .agp-opt-seg button{padding:0 7px}
.agp-opt-hday{flex:0 0 auto;display:flex;align-items:center;gap:4px;padding:0 12px 6px}
.agp-opt-hday>.agp-opt-sel{flex:1 1 auto;min-width:0}
.agp-opt-hfile{flex:0 0 auto;padding:4px 12px;border-top:1px solid var(--o-line);border-bottom:1px solid var(--o-line);font-size:11px;color:var(--o-fg3);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-opt-hl{list-style:none;margin:0;padding:4px}
.agp-opt-hi{display:flex;flex-direction:column;gap:2px;padding:7px 8px;border-radius:7px;cursor:pointer}
.agp-opt-hi:hover{background:var(--o-hover)}
.agp-opt-hi[aria-selected="true"]{background:color-mix(in srgb,var(--o-accent) 14%,transparent)}
.agp-opt-hi1{display:flex;align-items:center;gap:6px;min-width:0}
.agp-opt-ht{flex:0 0 auto;color:var(--o-fg2);font-variant-numeric:tabular-nums}
.agp-opt-hx{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--o-fg)}
.agp-opt-hi2{display:flex;gap:10px;padding-left:13px;overflow:hidden;white-space:nowrap;color:var(--o-fg3);font-size:11px;font-variant-numeric:tabular-nums}
.agp-opt-hi2>span{flex:0 0 auto}
.agp-opt-hi2>span:nth-child(2){flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.agp-opt-st{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:var(--o-ok)}
.agp-opt-st[data-r="error"]{background:var(--o-crit)}
.agp-opt-st[data-r="cancelled"]{background:var(--o-fg3)}
.agp-opt-more{display:flex;justify-content:center;padding:6px 0 10px}
.agp-opt-empty{padding:28px 16px;text-align:center;color:var(--o-fg3)}
.agp-opt-dt{display:flex;flex-direction:column;gap:10px;padding:10px 12px 14px}
.agp-opt-back{align-self:flex-start}
.agp-opt-dth{overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;word-break:break-word;font-size:13px;font-weight:600;color:var(--o-fg)}
.agp-opt-kv{display:flex;flex-wrap:wrap;gap:6px}
.agp-opt-tln{display:flex;flex-direction:column}
.agp-opt-tli{position:relative;display:flex;flex-direction:column;margin-left:6px;padding:0 0 8px 12px;border-left:2px solid var(--o-line)}
.agp-opt-tli::before{content:"";position:absolute;left:-6px;top:6px;width:10px;height:10px;border-radius:50%;background:var(--o-bg);border:2px solid var(--o-ok)}
.agp-opt-tli[data-err="1"]::before{border-color:var(--o-crit)}
.agp-opt-tli:last-child{border-left-color:transparent}
.agp-opt-tlh{appearance:none;display:flex;align-items:center;gap:6px;width:100%;min-height:22px;padding:0;border:0;background:none;text-align:left;cursor:pointer}
.agp-opt-tlh:disabled{cursor:default;opacity:1}
.agp-opt-tlh>b{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.agp-opt-tlh .agp-opt-aux{margin-left:4px}
.agp-opt-ms{flex:0 0 auto;margin-left:auto;color:var(--o-fg3);font-size:11px;font-variant-numeric:tabular-nums}
.agp-opt-ic12{flex:0 0 auto;width:12px}
.agp-opt-tlc{display:flex;flex-direction:column;gap:6px;margin-top:4px;color:var(--o-fg2);word-break:break-word}
.agp-opt-hit .agp-opt-boxh{font:11px var(--font-mono,ui-monospace,Consolas,monospace)}
.agp-opt-hit .agp-opt-boxh .agp-opt-mono{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-opt-hit .agp-opt-chip{font-family:var(--font-sans,"Segoe UI",system-ui,sans-serif)}
.agp-opt-padx{padding:6px 8px}
.agp-opt-acts{display:flex;flex-wrap:wrap;gap:8px}
.agp-opt-ovl{position:fixed;z-index:2147483000;pointer-events:none;--agp-p:0}
.agp-opt-ring{position:absolute;inset:-2px;border-radius:inherit;padding:2px;
background:conic-gradient(from var(--agp-from,315deg),var(--o-accent) 0turn,var(--o-accent2) calc(var(--agp-p) * 1turn - .02turn),#fff calc(var(--agp-p) * 1turn),var(--o-track) calc(var(--agp-p) * 1turn + .003turn),var(--o-track) 1turn);
-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude;filter:drop-shadow(0 0 4px color-mix(in srgb,var(--o-accent) 55%,transparent))}
.agp-opt-light .agp-opt-ring{background:conic-gradient(from var(--agp-from,315deg),var(--o-accent) 0turn,var(--o-accent2) calc(var(--agp-p) * 1turn - .02turn),var(--o-accent) calc(var(--agp-p) * 1turn),var(--o-track) calc(var(--agp-p) * 1turn + .003turn),var(--o-track) 1turn)}
.agp-opt-fill{position:absolute;inset:0;border-radius:inherit;overflow:hidden}
.agp-opt-water{position:absolute;left:0;top:0;bottom:0;width:calc(var(--agp-p) * 100%);background:linear-gradient(90deg,color-mix(in srgb,var(--o-accent) 12%,transparent),color-mix(in srgb,var(--o-accent2) 30%,transparent))}
.agp-opt-light .agp-opt-water{background:linear-gradient(90deg,color-mix(in srgb,var(--o-accent) 14%,transparent),color-mix(in srgb,var(--o-accent2) 36%,transparent))}
.agp-opt-water::after{content:"";position:absolute;right:-10px;top:-20%;width:20px;height:140%;border-radius:50%;background:radial-gradient(closest-side,color-mix(in srgb,var(--o-accent) 45%,transparent),transparent);animation:agp-opt-wave 1.6s ease-in-out infinite}
.agp-opt-fill::after{content:"";position:absolute;inset:0;border-radius:inherit;box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--o-accent) 45%,transparent)}
@keyframes agp-opt-wave{0%,100%{transform:translateY(-6%) scaleX(.8);opacity:.7}50%{transform:translateY(6%) scaleX(1.1);opacity:1}}
.agp-opt-edge{position:absolute;inset:-1px;border-radius:inherit;box-shadow:0 0 0 1px color-mix(in srgb,var(--o-accent) 50%,transparent),0 0 12px color-mix(in srgb,var(--o-accent) 22%,transparent)}
.agp-opt-topline{position:absolute;left:12px;right:12px;top:-1px;height:2px;border-radius:1px;background:var(--o-track);overflow:hidden}
.agp-opt-topline .agp-opt-trackfill{top:0}
.agp-opt-cap.agp-opt-has-strip{flex-direction:column;align-items:stretch;gap:2px}
.agp-opt-caprow{display:flex;align-items:center;gap:8px}
.agp-opt-strip{position:relative;height:32px;min-width:min(380px,calc(100vw - 60px));margin:4px 14px 0}
.agp-opt-track{position:absolute;left:0;right:0;top:7px;height:2px;border-radius:1px;background:var(--o-track)}
.agp-opt-trackfill{position:absolute;left:0;top:7px;height:2px;border-radius:1px;width:calc(var(--agp-p) * 100%);background:linear-gradient(90deg,var(--o-accent),var(--o-accent2))}
.agp-opt-node{position:absolute;top:0;transform:translateX(-50%);display:flex;flex-direction:column;align-items:center;gap:1px}
.agp-opt-dot{width:16px;height:16px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:var(--o-bg);border:2px solid var(--o-track);color:#fff}
.agp-opt-node[data-s="done"] .agp-opt-dot{background:var(--o-accent);border-color:var(--o-accent)}
.agp-opt-node[data-s="on"] .agp-opt-dot{border-color:var(--o-accent);box-shadow:0 0 0 0 color-mix(in srgb,var(--o-accent) 60%,transparent);animation:agp-opt-pulse 1.4s ease-out infinite}
.agp-opt-node .agp-opt-lab{font-size:10px;color:var(--o-fg3);white-space:nowrap}
.agp-opt-node[data-s="on"] .agp-opt-lab{color:var(--o-fg)}
.agp-opt-ticks{position:absolute;top:11px;display:flex;gap:2px}
.agp-opt-tick{width:6px;height:3px;border-radius:1px;background:var(--o-track)}
.agp-opt-tick[data-s="done"]{background:var(--o-accent)}
.agp-opt-tick[data-s="on"]{background:var(--o-accent2);animation:agp-opt-blink 1s ease-in-out infinite}
@keyframes agp-opt-pulse{0%{box-shadow:0 0 0 0 color-mix(in srgb,var(--o-accent) 55%,transparent)}100%{box-shadow:0 0 0 7px transparent}}
@keyframes agp-opt-blink{50%{opacity:.35}}
.agp-opt-cap{position:fixed;z-index:2147483000;display:flex;align-items:center;gap:8px;max-width:min(640px,90vw);padding:5px 10px;border-radius:8px;background:var(--o-bg);border:1px solid var(--o-line);box-shadow:var(--o-shadow);white-space:nowrap;pointer-events:auto}
.agp-opt-cap .agp-opt-num{color:var(--o-accent);font-weight:600}
.agp-opt-cap .agp-opt-meta{color:var(--o-fg3);overflow:hidden;text-overflow:ellipsis}
.agp-opt-cap .agp-opt-txt,.agp-opt-cap .agp-opt-meta{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.agp-opt-cap .agp-opt-meta{flex-shrink:100}
.agp-opt-cap .agp-opt-time{color:var(--o-fg3);font-variant-numeric:tabular-nums}
.agp-opt-cap .agp-opt-link{appearance:none;border:0;padding:0 2px;background:transparent;color:var(--o-fg2);cursor:pointer;text-decoration:underline}
.agp-opt-cap .agp-opt-undo{appearance:none;border:0;padding:0 2px;background:transparent;color:var(--o-crit);font-weight:700;cursor:pointer;text-decoration:underline}
.agp-opt-cap[data-tone="err"]{border-color:color-mix(in srgb,var(--o-crit) 55%,transparent)}
.agp-opt-cap[data-tone]{white-space:normal}
.agp-opt-cap[data-tone] .agp-opt-txt{overflow:visible}
.agp-opt-cap[data-tone="err"] .agp-opt-txt{color:var(--o-crit)}
.agp-opt-cap .agp-opt-count{position:absolute;left:8px;right:8px;bottom:2px;height:2px;border-radius:1px;background:var(--o-crit);transform-origin:left;transform:scaleX(1)}
.agp-opt-cap .agp-opt-count.agp-opt-go{transform:scaleX(0);transition:transform ${UNDO_MS}ms linear}
.agp-opt-spin{width:8px;height:8px;border-radius:50%;background:var(--o-accent);animation:agp-opt-blink 1.1s ease-in-out infinite}
.agp-opt-ovl.agp-opt-fade{opacity:0;transition:opacity .6s ease}
.agp-opt-k-matrix{--k1:#22ff7a;--k2:#d4ffe4}
.agp-opt-light.agp-opt-k-matrix{--k1:#0b8a3c;--k2:#04451d}
.agp-opt-k-cyber{--k1:#fcee0a;--k2:#00f0ff;--k3:#ff2a6d}
.agp-opt-light.agp-opt-k-cyber{--k1:#a88d00;--k2:#00839a;--k3:#d1004b}
.agp-opt-k-hud{--k1:#4dd8ff;--k2:#c4f3ff}
.agp-opt-light.agp-opt-k-hud{--k1:#0077b6;--k2:#023e8a}
.agp-opt-k-stars{--k1:#cfe8ff;--k2:#a78bfa}
.agp-opt-light.agp-opt-k-stars{--k1:#3b4cca;--k2:#7b2cbf}
.agp-opt-k-term{--k1:#3fdc7a;--k2:#9fffb0}
.agp-opt-mono{font-family:var(--font-mono,ui-monospace,"Cascadia Mono",Consolas,monospace)}
.agp-opt-cv{position:absolute;inset:0;width:100%;height:100%;border-radius:inherit;pointer-events:none}
.agp-opt-glow{position:absolute;inset:-1px;border-radius:inherit;box-shadow:0 0 0 1px color-mix(in srgb,var(--k1) 50%,transparent),0 0 14px color-mix(in srgb,var(--k1) 22%,transparent)}
.agp-opt-pbar{position:absolute;left:10px;right:10px;bottom:-1px;height:2px;border-radius:1px;overflow:hidden;background:color-mix(in srgb,var(--k1) 14%,transparent)}
.agp-opt-pbar>i{position:absolute;left:0;top:0;bottom:0;width:calc(var(--agp-p) * 100%);background:var(--k1);box-shadow:0 0 8px var(--k1)}
.agp-opt-pct{counter-reset:agpp var(--agp-pi,0);color:var(--k1);font-weight:600;font-variant-numeric:tabular-nums;letter-spacing:.06em}
.agp-opt-pct::after{content:attr(data-label) " " counter(agpp) "%"}
.agp-opt-cap.agp-opt-k-matrix,.agp-opt-cap.agp-opt-k-hud{border-color:color-mix(in srgb,var(--k1) 45%,transparent)}
.agp-opt-cap.agp-opt-k-matrix .agp-opt-num,.agp-opt-cap.agp-opt-k-hud .agp-opt-num,.agp-opt-cap.agp-opt-k-cyber .agp-opt-num{color:var(--k1)}
.agp-opt-cap.agp-opt-k-matrix .agp-opt-spin,.agp-opt-cap.agp-opt-k-hud .agp-opt-spin,.agp-opt-cap.agp-opt-k-cyber .agp-opt-spin{background:var(--k1)}
.agp-opt-cy-svg{position:absolute;left:-4px;top:-4px;overflow:visible}
.agp-opt-cy-svg polygon{fill:none;vector-effect:non-scaling-stroke}
.agp-opt-cy-base{stroke:var(--k2);stroke-width:1;opacity:.55}
.agp-opt-cy-hot{stroke:var(--k1);stroke-width:2;stroke-dasharray:var(--agp-len,1000) var(--agp-len,1000);stroke-dashoffset:calc(var(--agp-len,1000) * (1 - var(--agp-p)));filter:drop-shadow(0 0 3px var(--k1))}
.agp-opt-cy-scan{position:absolute;inset:0;border-radius:inherit;background:repeating-linear-gradient(0deg,color-mix(in srgb,var(--k2) 8%,transparent) 0 1px,transparent 1px 3px)}
.agp-opt-cy-bar{position:absolute;left:16px;right:16px;top:-4px;height:6px;display:flex;gap:3px}
.agp-opt-cy-seg{flex:1 1 0;position:relative;overflow:hidden;background:color-mix(in srgb,var(--k1) 18%,transparent);clip-path:polygon(3px 0,100% 0,calc(100% - 3px) 100%,0 100%)}
.agp-opt-cy-seg>i{position:absolute;left:0;top:0;bottom:0;width:calc(clamp(0,var(--agp-p) * var(--n) - var(--i),1) * 100%);background:repeating-linear-gradient(-45deg,var(--k1) 0 4px,color-mix(in srgb,var(--k1) 45%,#000) 4px 8px);background-size:11.31px 11.31px}
.agp-opt-cy-seg[data-on="1"]>i{animation:agp-opt-hazard .7s linear infinite}
@keyframes agp-opt-hazard{to{background-position:11.31px 0}}
.agp-opt-cap.agp-opt-k-cyber{border-radius:0;border:1px solid color-mix(in srgb,var(--k1) 70%,transparent);border-left:3px solid var(--k1);clip-path:polygon(9px 0,100% 0,100% calc(100% - 9px),calc(100% - 9px) 100%,0 100%,0 9px)}
.agp-opt-gl .agp-opt-cy-svg,.agp-opt-cap.agp-opt-k-cyber.agp-opt-gl{animation:agp-opt-glitch .34s steps(1,end)}
.agp-opt-cap.agp-opt-k-cyber.agp-opt-gl .agp-opt-txt{text-shadow:-2px 0 var(--k3),2px 0 var(--k2)}
@keyframes agp-opt-glitch{0%{transform:translate(-3px,1px) skewX(-8deg);clip-path:inset(10% 0 55% 0)}25%{transform:translate(3px,-1px) skewX(6deg);clip-path:inset(60% 0 8% 0)}50%{transform:translate(-2px,0);clip-path:inset(30% 0 30% 0)}75%{transform:translate(2px,1px)}100%{transform:none}}
.agp-opt-hd-grid{position:absolute;left:0;right:0;top:0;height:calc(var(--agp-p) * 100%);border-radius:inherit;overflow:hidden;
background:radial-gradient(circle,color-mix(in srgb,var(--k1) 50%,transparent) 1px,transparent 1.6px) 0 0/12px 10px,radial-gradient(circle,color-mix(in srgb,var(--k1) 50%,transparent) 1px,transparent 1.6px) 6px 5px/12px 10px,linear-gradient(180deg,transparent,color-mix(in srgb,var(--k1) 12%,transparent));
-webkit-mask:linear-gradient(180deg,rgba(0,0,0,.25),#000);mask:linear-gradient(180deg,rgba(0,0,0,.25),#000)}
.agp-opt-hd-line{position:absolute;left:-6px;right:-6px;top:calc(var(--agp-p) * 100%);height:2px;margin-top:-1px;background:linear-gradient(90deg,transparent,var(--k1) 8%,var(--k2) 50%,var(--k1) 92%,transparent);box-shadow:0 0 10px var(--k1)}
.agp-opt-hd-c{position:absolute;width:calc(14px + var(--agp-p) * (50% - 14px));height:calc(12px + var(--agp-p) * (50% - 12px));border:0 solid var(--k1);filter:drop-shadow(0 0 3px var(--k1))}
.agp-opt-hd-c.tl{left:-3px;top:-3px;border-left-width:2px;border-top-width:2px;border-top-left-radius:8px}
.agp-opt-hd-c.tr{right:-3px;top:-3px;border-right-width:2px;border-top-width:2px;border-top-right-radius:8px}
.agp-opt-hd-c.bl{left:-3px;bottom:-3px;border-left-width:2px;border-bottom-width:2px;border-bottom-left-radius:8px}
.agp-opt-hd-c.br{right:-3px;bottom:-3px;border-right-width:2px;border-bottom-width:2px;border-bottom-right-radius:8px}
.agp-opt-hd-ping{position:absolute;inset:-3px;border-radius:inherit;box-shadow:0 0 0 2px var(--k1);opacity:0}
.agp-opt-gl .agp-opt-hd-ping{animation:agp-opt-ping .5s ease-out}
@keyframes agp-opt-ping{0%{opacity:.9;transform:scale(1)}100%{opacity:0;transform:scale(1.03)}}
.agp-opt-cap.agp-opt-k-term{display:block;width:min(470px,90vw);padding:6px 10px 7px;border-radius:6px;background:#0b0f0c;border-color:#1f3a28;color:#9fffb0;font-size:11px;line-height:1.6;white-space:pre}
.agp-opt-tl{display:flex;gap:8px;align-items:baseline;overflow:hidden;text-overflow:ellipsis}
.agp-opt-tl .agp-opt-grow{flex:1 1 auto}
.agp-opt-tl>span{flex:0 0 auto}
.agp-opt-tl>.agp-opt-tdesc{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis}
.agp-opt-tdim{color:#4f7a59}
.agp-opt-tok{color:#3fdc7a;font-weight:600}
.agp-opt-tbar{color:#3fdc7a}
.agp-opt-tcur{display:inline-block;width:7px;height:12px;margin-left:2px;background:#9fffb0;vertical-align:-2px;animation:agp-opt-caret 1s steps(1,end) infinite}
@keyframes agp-opt-caret{50%{opacity:0}}
.agp-opt-cap.agp-opt-k-term .agp-opt-link{color:#4f7a59}
.agp-opt-cap.agp-opt-k-term .agp-opt-pct{color:#9fffb0}
/* 第 3 条：礼物入口——关闭按钮旁，当天没打开过时每 6 秒轻摇一次 + 小红点；暖金色与当前主题的强调色区分开 */
.agp-opt-gift{position:relative;color:#e5c07b}
.agp-opt-gift:hover:not(:disabled){color:#f0d08f}
.agp-opt-light .agp-opt-gift{color:#a86b00}
.agp-opt-light .agp-opt-gift:hover:not(:disabled){color:#8a5800}
.agp-opt-gift[data-wiggle="1"] .agp-opt-ic{transform-origin:50% 35%;animation:agp-opt-wiggle 6s ease-in-out infinite}
.agp-opt-gift[data-wiggle="1"]::after{content:"";position:absolute;top:4px;right:4px;width:6px;height:6px;border-radius:50%;background:var(--o-crit);box-shadow:0 0 0 2px var(--o-bg)}
@keyframes agp-opt-wiggle{0%,84%,100%{transform:rotate(0)}86%{transform:rotate(-14deg)}88%{transform:rotate(12deg)}90%{transform:rotate(-9deg)}92%{transform:rotate(6deg)}94%{transform:rotate(-3deg)}96%{transform:rotate(0)}}
.agp-opt-gcard{position:absolute;top:46px;right:10px;z-index:3;width:min(300px,calc(100% - 20px));display:flex;flex-direction:column;gap:8px;padding:12px;border:1px solid color-mix(in srgb,#e5c07b 38%,var(--o-line));border-radius:10px;background:linear-gradient(160deg,color-mix(in srgb,#e5c07b 13%,var(--o-bg)),var(--o-bg) 62%);box-shadow:var(--o-shadow)}
.agp-opt-gcard-h{display:flex;align-items:flex-start;gap:8px}
.agp-opt-gcard-h b{flex:1 1 auto;min-width:0;font-size:13px;line-height:1.45}
.agp-opt-gic{flex:0 0 auto;display:grid;place-items:center;width:26px;height:26px;border-radius:7px;background:color-mix(in srgb,#e5c07b 20%,transparent);color:#e5c07b}
.agp-opt-light .agp-opt-gic{color:#a86b00}
.agp-opt-gcard p{margin:0;color:var(--o-fg2);font-size:11.5px}
.agp-opt-gcard-a{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.agp-opt-gbtn{appearance:none;height:26px;padding:0 12px;border:0;border-radius:6px;background:#e5c07b;color:#1e2227;font-weight:600;cursor:pointer}
.agp-opt-gbtn:hover:not(:disabled){background:#f0d08f}
.agp-opt-light .agp-opt-gbtn{background:#a86b00;color:#fff}
.agp-opt-gbtn:disabled{background:var(--o-tile);color:var(--o-fg3);cursor:default}
.agp-opt-gcnt{flex:0 0 auto;color:var(--o-fg3);font-size:11px;font-variant-numeric:tabular-nums;line-height:24px}
.agp-opt-gcard-h .agp-opt-ib{flex:0 0 auto}
.agp-opt-gspin svg{animation:agp-opt-gspin .7s linear infinite}
@keyframes agp-opt-gspin{to{transform:rotate(360deg)}}
.agp-opt-gmedia{position:relative}
.agp-opt-ghit{appearance:none;display:block;width:100%;padding:0;border:0;background:none;cursor:pointer}
.agp-opt-ghit[hidden],.agp-opt-gtxt[hidden],.agp-opt-gbody[hidden]{display:none}
.agp-opt-gimg{display:grid;place-items:center;width:100%;aspect-ratio:2/1;border-radius:8px;overflow:hidden;background:var(--o-tile);color:color-mix(in srgb,#e5c07b 55%,var(--o-fg3))}
.agp-opt-gimg img{display:block;width:100%;height:100%;object-fit:cover}
.agp-opt-gimg[data-s="loading"]{background:linear-gradient(100deg,var(--o-tile) 40%,var(--o-hover) 50%,var(--o-tile) 60%) 0 0/200% 100%;animation:agp-opt-gshim 1.2s linear infinite}
@keyframes agp-opt-gshim{to{background-position:-200% 0}}
.agp-opt-gtxt{appearance:none;display:flex;align-items:center;gap:4px;width:100%;margin:0;padding:0;border:0;background:none;color:var(--o-fg);font:inherit;font-size:12.5px;font-weight:600;text-align:left;white-space:nowrap;cursor:pointer}
.agp-opt-gtxt span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.agp-opt-gtxt i{flex:0 0 auto;font-style:normal;color:var(--o-fg3)}
.agp-opt-gtxt:hover span{color:var(--o-accent);text-decoration:underline}
.agp-opt-gtxt.agp-opt-nolink{cursor:default}
.agp-opt-gtxt.agp-opt-nolink:hover span{color:inherit;text-decoration:none}
.agp-opt-gcar{display:flex;flex-direction:column;gap:6px}
/* 说明：最多三行，超出截断并显示省略号 */
.agp-opt-gbody{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;line-clamp:3;overflow:hidden;line-height:1.5;overflow-wrap:anywhere}
.agp-opt-gbody:empty{display:none}
.agp-opt-gbody.agp-opt-lk{cursor:pointer}
.agp-opt-gbody.agp-opt-lk:hover{color:var(--o-fg)}
.agp-opt-garr{position:absolute;top:50%;transform:translateY(-50%);display:grid;place-items:center;width:26px;height:26px;padding:0;border:0;border-radius:13px;background:rgba(0,0,0,.45);color:#fff;cursor:pointer;opacity:0;transition:opacity .15s}
.agp-opt-gmedia:hover .agp-opt-garr,.agp-opt-garr:focus-visible{opacity:1}
.agp-opt-garr.agp-opt-l{left:6px}.agp-opt-garr.agp-opt-r{right:6px}
.agp-opt-gdots{display:flex;justify-content:center;gap:6px}
.agp-opt-gdot{appearance:none;width:6px;height:6px;padding:0;border:0;border-radius:3px;background:color-mix(in srgb,var(--o-fg) 28%,transparent);cursor:pointer;transition:width .2s,background .2s}
.agp-opt-gdot[aria-current="true"]{width:16px;background:#e5c07b}
.agp-opt-light .agp-opt-gdot[aria-current="true"]{background:#a86b00}
.agp-opt-gin{animation:agp-opt-gfade .25s ease}
@keyframes agp-opt-gfade{from{opacity:.25}to{opacity:1}}
/* 第 1 条：失败时改用（有序列表：序号 · 模型 · 来源 · 上移 / 下移 / 移除） */
.agp-opt-fbl{display:flex;flex-direction:column;gap:4px;margin:0 0 0 82px;padding:0;list-style:none}
.agp-opt-fbi{display:flex;align-items:center;gap:6px;min-height:26px;padding:2px 3px 2px 8px;border-radius:6px;background:var(--o-tile)}
.agp-opt-fbi>b{flex:0 0 auto;width:12px;color:var(--o-fg3);font-weight:600;font-variant-numeric:tabular-nums}
.agp-opt-fbn{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-opt-fbi .agp-opt-chip{flex:0 0 auto;height:18px;font-size:10px}
.agp-opt-fbc{flex:0 0 auto;font-variant-numeric:tabular-nums}
/* 第 2 条：思考等级下的 models.dev 匹配信息 */
.agp-opt-meta2{margin:-2px 0 0 82px;font-size:11px;color:var(--o-fg3);overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-opt-wrap{white-space:normal}
@media (prefers-reduced-motion: reduce){.agp-opt-gin,.agp-opt-gspin svg,.agp-opt-gimg[data-s="loading"]{animation:none}.agp-opt-gdot{transition:none}}
@media (prefers-reduced-motion: reduce){.agp-opt-gift[data-wiggle="1"] .agp-opt-ic,.agp-opt-water::after,.agp-opt-node[data-s="on"] .agp-opt-dot,.agp-opt-tick[data-s="on"],.agp-opt-spin,.agp-opt-cy-seg[data-on="1"]>i,.agp-opt-gl .agp-opt-cy-svg,.agp-opt-cap.agp-opt-k-cyber.agp-opt-gl,.agp-opt-gl .agp-opt-hd-ping,.agp-opt-tcur{animation:none}.agp-opt-cap .agp-opt-count.agp-opt-go{transition:none}}
`;

  function ensureStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const st = document.createElement("style");
    st.id = STYLE_ID;
    st.textContent = STYLE_TEXT;
    (document.head || document.documentElement).append(st);
  }

  // ============================================================
  // 数据桥
  // ============================================================

  /** @param {any[]} list */
  function setBridges(list) {
    state.bridges = (Array.isArray(list) ? list : [])
      .filter((b) => b && Number.isInteger(b.port) && b.port > 0 && b.port < 65536 && typeof b.token === "string" && /^[0-9a-f]{16,128}$/.test(b.token))
      .map((b) => ({ port: b.port, token: b.token }));
    state.bridgeIdx = 0;
    if (!state.destroyed) { void loadConfig(); queueScan(); }
  }

  /**
   * 依次尝试各个数据桥（上次成功的优先）；网络失败、401/403、或旧版插件不支持优化接口（404）时换下一个。
   * @param {string} path @param {any} [body] @param {AbortSignal} [signal]
   * @returns {Promise<Response>}
   */
  async function bridgeFetch(path, body, signal) {
    const n = state.bridges.length;
    if (!n) throw Object.assign(new Error("noBridge"), { code: "noBridge" });
    /** @type {any} */
    let last = null;
    for (let k = 0; k < n; k++) {
      const i = (state.bridgeIdx + k) % n;
      const b = state.bridges[i];
      try {
        const res = await fetch(`http://127.0.0.1:${b.port}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: body === undefined ? { "x-agp-token": b.token } : { "x-agp-token": b.token, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: "no-store",
          signal,
        });
        if (res.status === 401 || res.status === 403 || res.status === 404) { last = res; continue; }
        state.bridgeIdx = i;
        return res;
      } catch (e) {
        if (signal && signal.aborted) throw e;
        last = e;
      }
    }
    throw Object.assign(new Error("noBridge"), { code: "noBridge", cause: last });
  }

  /** JSON 接口：成功返回对象，业务失败抛 { code, detail } @param {string} path @param {any} [body] @param {AbortSignal} [signal] */
  async function api(path, body, signal) {
    const res = await bridgeFetch(path, body, signal);
    let j = null;
    try { j = await res.json(); } catch { /* 非 JSON */ }
    if (res.ok && j && j.ok) return j;
    const err = j && j.error && typeof j.error === "object" ? j.error : { code: res.status === 429 ? "busy" : "internal", detail: "" };
    throw Object.assign(new Error(err.code), { code: err.code, detail: err.detail || "" });
  }

  async function loadConfig() {
    try {
      const j = await api("/v1/optimizer/config");
      state.config = j.config;
    } catch { /* 数据桥未就绪：保持旧配置，下次再取 */ }
    queueScan();
    return state.config;
  }

  /** @param {any} patch */
  async function saveConfig(patch) {
    const j = await api("/v1/optimizer/config", { patch });
    state.config = j.config;
    return j.config;
  }

  // ============================================================
  // 宿主页面读取与写入（输入框、会话 ID、模型按钮）
  // ============================================================

  /** @param {any} el */
  const fiberOf = (el) => {
    if (!el) return null;
    const k = Object.keys(el).find((x) => x.startsWith("__reactFiber$"));
    return k ? el[k] : null;
  };

  /** 输入框所在窗格的会话 ID：向上找第一个带 cascadeId 属性的 React 组件；只有一个窗格时用地址栏兜底 @param {Element} footer */
  function sessionIdOf(footer) {
    let f = fiberOf(footer);
    for (let i = 0; f && i < 24; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && typeof p === "object" && Object.prototype.hasOwnProperty.call(p, "cascadeId")) {
        const v = typeof p.cascadeId === "string" ? p.cascadeId : "";
        if (ID_RE.test(v)) return v;
        break;
      }
    }
    if (document.querySelectorAll(".agy-composer-footer").length === 1) {
      const m = location.pathname.match(/^\/c\/([0-9a-zA-Z][0-9a-zA-Z_-]{5,80})\/?$/);
      if (m) return m[1];
    }
    return "";
  }

  /**
   * 输入框上方项目选择器当前选中项目的文件夹 URI（AgentInputBox 的 resourceManagementProps.availableResources）。
   * 新对话还没有会话记录时，宿主靠它确定项目路径；选的是“无项目”（isPseudoProjectSelected）时返回空数组。
   * @param {Element} footer
   */
  function composerRootsOf(footer) {
    let f = fiberOf(footer);
    for (let i = 0; f && i < 30; i++, f = f.return) {
      const p = f.memoizedProps;
      if (!p || typeof p !== "object" || !p.resourceManagementProps || typeof p.resourceManagementProps !== "object") continue;
      if (p.isPseudoProjectSelected === true) return [];
      const list = Array.isArray(p.resourceManagementProps.availableResources) ? p.resourceManagementProps.availableResources : [];
      return list.map((r) => (r && typeof r.uri === "string" ? r.uri : "")).filter((u) => /^file:\/\//i.test(u) && u.length <= 2048).slice(0, 8);
    }
    return [];
  }

  /** 输入框工具栏的左组（模型按钮所在的一组） @param {Element} footer */
  function footerLeft(footer) {
    const kids = Array.from(footer.children).filter((c) => !c.classList.contains("agp-slot"));
    return kids.length >= 2 ? kids[0] : null;
  }

  /** 当前所选模型的文字 @param {Element} footer */
  function modelLabelOf(footer) {
    const btn = footer.querySelector('[data-testid="model-selector-trigger"]');
    return btn ? String(btn.textContent || "").trim().slice(0, 120) : "";
  }

  /** 找到工具栏所属的输入框：向上找第一个同时包含可编辑区的祖先（即输入框卡片） @param {Element} footer */
  function editorOf(footer) {
    let el = footer.parentElement;
    for (let i = 0; el && i < 6; i++, el = el.parentElement) {
      const editor = el.querySelector('[data-lexical-editor="true"]') || el.querySelector('[contenteditable="true"]');
      if (editor) return { composer: /** @type {HTMLElement} */ (el), editor: /** @type {HTMLElement} */ (editor) };
    }
    return null;
  }

  /** 读取输入框文本：按块拼接（每个段落一行），块内的换行保留 @param {HTMLElement} editor */
  function readEditorText(editor) {
    const blocks = Array.from(editor.children);
    if (!blocks.length) return String(editor.innerText || "").replace(/\n$/, "");
    return blocks.map((b) => String(/** @type {HTMLElement} */ (b).innerText || "").replace(/\n$/, "")).join("\n");
  }

  /** 输入框里是否有 @ 引用等非纯文本内容（替换后会丢失） @param {HTMLElement} editor */
  const hasRichContent = (editor) => Boolean(editor.querySelector('[contenteditable="false"], [data-lexical-decorator="true"], img'));

  const normText = (s) => String(s || "").replace(/\s+/g, " ").trim();
  // 写入核对：去掉全部空白再比较——编辑器会把换行拆成段落 / 换行节点，空白差异不算写入失败（与 promptfmt 的 sameText 一致）
  const squash = (/** @type {string} */ s) => String(s || "").replace(/\s+/g, "");
  const sameText = (/** @type {string} */ a, /** @type {string} */ b) => squash(a) === squash(b);
  /** 插在了光标处而不是替换全部：去掉空白后恰为「写入前 + 目标」且包含目标 @param {string} now @param {string} before @param {string} text */
  const pastedAtCaret = (now, before, text) => {
    const [n, b, t] = [now, before, text].map(squash);
    return n.length === b.length + t.length && n.includes(t);
  };
  // 等编辑器提交更新：只用定时器，不能用 requestAnimationFrame——窗口不在前台时 Chromium 会暂停 rAF，写回会一直挂起（真机实测）
  const nextFrame = () => new Promise((r) => setTimeout(r, 60));
  const IS_MAC = /Mac|iPhone|iPad/.test(String(navigator.platform || ""));

  /**
   * 选中编辑器全部内容：先改 DOM 选区，再派发 Ctrl+A（macOS 为 ⌘A）让 Lexical 在 keydown 里执行自己的全选。
   * 修复第 4/5 条：点优化图标后焦点离开输入框，Lexical 内部选区仍停在失焦前的光标处；只改 DOM 选区时，写入会插在光标处
   * （输入框变成「原文 + 结果」→ 核对失败 → 下一种方式又插一次 → 最后报“无法写入”，新旧两版共存）。promptfmt 对 Lexical 实测同一现象。
   * 合成按键没有浏览器默认行为，编辑器不处理时无副作用。
   * @param {HTMLElement} editor
   */
  function selectAll(editor) {
    editor.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (!sel) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    const keys = { key: "a", code: "KeyA", keyCode: 65, which: 65, ctrlKey: !IS_MAC, metaKey: IS_MAC, bubbles: true, cancelable: true, composed: true };
    editor.dispatchEvent(new KeyboardEvent("keydown", keys));
    editor.dispatchEvent(new KeyboardEvent("keyup", keys));
    return true;
  }

  /** 当前选区是否完全落在编辑器内（写入事件作用于文档选区，不在编辑器里时可能写进别的输入框） @param {HTMLElement} editor */
  function selectionInside(editor) {
    const sel = window.getSelection();
    return Boolean(sel && sel.rangeCount && sel.anchorNode && sel.focusNode && editor.contains(sel.anchorNode) && editor.contains(sel.focusNode));
  }

  /**
   * 写入输入框：只走编辑器自身的输入事件，让 Lexical 更新状态并记入撤销栈。
   * 方式依次为：1) beforeinput + dataTransfer（Lexical insertRawText）；2) execCommand("insertText")；3) 粘贴事件（最后手段）。
   * 每种方式：全选 → 等编辑器同步选区 → 确认选区在编辑器内 → 写入 → 核对，按核对结果分支（借鉴 promptfmt writeText）：
   * - ok：与结果一致（忽略空白）→ 成功；
   * - noop：与写入前一样（没生效）→ 换下一种；
   * - caret：写入前 + 结果（插在了光标处）→ 下一种方式重新全选后整体替换（全选会把重复内容一起替换）；
   * - other：其它变化（期间被改动或宿主改写）→ 立即停止，不再叠加写入。
   * 旧实现每种方式失败后直接换下一种、不判断是否已部分写入，导致第 4/5 条的“报失败但新旧两版都在输入框里”。
   * @param {HTMLElement} editor @param {string} text
   * @returns {Promise<{ how: string, tries: { m: string, r: string, b: number, a: number }[] }>} how 为成功的方式（失败为空串）；tries 为每次尝试（回报宿主写进优化历史）
   */
  async function writeEditorText(editor, text) {
    const methods = [
      ["beforeinput", () => {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        editor.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", dataTransfer: dt, bubbles: true, cancelable: true, composed: true }));
      }],
      ["insertText", () => { document.execCommand("insertText", false, text); }],
      ["paste", () => {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }],
    ];
    /** @type {{ m: string, r: string, b: number, a: number }[]} */
    const tries = [];
    let before = readEditorText(editor);
    for (const [name, fn] of methods) {
      const m = /** @type {string} */ (name);
      if (!editor.isConnected || !selectAll(editor)) break;
      // 等编辑器通过 selectionchange / 自身的全选命令同步内部选区
      await nextFrame();
      if (!selectionInside(editor)) { tries.push({ m, r: "noSel", b: before.length, a: before.length }); break; }
      try { /** @type {() => void} */ (fn)(); } catch { /* 按核对结果决定下一步 */ }
      await nextFrame();
      const now = readEditorText(editor);
      const r = sameText(now, text) ? "ok" : sameText(now, before) ? "noop" : pastedAtCaret(now, before, text) ? "caret" : "other";
      tries.push({ m, r, b: before.length, a: now.length });
      if (r === "ok") return { how: m, tries };
      if (r === "other") break;
      before = now;
    }
    return { how: "", tries };
  }

  /** 撤销：先让编辑器执行自己的撤销（Ctrl+Z），文本没回到原文再直接写回原文 @param {HTMLElement} editor @param {string} original */
  async function undoEditor(editor, original) {
    editor.focus({ preventScroll: true });
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", keyCode: 90, ctrlKey: !IS_MAC, metaKey: IS_MAC, bubbles: true, cancelable: true }));
    await nextFrame();
    if (sameText(readEditorText(editor), original)) return true;
    return Boolean((await writeEditorText(editor, original)).how);
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; } catch {
      const ta = h("textarea", { style: { position: "fixed", opacity: "0", left: "-9999px" } });
      /** @type {HTMLTextAreaElement} */ (ta).value = text;
      document.body.append(ta);
      /** @type {HTMLTextAreaElement} */ (ta).select();
      let ok = false;
      try { ok = document.execCommand("copy"); } catch { /* ignore */ }
      ta.remove();
      return ok;
    }
  }

  // ============================================================
  // 图标插槽
  // ============================================================

  const defaultMode = () => (state.config && state.config.defaultMode === "deep" ? "deep" : "normal");
  const modeName = (m) => T(m === "deep" ? "modeDeep" : "modeNormal");

  /** @param {Element} footer */
  function makeSlot(footer) {
    const btn = h("button", { class: "agp-opt-btn", type: "button", "aria-label": T("modeNormal") }, svgIcon(ICON_SPARK, 16));
    const caret = h("button", { class: "agp-opt-caret", type: "button", "aria-haspopup": "menu", "aria-expanded": "false", "aria-label": T("menuSettings") }, svgIcon(ICON_CHEV, 14));
    const slot = h("span", { class: `agp-opt-scope agp-opt-slot${isLight() ? " agp-opt-light" : ""}` }, btn, caret);
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const pane = state.panes.get(footer);
      if (!pane) return;
      if (state.run && state.run.pane === pane) { cancelRun(); return; }
      void startRun(pane, defaultMode());
    });
    const openFromEvent = (/** @type {Event} */ e) => {
      e.preventDefault();
      e.stopPropagation();
      const pane = state.panes.get(footer);
      if (pane) toggleMenu(pane);
    };
    caret.addEventListener("click", openFromEvent);
    btn.addEventListener("contextmenu", openFromEvent);
    return slot;
  }

  /** 每次扫描确认图标在模型按钮之后（中间只允许夹着摘要插槽），已在正确位置时不移动，避免反复触发 DOM 变更 @param {{ footer: Element, slot: HTMLElement }} pane */
  function placeSlot(pane) {
    const left = footerLeft(pane.footer);
    if (!left) return;
    let anchor = left.querySelector('[data-testid="model-selector-trigger"]');
    while (anchor && anchor.parentElement !== left) anchor = anchor.parentElement;
    if (anchor) {
      let n = anchor.nextElementSibling;
      while (n && n !== pane.slot && n.classList.contains("agp-slot")) n = n.nextElementSibling;
      if (n !== pane.slot) anchor.after(pane.slot);
    } else if (pane.slot.parentElement !== left) {
      left.append(pane.slot);
    }
  }

  /** @param {{ footer: Element, slot: HTMLElement }} pane */
  function renderSlot(pane) {
    const busy = Boolean(state.run && state.run.pane === pane);
    pane.slot.hidden = Boolean(state.config && state.config.enabled === false);
    pane.slot.dataset.busy = busy ? "1" : "0";
    pane.slot.classList.toggle("agp-opt-light", isLight());
    const btn = pane.slot.firstElementChild;
    const title = busy ? T("iconBusy") : T("iconTitle", { mode: modeName(defaultMode()), key: IS_MAC ? "⌘⌥O" : "Ctrl+Alt+O" });
    if (btn && btn.getAttribute("title") !== title) { btn.setAttribute("title", title); btn.setAttribute("aria-label", title); }
    const want = busy ? ICON_STOP : ICON_SPARK;
    const path = btn && btn.querySelector("path");
    if (path && path.getAttribute("d") !== want) path.setAttribute("d", want);
  }

  let scanQueued = false;
  function queueScan() {
    if (scanQueued || state.destroyed) return;
    scanQueued = true;
    requestAnimationFrame(() => { scanQueued = false; scan(); });
  }

  function scan() {
    if (state.destroyed || !document.body) return;
    ensureStyle();
    const footers = Array.from(document.querySelectorAll(".agy-composer-footer"));
    for (const [f, pane] of Array.from(state.panes.entries())) {
      if (!f.isConnected || !footers.includes(f)) {
        if (state.run && state.run.pane === pane) cancelRun();
        pane.slot.remove();
        state.panes.delete(f);
      }
    }
    for (const f of footers) {
      let pane = state.panes.get(f);
      if (!pane) { pane = { footer: f, slot: makeSlot(f) }; state.panes.set(f, pane); }
      placeSlot(pane);
      renderSlot(pane);
    }
    // 新对话发送后会出现会话 ID：顺带检查等待归属的运行
    checkLinks();
  }

  // ============================================================
  // 弹出层通用：锚定在元素上方（输入框在页面底部，向上展开）
  // ============================================================

  /** @param {HTMLElement} el @param {Element} anchor @param {number} width */
  function placeAbove(el, anchor, width) {
    const r = anchor.getBoundingClientRect();
    const w = Math.min(width, window.innerWidth - 16);
    el.style.width = `${w}px`;
    el.style.left = `${Math.max(8, Math.min(r.left - 8, window.innerWidth - w - 8))}px`;
    el.style.bottom = `${Math.max(8, window.innerHeight - r.top + 6)}px`;
    el.style.maxHeight = `${Math.max(160, Math.min(window.innerHeight * 0.75, r.top - 16))}px`;
  }

  function closeMenu() {
    if (!state.menu) return;
    state.menu.remove();
    state.menu = null;
    for (const p of state.panes.values()) p.slot.querySelector(".agp-opt-caret")?.setAttribute("aria-expanded", "false");
  }

  /** @param {{ footer: Element, slot: HTMLElement }} pane */
  function toggleMenu(pane) {
    if (state.menu) { closeMenu(); return; }
    closeSettings();
    const def = defaultMode();
    const rounds = state.config ? state.config.deepMaxRounds : 5;
    const item = (/** @type {string} */ mode, /** @type {string} */ sub) => h("button", {
      class: "agp-opt-mi", type: "button", role: "menuitem",
      onclick: () => { closeMenu(); void startRun(pane, mode); },
    }, h("span", { class: "agp-opt-ck" }, def === mode ? svgIcon(ICON_CHECK, 14) : null), modeName(mode), h("span", { class: "agp-opt-sub", text: sub }));
    const menu = h("div", { class: `agp-opt-scope agp-opt-pop agp-opt-menu${isLight() ? " agp-opt-light" : ""}`, role: "menu" },
      item("normal", def === "normal" ? T("isDefault") : ""),
      item("deep", T("deepRounds", { n: rounds })),
      h("div", { class: "agp-opt-sep" }),
      h("button", { class: "agp-opt-mi", type: "button", role: "menuitem", onclick: () => { closeMenu(); openSettings(pane); } }, h("span", { class: "agp-opt-ck" }), T("menuSettings")),
      // 直接打开「历史优化」页签
      h("button", { class: "agp-opt-mi", type: "button", role: "menuitem", onclick: () => { closeMenu(); openSettings(pane, "history"); } }, h("span", { class: "agp-opt-ck" }), T("menuHistory")));
    document.body.append(menu);
    placeAbove(menu, pane.slot, 240);
    state.menu = menu;
    pane.slot.querySelector(".agp-opt-caret")?.setAttribute("aria-expanded", "true");
    /** @type {HTMLElement | null} */ (menu.querySelector("button"))?.focus();
  }

  // ============================================================
  // 设置与历史弹层（方案 A：输入框上方的弹层，「设置 / 历史优化」两个页签；历史页带搜索、筛选与 ↑↓ / Enter / Esc 键盘操作）
  // ============================================================

  const PANEL_W = 440;
  const PANEL_H = 600;
  /** Material Symbols 路径（Apache-2.0），viewBox 0 -960 960 960 */
  const ICON_CLOSE = "m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z";
  const ICON_REFRESH = "M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z";
  const ICON_PLAY = "M320-200v-560l440 280-440 280Z";
  const ICON_FOLDER = "M160-160q-33 0-56.5-23.5T80-240v-480q0-33 23.5-56.5T160-800h240l80 80h320q33 0 56.5 23.5T880-640v400q0 33-23.5 56.5T800-160H160Zm0-80h640v-400H447l-80-80H160v480Zm0 0v-480 480Z";
  const ICON_LEFT = "M560-240 320-480l240-240 56 56-184 184 184 184-56 56Z";
  const ICON_RIGHT = "M504-480 320-664l56-56 240 240-240 240-56-56 184-184Z";
  const ICON_COPY = "M360-240q-33 0-56.5-23.5T280-320v-480q0-33 23.5-56.5T360-880h360q33 0 56.5 23.5T800-800v480q0 33-23.5 56.5T720-240H360Zm0-80h360v-480H360v480ZM200-80q-33 0-56.5-23.5T120-160v-560h80v560h440v80H200Zm160-240v-480 480Z";
  /** 上移（Material Symbols keyboard_arrow_up）与礼物（Material Symbols redeem），与上面同一套路径图标 */
  const ICON_UP = "M480-528 296-344l-56-56 240-240 240 240-56 56-184-184Z";
  const ICON_GIFT = "M160-280v80h640v-80H160Zm0-440h88q-5-9-6.5-19t-1.5-21q0-50 35-85t85-35q30 0 55.5 15.5T460-826l20 26 20-26q18-24 44-39t56-15q50 0 85 35t35 85q0 11-1.5 21t-6.5 19h88q33 0 56.5 23.5T880-640v440q0 33-23.5 56.5T800-120H160q-33 0-56.5-23.5T80-200v-440q0-33 23.5-56.5T160-720Zm0 120v200h640v-200H596l84 114-64 46-136-184-136 184-64-46 82-114H160Zm200-120q17 0 28.5-11.5T400-760q0-17-11.5-28.5T360-800q-17 0-28.5 11.5T320-760q0 17 11.5 28.5T360-720Zm240 0q17 0 28.5-11.5T640-760q0-17-11.5-28.5T600-800q-17 0-28.5 11.5T560-760q0 17 11.5 28.5T600-720Z";
  const ICON_SEARCH = "M784-120 532-372q-30 24-69 38t-83 14q-109 0-184.5-75.5T120-580q0-109 75.5-184.5T380-840q109 0 184.5 75.5T640-580q0 44-14 83t-38 69l252 252-56 56ZM380-400q75 0 127.5-52.5T560-580q0-75-52.5-127.5T380-760q-75 0-127.5 52.5T200-580q0 75 52.5 127.5T380-400Z";

  const secs = (/** @type {number} */ ms) => `${(Math.max(0, Number(ms) || 0) / 1000).toFixed(1)}s`;
  const fmtTok = (/** @type {number} */ v) => { const n = Math.max(0, Number(v) || 0); return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n); };
  /** 字数：千位分隔（进度浮条） @param {number} v */
  const fmtNum = (v) => Math.max(0, Math.round(Number(v) || 0)).toLocaleString("en-US");
  const fmtBytes = (/** @type {number} */ b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
  /** 列表里的时刻 HH:MM（本地时区） @param {string} iso */
  const clock = (iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleTimeString(lang === "zh" ? "zh-CN" : lang, { hour: "2-digit", minute: "2-digit", hour12: false }); };

  function closeDd() {
    if (state.dd) { state.dd.remove(); state.dd = null; }
  }

  function closeSettings() {
    if (!state.settings) return;
    closeDd();
    stopGiftTimer(state.settings);
    clearTimeout(state.settings.savedT);
    state.settings.el.remove();
    if (state.settings.ac) state.settings.ac.abort();
    state.settings = null;
  }

  const newHist = () => ({ days: /** @type {any[] | null} */ (null), dayIdx: 0, items: /** @type {any[]} */ ([]), files: /** @type {any[]} */ ([]), total: 0, next: /** @type {number | null} */ (null),
    loading: false, error: "", q: "", filter: "all", sel: -1, detail: /** @type {any} */ (null), detailRef: "", detailLoading: false, open: /** @type {Record<string, boolean>} */ ({}) });

  /** @param {{ footer: Element, slot: HTMLElement }} pane @param {"settings" | "history"} [tab] */
  function openSettings(pane, tab = "settings") {
    closeSettings();
    const el = h("div", { class: `agp-opt-scope agp-opt-pop agp-opt-set${isLight() ? " agp-opt-light" : ""}`, role: "dialog", "aria-label": T("title") });
    state.settings = {
      el, pane, tab, ac: new AbortController(), builtin: null, customModels: null, results: {}, busy: "", adv: false, probe: null, probeOpen: false, keyEdit: false, saved: null, savedT: 0, hist: newHist(),
      /** @type {any} 第三方模型在 models.dev 里的能力（第 2 条） */ minfo: null,
      /** @type {any} 礼物活动（第 3 条） */ promo: null, giftOpen: false, giftIdx: 0, giftImgs: new Map(), giftTimer: 0, giftBusy: false,
    };
    document.body.append(el);
    placePanel();
    renderSettings();
    void (async () => {
      await loadConfig();
      // 内置模型清单：内置来源要选模型；自定义来源也要用它来配置“失败时改用”的内置备用模型（第 1 条）
      if (state.settings && state.config) await loadBuiltinModels();
      renderSettings();
      if (state.settings && state.settings.tab === "history") void loadHistDays();
      void loadModelInfo();
      void loadPromo();
      // 已配置自定义接口时预取模型清单：“失败时改用”可选同一接口下的其它模型
      if (state.settings && state.config && state.config.custom.url && state.config.custom.hasKey && !state.settings.customModels) void fetchModels(true);
    })();
  }

  /**
   * 第 2 条：查当前第三方模型在 models.dev 里的思考档位 / 能否关闭 / 上下文。同一模型已查过时不重复（force 时静默刷新，不闪“查询中”）。
   * @param {boolean} [force]
   */
  async function loadModelInfo(force) {
    const s = state.settings;
    const c = state.config;
    if (!s || !c || c.source !== "custom" || !c.custom.model) return;
    const model = c.custom.model;
    if (!force && s.minfo && s.minfo.model === model) return;
    if (!s.minfo || s.minfo.model !== model) s.minfo = { model, loading: true };
    try {
      const j = await api("/v1/optimizer/model-info", { model }, s.ac.signal);
      if (state.settings === s && state.config && state.config.custom.model === model) s.minfo = { ...j.info, model, loading: false };
    } catch (e) {
      if (/** @type {any} */ (e).name === "AbortError") return;
      if (state.settings === s) s.minfo = { model, loading: false, failed: true };
    }
    if (state.settings === s) renderSettings();
  }

  /** 第 3 条：礼物活动内容（宿主拉在线 JSON，取不到用内置默认；旧宿主 404 时不显示入口） */
  /** @param {boolean} [force] 手动刷新：宿主跳过 5 分钟缓存并重新下载图片 */
  async function loadPromo(force) {
    const s = state.settings;
    if (!s) return;
    try {
      const j = await api(`/v1/optimizer/promo${force ? "?refresh=1" : ""}`, undefined, s.ac.signal);
      if (state.settings !== s) return;
      // hidden / 过期 / 关闭后不再显示入口；礼物数量变了时从第一个开始
      s.promo = j.promo && j.promo.enabled ? j.promo : null;
      if (!s.promo) stopGiftTimer(s);
      renderSettings();
    } catch { /* 没有活动或旧宿主：不显示入口 */ }
  }

  /** 固定高度（切换页签不跳动），不超过输入框上方的可用空间 */
  function placePanel() {
    const s = state.settings;
    if (!s) return;
    placeAbove(s.el, s.pane.slot, PANEL_W);
    const max = parseFloat(s.el.style.maxHeight) || PANEL_H;
    s.el.style.height = `${Math.min(PANEL_H, max)}px`;
  }

  /** @param {"settings" | "history"} k */
  function switchTab(k) {
    const s = state.settings;
    if (!s || s.tab === k) return;
    s.tab = k;
    closeDd();
    renderSettings();
    if (k === "history" && !s.hist.days && !s.hist.loading) void loadHistDays();
  }

  async function loadBuiltinModels() {
    const s = state.settings;
    if (!s) return;
    try {
      const j = await api("/v1/optimizer/models", { hubPort: hubPort(), source: "builtin" }, s.ac.signal);
      s.builtin = j.groups || [];
      s.results.models = null;
    } catch (e) {
      s.builtin = [];
      s.results.models = { tone: "err", text: errText(/** @type {any} */ (e).code) };
    }
  }

  /** 底栏的轻提示（已保存 / 已复制 / 错误），2.2 秒后消失 @param {"ok" | "err"} tone @param {string} text */
  function flash(tone, text) {
    const s = state.settings;
    if (!s) return;
    s.saved = { tone, text };
    clearTimeout(s.savedT);
    s.savedT = window.setTimeout(() => { if (state.settings === s) { s.saved = null; renderSettings(); } }, tone === "err" ? 6000 : 2200);
  }

  /** 设置项变更：立即保存，结果显示在底栏 @param {any} patch */
  async function savePatch(patch) {
    try {
      await saveConfig(patch);
      flash("ok", T("saved"));
    } catch (e) {
      const err = /** @type {any} */ (e);
      flash("err", `${errText(err.code)}${err.detail ? `（${err.detail}）` : ""}`);
    }
    renderSettings();
  }

  /** 按钮动作：执行期间禁用并显示进行中文字，结果写进对应结果行 @param {string} key @param {() => Promise<{ tone: string, text: string | Node }>} fn */
  async function action(key, fn) {
    const s = state.settings;
    if (!s || s.busy) return;
    s.busy = key;
    renderSettings();
    try { s.results[key] = await fn(); } catch (e) {
      const err = /** @type {any} */ (e);
      if (err && err.name === "AbortError") return;
      s.results[key] = { tone: "err", text: `${errText(err.code)}${err.detail ? `：${String(err.detail).slice(0, 160)}` : ""}` };
    } finally {
      if (state.settings === s) { s.busy = ""; renderSettings(); }
    }
  }

  const protoName = (p) => ({ chat: T("pChat"), anthropic: T("pAnthropic"), responses: T("pResponses"), builtin: T("srcBuiltin") }[p] || p);
  /** 根地址只显示路径部分（/v1），主机名在接口地址里已经有了 @param {string} root */
  const rootTail = (root) => String(root || "").replace(/^https?:\/\/[^/]+/, "") || "/";

  /** 标题下的状态：当前实际使用的模型、协议与延迟 */
  function statusOf() {
    const c = state.config;
    const s = state.settings;
    if (!c) return { tone: "off", text: T("loading") };
    const bad = s && s.results.strip && s.results.strip.tone === "err";
    if (c.source === "builtin") {
      let m = c.builtin.modelId || T("stAuto");
      for (const g of (s && s.builtin) || []) for (const l of g.levels) if (l.modelId === c.builtin.modelId) m = l.configLabel || `${g.name} (${l.label})`;
      return { tone: bad ? "err" : "ok", text: T("stBuiltin", { m }) };
    }
    const cu = c.custom;
    if (!cu.url || !cu.model || !cu.hasKey) return { tone: "off", text: T("stIncomplete") };
    const r = cu.resolved;
    return { tone: bad ? "err" : "ok", text: `${T("stCustom", { m: cu.model })}${r ? ` · ${protoName(r.protocol)} ${secs(r.latencyMs)}` : ""}` };
  }

  /** 状态条里的两个动作：测试连接 / 重新探测协议（结果都显示在状态条） @param {"test" | "probe"} kind */
  async function runStrip(kind) {
    const s = state.settings;
    if (!s || s.busy) return;
    s.busy = kind;
    renderSettings();
    try {
      if (kind === "probe") {
        const j = await api("/v1/optimizer/probe", {}, s.ac.signal);
        s.probe = j;
        s.probeOpen = !j.best;
        await loadConfig();
        s.results.strip = j.best ? { tone: "ok", text: T("probeBest", { p: protoName(j.best.protocol), ms: j.best.latencyMs }) } : { tone: "err", text: errText("network") };
      } else {
        const j = await api("/v1/optimizer/test", { hubPort: hubPort(), composerModelLabel: modelLabelOf(s.pane.footer) }, s.ac.signal);
        await loadConfig();
        s.results.strip = { tone: "ok", text: `${T("testOk", { ms: j.latencyMs, r: j.reply })} · ${j.model}` };
      }
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err && err.name === "AbortError") return;
      s.results.strip = { tone: "err", text: `${errText(err.code)}${err.detail ? `：${String(err.detail).slice(0, 160)}` : ""}` };
    } finally {
      if (state.settings === s) { s.busy = ""; renderSettings(); }
    }
  }

  /** 拉取自定义接口的模型清单；silent 为预取（打开设置时供“失败时改用”使用），不在模型行下显示结果 @param {boolean} [silent] */
  async function fetchModels(silent) {
    const s = state.settings;
    if (!s) return;
    try {
      const j = await api("/v1/optimizer/models", { source: "custom" }, s.ac.signal);
      s.customModels = j.models || [];
      if (!silent) s.results.fetch = { tone: "ok", text: T("modelsN", { n: s.customModels.length }) };
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err && err.name === "AbortError") return;
      if (!silent) s.results.fetch = { tone: "err", text: errText(err.code) };
    }
    renderSettings();
  }

  /**
   * 模型下拉：可搜索的列表 + 直接输入模型名（回车使用）；↑↓ 选择，Esc 关闭。还没拉取过列表时打开即自动拉取。
   * @param {HTMLElement} anchor
   */
  function openModelDd(anchor) {
    const s = state.settings;
    if (!s || !state.config) return;
    if (state.dd) { closeDd(); return; }
    const cur = state.config.custom.model;
    const input = /** @type {HTMLInputElement} */ (h("input", { class: "agp-opt-in", placeholder: T("modelSearch"), spellcheck: "false", autocomplete: "off" }));
    const ul = h("ul", { role: "listbox" });
    const dd = h("div", { class: `agp-opt-scope agp-opt-dd${isLight() ? " agp-opt-light" : ""}` }, input, ul);
    let active = -1;
    // 换模型后重新查 models.dev 能力（思考等级行随之更新）
    const pick = (/** @type {string} */ v) => { closeDd(); if (v && v !== cur) void savePatch({ custom: { model: v } }).then(() => loadModelInfo()); };
    const fill = () => {
      const q = input.value.trim().toLowerCase();
      const list = (s.customModels || []).filter((m) => !q || m.toLowerCase().includes(q)).slice(0, 300);
      ul.replaceChildren(...list.map((m, i) => h("li", { role: "option", "aria-selected": i === active ? "true" : "false", "data-cur": m === cur ? "1" : "0", onclick: () => pick(m), text: m })));
      const typed = input.value.trim();
      if (typed && !list.some((m) => m.toLowerCase() === typed.toLowerCase())) ul.append(h("li", { role: "option", onclick: () => pick(typed), text: T("modelUse", { m: typed }) }));
      if (!ul.children.length) ul.append(h("div", { class: "agp-opt-ddn", text: s.customModels ? T("noModels") : T("noModelsYet") }));
    };
    input.addEventListener("input", () => { active = -1; fill(); });
    input.addEventListener("keydown", (e) => {
      const items = Array.from(ul.querySelectorAll("li"));
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        active = Math.max(0, Math.min(items.length - 1, active + (e.key === "ArrowDown" ? 1 : -1)));
        items.forEach((li, i) => li.setAttribute("aria-selected", i === active ? "true" : "false"));
        if (items[active]) items[active].scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (active >= 0 && items[active]) items[active].click();
        else if (input.value.trim()) pick(input.value.trim());
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeDd();
        anchor.focus();
      }
    });
    fill();
    document.body.append(dd);
    const r = anchor.getBoundingClientRect();
    dd.style.left = `${Math.max(8, Math.min(r.left, innerWidth - Math.max(240, r.width) - 8))}px`;
    dd.style.width = `${Math.max(240, r.width)}px`;
    // 优先向下展开；下方空间不足时向上
    const below = innerHeight - r.bottom - 8;
    if (below >= 180) { dd.style.top = `${r.bottom + 4}px`; dd.style.maxHeight = `${Math.min(280, below)}px`; }
    else { dd.style.bottom = `${innerHeight - r.top + 4}px`; dd.style.maxHeight = `${Math.min(280, r.top - 8)}px`; }
    state.dd = dd;
    input.focus();
    if (!s.customModels && state.config.custom.url) void fetchModels().then(() => { if (state.dd === dd) fill(); });
  }

  function renderSettings() {
    const s = state.settings;
    if (!s) return;
    const cfg = state.config;
    const el = s.el;
    // 重绘会重建所有控件：记住焦点、未提交的文字、光标与滚动位置，重绘后放回去
    const active = /** @type {any} */ (document.activeElement && el.contains(document.activeElement) ? document.activeElement : null);
    const focusedId = active ? active.id : "";
    const pendingValue = active && active.tagName === "INPUT" ? active.value : null;
    const caret = active && active.tagName === "INPUT" && typeof active.selectionStart === "number" ? active.selectionStart : null;
    const oldScroll = el.querySelector(".agp-opt-sb");
    const scrollTop = oldScroll ? oldScroll.scrollTop : 0;
    const scrollKey = el.dataset.view || "";
    const st = statusOf();
    // 第 3 条：礼物入口（有活动时才显示）；当天没打开过时轻摇 + 小红点，打开过当天不再摇
    const promo = s.promo;
    const gift = promo ? h("button", {
      id: "agp-opt-gift", class: "agp-opt-ib agp-opt-gift", type: "button", title: T("giftTitle"), "aria-label": T("giftTitle"), "aria-haspopup": "dialog", "aria-expanded": s.giftOpen ? "true" : "false",
      "data-wiggle": !s.giftOpen && !giftSeen(promo.id) ? "1" : "0",
      onclick: () => toggleGift(s, !s.giftOpen),
    }, svgIcon(ICON_GIFT, 16)) : null;
    const head = h("header", { class: "agp-opt-sh" },
      h("span", { class: "agp-opt-shic", "aria-hidden": "true" }, svgIcon(ICON_SPARK, 16)),
      h("div", { class: "agp-opt-sht" }, h("b", { text: T("title") }), h("span", { class: "agp-opt-sub", title: st.text }, h("i", { class: "agp-opt-sdot", "data-s": st.tone }), h("span", { text: st.text }))),
      gift,
      h("button", { class: "agp-opt-ib", type: "button", title: `${T("close")} (Esc)`, "aria-label": T("close"), onclick: closeSettings }, svgIcon(ICON_CLOSE, 16)));
    const tabs = h("nav", { class: "agp-opt-tabs", role: "tablist" },
      ...[["settings", T("tabSettings")], ["history", T("tabHistory")]].map(([k, t]) => h("button", {
        type: "button", role: "tab", id: `agp-opt-tab-${k}`, "aria-selected": s.tab === k ? "true" : "false", onclick: () => switchTab(/** @type {any} */ (k)),
      }, t)));
    const view = !cfg ? { body: h("div", { class: "agp-opt-sb" }, h("div", { class: "agp-opt-empty", text: T("loading") })), foot: null, key: "loading" }
      : s.tab === "history" ? historyView(s) : settingsView(s, cfg);
    el.dataset.view = view.key;
    el.replaceChildren(...[head, tabs, h("div", { class: "agp-opt-main" }, view.body), view.foot, promo && s.giftOpen ? giftCard(s, promo) : null].filter(Boolean));
    // 同一视图重绘时保持滚动位置
    const sb = /** @type {HTMLElement | null} */ (el.querySelector(".agp-opt-sb"));
    if (sb && scrollKey === view.key) sb.scrollTop = scrollTop;
    // 模型下拉按按钮位置固定定位：用户滚动弹层后按钮移走了，收起下拉（恢复滚动位置触发的那次不算）
    if (sb) { const top0 = sb.scrollTop; sb.addEventListener("scroll", () => { if (state.dd && Math.abs(sb.scrollTop - top0) > 2) closeDd(); }, { passive: true }); }
    if (focusedId) {
      const again = /** @type {any} */ (el.querySelector(`#${focusedId}`));
      if (again) {
        if (pendingValue !== null && again.tagName === "INPUT") again.value = pendingValue;
        again.focus({ preventScroll: true });
        if (caret !== null && again.setSelectionRange && again.type !== "number") { try { again.setSelectionRange(caret, caret); } catch { /* ignore */ } }
      }
    }
  }

  // ---------- 礼物入口（第 3 条） ----------

  const GIFT_SEEN_KEY = "agp-opt-gift-seen";
  const todayKey = () => { const d = new Date(); return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; };
  /** 今天是否已打开过这一期活动（localStorage 不可用时按没看过处理） @param {string} id */
  function giftSeen(id) {
    try { return localStorage.getItem(GIFT_SEEN_KEY) === `${id}|${todayKey()}`; } catch { return false; }
  }
  /** @param {string} id */
  function markGiftSeen(id) {
    try { localStorage.setItem(GIFT_SEEN_KEY, `${id}|${todayKey()}`); } catch { /* 忽略 */ }
  }
  /**
   * 打开 / 收起活动卡片。重绘会重建控件，这里显式安排焦点（键盘可达）：打开后进卡片，收起后回到礼物按钮。
   * @param {any} s @param {boolean} open
   */
  function toggleGift(s, open) {
    s.giftOpen = open;
    if (open && s.promo) markGiftSeen(s.promo.id);
    if (!open) stopGiftTimer(s);
    renderSettings();
    /** @type {HTMLElement | null} */ (s.el.querySelector(open ? "#agp-opt-gift-x" : "#agp-opt-gift"))?.focus({ preventScroll: true });
  }

  /** 停掉礼物轮播的自动切换（重绘 / 收起卡片 / 关闭面板时） @param {any} s */
  function stopGiftTimer(s) {
    if (s && s.giftTimer) { clearInterval(s.giftTimer); s.giftTimer = 0; }
  }

  /** 手动刷新：跳过宿主的 5 分钟缓存，重新获取礼物列表与图片；进行中按钮转圈，连点无效 @param {any} s */
  async function refreshGift(s) {
    if (s.giftBusy) return;
    s.giftBusy = true;
    s.giftImgs = new Map();
    renderSettings();
    await loadPromo(true);
    if (state.settings !== s) return;
    s.giftBusy = false;
    renderSettings();
  }

  /**
   * 取第 i 个礼物的图片（宿主下载并校验后给 data URL）；取到后只更新卡片里对应的图片框，不重绘整个面板。
   * @param {any} s @param {number} i
   */
  function loadGiftImage(s, i) {
    if (!s.giftImgs) s.giftImgs = new Map();
    if (s.giftImgs.has(i)) return;
    s.giftImgs.set(i, "");
    api(`/v1/optimizer/promo/image?i=${i}`, undefined, s.ac.signal)
      .then((/** @type {any} */ j) => { s.giftImgs.set(i, typeof j.image === "string" && j.image.startsWith("data:image/") ? j.image : "err"); })
      .catch(() => { s.giftImgs.set(i, "err"); })
      .finally(() => {
        const box = state.settings === s ? s.el.querySelector(`.agp-opt-gimg[data-gi="${i}"]`) : null;
        if (box) paintGiftImage(s, /** @type {HTMLElement} */ (box), i);
      });
  }

  /** 图片框：加载中显示微光占位，失败显示礼物图标占位（文字仍可点击） @param {any} s @param {HTMLElement} box @param {number} i */
  function paintGiftImage(s, box, i) {
    const v = s.giftImgs && s.giftImgs.get(i);
    if (v && v !== "err") {
      box.dataset.s = "ok";
      box.replaceChildren(h("img", { src: v, alt: "", draggable: "false" }));
    } else {
      box.dataset.s = v === "err" ? "err" : "loading";
      box.replaceChildren(v === "err" ? svgIcon(ICON_GIFT, 28) : "");
      if (v === "err") box.setAttribute("title", T("giftImgFail"));
    }
  }

  /**
   * 活动卡片。有 slides 时是图文轮播（上方标题、中间图片 2:1、下方说明最多三行；圆点 / 箭头 / ←→ 切换；悬停或焦点在卡片内暂停；
   * 减少动态效果时不自动切换）；没有 slides 时是旧版文字卡片（标题 / 说明 / 领取按钮 / 邀请码）。
   * 链接都由宿主按序号打开，页面不接触地址。
   * @param {any} s @param {any} p
   */
  function giftCard(s, p) {
    const pick = (/** @type {any} */ m) => (m && (m[lang] || m.en || m.zh)) || "";
    const fill = (/** @type {string} */ t) => t.replace(/\{platform\}/g, p.platform || "—").replace(/\{package\}/g, p.package || "—");
    const slides = Array.isArray(p.slides) ? p.slides : [];
    const n = slides.length;
    const title = fill(pick(p.title)) || T(n ? "giftList" : "giftTitle");
    if (!(s.giftIdx >= 0 && s.giftIdx < n)) s.giftIdx = 0;
    const cnt = n > 1 ? h("span", { class: "agp-opt-gcnt", "aria-hidden": "true", text: `${s.giftIdx + 1} / ${n}` }) : null;
    const head = h("div", { class: "agp-opt-gcard-h" },
      h("span", { class: "agp-opt-gic", "aria-hidden": "true" }, svgIcon(ICON_GIFT, 18)),
      h("b", { text: title }),
      cnt,
      h("button", {
        id: "agp-opt-gift-r", class: `agp-opt-ib agp-opt-ib-sm${s.giftBusy ? " agp-opt-gspin" : ""}`, type: "button",
        title: T("giftRefresh"), "aria-label": T("giftRefresh"), "aria-busy": s.giftBusy ? "true" : "false", onclick: () => void refreshGift(s),
      }, svgIcon(ICON_REFRESH, 14)),
      h("button", { id: "agp-opt-gift-x", class: "agp-opt-ib agp-opt-ib-sm", type: "button", title: `${T("close")} (Esc)`, "aria-label": T("close"), onclick: () => toggleGift(s, false) }, svgIcon(ICON_CLOSE, 14)));
    if (n) return giftCarousel(s, title, head, cnt, slides, pick, p, fill);
    const body = fill(pick(p.body));
    return h("div", { class: "agp-opt-gcard", role: "dialog", "aria-label": title },
      head,
      body ? h("p", { text: body }) : null,
      h("div", { class: "agp-opt-gcard-a" },
        h("button", {
          id: "agp-opt-gift-go", class: "agp-opt-gbtn", type: "button", disabled: !p.url,
          onclick: async () => {
            try { await api("/v1/optimizer/promo/open", {}); } catch (e) { flash("err", errText(/** @type {any} */ (e).code)); renderSettings(); }
          },
        }, p.url ? (pick(p.button) || T("giftTitle")) : T("giftNoUrl")),
        p.code ? h("span", { class: "agp-opt-chip agp-opt-mono", text: p.code }) : null,
        p.code ? h("button", { class: "agp-opt-lnk", type: "button", onclick: async () => { await copyText(p.code); flash("ok", T("copied")); renderSettings(); } }, svgIcon(ICON_COPY, 13), T("giftCopy")) : null));
  }

  /**
   * 图文轮播（布局 A：上方标题、中间图片、下方说明）。切换只改 DOM 属性，不重绘面板；自动切换的定时器挂在 s 上，重绘 / 收起 / 关闭时停掉。
   * 标题取当前项的 text，说明取当前项的 body（缺省用顶层 body）；两者都先替换 {platform} / {package} 占位符。
   * @param {any} s @param {string} title @param {HTMLElement} head @param {HTMLElement | null} cnt
   * @param {any[]} slides @param {(m: any) => string} pick @param {any} p 整个活动内容 @param {(t: string) => string} fill 占位符替换
   */
  function giftCarousel(s, title, head, cnt, slides, pick, p, fill) {
    const n = slides.length;
    const open = (/** @type {number} */ i) => async () => {
      try { await api("/v1/optimizer/promo/open", { i }); } catch (e) { flash("err", errText(/** @type {any} */ (e).code)); renderSettings(); }
    };
    // 图片层与文字层各一组，按序号同步显隐；图片按钮不进 Tab 顺序（文字按钮已代表同一链接）
    const imgs = slides.map((sl, i) => {
      const box = h("div", { class: "agp-opt-gimg", "data-gi": String(i) });
      paintGiftImage(s, box, i);
      return h(sl.url ? "button" : "div", {
        class: "agp-opt-ghit", type: sl.url ? "button" : undefined, tabindex: sl.url ? "-1" : undefined, "aria-hidden": "true",
        hidden: i !== s.giftIdx, style: sl.url ? undefined : { cursor: "default" }, onclick: sl.url ? open(i) : undefined,
      }, box);
    });
    // 标题（当前项的 text）放在图片上方；说明（当前项的 body，缺省用顶层 body）放在图片下方，最多三行由 CSS 截断；点击都打开该项链接
    const texts = slides.map((sl, i) => {
      const t = fill(pick(sl.text)) || title;
      return h(sl.url ? "button" : "div", {
        class: `agp-opt-gtxt${sl.url ? "" : " agp-opt-nolink"}`, type: sl.url ? "button" : undefined, hidden: i !== s.giftIdx, onclick: sl.url ? open(i) : undefined,
      }, h("span", { text: t, title: t }), sl.url ? h("i", { "aria-hidden": "true", text: "›" }) : null);
    });
    const bodies = slides.map((sl, i) => {
      const b = fill(pick(sl.body) || pick(p.body));
      return h("p", { class: `agp-opt-gbody${sl.url ? " agp-opt-lk" : ""}`, text: b, title: b || undefined, hidden: i !== s.giftIdx, onclick: sl.url ? open(i) : undefined });
    });
    const dots = n > 1 ? slides.map((_, i) => h("button", {
      class: "agp-opt-gdot", type: "button", "aria-label": T("giftSlide", { i: i + 1, n }), "aria-current": i === s.giftIdx ? "true" : "false",
      onclick: () => go(i, true),
    })) : [];
    const media = h("div", { class: "agp-opt-gmedia" }, ...imgs,
      n > 1 ? h("button", { class: "agp-opt-garr agp-opt-l", type: "button", title: T("giftPrev"), "aria-label": T("giftPrev"), onclick: () => go(s.giftIdx - 1, true) }, svgIcon(ICON_LEFT, 16)) : null,
      n > 1 ? h("button", { class: "agp-opt-garr agp-opt-r", type: "button", title: T("giftNext"), "aria-label": T("giftNext"), onclick: () => go(s.giftIdx + 1, true) }, svgIcon(ICON_RIGHT, 16)) : null);
    const card = h("div", { class: "agp-opt-gcard", role: "dialog", "aria-label": title },
      head,
      h("section", { class: "agp-opt-gcar", role: "region", "aria-roledescription": "carousel", "aria-label": title }, ...texts, media, ...bodies),
      n > 1 ? h("div", { class: "agp-opt-gdots" }, ...dots) : null);
    /** @param {number} i @param {boolean} [byUser] 用户切换：重新计时 */
    function go(i, byUser) {
      const k = ((i % n) + n) % n;
      s.giftIdx = k;
      imgs.forEach((el, j) => { el.hidden = j !== k; el.classList.toggle("agp-opt-gin", j === k); });
      texts.forEach((el, j) => { el.hidden = j !== k; });
      bodies.forEach((el, j) => { el.hidden = j !== k; });
      dots.forEach((el, j) => el.setAttribute("aria-current", j === k ? "true" : "false"));
      if (cnt) cnt.textContent = `${k + 1} / ${n}`;
      loadGiftImage(s, k);
      if (n > 1) loadGiftImage(s, (k + 1) % n);
      if (byUser) startTimer();
    }
    // ←/→ 切换（焦点在卡片内时）
    card.addEventListener("keydown", (e) => {
      if (n < 2 || (e.key !== "ArrowLeft" && e.key !== "ArrowRight")) return;
      e.preventDefault();
      e.stopPropagation();
      go(s.giftIdx + (e.key === "ArrowLeft" ? -1 : 1), true);
    });
    // 自动切换：悬停、焦点在卡片内、页面不可见时暂停；减少动态效果时不自动切换
    function startTimer() {
      stopGiftTimer(s);
      if (n < 2 || reducedMotion()) return;
      const ms = Math.min(15, Math.max(3, Number(s.promo && s.promo.interval) || 5)) * 1000;
      s.giftTimer = setInterval(() => {
        if (!card.isConnected) { stopGiftTimer(s); return; }
        if (document.hidden || card.matches(":hover") || card.contains(document.activeElement)) return;
        go(s.giftIdx + 1);
      }, ms);
    }
    loadGiftImage(s, s.giftIdx);
    if (n > 1) loadGiftImage(s, (s.giftIdx + 1) % n);
    startTimer();
    return card;
  }

  // ---------- 第三方思考等级（第 2 条） ----------

  /**
   * 思考等级选项：能真正关闭（有开关，或档位里有 none）时第一个是“关闭”；有档位时逐档列出（none 并入“关闭”）；
   * 没有档位（只有开关 / 预算）时为 关闭 / 开启。
   * @param {any} mi model-info 返回 @returns {[string, string][]}
   */
  function thinkOptions(mi) {
    const all = Array.isArray(mi.effort) ? mi.effort : [];
    const effort = all.filter((/** @type {string} */ v) => v !== "none");
    const names = /** @type {Record<string, string>} */ ({ minimal: "Minimal", low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" });
    /** @type {[string, string][]} */
    const items = [];
    if (mi.toggle || all.includes("none") || !effort.length) items.push(["off", T("thLvOff")]);
    if (effort.length) for (const v of effort) items.push([v, names[v] || v]);
    else items.push(["on", T("thLvOn")]);
    return items;
  }

  /** 当前选中的档位：按宿主规划出的实际参数（默认为空时，有档位以 high 为主） @param {any} mi @param {string} effort */
  function thinkCurrent(mi, effort) {
    const p = mi.plan;
    if (!p) return effort === "off" ? "off" : "on";
    if (p.type === "toggle") return p.on ? "on" : "off";
    if (p.type === "effort") return p.value === "none" ? "off" : p.value;
    return "on";
  }

  // ---------- 设置页 ----------

  /** @param {any} s @param {any} cfg */
  function settingsView(s, cfg) {
    const nodes = [];
    // 追加时跳过空值：Element.append(null) 会插入文字 “null”（真机实测）
    const add = (/** @type {any[]} */ ...n) => nodes.push(...n.filter((x) => x !== null && x !== undefined && x !== false));
    const row = (/** @type {string} */ label, /** @type {any[]} */ ...ctrl) => h("div", { class: "agp-opt-row" }, h("label", { text: label }), h("div", { class: "agp-opt-f" }, ...ctrl));
    const select = (id, value, options, onchange) => h("select", { id, class: "agp-opt-sel", onchange: (e) => onchange(e.target.value) },
      ...options.map(([v, t]) => { const o = h("option", { value: v, text: t }); if (String(v) === String(value)) o.setAttribute("selected", ""); return o; }));
    const seg = (/** @type {[string, string][]} */ items, /** @type {string} */ cur, /** @type {(v: string) => void} */ onpick, full) => h("div", { class: `agp-opt-seg${full ? " agp-opt-full" : ""}`, role: "group" },
      ...items.map(([v, t]) => h("button", { type: "button", "aria-pressed": cur === v ? "true" : "false", onclick: () => { if (cur !== v) onpick(v); } }, t)));
    const ib = (icon, title, onclick, disabled) => h("button", { class: "agp-opt-ib", type: "button", title, "aria-label": title, disabled: Boolean(disabled), onclick }, svgIcon(icon, 16));
    const input = (id, value, ph, onchange, type, extra) => h("input", { id, class: "agp-opt-in", type: type || "text", value, placeholder: ph, spellcheck: "false", autocomplete: "off", onchange: (e) => onchange(e.target.value), ...(extra || {}) });
    const res = (key) => (s.results[key] ? h("div", { class: "agp-opt-res", "data-tone": s.results[key].tone }, s.results[key].text) : null);
    const custom = cfg.source === "custom";

    // —— 模型 ——
    add(h("div", { class: "agp-opt-sech", text: T("secModel") }));
    add(seg([["builtin", T("srcBuiltin")], ["custom", T("srcCustom")]], cfg.source, async (v) => {
      // 换来源后旧的测试 / 探测结果不再适用，状态条回到新来源的说明
      s.results.strip = null;
      s.probe = null;
      s.probeOpen = false;
      await savePatch({ source: v });
      if (v === "builtin" && !s.builtin) { await loadBuiltinModels(); renderSettings(); }
      if (v === "custom") void loadModelInfo();
    }, true));
    let stripText;
    let stripTone = "";
    const sr = s.results.strip;
    if (custom) {
      const cu = cfg.custom;
      const commitKey = () => {
        const k = /** @type {HTMLInputElement | null} */ (s.el.querySelector("#agp-opt-key"));
        const v = k ? k.value.trim() : "";
        if (v) { s.keyEdit = false; void savePatch({ custom: { apiKey: v } }); }
      };
      add(row(T("url"), input("agp-opt-url", cu.url, T("urlPh"), (v) => void savePatch({ custom: { url: v } }))));
      add(cu.hasKey && !s.keyEdit
        ? row(T("key"), h("span", { class: "agp-opt-chip", text: T("keySavedChip", { hint: cu.keyHint }) }),
          h("button", { class: "agp-opt-lnk", type: "button", onclick: () => { s.keyEdit = true; renderSettings(); /** @type {any} */ (s.el.querySelector("#agp-opt-key"))?.focus(); } }, T("keyChange")),
          h("button", { class: "agp-opt-lnk agp-opt-lnk2", type: "button", onclick: () => void savePatch({ custom: { apiKey: "" } }) }, T("clearKey")))
        : row(T("key"),
          // Key 只在回车或点“保存”时提交（不在失焦时自动保存，避免误存半截密钥）
          h("input", { id: "agp-opt-key", class: "agp-opt-in", type: "password", placeholder: T("keyPh"), spellcheck: "false", autocomplete: "off", onkeydown: (e) => { if (e.key === "Enter") { e.preventDefault(); commitKey(); } } }),
          h("button", { class: "agp-opt-act", type: "button", onclick: commitKey }, T("keySave")),
          cu.hasKey ? h("button", { class: "agp-opt-lnk agp-opt-lnk2", type: "button", onclick: () => { s.keyEdit = false; renderSettings(); } }, T("keyCancel")) : null));
      add(row(T("model"),
        h("button", { id: "agp-opt-model", class: "agp-opt-combo", type: "button", "aria-haspopup": "listbox", onclick: (e) => openModelDd(/** @type {HTMLElement} */ (e.currentTarget)) },
          h("span", { text: cu.model || T("modelPick"), "data-empty": cu.model ? "0" : "1" }), svgIcon(ICON_CHEV, 14)),
        ib(ICON_REFRESH, T("fetchModels"), () => void fetchModels(), !cu.url)), res("fetch"));
      // 第 2 条：思考等级——按 models.dev 的能力列出可选档位与“关闭”（默认以 High 为主）；未收录 / 非思考模型只给说明，不发送思考参数
      if (cu.model) {
        const mi = s.minfo && s.minfo.model === cu.model ? s.minfo : null;
        if (!mi || mi.loading) add(row(T("level"), h("span", { class: "agp-opt-aux", text: T("catLoading") })));
        else if (mi.failed || !mi.found) add(row(T("level"), h("span", { class: "agp-opt-aux", title: T("catNone"), text: T("catNone") })));
        else if (!mi.reasoning) add(row(T("level"), h("span", { class: "agp-opt-aux", text: T("catNoThink") })));
        else add(row(T("level"), seg(thinkOptions(mi), thinkCurrent(mi, cu.effort), (v) => void savePatch({ custom: { effort: v } }).then(() => loadModelInfo(true)))));
        if (mi && mi.found) {
          const meta = [T("catMatch", { id: mi.id, approx: mi.approx ? T("catApprox") : "" }), mi.context ? T("catCtx", { n: fmtTok(mi.context) }) : "", mi.reasoning ? T("catHint") : ""].filter(Boolean).join(" · ");
          add(h("div", { class: "agp-opt-meta2", title: meta, text: meta }));
        }
      }
      add(row(T("protocol"),
        select("agp-opt-proto", cu.protocol, [["auto", T("pAuto")], ["chat", T("pChat")], ["anthropic", T("pAnthropic")], ["responses", T("pResponses")]], (v) => void savePatch({ custom: { protocol: v } })),
        ib(ICON_REFRESH, T("probe"), () => void runStrip("probe"), Boolean(s.busy) || !cu.url || !cu.model)));
      const rv = cu.resolved;
      stripText = rv ? T("resolved2", { p: protoName(rv.protocol), root: rootTail(rv.root), s: secs(rv.latencyMs), th: rv.thinking ? T("thinkingYes") : T("thinkingNo") }) : T("probeNone");
    } else {
      const groups = s.builtin;
      if (!groups) add(h("div", { class: "agp-opt-res", text: T("loading") }));
      else if (!groups.length) add(res("models") || h("div", { class: "agp-opt-res", text: T("noModels") }));
      else {
        const cur = cfg.builtin.modelId;
        let gi = groups.findIndex((g) => g.levels.some((l) => l.modelId === cur));
        if (gi < 0) gi = 0;
        const g = groups[gi];
        const lv = g.levels.find((l) => l.modelId === cur) || g.levels[g.levels.length > 1 ? 1 : 0];
        add(row(T("model"), select("agp-opt-bm", g.id, groups.map((x) => [x.id, x.name]), (v) => {
          const ng = groups.find((x) => x.id === v);
          // 切换模型时尽量保持同名思考等级
          const nl = ng && (ng.levels.find((l) => l.id === (lv && lv.id)) || ng.levels[0]);
          if (nl) void savePatch({ builtin: { modelId: nl.modelId } });
        })));
        if (g.levels.length > 1 || g.levels[0].id) {
          add(row(T("level"), seg(g.levels.map((l) => [l.modelId, `${l.label || l.id}${l.disabled ? " ✕" : ""}`]), lv ? lv.modelId : "", (v) => void savePatch({ builtin: { modelId: v } })),
            lv && typeof lv.remaining === "number" ? h("span", { class: "agp-opt-aux", text: T("quota", { p: Math.round(lv.remaining * 100) }) }) : null));
        }
      }
      stripText = T("builtinHint");
    }
    if (s.busy === "test" || s.busy === "probe") stripText = T(s.busy === "test" ? "testing" : "probing");
    else if (sr) { stripText = sr.text; stripTone = sr.tone; }
    add(h("div", { class: "agp-opt-strip2", "data-tone": stripTone },
      h("span", { class: "agp-opt-stx", title: typeof stripText === "string" ? stripText : "", text: stripText }),
      custom && s.probe ? h("button", { class: "agp-opt-lnk", type: "button", onclick: () => { s.probeOpen = !s.probeOpen; renderSettings(); } }, s.probeOpen ? T("probeHide") : T("probeAll", { n: s.probe.results.length })) : null,
      h("button", { class: "agp-opt-act agp-opt-primary", type: "button", disabled: Boolean(s.busy), onclick: () => void runStrip("test") }, T("testConn"))));
    if (custom && s.probe && s.probeOpen) {
      add(h("div", { class: "agp-opt-box" }, h("pre", { class: "agp-opt-pre", text: s.probe.results.map((r) => {
        const best = s.probe.best && r.protocol === s.probe.best.protocol && r.root === s.probe.best.root;
        return `${r.ok ? "✓" : "✗"} ${protoName(r.protocol).padEnd(18)} ${rootTail(r.root).padEnd(5)} ${r.ok ? secs(r.latencyMs) : `${errText(r.code)}${r.detail ? ` ${r.detail.slice(0, 60)}` : ""}`}${best ? `  ← ${T("fastest")}` : ""}`;
      }).join("\n") })));
    }

    // —— 失败时改用（第 1 条：模型降级回退）——
    // 可选：全部内置模型（模型 × 思考等级）+ 同一自定义接口下拉到的模型；上限 = 内置模型数 + 第三方模型数；与主模型相同的项不出现
    const fb = Array.isArray(cfg.fallback) ? cfg.fallback : [];
    const builtinLevels = (s.builtin || []).flatMap((/** @type {any} */ g) => g.levels.map((/** @type {any} */ l) => ({ id: String(l.modelId), name: String(l.configLabel || `${g.name} (${l.label || l.id})`) })));
    const customNames = cfg.custom.url ? [...new Set([...(s.customModels || []), ...(cfg.custom.model ? [cfg.custom.model] : [])])] : [];
    const maxFb = Math.max(1, builtinLevels.length + customNames.length);
    const fbKey = (/** @type {any} */ f) => (f.source === "builtin" ? `b:${f.modelId}` : `c:${f.model}`);
    const fbName = (/** @type {any} */ f) => (f.source === "builtin" ? ((builtinLevels.find((x) => x.id === f.modelId) || { name: f.modelId }).name) : f.model);
    const usedFb = new Set([custom ? `c:${cfg.custom.model}` : `b:${cfg.builtin.modelId}`, ...fb.map(fbKey)]);
    const ibSm = (/** @type {string} */ icon, /** @type {string} */ title, /** @type {() => void} */ onclick, /** @type {boolean} */ disabled) =>
      h("button", { class: "agp-opt-ib agp-opt-ib-sm", type: "button", title, "aria-label": title, disabled: Boolean(disabled), onclick }, svgIcon(icon, 14));
    const moveFb = (/** @type {number} */ i, /** @type {number} */ d) => { const next = fb.slice(); const [x] = next.splice(i, 1); next.splice(i + d, 0, x); void savePatch({ fallback: next }); };
    const bOpts = builtinLevels.filter((x) => !usedFb.has(`b:${x.id}`));
    const cOpts = customNames.filter((m) => !usedFb.has(`c:${m}`));
    add(row(T("fbTitle"),
      h("select", {
        id: "agp-opt-fbadd", class: "agp-opt-sel", "aria-label": T("fbAdd"), disabled: fb.length >= maxFb || (!bOpts.length && !cOpts.length),
        onchange: (/** @type {any} */ e) => {
          const v = String(e.target.value || "");
          if (!v) return;
          const f = v.startsWith("b:") ? { source: "builtin", modelId: v.slice(2) } : { source: "custom", model: v.slice(2) };
          void savePatch({ fallback: [...fb, f] });
        },
      },
      h("option", { value: "", text: T("fbAdd") }),
      bOpts.length ? h("optgroup", { label: T("fbGBuiltin") }, ...bOpts.map((x) => h("option", { value: `b:${x.id}`, text: x.name }))) : null,
      cOpts.length ? h("optgroup", { label: T("fbGCustom") }, ...cOpts.map((m) => h("option", { value: `c:${m}`, text: m }))) : null),
      h("span", { class: "agp-opt-aux agp-opt-fbc", title: T("fbHint"), text: T("fbCount", { n: fb.length, max: maxFb }) })));
    add(fb.length
      ? h("ol", { class: "agp-opt-fbl", "aria-label": T("fbTitle") }, ...fb.map((/** @type {any} */ f, /** @type {number} */ i) => h("li", { class: "agp-opt-fbi" },
        h("b", { text: String(i + 1) }),
        h("span", { class: "agp-opt-fbn", title: fbName(f), text: fbName(f) }),
        h("span", { class: "agp-opt-chip", "data-k": f.source === "builtin" ? "" : "deep", text: f.source === "builtin" ? T("srcBuiltin") : T("srcCustom") }),
        ibSm(ICON_UP, T("fbUp"), () => moveFb(i, -1), i === 0),
        ibSm(ICON_CHEV, T("fbDown"), () => moveFb(i, 1), i === fb.length - 1),
        ibSm(ICON_CLOSE, T("fbRemove"), () => void savePatch({ fallback: fb.filter((/** @type {any} */ _x, /** @type {number} */ k) => k !== i) })))))
      : h("div", { class: "agp-opt-res", title: T("fbHint"), text: T("fbEmpty") }));

    // —— 优化 ——
    add(h("div", { class: "agp-opt-sech agp-opt-gap", text: T("secOpt") }));
    add(row(T("defMode"), seg([["normal", T("modeNormal")], ["deep", T("modeDeep")]], cfg.defaultMode, (v) => void savePatch({ defaultMode: v }))));
    const rounds = cfg.deepMaxRounds;
    add(row(T("rounds"),
      h("span", { class: "agp-opt-stepper" },
        h("button", { type: "button", "aria-label": "−", disabled: rounds <= 1, onclick: () => void savePatch({ deepMaxRounds: rounds - 1 }) }, "−"),
        h("span", { text: String(rounds) }),
        h("button", { type: "button", "aria-label": "+", disabled: rounds >= 10, onclick: () => void savePatch({ deepMaxRounds: rounds + 1 }) }, "+")),
      h("span", { class: "agp-opt-aux", text: T("roundsHint", { n: rounds }) })));
    // 动画：自动 / 随机 / 8 套具体风格；“预览”按当前选择在输入框上模拟一遍深层流程（不调用模型、不改输入）
    const animOpts = [["auto", T("aAuto")], ["random", T("aRandom")], ["ring", T("aRing")], ["steps", T("aSteps")], ["fill", T("aFill")],
      ["matrix", T("aMatrix")], ["cyber", T("aCyber")], ["hud", T("aHud")], ["stars", T("aStars")], ["term", T("aTerm")]];
    add(row(T("anim"), select("agp-opt-anim", cfg.animation, animOpts, (v) => void savePatch({ animation: v })),
      ib(ICON_PLAY, T("previewTitle"), () => void previewAnim(s.pane, cfg.animation), Boolean(state.run))));

    // —— 高级（默认折叠）：思考识别、超时、代理只对自定义接口有意义；优化历史两种来源都有 ——
    add(h("button", { class: "agp-opt-fold", type: "button", "aria-expanded": s.adv ? "true" : "false", onclick: () => { s.adv = !s.adv; renderSettings(); } },
      svgIcon(s.adv ? ICON_CHEV : ICON_RIGHT, 14), T("advanced"), h("span", { class: "agp-opt-aux", text: T(custom ? "advHintCustom" : "advHintBuiltin") })));
    if (s.adv) {
      if (custom) {
        const cu = cfg.custom;
        add(row(T("thinkingModel"), seg([["auto", T("thAuto")], ["on", T("thOn")], ["off", T("thOff")]], cu.thinking, (v) => void savePatch({ custom: { thinking: v } }))));
        add(row(T("timeout"), input("agp-opt-to", String(cu.timeoutSec), "120", (v) => { const n = Number(v); if (Number.isInteger(n)) void savePatch({ custom: { timeoutSec: n } }); }, "number", { style: { width: "84px", flex: "0 0 auto" }, min: "10", max: "600" }),
          h("span", { class: "agp-opt-aux", text: T("seconds") })));
        add(row(T("proxy"), select("agp-opt-px", cfg.proxy.mode, [["follow", T("pxFollow")], ["custom", T("pxCustom")], ["direct", T("pxDirect")]], (v) => void savePatch({ proxy: { mode: v } })),
          cfg.proxy.mode !== "direct" ? h("button", { class: "agp-opt-act", type: "button", disabled: Boolean(s.busy), onclick: () => void action("pxtest", async () => {
            const j = await api("/v1/optimizer/proxy-test", {}, s.ac.signal);
            if (j.code === "noProxy") return { tone: "err", text: errText("noProxy") };
            return { tone: j.ok ? "ok" : "err", text: j.ok ? `${T("pxOk", { ms: j.latencyMs })}${j.target ? ` → ${j.target}` : ""}` : String(j.message || errText("network")) };
          }) }, s.busy === "pxtest" ? T("testing") : T("pxTestShort")) : null));
        if (cfg.proxy.mode === "custom") add(row("", input("agp-opt-pxurl", cfg.proxy.url, T("pxPh"), (v) => void savePatch({ proxy: { url: v } }))));
        add(res("pxtest"));
      }
      const hi = cfg.history || { enabled: true, keepDays: 7 };
      add(row(T("histRecord"),
        h("button", { class: "agp-opt-switch", type: "button", role: "switch", "aria-checked": hi.enabled ? "true" : "false", "aria-label": T("histRecord"), onclick: () => void savePatch({ history: { enabled: !hi.enabled } }) }),
        h("span", { class: "agp-opt-aux", text: T("histKeep") }),
        // 保留天数只需窄下拉，不撑满整行（否则把“保留”挤成省略号）
        Object.assign(select("agp-opt-keep", hi.keepDays, [1, 3, 7, 14, 30].map((d) => [d, T("daysN", { n: d })]), (v) => void savePatch({ history: { keepDays: Number(v) } })), { className: "agp-opt-sel agp-opt-narrow" }),
        h("span", { class: "agp-opt-grow" }),
        ib(ICON_FOLDER, T("openDir"), () => void openHistDir(""))));
      add(h("div", { class: "agp-opt-res", text: T("histNote") }));
    }
    const body = h("div", { class: "agp-opt-sb" }, h("div", { class: "agp-opt-pad" }, ...nodes));
    return { body, foot: footer(h("span", { class: "agp-opt-g2", title: T("privacy"), text: `ⓘ ${T("privacy")}` })), key: "settings" };
  }

  /** 底栏：左侧说明 / 提示，右侧轻提示（已保存、已复制、错误） @param {Node} left */
  function footer(left) {
    const s = state.settings;
    const sv = s && s.saved;
    return h("footer", { class: "agp-opt-sf" }, left,
      sv ? h("span", { class: sv.tone === "err" ? "agp-opt-bad" : "agp-opt-good", title: sv.text, text: sv.tone === "err" ? sv.text : `✓ ${sv.text}` }) : null);
  }

  // ---------- 历史页 ----------

  async function loadHistDays() {
    const s = state.settings;
    if (!s) return;
    const H = s.hist;
    H.loading = true;
    H.error = "";
    renderSettings();
    try {
      const j = await api("/v1/optimizer/history/days", undefined, s.ac.signal);
      H.days = Array.isArray(j.days) ? j.days : [];
      H.dayIdx = 0;
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err && err.name === "AbortError") return;
      H.days = [];
      H.error = errText(err.code);
    }
    H.loading = false;
    if (state.settings === s && H.days && H.days.length) await loadHistPage(false);
    else renderSettings();
  }

  /** 读某天的一页（宿主按 50 MB 预算合并文件）；more = 追加下一页 @param {boolean} more */
  async function loadHistPage(more) {
    const s = state.settings;
    if (!s) return;
    const H = s.hist;
    const day = H.days && H.days[H.dayIdx];
    if (!day || (more && H.next === null)) return;
    H.loading = true;
    renderSettings();
    try {
      const j = await api(`/v1/optimizer/history/page?date=${day.date}&cursor=${more ? H.next : 0}`, undefined, s.ac.signal);
      const items = (more ? [...H.items, ...j.items] : j.items || []).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      Object.assign(H, { items, files: more ? [...H.files, ...(j.files || [])] : j.files || [], next: j.next, total: j.total, error: "" });
      if (!more) H.sel = -1;
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err && err.name === "AbortError") return;
      H.error = errText(err.code);
    }
    H.loading = false;
    renderSettings();
  }

  /** 当前筛选后的列表（搜索输入原文与模型名；筛选普通 / 深层 / 失败） @param {any} H */
  function histFiltered(H) {
    const q = H.q.trim().toLowerCase();
    return H.items.filter((r) => (H.filter === "all" || (H.filter === "fail" ? r.result !== "ok" : r.mode === H.filter))
      && (!q || `${r.input} ${r.model}`.toLowerCase().includes(q)));
  }

  /** @param {number} idx */
  async function openHistItem(idx) {
    const s = state.settings;
    if (!s) return;
    const H = s.hist;
    const it = histFiltered(H)[idx];
    if (!it) return;
    Object.assign(H, { sel: idx, detail: null, detailRef: it.ref, detailLoading: true, open: {} });
    renderSettings();
    try {
      const j = await api(`/v1/optimizer/history/item?ref=${encodeURIComponent(it.ref)}&id=${encodeURIComponent(it.id)}`, undefined, s.ac.signal);
      H.detail = j.item;
    } catch (e) {
      const err = /** @type {any} */ (e);
      if (err && err.name === "AbortError") return;
      H.detail = null;
      flash("err", errText(err.code));
    }
    H.detailLoading = false;
    renderSettings();
  }

  function closeHistItem() {
    const s = state.settings;
    if (!s) return;
    Object.assign(s.hist, { detail: null, detailLoading: false, detailRef: "" });
    renderSettings();
  }

  /** 在资源管理器里打开历史目录（指定记录时打开它所在的目录） @param {string} ref */
  async function openHistDir(ref) {
    try {
      await api("/v1/optimizer/history/open", { ref });
    } catch (e) {
      flash("err", errText(/** @type {any} */ (e).code));
      renderSettings();
    }
  }

  /** 日期显示：今天 / 昨天 / MM-DD @param {string} d YYYYMMDD */
  function dayLabel(d) {
    const key = (/** @type {Date} */ x) => `${x.getFullYear()}${String(x.getMonth() + 1).padStart(2, "0")}${String(x.getDate()).padStart(2, "0")}`;
    const now = new Date();
    const y = new Date(now.getTime() - 86400000);
    return d === key(now) ? T("today") : d === key(y) ? T("yesterday") : `${d.slice(4, 6)}-${d.slice(6)}`;
  }
  const srcName = (/** @type {string} */ src) => (src === "client" ? T("srcClient") : src === "ide" ? "IDE" : "—");
  const resultName = (/** @type {string} */ r) => T(r === "ok" ? "rOk" : r === "cancelled" ? "rCancelled" : "rError");

  /** @param {any} s */
  function historyView(s) {
    const H = s.hist;
    if (H.detail || H.detailLoading) {
      return { body: h("div", { class: "agp-opt-sb" }, H.detail ? detailView(H) : h("div", { class: "agp-opt-empty", text: T("loading") })),
        foot: footer(h("span", { class: "agp-opt-g2" }, h("span", { class: "agp-opt-kbd", text: "Esc" }), ` ${T("back")}`)), key: `detail:${H.detailRef}` };
    }
    const seg = h("div", { class: "agp-opt-seg", role: "group" }, ...[["all", T("fAll")], ["deep", T("fDeep")], ["normal", T("fNormal")], ["fail", T("fFail")]].map(([v, t]) =>
      h("button", { type: "button", "aria-pressed": H.filter === v ? "true" : "false", onclick: () => { H.filter = v; H.sel = -1; renderSettings(); } }, t)));
    const search = h("div", { class: "agp-opt-search" }, svgIcon(ICON_SEARCH, 14),
      h("input", { id: "agp-opt-hq", class: "agp-opt-in", placeholder: T("hSearch"), value: H.q, spellcheck: "false", autocomplete: "off", // 输入法组字期间不重绘（重建输入框会打断中文输入），组字结束再按最终文字筛选
      oninput: (e) => { if (e.isComposing) return; H.q = e.target.value; H.sel = -1; renderSettings(); },
      oncompositionend: (e) => { H.q = e.target.value; H.sel = -1; renderSettings(); } }));
    const tb = h("div", { class: "agp-opt-htb" }, search, seg);
    const days = H.days || [];
    const ib = (icon, title, onclick, disabled) => h("button", { class: "agp-opt-ib", type: "button", title, "aria-label": title, disabled: Boolean(disabled), onclick }, svgIcon(icon, 16));
    const pickDay = (/** @type {number} */ i) => { if (i < 0 || i >= days.length || i === H.dayIdx) return; H.dayIdx = i; H.items = []; H.files = []; H.next = null; void loadHistPage(false); };
    const dayRow = days.length ? h("div", { class: "agp-opt-hday" },
      ib(ICON_LEFT, T("olderDay"), () => pickDay(H.dayIdx + 1), H.dayIdx >= days.length - 1),
      h("select", { id: "agp-opt-day", class: "agp-opt-sel", onchange: (e) => pickDay(Number(e.target.value)) },
        ...days.map((d, i) => { const o = h("option", { value: String(i), text: T("dayOpt", { d: dayLabel(d.date), n: d.files.length, s: fmtBytes(d.bytes) }) }); if (i === H.dayIdx) o.setAttribute("selected", ""); return o; })),
      ib(ICON_RIGHT, T("newerDay"), () => pickDay(H.dayIdx - 1), H.dayIdx <= 0),
      ib(ICON_FOLDER, T("openDir"), () => void openHistDir(H.files[0] ? H.files[0].ref : ""))) : null;
    const fileNames = H.files.map((f) => `${srcName(f.source)} ${String(f.ref).split(":")[1]}`).join(" · ");
    const list = histFiltered(H);
    let content;
    if (!H.days || (H.loading && !H.items.length)) content = h("div", { class: "agp-opt-empty", text: T("loading") });
    else if (H.error && !H.items.length) content = h("div", { class: "agp-opt-empty", text: H.error });
    else if (!days.length) content = h("div", { class: "agp-opt-empty" }, state.config && state.config.history && !state.config.history.enabled ? T("hEmptyOff") : T("hEmpty"));
    else if (!list.length) content = h("div", { class: "agp-opt-empty", text: T("hNoMatch") });
    else {
      content = h("ul", { class: "agp-opt-hl", role: "listbox", "aria-label": T("tabHistory") }, ...list.map((r, i) => h("li", {
        class: "agp-opt-hi", role: "option", id: `agp-opt-hi-${i}`, "aria-selected": H.sel === i ? "true" : "false", onclick: () => void openHistItem(i),
      },
        h("div", { class: "agp-opt-hi1" }, h("i", { class: "agp-opt-st", "data-r": r.result, title: resultName(r.result) }), h("span", { class: "agp-opt-ht", text: clock(r.at) }),
          h("span", { class: "agp-opt-hx", text: r.input.replace(/\s+/g, " ") }), h("span", { class: "agp-opt-chip", "data-k": r.mode, text: T(r.mode === "deep" ? "fDeep" : "fNormal") })),
        h("div", { class: "agp-opt-hi2" }, h("span", { text: srcName(r.source) }), h("span", { text: r.model || "—" }),
          h("span", { text: `${r.usage.estimated ? "≈" : ""}${fmtTok(r.usage.input + r.usage.output + r.usage.cache)} tok` }), h("span", { text: secs(r.ms) }),
          r.mode === "deep" ? h("span", { text: T("hRounds", { r: r.rounds, n: r.hits }) }) : null))));
    }
    const more = H.next !== null && H.files.length ? h("div", { class: "agp-opt-more" },
      h("button", { class: "agp-opt-act", type: "button", disabled: H.loading, onclick: () => void loadHistPage(true) }, H.loading ? T("loading") : T("hLoadNext"))) : null;
    const body = [tb, dayRow, fileNames ? h("div", { class: "agp-opt-hfile", title: fileNames, text: T("hLoaded", { n: H.items.length, f: fileNames }) }) : null,
      h("div", { class: "agp-opt-sb" }, content, more)].filter(Boolean);
    return { body, foot: footer(h("span", { class: "agp-opt-g2" }, h("span", { class: "agp-opt-kbd", text: "↑↓" }), ` ${T("kSelect")} · `, h("span", { class: "agp-opt-kbd", text: "Enter" }), ` ${T("kOpen")} · `, h("span", { class: "agp-opt-kbd", text: "Esc" }), ` ${T("kClose")}`)), key: "history" };
  }

  /** 详情：概要、流程时间线（含每轮检索命中与判断）、输入 / 结果、每次模型调用（完整提示词与回复） @param {any} H */
  function detailView(H) {
    const r = H.detail;
    const u = r.usage || { calls: 0, input: 0, output: 0, cache: 0 };
    const ap = u.estimated ? "≈" : "";
    const box = (/** @type {string} */ title, /** @type {string} */ text, /** @type {string} */ key) => h("div", { class: "agp-opt-box" },
      h("div", { class: "agp-opt-boxh" }, h("span", { text: title }), h("span", { class: "agp-opt-grow" }),
        h("button", { class: "agp-opt-ib agp-opt-ib-sm", type: "button", title: T("copy"), "aria-label": T("copy"), onclick: async () => { await copyText(text); flash("ok", T("copied")); renderSettings(); } }, svgIcon(ICON_COPY, 14))),
      h("pre", { class: "agp-opt-pre", "data-k": key, text: text || "—" }));
    const toggle = (/** @type {string} */ k, /** @type {boolean} */ def) => (k in H.open ? H.open[k] : def);
    const firstSearch = r.steps.findIndex((x) => x.step === "search");
    const stepName = (/** @type {any} */ st) => (st.step === "search" ? T("hRound", { r: st.round }) : st.step === "thinking" ? T("hGenerate") : T(`step.${st.step}`));
    const stepBody = (/** @type {any} */ st) => {
      const i = st.info || {};
      const out = [];
      if (st.step === "project") out.push(h("div", { class: "agp-opt-mono", text: i.root || (r.project && r.project.root) || "" }));
      if (st.step === "connect") out.push(h("div", { text: [i.model, i.protocol ? protoName(i.protocol) : "", i.thinking ? T("thinkingYes") : ""].filter(Boolean).join(" · ") }));
      if (st.step === "tree") out.push(h("div", { text: `${T("infoFiles", { n: i.files || 0 })} · ${i.source === "git" ? T("hTreeGit") : T("hTreeWalk")}${i.truncated ? ` ${T("hTrunc")}` : ""}` }));
      if (st.step === "keywords") {
        out.push(h("div", { class: "agp-opt-kv" }, ...(i.keywords || []).map((k) => h("span", { class: "agp-opt-chip", text: k }))));
        if (i.fallback) out.push(h("div", { class: "agp-opt-aux", text: T("hFallback") }));
      }
      if (st.step === "search") {
        out.push(h("div", { class: "agp-opt-aux", text: `${T("hKw", { k: (i.keywords || []).join("、") })} · ${T("infoHits", { n: i.count || 0 })}${i.partial ? ` ${T("hPartial")}` : ""}` }));
        for (const hit of Array.isArray(i.hits) ? i.hits : []) {
          out.push(h("div", { class: "agp-opt-box agp-opt-hit" },
            h("div", { class: "agp-opt-boxh" }, h("span", { class: "agp-opt-mono", text: hit.line ? `${hit.file}:${hit.line}` : hit.file }), h("span", { class: "agp-opt-grow" }), h("span", { class: "agp-opt-chip", text: hit.keyword })),
            hit.snippet ? h("pre", { class: "agp-opt-pre", text: hit.snippet }) : h("div", { class: "agp-opt-aux agp-opt-padx", text: T("hPathHit") })));
        }
        if (i.judge) {
          // 第 7 条：理解度与停止原因；旧记录没有这两项时与原来一样
          const jd = i.judge;
          const conf = typeof jd.confidence === "number" ? ` · ${T("hConf", { p: jd.confidence })}` : "";
          const why = jd.stop ? ` · ${T(`stop.${jd.stop}`)}` : "";
          out.push(h("div", { class: jd.sufficient ? "agp-opt-good" : "agp-opt-aux", text: jd.sufficient
            ? `${T("hJudgeOk")}${conf}${why}${jd.understanding ? `：${jd.understanding}` : ""}`
            : `${T("hJudgeMore", { k: (jd.keywords || []).join("、") || "—" })}${conf}${jd.understanding ? `（${jd.understanding}）` : ""}` }));
          const gaps = Array.isArray(jd.gaps) ? jd.gaps.filter((/** @type {any} */ g) => g && g.q) : [];
          if (gaps.length) out.push(h("div", { class: "agp-opt-aux agp-opt-wrap", text: T("hGaps", { g: gaps.map((/** @type {any} */ g) => `${g.searchable === false ? "❓" : ""}${g.q}`).join("；") }) }));
        }
      }
      return out;
    };
    const lastErr = r.result !== "ok" ? r.steps.length - 1 : -1;
    const timeline = h("div", { class: "agp-opt-tln" }, ...r.steps.map((st, k) => {
      // 没有可展开内容的步骤（如生成）只显示标题行
      const kids = stepBody(st);
      const open = kids.length > 0 && toggle(`s${k}`, k === firstSearch);
      return h("div", { class: "agp-opt-tli", "data-err": k === lastErr ? "1" : "0" },
        h("button", { class: "agp-opt-tlh", type: "button", disabled: !kids.length, "aria-expanded": open ? "true" : "false", onclick: () => { H.open[`s${k}`] = !open; renderSettings(); } },
          kids.length ? svgIcon(open ? ICON_CHEV : ICON_RIGHT, 12) : h("span", { class: "agp-opt-ic12" }), h("b", { text: stepName(st) }), h("span", { class: "agp-opt-ms", text: secs(st.ms) })),
        open ? h("div", { class: "agp-opt-tlc" }, ...kids) : null);
    }));
    const purpose = (/** @type {string} */ p) => T(p === "keywords" ? "pKeywords" : p === "judge" ? "pJudge" : "pFinal");
    const calls = (Array.isArray(r.calls) ? r.calls : []).map((c, k) => {
      const open = toggle(`c${k}`, false);
      const cu = c.usage || null;
      return h("div", { class: "agp-opt-tli", "data-err": c.error ? "1" : "0" },
        h("button", { class: "agp-opt-tlh", type: "button", "aria-expanded": open ? "true" : "false", onclick: () => { H.open[`c${k}`] = !open; renderSettings(); } },
          svgIcon(open ? ICON_CHEV : ICON_RIGHT, 12), h("b", { text: `${k + 1}. ${purpose(c.purpose)}` }),
          // 实际模型（降级回退后可能与主模型不同）+ 本次输入 / 输出
          h("span", { class: "agp-opt-aux", text: [r.fallbacks && r.fallbacks.length && c.model ? c.model : "", cu ? T("hIO", { i: fmtTok(cu.input + (cu.cache || 0)), o: fmtTok(cu.output) }) : ""].filter(Boolean).join(" · ") }),
          h("span", { class: "agp-opt-ms", text: c.error ? `${errText(c.error)} · ${secs(c.ms)}` : secs(c.ms) })),
        open ? h("div", { class: "agp-opt-tlc" }, box(T("hSystem"), c.system || "", "sys"), box(T("hPrompt"), c.prompt || "", "prompt"), box(T("hReply"), c.response || "", "reply")) : null);
    });
    const chips = (/** @type {any[]} */ list) => h("div", { class: "agp-opt-kv" }, ...list.filter(Boolean).map(([t, k]) => h("span", { class: "agp-opt-chip", "data-k": k || "", text: t })));
    // 写入输入框（页面回报，旧记录没有）：成功的方式；失败时列出每次尝试的核对结果与是否已恢复原文——排查“无法写入输入框”用
    const apr = r.apply && typeof r.apply === "object" ? r.apply : null;
    const tryText = (/** @type {any} */ t) => `${t.m} ${T(`applyR.${t.r}`)}`;
    const applyLine = !apr ? null : h("div", { class: apr.ok ? "agp-opt-good" : "agp-opt-aux",
      text: apr.ok ? T("applyOk", { m: apr.how })
        : apr.skip ? T(apr.skip === "changed" ? "applySkipChanged" : "applySkipRich")
          : `${T("applyFail")}：${(apr.tries || []).map(tryText).join(" → ") || "—"}${apr.restored === true ? ` · ${T("applyRestored")}` : ""}` });
    return h("div", { class: "agp-opt-dt" },
      h("button", { class: "agp-opt-lnk agp-opt-back", type: "button", onclick: closeHistItem }, svgIcon(ICON_LEFT, 14), T("back")),
      h("div", { class: "agp-opt-dth", text: String(r.input || "").split("\n")[0].slice(0, 160) }),
      chips([[T(r.mode === "deep" ? "fDeep" : "fNormal"), r.mode], [srcName(r.source)], [new Date(r.at).toLocaleString(lang === "zh" ? "zh-CN" : lang, { hour12: false })], [r.model || "—"],
        r.protocol ? [protoName(r.protocol)] : null, [r.result === "ok" ? resultName(r.result) : `${resultName(r.result)}${r.code ? ` · ${errText(r.code)}` : ""}`, r.result === "ok" ? "" : "err"]]),
      chips([[`Token ${ap}${fmtTok(u.input + u.output + u.cache)}`], [T("hIO", { i: fmtTok(u.input + u.cache), o: fmtTok(u.output) })], [T("hCalls", { n: u.calls })], [T("hTime", { t: secs(r.ms) })],
        r.mode === "deep" ? [T("hRounds", { r: r.rounds, n: r.hits })] : null,
        // 第 8 条：同一逻辑会话（会话 ID 与往来轮数）
        r.conv && r.conv.id ? [T("hConv", { id: r.conv.id, n: r.conv.turns || 0 })] : null]),
      // 第 1 条：降级回退记录
      Array.isArray(r.fallbacks) && r.fallbacks.length ? chips(r.fallbacks.map((/** @type {any} */ f) => [T("hFallbackUsed", { from: f.from || "—", to: f.to || "—", code: errText(f.code) }), "err"])) : null,
      h("div", { class: "agp-opt-sech", text: T("hFlow") }), timeline,
      applyLine ? h("div", { class: "agp-opt-sech", text: T("hApply") }) : null, applyLine,
      box(T("hInput"), r.input || "", "input"),
      r.output ? box(T("hOutput"), r.output, "output") : null,
      r.result === "error" && r.detail ? box(T("hError"), `${r.code}\n${r.detail}`, "error") : null,
      calls.length ? h("div", { class: "agp-opt-sech", text: T("hModelCalls", { n: calls.length }) }) : null,
      calls.length ? h("div", { class: "agp-opt-tln" }, ...calls) : null,
      h("div", { class: "agp-opt-acts" },
        h("button", { class: "agp-opt-act", type: "button", onclick: async () => { await copyText(JSON.stringify(r, null, 2)); flash("ok", T("copied")); renderSettings(); } }, svgIcon(ICON_COPY, 14), T("copyJson")),
        h("button", { class: "agp-opt-act", type: "button", onclick: () => void openHistDir(H.detailRef) }, svgIcon(ICON_FOLDER, 14), T("openFile"))));
  }

  // ============================================================
  // 优化流程（页面侧）：读输入 → 流式接收宿主步骤 → 写回输入框 → 撤销窗口
  // ============================================================

  /** @param {{ footer: Element, slot: HTMLElement }} pane @param {"normal" | "deep"} mode */
  async function startRun(pane, mode) {
    // 另一个输入框的优化还在跑：只提示，不悄悄取消它（同一输入框再点图标的取消在按钮处理里）
    if (state.run) { showNote(pane, "info", errText("busy")); return; }
    closeMenu();
    closeSettings();
    endUndo();
    hideNote();
    const ed = editorOf(pane.footer);
    if (!ed) { showNote(pane, "err", errText("internal")); return; }
    const original = readEditorText(ed.editor);
    if (!original.trim()) { showNote(pane, "err", T("emptyInput")); return; }
    const cfg = state.config || (await loadConfig());
    const run = newRun(pane, mode, ed, original, pickAnim(cfg && cfg.animation, mode));
    state.run = run;
    lockEditor(run, true);
    mountOverlay(run);
    setStep(run, "project");
    renderSlot(pane);
    // 新对话（还没有会话 ID）：记下此刻页面上已有的会话 ID，之后出现的新 ID 才可能是这次发送创建的
    const sidAtStart = sessionIdOf(pane.footer);
    const known = new Set(Array.from(state.panes.keys()).map(sessionIdOf).filter(Boolean));
    const remember = (/** @type {any} */ runId) => { if (!sidAtStart && typeof runId === "string" && runId) state.pendingLinks.push({ runId, footer: pane.footer, known, at: Date.now() }); };
    try {
      const res = await bridgeFetch("/v1/optimizer/run", {
        mode, input: original, sessionId: sidAtStart, hubPort: hubPort(), composerModelLabel: modelLabelOf(pane.footer),
        pageRoots: composerRootsOf(pane.footer),
        // 本页面会回报写入结果（/v1/optimizer/applied）：宿主等回报到达后再把历史落盘
        applyReport: true,
      }, run.ac.signal);
      if (!res.ok || !res.body) {
        let code = res.status === 429 ? "busy" : "internal";
        try { const j = await res.json(); if (j && j.error && j.error.code) code = j.error.code; } catch { /* ignore */ }
        throw Object.assign(new Error(code), { code });
      }
      let finished = false;
      for await (const ev of ndjson(res.body)) {
        if (state.run !== run) return;
        if (ev.type === "step") setStep(run, ev.step, ev);
        else if (ev.type === "info") applyInfo(run, ev);
        else if (ev.type === "progress") applyProgress(run, ev);
        else if (ev.type === "done") { finished = true; remember(ev.runId); await finishRun(run, String(ev.result || ""), ev.runId); break; }
        else if (ev.type === "error") { remember(ev.runId); throw Object.assign(new Error(ev.code), { code: ev.code, detail: ev.detail }); }
      }
      if (!finished && state.run === run) throw Object.assign(new Error("internal"), { code: "internal" });
    } catch (e) {
      if (state.run !== run) return;
      const err = /** @type {any} */ (e);
      const aborted = run.ac.signal.aborted || err.name === "AbortError" || err.code === "cancelled";
      teardownRun(run);
      showNote(pane, aborted ? "info" : "err", aborted ? T("cancelled") : T("failed", { msg: `${errText(err.code)}${err.detail ? `（${String(err.detail).slice(0, 120)}）` : ""}` }), !aborted);
    }
  }

  /** 运行状态（真实优化与预览共用） @param {any} pane @param {"normal" | "deep"} mode @param {any} ed @param {string} original @param {string} anim */
  function newRun(pane, mode, ed, original, anim) {
    return {
      pane, mode, ed, original, anim,
      ac: new AbortController(),
      steps: STEPS[mode],
      step: "project", round: 0, total: 0, hits: 0, files: 0, model: "", thinking: true,
      segA: 0, segB: 0, segAt: performance.now(), segEst: EST_MS.project, shown: 0,
      startedAt: performance.now(), stepAt: performance.now(),
      /** @type {{ name: string, meta: string, ms: number }[]} 已完成步骤（终端日志逐行显示） */
      log: [],
      /** 各动画风格的私有状态（画布、粒子、引用的节点等） @type {any} */
      fx: {},
      preview: false,
      /** @type {HTMLElement | null} */ ovl: null, /** @type {HTMLElement | null} */ cap: null,
    };
  }

  /** 设置值 → 本次使用的动画：随机从全部风格里抽一套，自动按模式选 @param {string | undefined} setting @param {string} mode */
  function pickAnim(setting, mode) {
    if (setting === "random") return ANIM_LIST[Math.floor(Math.random() * ANIM_LIST.length)];
    if (setting && ANIM_LIST.includes(setting)) return setting;
    return mode === "deep" ? "steps" : "ring";
  }

  /**
   * 预览动画：按深层流程（3 轮检索）用固定节奏模拟一遍，不发请求、不锁定也不改动输入框；Esc 或再点图标可提前结束。
   * @param {any} pane @param {string} setting
   */
  async function previewAnim(pane, setting) {
    if (state.run) return;
    closeMenu();
    closeSettings();
    endUndo();
    hideNote();
    const ed = editorOf(pane.footer);
    if (!ed) return;
    const run = newRun(pane, "deep", ed, "", pickAnim(setting, "deep"));
    run.preview = true;
    state.run = run;
    mountOverlay(run);
    setStep(run, "project");
    renderSlot(pane);
    const wait = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
    const live = () => state.run === run && !run.ac.signal.aborted;
    /** @type {[string, number, any][]} */
    const seq = [
      ["connect", 800, { step: "connect", model: T("previewModel"), thinking: true }],
      ["tree", 800, { step: "tree", files: 128 }],
      ["keywords", 1400, null],
      ["search", 1000, { step: "search", round: 1, totalHits: 9 }],
      ["search", 1000, { step: "search", round: 2, totalHits: 17 }],
      ["search", 1000, { step: "search", round: 3, totalHits: 23 }],
      ["thinking", 2600, null],
      ["optimize", 600, null],
    ];
    await wait(400);
    let round = 0;
    for (const [step, ms, info] of seq) {
      if (!live()) break;
      if (step === "search") round += 1;
      setStep(run, step, step === "search" ? { round, total: 3 } : step === "thinking" ? { thinking: true } : undefined);
      if (info) applyInfo(run, info);
      await wait(ms);
    }
    if (state.run !== run) return;
    // Esc / 再点图标：直接收起
    if (run.ac.signal.aborted) { teardownRun(run); return; }
    // 定格在 100% 后淡出
    run.shown = 1;
    run.segA = 1;
    run.segB = 1;
    renderRun(run);
    if (run.ovl) run.ovl.classList.add("agp-opt-fade");
    await wait(650);
    if (state.run === run) teardownRun(run);
  }

  /**
   * 新对话的运行归属会话：原输入框出现了会话 ID 就用它；原输入框已被宿主换掉时，取页面上新出现的会话 ID。
   * 页面只负责“猜”，宿主会向语言服务器核对该会话的创建时间（必须在这次运行之后），旧会话不会被误记。
   */
  function checkLinks() {
    if (!state.pendingLinks.length) return;
    const now = Date.now();
    const keep = [];
    for (const p of state.pendingLinks) {
      if (now - p.at > LINK_TTL_MS) continue;
      const candidates = p.footer.isConnected
        ? [sessionIdOf(p.footer)].filter(Boolean)
        : [...new Set(Array.from(state.panes.keys()).map(sessionIdOf).filter((id) => id && !p.known.has(id)))];
      if (!candidates.length) { keep.push(p); continue; }
      // 发出后不再重试：核对失败（旧会话 / 语言服务器不可用）就保留为“未归属”，只计入今日合计
      for (const sid of candidates) void api("/v1/optimizer/link", { ids: [p.runId], sessionId: sid, hubPort: hubPort() }).catch(() => {});
    }
    state.pendingLinks = keep;
  }

  /** NDJSON 流按行解析 @param {ReadableStream<Uint8Array>} body */
  async function* ndjson(body) {
    const reader = body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) { try { yield JSON.parse(line); } catch { /* 跳过坏行 */ } }
      }
    }
    if (buf.trim()) { try { yield JSON.parse(buf); } catch { /* ignore */ } }
  }

  function cancelRun() {
    const run = state.run;
    if (!run) return;
    run.ac.abort();
  }

  /** 结束运行：解锁输入框、移除动画（撤销窗口有自己的浮条） @param {any} run */
  function teardownRun(run) {
    if (state.run === run) state.run = null;
    clearTimeout(run.fx && run.fx.glT);
    lockEditor(run, false);
    if (run.ovl) run.ovl.remove();
    if (run.cap) run.cap.remove();
    renderSlot(run.pane);
  }

  /** 进度区间：每步占一段，深层的检索段再按轮数细分 @param {any} run @param {string} step */
  function stepRange(run, step) {
    const n = run.steps.length;
    const i = run.steps.indexOf(step);
    if (i < 0) return [0, 0];
    let a = i / n;
    let b = (i + 1) / n;
    if (step === "search" && run.total > 0) {
      const len = b - a;
      const r = Math.max(1, Math.min(run.round, run.total));
      b = a + (len * r) / run.total;
      a += (len * (r - 1)) / run.total;
    }
    return [a, b];
  }

  /** @param {any} run @param {string} step @param {any} [ev] */
  function setStep(run, step, ev) {
    const now = performance.now();
    const changed = run.step !== step || step === "search";
    // 上一步（检索每轮各算一步）结束：记一行日志（终端日志风格逐行显示，含耗时）
    if (changed && run.step !== "project") {
      run.log.push({ name: stepText(run).name, meta: stepMeta(run, true).join(" · "), ms: now - run.stepAt });
      if (run.log.length > 12) run.log.shift();
    }
    if (changed) run.stepAt = now;
    // 每步只显示自己那次模型调用的数字：换步骤清掉上一步的流式统计（写入步骤要沿用最终生成字数，不清）
    if (changed && step !== "optimize") run.prog = null;
    run.step = step;
    if (ev && step === "search") { run.round = Number(ev.round) || 1; run.total = Number(ev.total) || 1; }
    if (ev && step === "thinking" && typeof ev.thinking === "boolean") run.thinking = ev.thinking;
    const [a, b] = stepRange(run, step);
    run.segA = a;
    run.segB = b;
    run.segAt = now;
    run.segEst = EST_MS[step] || 1000;
    if (reducedMotion()) run.shown = Math.max(run.shown, a);
    // 各风格自己的步骤过渡（故障闪烁 / 扫描脉冲 / 星屑 / 前沿锁定）
    const A = animOf(run);
    if (changed && step !== "project" && A.step) A.step(run, now);
    renderRun(run);
    startTicker();
  }

  /** @param {any} run @param {any} ev */
  function applyInfo(run, ev) {
    if (ev.step === "connect") {
      run.model = String(ev.model || "");
      run.thinking = ev.thinking !== false;
      // 第 1 条：降级回退到了另一个模型——终端日志风格里记一行
      if (ev.fallback) run.log.push({ name: T("hFallbackUsed", { from: String(ev.fallback.from || "—"), to: run.model, code: errText(String(ev.fallback.code || "")) }), meta: "", ms: 0 });
    }
    if (ev.step === "tree") run.files = Number(ev.files) || 0;
    if (ev.step === "search" && typeof ev.totalHits === "number") run.hits = ev.totalHits;
    // 第 7 条：每轮判断后的理解度
    // 记下是第几轮判断出的：日志行只写本轮自己的理解度（最后一轮不再判断）
    if (ev.step === "search" && typeof ev.confidence === "number") { run.conf = ev.confidence; run.confRound = run.round; }
    renderRun(run);
  }

  /**
   * 第 6 条：模型调用进度。开始时记下发送量；自定义接口流式时每 250 ms 更新已思考 / 已生成字数（内置接口不流式，只有发送量与耗时）。
   * @param {any} run @param {any} ev
   */
  function applyProgress(run, ev) {
    const n = (/** @type {any} */ v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : 0);
    if (ev.phase === "start" || !run.prog || run.prog.purpose !== ev.purpose) run.prog = { purpose: String(ev.purpose || ""), sent: n(ev.sent), think: 0, text: 0, done: false };
    if (ev.phase === "stream") { run.prog.think = n(ev.think); run.prog.text = n(ev.text); }
    if (ev.phase === "done") { run.prog.text = Math.max(run.prog.text, n(ev.text)); run.prog.done = true; }
    renderRun(run);
  }

  /**
   * 把写入结果回报宿主，记进这次优化的历史（宿主收到前最多等 60 秒再落盘）；失败不影响页面。
   * @param {string} runId @param {{ ok: boolean, how: string, tries: any[], restored?: boolean | null, skip?: string }} rep
   */
  function reportApply(runId, rep) {
    if (typeof runId !== "string" || !/^[0-9a-f]{16}$/.test(runId)) return;
    void api("/v1/optimizer/applied", { runId, ...rep }).catch(() => {});
  }

  /** 收到结果：核对输入框没被改动 → 写入 → 进入撤销窗口 @param {any} run @param {string} result @param {string} [runId] */
  async function finishRun(run, result, runId) {
    setStep(run, "optimize");
    const { editor } = run.ed;
    if (!editor.isConnected || normText(readEditorText(editor)) !== normText(run.original)) {
      teardownRun(run);
      showResultNote(run.pane, T("changed"), result);
      reportApply(String(runId || ""), { ok: false, how: "", tries: [], skip: "changed" });
      return;
    }
    if (hasRichContent(editor) && !(await confirmRich(run))) {
      teardownRun(run);
      showResultNote(run.pane, T("cancelled"), result);
      reportApply(String(runId || ""), { ok: false, how: "", tries: [], skip: "rich" });
      return;
    }
    lockEditor(run, false);
    const w = await writeEditorText(editor, result);
    run.shown = 1;
    run.segA = 1;
    run.segB = 1;
    renderRun(run);
    if (!w.how) {
      // 写入失败：先把输入框恢复成原文（不留下“原文 + 结果”的混合内容），再复制结果并提示
      let restored = null;
      if (editor.isConnected && !sameText(readEditorText(editor), run.original)) restored = await undoEditor(editor, run.original);
      teardownRun(run);
      await copyText(result);
      showNote(run.pane, "err", T("writeFail"), true);
      reportApply(String(runId || ""), { ok: false, how: "", tries: w.tries, restored });
      return;
    }
    reportApply(String(runId || ""), { ok: true, how: w.how, tries: w.tries });
    // 动画定格在 100% 后淡出，浮条换成撤销倒计时
    if (run.ovl) run.ovl.classList.add("agp-opt-fade");
    const ovl = run.ovl;
    run.ovl = null;
    setTimeout(() => ovl && ovl.remove(), 650);
    if (run.cap) run.cap.remove();
    run.cap = null;
    if (state.run === run) state.run = null;
    renderSlot(run.pane);
    startUndo(run, result);
  }

  /** 输入框里有 @ 引用等内容时，在浮条里确认是否仍然替换 @param {any} run @returns {Promise<boolean>} */
  function confirmRich(run) {
    return new Promise((resolve) => {
      if (!run.cap) { resolve(true); return; }
      run.capLocked = true;
      run.cap.replaceChildren(
        h("span", { class: "agp-opt-txt", text: T("richWarn") }),
        h("button", { class: "agp-opt-link", type: "button", onclick: () => { run.capLocked = false; resolve(true); } }, T("replace")),
        h("button", { class: "agp-opt-link", type: "button", onclick: () => { run.capLocked = false; resolve(false); } }, T("discard")));
      positionOverlay(run);
    });
  }

  // ---------- 运行期间锁定输入（不改宿主状态，只在捕获阶段拦截会修改内容的输入） ----------

  const NAV_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown", "Tab", "Shift", "Control", "Alt", "Meta"]);
  /** @param {Event} e */
  function blockInput(e) {
    const run = state.run;
    // 只在锁定期间拦截；写回结果前已解锁，本脚本自己派发的输入事件不会被拦
    if (!run || !run.locked || !(e.target instanceof Node) || !run.ed.editor.contains(e.target)) return;
    if (e.type === "keydown") {
      const k = /** @type {KeyboardEvent} */ (e);
      if (k.key === "Escape" || NAV_KEYS.has(k.key) || ((k.ctrlKey || k.metaKey) && (k.key === "c" || k.key === "a"))) return;
    }
    e.preventDefault();
    e.stopImmediatePropagation();
  }

  /** @param {any} run @param {boolean} on */
  function lockEditor(run, on) {
    run.locked = on;
    const ed = run.ed && run.ed.editor;
    if (ed) ed.setAttribute("aria-busy", on ? "true" : "false");
  }

  // ============================================================
  // 进度动画与步骤浮条
  // ============================================================

  // ---------- 动画风格注册表 ----------
  // 每套风格只描述自己：mount 挂节点；pos 跟随输入框尺寸；frame 逐帧绘制（画布类）；step 步骤切换时的过渡效果；
  // render 步骤 / 信息变化时更新；cap 自定义浮条内容；strip 浮条带步骤节点；pct 浮条显示百分比（值为前缀文字）；mono 浮条用等宽字体。
  // 所有风格都只读 run.shown（0..1，与真实步骤绑定的进度）与当前步骤，不自己计时推进。

  const MONO = 'ui-monospace,"Cascadia Mono",Consolas,monospace';
  const SANS = '"Segoe UI",system-ui,sans-serif';
  const GLYPHS = "アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン0123456789ABCDEF:=+*<>";
  /** 确定性取字：同一位置在同一时间片里字符稳定，不同时间片变换 @param {number} a @param {number} b @param {number} t */
  const glyph = (a, b, t) => GLYPHS[((Math.imul(a + 1, 73856093) ^ Math.imul(b + 1, 19349663) ^ Math.imul(t + 1, 83492791)) >>> 0) % GLYPHS.length];
  /** 带种子的伪随机（星图每次运行一个新形状，运行内稳定） @param {number} seed */
  function seeded(seed) {
    let a = seed >>> 0;
    return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  /** @param {string} tag @param {Record<string, string>} attrs */
  const svgEl = (tag, attrs) => { const el = document.createElementNS(SVGNS, tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };
  const fmtSec = (/** @type {number} */ ms) => `${(ms / 1000).toFixed(1)}s`;

  /** @param {any} run @param {HTMLElement} ovl */
  function makeCanvas(run, ovl) {
    const el = /** @type {HTMLCanvasElement} */ (h("canvas", { class: "agp-opt-cv" }));
    ovl.append(el);
    run.fx.cv = { el, ctx: el.getContext("2d"), w: 0, h: 0, dpr: 1 };
  }
  /** 画布按输入框尺寸与像素比重设（尺寸不变不重设，避免清空） @param {any} run @param {DOMRect} r */
  function sizeCanvas(run, r) {
    const c = run.fx.cv;
    if (!c) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(r.width);
    const hh = Math.round(r.height);
    if (c.w === w && c.h === hh && c.dpr === dpr) return;
    Object.assign(c, { w, h: hh, dpr });
    c.el.width = Math.max(1, Math.round(w * dpr));
    c.el.height = Math.max(1, Math.round(hh * dpr));
  }
  /**
   * 本帧是否需要绘制：约 30 帧 / 秒；减少动态效果时只在进度、步骤或尺寸变化时画一张静态图。
   * @param {any} run @param {number} now @param {boolean} still @param {boolean} force
   */
  function frameDue(run, now, still, force) {
    const fx = run.fx;
    const c = fx.cv;
    if (!c || !c.ctx || !c.w || !c.h) return false;
    if (still) {
      const key = `${run.shown.toFixed(3)}:${run.step}:${run.round}:${c.w}:${c.h}`;
      if (!force && fx.key === key) return false;
      fx.key = key;
    } else {
      if (!force && now - (fx.last || 0) < 33) return false;
      fx.last = now;
    }
    c.ctx.setTransform(c.dpr, 0, 0, c.dpr, 0, 0);
    c.ctx.clearRect(0, 0, c.w, c.h);
    return true;
  }
  /** 步骤切换的一次性过渡：给覆盖层与浮条加上 agp-opt-gl（由各风格的 CSS 决定效果：故障闪烁 / 扫描脉冲） @param {any} run */
  function flashStep(run) {
    for (const el of [run.ovl, run.cap]) {
      if (!el) continue;
      el.classList.remove("agp-opt-gl");
      void el.offsetWidth; // 重启 CSS 动画
      el.classList.add("agp-opt-gl");
    }
    clearTimeout(run.fx.glT);
    run.fx.glT = setTimeout(() => { for (const el of [run.ovl, run.cap]) if (el) el.classList.remove("agp-opt-gl"); }, 420);
  }

  /** @type {Record<string, any>} */
  const ANIMS = {
    // 环形描边：从左上角顺时针点亮
    ring: {
      mount: (/** @type {any} */ run, /** @type {HTMLElement} */ ovl) => ovl.append(h("div", { class: "agp-opt-ring" })),
      // conic-gradient 的 0deg 在正上方，左上角方向 = 360° - atan(宽/高)
      pos: (/** @type {any} */ run, /** @type {DOMRect} */ r) => run.ovl.style.setProperty("--agp-from", `${360 - (Math.atan2(r.width, r.height) * 180) / Math.PI}deg`),
    },
    // 水位填充
    fill: { mount: (/** @type {any} */ run, /** @type {HTMLElement} */ ovl) => ovl.append(h("div", { class: "agp-opt-fill" }, h("div", { class: "agp-opt-water" }))) },
    // 分段步进：输入框只加边缘辉光与顶边细进度线；步骤节点放在浮条第二行（有底色，不压住宿主输入框上方的项目选择器）
    steps: {
      strip: true,
      mount: (/** @type {any} */ run, /** @type {HTMLElement} */ ovl) => ovl.append(h("div", { class: "agp-opt-edge" }), h("div", { class: "agp-opt-topline" }, h("div", { class: "agp-opt-trackfill" }))),
    },
    // 数字雨：只在已完成的进度范围（从左到右）里下落；前沿一列逐字解码；未到区域只有暗淡静止的字符；每完成一步，前沿几列整列锁定高亮
    matrix: {
      mono: true, pct: "",
      mount(/** @type {any} */ run, /** @type {HTMLElement} */ ovl) { makeCanvas(run, ovl); ovl.append(h("div", { class: "agp-opt-glow" }), h("div", { class: "agp-opt-pbar" }, h("i"))); },
      pos: sizeCanvas,
      step(/** @type {any} */ run, /** @type {number} */ now) { run.fx.flash = now; },
      frame(/** @type {any} */ run, /** @type {number} */ now, /** @type {boolean} */ still, /** @type {boolean} */ force) {
        if (!frameDue(run, now, still, force)) return;
        const fx = run.fx;
        const c = fx.cv;
        const ctx = c.ctx;
        const CW = 11;
        const RH = 13;
        const cols = Math.max(1, Math.floor((c.w - 4) / CW));
        const rows = Math.max(1, Math.ceil(c.h / RH));
        if (!fx.cols || fx.cols.length !== cols) fx.cols = Array.from({ length: cols }, () => ({ y: -Math.random() * rows, v: 0.18 + Math.random() * 0.32 }));
        const front = run.shown * cols;
        const tick = still ? 0 : Math.floor(now / 110);
        const flash = !still && fx.flash ? Math.max(0, 1 - (now - fx.flash) / 450) : 0;
        ctx.font = `11px ${MONO}`;
        ctx.textBaseline = "top";
        for (let i = 0; i < cols; i++) {
          const x = 2 + i * CW;
          const col = fx.cols[i];
          if (i + 1 <= front) {
            // 已完成区域：带拖尾的字符雨
            if (!still) { col.y += col.v; if (col.y - 14 > rows) col.y = -Math.random() * 8; }
            const head = still ? ((i * 5) % rows) + 4 : Math.floor(col.y);
            for (let k = 0; k < 14; k++) {
              const r = head - k;
              if (r < 0 || r >= rows) continue;
              // 透明度留余地：输入框里的文字仍要看得清
              ctx.globalAlpha = k === 0 ? 0.8 : 0.4 * (1 - k / 14);
              ctx.fillStyle = k === 0 ? fx.c2 : fx.c1;
              ctx.fillText(glyph(i, r, k === 0 ? tick : tick >> 2), x, r * RH);
            }
            if (flash > 0 && i + 4 > front) {
              ctx.globalAlpha = 0.7 * flash;
              ctx.fillStyle = fx.c2;
              for (let r = 0; r < rows; r++) ctx.fillText(glyph(i, r, 7), x, r * RH);
            }
          } else if (i < front + 1) {
            // 前沿列：逐字解码
            ctx.fillStyle = fx.c2;
            for (let r = 0; r < rows; r++) { ctx.globalAlpha = still ? 0.6 : 0.3 + 0.4 * Math.random(); ctx.fillText(glyph(i, r, still ? 3 : Math.floor(now / 50) + r), x, r * RH); }
          } else {
            // 未到区域：暗淡静止
            ctx.fillStyle = fx.c1;
            ctx.globalAlpha = 0.09;
            for (let r = (i * 3) % 4; r < rows; r += 4) ctx.fillText(glyph(i, r, 1), x, r * RH);
          }
        }
        ctx.globalAlpha = 1;
      },
    },
    // 霓虹故障：切角边框按进度描亮；顶边分段斜纹条（段数 = 步骤数，当前段斜纹流动）；切换步骤时 RGB 错位闪烁
    cyber: {
      mono: true, pct: "SYNC",
      mount(/** @type {any} */ run, /** @type {HTMLElement} */ ovl) {
        const svg = svgEl("svg", { class: "agp-opt-cy-svg" });
        const base = svgEl("polygon", { class: "agp-opt-cy-base" });
        const hot = svgEl("polygon", { class: "agp-opt-cy-hot" });
        svg.append(base, hot);
        const bar = h("div", { class: "agp-opt-cy-bar" });
        bar.style.setProperty("--n", String(run.steps.length));
        const segs = run.steps.map((/** @type {string} */ _s, /** @type {number} */ i) => { const seg = h("div", { class: "agp-opt-cy-seg" }, h("i")); seg.style.setProperty("--i", String(i)); return seg; });
        bar.append(...segs);
        ovl.append(h("div", { class: "agp-opt-cy-scan" }), svg, bar);
        run.fx.cy = { svg, base, hot, segs, w: 0, h: 0 };
      },
      pos(/** @type {any} */ run, /** @type {DOMRect} */ r) {
        const cy = run.fx.cy;
        const w = Math.round(r.width) + 8;
        const hh = Math.round(r.height) + 8;
        if (cy.w === w && cy.h === hh) return;
        cy.w = w; cy.h = hh;
        for (const [k, v] of [["width", w], ["height", hh], ["viewBox", `0 0 ${w} ${hh}`]]) cy.svg.setAttribute(String(k), String(v));
        // 左上、右下切角；从左上切角之后开始顺时针，描亮长度 = 周长 × 进度
        const k = 11;
        const pts = [[k, 1], [w - 1, 1], [w - 1, hh - k], [w - k, hh - 1], [1, hh - 1], [1, k]];
        const str = pts.map((p) => p.join(",")).join(" ");
        cy.base.setAttribute("points", str);
        cy.hot.setAttribute("points", str);
        let len = 0;
        for (let i = 0; i < pts.length; i++) { const a = pts[i]; const b = pts[(i + 1) % pts.length]; len += Math.hypot(b[0] - a[0], b[1] - a[1]); }
        run.ovl.style.setProperty("--agp-len", `${Math.ceil(len)}px`);
      },
      step: flashStep,
      render(/** @type {any} */ run) {
        const cur = run.steps.indexOf(run.step);
        run.fx.cy.segs.forEach((/** @type {HTMLElement} */ el, /** @type {number} */ i) => { const v = i === cur && run.segA < 1 ? "1" : "0"; if (el.dataset.on !== v) el.dataset.on = v; });
      },
    },
    // 全息扫描：扫描线高度 = 进度，扫过的区域点亮六边形点阵；四角括号随进度向中间延伸、合拢；每完成一步边框脉冲一次
    hud: {
      mono: true, pct: "SCAN",
      mount(/** @type {any} */ run, /** @type {HTMLElement} */ ovl) {
        ovl.append(h("div", { class: "agp-opt-hd-grid" }), ...["tl", "tr", "bl", "br"].map((c) => h("div", { class: `agp-opt-hd-c ${c}` })),
          h("div", { class: "agp-opt-hd-line" }), h("div", { class: "agp-opt-hd-ping" }));
      },
      step: flashStep,
    },
    // 星图连线：每步一颗星；已完成的星连成星座，当前连线按本段进度描绘（彗星头），目标星呼吸发光，到达时迸出星屑
    stars: {
      mount(/** @type {any} */ run, /** @type {HTMLElement} */ ovl) { makeCanvas(run, ovl); ovl.append(h("div", { class: "agp-opt-glow" })); run.fx.seed = (Math.random() * 4294967296) >>> 0; },
      pos: sizeCanvas,
      step(/** @type {any} */ run, /** @type {number} */ now) { run.fx.burst = { at: now, idx: Math.max(0, run.steps.indexOf(run.step)) }; },
      frame(/** @type {any} */ run, /** @type {number} */ now, /** @type {boolean} */ still, /** @type {boolean} */ force) {
        if (!frameDue(run, now, still, force)) return;
        const fx = run.fx;
        const c = fx.cv;
        const ctx = c.ctx;
        const n = run.steps.length;
        const key = `${n}:${c.w}:${c.h}`;
        if (fx.ptsKey !== key) {
          const rnd = seeded(fx.seed);
          // 星位放在输入框中下部（文字通常在上部、工具栏在底部），纵向按种子起伏
          fx.pts = Array.from({ length: n + 1 }, (_, i) => ({ x: c.w * (0.05 + (0.9 * i) / n), y: c.h * (0.46 + 0.2 * rnd()) }));
          fx.dust = Array.from({ length: Math.min(160, Math.round((c.w * c.h) / 900)) }, () => ({ x: rnd() * c.w, y: rnd() * c.h, ph: rnd() * 6.28, s: rnd() < 0.15 ? 1.5 : 1 }));
          fx.ptsKey = key;
        }
        const P = fx.pts;
        // 背景星尘（微弱闪烁，只作陪衬）
        ctx.fillStyle = fx.c1;
        for (const d of fx.dust) { ctx.globalAlpha = still ? 0.18 : 0.08 + 0.16 * (0.5 + 0.5 * Math.sin(now / 900 + d.ph)); ctx.fillRect(d.x, d.y, d.s, d.s); }
        const pos = Math.min(n, Math.max(0, run.shown * n));
        const seg = Math.min(n - 1, Math.floor(pos));
        const f = pos - seg;
        const tip = { x: P[seg].x + (P[seg + 1].x - P[seg].x) * f, y: P[seg].y + (P[seg + 1].y - P[seg].y) * f };
        // 未走的路线：暗色虚线
        ctx.globalAlpha = 0.25; ctx.strokeStyle = fx.c1; ctx.lineWidth = 1; ctx.setLineDash([2, 5]);
        ctx.beginPath(); ctx.moveTo(tip.x, tip.y); for (let i = seg + 1; i <= n; i++) ctx.lineTo(P[i].x, P[i].y); ctx.stroke();
        ctx.setLineDash([]);
        // 已走的路线：发光实线
        ctx.globalAlpha = 0.95; ctx.strokeStyle = fx.c2; ctx.lineWidth = 1.6; ctx.shadowColor = fx.c2; ctx.shadowBlur = 8;
        ctx.beginPath(); ctx.moveTo(P[0].x, P[0].y); for (let i = 1; i <= seg; i++) ctx.lineTo(P[i].x, P[i].y); ctx.lineTo(tip.x, tip.y); ctx.stroke();
        // 星：已到达实心发光、目标星呼吸、未到空心
        ctx.textAlign = "center"; ctx.textBaseline = "top"; ctx.font = `10px ${SANS}`;
        for (let i = 0; i <= n; i++) {
          const reached = i <= seg || run.segA >= 1;
          const target = !reached && i === seg + 1;
          const rad = reached ? 2.8 : target ? 2.4 + (still ? 0.8 : 1.3 * (0.5 + 0.5 * Math.sin(now / 260))) : 1.8;
          ctx.shadowBlur = reached || target ? 10 : 0;
          ctx.globalAlpha = reached ? 1 : target ? 0.95 : 0.4;
          ctx.beginPath(); ctx.arc(P[i].x, P[i].y, rad, 0, Math.PI * 2);
          if (reached || target) { ctx.fillStyle = reached ? fx.c1 : fx.c2; ctx.fill(); } else { ctx.strokeStyle = fx.c1; ctx.lineWidth = 1; ctx.stroke(); }
          // 星下方写步骤短名（第 i 颗星是第 i 步的终点）；只有目标星的名字醒目，其余淡显，少挡输入框文字
          if (i >= 1 && c.h >= 56) {
            ctx.shadowBlur = 0; ctx.globalAlpha = target ? 0.9 : reached ? 0.45 : 0.25; ctx.fillStyle = fx.c1;
            ctx.fillText(T(`short_${run.steps[i - 1]}`), P[i].x, P[i].y + 7);
          }
        }
        // 彗星头
        ctx.shadowBlur = 0; ctx.globalAlpha = 0.9;
        const g = ctx.createRadialGradient(tip.x, tip.y, 0, tip.x, tip.y, 9);
        g.addColorStop(0, fx.c1); g.addColorStop(1, "rgba(0,0,0,0)");
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(tip.x, tip.y, 9, 0, Math.PI * 2); ctx.fill();
        // 到达一颗星：迸出星屑（0.6 秒）
        const b = fx.burst;
        if (b && !still && now - b.at < 600 && P[b.idx]) {
          const t = (now - b.at) / 600;
          ctx.fillStyle = fx.c2;
          for (let k = 0; k < 10; k++) { const ang = k * 0.628 + (fx.seed % 7); const d = 4 + 18 * t; ctx.globalAlpha = 1 - t; ctx.fillRect(P[b.idx].x + Math.cos(ang) * d, P[b.idx].y + Math.sin(ang) * d, 1.6, 1.6); }
        }
        ctx.globalAlpha = 1;
      },
    },
    // 终端日志：浮条变成终端，每完成一步打印一行（含耗时），当前行显示 ASCII 进度条、百分比与闪烁光标；输入框加淡扫描线与底边进度线
    term: {
      mono: true,
      mount(/** @type {any} */ run, /** @type {HTMLElement} */ ovl) { ovl.append(h("div", { class: "agp-opt-cy-scan" }), h("div", { class: "agp-opt-pbar" }, h("i"))); },
      cap(/** @type {any} */ run, /** @type {{ num: string, name: string, meta: string[] }} */ p) {
        const head = h("div", { class: "agp-opt-tl agp-opt-tdim" },
          h("span", { class: "agp-opt-tdesc", text: `agp@optimizer:~$ optimize --${run.mode}` }), h("span", { class: "agp-opt-grow" }),
          run.preview ? h("span", { text: T("previewTag") }) : null,
          h("span", { class: "agp-opt-time", text: `${Math.floor((performance.now() - run.startedAt) / 1000)}s` }),
          h("button", { class: "agp-opt-link", type: "button", onclick: cancelRun }, T("cancelHint")));
        const done = run.log.slice(-3).map((/** @type {any} */ l) => h("div", { class: "agp-opt-tl" },
          h("span", { class: "agp-opt-tok", text: "[ OK ]" }), h("span", { class: "agp-opt-tdesc", text: `${l.name}${l.meta ? ` · ${l.meta}` : ""}` }), h("span", { class: "agp-opt-grow" }), h("span", { class: "agp-opt-tdim", text: fmtSec(l.ms) })));
        const bar = h("span", { class: "agp-opt-tbar", text: asciiBar(run.shown) });
        run.fx.bar = bar;
        const cur = h("div", { class: "agp-opt-tl" },
          h("span", { class: "agp-opt-tdim", text: ">" }), h("span", { class: "agp-opt-tdesc", text: `${p.num ? `${p.num} ` : ""}${p.name}${p.meta.length ? ` · ${p.meta.join(" · ")}` : ""}` }),
          h("span", { class: "agp-opt-grow" }), bar, h("span", { class: "agp-opt-pct", "data-label": "" }), h("span", { class: "agp-opt-tcur" }));
        return [head, ...done, cur];
      },
      // 进度条字符只在格数变化时改写（最多 16 次），不逐帧改 DOM
      frame(/** @type {any} */ run) { const b = run.fx.bar; const s = asciiBar(run.shown); if (b && b.textContent !== s) b.textContent = s; },
    },
  };
  const NO_ANIM = {};
  /** @param {any} run */
  const animOf = (run) => ANIMS[run.anim] || NO_ANIM;
  /** @param {number} p */
  const asciiBar = (p) => { const k = Math.max(0, Math.min(16, Math.round(p * 16))); return `[${"█".repeat(k)}${"░".repeat(16 - k)}]`; };

  /** @param {any} run */
  function mountOverlay(run) {
    const light = isLight() ? " agp-opt-light" : "";
    const A = animOf(run);
    const ovl = h("div", { class: `agp-opt-scope agp-opt-ovl agp-opt-a-${run.anim} agp-opt-k-${run.anim}${light}` });
    const cap = h("div", { class: `agp-opt-scope agp-opt-cap agp-opt-k-${run.anim}${light}${A.strip ? " agp-opt-has-strip" : ""}${A.mono ? " agp-opt-mono" : ""}`, role: "status", "aria-live": "polite" });
    run.ovl = ovl;
    run.cap = cap;
    if (A.mount) A.mount(run, ovl);
    document.body.append(ovl, cap);
    // 画布类风格的颜色取自 CSS 变量（随明暗主题切换）
    const cs = getComputedStyle(ovl);
    run.fx.c1 = cs.getPropertyValue("--k1").trim() || "#61afef";
    run.fx.c2 = cs.getPropertyValue("--k2").trim() || "#c678dd";
    positionOverlay(run);
  }

  /** 覆盖层与浮条跟随输入框卡片的位置与圆角 @param {any} run */
  function positionOverlay(run) {
    const composer = run.ed && run.ed.composer;
    if (!composer || !composer.isConnected) return;
    const r = composer.getBoundingClientRect();
    const radius = getComputedStyle(composer).borderRadius || "12px";
    if (run.ovl) {
      const s = run.ovl.style;
      s.left = `${r.left}px`; s.top = `${r.top}px`; s.width = `${r.width}px`; s.height = `${r.height}px`; s.borderRadius = radius;
      const A = animOf(run);
      if (A.pos) A.pos(run, r);
    }
    if (run.cap) {
      // 浮条不超过输入框宽度：IDE 聊天栏可能只有约 300px 宽（真机实测），超出部分由文字省略号收缩，进度与百分比保持可见
      const mw = `${Math.max(260, Math.round(r.width))}px`;
      if (run.cap.style.maxWidth !== mw) run.cap.style.maxWidth = mw;
      const capH = run.cap.offsetHeight || 28;
      run.cap.style.left = `${Math.max(8, r.left)}px`;
      run.cap.style.top = `${Math.max(4, r.top - capH - 8)}px`;
    }
  }

  /** 把进度写到覆盖层与浮条的 CSS 变量：--agp-p（0..1）与 --agp-pi（整数百分比，供 CSS 计数器显示）；值没变不写 @param {any} run */
  function syncProgress(run) {
    const pv = run.shown.toFixed(4);
    const pi = String(Math.floor(run.shown * 100 + 1e-6));
    for (const el of [run.ovl, run.cap]) {
      if (!el) continue;
      if (el.style.getPropertyValue("--agp-p") !== pv) el.style.setProperty("--agp-p", pv);
      if (el.style.getPropertyValue("--agp-pi") !== pi) el.style.setProperty("--agp-pi", pi);
    }
  }

  /** 每帧：当前段的进度按预估耗时逼近本段终点的 92%（永不越过），完成部分不回退 */
  function startTicker() {
    if (state.raf) return;
    const loop = (/** @type {number} */ now) => {
      state.raf = 0;
      const run = state.run;
      if (!run || state.destroyed) return;
      const still = reducedMotion();
      if (!still) {
        const t = now - run.segAt;
        const target = run.segA + (run.segB - run.segA) * 0.92 * (1 - Math.exp(-t / run.segEst));
        run.shown += (Math.max(target, run.segA) - run.shown) * 0.2;
      }
      syncProgress(run);
      positionOverlay(run);
      const A = animOf(run);
      if (A.frame) A.frame(run, now, still, false);
      if (run.cap && !run.capLocked) {
        // 耗时按整秒更新：每次改文字都会触发页面里其它脚本的 MutationObserver，没必要每 0.1 秒一次
        const sec = `${Math.floor((now - run.startedAt) / 1000)}s`;
        const tEl = run.cap.querySelector(".agp-opt-time");
        if (tEl && tEl.textContent !== sec) tEl.textContent = sec;
      }
      state.raf = requestAnimationFrame(loop);
    };
    state.raf = requestAnimationFrame(loop);
  }

  /** 步骤文案：序号 / 总数 + 步骤名 + 附加信息 @param {any} run */
  function stepText(run) {
    if (run.step === "project") return { num: "", name: T("step.project") };
    const i = run.steps.indexOf(run.step);
    const num = i >= 0 ? `${CIRCLED[i]} ${i + 1}/${run.steps.length}` : "";
    let name = T(`step.${run.step}`);
    if (run.step === "search") name = T("step.search", { r: run.round, n: run.total });
    if (run.step === "thinking" && !run.thinking) name = T("step.generating");
    return { num, name };
  }

  /**
   * 当前步骤的附加信息（文件数 / 命中数 / 理解度 / 思考与生成字数 / 模型名）
   * @param {any} run @param {boolean} [forLog] 写成已完成步骤的日志行：理解度只写本轮判断出的
   */
  function stepMeta(run, forLog) {
    const meta = [];
    if (run.step === "tree" && run.files) meta.push(T("infoFiles", { n: run.files }));
    if (run.step === "search") {
      meta.push(T("infoHits", { n: run.hits }));
      // 第 7 条：实时显示最近一次判断的理解度；日志行只写本轮的（最后一轮不判断，不沿用上一轮）
      if (typeof run.conf === "number" && (!forLog || run.confRound === run.round)) meta.push(T("infoConf", { p: run.conf }));
    }
    // 第 6 条：深层思考 / 结构重写时显示进度数字（只显示数字，不显示思考原文）
    const pg = run.prog;
    if (pg && (run.step === "keywords" || run.step === "search" || run.step === "thinking")) {
      if (pg.think > 0) meta.push(T("infoThink", { n: fmtNum(pg.think) }));
      if (pg.text > 0 && (run.step === "thinking" || pg.purpose === "final")) meta.push(T("infoGen", { n: fmtNum(pg.text) }));
      if (!pg.think && !pg.text && pg.sent > 0) meta.push(T("infoSent", { n: fmtTok(pg.sent) }));
    }
    if (run.step === "optimize" && pg && pg.purpose === "final" && pg.text > 0) meta.push(T("infoGen", { n: fmtNum(pg.text) }));
    if ((run.step === "connect" || run.step === "thinking" || run.step === "optimize") && run.model) meta.push(run.model);
    return meta;
  }

  /** @param {any} run */
  function renderRun(run) {
    const A = animOf(run);
    if (run.cap && !run.capLocked) {
      const { num, name } = stepText(run);
      const meta = stepMeta(run);
      if (A.cap) run.cap.replaceChildren(...A.cap(run, { num, name, meta }));
      else {
        const row = [
          h("span", { class: "agp-opt-spin" }),
          num ? h("span", { class: "agp-opt-num", text: num }) : null,
          h("span", { class: "agp-opt-txt", text: name }),
          meta.length ? h("span", { class: "agp-opt-meta", text: `· ${meta.join(" · ")}` }) : null,
          run.preview ? h("span", { class: "agp-opt-meta", text: `· ${T("previewTag")}` }) : null,
          typeof A.pct === "string" ? h("span", { class: "agp-opt-pct", "data-label": A.pct }) : null,
          h("span", { class: "agp-opt-time", text: `${Math.floor((performance.now() - run.startedAt) / 1000)}s` }),
          h("button", { class: "agp-opt-link", type: "button", onclick: cancelRun }, T("cancelHint")),
        ].filter(Boolean); // replaceChildren(null) 会插入文字 “null”
        // 分段步进：第一行文字，第二行步骤节点
        if (A.strip) run.cap.replaceChildren(h("div", { class: "agp-opt-caprow" }, ...row), h("div", { class: "agp-opt-strip" }));
        else run.cap.replaceChildren(...row);
      }
    }
    if (A.strip) renderStrip(run);
    if (A.render) A.render(run);
    syncProgress(run);
    positionOverlay(run);
    // 步骤 / 信息变化（含收尾定格到 100%）时立即重画一帧，不等下一次节流
    if (A.frame) A.frame(run, performance.now(), reducedMotion(), true);
  }

  /** 分段步进条：节点 = 步骤（完成打勾 / 当前脉冲 / 未到空心），检索段下方按轮数显示刻度 @param {any} run */
  function renderStrip(run) {
    const strip = run.cap && run.cap.querySelector(".agp-opt-strip");
    if (!strip) return;
    // 步进条的进度填充读浮条上的 --agp-p（每帧由 ticker 同步到浮条）
    run.cap.style.setProperty("--agp-p", run.shown.toFixed(4));
    const n = run.steps.length;
    const cur = run.steps.indexOf(run.step);
    const kids = [h("div", { class: "agp-opt-track" }), h("div", { class: "agp-opt-trackfill" })];
    run.steps.forEach((s, i) => {
      const st = cur < 0 ? "todo" : i < cur ? "done" : i === cur ? "on" : "todo";
      kids.push(h("div", { class: "agp-opt-node", "data-s": run.segA >= 1 ? "done" : st, style: { left: `${(i / n) * 100}%` } },
        h("span", { class: "agp-opt-dot" }, st === "done" || run.segA >= 1 ? svgIcon(ICON_CHECK, 10) : null),
        h("span", { class: "agp-opt-lab", text: T(`short_${s}`) })));
      if (s === "search" && run.total > 0) {
        const ticks = h("div", { class: "agp-opt-ticks", style: { left: `calc(${(i / n) * 100}% + 12px)` } });
        for (let r = 1; r <= run.total; r++) {
          const ts = cur > i ? "done" : cur < i ? "todo" : r < run.round ? "done" : r === run.round ? "on" : "todo";
          ticks.append(h("span", { class: "agp-opt-tick", "data-s": ts }));
        }
        kids.push(ticks);
      }
    });
    strip.replaceChildren(...kids);
  }

  // ============================================================
  // 撤销窗口（5 秒）
  // ============================================================

  /** @param {any} run @param {string} result */
  function startUndo(run, result) {
    endUndo();
    const pane = run.pane;
    const count = h("span", { class: "agp-opt-count" });
    const cap = h("div", { class: `agp-opt-scope agp-opt-cap${isLight() ? " agp-opt-light" : ""}`, role: "status", "aria-live": "polite" },
      h("span", { class: "agp-opt-txt", text: `✓ ${T("undoDone")}` }),
      h("button", { class: "agp-opt-undo", type: "button", onclick: () => void clickUndo() }, T("undoBtn")),
      h("span", { class: "agp-opt-meta", text: T("undoHint") }),
      h("span", { class: "agp-opt-time", text: `${UNDO_MS / 1000}` }),
      count);
    document.body.append(cap);
    const undo = { pane, ed: run.ed, original: run.original, result, cap, deadline: performance.now() + UNDO_MS, timer: 0, tick: 0 };
    state.undo = undo;
    const place = () => positionOverlay({ ed: undo.ed, cap: undo.cap, anim: "" });
    place();
    // 倒计时条与 5 秒定时器同步启动（不用 rAF，窗口在后台时 rAF 会暂停）
    setTimeout(() => count.classList.add("agp-opt-go"), 30);
    undo.tick = window.setInterval(() => {
      const left = String(Math.max(0, Math.ceil((undo.deadline - performance.now()) / 1000)));
      const t = cap.querySelector(".agp-opt-time");
      if (t && t.textContent !== left) t.textContent = left;
      place();
    }, 200);
    undo.timer = window.setTimeout(() => endUndo(), UNDO_MS);
  }

  /** @param {string} [msg] 结束时短暂显示的提示 */
  function endUndo(msg) {
    const u = state.undo;
    if (!u) return;
    state.undo = null;
    clearTimeout(u.timer);
    clearInterval(u.tick);
    u.cap.remove();
    if (msg) showNote(u.pane, "info", msg);
  }

  async function clickUndo() {
    const u = state.undo;
    if (!u) return;
    clearTimeout(u.timer);
    clearInterval(u.tick);
    const ok = await undoEditor(u.ed.editor, u.original);
    endUndo(ok ? T("undone") : T("writeFail"));
    if (!ok) await copyText(u.original);
  }

  // ============================================================
  // 提示浮条（失败 / 取消 / 结果未应用）
  // ============================================================

  function hideNote() {
    clearTimeout(state.noteTimer);
    if (state.note) state.note.remove();
    state.note = null;
  }

  /** @param {{ footer: Element }} pane @param {"err" | "info"} tone @param {string | Node} text @param {boolean} [withSettings] @param {Node[]} [extra] */
  function showNote(pane, tone, text, withSettings, extra) {
    hideNote();
    const ed = editorOf(pane.footer);
    const note = h("div", { class: `agp-opt-scope agp-opt-cap${isLight() ? " agp-opt-light" : ""}`, role: "status", "aria-live": "polite", "data-tone": tone },
      h("span", { class: "agp-opt-txt" }, text),
      ...(extra || []),
      withSettings ? h("button", { class: "agp-opt-link", type: "button", onclick: () => { hideNote(); const p = state.panes.get(pane.footer); if (p) openSettings(p); } }, T("openSettings")) : null,
      h("button", { class: "agp-opt-link", type: "button", "aria-label": T("close"), onclick: hideNote }, "✕"));
    document.body.append(note);
    state.note = note;
    if (ed) positionOverlay({ ed, cap: note, anim: "" });
    state.noteTimer = window.setTimeout(hideNote, tone === "err" ? 9000 : 3500);
  }

  /** 结果没写进输入框时，提供复制按钮 @param {{ footer: Element }} pane @param {string} msg @param {string} result */
  function showResultNote(pane, msg, result) {
    const copyBtn = h("button", { class: "agp-opt-link", type: "button", onclick: async () => { await copyText(result); copyBtn.textContent = T("copied"); } }, T("copy"));
    showNote(pane, "info", msg, false, [copyBtn]);
    clearTimeout(state.noteTimer);
    state.noteTimer = window.setTimeout(hideNote, 15000);
  }

  // ============================================================
  // 全局事件与生命周期
  // ============================================================

  /** Esc 是否应取消当前运行：焦点在本次运行的输入框区域、优化浮层内，或没有聚焦任何控件 @param {any} run @param {EventTarget | null} t */
  function escCancelsRun(run, t) {
    if (!(t instanceof Element) || t === document.body || t === document.documentElement) return true;
    if (t.closest(".agp-opt-scope")) return true;
    const composer = run.ed && run.ed.composer;
    return Boolean(composer && composer.contains(t));
  }

  /** @param {KeyboardEvent} e */
  function onKeyDown(e) {
    // 模型下拉打开时：Esc 只收起下拉（这里在捕获阶段，先于下拉输入框自己的处理），其余按键交给下拉
    if (state.dd) {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeDd();
        /** @type {HTMLElement | null} */ (state.settings && state.settings.el.querySelector("#agp-opt-model"))?.focus();
      }
      return;
    }
    // 快捷键：输入框里按 Ctrl+Alt+O（Mac：⌘⌥O）按默认模式优化，加 Shift 走深层；AltGr 布局（AltGr = Ctrl+Alt）输入字符时不拦截
    if (e.code === "KeyO" && (e.ctrlKey || e.metaKey) && e.altKey && !e.repeat && !(e.getModifierState && e.getModifierState("AltGraph"))) {
      const pane = e.target instanceof Node ? Array.from(state.panes.values()).find((p) => { const ed = editorOf(p.footer); return Boolean(ed && ed.editor.contains(/** @type {Node} */ (e.target))); }) : null;
      if (pane && !state.run) {
        e.preventDefault();
        e.stopPropagation();
        void startRun(pane, e.shiftKey ? "deep" : defaultMode());
        return;
      }
    }
    if (e.key === "Escape") {
      // 运行中只在「本次运行的输入框 / 优化浮层 / 页面空白处」按 Esc 才取消；焦点在宿主其它控件（下拉、弹窗）上时放行，
      // 免得关个宿主弹窗就把跑了几十秒的深层优化取消掉
      if (state.run && escCancelsRun(state.run, e.target)) { e.preventDefault(); e.stopPropagation(); cancelRun(); return; }
      if (state.menu) { closeMenu(); return; }
      if (state.settings) {
        // 礼物卡片打开时 Esc 先收起卡片
        if (state.settings.giftOpen) { e.preventDefault(); e.stopPropagation(); toggleGift(state.settings, false); return; }
        // 历史详情里 Esc 先回到列表，再按一次关闭弹层
        const H = state.settings.hist;
        if (state.settings.tab === "history" && (H.detail || H.detailLoading)) { e.preventDefault(); e.stopPropagation(); closeHistItem(); return; }
        closeSettings();
        return;
      }
    }
    if (state.settings && state.settings.tab === "history" && histKey(e)) return;
    // 撤销窗口内用户自己按了 Ctrl+Z：编辑器会自行撤销，这里只收起倒计时
    if (state.undo && (e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z") && e.target instanceof Node && state.undo.ed.editor.contains(e.target)) {
      const u = state.undo;
      setTimeout(() => { if (state.undo === u) endUndo(normText(readEditorText(u.ed.editor)) === normText(u.original) ? T("undone") : ""); }, 60);
    }
  }

  /**
   * 历史列表的键盘操作：↑↓ 移动选中（只改选中态，不重绘）、Enter 打开详情。
   * 焦点在下拉框或其它输入框里时不接管（让它们保留自己的方向键）；焦点在按钮上时 Enter 仍是点按钮。
   * @param {KeyboardEvent} e
   */
  function histKey(e) {
    const s = state.settings;
    const t = /** @type {any} */ (e.target);
    if (!(t instanceof Element) || !s.el.contains(t) || t.tagName === "SELECT" || (t.tagName === "INPUT" && t.id !== "agp-opt-hq")) return false;
    const H = s.hist;
    if (H.detail || H.detailLoading) return false;
    const n = histFiltered(H).length;
    if (!n) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      e.stopPropagation();
      H.sel = Math.max(0, Math.min(n - 1, H.sel + (e.key === "ArrowDown" ? 1 : -1)));
      s.el.querySelectorAll(".agp-opt-hi").forEach((li, i) => li.setAttribute("aria-selected", i === H.sel ? "true" : "false"));
      s.el.querySelector(`#agp-opt-hi-${H.sel}`)?.scrollIntoView({ block: "nearest" });
      return true;
    }
    if (e.key === "Enter" && H.sel >= 0 && H.sel < n && t.tagName !== "BUTTON") {
      e.preventDefault();
      e.stopPropagation();
      void openHistItem(H.sel);
      return true;
    }
    return false;
  }

  /** @param {PointerEvent} e */
  function onPointerDown(e) {
    const t = e.target instanceof Node ? e.target : null;
    if (state.menu && t && !state.menu.contains(t) && !(t instanceof Element && t.closest(".agp-opt-slot"))) closeMenu();
    // 点在模型下拉里不算点外面；点下拉外面（但不是下拉按钮本身，按钮自己会切换）收起下拉
    const inDd = Boolean(state.dd && t && state.dd.contains(t));
    if (state.dd && t && !inDd && !(t instanceof Element && t.closest(".agp-opt-combo"))) closeDd();
    if (state.settings && t && !inDd && !state.settings.el.contains(t) && !(t instanceof Element && t.closest(".agp-opt-slot"))) closeSettings();
  }

  function onResize() {
    if (state.menu) closeMenu();
    closeDd();
    if (state.settings) placePanel();
    if (state.run) positionOverlay(state.run);
  }

  const mutObs = new MutationObserver((records) => {
    for (const r of records) {
      const el = r.target instanceof Element ? r.target : r.target.parentElement;
      if (el && el.closest(".agp-opt-scope")) continue;
      queueScan();
      return;
    }
  });

  const BLOCK_EVENTS = ["beforeinput", "keydown", "paste", "drop", "cut"];
  function destroy() {
    state.destroyed = true;
    if (state.run) { state.run.ac.abort(); teardownRun(state.run); }
    endUndo();
    hideNote();
    closeMenu();
    closeSettings();
    cancelAnimationFrame(state.raf);
    mutObs.disconnect();
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    for (const t of BLOCK_EVENTS) document.removeEventListener(t, blockInput, true);
    window.removeEventListener("resize", onResize);
    for (const p of state.panes.values()) p.slot.remove();
    state.panes.clear();
    const st = document.getElementById(STYLE_ID);
    if (st) st.remove();
  }

  window.__agpOptimizer = Object.freeze({
    version: VERSION,
    setBridges,
    destroy,
    /** 验收与排障用：不含令牌与输入正文 */
    debug: () => ({
      bridges: state.bridges.length,
      client: state.client,
      config: state.config ? { source: state.config.source, defaultMode: state.config.defaultMode, animation: state.config.animation } : null,
      panes: Array.from(state.panes.values()).map((p) => ({ placed: p.slot.isConnected, session: sessionIdOf(p.footer), model: modelLabelOf(p.footer), roots: composerRootsOf(p.footer), editor: Boolean(editorOf(p.footer)) })),
      running: state.run ? { mode: state.run.mode, anim: state.run.anim, preview: state.run.preview, step: state.run.step, round: state.run.round, total: state.run.total, progress: Number(state.run.shown.toFixed(3)) } : null,
      undo: Boolean(state.undo),
      pendingLinks: state.pendingLinks.length,
    }),
    /** 验收用：在第一个可见输入框上预览某套动画（不调用模型、不改输入） @param {string} anim */
    preview: (anim) => {
      const pane = Array.from(state.panes.values()).find((p) => p.slot.isConnected && p.footer.getClientRects().length > 0);
      if (pane) void previewAnim(pane, String(anim || ""));
      return Boolean(pane);
    },
  });

  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  for (const t of BLOCK_EVENTS) document.addEventListener(t, blockInput, true);
  window.addEventListener("resize", onResize);
  mutObs.observe(document.documentElement, { childList: true, subtree: true });
  setBridges(bridgesIn);
  scan();
})();
