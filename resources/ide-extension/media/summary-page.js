/*
 * 会话摘要位 · Agent 聊天页注入脚本（由 version.dll 生成的 IDE 主进程钩子注入，见 docs/conversation-title-summary.md）。
 *
 * 运行位置：Agent 面板的 jetski iframe（http://127.0.0.1:<hub>/c/<会话ID>?extensionView=true）；
 *           以及桌面客户端主界面（http(s)://127.0.0.1:<端口>/，2.40 起为 http；由 version.dll 生成的客户端主进程钩子注入，见 src/ide/ClientHookJs.hpp）。
 *           客户端与 IDE 聊天页是同一套组件；客户端模式下两个摘要位挨在一起，按设置放在标题栏 / 输入框最右侧或右侧固定面板。
 * 职责：
 * - 在每个窗格的标题行与输入框工具栏各插入一个摘要按钮，点击展开“会话概览 / 额度与用量”面板；
 * - 会话 ID 取自该窗格 React 组件自身的 cascadeId（按窗格隔离，切换会话立即跟随，New Chat 时为空）；
 * - 会话数值从本机插件数据桥读取（带随机令牌）；额度直接调用宿主页面自己的 retrieveUserQuotaSummary，不读取任何凭据；
 * - 只用 DOM API 构建界面（不使用 innerHTML），不读取聊天正文。
 * 依赖：同一注入包内先加载的 summary-core.js（window.AGPSummaryCore）。
 */
(function () {
  "use strict";

  // 版本 3：用量面板新增 3/7/30 天区间，打开面板时按会话状态自动选择区间（版本号变化才会替换页面里已注入的旧实例）
  // 版本 2：新增桌面客户端模式（放置位置、独立字段、右侧固定面板）
  // 版本 4：已有宿主采样可以向监控面板发布不含正文的快照。
  // 更新旧实例，避免已打开的桌面窗格继续向 IDE 数据桥发送配置。
  // 版本 6：弹层头部新增语言切换（中 / 英 / 俄循环，仅改本页面的显示语言）。
  // 版本 7：新对话显示「今日」概览、弹层最高 630px、模型占比区独立滚动。
  // 版本 8：客户端新增「悬浮」显示（会话概览 / 额度与用量各自可选，两者都悬浮时合并）与运行时自动展开右侧栏。
  // 版本 9：新对话首条消息后侧栏开关重试。
  // 版本 10：客户端右侧「进度与子智能体」侧卡（标题栏图标手动开关，运行时自动显示，边缘淡光与星粒子）；自动展开改为显示该侧卡。
  // 版本 11：右侧侧卡的子智能体改为直接读宿主状态仓库（不依赖适配器与宿主侧栏是否展开），并用父会话的 hasRunningSubagents 判断有无进行中的子智能体。
  // 版本 12：进度与子智能体拆成标题栏「Open IDE」旁的两个图标（各自开关侧卡区块）；新增「固定显示」；Esc 隐藏侧卡；右缘光效加强；新对话摘要的输入输出加「今日」前缀；右侧固定模式下新对话默认打开额度与用量。
  // 版本 13：界面有较大改动（Token 统计页、位置拆分、侧卡子智能体用量）。
  // 版本 14：客户端面板语言持久保存（地球按钮写入桌面设置 clientUiLang，默认 auto 跟随界面翻译语言）；数据桥就绪前的设置改动先暂存、就绪后提交，不再回滚。
  // 版本 15：客户端左侧栏「Agy-Proxy」菜单（代理设置 / 会话监控，经宿主路由在客户端内部全页打开）。
  // 版本 16：联网自检浮窗（DLL / 配置 / 端口 / 协议四步诊断，自动修复写回 config.json 后询问是否重启；IDE 与客户端共用）。
  // 版本 17：「进度与子智能体」侧卡按 DEMO 重做（步骤类型时间线、本轮用时、子智能体卡片与不确定进度条、打开会话概览），会话概览新增「子智能体记录」。
  // 版本 18：侧栏「Agy-Proxy」菜单改用新的 MCP 服务名（antigravity-proxy-monitor_agp），旧名因工具全名超长导致视图空白。
  // 版本 19：隐藏宿主侧栏「Plugins」区里本插件的重复入口（已在「自定义 → Agy-Proxy」菜单里；该区只剩本插件条目时整块隐藏）。
  // 版本 20：会话概览新增「语义优化」区块（提示词优化的 Token 消耗，按 IDE / 客户端分来源，不计入会话 Token）；新对话的今日视图显示今日合计。
  // 版本 23：客户端左下角新增账号条（同源只读 GetUserStatus：显示名、套餐与两项额度），观测随额度一起上报账号白名单字段。
  // 版本 24：方案 A 账号周额度、独立切号入口及带模型筛选的速度折线面板。
  // 版本 25：账号浮层可切换已保存账号（经数据桥 /v1/account-vault）；速度侧栏切会话即重取、缺测耗时标「≥」。
  // 版本 26：账号条与浮层显示头像（数据桥缓存的 data: 图片）、Pro 蓝环 / Ultra 金环与右上角套餐角标；浮层可在浏览器里添加账号（不影响当前登录）。
  // 版本 27：「打开账号页」直达账号页（open_account_page 视图）。
  // 版本 28：等待摘要容器就绪后再测量，变更位置时重挂；新增不含会话内容的布局诊断。
  // 版本 29：桌面左下角的原生设置收进账号条右侧。
  // 版本 30：桌面标题栏内的摘要按钮单独接收点击，不改变周围的窗口拖动区域。
  // 版本 31：桌面活动会话与聚焦窗格进度；工具内容仅手动请求。
  // 版本 32：活动会话可在菜单与聊天区左侧之间拖动，保留同一个列表。
  // 版本 33：桌面标题栏摘要紧贴工具栏，账号身份未确认时保护操作。
  const VERSION = "33"; // 版本号变了才会替换已加载的旧页面，同版本重载只更新数据桥
  const prev = window.__agpSummary;
  const bridgesFromLoader = Array.isArray(window.__AGP_SUMMARY_BRIDGES) ? window.__AGP_SUMMARY_BRIDGES : [];
  // 钩子只标记宿主；桌面设置一律从其唯一的本端桥获取，不信任旧加载器缓存的 IDE 设置。
  const rawHost = window.__AGP_SUMMARY_HOST;
  const hostFromLoader = rawHost && typeof rawHost === "object" ? rawHost : null;
  try { delete window.__AGP_SUMMARY_HOST; } catch { window.__AGP_SUMMARY_HOST = undefined; }
  try { delete window.__AGP_SUMMARY_BRIDGES; } catch { window.__AGP_SUMMARY_BRIDGES = undefined; }
  if (prev && prev.version === VERSION) {
    prev.setBridges(bridgesFromLoader);
    return;
  }
  if (prev && typeof prev.destroy === "function") {
    try { prev.destroy(); } catch { /* 旧实例清理失败不影响新实例 */ }
  }
  const Core = window.AGPSummaryCore;
  if (!Core) return;
  // 账号信息白名单核心（可选）：旧版插件没有注入 account-core.js 时，账号条自动隐藏，其余功能不受影响
  const AccountCore = window.AGPAccountCore || null;

  // ============================================================
  // 常量与状态
  // ============================================================

  const TITLE_MIN = 84;
  // 展开面板的最大高度（像素）；窗口更矮时仍按 innerHeight 收缩，下限 160
  const POP_MAX_H = 630;
  const SESSION_POLL_MS = 3000;
  const TODAY_POLL_MS = 30000;
  // 设置回读间隔：在别处（监控页、另一窗口）改了设置后，聊天页最迟这么久跟上
  const CONFIG_POLL_MS = 5000;
  const QUOTA_POLL_MS = 60000;
  /** 账号信息与额度同频（60 秒）；失败时保持 null，等下一轮轮询再试 */
  const ACCOUNT_POLL_MS = 60000;
  /** 额度为空时的 10 秒快速重试上限；用完后只按 QUOTA_POLL_MS 常规轮询，页面重新可见时重置 */
  const QUOTA_FAST_RETRIES = 6;
  /** 用量面板的时间区间（自然日对齐、含今天）；再加上“本会话”共五个视图 */
  const PERIODS = ["today", "d3", "d7", "d30"];
  const SCAN_MS = 1000;
  const RUNNING_WINDOW_MS = 15000;
  const ID_RE = /^[0-9a-zA-Z][0-9a-zA-Z_-]{5,80}$/;
  // 匿名页面实例只用作区分窗口，既不写盘，也不从账号或会话标识派生。
  const observationSource = window.crypto?.randomUUID?.();
  let observationSeq = 0;

  /** 宿主同款 Material Symbols 路径（Apache-2.0，取自宿主发行包），viewBox 0 -960 960 960 */
  const ICONS = {
    speed: "M418-340q24 24 62 23.5t56-27.5l224-336-336 224q-27 18-28.5 55t22.5 61Zm62-460q59 0 113.5 16.5T696-734l-76 48q-33-17-68.5-25.5T480-720q-133 0-226.5 93.5T160-400q0 42 11.5 83t32.5 77h552q23-38 33.5-79t10.5-85q0-36-8.5-70T766-540l48-76q30 47 47.5 100T880-406q1 57-13 109t-41 99q-11 18-30 28t-40 10H204q-21 0-40-10t-30-28q-26-45-40-95.5T80-400q0-83 31.5-155.5t86-127Q252-737 325-768.5T480-800Zm7 313Z",
    bolt: "m422-232 207-248H469l29-227-185 267h139l-30 208ZM320-80l40-280H160l360-520h80l-40 320h240L400-80h-80Zm151-390Z",
    schedule: "m612-292 56-56-148-148v-184h-80v216l172 172ZM480-80q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-400Zm0 320q133 0 226.5-93.5T800-480q0-133-93.5-226.5T480-800q-133 0-226.5 93.5T160-480q0 133 93.5 226.5T480-160Z",
    timer: "M360-840v-80h240v80H360Zm80 440h80v-240h-80v240Zm40 320q-74 0-139.5-28.5T226-186q-49-49-77.5-114.5T120-440q0-74 28.5-139.5T226-694q49-49 114.5-77.5T480-800q62 0 119 20t107 58l56-56 56 56-56 56q38 50 58 107t20 119q0 74-28.5 139.5T734-186q-49 49-114.5 77.5T480-80Zm0-80q116 0 198-82t82-198q0-116-82-198t-198-82q-116 0-198 82t-82 198q0 116 82 198t198 82Zm0-280Z",
    history: "M480-120q-138 0-240.5-91.5T122-440h82q14 104 92.5 172T480-200q117 0 198.5-81.5T760-480q0-117-81.5-198.5T480-760q-69 0-129 32t-101 88h110v80H120v-240h80v94q51-64 124.5-99T480-840q75 0 140.5 28.5t114 77q48.5 48.5 77 114T840-480q0 75-28.5 140.5t-77 114q-48.5 48.5-114 77T480-120Zm112-192L440-464v-216h80v184l128 128-56 56Z",
    hourglass: "M320-160h320v-120q0-66-47-113t-113-47q-66 0-113 47t-47 113v120Zm160-360q66 0 113-47t47-113v-120H320v120q0 66 47 113t113 47ZM160-80v-80h80v-120q0-61 28.5-114.5T348-480q-51-32-79.5-85.5T240-680v-120h-80v-80h640v80h-80v120q0 61-28.5 114.5T612-480q51 32 79.5 85.5T720-280v120h80v80H160Z",
    cached: "M482-160q-134 0-228-93t-94-227v-7l-64 64-56-56 160-160 160 160-56 56-64-64v7q0 100 70.5 170T482-240q26 0 51-6t49-18l60 60q-38 22-78 33t-82 11Zm278-161L600-481l56-56 64 64v-7q0-100-70.5-170T478-720q-26 0-51 6t-49 18l-60-60q38-22 78-33t82-11q134 0 228 93t94 227v7l64-64 56 56-160 160Z",
    tune: "M440-120v-240h80v80h320v80H520v80h-80Zm-320-80v-80h240v80H120Zm160-160v-80H120v-80h160v-80h80v240h-80Zm160-80v-80h400v80H440Zm160-160v-240h80v80h160v80H680v80h-80Zm-480-80v-80h400v80H120Z",
    close: "m256-200-56-56 224-224-224-224 56-56 224 224 224-224 56 56-224 224 224 224-56 56-224-224-224 224Z",
    // 账号浮层「添加账号」（Material Symbols add）
    add: "M440-440H200v-80h240v-240h80v240h240v80H520v240h-80v-240Z",
    refresh: "M480-160q-134 0-227-93t-93-227q0-134 93-227t227-93q69 0 132 28.5T720-690v-110h80v280H520v-80h168q-32-56-87.5-88T480-720q-100 0-170 70t-70 170q0 100 70 170t170 70q77 0 139-44t87-116h84q-28 106-114 173t-196 67Z",
    open: "M200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h280v80H200v560h560v-280h80v280q0 33-23.5 56.5T760-120H200Zm188-212-56-56 372-372H560v-80h280v280h-80v-144L388-332Z",
    chart: "M120-120v-80h720v80H120Zm40-120v-280h120v280H160Zm200 0v-480h120v480H360Zm200 0v-360h120v360H560Zm200 0v-600h120v600H760Z",
    dashboard: "M520-600v-240h320v240H520ZM120-440v-400h320v400H120Zm400 320v-400h320v400H520Zm-400 0v-240h320v240H120Zm80-400h160v-240H200v240Zm400 320h160v-240H600v240Zm0-480h160v-80H600v80ZM200-200h160v-80H200v80Zm160-320Zm240-160Zm0 240ZM360-280Z",
    stacks: "M480-400 40-640l440-240 440 240-440 240Zm0 160L63-467l84-46 333 182 333-182 84 46-417 227Zm0 160L63-307l84-46 333 182 333-182 84 46L480-80Zm0-411 273-149-273-149-273 149 273 149Zm0-149Z",
    data: "M560-160v-80h120q17 0 28.5-11.5T720-280v-80q0-38 22-69t58-44v-14q-36-13-58-44t-22-69v-80q0-17-11.5-28.5T680-720H560v-80h120q50 0 85 35t35 85v80q0 17 11.5 28.5T840-560h40v160h-40q-17 0-28.5 11.5T800-360v80q0 50-35 85t-85 35H560Zm-280 0q-50 0-85-35t-35-85v-80q0-17-11.5-28.5T120-400H80v-160h40q17 0 28.5-11.5T160-600v-80q0-50 35-85t85-35h120v80H280q-17 0-28.5 11.5T240-680v80q0 38-22 69t-58 44v14q36 13 58 44t22 69v80q0 17 11.5 28.5T280-240h120v80H280Z",
    warning: "m40-120 440-760 440 760H40Zm138-80h604L480-720 178-200Zm302-40q17 0 28.5-11.5T520-280q0-17-11.5-28.5T480-320q-17 0-28.5 11.5T440-280q0 17 11.5 28.5T480-240Zm-40-120h80v-200h-80v200Zm40-100Z",
    error: "M480-280q17 0 28.5-11.5T520-320q0-17-11.5-28.5T480-360q-17 0-28.5 11.5T440-320q0 17 11.5 28.5T480-280Zm-40-160h80v-240h-80v240Zm40 360q-83 0-156-31.5T197-197q-54-54-85.5-127T80-480q0-83 31.5-156T197-763q54-54 127-85.5T480-880q83 0 156 31.5T763-763q54 54 85.5 127T880-480q0 83-31.5 156T763-197q-54 54-127 85.5T480-80Zm0-80q134 0 227-93t93-227q0-134-93-227t-227-93q-134 0-227 93t-93 227q0 134 93 227t227 93Zm0-320Z",
    up: "M440-160v-487L216-423l-56-57 320-320 320 320-56 57-224-224v487h-80Z",
    down: "M440-800v487L216-537l-56 57 320 320 320-320-56-57-224 224v-487h-80Z",
    chevUp: "M480-528 296-344l-56-56 240-240 240 240-56 56-184-184Z",
    chevDown: "M480-344 240-584l56-56 184 184 184-184 56 56-240 240Z",
    check: "M382-240 154-468l57-57 171 171 367-367 57 57-424 424Z",
    graph: "M120-120v-76l60-60v136h-60Zm165 0v-236l60-60v296h-60Zm165 0v-296l60 61v235h-60Zm165 0v-235l60-60v295h-60Zm165 0v-396l60-60v456h-60ZM120-356v-85l280-278 160 160 280-281v85L560-474 400-634 120-356Z",
    // 语义优化：与输入框旁优化图标同一个自绘星芒（大四角星 + 两颗小星）
    spark: "M380-720Q410-490 640-460Q410-430 380-200Q350-430 120-460Q350-490 380-720ZM730-870Q743-773 840-760Q743-747 730-650Q717-747 620-760Q717-773 730-870ZM760-350Q771-271 850-260Q771-249 760-170Q749-249 670-260Q749-271 760-350Z",
  };
  // 费用用宿主同款 ReceiptLong 图标（折算账单）
  ICONS.cost = "M240-100q-41.92,0-70.96-29.04T140-200V-300H260V-852.31l55.38,47.69l56.15-47.69l56.15,47.69l56.15-47.69L540-804.61l56.15-47.69l56.15,47.69l56.15-47.69l56.15,47.69L820-852.31V-200q0,41.92-29.04,70.96T720-100H240Zm480-60q17,0 28.5-11.5T760-200V-760H320v460H680v100q0,17 11.5,28.5T720-160ZM367.69-610v-60H594.61v60H367.69Zm0,120v-60H594.61v60H367.69Zm310-114.61q-14.69,0-25.04-10.35T642.31-640t10.35-25.04t25.04-10.35t25.04,10.35T713.08-640t-10.35,25.04t-25.04,10.35Zm0,120q-14.69,0-25.04-10.35T642.31-520t10.35-25.04t25.04-10.35t25.04,10.35T713.08-520t-10.35,25.04t-25.04,10.35ZM240-160H620v-80H200v40q0,17 11.5,28.5T240-160Zm-40,0q0,0 0-11.5t0-28.5v-40v80Z";
  ICONS.swap = ICONS.up;
  ICONS.railPin = "M272-824h416v68l-64 40v234l110 96v70H516v220l-36 52-36-52v-220H226v-70l110-96v-234l-64-40Zm140 72v304l-66 60h268l-66-60v-304Z";
  // 账号条齿轮：沿用原型的 24px 线框路径，缩放到本页图标坐标系。
  ICONS.gear = "M360-800l40-80h160l40 80 80 40 80-20 100 160-60 60v160l60 60-100 160-80-20-80 40-40 80H400l-40-80-80-40-80 20-100-160 60-60v-160l-60-60 100-160 80 20Z M620-480a140 140 0 1 1-280 0 140 140 0 1 1 280 0";
  // 联网自检浮窗：步骤「已跳过 / 等待」用 Material Symbols「remove」（Apache-2.0）
  ICONS.dash = "M200-440v-80h560v80H200Z";
  // 侧栏「Agy-Proxy」菜单图标：Material Symbols「shield」（Apache-2.0），与宿主侧栏其它项同为 viewBox 0 -960 960 960 的线性图标
  ICONS.shield = "M480-80q-139-35-229.5-159.5T160-516v-244l320-120 320 120v244q0 152-90.5 276.5T480-80Zm0-84q104-33 172-132t68-220v-189l-240-90-240 90v189q0 121 68 220t172 132Zm0-316Z";
  // 右侧栏图标（框内分左右两栏）：手写路径，需在真机上目视核对形状
  ICONS.side = "M200-120q-33 0-56.5-23.5T120-200v-560q0-33 23.5-56.5T200-840h560q33 0 56.5 23.5T840-760v560q0 33-23.5 56.5T760-120H200Zm0-80h360v-560H200v560Zm440 0h120v-560H640v560Z";
  // Material Symbols「language」风格的地球图标（语言切换按钮）；路径为手写近似，需在真机上目视核对形状
  ICONS.globe = "M480-80q-82 0-155-31.5t-127.500-86Q143-252 111.500-325T80-480q0-83 31.500-155.500t86-127Q252-817 325-848.500T480-880q83 0 155.500 31.500t127 86q54.500 54.500 86 127T880-480q0 82-31.500 155t-86 127.500q-54.500 54.500-127 86T480-80Zm0-82q26-36 45-75t31-83H404q12 44 31 83t45 75Zm-104-16q-18-33-31.500-68.500T322-320H204q29 50 72.500 87t99.500 55Zm208 0q56-18 99.500-55t72.500-87H638q-9 38-22.500 73.500T584-178ZM170-400h136q-3-20-4.500-39.500T300-480q0-21 1.500-40.500T306-560H170q-5 20-7.500 39.500T160-480q0 21 2.500 40.500T170-400Zm216 0h188q3-20 4.500-39.500T580-480q0-21-1.500-40.500T574-560H386q-3 20-4.500 39.500T380-480q0 21 1.500 40.500T386-400Zm268 0h136q5-20 7.500-39.500T800-480q0-21-2.500-40.500T790-560H654q3 20 4.500 39.500T660-480q0 21-1.500 40.500T654-400Zm-16-240h118q-29-50-72.500-87T584-782q18 33 31.500 68.500T638-640Zm-234 0h152q-12-44-31-83t-45-75q-26 36-45 75t-31 83Zm-200 0h118q9-38 22.500-73.500T376-782q-56 18-99.500 55T204-640Z";

  const state = {
    /** @type {{ port: number, token: string, pid: number }[]} 由 setBridges 填充 */
    bridges: [],
    bridgeIdx: 0,
    bridgeDown: bridgesFromLoader.length === 0,
    bridgeAmbiguous: false,
    configLoaded: false,
    /** 设置写回进行中：期间忽略轮询带回的旧设置 */
    pendingSave: false,
    /** 面板底部的一次性提示（例如插件未连接） */
    note: "",
    config: Core.sanitizeConfig({}),
    // 客户端界面本身是英文（html lang=en），不能用它当默认语言：客户端先按系统语言显示，数据桥下发的设置语言到达后再以其为准
    lang: Core.resolveLang(hostFromLoader && hostFromLoader.kind === "client" ? navigator.language : (document.documentElement.lang || navigator.language)),
    /** IDE 聊天页：用户在面板里手动选过语言后，配置轮询带回的语言不再覆盖（仅存内存）；客户端改为写入设置，不使用该标记 */
    langPinned: false,
    /** @type {Map<string, { data: any, at: number, seq: number }>} 会话数据按会话 ID 缓存 */
    sessions: new Map(),
    today: null,
    todayAt: 0,
    /** 区间用量（今天 / 近 3 / 7 / 30 天），来自数据桥 /v1/periods；未取到时为 null */
    periods: null,
    periodsAt: 0,
    /** 区间接口请求失败（旧版插件没有该接口等）：此时“加载中”不再一直显示 */
    periodsFailed: false,
    /**
     * 语义优化用量（/v1/optimizer/usage）按会话缓存：键为会话 ID，新对话为 "-"；值的 usage 含本会话 / 今天 / 区间，各段带内置 / 第三方小计。
     * 摘要位与弹层共用，保证「内置计入合计、第三方单列」的口径在两处一致。
     * @type {Map<string, { at: number, usage: any }>}
     */
    optUsage: new Map(),
    quota: /** @type {any[]} */ ([]),
    quotaAt: 0,
    quotaError: false,
    /** 账号信息白名单产物（account-core 归一化）；只存在本页内存，随额度观测上报给本机桥 */
    account: /** @type {any} */ (null),
    accountAt: 0,
    /** 上次请求账号信息的时刻（60 秒去抖用） */
    accountTriedAt: 0,
    accountError: false,
    /** @type {{ kind: "title" | "usage", pane: any, editing: boolean, period: "" | "today" | "d3" | "d7" | "d30" | "session" } | null} */
    open: null,
    /** @type {Map<Element, any>} 标题栏元素 → 窗格 */
    panes: new Map(),
    timers: /** @type {number[]} */ ([]),
    destroyed: false,
    /** 是否运行在桌面客户端主界面（由主进程钩子告知；IDE 聊天页为 false） */
    client: Boolean(hostFromLoader && hostFromLoader.kind === "client"),
    /** 右侧固定模式下用户手动关闭了面板（点摘要按钮可重新打开；仅保存在内存里） */
    dockClosed: false,
    /** 客户端右侧「进度与子智能体」侧卡：open=是否展开；progress / calls 按会话 ID 缓存，只存内存 */
    rail: {
      /** 侧卡两个区块（p=进度，s=子智能体）各自是否显示；open 为二者之一，设置 open 同时设置两者 */
      show: { p: false, s: false },
      get open() { return this.show.p || this.show.s; },
      set open(v) { this.show.p = Boolean(v); this.show.s = Boolean(v); },
      /** 固定显示已应用过一次（用户随后手动隐藏则保持隐藏） */
      pinApplied: false,
      progress: new Map(), calls: new Map(), local: null,
      v1: false, target: null, id: "", generation: 0, pending: null, before: null,
      all: false, expanded: false, compact: false, pair: null, health: false,
    },
  };
  const L = (key, params) => Core.t(state.lang, key, params);

  /** 当前页面使用的字段清单（客户端与 IDE 各用一套设置） */
  const fieldList = (kind) => state.config[Core.fieldsKey(kind, state.client)];
  /** 客户端摘要位的放置位置：会话概览（title）与额度与用量（usage）各自独立设置；IDE 页面恒为空串（沿用标题行 + 输入框旁的原布局） */
  const placementOf = (kind) => (state.client ? state.config[kind === "title" ? "clientTitlePlacement" : "clientUsagePlacement"] : "");
  /** 客户端：会话概览 / 额度与用量各自可设为「悬浮」（标题栏图标 + 悬浮卡片）；两者都悬浮时合并成一个面板 */
  const floatOn = (kind) => state.client && state.config[kind === "title" ? "clientTitleFloat" : "clientUsageFloat"] === true;
  const mergedOn = () => floatOn("title") && floatOn("usage");
  const mergedOf = (o) => Boolean(o) && o.kind === "title" && mergedOn();
  // 有悬浮项时不再自动打开右侧固定面板，避免与悬浮面板重复；右侧固定按面板种类分别判断
  const isDockKind = (kind) => placementOf(kind) === "dock" && !floatOn("title") && !floatOn("usage");
  const isDock = () => isDockKind("title") || isDockKind("usage");
  const openIsDock = () => Boolean(state.open) && isDockKind(state.open.kind);
  /** 只提示本端插件状态，不要求启动对端。 */
  const bridgeDownText = () => L(state.bridgeAmbiguous ? "ambiguousClient" : state.client ? "noBridgeClient" : "bridgeDown");
  let confirmedConfig = Core.sanitizeConfig({});
  /** 客户端数据桥就绪前的设置改动（键 → 序列化后的值）；设置首次加载时由 applyConfig 合并并提交，避免“改了又被回滚”的存不住现象 */
  let deferredPatch = null;

  // ============================================================
  // DOM 工具（不使用 innerHTML）
  // ============================================================

  /**
   * @param {string} tag
   * @param {Record<string, any> | null} [attrs]
   * @param {...any} children
   */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === "class") el.className = v;
        else if (k === "text") el.textContent = String(v);
        else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
        else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? "" : String(v));
      }
    }
    append(el, children);
    return el;
  }

  function append(el, children) {
    for (const c of children.flat(Infinity)) {
      if (c === undefined || c === null || c === false) continue;
      el.appendChild(typeof c === "string" || typeof c === "number" ? document.createTextNode(String(c)) : c);
    }
  }

  /** 内置图标（aria-hidden），size 为像素 */
  function icon(name, size = 14, cls = "") {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", "0 -960 960 960");
    svg.setAttribute("width", String(size));
    svg.setAttribute("height", String(size));
    svg.setAttribute("fill", "currentColor");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("class", `agp-ic${cls ? ` ${cls}` : ""}`);
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", ICONS[name] || ICONS.data);
    svg.appendChild(p);
    return svg;
  }

  const toneIcon = (tone) => (tone === "error" ? icon("error", 12, "agp-tn") : tone === "warn" ? icon("warning", 12, "agp-tn") : null);

  /**
   * 宿主给插件 MCP 服务起的命名空间名：<插件名>_<mcp_config.json 里的服务键>。
   * 服务键必须短（agp）：宿主把工具全名拼成 mcp_<插件>_<服务>_<工具> 并要求不超过 64 字符，超长的工具会被语言服务器丢掉 UI 元数据，视图打不开（页面空白）。
   * 定义在样式之前：侧栏菜单与下面「隐藏宿主重复入口」的样式共用。
   */
  const NAV_SERVER = "antigravity-proxy-monitor_agp";
  /** 本插件视图在宿主侧栏「Plugins」区里的条目键前缀（宿主源码：data-entry-key = 视图 ID = mcp-app/<服务名>/<工具名>） */
  const NAV_ENTRY_PREFIX = `mcp-app/${encodeURIComponent(NAV_SERVER)}/`;

  // ============================================================
  // 样式：颜色全部取宿主主题变量；数据配色（输入/缓存/输出）已用 dataviz 校验脚本验证深浅两套
  // ============================================================

  const STYLE_TEXT = `
.agp-scope{--agp-fg:var(--color-foreground,#abb2bf);--agp-fg2:var(--color-secondary-foreground,#8d939c);--agp-fg3:var(--color-muted-foreground,#666c75);
--agp-bg:var(--color-background,#1e2227);--agp-tile:var(--color-card,#24282e);--agp-hover:var(--color-secondary,#2d3238);
--agp-line:color-mix(in srgb,var(--agp-fg) 14%,transparent);--agp-track:color-mix(in srgb,var(--agp-fg) 16%,transparent);
--agp-accent:var(--color-link,#61afef);--agp-warn:var(--color-warning,#cca700);--agp-crit:var(--color-error,#f48771);
--agp-s-in:#3987e5;--agp-s-cache:#199e70;--agp-s-out:#d95926;--agp-src-ide:#8b7cf6;--agp-src-client:#e0a526;--agp-q:#3987e5;--agp-shadow:0 12px 32px rgba(0,0,0,.5);
font-family:var(--font-sans,"Segoe UI",system-ui,sans-serif);box-sizing:border-box}
.agp-scope.agp-light{--agp-s-in:#2a78d6;--agp-s-cache:#1baf7a;--agp-s-out:#eb6834;--agp-src-ide:#6d5ce0;--agp-src-client:#c28a10;--agp-q:#2a78d6;--agp-shadow:0 12px 32px rgba(60,64,67,.2)}
.agp-scope *,.agp-scope *::before,.agp-scope *::after{box-sizing:border-box}
.agp-scope button{font:inherit}
.agp-scope button:focus-visible,.agp-scope input:focus-visible{outline:2px solid var(--agp-accent);outline-offset:1px}
.agp-ic{flex:0 0 auto;display:inline-block;vertical-align:middle}
.agp-slot{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:flex-end;min-width:0;overflow:hidden}
.agp-slot[hidden]{display:none!important}
.agp-slot.agp-k-title{margin-left:4px}
.agp-slot.agp-k-usage{margin-right:2px}
.agp-sum{appearance:none;position:relative;display:inline-flex;align-items:center;gap:6px;width:max-content;height:24px;padding:0 5px;border:0;border-radius:6px;background:transparent;font-size:12px;line-height:16px;color:var(--agp-fg2);white-space:nowrap;font-variant-numeric:tabular-nums;cursor:pointer}
.agp-sum:hover,.agp-sum[aria-expanded="true"]{background:var(--agp-hover)}
.agp-segs{display:inline-flex;align-items:center;gap:6px}
.agp-seg{display:inline-flex;align-items:center;gap:3px}
.agp-seg[hidden]{display:none!important}
.agp-seg .agp-f,.agp-seg .agp-s{display:inline-flex;align-items:center;gap:3px}
.agp-seg .agp-s{display:none}
.agp-seg.agp-short .agp-f{display:none}
.agp-seg.agp-short .agp-s{display:inline-flex}
.agp-num{color:var(--agp-fg)}
.agp-lab{color:var(--agp-fg3)}
.agp-seg .agp-ic:not(.agp-tn){color:var(--agp-fg3)}
[data-tone="warn"] .agp-tn{color:var(--agp-warn)}
[data-tone="error"] .agp-tn{color:var(--agp-crit)}
.agp-ico{display:none;align-items:center;color:var(--agp-fg2)}
.agp-slot.agp-icon .agp-segs{display:none}
.agp-slot.agp-icon .agp-ico{display:inline-flex}
.agp-run{flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:var(--agp-accent);animation:agp-pulse 1.6s ease-in-out infinite}
.agp-slot.agp-icon .agp-run{position:absolute;top:3px;right:2px;width:5px;height:5px}
@keyframes agp-pulse{0%,100%{opacity:1}50%{opacity:.35}}
@media (prefers-reduced-motion:reduce){.agp-run{animation:none}}
.agp-style-a .agp-seg:not([hidden])~.agp-seg:not(.agp-div):not([hidden])::before{content:"·";margin-right:3px;color:var(--agp-fg3)}
.agp-seg:not([hidden])~.agp-seg.agp-div:not([hidden])::before{content:"";width:1px;height:12px;margin-right:6px;background:var(--agp-line)}
.agp-style-b .agp-seg:not([hidden])~.agp-seg.agp-div:not([hidden])::before{display:none}
.agp-style-b .agp-sum,.agp-style-b .agp-segs{gap:4px}
.agp-style-b .agp-sum:hover,.agp-style-b .agp-sum[aria-expanded="true"]{background:transparent}
.agp-style-b .agp-seg{height:20px;padding:0 7px;border-radius:999px;background:var(--agp-tile);box-shadow:inset 0 0 0 1px var(--agp-line)}
.agp-style-b .agp-sum:hover .agp-seg,.agp-style-b .agp-sum[aria-expanded="true"] .agp-seg{background:var(--agp-hover)}
.agp-style-b .agp-seg[data-tone="warn"]{background:color-mix(in srgb,var(--agp-warn) 18%,transparent)}
.agp-style-b .agp-seg[data-tone="error"]{background:color-mix(in srgb,var(--agp-crit) 20%,transparent)}
.agp-style-c .agp-segs,.agp-style-d .agp-segs{gap:8px}
.agp-meter{display:inline-block;width:24px;height:4px;overflow:hidden;border-radius:2px;background:var(--agp-track)}
.agp-meter>i{display:block;height:100%;border-radius:2px;background:var(--agp-q)}
[data-tone="warn"] .agp-meter>i{background:var(--agp-warn)}
[data-tone="error"] .agp-meter>i{background:var(--agp-crit)}
.agp-ring{width:16px;height:16px}
.agp-ring circle{fill:none;stroke-width:2.5}
.agp-ring .agp-bg{stroke:var(--agp-track)}
.agp-ring .agp-fg{stroke:var(--agp-q);stroke-linecap:round;transform:rotate(-90deg);transform-origin:50% 50%}
.agp-ring[data-tone="warn"] .agp-fg{stroke:var(--agp-warn)}
.agp-ring[data-tone="error"] .agp-fg{stroke:var(--agp-crit)}
.agp-pop{position:fixed;z-index:2147483000;display:flex;flex-direction:column;overflow:hidden;container-type:inline-size;border:1px solid var(--agp-line);border-radius:12px;background:var(--agp-bg);box-shadow:var(--agp-shadow);color:var(--agp-fg);font-size:12px;line-height:1.5}
.agp-pop:focus{outline:none}
.agp-pop-scroll{flex:1 1 auto;min-height:0;overflow:auto;scrollbar-width:thin}
.agp-pop-h{flex:0 0 auto;display:flex;align-items:center;gap:8px;padding:10px 8px 8px 12px;border-bottom:1px solid var(--agp-line)}
.agp-ib.agp-lang{width:auto;min-width:30px;padding:0 6px;gap:3px;display:inline-flex;align-items:center;justify-content:center}
.agp-lang-code{font-size:11px;font-weight:600;line-height:1}
.agp-pop-ic{flex:0 0 auto;display:inline-grid;place-items:center;width:28px;height:28px;border-radius:8px;background:color-mix(in srgb,var(--agp-accent) 16%,transparent);color:var(--agp-accent)}
.agp-pop-t{flex:1 1 auto;min-width:0;display:flex;flex-direction:column}
.agp-pop-t b{font-size:13px;font-weight:600}
.agp-pop-sub{display:flex;align-items:center;gap:4px;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:11px;color:var(--agp-fg3)}
.agp-pop-sub code{font:11px var(--font-mono,ui-monospace,Consolas,monospace)}
.agp-pop-b{display:flex;flex-direction:column;gap:12px;padding:12px}
.agp-pop-f{flex:0 0 auto;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 12px 10px;border-top:1px solid var(--agp-line);font-size:11px;color:var(--agp-fg3)}
.agp-pop-f>span{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-ib{appearance:none;flex:0 0 auto;display:inline-grid;place-items:center;width:24px;height:24px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--agp-fg2);cursor:pointer}
.agp-ib:hover{background:var(--agp-hover);color:var(--agp-fg)}
.agp-ib:disabled{opacity:.35;cursor:default;background:transparent}
.agp-ib[aria-pressed="true"]{background:var(--agp-hover);color:var(--agp-fg)}
.agp-btn{appearance:none;flex:0 0 auto;display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border:1px solid var(--agp-line);border-radius:7px;background:transparent;font-size:12px;color:var(--agp-fg);cursor:pointer;white-space:nowrap}
.agp-btn:hover{background:var(--agp-hover)}
.agp-btn.agp-primary{border-color:transparent;background:var(--agp-accent);color:var(--agp-bg)}
.agp-tiles{display:grid;grid-template-columns:1fr 1fr;gap:8px}
@container (max-width:250px){.agp-tiles{grid-template-columns:1fr}}
.agp-tile{min-width:0;padding:9px 10px;border-radius:10px;background:var(--agp-tile)}
.agp-tile-k{display:flex;align-items:center;gap:5px;min-width:0;font-size:11px;color:var(--agp-fg2);white-space:nowrap}
.agp-tile-k>span{min-width:0;overflow:hidden;text-overflow:ellipsis}
.agp-tile-v{margin-top:2px;font-size:20px;font-weight:600;line-height:1.25;color:var(--agp-fg);font-variant-numeric:tabular-nums;white-space:nowrap}
.agp-tile-v small{margin-left:3px;font-size:12px;font-weight:400;color:var(--agp-fg3)}
.agp-tile.agp-sm .agp-tile-v{font-size:15px}
.agp-tile-s{margin-top:1px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:11px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-k-acc{color:var(--agp-accent)}.agp-k-mut{color:var(--agp-fg3)}
.agp-sec{display:flex;flex-direction:column;gap:7px}
.agp-sec-h{display:flex;flex-wrap:wrap;align-items:center;gap:4px 6px;font-size:12px;font-weight:600;color:var(--agp-fg)}
.agp-sec-h>.agp-ic{color:var(--agp-fg3)}
.agp-grow{flex:1 1 auto}
.agp-aux{font-size:11px;font-weight:400;color:var(--agp-fg3);white-space:nowrap}
.agp-note{margin:0;font-size:11px;color:var(--agp-fg3)}
.agp-activity{display:flex;gap:4px 8px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
.agp-fold-btn{display:flex;align-items:center;gap:6px;min-height:30px;width:100%;border:0;padding:0;background:none;color:var(--agp-fg);font-weight:600;cursor:pointer;text-align:start}
.agp-event-list{margin:0;padding-inline-start:18px;color:var(--agp-fg2);overflow-wrap:anywhere}
.agp-mcp{margin-top:8px}.agp-mcp-h{font-weight:600;margin-bottom:4px}.agp-mcp-list{list-style:none;margin:0;padding:0}.agp-mcp-btn{width:100%;text-align:start}.agp-mcp-body{padding:4px 0 8px}.agp-mcp-t{font-size:11px;opacity:.75;margin:6px 0 2px}.agp-mcp-pre{margin:0;padding:6px 8px;max-height:200px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;font:11px/1.45 ui-monospace,Consolas,monospace;border:1px solid rgba(128,128,128,.35);border-radius:6px;user-select:text}.agp-tk{display:flex;align-items:center;gap:14px}.agp-tk-ring{position:relative;flex:none;width:96px;height:96px}.agp-tk-ring svg{display:block;width:96px;height:96px}.agp-tk-c{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;text-align:center;line-height:1.25;pointer-events:none}.agp-tk-c b{font-size:14px;font-variant-numeric:tabular-nums}.agp-tk-c span{font-size:10px;opacity:.7}.agp-tk-leg{flex:1;min-width:0;display:grid;grid-template-columns:1fr 1fr;gap:0 14px}.agp-tk-col{display:flex;flex-direction:column;gap:6px;min-width:0}.agp-tk-it{min-width:0}.agp-tk-it-t{display:flex;align-items:center;gap:5px;font-size:12px;white-space:nowrap}.agp-tk-it-t .agp-nm{min-width:0;overflow:hidden;text-overflow:ellipsis}.agp-tk-it-t b{margin-left:auto;font-variant-numeric:tabular-nums}.agp-tk-it-v{padding-left:12px;font-size:11px;opacity:.7;font-variant-numeric:tabular-nums}.agp-tk-types{margin-top:8px}.agp-tk-chips{display:flex;flex-wrap:wrap;gap:4px}.agp-tk-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border:1px solid rgba(128,128,128,.35);border-radius:10px;font-size:11px}.agp-tk-chip em{font-style:normal;opacity:.7;font-variant-numeric:tabular-nums}
.agp-fields{border-top:1px solid var(--agp-line);padding-top:10px}
.agp-pop-f .agp-manual{white-space:normal}
.agp-stack{display:flex;gap:2px;height:8px;overflow:hidden;border-radius:4px;background:var(--agp-track)}
.agp-stack>i{display:block;height:100%;min-width:2px}
.agp-stack>i:first-child{border-radius:4px 0 0 4px}
.agp-stack>i:last-child{border-radius:0 4px 4px 0}
.agp-stack>i:only-child{border-radius:4px}
.agp-stack.agp-thin{height:6px}
.agp-legend{display:grid;grid-template-columns:repeat(auto-fill,minmax(118px,1fr));gap:3px 10px;font-size:11px;color:var(--agp-fg2)}
.agp-lg{display:flex;align-items:center;gap:5px;min-width:0;white-space:nowrap}
.agp-dot{flex:0 0 auto;width:8px;height:8px;border-radius:2px}
.agp-lg .agp-nm{min-width:0;overflow:hidden;text-overflow:ellipsis}
.agp-lg .agp-vl{margin-left:auto;color:var(--agp-fg);font-variant-numeric:tabular-nums}
.agp-bars{position:relative;display:flex;align-items:flex-end;gap:2px;height:64px;padding-bottom:1px;border-bottom:1px solid var(--agp-line)}
.agp-bar{appearance:none;flex:1 1 0;min-width:3px;max-width:18px;display:flex;flex-direction:column-reverse;gap:1px;height:100%;padding:0;border:0;background:transparent;cursor:default}
.agp-bar>i{display:block;width:100%}
.agp-bar>i:last-child{border-radius:3px 3px 0 0}
.agp-bar:hover>i,.agp-bar:focus-visible>i{filter:brightness(1.2)}
.agp-bars-x{display:flex;gap:2px;font-size:10px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-bars-x>span{flex:1 1 0;min-width:3px;max-width:18px;display:flex;white-space:nowrap}
.agp-bars-x>span.agp-end{justify-content:flex-end}
.agp-vt{position:absolute;z-index:3;bottom:calc(100% + 6px);min-width:150px;padding:6px 8px;border:1px solid var(--agp-line);border-radius:8px;background:var(--agp-bg);box-shadow:var(--agp-shadow);font-size:11px;pointer-events:none;color:var(--agp-fg2);white-space:nowrap}
.agp-vt[hidden]{display:none}
.agp-vt b{display:block;margin-bottom:2px;color:var(--agp-fg)}
.agp-ctx-top{display:flex;align-items:baseline;gap:8px;font-size:12px}
.agp-ctx-top .agp-nm{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--agp-fg)}
.agp-ctx-top .agp-vl{flex:0 0 auto;color:var(--agp-fg);font-variant-numeric:tabular-nums}
.agp-ctx-top .agp-vl small{color:var(--agp-fg3)}
.agp-ctx-bar>i{background:var(--agp-q)}
.agp-ctx-bar[data-tone="warn"]>i{background:var(--agp-warn)}
.agp-ctx-bar[data-tone="error"]>i{background:var(--agp-crit)}
.agp-warnline{display:flex;align-items:center;gap:4px;font-size:11px;color:var(--agp-fg2)}
.agp-qgroup{display:flex;flex-direction:column;gap:6px;padding:9px 10px;border-radius:10px;background:var(--agp-tile)}
.agp-qg-h{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600}
.agp-badge{padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--agp-accent) 18%,transparent);font-size:10px;font-weight:500;line-height:16px;color:var(--agp-fg)}
.agp-qrow{display:grid;grid-template-columns:64px 1fr 52px;align-items:center;gap:2px 8px;font-size:12px}
.agp-ql{display:inline-flex;align-items:center;gap:4px;color:var(--agp-fg2);white-space:nowrap}
.agp-ql .agp-ic{color:var(--agp-fg3)}
.agp-qp{display:inline-flex;align-items:center;justify-content:flex-end;gap:3px;color:var(--agp-fg);font-weight:600;font-variant-numeric:tabular-nums}
.agp-qbar{height:6px;overflow:hidden;border-radius:3px;background:var(--agp-track)}
.agp-qbar>i{display:block;height:100%;border-radius:3px;background:var(--agp-q)}
.agp-qrow[data-tone="warn"] .agp-qbar>i{background:var(--agp-warn)}
.agp-qrow[data-tone="error"] .agp-qbar>i{background:var(--agp-crit)}
.agp-qr{grid-column:2/4;font-size:11px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
@container (max-width:270px){.agp-qrow{grid-template-columns:1fr 52px}.agp-qbar{grid-column:1/3;grid-row:2}.agp-qr{grid-column:1/3}}
.agp-mrow{display:flex;flex-direction:column;gap:3px}
.agp-mrow-t{display:flex;align-items:baseline;gap:8px;font-size:12px}
.agp-mrow-t .agp-nm{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--agp-fg)}
.agp-mrow-t .agp-vl{flex:0 0 auto;color:var(--agp-fg2);font-variant-numeric:tabular-nums}
.agp-mrow-t .agp-vl b{font-weight:600;color:var(--agp-fg)}
.agp-mrow-t .agp-opt-tag{flex:0 0 auto;font-size:9.5px;line-height:15px}
.agp-badge.agp-opt-sep{background:color-mix(in srgb,var(--agp-src-client) 22%,transparent)}
.agp-opt-sum{margin-top:-5px;overflow-wrap:anywhere}
.agp-opt-g{display:flex;flex-direction:column;gap:6px;padding:8px 10px;border-radius:10px;background:var(--agp-tile)}
.agp-opt-g.agp-opt-empty{flex-direction:row;align-items:center;justify-content:space-between;gap:8px}
.agp-opt-gh{display:flex;align-items:center;gap:6px;min-width:0;font-size:11px;font-weight:600;color:var(--agp-fg2)}
.agp-opt-gh .agp-nm{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-opt-gh .agp-badge{flex:0 0 auto;font-weight:500}
.agp-opt-stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
@container (max-width:250px){.agp-opt-stats{grid-template-columns:1fr 1fr}}
.agp-opt-st{display:flex;flex-direction:column;min-width:0}
.agp-opt-st b{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:13px;font-weight:600;line-height:1.3;color:var(--agp-fg);font-variant-numeric:tabular-nums}
.agp-opt-st span{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px;color:var(--agp-fg3)}
/* 「吐字速度」卡片按钮与左侧速度明细侧栏 */
.agp-tile-btn{appearance:none;display:block;width:100%;border:0;font:inherit;color:inherit;text-align:start;cursor:pointer;transition:background .15s ease,box-shadow .15s ease}
.agp-tile-btn:hover{background:var(--agp-hover)}
.agp-tile-btn:focus-visible{outline:2px solid var(--agp-accent);outline-offset:1px}
.agp-tile-btn[aria-expanded="true"]{box-shadow:inset 0 0 0 1px var(--agp-accent)}
.agp-spd-chev{transform:rotate(90deg);color:var(--agp-fg3)}
.agp-tile-btn[aria-expanded="true"] .agp-spd-chev{transform:rotate(-90deg);color:var(--agp-accent)}
.agp-speed{z-index:2147483001}
@media (prefers-reduced-motion:no-preference){.agp-speed{animation:agp-spd-in .16s ease-out}}
@keyframes agp-spd-in{from{opacity:0;transform:translateX(10px)}to{opacity:1;transform:none}}
.agp-spd-over{z-index:2147483002}
.agp-spd-h{flex:0 0 auto;display:flex;align-items:center;gap:6px;min-height:44px;padding:6px 8px 6px 12px;border-bottom:1px solid var(--agp-line);font-size:13px;font-weight:600;min-width:0}
.agp-spd-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-spd-h .agp-aux{flex:none;font-size:10px;white-space:nowrap}
.agp-spd-back svg{transform:rotate(90deg)}
.agp-spd-filter{flex:none;display:flex;align-items:center;gap:8px;min-width:0;padding:6px 12px;border-bottom:1px solid var(--agp-line);font-size:11px;color:var(--agp-fg3)}
.agp-spd-filter select{flex:1;min-width:0;height:28px;padding:3px 6px;border:1px solid var(--agp-line);border-radius:6px;background:var(--agp-tile);color:var(--agp-fg);font:inherit;color-scheme:dark}
.agp-light .agp-spd-filter select{color-scheme:light}
.agp-spd-b{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:10px 12px 12px;overscroll-behavior:contain}
.agp-spd-b>*{flex-shrink:0}
.agp-spd-sum{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
.agp-spd-sum>div{min-width:0;padding:6px;border-radius:7px;background:var(--agp-tile)}
.agp-spd-value{display:flex;align-items:baseline;gap:3px;min-width:0;white-space:nowrap}
.agp-spd-value b{min-width:0;overflow:hidden;text-overflow:ellipsis;font-size:13px;font-weight:600;color:var(--agp-fg);font-variant-numeric:tabular-nums}
.agp-spd-value small{font-size:9px;color:var(--agp-fg3);flex:none}
.agp-spd-sum>div>span{display:block;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:10px;color:var(--agp-fg3);margin-top:3px}
.agp-spd-minor .agp-spd-value b{font-size:12px;font-weight:500}
.agp-spd-chart{padding:6px;border-radius:8px;background:var(--agp-tile)}
.agp-spd-metrics{display:flex;align-items:center;gap:4px}
.agp-spd-metrics .agp-btn{font-size:10px;padding:3px 7px;min-height:24px}
.agp-spd-metrics .agp-btn[aria-pressed="true"]{color:var(--agp-accent);background:color-mix(in srgb,var(--agp-accent) 12%,transparent);border-color:color-mix(in srgb,var(--agp-accent) 38%,var(--agp-line))}
.agp-spd-plot{display:block;width:100%;height:104px;overflow:visible}
.agp-spd-plot text{font:9px system-ui,sans-serif;fill:var(--agp-fg3)}
.agp-spd-grid{stroke:var(--agp-line);stroke-width:1;stroke-dasharray:3 3}
.agp-spd-line{fill:none;stroke:var(--agp-accent);stroke-width:1.7;stroke-linecap:round;stroke-linejoin:round}
.agp-spd-dot{fill:var(--agp-accent);stroke:var(--agp-tile);stroke-width:1}
.agp-spd-dot.agp-err{fill:var(--agp-s-out)}
.agp-spd-empty{min-height:80px;display:flex;align-items:center;justify-content:center}
.agp-spd-list{display:flex;flex-direction:column;gap:3px;margin:0;padding:0;list-style:none}
.agp-spd-row{padding:7px 8px;border-radius:8px}
.agp-spd-row:nth-child(odd){background:var(--agp-tile)}
.agp-spd-r1{display:flex;align-items:baseline;gap:6px;min-width:0;font-size:10px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-spd-errtag{color:var(--agp-s-out)}
.agp-spd-model{--agp-model-color:var(--agp-fg3);display:flex;align-items:center;gap:6px;min-width:0;margin:4px 0}
.agp-spd-model i{width:6px;height:6px;flex:none;border-radius:50%;background:var(--agp-model-color)}
.agp-spd-model b{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px;font-weight:600;color:var(--agp-fg)}
.agp-spd-level{flex:none;padding:1px 5px;border-radius:5px;border:1px solid var(--agp-line);font-size:10px;font-weight:600;color:var(--agp-fg2)}
.agp-spd-model.g-mc-carbon{--agp-model-color:#8b97a8}.agp-spd-model.g-mc-argon{--agp-model-color:#a78bfa}.agp-spd-model.g-mc-neon{--agp-model-color:#ff5d73}.agp-spd-model.g-mc-hydrogen{--agp-model-color:#38bdf8}
.agp-spd-model.g-mc-claude{--agp-model-color:#d99058}.agp-spd-model.g-mc-flashlite{--agp-model-color:#a3e635}.agp-spd-model.g-mc-flash{--agp-model-color:#34d399}.agp-spd-model.g-mc-pro{--agp-model-color:#fbbf24}
.agp-spd-r2{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr) auto;align-items:baseline;gap:5px;font-size:10px;color:var(--agp-fg2);font-variant-numeric:tabular-nums}
.agp-spd-r2>span{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-spd-r2 b{font-size:11px;font-weight:500;color:var(--agp-fg)}
.agp-spd-r2 [data-active="true"] b{font-size:13px;font-weight:600;color:var(--agp-accent)}
.agp-spd-r2 small{font-size:10px;color:var(--agp-fg3)}
.agp-spd-f{flex:none;padding:7px 12px;border-top:1px solid var(--agp-line);font-size:10px;line-height:1.4;color:var(--agp-fg3);user-select:text}
@container (max-width:270px){.agp-spd-sum{grid-template-columns:repeat(2,minmax(0,1fr))}.agp-spd-r2{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}.agp-spd-r2>span:last-child{grid-column:2}}
.agp-mbar{height:6px;overflow:hidden;border-radius:3px;background:var(--agp-track)}
.agp-mbar>i{display:block;height:100%;border-radius:3px;background:var(--agp-q)}
.agp-mrow-s{font-size:11px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-mlist{display:flex;flex-direction:column;gap:8px;max-height:176px;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-gutter:stable}
.agp-mlist:focus-visible{outline:1px solid var(--agp-accent);outline-offset:2px}
.agp-merged-h{border-top:1px solid var(--agp-line);padding-top:10px}
.agp-segbtns{display:inline-flex;max-width:100%;border:1px solid var(--agp-line);border-radius:7px;overflow:hidden}
.agp-segbtns button{appearance:none;border:0;background:transparent;color:var(--agp-fg2);font-size:11px;padding:1px 8px;cursor:pointer;white-space:nowrap}
.agp-segbtns button+button{border-left:1px solid var(--agp-line)}
.agp-segbtns button:hover{color:var(--agp-fg)}
.agp-segbtns button[aria-pressed="true"]{background:var(--agp-hover);color:var(--agp-fg)}
.agp-segbtns button:disabled{opacity:.45;cursor:default}
@container (max-width:300px){.agp-segbtns button{padding:1px 5px}}
.agp-opt{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;color:var(--agp-fg2)}
.agp-fl{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.agp-fl li{display:flex;align-items:center;gap:6px;min-height:30px;padding:0 4px 0 6px;border-radius:7px}
.agp-fl li:hover{background:var(--agp-hover)}
.agp-fl label{flex:1 1 auto;display:flex;align-items:center;gap:6px;min-width:0;cursor:pointer;font-size:12px;color:var(--agp-fg)}
.agp-fl label>span{min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.agp-fl label>.agp-ic{color:var(--agp-fg3)}
.agp-fl input[type="checkbox"]{accent-color:var(--agp-accent);margin:0}
.agp-ord{flex:0 0 auto;width:16px;font-size:11px;color:var(--agp-fg3);text-align:right;font-variant-numeric:tabular-nums}
.agp-fl-act{display:flex;justify-content:flex-end;gap:6px}
.agp-slot.agp-at-bar{margin:0 2px 0 0}
/* #216：摘要在宿主工具栏外，需为自己的交互区域显式取消拖动和鼠标穿透。 */
.agp-slot.agp-at-bar,.agp-at-bar>.agp-sum,.agp-at-bar>.agp-rail-btn{-webkit-app-region:no-drag;app-region:no-drag;pointer-events:auto}
/* #222：只有首个可见摘要吸收宿主 space-between 的余量，避免两项被摊开。 */
.agp-slot.agp-at-bar:is(.agp-k-title,.agp-k-usage){margin-inline-start:auto}
.agp-at-bar.agp-k-title:not([hidden])+.agp-at-bar.agp-k-usage{margin-inline-start:0}
.agp-slot.agp-at-bar.agp-k-usage{margin-right:6px}
.agp-pop.agp-docked{border-radius:12px;box-shadow:0 4px 16px rgba(0,0,0,.18)}
.agp-pop.agp-light.agp-docked{box-shadow:0 4px 16px rgba(60,64,67,.12)}
.agp-slot .agp-rail-btn{appearance:none;position:relative;flex:0 0 auto;display:inline-grid;place-items:center;width:24px;height:24px;margin-left:2px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--agp-fg2);cursor:pointer;vertical-align:middle}
.agp-slot .agp-rail-btn:hover,.agp-slot .agp-rail-btn[aria-pressed="true"]{background:var(--agp-hover);color:var(--agp-fg)}
.agp-slot .agp-rail-btn.agp-live::after{content:"";position:absolute;top:3px;right:3px;width:5px;height:5px;border-radius:50%;background:var(--agp-accent);box-shadow:0 0 6px var(--agp-accent);animation:agp-pulse 1.6s ease-in-out infinite}
.agp-rail{position:fixed;z-index:2147482990;display:flex;flex-direction:column;overflow:hidden;container-type:inline-size;border:1px solid var(--agp-line);border-radius:12px;background:var(--agp-bg);box-shadow:var(--agp-shadow);color:var(--agp-fg);font-size:12px;line-height:1.5}
.agp-rail[hidden]{display:none}
.agp-rail-glow{position:fixed;z-index:2147482980;pointer-events:none;overflow:hidden;opacity:0;transition:opacity .6s ease;background:linear-gradient(to left,color-mix(in srgb,var(--agp-accent) 38%,transparent),color-mix(in srgb,var(--agp-accent) 12%,transparent) 45%,transparent 90%)}
.agp-rail-glow.agp-on{opacity:1}
.agp-rail-glow::after{content:"";position:absolute;top:0;right:0;bottom:0;width:2px;background:linear-gradient(to bottom,transparent,var(--agp-accent) 25%,var(--agp-accent) 75%,transparent);box-shadow:0 0 16px 3px var(--agp-accent);animation:agp-edge 2.4s ease-in-out infinite}
@keyframes agp-edge{0%,100%{opacity:.35}50%{opacity:.95}}
@media (prefers-reduced-motion:reduce){.agp-rail-glow::after{animation:none;opacity:.6}}
.agp-rail-glow i{position:absolute;right:0;width:4px;height:4px;border-radius:50%;background:var(--agp-accent);box-shadow:0 0 9px 2px var(--agp-accent);opacity:0;animation:agp-spark 3s ease-out infinite}
@keyframes agp-spark{0%{transform:translateX(0) scale(.6);opacity:0}15%{opacity:1}100%{transform:translateX(-180px) scale(1.4);opacity:0}}
@media (prefers-reduced-motion:reduce){.agp-rail-glow i{display:none}.agp-slot .agp-rail-btn.agp-live::after{animation:none}}
.agp-st{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.agp-step{display:flex;align-items:center;gap:8px;min-height:24px;font-size:12px}
.agp-step .agp-nm{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--agp-fg)}
.agp-step .agp-vl{flex:0 0 auto;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-stdot{flex:0 0 auto;width:8px;height:8px;border-radius:50%;background:var(--agp-track)}
.agp-step[data-st="done"] .agp-stdot{background:var(--agp-q)}
.agp-step[data-st="run"] .agp-stdot{background:var(--agp-accent);animation:agp-pulse 1.6s ease-in-out infinite}.agp-step.agp-has-sub{flex-wrap:wrap;row-gap:0;padding-bottom:3px}.agp-sub-s{flex:1 0 100%;padding-left:16px;font-size:11px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-rail:focus{outline:none}
.agp-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.agp-mono{font-family:var(--font-mono,ui-monospace,Consolas,monospace)}
.agp-tl{margin:0;padding:0 0 0 6px;list-style:none;border-left:2px solid var(--agp-line)}
.agp-tl>li{position:relative;display:flex;gap:6px;align-items:baseline;min-width:0;padding:3px 0 3px 12px;font-size:12px}
.agp-tl>li::before{content:"";position:absolute;left:-7px;top:9px;width:8px;height:8px;border-radius:50%;background:var(--agp-track);box-shadow:0 0 0 2px var(--agp-bg)}
.agp-tl>li[data-st="done"]::before{background:var(--agp-s-cache)}
.agp-tl>li[data-st="run"]::before{background:var(--agp-accent);animation:agp-pulse 1.6s ease-in-out infinite}
.agp-tl b{flex:0 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-weight:500;color:var(--agp-fg)}
.agp-tl span{flex:1 1 auto;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--agp-fg3)}
.agp-tl u{flex:0 0 auto;text-decoration:none;color:var(--agp-fg2);font-variant-numeric:tabular-nums}
.agp-tl>li.agp-tl-more{font-size:11px;color:var(--agp-fg3)}
.agp-tl>li.agp-tl-more::before{background:transparent;border:1px dashed var(--agp-fg3)}
.agp-subc-list,.agp-subr-list{display:flex;flex-direction:column;gap:6px}
.agp-subc{appearance:none;display:flex;flex-direction:column;gap:5px;width:100%;padding:8px 10px;border:0;border-radius:10px;background:var(--agp-tile);color:var(--agp-fg);font:inherit;text-align:start;cursor:pointer}
.agp-subc:hover{background:var(--agp-hover)}
.agp-subc-h{display:flex;align-items:center;gap:8px;min-width:0}
.agp-subc-h b,.agp-subr-h b{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;font:600 12px var(--font-mono,ui-monospace,Consolas,monospace)}
.agp-subc-h b{flex:1 1 auto}
.agp-subc-dot{flex:0 0 auto;width:6px;height:6px;border-radius:50%;background:var(--agp-track)}
.agp-subc-dot[data-st="run"]{background:var(--agp-accent);animation:agp-pulse 1.6s ease-in-out infinite}
.agp-subc-dot[data-st="done"]{background:var(--agp-s-cache)}
.agp-tag{flex:0 0 auto;padding:0 7px;border-radius:999px;font-size:10.5px;line-height:17px;white-space:nowrap;background:var(--agp-track);color:var(--agp-fg2)}
.agp-tag[data-st="run"]{background:color-mix(in srgb,var(--agp-accent) 18%,transparent);color:var(--agp-accent)}
.agp-tag[data-st="done"]{background:color-mix(in srgb,var(--agp-s-cache) 18%,transparent);color:var(--agp-s-cache)}
.agp-subc-bar{display:block;position:relative;height:5px;overflow:hidden;border-radius:3px;background:var(--agp-track)}
.agp-subc-bar>i{position:absolute;top:0;height:100%;border-radius:3px;background:var(--agp-q)}
.agp-subc-bar[data-partial="true"]>i{background:repeating-linear-gradient(120deg,var(--agp-q) 0 3px,transparent 3px 5px)}
.agp-subc-s,.agp-rail-hint{font-size:11px;color:var(--agp-fg2);font-variant-numeric:tabular-nums}
.agp-rail .agp-pop-scroll{overscroll-behavior:contain}
.agp-rail .agp-pop-f,.agp-rail-tools{display:flex;flex-wrap:wrap;gap:4px;align-items:center}
.agp-rail .agp-btn{height:auto;min-height:24px;max-width:100%;padding:3px 6px;white-space:normal;overflow-wrap:anywhere;font-size:11px}
.agp-rail .agp-btn[aria-pressed="true"],.agp-rail .agp-ib[aria-pressed="true"]{color:var(--agp-accent);background:var(--agp-hover)}
.agp-rail .agp-pop-b{gap:10px;padding:10px 12px}
.agp-rail .agp-pop-t b{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.agp-rail .agp-rail-card{padding:8px 10px;border-radius:9px;background:var(--agp-tile);display:flex;flex-direction:column;gap:4px}
.agp-rail-card[data-state="fail"]{color:var(--agp-crit)}
.agp-rail-card:is([data-state="wait"],[data-state="warn"],[data-state="long"]){color:var(--agp-warn)}
.agp-rail .agp-dual{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
.agp-rail .agp-dual>div{min-width:0;overflow-wrap:anywhere}
.agp-rail .agp-dual select{min-width:0;width:100%;background:var(--agp-bg);border:1px solid var(--agp-line);border-radius:6px;padding:5px;color:var(--agp-fg);font:inherit}
.agp-rail .agp-dual select:focus-visible{outline:2px solid var(--agp-accent)}
.agp-rail .agp-dual b{margin-bottom:5px;font-variant-numeric:tabular-nums}
.agp-rail[data-layout="reserve"]{box-shadow:none}
/* 宿主原生概览会过渡 padding-right，留位测量时去掉中间帧；移除标志即恢复原规则。 */
[data-agp-rail-space]{transition-property:none!important}
[data-agp-rail-space="on"]{box-sizing:border-box!important;padding-right:var(--agp-rail-space)!important}
[data-agp-active-space]{box-sizing:border-box!important;padding-left:238px!important;transition-property:none!important}
.agp-subr{border:1px solid var(--agp-line);border-radius:10px;overflow:hidden}
.agp-subr-h{appearance:none;display:flex;align-items:center;gap:8px;width:100%;min-height:32px;padding:6px 10px;border:0;background:transparent;color:var(--agp-fg);font:inherit;text-align:start;cursor:pointer}
.agp-subr-h:hover{background:var(--agp-hover)}
.agp-subr-h>.agp-ic{color:var(--agp-fg3)}
.agp-subr-v{flex:0 0 auto;color:var(--agp-fg2);font-variant-numeric:tabular-nums;white-space:nowrap}
.agp-subr-b{display:flex;flex-direction:column;gap:6px;padding:2px 10px 10px}
@media (prefers-reduced-motion:reduce){.agp-tl>li[data-st="run"]::before,.agp-subc-dot[data-st="run"]{animation:none}}
.agp-slot.agp-k-rail{gap:2px;margin:0 2px}
.agp-slot.agp-k-rail .agp-rail-btn{margin-left:0}
.agp-nav{display:flex;flex-direction:column;gap:6px}
/* 只在同一容器中两个独立入口都存在时隐藏原按钮，移除账号条或样式即自动还原。 */
.agp-acc-host:has(> .agp-acc):has(> .agp-acc-settings) ~ [data-agp-native-settings]{display:none!important}
.agp-acc-host{display:flex;align-items:center;flex:0 0 auto;gap:3px;width:100%;min-width:0;padding:3px 4px;border:1px solid var(--agp-line);border-radius:10px;background:var(--agp-bg);container-type:inline-size;-webkit-app-region:no-drag}
.agp-acc-host>button{appearance:none;display:flex;align-items:center;border:0;border-radius:6px;color:var(--agp-fg);background:transparent;cursor:pointer}
.agp-acc-host>button:hover,.agp-acc-host>button[aria-expanded="true"]{background:var(--agp-hover)}
.agp-acc-host>.agp-acc-settings{flex:0 0 32px;width:32px;height:32px;padding:0;justify-content:center;color:var(--agp-fg2)}
.agp-acc-host>.agp-acc-settings:hover{color:var(--agp-accent)}
.agp-acc-settings .agp-ic{fill:none;stroke:currentColor;stroke-width:68;stroke-linecap:round;stroke-linejoin:round}
.agp-acc{flex:1 1 0;justify-content:flex-start;gap:9px;min-width:0;min-height:42px;padding:4px 5px;text-align:start}
.agp-acc>.agp-acc-txt{flex:1;overflow:hidden}
.agp-acc .agp-acc-sub{white-space:nowrap}
.agp-acc .agp-acc-bars{min-width:0}
.agp-acc .agp-acc-pct{flex:none}
@container (max-width:195px){.agp-acc .agp-acc-bar,.agp-acc .agp-acc-sub .agp-acc-plan{display:none}}
@container (max-width:145px){.agp-acc .agp-acc-sub{display:none}}
/* 头像：后台缓存的谷歌头像（data: 图片）或首字母；Pro 蓝色渐变环、Ultra 金色渐变环，右上角挂套餐角标 */
.agp-acc-ava{position:relative;flex:0 0 auto;display:inline-grid;place-items:center;width:26px;height:26px;border-radius:50%;line-height:1}
.agp-acc-face{display:grid;place-items:center;width:100%;height:100%;border-radius:50%;object-fit:cover;overflow:hidden;background:color-mix(in srgb,var(--agp-accent) 22%,var(--agp-bg));color:var(--agp-accent);font-size:11.5px;font-weight:600;user-select:none}
/* 上一条：首字底色与背景混成不透明色，否则半透明底会透出外圈渐变、首字看不清。下一条：浮层头部已有角标，名字旁不再重复 Pro / Ultra */
.agp-acc-pop-h .agp-acc-plan[data-tier="pro"],.agp-acc-pop-h .agp-acc-plan[data-tier="ultra"]{display:none}
.agp-acc-ava[data-tier="pro"],.agp-acc-ava[data-tier="ultra"]{padding:2px}
.agp-acc-ava[data-tier="pro"]{background:linear-gradient(135deg,#a5c8ff,#3b82f6 48%,#1d4ed8)}
.agp-acc-ava[data-tier="ultra"]{background:conic-gradient(from 200deg,#fff3c9,#f5c451 22%,#c9850c 48%,#ffe08a 72%,#fff3c9);box-shadow:0 0 0 1px rgba(201,133,12,.35),0 0 8px rgba(245,196,81,.35)}
.agp-acc-ava[data-tier="pro"] .agp-acc-face,.agp-acc-ava[data-tier="ultra"] .agp-acc-face{box-shadow:0 0 0 1.5px var(--agp-bg)}
.agp-acc-badge{position:absolute;top:-5px;right:-12px;z-index:1;height:12px;padding:0 4px;border-radius:6px;font:700 7.5px/12px var(--font-sans,"Segoe UI",system-ui,sans-serif);letter-spacing:.05em;white-space:nowrap;box-shadow:0 0 0 1.5px var(--agp-bg);pointer-events:none}
.agp-acc-ava[data-tier="pro"] .agp-acc-badge{background:linear-gradient(135deg,#60a5fa,#2563eb);color:#fff}
.agp-acc-ava[data-tier="ultra"] .agp-acc-badge{background:linear-gradient(135deg,#ffeaa8,#f5c451 45%,#cf8f10);color:#3b2300}
.agp-acc-ava[data-size="lg"]{width:42px;height:42px}.agp-acc-ava[data-size="lg"] .agp-acc-face{font-size:16px}
.agp-acc-ava[data-size="lg"][data-tier="pro"],.agp-acc-ava[data-size="lg"][data-tier="ultra"]{padding:2.5px}
.agp-acc-ava[data-size="lg"] .agp-acc-badge{top:-4px;right:-15px;height:14px;padding:0 5px;border-radius:7px;font-size:8.5px;line-height:14px}
.agp-acc-ava[data-size="sm"]{width:24px;height:24px}.agp-acc-ava[data-size="sm"] .agp-acc-face{font-size:11px}
/* 有角标时给名字留出位置；角标已表达套餐，第二行不再重复显示套餐文字 */
.agp-acc[data-tier="pro"],.agp-acc[data-tier="ultra"]{gap:15px}
.agp-acc[data-tier="pro"] .agp-acc-sub .agp-acc-plan,.agp-acc[data-tier="ultra"] .agp-acc-sub .agp-acc-plan{display:none}
.agp-acc .agp-acc-ava{transition:box-shadow .2s ease,filter .2s ease}
.agp-acc:hover .agp-acc-ava[data-tier="ultra"]{box-shadow:0 0 0 1px rgba(201,133,12,.55),0 0 12px rgba(245,196,81,.6)}
.agp-acc:hover .agp-acc-ava[data-tier="pro"]{box-shadow:0 0 10px rgba(59,130,246,.5)}
@media (prefers-reduced-motion:reduce){.agp-acc .agp-acc-ava{transition:none}}
.agp-acc-txt{display:flex;flex-direction:column;gap:2px;min-width:0;line-height:14px;text-align:start}
.agp-acc-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;color:var(--agp-fg)}
.agp-acc-sub{display:flex;align-items:center;gap:6px;font-size:10.5px;color:var(--agp-fg3)}
.agp-acc-plan{padding:0 6px;border-radius:999px;background:var(--agp-track);color:var(--agp-fg2);white-space:nowrap}
.agp-acc-bars{display:inline-flex;align-items:center;gap:3px}
.agp-acc-bar{display:inline-block;width:30px;height:4px;border-radius:2px;background:var(--agp-track);overflow:hidden}
.agp-acc-bar>i{display:block;width:0;height:100%;border-radius:2px;background:var(--agp-q)}
.agp-acc-bar[data-tone="low"]>i{background:var(--agp-warn)}
.agp-acc-bar[data-tone="crit"]>i{background:var(--agp-crit)}
.agp-acc-pct{font-variant-numeric:tabular-nums}
.agp-acc-pop{position:fixed;z-index:2147483002;display:flex;flex-direction:column;gap:10px;padding:12px;border:1px solid var(--agp-line);border-radius:12px;background:var(--agp-bg);box-shadow:var(--agp-shadow);color:var(--agp-fg);font-size:12px;line-height:1.5;animation:agp-net-in .16s ease-out}
.agp-acc-pop:focus{outline:none}
.agp-acc-pop-h{display:flex;align-items:center;gap:18px;min-width:0;padding-top:4px}
.agp-acc-pop-id{display:flex;flex-direction:column;gap:2px;min-width:0}
.agp-acc-pop-id b{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:13px;font-weight:600}
.agp-acc-mail{font:11px var(--font-mono,ui-monospace,Consolas,monospace);color:var(--agp-fg2);overflow-wrap:anywhere}
.agp-acc-row{display:flex;flex-direction:column;gap:4px}
.agp-acc-rows{display:flex;flex-direction:column;gap:10px}
.agp-acc-row-h{display:flex;align-items:baseline;justify-content:space-between;gap:8px}
.agp-acc-row-h b{font-size:11.5px;font-weight:500;color:var(--agp-fg2)}
.agp-acc-nums{font-variant-numeric:tabular-nums;color:var(--agp-fg)}
.agp-acc-track{display:block;height:5px;border-radius:3px;background:var(--agp-track);overflow:hidden}
.agp-acc-track>i{display:block;width:0;height:100%;border-radius:3px;background:var(--agp-q)}
.agp-acc-track[data-tone="low"]>i{background:var(--agp-warn)}
.agp-acc-track[data-tone="crit"]>i{background:var(--agp-crit)}
.agp-acc-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11px;color:var(--agp-fg3)}
.agp-acc-name-line{display:flex;align-items:center;gap:7px;min-width:0}.agp-acc-name-line b{flex:1;min-width:0}.agp-acc-name-line .agp-acc-plan{flex:none}
.agp-acc-plan[data-tier="pro"]{color:var(--agp-accent);background:color-mix(in srgb,var(--agp-accent) 12%,transparent)}
.agp-acc-plan[data-tier="ultra"]{color:var(--agp-src-ide);background:color-mix(in srgb,var(--agp-src-ide) 12%,transparent)}
.agp-acc-pop{overflow-y:auto;overscroll-behavior:contain}.agp-acc-row-h b{font-weight:600}.agp-acc-row+.agp-acc-row{padding-top:9px;border-top:1px solid var(--agp-line)}
.agp-acc-row[data-family="claude"] .agp-acc-track[data-tone="ok"]>i{background:var(--agp-src-ide)}
.agp-acc-up{overflow-wrap:anywhere}
.agp-acc-f{display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end}
.agp-acc-f .agp-btn:disabled{opacity:.45;cursor:default}
.agp-acc-sw{display:flex;flex-direction:column;gap:4px;padding-top:9px;border-top:1px solid var(--agp-line)}
.agp-acc-sw-h{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--agp-fg3)}
.agp-acc-sw-act{display:inline-flex;flex-wrap:wrap;justify-content:flex-end;gap:6px}.agp-acc-sw-act .agp-btn{display:inline-flex;align-items:center;gap:3px;white-space:nowrap}
/* 顶部箭头：收起当前账号信息、展开其他账号列表；再点一次返回当前账号 */
.agp-acc-more{display:flex;align-items:center;gap:6px;width:100%;padding:5px 8px;border:1px solid var(--agp-line);border-radius:8px;background:var(--agp-track);color:var(--agp-fg2);font:inherit;font-size:11.5px;cursor:pointer;text-align:start}
.agp-acc-more:hover{color:var(--agp-fg)}
.agp-acc-more .agp-ic{flex:none;opacity:.85}
.agp-acc-more-t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-acc-count{flex:none;min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:color-mix(in srgb,var(--agp-accent) 16%,transparent);color:var(--agp-accent);font:600 10.5px/18px var(--font-sans,"Segoe UI",system-ui,sans-serif);text-align:center}
/* 其他账号列表：头像 + 名称 + 一行额度，可滚动；单击选中（强调描边），双击直接二次确认 */
.agp-acc-list{display:flex;flex-direction:column;gap:2px;max-height:238px;overflow-y:auto;overscroll-behavior:contain;margin:0 -2px;padding:2px}
.agp-acc-item{display:flex;align-items:center;gap:9px;width:100%;min-width:0;padding:6px 8px;border:1px solid transparent;border-radius:8px;background:transparent;color:var(--agp-fg);font:inherit;text-align:start;cursor:pointer}
.agp-acc-item:hover:not(:disabled){background:var(--agp-track)}
.agp-acc-item[data-pick="true"]{background:color-mix(in srgb,var(--agp-accent) 10%,transparent);border-color:color-mix(in srgb,var(--agp-accent) 40%,transparent)}
.agp-acc-item:disabled{opacity:.5;cursor:default}
.agp-acc-item .agp-acc-txt{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}
.agp-acc-quota{font-size:10.5px;color:var(--agp-fg3);font-variant-numeric:tabular-nums}
.agp-acc-quota[data-tone="low"]{color:var(--agp-warn)}
.agp-acc-quota[data-tone="crit"]{color:var(--agp-crit)}
.agp-acc-confirm b{font-size:12.5px}.agp-acc-confirm .agp-note{margin:0}
.agp-acc-banner{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:11.5px;color:var(--agp-fg2)}
.agp-acc-banner[data-tone="ok"]{color:var(--agp-s-cache)}.agp-acc-banner[data-tone="crit"]{color:var(--agp-crit)}
.agp-acc-banner[data-tone="run"]::before{content:"";width:6px;height:6px;border-radius:50%;background:var(--agp-accent);animation:agp-pulse 1.6s ease-in-out infinite}
@media (prefers-reduced-motion:reduce){.agp-acc-pop{animation:none}.agp-acc-banner[data-tone="run"]::before{animation:none}}
.agp-net{position:fixed;right:16px;bottom:16px;z-index:2147483001;width:min(360px,calc(100vw - 32px));max-height:calc(100vh - 32px);display:flex;flex-direction:column;overflow:hidden;border:1px solid var(--agp-line);border-radius:12px;background:var(--agp-bg);box-shadow:var(--agp-shadow);color:var(--agp-fg);font-size:12px;line-height:1.5;animation:agp-net-in .18s ease-out}
.agp-net:focus{outline:none}
.agp-net .agp-pop-ic.agp-bad{background:color-mix(in srgb,var(--agp-crit) 16%,transparent);color:var(--agp-crit)}
.agp-net .agp-pop-ic.agp-good{background:color-mix(in srgb,var(--agp-s-cache) 16%,transparent);color:var(--agp-s-cache)}
.agp-net-b{flex:1 1 auto;min-height:0;overflow:auto;display:flex;flex-direction:column;gap:10px;padding:12px;scrollbar-width:thin}
.agp-net-steps{list-style:none;margin:0;padding:0;display:flex;flex-direction:column}
.agp-net-step{position:relative;display:flex;gap:10px;padding:0 0 10px}
.agp-net-step:last-child{padding-bottom:0}
.agp-net-step:not(:last-child)::before{content:"";position:absolute;left:9px;top:23px;bottom:3px;width:2px;border-radius:1px;background:var(--agp-line)}
.agp-net-dot{flex:0 0 auto;display:inline-grid;place-items:center;width:20px;height:20px;border-radius:50%;background:var(--agp-tile);color:var(--agp-fg3)}
.agp-net-step[data-s="ok"] .agp-net-dot{background:color-mix(in srgb,var(--agp-s-cache) 18%,transparent);color:var(--agp-s-cache)}
.agp-net-step[data-s="fail"] .agp-net-dot{background:color-mix(in srgb,var(--agp-crit) 18%,transparent);color:var(--agp-crit)}
.agp-net-step[data-s="warn"] .agp-net-dot{background:color-mix(in srgb,var(--agp-warn) 18%,transparent);color:var(--agp-warn)}
.agp-net-step[data-s="run"] .agp-net-dot{background:color-mix(in srgb,var(--agp-accent) 16%,transparent);color:var(--agp-accent)}
.agp-net-step[data-s="run"] .agp-net-dot .agp-ic{animation:agp-net-rot 1s linear infinite}
.agp-net-txt{min-width:0;display:flex;flex-direction:column;gap:1px;padding-top:1px}
.agp-net-txt b{font-size:12px;font-weight:600}
.agp-net-txt>span{color:var(--agp-fg2);overflow-wrap:anywhere}
.agp-net-txt small{font:11px var(--font-mono,ui-monospace,Consolas,monospace);color:var(--agp-fg3);overflow-wrap:anywhere}
.agp-net-step[data-s="skip"] .agp-net-txt,.agp-net-step[data-s="wait"] .agp-net-txt{opacity:.55}
.agp-net-sr{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.agp-net-man{display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:var(--agp-tile)}
.agp-net-man ol{margin:0;padding-inline-start:18px;display:flex;flex-direction:column;gap:4px;color:var(--agp-fg2)}
.agp-net-code{display:flex;flex-direction:column;gap:3px;min-width:0}
.agp-net-k{font-size:11px;color:var(--agp-fg3)}
.agp-net-cv{display:flex;align-items:flex-start;gap:6px;min-width:0}
.agp-net-cv code{flex:1 1 auto;min-width:0;padding:4px 6px;border-radius:6px;background:var(--agp-bg);font:11px var(--font-mono,ui-monospace,Consolas,monospace);white-space:pre-wrap;overflow-wrap:anywhere}
.agp-net-ask{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--agp-accent) 10%,transparent);color:var(--agp-fg)}
.agp-net-f{flex-wrap:wrap;justify-content:flex-end}
.agp-net .agp-btn:disabled{opacity:.45;cursor:default}
@keyframes agp-net-rot{to{transform:rotate(360deg)}}
@keyframes agp-net-in{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.agp-net{animation:none}.agp-net-step[data-s="run"] .agp-net-dot .agp-ic{animation:none}}
.agp-nav-kids{display:flex;flex-direction:column;gap:2px}
.agp-nav-kids[hidden]{display:none}
.agp-nav-kids>a{padding-left:28px}
.agp-nav-chev{display:flex;margin-left:auto;opacity:.7;transition:transform .15s ease}
.agp-nav [aria-expanded="false"] .agp-nav-chev{transform:rotate(-90deg)}
.agp-nav a[aria-current="page"]{background:var(--color-sidebar-muted,rgba(128,128,128,.14));color:var(--color-foreground,inherit)}
@media (prefers-reduced-motion:reduce){.agp-nav-chev{transition:none}}
/* 客户端侧栏：本插件的「代理设置 / 会话监控」已在「自定义 → Agy-Proxy」菜单里，隐藏宿主「Plugins」区里的重复入口；
   该区只剩本插件条目时连标题整块隐藏。前提是我们的菜单确实在页面上（body:has([data-agp-nav])），菜单没插上时宿主入口照常显示 */
body:has([data-agp-nav]) [data-testid="plugin-sidebar-sortable-item"]:has([data-entry-key^="${NAV_ENTRY_PREFIX}"]),
body:has([data-agp-nav]) [data-testid="plugin-sidebar-mcp-app-item"][data-entry-key^="${NAV_ENTRY_PREFIX}"],
body:has([data-agp-nav]) [data-testid="plugins-section"]:has([data-entry-key^="${NAV_ENTRY_PREFIX}"]):not(:has([data-entry-key]:not([data-entry-key^="${NAV_ENTRY_PREFIX}"]))){display:none!important}
`;

  function ensureStyle() {
    let el = document.getElementById("agp-summary-style");
    if (!el) {
      el = document.createElement("style");
      el.id = "agp-summary-style";
      (document.head || document.documentElement).appendChild(el);
    }
    if (el.textContent !== STYLE_TEXT) el.textContent = STYLE_TEXT;
  }

  /** 宿主当前是浅色还是深色主题（body 上带 dark 类即深色） */
  const isLight = () => !(document.body && document.body.classList.contains("dark"));

  // ============================================================
  // 宿主页面读取（只读：DOM 结构、React 组件属性、宿主自身的额度接口）
  // ============================================================

  const fiberOf = (el) => {
    if (!el) return null;
    const k = Object.keys(el).find((x) => x.startsWith("__reactFiber$"));
    return k ? el[k] : null;
  };

  /**
   * 窗格自己的会话 ID：从标题栏 / 输入框向上找第一个带 cascadeId 属性的 React 组件。
   * 返回 { found: true, id } 时 id 为空串表示 New Chat；found=false 表示组件结构变了（回退到地址栏）。
   */
  function cascadeIdFrom(el, maxDepth) {
    let f = fiberOf(el);
    for (let i = 0; f && i < maxDepth; i++, f = f.return) {
      const p = f.memoizedProps;
      if (p && typeof p === "object" && Object.prototype.hasOwnProperty.call(p, "cascadeId")) {
        const v = typeof p.cascadeId === "string" ? p.cascadeId : "";
        return { found: true, id: ID_RE.test(v) ? v : "" };
      }
    }
    return { found: false, id: "" };
  }

  function paneSessionId(pane, single) {
    const a = cascadeIdFrom(pane.bar, 12);
    if (state.client) {
      const boundary = pane.bar.closest(ACTIVITY_PANE);
      if (!activityVisible(pane.bar) || pane.bar.closest('[data-testid="plugin-view-title-bar"]') || pane.bar.querySelector('[data-testid="custom-view-pane-title"]')) return "";
      // 单窗格标题可能在内容容器外；分屏绝不跨越窗格寻找输入区或会话视图。
      const scope = boundary || (single ? document : null);
      if (!scope) return "";
      const allViews = scope.querySelectorAll(ACTIVITY_VIEW);
      const views = Array.from(allViews).filter(activityVisible);
      const b = cascadeIdFrom(pane.footer, 16);
      const id = views[0]?.dataset.cascadeId;
      if (allViews.length) {
        if (views.length !== 1 || !id || id === "conversation" || !ID_RE.test(id)) return "";
        if ((a.found && a.id !== id) || (b.found && b.id !== id)) return "";
        return single || a.found || b.found ? id : "";
      }
      if (boundary || !single || (a.found && b.found && a.id !== b.id)) return "";
      if (a.id === "conversation" || b.id === "conversation") return "";
    }
    if (a.found) return a.id;
    if (pane.footer) {
      const b = cascadeIdFrom(pane.footer, 16);
      if (b.found) return b.id;
    }
    // 只有一个窗格时才可以用地址栏兜底（多窗格时地址栏只代表其中一个）
    if (single) {
      const m = location.pathname.match(/^\/c\/([0-9a-zA-Z][0-9a-zA-Z_-]{5,80})\/?$/);
      return m && (!state.client || m[1] !== "conversation") ? m[1] : "";
    }
    return "";
  }

  /** 标题栏所在窗格的根：向上找第一个同时包含输入框工具栏、且只含这一个标题栏的祖先 */
  function paneRootOf(bar) {
    if (state.client) {
      const boundary = bar.closest(ACTIVITY_PANE);
      if (boundary) return boundary;
    }
    let el = bar.parentElement;
    for (let i = 0; el && i < 8; i++, el = el.parentElement) {
      if (el.querySelector(".agy-composer-footer")) {
        return el.querySelectorAll('[class*="@container/titlebar"]').length === 1 ? el : null;
      }
    }
    return null;
  }

  /** 当前所选模型（输入框工具栏的模型按钮文字） */
  function paneModelLabel(pane) {
    const root = pane.root || document;
    const btn = root.querySelector('[data-testid="model-selector-trigger"]');
    return btn ? String(btn.textContent || "").trim() : "";
  }

  /** 是否正在生成：发送按钮变成“停止”时宿主会改它的无障碍名称 */
  function paneRunning(pane) {
    const right = pane.footerRight;
    if (!right) return false;
    for (const b of right.querySelectorAll("button")) {
      if (b.closest(".agp-slot")) continue;
      const name = `${b.getAttribute("aria-label") || ""} ${b.getAttribute("data-testid") || ""} ${b.title || ""}`;
      if (/stop|cancel|停止|取消/i.test(name)) return true;
    }
    return false;
  }

  /** 在 React 树里找宿主的服务容器（core.cloudCodeService），找到后缓存 */
  let hostCore = null;
  function findHostCore() {
    if (hostCore) return hostCore;
    const rootEl = document.getElementById("root") || document.body.firstElementChild;
    if (!rootEl) return null;
    const ck = Object.keys(rootEl).find((k) => k.startsWith("__reactContainer$"));
    const start = ck ? rootEl[ck] : null;
    if (!start) return null;
    const stack = [start.stateNode && start.stateNode.current ? start.stateNode.current : start];
    const seen = new Set();
    let n = 0;
    while (stack.length && n < 300000) {
      const x = stack.pop();
      n++;
      if (!x || seen.has(x)) continue;
      seen.add(x);
      const p = x.memoizedProps;
      if (p && p.value && typeof p.value === "object") {
        try {
          const core = p.value.core;
          if (core && core.cloudCodeService && typeof core.cloudCodeService.retrieveUserQuotaSummary === "function") {
            hostCore = core;
            return core;
          }
        } catch { /* 跳过取值异常的上下文 */ }
      }
      if (x.child) stack.push(x.child);
      if (x.sibling) stack.push(x.sibling);
    }
    return null;
  }

  /** 上报用的额度分组（只保留三个白名单字段） */
  const quotaPayload = () => ({ groups: state.quota.slice(0, 32).map(({ id, five, week }) => ({ id, five, week })) });

  /** 调用宿主自己的额度查询（与菜单 View Usage 相同的接口，凭据由宿主自行处理） */
  let quotaRequest = 0;
  async function loadQuota() {
    const attempt = ++quotaRequest;
    const accountKey = AccountCore && AccountCore.accountKey(state.account);
    const core = findHostCore();
    if (!core) {
      // 不把同时加载此脚本、但从未出现聊天窗格的设置页误认作第二个账户来源。
      state.quotaError = true;
      if (state.quotaAt || state.panes.size) void publishObservation({ groups: [] });
      return;
    }
    try {
      const r = await core.cloudCodeService.retrieveUserQuotaSummary(undefined, false);
      if (attempt !== quotaRequest || state.destroyed) return;
      if (AccountCore && accountKey !== AccountCore.accountKey(state.account)) return;
      const groups = Core.normalizeQuota(r && r.response ? r.response : r);
      state.quota = groups;
      state.quotaAt = Date.now();
      state.quotaError = groups.length === 0;
      // 额度 DTO 不包含云端返回对象或令牌；账号信息走单独的 account 白名单（见 loadAccount）。
      void publishObservation(quotaPayload());
    } catch {
      if (attempt !== quotaRequest || state.destroyed) return;
      hostCore = null;
      state.quotaError = true;
      void publishObservation({ groups: [] });
    }
  }

  /**
   * 宿主页面自己的 CSRF 令牌：聊天页与语言服务器同源，宿主自己也在用它。
   * 只读窗口配置 / localStorage 里的这一项，不碰 cookie、令牌或任何凭据内容。
   */
  function hostCsrfToken() {
    try {
      const cfg = window.__APP_CONFIG__;
      if (cfg && typeof cfg.csrfToken === "string" && cfg.csrfToken) return cfg.csrfToken;
    } catch { /* 宿主没暴露配置时退回 localStorage */ }
    try {
      const t = localStorage.getItem("agy_session_csrf_token");
      if (typeof t === "string" && t) return t;
    } catch { /* 隐私模式下 localStorage 不可用 */ }
    return "";
  }

  let accountRequest = 0;
  // #210：身份读取失败时清掉上一次登录的归属，额度仍由独立的宿主接口刷新。
  function setAccount(account) {
    if (AccountCore.accountKey(state.account) !== AccountCore.accountKey(account)) {
      state.quota = []; state.quotaAt = 0; state.quotaError = true; ++quotaRequest;
      resetAccountVault();
    }
    state.account = account;
    state.accountError = !account;
    state.accountAt = account ? Date.now() : 0;
    return Boolean(account);
  }

  /**
   * 读取账号信息（本机同源只读）：只取显示名、套餐与两项额度，交给 account-core 归一化成白名单对象。
   * 失败保持 null 并记录一个标记，不打印异常堆栈（每 60 秒一次，避免刷屏）；不发往任何外部网络。
   * @returns {Promise<boolean>} 是否取到账号
   */
  async function loadAccount() {
    if (!AccountCore || state.destroyed) return false;
    // 60 秒去抖：首次加载、重新可见与 tick 同时命中时只发一次请求
    if (Date.now() - state.accountTriedAt < ACCOUNT_POLL_MS - 5000) return false;
    state.accountTriedAt = Date.now();
    const attempt = ++accountRequest;
    const token = hostCsrfToken();
    if (!token) return setAccount(null);
    try {
      const res = await fetch("/exa.language_server_pb.LanguageServerService/GetUserStatus", {
        method: "POST",
        headers: { "content-type": "application/json", "connect-protocol-version": "1", "x-codeium-csrf-token": token },
        body: "{}",
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(5000),
      });
      if (attempt !== accountRequest || state.destroyed) return false;
      if (!res || !res.ok) return setAccount(null);
      const json = await res.json();
      if (attempt !== accountRequest || state.destroyed) return false;
      const norm = AccountCore.normalizeUserStatus(json);
      setAccount(norm.ok ? norm.account : null);
      // 账号晚于额度到时补发一次观测：否则监控页要等下一轮额度（最多 60 秒）才看得到账号
      if (norm.ok && state.quota.length) void publishObservation(quotaPayload());
      return Boolean(state.account);
    } catch {
      // 未登录、接口未就绪或超时：保持 null，等下一轮
      if (attempt === accountRequest && !state.destroyed) return setAccount(null);
      return false;
    }
  }

  /** 当前桥不唯一就不发布；只向既有、已认证的本机桥发送，不修改摘要位自身的可用性状态。 */
  async function publishObservation(fields) {
    if (state.destroyed || !state.config.enabled || !observationSource || state.bridges.length !== 1) return;
    const b = state.bridges[0];
    try {
      await fetch(`http://127.0.0.1:${b.port}/v1/host-meta`, {
        method: "POST", headers: { "x-agp-token": b.token, "content-type": "application/json" },
        // 仅随额度采样发送白名单账号或明确失效的 null；子任务心跳不能续期旧身份。
        body: JSON.stringify({ source: observationSource, seq: ++observationSeq, account: AccountCore && fields.groups ? state.account : undefined, ...fields }),
        cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(5000),
      });
    } catch { /* 桥关闭或旧版本不支持时，监控使用独立空态。 */ }
  }

  /** 仅在桌面已启用可选适配器时投影当前唯一可见会话；不查找宿主模块、不加载扩展。 */
  function publishDirectCalls() {
    if (!state.client || state.bridges.length !== 1 || document.visibilityState !== "visible") return;
    const panes = Array.from(state.panes.values()).filter((p) => ID_RE.test(p.id || "") && p.bar?.isConnected && p.bar.getClientRects().length > 0);
    const id = panes.length === 1 ? panes[0].id : "";
    let calls = null;
    try {
      const adapter = window.__agyNativeAdapter;
      if (id && adapter?.active === true && window.__agyPowertools?.settings?.enabled === true && typeof adapter.store === "function" && typeof Core.directSubagentCalls === "function") {
        const summaries = adapter.store()?.getState?.()?.trajectorySummaries?.summaries;
        calls = Core.directSubagentCalls(summaries, id);
      }
    } catch { /* 宿主升级或适配器卸载时清空该来源的旧结果。 */ }
    void publishObservation({ calls: calls && { sessionId: id, rows: calls.rows, partial: true } });
  }

  // ============================================================
  // 插件数据桥（本机回环 + 随机令牌；地址由主进程钩子从登记文件读出后下发）
  // ============================================================

  /** soft=true：失败时不把数据桥标记为断开（用于可选接口，例如旧版插件没有 /v1/periods 时会返回 404） */
  async function bridgeFetch(path, body, soft) {
    const list = state.bridges;
    for (let i = 0; i < list.length; i++) {
      const idx = (state.bridgeIdx + i) % list.length;
      const b = list[idx];
      if (!b || !Number.isInteger(b.port) || typeof b.token !== "string") continue;
      try {
        const res = await fetch(`http://127.0.0.1:${b.port}${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: body === undefined ? { "x-agp-token": b.token } : { "x-agp-token": b.token, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
          cache: "no-store",
          credentials: "omit",
          signal: AbortSignal.timeout(5000),
        });
        if (!res.ok) continue;
        const json = await res.json();
        if (state.bridges !== list || state.destroyed) return null;
        state.bridgeIdx = idx;
        state.bridgeDown = false;
        return json;
      } catch { /* 换下一个数据桥 */ }
    }
    if (!soft && state.bridges === list) state.bridgeDown = true;
    return null;
  }

  function applyConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    // 正在编辑字段时以本地为准，避免轮询结果把刚勾选的项覆盖回去
    if (state.pendingSave) return;
    // 数据桥就绪前暂存的改动：合并到刚加载的设置上，随后立即提交（见 saveConfig）
    const deferred = deferredPatch;
    deferredPatch = null;
    const next = Core.sanitizeConfig(deferred ? { ...cfg, ...deferred } : cfg);
    confirmedConfig = Core.sanitizeConfig(cfg);
    state.configLoaded = true;
    const layoutSig = () => [floatOn("title"), floatOn("usage"), placementOf("title"), placementOf("usage")].join("|");
    const floatBefore = layoutSig();
    state.config = next;
    if (state.open && (!next.enabled || !next.clientMcpDetail)) clearMcp(state.open);
    // 固定显示：设置确认加载后展开一次进度与子智能体侧卡；用户随后手动隐藏（图标 / Esc）则保持隐藏，直到再次点击图标；关闭固定显示后，下次开启再次生效
    if (state.client) {
      if (state.config.clientRailPinned === true) { if (!state.rail.pinApplied) { state.rail.pinApplied = true; state.rail.open = true; } }
      else state.rail.pinApplied = false;
    }
    // 悬浮设置变化（例如在监控页改的）时，摘要位需要重新落脚与适配
    if (layoutSig() !== floatBefore && state.panes.size) {
      for (const p of state.panes.values()) p.needFit = true;
      queueScan();
    }
    // 暂存改动里含语言时，本地已按新语言显示，不用旧设置的语言覆盖
    if (!state.langPinned && typeof cfg.lang === "string" && !(deferred && "clientUiLang" in deferred)) state.lang = Core.resolveLang(cfg.lang);
    if (deferred) { const keys = Object.keys(deferred); setTimeout(() => { if (!state.destroyed) saveConfig(...keys); }, 0); }
  }

  /** 拉取某个会话的数值；结果按会话 ID 存放，迟到的旧会话结果不会显示到已切换的窗格上 */
  const inflight = new Map();
  function loadSession(id) {
    if (!id) return Promise.resolve();
    if (inflight.has(id)) return inflight.get(id);
    const p = (async () => {
      const json = await bridgeFetch(`/v1/session?id=${encodeURIComponent(id)}`);
      if (json && json.session && json.session.id === id) {
        state.sessions.set(id, { data: json.session, at: Date.now() });
        if (state.sessions.size > 80) state.sessions.delete(state.sessions.keys().next().value);
        applyConfig(json.config);
      }
    })().finally(() => { if (inflight.get(id) === p) inflight.delete(id); });
    inflight.set(id, p);
    return p;
  }

  async function loadToday() {
    const json = await bridgeFetch("/v1/today");
    if (json && json.today) { state.today = json.today; state.todayAt = Date.now(); }
  }

  /** 拉取区间用量；失败时保留上次结果，页面按 bridgeDown 提示 */
  async function loadPeriods() {
    // soft：旧版数据桥没有该接口（404）时不能连带把“今天”等已有接口也判成断开
    const json = await bridgeFetch("/v1/periods", undefined, true);
    if (json && json.periods) { state.periods = json.periods; state.periodsAt = Date.now(); state.periodsFailed = false; }
    else state.periodsFailed = true;
  }

  async function loadConfig() {
    const json = await bridgeFetch("/v1/config");
    if (!json?.config) return;
    const v1 = state.client && json.activityRailV1 === true;
    if (v1 !== state.rail.v1) {
      state.rail.v1 = v1;
      resetRail();
      if (state.open) { state.open.breakdownKey = ""; void loadBreakdown(); }
    }
    applyConfig(json.config);
  }

  /**
   * 保存摘要设置；只写本次改动的项（keys 为 style / unit / titleFields / usageFields），
   * 避免切换风格时把字段清单等默认值也写进用户设置。连续操作合并成一次写入。
   */
  let saveTimer = 0;
  const dirtyKeys = new Set();
  let saveQueue = Promise.resolve();
  let saveRevision = 0;
  function saveConfig(...keys) {
    // 多个数据桥同时存在时无法确定写给谁：保持原有的回滚与提示
    if (state.client && state.bridges.length > 1) {
      state.config = Core.sanitizeConfig(confirmedConfig); state.note = bridgeDownText(); return;
    }
    // 数据桥还没就绪（启动后约 2 秒内）或暂时断开：先暂存改动并保留界面上的新值，就绪后由 applyConfig 提交
    if (state.client && !state.configLoaded) {
      const all = configValues(state.config);
      deferredPatch = Object.assign(deferredPatch || {}, Object.fromEntries(keys.filter((k) => k in all).map((k) => [k, all[k]])));
      state.note = L("savePending");
      return;
    }
    keys.forEach((k) => dirtyKeys.add(k));
    const rev = ++saveRevision;
    state.pendingSave = true;
    clearTimeout(saveTimer);
    saveTimer = window.setTimeout(async () => {
      const all = configValues(state.config);
      const patch = {};
      for (const k of dirtyKeys) patch[k] = all[k];
      dirtyKeys.clear();
      // 连续保存按用户顺序提交，旧响应不得覆盖新一轮勾选或排序。
      const bridges = state.bridges;
      const result = saveQueue.then(() => !state.destroyed && bridges === state.bridges ? bridgeFetch("/v1/config", patch) : null);
      saveQueue = result.then(() => {}, () => {});
      const json = await result;
      if (rev !== saveRevision || state.destroyed) return;
      state.pendingSave = false;
      if (json && json.config) applyConfig(json.config);
      else {
        // 不把一次失败的乐观编辑留成看似保存成功的配置。
        state.config = Core.sanitizeConfig(confirmedConfig);
        state.note = bridgeDownText();
        await loadConfig();
      }
      renderAll();
    }, 400);
  }

  /** 可写回数据桥的全部设置项（字段清单序列化为 id 数组）；保存时只取本次改动的键组成补丁 */
  function configValues(c) {
    return {
        style: c.style,
        unit: c.unit,
        titleFields: Core.serializeFields(c.titleFields),
        usageFields: Core.serializeFields(c.usageFields),
        // 桌面客户端独立保存的几项：会话概览与额度与用量各自的放置位置、两组字段
        clientTitlePlacement: c.clientTitlePlacement,
        clientUsagePlacement: c.clientUsagePlacement,
        clientTitleFields: Core.serializeFields(c.clientTitleFields),
        clientUsageFields: Core.serializeFields(c.clientUsageFields),
        // 悬浮与自动展开右侧栏（布尔）
        clientTitleFloat: c.clientTitleFloat,
        clientUsageFloat: c.clientUsageFloat,
        clientAutoSide: c.clientAutoSide,
        clientRailPinned: c.clientRailPinned,
        // 步骤内 MCP 调用详情开关（布尔）
        clientMcpDetail: c.clientMcpDetail,
        // 联网同步价目开关（布尔）
        priceSync: c.priceSync,
        // 客户端面板语言（auto / zh / en / ru）
        clientUiLang: c.clientUiLang,
    };
  }

  /** 只有 IDE 可以使用 IDE 窗口动作；桌面没有已验证的导航工具时不发跨端请求。 */
  async function sendAction(type, id) {
    if (state.client) return null;
    const payload = id ? { type, id } : { type };
    const body = JSON.stringify(payload);
    const targets = state.bridges;
    const results = await Promise.all(targets.map(async (b) => {
      try {
        const res = await fetch(`http://127.0.0.1:${b.port}/v1/action`, {
          method: "POST",
          headers: { "x-agp-token": b.token, "content-type": "application/json" },
          body,
          cache: "no-store",
          credentials: "omit",
          signal: AbortSignal.timeout(5000),
        });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    }));
    const any = results.some((r) => r && r.ok);
    return any ? { ok: true, handled: results.some((r) => r && r.handled) } : null;
  }

  // ============================================================
  // 摘要按钮（四种风格共用一套分段结构，差别只在 CSS 与分段内部元素）
  // ============================================================

  const lab = (t) => (t ? h("span", { class: "agp-lab", text: t }) : null);
  const num = (t) => h("span", { class: "agp-num", text: t });
  const meter = (frac) => h("span", { class: "agp-meter", "aria-hidden": "true" }, h("i", { style: { width: `${Math.round(frac * 100)}%` } }));

  /** D 风格的图标态：环形进度展示当前分组两项额度中较低的一项 */
  function ring(frac) {
    const ns = "http://www.w3.org/2000/svg";
    const r = 6;
    const c = 2 * Math.PI * r;
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "agp-ring");
    svg.setAttribute("viewBox", "0 0 16 16");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("data-tone", Core.quotaTone(frac));
    for (const [cls, dash] of [["agp-bg", null], ["agp-fg", `${(c * frac).toFixed(2)} ${c.toFixed(2)}`]]) {
      const el = document.createElementNS(ns, "circle");
      el.setAttribute("class", cls);
      el.setAttribute("cx", "8");
      el.setAttribute("cy", "8");
      el.setAttribute("r", String(r));
      if (dash) el.setAttribute("stroke-dasharray", dash);
      svg.appendChild(el);
    }
    return svg;
  }

  /** 单个分段的完整形态与简写形态（简写为 null 表示无法再缩短） */
  function segParts(kind, id, v, style) {
    if (kind === "title" && id === "io") {
      if (style === "c") return { full: [v.pre ? lab(v.pre) : null, icon("up", 12), num(v.in), icon("down", 12), num(v.out)], short: null };
      return { full: [v.pre ? lab(v.pre) : null, lab(L("lab_input")), num(v.in), lab("·"), lab(L("lab_output")), num(v.out)], short: [v.pre ? lab(v.pre) : null, num(v.in), lab("/"), num(v.out)] };
    }
    const f = Core.FIELDS[kind][id];
    const value = () => [toneIcon(v.tone), num(v.val), v.unit ? lab(v.unit) : null];
    const valueShort = () => [toneIcon(v.tone), num(v.val)];
    if (style === "c") return { full: [icon(f.icon, 13), ...value()], short: v.unit ? [icon(f.icon, 13), ...valueShort()] : null };
    // 进度条风格放不下时先去掉进度条、保留数字（数字比条形更能一眼读出）
    if (style === "d" && typeof v.frac === "number") return { full: [lab(v.lab), meter(v.frac), ...value()], short: [lab(v.lab), ...valueShort()] };
    return { full: [lab(v.lab), ...value()], short: v.unit ? [lab(v.lab), ...valueShort()] : null };
  }

  /**
   * New Chat 判定：宿主给空会话也分配了 cascadeId，所以以“该会话还没有任何生成记录”为准；
   * 新会话 ID 的数据还没取回时不算 New Chat（显示 —），避免切换会话时摘要闪烁。
   */
  function paneIsNew(pane) {
    if (!pane.id) return true;
    const cached = state.sessions.get(pane.id);
    return Boolean(cached && !(cached.data && cached.data.reqs > 0));
  }

  /** 会话摘要不显示的情形：仅客户端没有可用数据桥。New Chat 不再隐藏，改显示「今日」全部会话的合计（见 todayBody） */
  function sessionUnavailable(pane) {
    return state.client && state.bridges.length === 0;
  }

  /**
   * 用量面板当前生效的区间：用户点过区间按钮就按所选；没点过（自动）时，新会话看今天、已有对话记录的会话看本会话。
   * 当前会话是新会话时没有“本会话”数据，回落到今天。
   */
  function effectivePeriod(o, isNew) {
    if (PERIODS.includes(o.period)) return o.period;
    if (o.period === "session" && !isNew) return "session";
    return isNew ? "today" : "session";
  }

  /** 区间汇总：优先用 /v1/periods；旧版数据桥没有该接口时，“今天”回落到 /v1/today */
  function rangeData(period) {
    const p = state.periods && state.periods.periods ? state.periods.periods[period] : null;
    return p || (period === "today" ? state.today : null);
  }

  /** 摘要取值所需的上下文 */
  function valueCtx(pane) {
    const groupId = Core.groupIdForModel(paneModelLabel(pane), state.quota);
    // 口径 A：会话与今日的合计并入内置模型的语义优化消耗（第三方不并入），摘要位与弹层取同一份
    return { lang: state.lang, unit: state.config.unit, session: sessionData(pane), today: todayData(), quota: state.quota, groupId, isNew: paneIsNew(pane) };
  }

  /** 本会话数据（已并入内置语义优化）；没有会话记录时原样返回（新对话走今日视图） @param {any} pane */
  function sessionData(pane) {
    const cached = pane && pane.id ? state.sessions.get(pane.id) : null;
    const s = cached ? cached.data : null;
    const u = optOf(pane);
    return s && s.totals ? Core.mergeOptBuiltin(s, builtinOf(u && u.session)) : s;
  }
  /** 今日数据（已并入内置语义优化） */
  function todayData() {
    return state.today ? Core.mergeOptBuiltin(state.today, builtinOf(optToday())) : state.today;
  }
  /** 区间数据（已并入内置语义优化）：会话 / 今天 / 近 3 / 7 / 30 天 @param {any} pane @param {string} period */
  function periodData(pane, period) {
    if (period === "session") return sessionData(pane);
    const base = rangeData(period);
    if (!base) return base;
    const u = optOf(pane) || (period === "today" ? { today: optToday() } : null);
    const a = u ? (period === "today" ? u.today : (u.ranges || {})[period]) : null;
    return Core.mergeOptBuiltin(base, builtinOf(a));
  }

  /** 生成摘要按钮内容；返回 { nodes, aria, key }，key 用于跳过无变化的重绘 */
  function buildChip(kind, pane) {
    const ctx = valueCtx(pane);
    const style = state.config.style;
    const list = fieldList(kind);
    // 桌面数据桥缺失或归属不明时只显示页面自己测得的额度。
    const noBridge = state.client && state.bridges.length === 0;
    const segs = [];
    const arias = [];
    // 悬浮状态影响摘要位样式（at-bar / 仅图标），必须进入缓存键，否则切换悬浮后不会重绘
    const keyParts = [kind, style, state.lang, ctx.unit, pane.running ? 1 : 0, isLight() ? 1 : 0, floatOn(kind) ? 1 : 0];
    let prevGroup = "";
    let order = 0;
    for (const item of list) {
      if (!item.on) continue;
      if (noBridge && Core.needsBridge(kind, item.id)) continue;
      const v = Core.fieldValue(kind, item.id, ctx);
      if (!v) continue;
      order += 1;
      const g = Core.FIELDS[kind][item.id].group || "";
      const div = kind === "usage" && prevGroup && g !== prevGroup;
      prevGroup = g;
      const parts = segParts(kind, item.id, v, style);
      const seg = h("span", { class: `agp-seg${div ? " agp-div" : ""}`, "data-p": order, "data-tone": v.tone && v.tone !== "normal" ? v.tone : null },
        h("span", { class: "agp-f" }, parts.full),
        parts.short ? h("span", { class: "agp-s" }, parts.short) : null);
      segs.push(seg);
      arias.push(v.aria);
      keyParts.push(item.id, v.val, v.in || "", v.out || "", v.tone || "", typeof v.frac === "number" ? v.frac.toFixed(3) : "");
    }
    let iconNode;
    if (kind === "title") iconNode = icon("graph", 16);
    else {
      const cur = state.quota.find((g) => g.id === ctx.groupId);
      const fracs = cur ? [cur.five, cur.week].filter((s) => s && typeof s.frac === "number").map((s) => s.frac) : [];
      const worst = fracs.length ? Math.min(...fracs) : null;
      keyParts.push("w", worst === null ? "" : worst.toFixed(3));
      if (style === "d" && worst !== null) iconNode = ring(worst);
      else iconNode = h("span", { "data-tone": worst === null ? null : Core.quotaTone(worst) }, icon("dashboard", 16, "agp-tn"));
    }
    const name = L(kind === "title" ? "overview" : "usage");
    const sep = state.lang === "zh" ? "，" : ", ";
    const runText = kind === "title" && pane.running ? `${sep}${L("running")}` : "";
    const aria = `${name}${state.lang === "zh" ? "：" : ": "}${arias.join(sep) || L("none")}${runText}${state.lang === "zh" ? "。" : ". "}${L("expand")}`;
    return { segs, iconNode, aria, key: keyParts.join("|") };
  }

  // 配置可能先于宿主 DOM 到达；样式、测量和诊断只认当前实际挂载位置。
  function slotHome(pane, slot) {
    if (!slot.isConnected) return "none";
    if (pane.footer?.isConnected && slot.parentElement === pane.footerLeft) return "left";
    if (pane.footer?.isConnected && slot.parentElement === pane.footerRight) return "right";
    const parent = state.client ? pane.toolbar?.parentElement : pane.barLeft;
    return slot.parentElement === parent ? "bar" : "none";
  }

  function renderChip(kind, pane) {
    const slot = kind === "title" ? pane.titleSlot : pane.usageSlot;
    const home = slotHome(pane, slot);
    if (home === "none") return false;
    // 两个面板都悬浮时合并到会话概览的图标，额度摘要位不再单独显示
    // 会话概览因数据桥不可用被隐藏时，额度摘要位仍单独显示（额度来自宿主，不依赖桥），避免两个入口同时消失
    const hide = !state.config.enabled || (kind === "title" && sessionUnavailable(pane)) || (kind === "usage" && mergedOn() && !sessionUnavailable(pane));
    if (hide) {
      if (!slot.hidden || slot.firstChild) { slot.hidden = true; slot.replaceChildren(); }
      slot.dataset.key = "";
      return false;
    }
    const chip = buildChip(kind, pane);
    const open = state.open && state.open.pane === pane && state.open.kind === kind;
    const key = `${chip.key}|${home}|${open ? 1 : 0}`;
    if (slot.dataset.key === key && slot.firstChild) return false;
    slot.dataset.key = key;
    // 摘要位挂在窗格标题栏（titlebar / dock）时用 at-bar 样式；挂在输入框内（composer / model 位置）不用
    const atBar = state.client && home === "bar";
    slot.className = `agp-scope agp-slot agp-k-${kind} agp-style-${state.config.style}${isLight() ? " agp-light" : ""}${atBar ? " agp-at-bar" : ""}`;
    const hadFocus = slot.contains(document.activeElement);
    const btn = h("button", {
      type: "button",
      class: "agp-sum",
      "aria-label": chip.aria,
      title: L(kind === "title" ? "overview" : "usage"),
      "aria-haspopup": "dialog",
      "aria-expanded": open ? "true" : "false",
      onclick: (e) => { e.stopPropagation(); togglePop(kind, pane); },
    },
    kind === "title" && pane.running ? h("span", { class: "agp-run", "aria-hidden": "true" }) : null,
    h("span", { class: "agp-segs" }, chip.segs),
    h("span", { class: "agp-ico", "aria-hidden": "true" }, chip.iconNode));
    // 进度 / 子智能体图标已独立成标题栏「Open IDE」旁的摘要位（见 renderRailIcons），这里只放摘要按钮
        slot.replaceChildren(btn);
    slot.hidden = false;
    if (hadFocus) btn.focus({ preventScroll: true });
    return true;
  }

  // ============================================================
  // 自适配：完整 → 简写 → 从末尾逐段收起 → 收成图标 → 隐藏
  // ============================================================

  const px = (v) => parseFloat(v) || 0;
  const widthOf = (el) => (el ? el.getBoundingClientRect().width : 0);

  /** 标题行可给摘要的宽度：标题至少保留 TITLE_MIN（或标题本身更短时的实际宽度） */
  function titleBudget(pane) {
    const left = pane.barLeft;
    const cs = getComputedStyle(left);
    const gap = px(cs.columnGap);
    let others = 0;
    for (const c of left.children) {
      if (c === pane.titleSlot || c === pane.crumb) continue;
      others += widthOf(c) + gap;
    }
    const crumbList = pane.crumb ? pane.crumb.querySelector("ol") || pane.crumb : null;
    const crumbNatural = crumbList ? crumbList.scrollWidth : 0;
    const toolbar = pane.bar.querySelector('[data-testid="pane-titlebar-toolbar"]');
    return pane.bar.clientWidth - widthOf(toolbar) - px(cs.paddingLeft) - px(cs.paddingRight) - others - Math.min(crumbNatural, TITLE_MIN) - gap - 10;
  }

  /**
   * 客户端“标题栏最右侧”可给某个摘要位的宽度：标题至少保留 TITLE_MIN，窗格工具栏（⋮ / Open IDE）不被挤压，
   * 再扣掉另一个摘要位当前占的宽度（两者都放在工具栏左侧）。
   */
  function barBudget(pane, slot) {
    const bar = pane.bar;
    const cs = getComputedStyle(bar);
    const toolbar = bar.querySelector('[data-testid="pane-titlebar-toolbar"]');
    let leftNeed = 0;
    const left = pane.barLeft;
    if (left) {
      const lcs = getComputedStyle(left);
      const gap = px(lcs.columnGap);
      for (const c of left.children) {
        if (c === pane.crumb) continue;
        const w = widthOf(c);
        if (w > 0) leftNeed += w + gap;
      }
      const crumbList = pane.crumb ? pane.crumb.querySelector("ol") || pane.crumb : null;
      leftNeed += Math.min(crumbList ? crumbList.scrollWidth : 0, TITLE_MIN) + px(lcs.paddingLeft) + px(lcs.paddingRight);
    }
    const other = slot === pane.titleSlot ? pane.usageSlot : pane.titleSlot;
    const otherW = other.hidden || other.parentElement !== bar ? 0 : widthOf(other) + 4;
    // #222：没有 Open IDE 按钮时，进度入口独占标题栏宽度；挂在工具栏内时已包含在工具栏测量值里。
    const rail = pane.railSlot;
    const railW = !rail.hidden && rail.parentElement === bar ? widthOf(rail) + 4 : 0;
    return bar.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight) - widthOf(toolbar) - leftNeed - otherW - railW - 12;
  }

  /** 输入框工具栏可给摘要的宽度：左侧控件保持自然宽度，不挤压模型选择；客户端“输入框”位置时两个摘要位共用右侧 */
  function usageBudget(pane, slot = pane.usageSlot) {
    const foot = pane.footer;
    const cs = getComputedStyle(foot);
    let leftNatural = 0;
    const left = pane.footerLeft;
    if (left) {
      const lcs = getComputedStyle(left);
      const gap = px(lcs.columnGap);
      for (const c of left.children) {
        const w = widthOf(c);
        if (w > 0) leftNatural += w + gap;
      }
    }
    let rightOthers = 0;
    const rcs = getComputedStyle(pane.footerRight);
    for (const c of pane.footerRight.children) {
      if (c === pane.usageSlot || c === pane.titleSlot) continue;
      const w = widthOf(c);
      if (w > 0) rightOthers += w + px(rcs.columnGap);
    }
    const other = slot === pane.titleSlot ? pane.usageSlot : pane.titleSlot;
    const otherW = other.hidden || other.parentElement !== pane.footerRight ? 0 : widthOf(other) + px(rcs.columnGap);
    return foot.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight) - px(cs.columnGap) - leftNatural - rightOthers - otherW - 6;
  }

  /** 桌面客户端里摘要位的落脚处：left=输入框左组里模型按钮之后；right=输入框右组最前面；bar=窗格标题栏。model 位置找不到模型按钮时回落到 right */
  function clientHome(pane, kind) {
    const p = placementOf(kind);
    if (p === "model") return modelAnchor(pane) ? "left" : "right";
    return p === "composer" ? "right" : "bar";
  }

  /** 模型按钮所在的、直接挂在输入框左组下的那一层节点（摘要位插在它后面）；左组或模型按钮不存在时返回 null */
  function modelAnchor(pane) {
    const left = pane.footerLeft;
    let el = left ? left.querySelector('[data-testid="model-selector-trigger"]') : null;
    while (el && el.parentElement !== left) el = el.parentElement;
    return el || null;
  }

  /** 模型旁可给摘要的宽度：左组（flex-1）扣掉原有控件的自然宽度，不挤压模型按钮；两个摘要位共用 */
  function modelBudget(pane, slot) {
    const left = pane.footerLeft;
    if (!left) return 0;
    const cs = getComputedStyle(left);
    const gap = px(cs.columnGap);
    let used = 0;
    for (const c of left.children) {
      if (c === pane.titleSlot || c === pane.usageSlot) continue;
      const w = widthOf(c);
      if (w > 0) used += w + gap;
    }
    const other = slot === pane.titleSlot ? pane.usageSlot : pane.titleSlot;
    const otherW = other.hidden || other.parentElement !== left ? 0 : widthOf(other) + gap;
    return left.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight) - used - otherW - 6;
  }

  function fitSlot(slot, budgetFn) {
    const sumEl = slot.querySelector(".agp-sum");
    if (!sumEl) return "none";
    // 先收起摘要测量宿主控件的自然宽度，避免“摘要挤小了模型按钮 → 预算又变大”的循环
    slot.hidden = true;
    const budget = Math.floor(budgetFn());
    slot.hidden = false;
    slot.classList.remove("agp-icon");
    const segs = Array.from(slot.querySelectorAll(".agp-seg")).sort((a, b) => Number(b.dataset.p) - Number(a.dataset.p));
    segs.forEach((s) => { s.hidden = false; s.classList.remove("agp-short"); });
    // 摘要位里除摘要按钮外的控件（如侧卡开关）也占宽度
    const extra = Array.from(slot.children).filter((c) => c !== sumEl).reduce((s, c) => s + c.offsetWidth, 0);
    const fits = () => sumEl.offsetWidth + extra <= budget;
    const shown = () => slot.querySelectorAll(".agp-seg:not([hidden])").length;
    slot.dataset.fit = "";
    if (segs.length > 0) {
      if (fits()) return (slot.dataset.fit = `full:${shown()}`);
      for (const s of segs) {
        if (!s.querySelector(".agp-s")) continue;
        s.classList.add("agp-short");
        if (fits()) return (slot.dataset.fit = `short:${shown()}`);
      }
      for (const s of segs.slice(0, -1)) {
        s.hidden = true;
        if (fits()) return (slot.dataset.fit = `keep:${shown()}`);
      }
    }
    slot.classList.add("agp-icon");
    if (fits()) return (slot.dataset.fit = "icon");
    slot.hidden = true;
    return (slot.dataset.fit = "hidden");
  }

  function fitPane(pane) {
    const fitOne = (slot, kind) => {
      if (!slot.firstChild) return;
      const home = slotHome(pane, slot);
      if (home === "none") return;
      if (floatOn(kind)) { slot.hidden = false; slot.classList.add("agp-icon"); return; }
      const budget = home === "left" ? modelBudget : home === "right" ? usageBudget : state.client ? barBudget : titleBudget;
      fitSlot(slot, () => budget(pane, slot));
    };
    // 桌面端两项可能共用一个容器：先给概览分配宽度，再把剩余宽度交给额度。
    const usageWasHidden = pane.usageSlot.hidden;
    if (state.client) pane.usageSlot.hidden = true;
    try { fitOne(pane.titleSlot, "title"); }
    finally { if (state.client) pane.usageSlot.hidden = usageWasHidden; }
    fitOne(pane.usageSlot, "usage");
  }

  // ============================================================
  // 展开面板的小部件
  // ============================================================

  const tok = (v) => Core.formatTokens(v, state.config.unit);
  const isNum = (v) => typeof v === "number" && Number.isFinite(v);

  function tile({ ic, cls = "agp-k-acc", label, value, unit = "", sub = "", sm = false }) {
    return h("div", { class: `agp-tile${sm ? " agp-sm" : ""}` },
      h("div", { class: "agp-tile-k" }, icon(ic, 14, cls), h("span", { text: label })),
      h("div", { class: "agp-tile-v" }, value, unit && value !== "—" ? h("small", { text: unit }) : null),
      sub ? h("div", { class: "agp-tile-s", text: sub }) : null);
  }

  /**
   * 页脚「打开完整监控」按钮：IDE 交给插件命令打开监控面板；客户端在客户端内部打开左侧栏「Agy-Proxy · 会话监控」视图
   * （与侧栏菜单同一路由，见 openNavView），取代原来只给一段手动操作提示的文字。
   */
  const monitorButton = () => h("button", { type: "button", class: "agp-btn", "data-act": "monitor", "data-fkey": "monitor", title: state.client ? L("openMonitorHint") : null }, icon("open", 14), L("openMonitor"));

  const secH = (ic, title, aux, extra) => h("div", { class: "agp-sec-h" }, icon(ic, 14), h("span", { text: title }), h("span", { class: "agp-grow" }), extra || null, aux ? h("span", { class: "agp-aux", text: aux }) : null);
  const lg = (color, name, val) => h("span", { class: "agp-lg" }, h("i", { class: "agp-dot", style: { background: `var(${color})` } }), h("span", { class: "agp-nm", text: name }), h("span", { class: "agp-vl", text: val }));

  /** 构成条：按比例分配宽度，段间 2px 间隙 */
  function flexStack(parts, label) {
    const el = h("div", { class: "agp-stack", role: "img", "aria-label": label });
    for (const p of parts) if (isNum(p.v) && p.v > 0) el.appendChild(h("i", { style: { flex: `${p.v} 1 0`, background: `var(${p.c})` } }));
    return el;
  }

  /** 三段 Token 构成（输入 / 缓存读取 / 输出）：条 + 带数值的图例 */
  function composition(t, label) {
    const empty = !t || !(isNum(t.input) || isNum(t.cache) || isNum(t.output));
    return [
      empty ? null : flexStack([{ v: t.input, c: "--agp-s-in" }, { v: t.cache, c: "--agp-s-cache" }, { v: t.output, c: "--agp-s-out" }], label),
      h("div", { class: "agp-legend" },
        lg("--agp-s-in", L("input"), empty ? "—" : tok(t.input)),
        lg("--agp-s-cache", L("cacheRead"), empty ? "—" : tok(t.cache)),
        lg("--agp-s-out", L("output"), empty ? "—" : tok(t.output))),
    ];
  }

  /** 逐轮柱图：底部对齐，悬停或聚焦显示该轮数值 */
  function barsChart(s) {
    const turns = s && Array.isArray(s.turns) ? s.turns : [];
    if (turns.length === 0) return h("p", { class: "agp-note", text: L("noData") });
    const max = Math.max(1, ...turns.map((x) => (x.input || 0) + (x.cache || 0) + (x.output || 0)));
    const hp = (v) => `${(((v || 0) / max) * 100).toFixed(2)}%`;
    const tip = h("div", { class: "agp-vt", hidden: true });
    const wrap = h("div", { class: "agp-bars" });
    const show = (bar, x) => {
      tip.replaceChildren(
        h("b", { text: L("turnN", { n: x.n }) }),
        h("div", { text: `${L("input")} ${Core.formatCount(x.input)} · ${L("cacheRead")} ${Core.formatCount(x.cache)}` }),
        h("div", { text: `${L("output")} ${Core.formatCount(x.output)} · ${Core.formatSpeed(x.tps)} tok/s` }),
        h("div", { text: `${L("ttft")} ${Core.formatSeconds(x.ttftMs)} s${x.model ? ` · ${x.model}` : ""}` }));
      tip.hidden = false;
      const wr = wrap.getBoundingClientRect();
      const br = bar.getBoundingClientRect();
      const tw = tip.offsetWidth;
      tip.style.left = `${Math.max(0, Math.min(wr.width - tw, br.left - wr.left + br.width / 2 - tw / 2))}px`;
    };
    const hide = () => { tip.hidden = true; };
    for (const x of turns) {
      const aria = `${L("turnN", { n: x.n })}: ${L("input")} ${Core.formatCount(x.input)}, ${L("cacheRead")} ${Core.formatCount(x.cache)}, ${L("output")} ${Core.formatCount(x.output)}`;
      const bar = h("button", { type: "button", class: "agp-bar", "aria-label": aria },
        h("i", { style: { height: hp(x.input), background: "var(--agp-s-in)" } }),
        h("i", { style: { height: hp(x.cache), background: "var(--agp-s-cache)" } }),
        h("i", { style: { height: hp(x.output), background: "var(--agp-s-out)" } }));
      bar.addEventListener("pointerenter", () => show(bar, x));
      bar.addEventListener("pointerleave", hide);
      bar.addEventListener("focus", () => show(bar, x));
      bar.addEventListener("blur", hide);
      wrap.appendChild(bar);
    }
    wrap.appendChild(tip);
    // 横轴与柱子同列排布：只在首尾两列标轮次，柱子少时标签也对齐到实际柱位
    const axis = h("div", { class: "agp-bars-x", "aria-hidden": "true" });
    turns.forEach((x, i) => {
      const edge = i === 0 || i === turns.length - 1;
      axis.appendChild(h("span", { class: i === turns.length - 1 && i > 0 ? "agp-end" : null, text: edge ? `#${x.n}` : "" }));
    });
    return [wrap, axis];
  }

  /** 额度一行：图标 + 名称、进度条、百分比（偏低/告急带图标）、重置时间 */
  function qrow(ic, label, slot) {
    if (!slot || !isNum(slot.frac)) {
      return h("div", { class: "agp-qrow" }, h("span", { class: "agp-ql" }, icon(ic, 13), label), h("span", { class: "agp-qbar" }), h("span", { class: "agp-qp", text: "—" }));
    }
    const tone = Core.quotaTone(slot.frac);
    const p = Math.round(slot.frac * 100);
    const reset = slot.frac >= 0.999 ? L("full") : Core.formatReset(slot.resetMs, Date.now(), state.lang);
    const toneText = tone === "error" ? L("critQuota") : tone === "warn" ? L("lowQuota") : "";
    return h("div", { class: "agp-qrow", "data-tone": tone },
      h("span", { class: "agp-ql" }, icon(ic, 13), label),
      h("span", { class: "agp-qbar", role: "img", "aria-label": `${label} ${p}%${toneText ? ` ${toneText}` : ""}` }, h("i", { style: { width: `${p}%` } })),
      h("span", { class: "agp-qp" }, toneIcon(tone), `${p}%`),
      h("span", { class: "agp-qr", text: [toneText, reset].filter(Boolean).join(" · ") }));
  }

  /** 语言切换：中 → 英 → 俄循环；客户端写入桌面设置（重启后保留），IDE 聊天页只改本页面的显示语言；都不影响宿主语言 */
  const LANG_ORDER = ["zh", "en", "ru"];
  const LANG_CODE = { zh: "中", en: "EN", ru: "RU" };
  function langButton() {
    const label = `${L("switchLanguage")} · ${L("langName")}`;
    return h("button", { type: "button", class: "agp-ib agp-lang", "data-act": "lang", "data-fkey": "lang", "aria-label": label, title: label },
      icon("globe", 16), h("span", { class: "agp-lang-code", "aria-hidden": "true", text: LANG_CODE[state.lang] || "EN" }));
  }

  /** 面板头部：图标、标题、副标题、语言、（底部面板）刷新、自定义、关闭 */
  function popHead(kind, pane) {
    const isTop = kind === "title";
    const editing = Boolean(state.open && state.open.editing);
    const merged = mergedOf(state.open);
    let sub;
    if (isTop) {
      const cached = pane.id ? state.sessions.get(pane.id) : null;
      const s = cached ? cached.data : null;
      const status = !s || !s.found ? L("noData") : pane.running ? L("running") : L("idle");
      sub = paneIsNew(pane)
        ? [`${L("today")} · ${state.today ? L("todayConvs", { n: state.today.conversations }) : "…"}`]
        : [pane.running ? h("span", { class: "agp-run", "aria-hidden": "true" }) : null, `${status} · `, h("code", { text: pane.id.slice(0, 8) })];
    } else {
      sub = state.quotaAt ? L("hostData", { t: Core.formatClock(state.quotaAt) }) : state.quotaError ? L("quotaUnavailable") : "…";
    }
    return h("header", { class: "agp-pop-h" },
      h("span", { class: "agp-pop-ic", "aria-hidden": "true" }, icon(isTop ? "graph" : "dashboard", 16)),
      h("div", { class: "agp-pop-t" }, h("b", { text: merged ? `${L("overview")} · ${L("usage")}` : L(isTop ? "overview" : "usage") }), h("span", { class: "agp-pop-sub" }, sub)),
      langButton(),
      (isTop && !merged) ? null : h("button", { type: "button", class: "agp-ib", "data-act": "refresh", "data-fkey": "refresh", "aria-label": L("refresh"), title: L("refresh") }, icon("refresh", 16)),
      h("button", { type: "button", class: "agp-ib", "data-act": "edit", "data-fkey": "edit", "aria-pressed": editing ? "true" : "false", "aria-label": L("customize"), title: L("customize") }, icon("tune", 16)),
      h("button", { type: "button", class: "agp-ib", "data-act": "close", "data-fkey": "close", "aria-label": L("close"), title: L("close") }, icon("close", 16)));
  }

  // ============================================================
  // 会话概览（标题行展开）
  // ============================================================

  // 只在展开的当前概览取活动；切会话、关窗或替换数据桥后丢弃晚到结果。
  let activitySeq = 0;
  async function loadActivity() {
    // 每次刷新活动数据时顺带刷新 Token 统计（内部自带去抖，只在桌面端会话概览打开时才请求）
    void loadBreakdown();
    // 语义优化的消耗（本机用量账本，按会话缓存，内部去抖）
    refreshOpenOpt();
    const o = state.open;
    if (!o || o.kind !== "title" || !o.pane.activityExpanded || o.editing || !o.pane.id || document.visibilityState !== "visible") return;
    const id = o.pane.id;
    const source = state.client ? "desktop" : "ide";
    // 快速反复收展或刚好撞上 10 秒轮询，仅保留一次双端点读取。
    if (o.activityReadKey === id && Date.now() - o.activityReadAt < 8000) return;
    o.activityReadKey = id; o.activityReadAt = Date.now();
    const seq = ++activitySeq;
    const unique = state.bridges.length === 1;
    // 自动刷新只读取元数据。工具正文必须由用户单独点击，不能由展开、恢复或轮询触发。
    const [json, meta] = await Promise.all([
      unique ? bridgeFetch('/v1/activity?hostSource=' + source + '&id=' + encodeURIComponent(id), undefined, true) : null,
      unique && state.client ? bridgeFetch('/v1/host-meta?id=' + encodeURIComponent(id), undefined, true) : null,
    ]);
    if (seq !== activitySeq || state.open !== o || o.pane.id !== id || state.destroyed) return;
    const a = json?.activity;
    o.activity = a?.hostSource === source && a.sessionId === id && a.status === "observed" ? a : null;
    o.direct = meta?.hostMeta?.subagentCalls || null;
    renderPop();
  }

  function clearMcp(o) {
    o.detailRequest = null;
    o.detailId = "";
    o.mcpCalls = null;
    o.mcpOpen = null;
  }

  async function readMcp(o, id) {
    if (!state.client || !state.config.clientMcpDetail || state.bridges.length !== 1 || !id || state.bridgeDown || railPane() !== o.pane ||
        (id !== o.pane.id && !railKids(o.pane.id).includes(id))) return;
    clearMcp(o);
    o.detailId = id;
    const request = o.detailRequest = bridgeFetch("/v1/mcp-calls?id=" + encodeURIComponent(id), undefined, true);
    const json = await request;
    if (o.detailRequest !== request || state.destroyed || state.open !== o || !state.config.clientMcpDetail ||
        railPane() !== o.pane || (id !== o.pane.id && (o.subOpen !== id || !railKids(o.pane.id).includes(id)))) return;
    o.detailRequest = null;
    o.mcpCalls = Array.isArray(json?.mcpCalls?.rows) ? json.mcpCalls : null;
    renderPop();
  }

  /** 合并面板里编辑字段时的当前种类：非合并时就是面板自身的种类；合并时由「编辑字段」分段选择（默认会话概览） */
  function editKindOf(o) { return mergedOf(o) ? (o.editKind === "usage" ? "usage" : "title") : o.kind; }

  /**
   * 两个面板都设为「悬浮」时合并成一个：上下堆叠，会话概览在上、额度与用量在下（聊天窗格较窄，左右并排放不下）。
   * 新对话时概览部分显示的就是今日合计，与额度与用量的「今日」重复，此时只显示额度与用量。
   */
  function mergedBody(pane) {
    const bottom = bottomBody(pane);
    if (paneIsNew(pane)) return bottom;
    const top = topBody(pane);
    const head = h("div", { class: "agp-sec-h agp-merged-h" }, icon("dashboard", 14), h("span", { text: L("usage") }));
    return { body: h("div", { class: "agp-pop-b" }, ...Array.from(top.body.children), head, ...Array.from(bottom.body.children)), foot: bottom.foot };
  }

  function activityView(o) {
    return Core.overviewActivity(state.client ? "desktop" : "ide", o.pane.id, o.activity, o.direct);
  }

  /** Token 统计（仅桌面端会话概览）：环形图 + 分类图例。分类明细来自 /v1/token-breakdown（只读 gen_metadata 与步骤元数据，不读正文），数值是按请求累计的估算，界面一律标 ≈；配色固定，不随主题变化 */
  const TK_CATS = [["system", "tkSystem", "#5b6cf0"], ["user", "tkUser", "#12b76a"], ["skills", "tkSkills", "#f97316"], ["thinking", "tkThinking", "#8b5cf6"], ["toolDefs", "tkToolDefs", "#f59e0b"], ["injected", "tkInjected", "#a855f7"], ["toolCalls", "tkToolCalls", "#14b8a6"], ["reply", "tkReply", "#ec4899"]];
  const svgEl = (tag, attrs) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  };
  let breakdownSeq = 0;
  async function loadBreakdown() {
    const o = state.open;
    // 只在会话概览（或合并面板）打开且已绑定会话时请求（桌面端与 IDE 端都显示 Token 统计）；新对话没有会话库，不请求
    if (!o || !(o.kind === "title" || mergedOf(o)) || o.editing || !o.pane.id || paneIsNew(o.pane) || document.visibilityState !== "visible") return;
    const id = o.pane.id;
    // 去抖：同一会话 8 秒内只请求一次
    if (o.breakdownKey === id && Date.now() - o.breakdownAt < 8000) return;
    o.breakdownKey = id; o.breakdownAt = Date.now();
    if (state.bridges.length !== 1) { o.breakdown = null; o.breakdownMissing = false; return; }
    const seq = ++breakdownSeq;
    // 旧桌面桥会忽略查询参数，未确认能力时跳过统计，避免为技能计数读取正文。
    const [json, meta] = await Promise.all([
      state.client && !state.rail.v1 ? null : bridgeFetch("/v1/token-breakdown?id=" + encodeURIComponent(id) + (state.client ? "&metadataOnly=1" : ""), undefined, true),
      state.client ? bridgeFetch("/v1/host-meta?id=" + encodeURIComponent(id), undefined, true) : null,
    ]);
    const calls = meta?.hostMeta?.subagentCalls;
    const kids = calls?.hostSource === "desktop" && calls.sessionId === id && Array.isArray(calls.rows)
      ? calls.rows.filter((x) => x && ID_RE.test(x.id)).map((x) => x.id) : [];
    // 切会话、关窗或替换数据桥后丢弃晚到结果
    if (seq !== breakdownSeq || state.open !== o || o.pane.id !== id || state.destroyed) return;
    const b = json && json.tokenBreakdown;
    // 取不到记为 null（未知），不当作 0
    o.breakdown = b && b.categories ? b : null;
    // 取不到响应（旧版数据桥没有该接口返回 404、或网络失败）：IDE 端据此隐藏整个区块；桌面端仍显示「无数据」
    o.breakdownMissing = !json;
    o.kids = state.client && railKids(id).length ? railKids(id) : kids;
    if (o.kids.length) void loadKidMetrics(o.kids.slice(0, 3), o.pane, false).then(renderPop);
    renderPop();
  }
  /** 步骤类型分布（只数 step_type 个数，不读正文）：名称取自宿主内置的步骤类型枚举（Core.stepTypeLabel），不认识的编号显示「类型 N」 */
  function stepTypesView(list) {
    if (!Array.isArray(list) || list.length === 0) return null;
    return h("div", { class: "agp-tk-types" }, h("div", { class: "agp-mcp-t", text: L("stepTypes") }),
      h("div", { class: "agp-tk-chips" }, list.map((x) => h("span", { class: "agp-tk-chip" }, Core.stepTypeLabel(state.lang, x.type), h("em", { text: String(x.count) })))));
  }
  function tokenStatsView(o) {
    if (!o) return null;
    // IDE 端：数据桥不提供该接口（旧版本）或取不到响应时整块隐藏，避免一个永远是「无数据」的区块
    if (!state.client && o.breakdown === null && o.breakdownMissing === true) return null;
    const b = o.breakdown && o.breakdown.categories ? o.breakdown : null;
    if (!b || !isNum(b.total) || b.total <= 0) {
      return h("div", { class: "agp-sec" }, secH("data", L("tokenStats")), h("p", { class: "agp-note", text: state.bridgeDown ? bridgeDownText() : state.bridges.length > 1 ? L("bridgeAmbiguous") : (o.breakdown === undefined ? L("loading") : L("noData")) }));
    }
    const items = TK_CATS.map(([k, key, color]) => ({ name: L(key), color, v: b.categories[k] || 0 }));
    if ((b.categories.other || 0) > 0) items.push({ name: L("tkOther"), color: "#94a3b8", v: b.categories.other });
    const total = b.total;
    const pct = (v) => { const p = (v / total) * 100; return p > 0 && p < 0.1 ? "<0.1%" : `${p.toFixed(1)}%`; };
    // 环形图：每项一段圆弧（stroke-dasharray），段间留 1.5 的缝；全部用 DOM API 构造，不拼 HTML
    const R = 40, C = 2 * Math.PI * R;
    const svg = svgEl("svg", { viewBox: "0 0 100 100", role: "img", "aria-label": L("tokenStats") });
    svg.appendChild(svgEl("circle", { cx: 50, cy: 50, r: R, fill: "none", stroke: "rgba(128,128,128,.18)", "stroke-width": 14 }));
    let acc = 0;
    for (const it of items) {
      if (it.v <= 0) continue;
      const len = (it.v / total) * C;
      const draw = len > 3 ? len - 1.5 : len;
      svg.appendChild(svgEl("circle", { cx: 50, cy: 50, r: R, fill: "none", stroke: it.color, "stroke-width": 14, "stroke-dasharray": `${draw.toFixed(2)} ${(C - draw).toFixed(2)}`, "stroke-dashoffset": (-acc).toFixed(2), transform: "rotate(-90 50 50)" }));
      acc += len;
    }
    const ring = h("div", { class: "agp-tk-ring" }, svg, h("div", { class: "agp-tk-c" }, h("b", { text: tok(total) }), h("span", { text: L("tkTotal") })));
    // 图例分两列：先排满左列再排右列
    const half = Math.ceil(items.length / 2);
    const col = (list) => h("div", { class: "agp-tk-col" }, list.map((it) => h("div", { class: "agp-tk-it" },
      h("div", { class: "agp-tk-it-t" }, h("i", { class: "agp-dot", style: { background: it.color } }), h("span", { class: "agp-nm", text: it.name, title: it.name }), h("b", { text: pct(it.v) })),
      h("div", { class: "agp-tk-it-v", text: `≈${tok(it.v)}` }))));
    return h("div", { class: "agp-sec" }, secH("data", L("tokenStats"), `${L("cacheHit")} ${isNum(b.hitRate) ? Number(b.hitRate.toFixed(2)) + "%" : "—"}`),
      h("div", { class: "agp-tk" }, ring, h("div", { class: "agp-tk-leg" }, col(items.slice(0, half)), col(items.slice(half)))),
      h("p", { class: "agp-note", text: L("tkHint") }),
      stepTypesView(b.stepTypes));
  }

  /**
   * 语义优化（提示词优化）的消耗：/v1/optimizer/usage 读本机用量账本（IDE 与客户端共用，只有数值与元数据），按会话缓存到 state.optUsage。
   * 新对话没有会话 ID，键为 "-"（只用其中的今天 / 区间）。同一键 8 秒内只请求一次；旧版数据桥没有该接口（404）时记 null，区块不显示、合计不并入。
   * @param {string} id 会话 ID（新对话传空） @param {boolean} [force] 跳过去抖
   * @returns {Promise<boolean>} 是否拿到了新结果（调用方据此决定是否重绘）
   */
  const optSeqs = new Map();
  async function loadOptUsage(id, force) {
    const key = id || "-";
    const c = state.optUsage.get(key);
    if (state.destroyed || state.bridges.length === 0 || (!force && c && Date.now() - c.at < 8000)) return false;
    const seq = (optSeqs.get(key) || 0) + 1;
    optSeqs.set(key, seq);
    // 先记下请求时间，避免并发轮询重复请求
    state.optUsage.set(key, { at: Date.now(), usage: c ? c.usage : null });
    const json = await bridgeFetch("/v1/optimizer/usage?id=" + encodeURIComponent(id || ""), undefined, true);
    if (optSeqs.get(key) !== seq || state.destroyed) return false;
    // 网络失败（json 为 null）保留上一份，避免数字闪烁；接口明确返回失败或旧版数据桥没有该接口时记 null
    state.optUsage.set(key, { at: Date.now(), usage: json ? (json.ok && json.usage ? json.usage : null) : (c ? c.usage : null) });
    return true;
  }
  /** 某个输入框对应的语义优化用量（新对话取 "-" 键） @param {any} pane */
  function optOf(pane) {
    if (!pane) return null;
    const c = state.optUsage.get(paneIsNew(pane) ? "-" : (pane.id || "-"));
    return c ? c.usage : null;
  }
  /** 今天的语义优化用量：今天是全局的，取最近一次拿到的任一份 */
  function optToday() {
    let best = null;
    for (const c of state.optUsage.values()) if (c.usage && c.usage.today !== undefined && (!best || c.at > best.at)) best = c;
    return best ? best.usage.today : null;
  }
  /** 某段用量里的内置小计（旧版数据桥没有 byProvider 时为 null：不并入，避免把第三方误算进来） @param {any} a */
  const builtinOf = (a) => (a && a.byProvider && a.byProvider.builtin && a.byProvider.builtin.total > 0 ? a.byProvider.builtin : null);
  /** 打开中的面板顺带刷新它的语义优化用量（内部去抖）；拿到新结果才重绘 */
  function refreshOpenOpt() {
    const o = state.open;
    if (!o || o.editing || document.visibilityState !== "visible") return;
    void loadOptUsage(paneIsNew(o.pane) ? "" : (o.pane.id || "")).then((changed) => { if (changed) renderAll(); });
  }
  /** 面板指纹里的语义优化部分：次数、Token、费用、最近一条的时间与折叠状态 @param {any} o */
  function optFingerprint(o) {
    const u = o && optOf(o.pane);
    if (!u) return null;
    const pick = (/** @type {any} */ a) => (a ? [a.runs, a.total, a.cost, a.recent && a.recent[0] ? a.recent[0].at : 0, a.byProvider ? [a.byProvider.builtin.total, a.byProvider.custom.total, a.byProvider.custom.cost] : null] : null);
    const r = u.ranges || {};
    return [pick(u.session), pick(u.today), pick(r.d3), pick(r.d7), pick(r.d30), Boolean(o.pane.optOpen_session), o.pane.optOpen_today !== false];
  }

  /**
   * 额度与用量 / 今日概览：当前区间的语义优化按模型分组（旧版数据桥没有 ranges / byModel 时为空数组）。
   * 行上标 opt（显示标签）、pv（builtin 已并入合计；custom 第三方不并入）与 est（按字数估算，带 ≈）。
   * @param {any} u 语义优化用量 @param {string} period
   */
  function optModelRows(u, period) {
    if (!u) return [];
    const a = period === "session" ? u.session : period === "today" ? u.today : (u.ranges || {})[period];
    return a && Array.isArray(a.byModel) ? a.byModel.filter((r) => r && r.total > 0).map((r) => ({ ...r, opt: true, pv: r.pv === "custom" ? "custom" : "builtin" })) : [];
  }

  /** 一行摘要：「2 次 · 144K · $0.12」（费用缺价时为「无匹配价目」） @param {any} g @param {boolean} est */
  function optSumText(g, est) {
    const ap = est ? "≈" : "";
    const cost = isNum(g.cost) ? ap + Core.formatUsd(g.cost) : L("noPrice");
    return L("optSumLine", { n: g.runs, t: ap + tok(g.total), c: cost });
  }

  /**
   * 一个来源（内置 / 第三方）的小计：标题行（名称 + 是否计入的徽标）+ 四格紧凑数值（次数、Token、折算费用、耗时）+ 细构成条。
   * @param {"builtin" | "custom"} pv @param {any} g byProvider 里的小计
   */
  function optGroupView(pv, g) {
    const head = h("div", { class: "agp-opt-gh" },
      h("i", { class: "agp-dot", style: { background: `var(${pv === "custom" ? "--agp-src-client" : "--agp-src-ide"})` } }),
      h("span", { class: "agp-nm", text: L(pv === "custom" ? "optCustom" : "optBuiltin") }),
      h("span", { class: `agp-badge${pv === "custom" ? " agp-opt-sep" : ""}`, text: L(pv === "custom" ? "optSeparate" : "optCounted") }));
    if (!g || !(g.runs > 0 || g.total > 0)) return h("div", { class: "agp-opt-g agp-opt-empty" }, head, h("span", { class: "agp-note", text: L("optNone") }));
    const ap = g.estimated ? "≈" : "";
    // 第三方用 models.dev 官方价（近似匹配时 ≈）；内置用价目表
    const cap = g.costApprox ? "≈" : ap;
    const stat = (label, value, title) => h("div", { class: "agp-opt-st", title: title || null }, h("b", { text: value }), h("span", { text: label }));
    const fails = g.failed || 0;
    const parts = `${L("input")} ${tok(g.input)} · ${L("cacheRead")} ${tok(g.cache)} · ${L("output")} ${tok(g.output)}`;
    return h("div", { class: "agp-opt-g" }, head,
      h("div", { class: "agp-opt-stats" },
        stat(L("optRunsShort"), String(g.runs), fails ? L("optFails", { n: fails }) : ""),
        stat("Token", ap + tok(g.total), `${parts} · ${L("optCalls", { n: g.calls })}`),
        stat(L("cost"), isNum(g.cost) ? cap + Core.formatUsd(g.cost) : "—", isNum(g.cost) ? L(g.costCatalog ? "optCatalogHint" : g.costPartial ? "costPartial" : "costHint") : L("noPrice")),
        stat(L("optTime"), `${Core.formatSeconds(g.ms)}s`, g.runs ? L("avg", { v: `${Core.formatSeconds(g.ms / g.runs)} s` }) : "")),
      h("div", { class: "agp-stack agp-thin", role: "img", "aria-label": parts, title: parts },
        ...[[g.input, "--agp-s-in"], [g.cache, "--agp-s-cache"], [g.output, "--agp-s-out"]].filter(([v]) => v > 0).map(([v, c]) => h("i", { style: { flex: `${v} 1 0`, background: `var(${c})` } }))));
  }

  /**
   * 「语义优化」区块（口径 A：内置模型的消耗已并入上方合计，第三方单独计算、不并入）。
   * scope = session：本会话视图，放在面板最底部、默认折叠（用户第一眼先看会话本身的消耗）；scope = today：新对话的今日视图，同样在最底部、默认展开。
   * 折叠时标题下给一行摘要；展开后按来源分两组，再附来源 / 模式、最近记录与价目说明。
   * @param {any} o @param {"session" | "today"} scope
   */
  function optUsageView(o, scope) {
    const u = o && optOf(o.pane);
    const a = u && (scope === "today" ? u.today : u.session);
    if (!a || !a.runs) return null;
    // 旧版数据桥没有 byProvider：整笔按内置显示（与旧版口径一致），不再拆分
    const bp = a.byProvider || { builtin: { ...a, ok: a.ok, failed: (a.failed || 0) + (a.cancelled || 0) }, custom: null };
    const open = scope === "today" ? o.pane.optOpen_today !== false : Boolean(o.pane.optOpen_session);
    const sum = [bp.builtin && bp.builtin.runs ? `${L("optBuiltin")} ${optSumText(bp.builtin, bp.builtin.estimated)}` : "", bp.custom && bp.custom.runs ? `${L("optCustom")} ${optSumText(bp.custom, bp.custom.estimated || bp.custom.costApprox)}` : ""].filter(Boolean).join(" ｜ ");
    const fold = h("button", { type: "button", class: "agp-fold-btn", "data-act": "optFold", "data-id": scope, "data-fkey": `opt:${scope}`, "aria-expanded": String(open) },
      icon("spark", 14), L(scope === "today" ? "optTitleToday" : "optTitle"), h("span", { class: "agp-grow" }), icon(open ? "chevUp" : "chevDown", 14));
    const sumLine = h("p", { class: "agp-note agp-opt-sum", text: sum });
    if (!open) return h("section", { class: "agp-sec agp-opt" }, fold, sumLine);
    const recent = Array.isArray(a.recent) && a.recent.length
      ? h("ul", { class: "agp-event-list" }, a.recent.map((r) => h("li", { text: [
        Core.formatClock(r.at), L(r.mode === "deep" ? "optDeep" : "optNormal"), r.src === "client" ? L("optClient") : "IDE",
        `${L(r.provider === "custom" ? "optCustomShort" : "optBuiltinShort")} ${r.model || "—"}`,
        (r.est ? "≈" : "") + tok(r.total), `${Core.formatSeconds(r.ms)} s`, L(r.result === "ok" ? "eventOk" : r.result === "cancelled" ? "optCancelled" : "eventFailed"),
      ].join(" · ") })))
      : null;
    const src = (/** @type {string} */ k) => (a.bySource && a.bySource[k]) || { runs: 0, total: 0 };
    const fails = (a.failed || 0) + (a.cancelled || 0);
    const meta = [L("optSrcLine", { i: src("ide").runs, c: src("client").runs }), L("optModes", { n: a.normal, d: a.deep }), fails ? L("optFails", { n: fails }) : ""].filter(Boolean).join(" · ");
    const notes = [L("optCountedNote"), bp.custom && bp.custom.costCatalog ? L("optCatalogNote") : "", a.estimated ? L("optEstNote") : ""].filter(Boolean);
    return h("section", { class: "agp-sec agp-opt" }, fold,
      optGroupView("builtin", bp.builtin), optGroupView("custom", bp.custom),
      h("p", { class: "agp-note", text: meta }),
      recent ? h("div", { class: "agp-mcp-t", text: L("optRecent") }) : null, recent,
      ...notes.map((t) => h("p", { class: "agp-note", text: t })));
  }

  /** 步骤内 MCP 调用详情：仅桌面端显示；开关关闭时只给一行提示（不发请求），展开某条才显示参数与返回值。全部用 textContent 构造，不拼 HTML */
  function mcpDetailView(o, id = o?.pane.id) {
    if (!state.client || !o) return null;
    const note = (key) => h("div", { class: "agp-mcp" }, h("div", { class: "agp-mcp-h", text: L("mcpDetailTitle") }), h("p", { class: "agp-note", text: L(key) }));
    if (!state.config.clientMcpDetail) return note("mcpDetailOff");
    if (o.detailId !== id) return h("button", { type: "button", class: "agp-btn", "data-act": "readMcp", "data-id": id, "data-fkey": "read:" + id, text: L("railRead") });
    if (o.detailRequest) return note("loading");
    const rows = o.mcpCalls && Array.isArray(o.mcpCalls.rows) ? o.mcpCalls.rows : null;
    if (!rows) return note("unknown");
    if (!rows.length) return note("mcpDetailNone");
    const block = (title, text, cut) => h("div", null, h("div", { class: "agp-mcp-t", text: title }),
      h("pre", { class: "agp-mcp-pre", text: text === null || text === undefined ? L("mcpNoResult") : (text === "" ? "—" : text) }),
      cut ? h("p", { class: "agp-note", text: L("mcpTruncated") }) : null);
    return h("div", { class: "agp-mcp" }, h("div", { class: "agp-mcp-h", text: L("mcpDetailTitle") }),
      h("ul", { class: "agp-mcp-list" }, rows.slice(0, 24).map((x) => {
        const open = o.mcpOpen === x.index;
        const name = [x.server, x.tool].filter(Boolean).join(" · ") || "MCP";
        return h("li", null,
          h("button", { type: "button", class: "agp-fold-btn agp-mcp-btn", "data-act": "mcpOpen", "data-id": String(x.index), "data-fkey": "mcp:" + x.index, "aria-expanded": String(open) },
            h("span", { text: "#" + x.index + " " + name + (x.errored ? " · " + L("mcpErrored") : "") }), h("span", { class: "agp-grow" }), icon(open ? "chevUp" : "chevDown", 14)),
          open ? h("div", { class: "agp-mcp-body" }, block(L("parameters"), x.args, x.argsTruncated), block(L("returnValue"), x.result, x.resultTruncated)) : null);
      })));
  }

  /**
   * 模型消耗占比：顺序由数据层 groupByModel 保证（Token 降序，同值按请求数、模型名）。
   * 多模型时只有本区块出现细滚动条（.agp-mlist 限高），整个面板高度保持稳定；「额度与用量」与「今日」概览共用，口径一致。
   */
  function modelShare(rows, empty) {
    const total = rows.reduce((a, r) => a + (r.total || 0), 0);
    // 有语义优化的行时在区块下方说明口径：内置的已计入上方合计，第三方的单独计算、不计入
    const hasOpt = rows.some((r) => r.opt);
    const items = rows.map((r) => {
      const share = total > 0 ? ((r.total || 0) / total) * 100 : 0;
      // 语义优化的行：模型名后带「语义优化」标签；按字数估算的（旧版语言服务器不返回内置模型用量）数值前加 ≈
      const ap = r.est ? "≈" : "";
      return h("div", { class: "agp-mrow" },
        h("div", { class: "agp-mrow-t" }, h("span", { class: "agp-nm", text: r.model, title: r.opt ? `${r.model} · ${L("optTitle")}` : r.model }),
          // 内置：「语义优化」标签（已计入合计）；第三方：「第三方·不计入」标签（单独计算）
          r.opt ? h("span", { class: `agp-badge agp-opt-tag${r.pv === "custom" ? " agp-opt-sep" : ""}`, text: L(r.pv === "custom" ? "optTagCustom" : "optTag") }) : null,
          h("span", { class: "agp-vl" }, h("b", { text: `${Math.round(share)}%` }), ` · ${ap}${tok(r.total)}${isNum(r.costUsd) ? ` · ${ap}${Core.formatUsd(r.costUsd)}` : ""}`)),
        h("div", { class: "agp-mbar", role: "img", "aria-label": `${r.model} ${Math.round(share)}%` }, h("i", { style: { width: `${share.toFixed(1)}%` } })),
        h("div", { class: "agp-mrow-s", text: `${L("input")} ${tok(r.input)} · ${L("cacheRead")} ${tok(r.cache)} · ${L("output")} ${tok(r.output)} · ${L("requests", { n: r.reqs })}` }));
    });
    return h("div", { class: "agp-sec" }, secH("chart", L("modelShare"), L("byToken")),
      empty ? h("p", { class: "agp-note", text: L("noData") }) : h("div", { class: "agp-mlist", tabindex: "0", role: "group", "aria-label": L("modelShare") }, items),
      hasOpt && !empty ? h("p", { class: "agp-note", text: L("optShareNote") }) : null);
  }

  /**
   * 新对话（或本会话尚无记录）的概览：显示「今日」全部会话的合计。
   * 开始对话 / 选择旧对话后，scan 发现 pane.id 或数据变化，popKey 随之变化，面板自动切回本会话视图。
   * 没有单会话数据的指标（上下文、速度、逐轮、活动）不显示，不用 0 充数。
   */
  function todayBody() {
    // 口径 A：今日合计已并入内置模型的语义优化消耗
    const td = todayData();
    const tt = td && td.totals;
    const emptyText = state.bridgeDown ? bridgeDownText() : (td ? L("noData") : L("loading"));
    const costOk = td && isNum(td.cost);
    const optIn = td && td.optBuiltin ? ` · ${L("optInTotal", { v: tok(td.optBuiltin.total) })}` : "";
    const avg = td && td.avg;
    const hero = h("div", { class: "agp-tiles" },
      tile({ ic: "data", label: L("tokenTotal"), value: tt ? tok(tt.total) : "—", sub: tt ? `${L("requests", { n: td.reqs })} · ${L("todayConvs", { n: td.conversations })}${optIn}` : emptyText }),
      tile({ ic: "cost", label: L("cost"), value: costOk ? Core.formatUsd(td.cost) : "—", sub: costOk ? L(td.costPartial ? "costPartial" : "costHint") : L("noPrice") }),
      // 新对话也显示吐字速度：今日全部会话的均值（与「Token 合计」同为今日口径）；旧版数据桥没有 avg 时显示「—」
      tile({ ic: "bolt", cls: "agp-k-mut", label: L("speed"), value: Core.formatSpeed(avg && avg.tps), unit: "tok/s", sub: L("todayAvg"), sm: true }),
      tile({ ic: "timer", cls: "agp-k-mut", label: L("ttft"), value: Core.formatSeconds(avg && avg.ttftMs), unit: "s", sub: L("todayAvg"), sm: true }));
    const comp = h("div", { class: "agp-sec" }, secH("chart", L("composition"), L("cacheNotInInput")), composition(tt || null, L("composition")));
    // 模型消耗占比并入今天的语义优化：内置的计入合计，第三方的带标签单列
    const baseRows = td && Array.isArray(td.byModel) ? td.byModel : [];
    const optRows = optModelRows(optOf(state.open && state.open.pane), "today");
    const rows = optRows.length ? [...baseRows, ...optRows].sort((a, b) => ((b.total || 0) - (a.total || 0)) || ((b.reqs || 0) - (a.reqs || 0))) : baseRows;
    const models = modelShare(rows, (!tt || baseRows.length === 0) && !optRows.length);
    const foot = h("footer", { class: "agp-pop-f" },
      h("span", { text: state.note || L("updatedAt", { t: td && td.sampledAt ? Core.formatClock(td.sampledAt) : "—" }) }),
      monitorButton());
    // 新对话：今天全部的语义优化合计（有记录才显示），放在最下面、默认展开，不压在今日合计之上
    return { body: h("div", { class: "agp-pop-b" }, hero, h("p", { class: "agp-note", text: L("todayHint") }), comp, models, optUsageView(state.open, "today")), foot };
  }

  function topBody(pane) {
    // 新对话（或本会话尚无记录）：改显示「今日」全部会话的合计，开始对话 / 选择旧对话后会按新 pane.id 自动切回本会话
    if (paneIsNew(pane)) return todayBody();
    // 口径 A：本会话合计（Token、构成、折算费用）已并入内置模型的语义优化消耗；逐轮、上下文、速度仍只算聊天本身
    const s = sessionData(pane);
    const t = s && s.totals;
    const last = s && s.last;
    const avg = s && s.avg;
    const nd = !t;
    const emptyText = state.bridgeDown ? bridgeDownText() : L("noData");
    // 其中子智能体：直系子智能体各自会话库里的 Token 合计（只汇总已取到数值的；一个都没取到就不显示该卡片）
    const kidTotals = (state.client && state.open && Array.isArray(state.open.kids) ? state.open.kids : []).map((k) => { const c = state.sessions.get(k); const kt = c && c.data && c.data.totals; return kt && isNum(kt.total) ? kt.total : null; }).filter((v) => v !== null);
    const kidSum = kidTotals.reduce((a, b) => a + b, 0);
    const kidTile = kidTotals.length ? tile({ ic: "stacks", label: L("railSubagents"), value: tok(kidSum), sub: L("railObserved", { n: kidTotals.length }) + " · " + L("railStats") }) : null;

    // 「吐字速度」卡片可点击：在弹层左侧滑出本会话逐轮的速度与耗时明细（左侧放不下时覆盖在弹层上）
    const speedOpen = Boolean(state.open && state.open.speedOpen);
    const speedTile = h("button", { type: "button", class: "agp-tile agp-tile-btn", "data-act": "speed", "data-fkey": "speed", "aria-expanded": String(speedOpen), "aria-label": `${L("speed")} · ${L("speedOpen")}`, title: L("speedOpen") },
      h("div", { class: "agp-tile-k" }, icon("bolt", 14, "agp-k-acc"), h("span", { text: L("speed") }), h("span", { class: "agp-grow" }), icon("chevDown", 12, "agp-spd-chev")),
      h("div", { class: "agp-tile-v" }, Core.formatSpeed(last && last.tps), last && isNum(last.tps) ? h("small", { text: "tok/s" }) : null),
      h("div", { class: "agp-tile-s", text: `${L("lastAvg")} ${Core.formatSpeed(avg && avg.tps)}` }));
    const hero = h("div", { class: "agp-tiles" },
      tile({ ic: "data", label: L("sessionTokens"), value: nd ? "—" : tok(t.total), sub: nd ? emptyText : L("turnsCount", { n: s.reqs }) + (s.optBuiltin ? ` · ${L("optInTotal", { v: tok(s.optBuiltin.total) })}` : "") }),
      speedTile, kidTile);

    const comp = h("div", { class: "agp-sec" }, secH("chart", L("composition"), L("cacheNotInInput")), composition(t, L("composition")),
      t && isNum(t.thinking) && t.thinking > 0 ? h("p", { class: "agp-note", text: L("thinkingOf", { v: tok(t.thinking) }) }) : null);

    const turns = h("div", { class: "agp-sec" }, secH("graph", L("perTurn"), s && s.turns && s.turns.length ? L("recentTurns", { n: s.turns.length }) : ""), barsChart(s));

    const used = last ? last.contextTokens : null;
    const lim = last ? last.contextLimit : null;
    let ctxBody;
    if (!isNum(used)) ctxBody = h("p", { class: "agp-note", text: emptyText });
    else {
      const frac = isNum(lim) && lim > 0 ? Math.min(1, used / lim) : null;
      const p = frac === null ? null : Math.round(frac * 100);
      const tone = Core.ctxTone(frac);
      ctxBody = [
        h("div", { class: "agp-ctx-top" }, h("span", { class: "agp-nm", text: L("mainAgent") }),
          h("span", { class: "agp-vl" }, tok(used), p === null ? null : h("small", { text: ` / ${tok(lim)} · ${p}%` }))),
        p === null ? null : h("div", { class: "agp-stack agp-thin agp-ctx-bar", role: "img", "data-tone": tone, "aria-label": `${L("context")} ${p}%` }, h("i", { style: { width: `${p}%` } })),
        tone === "normal" ? null : h("div", { class: "agp-warnline", "data-tone": tone }, toneIcon(tone), L(tone === "error" ? "ctxCrit" : "ctxWarn", { p })),
      ];
    }
    const ctx = h("div", { class: "agp-sec" }, secH("stacks", L("context"), isNum(lim) ? L("limit", { v: tok(lim) }) : ""), ctxBody);

    const costOk = s && isNum(s.cost);
    const live = h("div", { class: "agp-sec" }, secH("dashboard", L("live"), L("lastVsAvg")), h("div", { class: "agp-tiles" },
      tile({ ic: "cached", cls: "agp-k-mut", label: L("cacheHit"), value: Core.formatPct(last && last.hitRate), sub: L("avg", { v: Core.formatPct(avg && avg.hitRate) }), sm: true }),
      tile({ ic: "timer", cls: "agp-k-mut", label: L("ttft"), value: Core.formatSeconds(last && last.ttftMs), unit: "s", sub: L("avg", { v: `${Core.formatSeconds(avg && avg.ttftMs)} s` }), sm: true }),
      tile({ ic: "history", cls: "agp-k-mut", label: L("reqs"), value: s && isNum(s.reqs) ? String(s.reqs) : "—", sub: L("failed", { n: s ? s.errors || 0 : 0 }), sm: true }),
      tile({ ic: "cost", cls: "agp-k-mut", label: L("cost"), value: costOk ? Core.formatUsd(s.cost) : "—", sub: costOk ? L(s.costPartial ? "costPartial" : "costHint") : L("noPrice"), sm: true })));

    // 技能 / Rules / 压缩：取自 Token 统计（IDE 端不读步骤正文，技能读取次数保持未知；技能是读取过 SKILL.md 的次数，Rules 是固定占用的 Token 数，压缩是上下文压缩次数）
    const bk = state.open && state.open.breakdown && state.open.breakdown.categories ? state.open.breakdown : null;
    const sig = { skills: bk && isNum(bk.skillReads) ? bk.skillReads : null, rules: bk && isNum(bk.rulesTokens) ? `≈${tok(bk.rulesTokens)}` : null, compression: bk && isNum(bk.compactions) ? bk.compactions : null };
    const sample = activityView(state.open);
    const expanded = Boolean(pane.activityExpanded);
    // 原生 button 可用 Enter/Space；折叠时不轮询，重绘后仍维持展开和控制焦点。
    const activity = h("section", { class: "agp-sec" }, h("button", { type: "button", class: "agp-fold-btn", "data-act": "activity", "data-fkey": "activity", "aria-expanded": String(expanded) },
      icon("history", 14), L("activity"), h("span", { class: "agp-grow" }), icon(expanded ? "chevUp" : "chevDown", 14)), expanded ? [
      h("div", { class: "agp-activity" }, [["MCP", sample.mcp], [L("delegations"), sample.delegates], ...(state.client ? [[L("directChildren"), sample.direct]] : []), [L("skills"), sig.skills], ["Rules", sig.rules], [L("compression"), sig.compression]].map(([label, v]) => h("span", { text: label + " · " + (v ?? L("unknown")) }))),
      sample.events.length ? h("ul", { class: "agp-event-list" }, sample.events.map((e) => h("li", { text: [e.tool === "mcp" ? L("otherMcp") : e.tool, L(e.ok === true ? "eventOk" : e.ok === false ? "eventFailed" : "unknown"), Core.formatClock(e.at)].join(" · ") }))) : null,
      mcpDetailView(state.open),
      h("p", { class: "agp-note", text: L("activityScope") })] : null);
    const foot = h("footer", { class: "agp-pop-f" },
      h("span", { text: state.note || L("updatedAt", { t: s && s.sampledAt ? Core.formatClock(s.sampledAt) : "—" }) }),
      monitorButton());
    // 桌面端：Token 统计放在概览卡片之后（IDE 端返回 null，不渲染）
    const tkStats = tokenStatsView(state.open);
    // 桌面端：子智能体记录（最近在前，可展开看各自的步骤与用量）放在概览卡片之后
    // 语义优化（本会话有记录时才显示）放在最底部、默认折叠：用户第一眼先看会话本身的消耗
    return { body: h("div", { class: "agp-pop-b" }, hero, subRecordsView(pane), tkStats, activity, comp, turns, ctx, live, optUsageView(state.open, "session")), foot };
  }

  // ============================================================
  // 吐字速度明细侧栏：点会话概览的「吐字速度」卡片后，在弹层左侧滑出本会话逐轮的速度与耗时；
  // 左侧放不下（IDE 窄栏）时覆盖在弹层上，标题栏换成「返回概览」。挂在 body 上：弹层有 container-type，固定定位的子元素会被它截住
  // ============================================================

  const SPEED_W = 316;
  /** @type {HTMLElement | null} */
  let speedEl = null;
  /** @type {{ id: string, data: any, missing: boolean } | null} */
  let speedData = null;
  let speedSeq = 0;

  /** 取本会话逐轮速度（/v1/turns）；切会话、关弹层后丢弃晚到结果 @param {string} id */
  async function loadSpeedTurns(id) {
    if (!id) return;
    // 序号先递增：即使本次因桥数量不对而直接返回，也让在途的旧请求作废
    const seq = ++speedSeq;
    // 有多个数据桥时无法确定归属，与 Token 统计一样不取（显示提示）
    if (state.bridges.length !== 1) { speedData = { id, data: null, missing: state.bridges.length === 0 }; renderSpeed(); return; }
    const json = await bridgeFetch("/v1/turns?id=" + encodeURIComponent(id), undefined, true);
    // 侧栏已收起或已切到别的会话：丢弃晚到结果
    if (seq !== speedSeq || state.destroyed || !state.open?.speedOpen || state.open.pane.id !== id) return;
    // 取不到（旧版数据桥 404 / 网络失败）或形状不对都记 missing，界面提示「无数据」而不是 0
    const turns = json && json.turns && Array.isArray(json.turns.rows) ? json.turns : null;
    speedData = { id, data: turns, missing: !turns };
    renderSpeed();
  }

  /** 收起侧栏，焦点回到「吐字速度」卡片 */
  function closeSpeed() {
    if (!state.open) return;
    state.open.speedOpen = false;
    renderAll();
    const tileEl = popEl && popEl.querySelector('[data-fkey="speed"]');
    if (tileEl) /** @type {HTMLElement} */ (tileEl).focus({ preventScroll: true });
  }

  /** 原生 SVG 折线：缺测位置断线，真实零仍落在零轴，单点也可查看。 */
  function speedChart(rows, metric) {
    const sample = rows.slice(-60);
    const values = sample.map((r) => metric === "ttft" ? isNum(r.ttftMs) && r.ttftMs >= 0 ? r.ttftMs / 1000 : null : isNum(r.tps) && r.tps >= 0 ? r.tps : null);
    const measured = values.filter(isNum);
    if (!measured.length) return h("p", { class: "agp-note agp-spd-empty", text: L("speedNoMetric") });
    const rawMax = Math.max(...measured);
    const step = rawMax > 0 ? Math.pow(10, Math.floor(Math.log10(rawMax))) : 1;
    const max = rawMax > 0 ? Math.ceil(rawMax / step) * step : 1;
    const unit = metric === "ttft" ? "s" : "tok/s";
    const first = sample[0], last = sample.at(-1);
    const timed = sample.every((r, i) => isNum(r.tsMs) && r.tsMs > 0 && (!i || r.tsMs >= sample[i - 1].tsMs)) && last.tsMs > first.tsMs;
    const svg = svgEl("svg", { class: "agp-spd-plot", viewBox: "0 0 290 104", role: "img", "aria-label": L("speedPlotHint", { n: sample.length, unit }) });
    const add = (tag, attrs, text) => { const el = svgEl(tag, attrs); if (text !== undefined) el.textContent = text; svg.appendChild(el); return el; };
    for (const p of [0, 0.5, 1]) {
      const y = 80 - p * 66;
      add("line", { x1: 34, y1: y, x2: 284, y2: y, class: "agp-spd-grid" });
      const value = max * p;
      add("text", { x: 29, y: y + 3, "text-anchor": "end" }, value >= 1000 ? Core.formatTokens(value, "en") : Number(value.toPrecision(3)).toString());
    }
    const points = sample.map((row, i) => ({ row, value: values[i],
      x: 35 + (sample.length === 1 ? 0.5 : timed ? (row.tsMs - first.tsMs) / (last.tsMs - first.tsMs) : i / (sample.length - 1)) * 248,
      y: values[i] === null ? null : 80 - values[i] / max * 66 }));
    let segment = [];
    const flush = () => { if (segment.length > 1) add("polyline", { points: segment.join(" "), class: "agp-spd-line" }); segment = []; };
    for (const p of points) {
      if (p.value === null) { flush(); continue; }
      segment.push(p.x.toFixed(1) + "," + p.y.toFixed(1));
    }
    flush();
    for (const p of points) {
      if (p.value === null) continue;
      const label = L("turnN", { n: p.row.n }) + " · " + (p.row.model || "—") + " · " + p.value.toFixed(metric === "ttft" ? 2 : 1) + " " + unit + (p.row.error ? " · " + L("eventFailed") : "");
      const dot = add("circle", { cx: p.x.toFixed(1), cy: p.y.toFixed(1), r: 2.5, class: "agp-spd-dot" + (p.row.error ? " agp-err" : "") });
      const title = svgEl("title", {}); title.textContent = label; dot.appendChild(title);
    }
    add("text", { x: 34, y: 99 }, timed ? Core.formatClock(first.tsMs) : "#" + first.n);
    add("text", { x: 284, y: 99, "text-anchor": "end" }, timed ? Core.formatClock(last.tsMs) : "#" + last.n);
    return svg;
  }

  /** 筛选联动统计、折线和列表；标题、模型选择与口径页脚固定，中间只有一个滚动区。 */
  function speedBody(d, over) {
    const all = d && Array.isArray(d.rows) ? d.rows : null;
    const selected = state.open?.speedModel || "";
    const metric = state.open?.speedMetric === "ttft" ? "ttft" : "tps";
    const rows = all ? all.filter((r) => !selected || r.model === selected) : [];
    const head = h("div", { class: "agp-spd-h" },
      icon("bolt", 14, "agp-k-acc"), h("span", { class: "agp-spd-title", text: L("speedTitle"), title: L("speedTitle") }), h("span", { class: "agp-grow" }),
      all ? h("span", { class: "agp-aux", text: L("speedCount", { n: rows.length }), title: L("turnsCount", { n: d.total }) }) : null,
      h("button", { type: "button", class: "agp-ib" + (over ? " agp-spd-back" : ""), "data-sact": "close", "data-fkey": "speed:close",
        "aria-label": L(over ? "speedBack" : "close"), title: L(over ? "speedBack" : "close") }, icon(over ? "chevDown" : "close", 16)));
    const models = Array.from(new Set((all || []).map((r) => r.model).concat(selected).filter(Boolean))).sort((a, b) => a.localeCompare(b));
    const controls = h("label", { class: "agp-spd-filter" }, h("span", { text: L("model") }),
      h("select", { "data-speed-model": "true", "data-fkey": "speed:model", "aria-label": L("speedAllModels") },
        [["", L("speedAllModels")]].concat(models.map((m) => [m, m])).map(([value, label]) => h("option", { value, selected: selected === value }, label))));
    const foot = h("footer", { class: "agp-spd-f", text: L("speedNote"), title: L("speedNote") });
    if (!all || !rows.length) {
      // 切会话后旧会话的结果还在内存里：归属不是当前会话时仍算「加载中」，不误报「无数据」
      const loading = !speedData || speedData.id !== state.open?.pane.id;
      const text = state.bridgeDown ? bridgeDownText() : state.bridges.length > 1 ? L("bridgeAmbiguous") : loading ? L("loading") : !all ? L("noData") : selected ? L("speedNoModel") : L("speedEmpty");
      return [head, controls, h("div", { class: "agp-spd-b" }, h("p", { class: "agp-note", text })), foot];
    }
    const stats = Core.speedStats(rows);
    const stat = (label, value, unit = "", minor = false) => h("div", { class: minor ? "agp-spd-minor" : "", title: label + " · " + value + " " + unit },
      h("div", { class: "agp-spd-value" }, h("b", { text: value }), unit ? h("small", { text: unit }) : null), h("span", { text: label }));
    const sum = h("div", { class: "agp-spd-sum" },
      stat(L("speedAvg"), Core.formatSpeed(stats.mean), "tok/s"),
      stat(L("speedMedian"), Core.formatSpeed(stats.median), "tok/s"),
      stat(L("speedTtftAvg"), Core.formatSeconds(stats.ttftMs), "s"),
      stat(L("speedMax"), Core.formatSpeed(stats.max), "tok/s", true),
      stat(L("speedMin"), Core.formatSpeed(stats.min), "tok/s", true),
      stat(L("speedGenTotal"), isNum(stats.durationMs) ? (stats.partialTime ? "≥" : "") + fmtDur(stats.durationMs) : "—", "", true));
    const metricButtons = h("div", { class: "agp-spd-metrics", role: "group", "aria-label": L("speedMetric") },
      [["tps", "speedMetricTps"], ["ttft", "speedMetricTtft"]].map(([value, label]) => h("button", { type: "button", class: "agp-btn",
        "data-sact": "metric", "data-metric": value, "data-fkey": "speed:metric:" + value, "aria-pressed": String(metric === value) }, L(label))));
    const chart = h("div", { class: "agp-spd-chart" }, metricButtons, speedChart(rows, metric));
    const list = h("ol", { class: "agp-spd-list", "aria-label": L("speedTitle") }, rows.slice().reverse().map((r) => {
      const model = Core.modelStyle(r.model);
      // 首字等待与生成时长缺一项时只能给出下限，标「≥」，不把缺项当 0
      const parts = [r.ttftMs, r.decodeMs].filter((ms) => isNum(ms) && ms >= 0);
      const duration = parts.length ? (parts.length === 1 ? "≥" : "") + Core.formatSeconds(parts.reduce((a, b) => a + b, 0)) + " s" : "—";
      return h("li", { class: "agp-spd-row" + (r.error ? " agp-err" : ""), "data-turn": String(r.n) },
        h("div", { class: "agp-spd-r1" }, h("span", { text: "#" + r.n }), h("span", { text: isNum(r.tsMs) ? Core.formatClock(r.tsMs) : "—" }),
          r.error ? h("span", { class: "agp-spd-errtag", text: L("eventFailed") }) : null),
        h("div", { class: "agp-spd-model " + model.cls, title: r.model || "" }, h("i", { "aria-hidden": "true" }), h("b", { text: model.base }),
          model.level ? h("span", { class: "agp-spd-level", text: model.level, title: L("thinkingLevel") + " · " + model.level }) : null),
        h("div", { class: "agp-spd-r2" },
          h("span", { "data-active": String(metric === "tps") }, h("b", { text: Core.formatSpeed(r.tps) }), " tok/s"),
          h("span", { "data-active": String(metric === "ttft"), title: L("ttft") + " · " + Core.formatSeconds(r.ttftMs) + " s · " + L("speedDur") + " " + duration },
            // 「首字」短标签走三语字典，不硬编码英文缩写
            h("small", { text: L("lab_ttft") + " " }), h("b", { text: isNum(r.ttftMs) ? Core.formatSeconds(r.ttftMs) + " s" : "—" })),
          h("span", { title: L("speedOut") }, h("small", { text: L("speedOut") + " " }), isNum(r.output) ? tok(r.output) : "—")));
    }));
    return [head, controls, h("div", { class: "agp-spd-b", tabindex: "0" }, sum, chart, list,
      d.truncated ? h("p", { class: "agp-note", text: L("recentTurns", { n: all.length }) }) : null), foot];
  }

  /** 侧栏是否左侧放得下（放不下时覆盖在弹层上） */
  const speedFitsLeft = () => Boolean(popEl) && popEl.getBoundingClientRect().left >= SPEED_W + 16;

  /** 建立 / 更新 / 移除侧栏：只在本会话概览展开时存在；内容没变化时不重建，保持滚动位置 */
  function renderSpeed() {
    const o = state.open;
    const want = Boolean(o && o.speedOpen && !o.editing && o.kind === "title" && popEl && o.pane.id && !paneIsNew(o.pane));
    if (!want) { if (speedEl) { speedEl.remove(); speedEl = null; } return; }
    const d = speedData && speedData.id === o.pane.id ? speedData.data : null;
    const over = !speedFitsLeft();
    const key = JSON.stringify([state.lang, isLight(), over, state.bridgeDown, state.bridges.length, o.speedModel || "", o.speedMetric || "tps", speedData && speedData.id === o.pane.id ? (d ? [d.sampledAt, d.total, d.rows.length] : speedData.missing) : "loading"]);
    if (!speedEl) {
      speedEl = h("div", { role: "dialog", "aria-modal": "false", tabindex: "-1", translate: "no", "aria-label": L("speedTitle") });
      speedEl.addEventListener("click", (e) => {
        const b = e.target instanceof Element ? e.target.closest("[data-sact]") : null;
        if (b && b.getAttribute("data-sact") === "close") closeSpeed();
        else if (b && b.getAttribute("data-sact") === "metric" && state.open) {
          state.open.speedMetric = b.getAttribute("data-metric") === "ttft" ? "ttft" : "tps";
          renderSpeed();
        }
      });
      speedEl.addEventListener("change", (e) => {
        if (e.target instanceof Element && e.target.matches("[data-speed-model]") && state.open) {
          e.stopPropagation();
          state.open.speedModel = e.target.value;
          renderSpeed();
        }
      });
      // 侧栏里的按键不交给宿主的全局快捷键；Esc 由文档级监听统一处理
      speedEl.addEventListener("keydown", (e) => { if (e.key !== "Escape") e.stopPropagation(); });
      document.body.appendChild(speedEl);
    }
    speedEl.className = `agp-scope agp-pop agp-speed${over ? " agp-spd-over" : ""}${isLight() ? " agp-light" : ""}`;
    if (speedEl.getAttribute("data-key") !== key) {
      // key 含语言：切换语言时同步更新侧栏的无障碍名称
      speedEl.setAttribute("aria-label", L("speedTitle"));
      const prev = speedEl.querySelector(".agp-spd-b");
      const filter = o.speedModel || "";
      const top = prev && speedEl.getAttribute("data-model") === filter ? prev.scrollTop : 0;
      const focusKey = speedEl.contains(document.activeElement) ? document.activeElement.getAttribute("data-fkey") : null;
      speedEl.replaceChildren(...speedBody(d, over));
      const next = speedEl.querySelector(".agp-spd-b");
      if (next) next.scrollTop = top;
      speedEl.setAttribute("data-key", key);
      speedEl.setAttribute("data-model", filter);
      if (focusKey) Array.from(speedEl.querySelectorAll("[data-fkey]")).find((el) => el.getAttribute("data-fkey") === focusKey)?.focus({ preventScroll: true });
    }
    positionSpeed();
  }

  /** 紧贴弹层左侧、与弹层等高；放不下时与弹层完全重合（覆盖） */
  function positionSpeed() {
    if (!speedEl || !popEl) return;
    const r = popEl.getBoundingClientRect();
    const side = r.left >= SPEED_W + 16;
    speedEl.style.width = `${side ? SPEED_W : r.width}px`;
    speedEl.style.left = `${side ? r.left - SPEED_W - 8 : r.left}px`;
    speedEl.style.top = `${r.top}px`;
    speedEl.style.height = `${r.height}px`;
  }

  // ============================================================
  // 额度与用量（输入框旁展开）
  // ============================================================

  function bottomBody(pane) {
    const ctx = valueCtx(pane);
    let quotaBody;
    if (state.quota.length === 0) quotaBody = h("p", { class: "agp-note", text: state.quotaError ? L("quotaUnavailable") : "…" });
    else {
      quotaBody = state.quota.map((g) => h("div", { class: "agp-qgroup" },
        h("div", { class: "agp-qg-h" }, h("span", { text: g.name || g.id }), g.id === ctx.groupId ? h("span", { class: "agp-badge", text: L("currentModel") }) : null),
        qrow("hourglass", L("fiveHour"), g.five),
        qrow("schedule", L("weekly"), g.week)));
    }
    const quota = h("div", { class: "agp-sec" }, secH("dashboard", L("quota"), L("allGroups")), quotaBody);

    const isNew = ctx.isNew;
    const period = effectivePeriod(state.open, isNew);
    const sess = ctx.session;
    // 口径 A：区间合计并入内置模型的语义优化消耗（第三方只在模型占比里带标签单列）
    const data = periodData(pane, period);
    const totals = data && data.totals;
    const rows = data && Array.isArray(data.byModel) ? data.byModel : [];
    const empty = !totals || rows.length === 0;
    const periodLabel = { today: L("today"), d3: L("range3"), d7: L("range7"), d30: L("range30"), session: L("thisSession") };
    const periodTitleKey = { today: "todayUsage", d3: "usage3d", d7: "usage7d", d30: "usage30d", session: "sessionUsage" }[period];
    // 数据还没取回且数据桥没断：显示“加载中”，与“桥未连接”“真无数据”区分开
    const loading = !data && !state.bridgeDown && !state.periodsFailed;
    const toggle = h("span", { class: "agp-segbtns", role: "group", "aria-label": L("usage") },
      [...PERIODS, "session"].map((p) => h("button", { type: "button", "data-act": "period", "data-id": p, "data-fkey": `p:${p}`, "aria-pressed": period === p ? "true" : "false", disabled: p === "session" && isNew }, periodLabel[p])));
    const reqs = data ? data.reqs : null;
    const costOk = data && isNum(data.cost);
    const usage = h("div", { class: "agp-sec" }, secH("chart", L(periodTitleKey), "", toggle),
      h("div", { class: "agp-tiles" },
        tile({ ic: "data", label: L("tokenTotal"), value: empty ? "—" : tok(totals.total), sub: empty ? (state.bridgeDown ? bridgeDownText() : (loading ? L("loading") : L("noData"))) : `${L("requests", { n: reqs })}${period !== "session" ? ` · ${L("allClients")}` : ""}` }),
        tile({ ic: "cost", label: L("cost"), value: costOk ? Core.formatUsd(data.cost) : "—", sub: costOk ? L(data.costPartial ? "costPartial" : "costHint") : L("noPrice") })),
      composition(empty ? null : totals, L(periodTitleKey)));

    // 模型消耗占比并入语义优化（调用内置 AGY / 第三方模型）的消耗：会话数据与语义优化账本合并后按 Token 降序
    const optRows = optModelRows(optOf(pane), period);
    const shareRows = optRows.length ? [...rows, ...optRows].sort((a, b) => ((b.total || 0) - (a.total || 0)) || ((b.reqs || 0) - (a.reqs || 0))) : rows;
    const models = modelShare(shareRows, empty && !optRows.length);

    const last = sess && sess.last;
    const avg = sess && sess.avg;
    const speed = isNew ? null : h("div", { class: "agp-sec" }, secH("bolt", L("sessionSpeed"), L("lastVsAvg")), h("div", { class: "agp-tiles" },
      tile({ ic: "bolt", cls: "agp-k-mut", label: L("speed"), value: Core.formatSpeed(last && last.tps), unit: "tok/s", sub: L("avg", { v: Core.formatSpeed(avg && avg.tps) }), sm: true }),
      tile({ ic: "timer", cls: "agp-k-mut", label: L("ttft"), value: Core.formatSeconds(last && last.ttftMs), unit: "s", sub: L("avg", { v: `${Core.formatSeconds(avg && avg.ttftMs)} s` }), sm: true })));

    const foot = h("footer", { class: "agp-pop-f" },
      h("span", { text: state.note || (period !== "session" && state.periods && state.periods.unknownTs > 0 ? L("unknownTsNote", { n: state.periods.unknownTs }) : L("costHint")) }),
      h("button", { type: "button", class: "agp-btn", "data-act": "prices", "data-fkey": "prices", title: state.client ? L("localPricesHint") : null }, icon("tune", 14), L("editPrices")));
    return { body: h("div", { class: "agp-pop-b" }, quota, usage, models, speed), foot };
  }

  // ============================================================
  // 自定义：风格、单位、字段勾选与排序（保存到插件设置）
  // ============================================================

  function editorBody(kind) {
    const c = state.config;
    const list = fieldList(kind);
    const seg = (act, items, cur) => h("span", { class: "agp-segbtns", role: "group" },
      items.map(([id, text]) => h("button", { type: "button", "data-act": act, "data-id": id, "data-fkey": `${act}:${id}`, "aria-pressed": cur === id ? "true" : "false" }, text)));
    const places = [["titlebar", L("placeTitlebar")], ["model", L("placeModel")], ["composer", L("placeComposer")], ["dock", L("placeDock")]];
    const look = h("div", { class: "agp-sec" },
      secH("tune", L("hostAppearance")),
      h("div", { class: "agp-opt" }, h("span", { text: L("style") }), seg("style", [["a", `A ${L("styleA")}`], ["b", `B ${L("styleB")}`], ["c", `C ${L("styleC")}`], ["d", `D ${L("styleD")}`]], c.style)),
      h("div", { class: "agp-opt" }, h("span", { text: L("unit") }), seg("unit", [["cn", "万/亿"], ["en", "K/M"]], c.unit)),
      // 仅桌面客户端：会话概览与额度与用量各自选择位置（标题栏 / 模型旁 / 输入框 / 右侧固定），互不影响
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("placeOverviewOpt") }), seg("placeT", places, c.clientTitlePlacement)) : null,
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("placeUsageOpt") }), seg("placeU", places, c.clientUsagePlacement)) : null,
      // 仅桌面客户端：两个面板各自可设为悬浮（都悬浮时合并成一个）；开始运行时自动展开宿主右侧栏
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("floatTitle") }), seg("floatT", [["1", L("optOn")], ["0", L("optOff")]], c.clientTitleFloat ? "1" : "0")) : null,
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("floatUsage") }), seg("floatU", [["1", L("optOn")], ["0", L("optOff")]], c.clientUsageFloat ? "1" : "0")) : null,
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("autoSide") }), seg("autoSide", [["1", L("optOn")], ["0", L("optOff")]], c.clientAutoSide ? "1" : "0")) : null,
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("railPinned") }), seg("railPin", [["1", L("optOn")], ["0", L("optOff")]], c.clientRailPinned ? "1" : "0")) : null,
      // 联网同步模型价目（models.dev 官方条目，每天一次）：默认开启，手填价目优先
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("priceSyncOpt") }), seg("priceSync", [["1", L("optOn")], ["0", L("optOff")]], c.priceSync ? "1" : "0")) : null,
      // 步骤内 MCP 调用详情：需要读取会话正文列，默认关闭
      state.client ? h("div", { class: "agp-opt" }, h("span", { text: L("mcpDetailOpt") }), seg("mcpDetail", [["1", L("optOn")], ["0", L("optOff")]], c.clientMcpDetail ? "1" : "0")) : null,
      // 合并面板里同时有两组字段：先选要编辑哪一组
      mergedOf(state.open) ? h("div", { class: "agp-opt" }, h("span", { text: L("editFields") }), seg("editKind", [["title", L("overview")], ["usage", L("usage")]], kind)) : null);
    let ord = 0;
    const items = list.map((x, i) => {
      const f = Core.FIELDS[kind][x.id];
      const name = Core.fieldName(kind, x.id, state.lang);
      return h("li", null,
        h("span", { class: "agp-ord", text: x.on ? String(++ord) : "" }),
        h("label", null, h("input", { type: "checkbox", "data-field": x.id, "data-fkey": `f:${x.id}`, checked: x.on }), icon(f.icon, 14), h("span", { text: name })),
        h("button", { type: "button", class: "agp-ib", "data-act": "up", "data-id": x.id, "data-fkey": `up:${x.id}`, "aria-label": `${L("moveUp")} ${name}`, disabled: i === 0 }, icon("chevUp", 16)),
        h("button", { type: "button", class: "agp-ib", "data-act": "down", "data-id": x.id, "data-fkey": `down:${x.id}`, "aria-label": `${L("moveDown")} ${name}`, disabled: i === list.length - 1 }, icon("chevDown", 16)));
    });
    const fields = h("div", { class: "agp-sec agp-fields" }, secH("tune", L(kind === "title" ? "overview" : "usage") + " · " + L("fields"), L("selected", { n: ord })),
      h("p", { class: "agp-note", text: L("fieldsHint") }),
      h("ol", { class: "agp-fl" }, items),
      h("div", { class: "agp-fl-act" },
        h("button", { type: "button", class: "agp-btn", "data-act": "reset", "data-fkey": "reset" }, L("reset")),
        h("button", { type: "button", class: "agp-btn agp-primary", "data-act": "done", "data-fkey": "done" }, L("done"))));
    return { body: h("div", { class: "agp-pop-b" }, look, fields), foot: state.note ? h("footer", { class: "agp-pop-f" }, h("span", { text: state.note })) : null };
  }

  // ============================================================
  // 面板开关、定位与交互
  // ============================================================

  let popEl = null;

  function chipOf(open) {
    if (!open) return null;
    const slot = open.kind === "title" ? open.pane.titleSlot : open.pane.usageSlot;
    return slot.querySelector(".agp-sum");
  }

  /** 打开某个面板（不处理焦点）；右侧固定模式下也用它自动打开 */
  function openPop(kind, pane) {
    if (popEl) { popEl.remove(); popEl = null; }
    // period 为空表示自动：新会话看今天，已有对话记录的会话看本会话；点过区间按钮后按所选
    state.open = { kind, pane, editing: false, period: "", key: "" };
    if (kind === "title") {
      void loadActivity();
      // 新对话的概览显示今日合计，打开时顺带刷新一次（平时 30 秒轮询）
      loadToday().then(renderAll);
    }
    state.note = "";
    state.dockClosed = false;
    // 合并面板同时显示额度与用量，需要一并取数
    if (kind === "usage" || (kind === "title" && mergedOn())) {
      loadQuota().then(renderAll);
      loadToday().then(renderAll);
      loadPeriods().then(renderAll);
      // 「模型消耗占比」并入语义优化（内置 / 第三方模型）的消耗：额度与用量打开时也取一次本机用量账本
      if (kind === "usage") refreshOpenOpt();
    }
    if (pane.id) loadSession(pane.id).then(renderAll);
  }

  function togglePop(kind, pane) {
    const o = state.open;
    if (o && o.kind === kind && o.pane === pane) { closePop(false); return; }
    openPop(kind, pane);
    renderAll();
    // 打开后把焦点移进面板：键盘用户按 Tab 直接在面板里切换，Esc 收起后焦点回到摘要
    if (popEl) popEl.focus({ preventScroll: true });
  }

  /**
   * 右侧固定模式：面板常驻在窗格右侧，用户没有手动关闭时自动打开；
   * 会话摘要不可用（New Chat / 无数据桥）时显示额度与用量。
   */
  function ensureDock() {
    if (!isDock() || state.dockClosed || !state.config.enabled) return;
    const pane = state.client ? railPane() || (state.panes.size === 1 ? state.panes.values().next().value : null) : Array.from(state.panes.values()).find((p) => p.bar.isConnected);
    if (!pane) return;
    const o = state.open;
    if (o && o.pane === pane && !(o.kind === "title" && sessionUnavailable(pane))) return;
    // 只有一个摘要位设为右侧固定时打开它；两个都固定时，新对话（概览只有今日合计）与会话摘要不可用时打开额度与用量，开始对话后由用户自行切换
    const want = isDockKind("title") && isDockKind("usage") ? (sessionUnavailable(pane) || paneIsNew(pane) ? "usage" : "title") : isDockKind("usage") ? "usage" : "title";
    if (want === "title" && sessionUnavailable(pane)) return;
    openPop(want, pane);
  }

  /** @param {boolean} refocus @param {boolean} [byUser] 用户主动关闭（按钮 / Esc / 再次点击摘要）；页面变化导致的自动收起传 false */
  function closePop(refocus, byUser = true) {
    const o = state.open;
    state.open = null;
    state.note = "";
    // 右侧固定模式下手动关闭后不再自动打开，直到用户再次点击摘要
    if (o && isDockKind(o.kind) && byUser) state.dockClosed = true;
    if (popEl) { popEl.remove(); popEl = null; }
    // 吐字速度明细侧栏随弹层一起收起
    if (speedEl) { speedEl.remove(); speedEl = null; }
    if (o) {
      renderPane(o.pane);
      const chip = chipOf(o);
      if (refocus && chip) chip.focus({ preventScroll: true });
    }
  }

  /** 面板内容的指纹：数据和设置都没变时不重建，保持悬停提示与滚动位置 */
  function popKey(o) {
    const s = o.pane.id ? state.sessions.get(o.pane.id) : null;
    const d = s ? s.data : null;
    const t = state.today;
    const c = state.config;
    return JSON.stringify([o.kind, o.editing, o.period, o.pane.id, paneIsNew(o.pane), o.pane.running, c.style, c.unit, Core.serializeFields(fieldList("title")), Core.serializeFields(fieldList("usage")), placementOf("title"), placementOf("usage"),
      state.lang, isLight(), state.note, state.bridgeDown, state.quotaAt, state.quotaError, paneModelLabel(o.pane), Boolean(o.pane.activityExpanded), o.pane.activityExpanded ? activityView(o) : null, o.mcpOpen ?? null, o.detailId, Boolean(o.detailRequest), /* 指纹只用内容、不含采样时间：采样时间每次轮询都会变，放进来会让弹层每 10 秒整体重建，悬停提示与滚动位置会丢 */ o.mcpCalls ? o.mcpCalls.rows.map((x) => [x.index, x.errored === true, x.result ? x.result.length : -1, x.args ? x.args.length : 0]) : null, state.config.clientMcpDetail, o.breakdown ? [o.breakdown.total, o.breakdown.reqs, o.breakdown.hitRate, o.breakdown.compactions, o.breakdown.skillReads, o.breakdown.rulesTokens, o.breakdown.categories ? Object.values(o.breakdown.categories) : null, Array.isArray(o.breakdown.stepTypes) ? o.breakdown.stepTypes.map((x) => [x.type, x.count]) : null] : String(o.breakdown), /* 概览里「其中子智能体」卡片依赖各子会话的 Token */ (o.kids || []).map((k) => { const c = state.sessions.get(k); return c && c.data && c.data.totals ? c.data.totals.total : null; }),
      d ? [d.sampledAt, d.reqs, d.totals && d.totals.total] : null, t ? [t.reqs, t.totals && t.totals.total, t.cost] : null, state.periods ? state.periods.sampledAt : null, mergedOf(o), o.editKind || "", floatOn("title"), floatOn("usage"),
      /* 子智能体记录：行状态、各自用量、展开项的步骤 */ state.client ? railKidRows(o.pane.id).map((x) => { const c = state.sessions.get(x.id); return [x.id, subState(x), x.stepCount, c && c.data && c.data.totals ? c.data.totals.total : null]; }) : null,
      o.subOpen || "", o.subOpen && state.rail.progress.get(o.subOpen) ? (() => { const sp = state.rail.progress.get(o.subOpen); return sp.data && Array.isArray(sp.data.rows) ? sp.data.rows.map((x) => [x.index, x.type, x.completedMs]) : String(sp.data); })() : null,
      /* 语义优化区块 */ optFingerprint(o), /* 吐字速度明细侧栏是否展开（卡片的 aria-expanded） */ Boolean(o.speedOpen)]);
  }

  function renderPop() {
    const o = state.open;
    if (!o) return;
    if (!o.pane.bar.isConnected || (o.kind === "title" && sessionUnavailable(o.pane)) || !state.config.enabled) { closePop(false, false); return; }
    const key = popKey(o);
    if (!popEl || o.key !== key) {
      const active = /** @type {HTMLElement | null} */ (document.activeElement);
      const fkey = popEl && active && popEl.contains(active) ? active.getAttribute("data-fkey") : "";
      const prevScroll = popEl ? popEl.querySelector(".agp-pop-scroll") : null;
      const scrollTop = prevScroll ? prevScroll.scrollTop : 0;
      const parts = o.editing ? editorBody(editKindOf(o)) : mergedOf(o) ? mergedBody(o.pane) : o.kind === "title" ? topBody(o.pane) : bottomBody(o.pane);
      const el = popEl || createPop();
      el.className = `agp-scope agp-pop${isLight() ? " agp-light" : ""}${isDockKind(o.kind) ? " agp-docked" : ""}`;
      el.setAttribute("aria-label", L(o.kind === "title" ? "overview" : "usage"));
      // 编辑页没有底栏时 foot 为 null，replaceChildren 会把 null 当成文字插入，这里过滤掉
      el.replaceChildren(...[popHead(o.kind, o.pane), h("div", { class: "agp-pop-scroll" }, parts.body), parts.foot].filter(Boolean));
      const scroller = el.querySelector(".agp-pop-scroll");
      if (scroller) scroller.scrollTop = scrollTop;
      if (fkey) {
        const again = /** @type {HTMLElement | null} */ (el.querySelector(`[data-fkey="${CSS_ESCAPE(fkey)}"]`));
        if (again) again.focus({ preventScroll: true });
      }
      o.key = key;
    }
    positionPop();
    // 吐字速度明细侧栏（只在本会话概览里、展开时显示）
    renderSpeed();
  }

  const CSS_ESCAPE = (s) => (window.CSS && window.CSS.escape ? window.CSS.escape(s) : String(s).replace(/["\\]/g, "\\$&"));

  function createPop() {
    // translate=no：桌面客户端的界面翻译引擎跳过本面板（文案已按语言生成，避免被二次替换）
    popEl = h("div", { role: "dialog", "aria-modal": "false", tabindex: "-1", translate: "no" });
    popEl.addEventListener("click", onPopClick);
    popEl.addEventListener("change", onPopChange);
    // 面板内的按键不交给宿主的全局快捷键（例如输入框抢焦点）；Esc 由文档级监听统一处理
    popEl.addEventListener("keydown", (e) => { if (e.key !== "Escape") e.stopPropagation(); });
    document.body.appendChild(popEl);
    return popEl;
  }

  /**
   * 固定定位，右对齐窗格：摘要在上半屏（标题行 / 客户端标题栏）时面板贴在标题栏下方，在下半屏（输入框旁）时贴在输入框上方；
   * 客户端右侧固定模式：面板从标题栏下方一直延伸到窗格底部。
   */
  function positionPop() {
    const o = state.open;
    if (!o || !popEl) return;
    const pane = o.pane;
    const box = (pane.root || pane.bar.parentElement || document.body).getBoundingClientRect();
    // 悬浮卡片与宿主 Overview 卡片同量级（约 320px），不使用普通面板的 400px
    // 编辑页的「位置」分段有四项，340px 会被裁切，编辑时仍用 400px
    const width = Math.max(220, Math.min(isDockKind(o.kind) || (floatOn(o.kind) && !o.editing) ? 340 : 400, box.width - 16, innerWidth - 16));
    const left = Math.max(8, Math.min(box.right - 8 - width, innerWidth - 8 - width));
    popEl.style.width = `${width}px`;
    popEl.style.left = `${left}px`;
    const chip = chipOf(o);
    const chipTop = chip ? chip.getBoundingClientRect().top : -1;
    const atTop = chipTop >= 0 ? chipTop < innerHeight / 2 : o.kind === "title";
    if (isDockKind(o.kind)) {
      const top = pane.bar.getBoundingClientRect().bottom + 4;
      // 面板与输入框水平方向有重叠时止于输入框上方，不遮挡发送按钮
      let bottom = Math.min(box.bottom, innerHeight);
      const input = pane.footer && pane.footer.closest('[data-testid="agent-input-box"]');
      if (input) {
        const r = input.getBoundingClientRect();
        if (r.right > left && r.left < left + width) bottom = Math.min(bottom, r.top);
      }
      popEl.style.top = `${top}px`;
      popEl.style.bottom = "";
      popEl.style.maxHeight = "";
      popEl.style.height = `${Math.max(160, bottom - top - 8)}px`;
    } else if (atTop) {
      popEl.style.height = "";
      const top = pane.bar.getBoundingClientRect().bottom - 2;
      popEl.style.top = `${top}px`;
      popEl.style.bottom = "";
      popEl.style.maxHeight = `${Math.max(160, Math.min(POP_MAX_H, innerHeight - top - 12))}px`;
    } else {
      popEl.style.height = "";
      const anchor = (pane.footer && pane.footer.closest('[data-testid="agent-input-box"]')) || pane.footer;
      const top = anchor ? anchor.getBoundingClientRect().top : innerHeight;
      popEl.style.top = "";
      popEl.style.bottom = `${Math.max(8, innerHeight - top + 6)}px`;
      popEl.style.maxHeight = `${Math.max(160, Math.min(POP_MAX_H, top - 14))}px`;
    }
    // 侧栏紧贴弹层左侧、与弹层等高，随弹层一起重新定位
    positionSpeed();
  }

  function moveField(list, id, delta) {
    const i = list.findIndex((x) => x.id === id);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= list.length) return;
    [list[i], list[j]] = [list[j], list[i]];
  }

  function onPopClick(e) {
    const btn = /** @type {HTMLElement | null} */ (e.target instanceof Element ? e.target.closest("[data-act]") : null);
    if (!btn || btn.hasAttribute("disabled") || !state.open) return;
    const o = state.open;
    const act = btn.getAttribute("data-act");
    const id = btn.getAttribute("data-id") || "";
    const c = state.config;
    const listKey = Core.fieldsKey(editKindOf(o), state.client);
    state.note = "";
    switch (act) {
      case "close": closePop(true); return;
      case "floatT": case "floatU": case "autoSide": case "railPin": {
        // 客户端：悬浮 / 自动展开右侧栏开关；改完立即重新排位
        const key = act === "floatT" ? "clientTitleFloat" : act === "floatU" ? "clientUsageFloat" : act === "autoSide" ? "clientAutoSide" : "clientRailPinned";
        if (state.client) {
          c[key] = id === "1";
          // 两个面板都悬浮后额度摘要位被隐藏：若此时打开的是额度面板，改挂到合并后的会话概览上（保留编辑状态与正在编辑的字段组）
          if (mergedOn() && o.kind === "usage") { o.kind = "title"; o.editKind = "usage"; }
          saveConfig(key);
          for (const p of state.panes.values()) p.needFit = true;
          queueScan();
        }
        break;
      }
      case "priceSync":
        // 联网同步价目开关：仅桌面客户端；关闭后不联网，也不使用已缓存的同步价目
        if (state.client) { c.priceSync = id === "1"; saveConfig("priceSync"); }
        break;
      case "readMcp":
        if (id === o.pane.id || id === o.subOpen) void readMcp(o, id);
        break;
      case "mcpOpen":
        // 展开 / 收起某条 MCP 调用的参数与返回值（按步序号标识）
        o.mcpOpen = o.mcpOpen === Number(id) ? null : Number(id);
        break;
      case "mcpDetail":
        // 步骤内 MCP 调用详情开关：仅桌面客户端；开启后才会读取会话正文列
        if (state.client) { c.clientMcpDetail = id === "1"; clearMcp(o); saveConfig("clientMcpDetail"); }
        break;
      case "editKind": o.editKind = id === "usage" ? "usage" : "title"; break;
      case "subOpen":
        // 同一时间只展开一条；展开时取它自己的步骤与数值
        clearMcp(o);
        o.subOpen = o.subOpen === id ? "" : id;
        if (o.subOpen) { void loadKidMetrics([id], o.pane, true).then(renderAll); }
        break;
      case "lang": {
        // 中 → 英 → 俄循环，面板与摘要位随即按新语言重绘。
        // 客户端：写入桌面设置 clientUiLang，重启后保留；IDE 聊天页：语言跟随插件设置，这里只钉住本页（仅存内存）
        cycleLang();
        break;
      }
      case "speed":
        // 吐字速度明细侧栏：展开时立即取一次逐轮数据，之后随 10 秒轮询刷新
        o.speedOpen = !o.speedOpen;
        if (o.speedOpen) void loadSpeedTurns(o.pane.id);
        break;
      case "optFold":
        // 语义优化区块折叠 / 展开（按输入框只存内存）：本会话视图默认折叠，新对话的今日视图默认展开
        if (id === "today") o.pane.optOpen_today = o.pane.optOpen_today === false;
        else o.pane.optOpen_session = !o.pane.optOpen_session;
        break;
      case "activity":
        o.pane.activityExpanded = !o.pane.activityExpanded;
        // 仍是同一会话时可复用新鲜采样；归属改变由 scan/setBridges 清除。
        if (o.pane.activityExpanded) void loadActivity(); else clearMcp(o);
        break;
      case "edit":
        if (!o.editing && state.client && !state.configLoaded) state.note = bridgeDownText();
        else o.editing = !o.editing;
        break;
      case "done": o.editing = false; break;
      case "reset": c[listKey] = Core.sanitizeFields(editKindOf(o), null, state.client ? Core.CLIENT_DEFAULT_FIELDS : undefined); saveConfig(listKey); break;
      case "placeT": case "placeU":
        // 客户端分别切换会话概览 / 额度与用量的显示位置：摘要位在下一次扫描时移到新位置；切到右侧固定时面板保持打开
        if (state.client && Core.PLACEMENTS.includes(id)) {
          const key = act === "placeT" ? "clientTitlePlacement" : "clientUsagePlacement";
          c[key] = id;
          state.dockClosed = false;
          saveConfig(key);
          for (const p of state.panes.values()) p.needFit = true;
          queueScan();
        }
        break;
      case "up": moveField(c[listKey], id, -1); saveConfig(listKey); break;
      case "down": moveField(c[listKey], id, 1); saveConfig(listKey); break;
      case "style": if (Core.STYLES.includes(id)) { c.style = id; saveConfig("style"); } break;
      case "unit": if (Core.UNITS.includes(id)) { c.unit = id; saveConfig("unit"); } break;
      case "period": o.period = id === "session" || PERIODS.includes(id) ? id : ""; break;
      case "refresh": loadQuota().then(renderAll); loadToday().then(renderAll); loadPeriods().then(renderAll); break;
      case "monitor": case "prices":
        // 客户端：在客户端内部打开「Agy-Proxy · 会话监控」（与左侧栏菜单同一入口；价目在其「价格」页），先收起弹层
        if (state.client) { closePop(false); openNavView(NAV_VIEWS[1].tool); return; }
        sendAction(act === "monitor" ? "openMonitor" : "openPrices", act === "monitor" ? o.pane.id : undefined).then((r) => { if (!r) { state.note = bridgeDownText(); renderAll(); } });
        break;
      default: return;
    }
    renderAll();
  }

  function onPopChange(e) {
    const input = e.target;
    if (!(input instanceof HTMLInputElement) || !state.open) return;
    const id = input.getAttribute("data-field");
    if (!id) return;
    const list = fieldList(editKindOf(state.open));
    const item = list.find((x) => x.id === id);
    if (!item) return;
    item.on = input.checked;
    saveConfig(Core.fieldsKey(editKindOf(state.open), state.client));
    renderAll();
  }

  /** Esc 隐藏进度与子智能体侧卡：焦点在侧卡或其图标上、或没有任何焦点（页面空闲）时响应；输入框里的 Esc 仍留给宿主（停止生成）。已有摘要弹层打开时先由弹层处理 */
  function railEsc(e) {
    if (!state.client || !state.rail.open || state.open) return false;
    const a = document.activeElement;
    const inside = Boolean(a && ((railEl && railEl.contains(a)) || (a.closest && a.closest(".agp-k-rail"))));
    if (!inside && a && a !== document.body) return false;
    e.preventDefault();
    e.stopPropagation();
    if (state.rail.pair || state.rail.health) dismissRailDetail();
    else closeRail(true);
    return true;
  }

  function onDocPointerDown(e) {
    if (activityUi?.root.dataset.layout === "float" && !activityUi.collapsed && e.target instanceof Element &&
        e.target.closest('[data-testid="conversation-view"],[data-testid="agent-input-box"],.agy-composer-footer') && !e.target.closest(".agp-scope")) {
      activityUi.collapsed = true;
      paintActivityList(activityUi);
      renderRail();
    }
    if (railEl?.dataset.layout === "float" && state.rail.open && !state.config.clientRailPinned &&
        e.target instanceof Element && !e.target.closest(".agp-slot,.agp-scope") &&
        e.target.closest('[data-testid="conversation-view"],[data-testid="agent-input-box"],.agy-composer-footer')) closeRail(false);
    // 账号浮层：点在账号条或浮层里不算外部
    const inAccount = Boolean(e.target instanceof Node && ((accountPop && accountPop.contains(e.target)) || (accountChip && accountChip.contains(e.target))));
    if (accountPop && !inAccount) closeAccountPop(false);
    // 右侧固定面板不随点击外部收起
    if (!state.open || !popEl || openIsDock()) return;
    const t = e.target;
    const chip = chipOf(state.open);
    // 吐字速度明细侧栏是弹层的一部分：在侧栏里点击不算点击外部
    if (t instanceof Node && (popEl.contains(t) || (speedEl && speedEl.contains(t)) || (chip && chip.contains(t)))) return;
    closePop(false);
  }

  function onDocKeyDown(e) {
    if (e.key === "Escape" && activityUi?.drag) { cancelActivityDrag(); e.preventDefault(); e.stopPropagation(); return; }
    if (e.key === "Escape" && activityUi?.root.dataset.position === "left" && activityUi.root.contains(document.activeElement)) {
      e.preventDefault(); e.stopPropagation();
      activityUi.collapsed = true;
      paintActivityList(activityUi);
      renderRail();
      activityUi.toggle.focus({ preventScroll: true });
      return;
    }
    // 账号浮层打开时的 Esc 优先收起它（焦点可能已经不在浮层里）
    if (e.key === "Escape" && accountPop) { e.preventDefault(); e.stopPropagation(); closeAccountPop(true); return; }
    if (e.key === "Escape" && railEsc(e)) return;
    if (e.key !== "Escape" || !state.open) return;
    const chip = chipOf(state.open);
    const a = document.activeElement;
    const inSpeed = Boolean(a && speedEl && speedEl.contains(a));
    const inside = a && ((popEl && popEl.contains(a)) || inSpeed || (chip && chip.contains(a)));
    // 吐字速度明细侧栏展开时，Esc 先收起侧栏（焦点回到「吐字速度」卡片），弹层保持打开
    if (state.open.speedOpen && inside) { e.preventDefault(); e.stopPropagation(); closeSpeed(); return; }
    // 右侧固定面板只在焦点位于面板内时响应 Esc（在输入框里按 Esc 停止生成不应收起面板）
    if (openIsDock() && !inside) return;
    // 焦点在面板里时独占 Esc（避免宿主把 Esc 当成“停止生成”）；焦点在别处时只顺带收起面板
    if (inside) { e.preventDefault(); e.stopPropagation(); }
    closePop(Boolean(inside));
  }

  // ============================================================
  // 窗格跟踪：每个标题栏一个窗格，会话 ID 与运行状态各自独立
  // ============================================================

  const resizeObs = new ResizeObserver((entries) => {
    for (const en of entries) {
      for (const pane of state.panes.values()) {
        if (en.target === pane.bar || en.target === pane.footer) pane.needFit = true;
      }
    }
    queueScan();
  });

  function attachPane(pane, single) {
    const bar = pane.bar;
    const toolbar = bar.querySelector('[data-testid="pane-titlebar-toolbar"]');
    pane.toolbar = toolbar;
    // 宿主替换工具栏时不要把上轮挂载的摘要自己误当成标题容器。
    const parts = Array.from(bar.children).filter((c) => c !== toolbar && !c.classList.contains("agp-slot"));
    pane.barLeft = parts.find((c) => !c.contains(toolbar)) || parts[0] || null;
    pane.crumb = pane.barLeft ? Array.from(pane.barLeft.children).find((c) => c.querySelector("nav, [data-testid='breadcrumb-segment']")) || null : null;
    pane.root = paneRootOf(bar);
    const footer = pane.root ? pane.root.querySelector(".agy-composer-footer") : single ? document.querySelector(".agy-composer-footer") : null;
    if (footer !== pane.footer) {
      if (pane.footer) resizeObs.unobserve(pane.footer);
      pane.footer = footer;
      if (footer) resizeObs.observe(footer);
      pane.needFit = true;
    }
    const kids = footer ? Array.from(footer.children).filter((c) => !c.classList.contains("agp-slot")) : [];
    pane.footerLeft = kids.length >= 2 ? kids[0] : null;
    pane.footerRight = kids.length >= 2 ? kids[kids.length - 1] : null;
    if (state.client) {
      placeClientSlots(pane, toolbar);
      placeRailSlot(pane, toolbar);
      return;
    }
    // 宿主重渲染可能替换父节点；从 New Chat 进入会话时宿主会把标题追加到摘要位后面，
    // 所以每次扫描都确认摘要位紧跟在标题之后
    const titleMisplaced = pane.crumb ? pane.crumb.nextElementSibling !== pane.titleSlot : pane.titleSlot.parentElement !== pane.barLeft;
    if (pane.barLeft && titleMisplaced) {
      if (pane.crumb) pane.crumb.after(pane.titleSlot); else pane.barLeft.appendChild(pane.titleSlot);
      pane.needFit = true;
    }
    if (pane.footerRight && pane.usageSlot.parentElement !== pane.footerRight) {
      pane.footerRight.prepend(pane.usageSlot);
      pane.needFit = true;
    }
    if (!pane.barLeft) pane.titleSlot.remove();
    if (!pane.footerRight) pane.usageSlot.remove();
  }

  /**
   * 桌面客户端：两个摘要位挨在一起（会话摘要在前），按设置放在
   * - titlebar / dock：窗格标题栏最右侧，紧挨在宿主工具栏（⋮ / Open IDE）左边；
   * - model：聊天输入框左组里模型选择按钮的右边（找不到模型按钮时回落到 composer）；
   * - composer：聊天输入框工具栏最右侧那一组控件的最前面（权限选择、发送按钮的左边）。
   * 每次扫描都确认位置，宿主重渲染把它们挤走时放回去。
   */
  function placeClientSlots(pane, toolbar) {
    // 两个摘要位各自按自己设置的位置落脚（见 placeFloatSlots）；悬浮项恒落在标题栏
    placeFloatSlots(pane, toolbar);
  }

  /**
   * 有悬浮项时两个摘要位分别落脚：悬浮项恒在标题栏工具栏左侧（紧挨宿主的 Overview 图标），另一项沿用设置的位置；
   * 同一落脚处内会话概览在前、额度与用量在后。每次扫描都确认位置，顺序已正确时不移动（避免反复触发 DOM 变更）。
   */
  function placeFloatSlots(pane, toolbar) {
    const homeOf = (kind) => (floatOn(kind) ? "bar" : clientHome(pane, kind));
    const groups = { bar: [], left: [], right: [] };
    for (const [kind, slot] of [["title", pane.titleSlot], ["usage", pane.usageSlot]]) groups[homeOf(kind)].push(slot);
    // 标题栏：从靠近工具栏的一端往前排，保证 [会话概览][额度与用量][工具栏]
    if (groups.bar.length && toolbar) {
      let ref = toolbar;
      for (let i = groups.bar.length - 1; i >= 0; i--) {
        if (ref.previousElementSibling !== groups.bar[i]) { ref.before(groups.bar[i]); pane.needFit = true; }
        ref = groups.bar[i];
      }
    }
    // 模型旁：插在模型按钮所在节点之后
    const anchor = groups.left.length ? modelAnchor(pane) : null;
    if (anchor) {
      let prev = anchor;
      for (const s of groups.left) { if (prev.nextElementSibling !== s) { prev.after(s); pane.needFit = true; } prev = s; }
    }
    // 输入框右侧：放在右组最前面
    const right = groups.right.length ? pane.footerRight : null;
    if (right) {
      if (right.firstElementChild !== groups.right[0]) { right.prepend(groups.right[0]); pane.needFit = true; }
      let prev = groups.right[0];
      for (const s of groups.right.slice(1)) { if (prev.nextElementSibling !== s) { prev.after(s); pane.needFit = true; } prev = s; }
    }
    // 位置切换或容器临时丢失时，清掉旧位置的摘要；下次扫描会复用原节点重挂。
    if (!toolbar) for (const slot of groups.bar) slot.remove();
    if (!right) for (const slot of groups.right) slot.remove();
  }

  /** 「进度」「子智能体」两个图标放在宿主「Open IDE」按钮之后；找不到该按钮时放在工具栏之后。每次扫描都确认位置，宿主重渲染挤走时放回去 */
  function placeRailSlot(pane, toolbar) {
    if (!toolbar) { pane.railSlot.remove(); return; }
    const s = pane.railSlot;
    const openBtn = toolbar.querySelector('[data-testid="open-editor-single"]');
    const ref = openBtn || toolbar;
    if (ref.nextElementSibling !== s) { ref.after(s); pane.needFit = true; }
  }

  function newPane(bar) {
    const pane = {
      bar, id: "", running: false, needFit: true,
      root: null, toolbar: null, barLeft: null, crumb: null, footer: null, footerLeft: null, footerRight: null,
      // translate=no：桌面客户端的界面翻译引擎跳过摘要位
      titleSlot: h("span", { class: "agp-scope agp-slot agp-k-title", hidden: true, "data-agp": "title", translate: "no" }),
      usageSlot: h("span", { class: "agp-scope agp-slot agp-k-usage", hidden: true, "data-agp": "usage", translate: "no" }),
      // 「进度」「子智能体」两个图标的摘要位（客户端：放在宿主「Open IDE」旁）
      railSlot: h("span", { class: "agp-scope agp-slot agp-k-rail", hidden: true, "data-agp": "rail", translate: "no" }),
    };
    resizeObs.observe(bar);
    state.panes.set(bar, pane);
    return pane;
  }

  function dropPane(pane) {
    if (state.open && state.open.pane === pane) closePop(false, false);
    pane.titleSlot.remove();
    pane.usageSlot.remove();
    resizeObs.unobserve(pane.bar);
    if (pane.footer) resizeObs.unobserve(pane.footer);
    pane.railSlot.remove();
    state.panes.delete(pane.bar);
  }

  function renderPane(pane) {
    const a = renderChip("title", pane);
    const b = renderChip("usage", pane);
    renderRailIcons(pane);
    if (a || b || pane.needFit) {
      pane.needFit = false;
      fitPane(pane);
    }
  }

  function renderAll() {
    if (state.destroyed) return;
    for (const pane of state.panes.values()) renderPane(pane);
    ensureDock();
    renderRail();
    renderPop();
    // 账号条（仅客户端）：文本只在变化时写入；浮层跟随账号条位置
    if (accountChip) { updateAccountChip(); if (accountPop) positionAccountPop(); }
    // 联网自检浮窗：只在语言或深浅色变化时重绘（数据轮询不重建，避免打断浮窗内的键盘焦点）
    if (netEl && (netEl.getAttribute("data-lang") !== state.lang || netEl.classList.contains("agp-light") !== isLight())) renderNet();
  }

  /**
   * 客户端：调用激活（窗格开始生成）时自动显示右侧「进度与子智能体」侧卡（本脚本自绘，不再点击宿主的侧栏开关）。
   * 只在由未运行变为运行的瞬间触发一次：用户在本次运行中手动收起后不会被重新打开；设置未确认加载时不动作。
   */
  function autoOpenSide(pane) {
    if (!state.client || !state.configLoaded || state.config.clientAutoSide !== true || state.destroyed || railPane() !== pane) return;
    state.rail.open = true;
    // 新对话首条消息的瞬间还没有会话 ID，拿到 ID 后由扫描补取
    if (pane && pane.id) loadRail(pane).then(renderAll);
    for (const p of state.panes.values()) p.needFit = true;
    renderAll();
  }

  // ============================================================
  // 右侧「进度与子智能体」侧卡（仅桌面客户端）：跟随当前窗格，空间不足时局部悬浮。
  // 标题栏图标手动开关；有进行中的工作时右缘淡光 + 星粒子向内扩散
  // ============================================================

  let railEl = null;
  let glowEl = null;
  const RAIL_POLL_MS = 3000;

  // 2.43 的平铺布局外壳与实际窗格复用同一 ID；只有内层负责焦点与输入。
  const ACTIVITY_PANE = "[data-pane-id]:not([data-tiling-pane])";
  const ACTIVITY_VIEW = '[data-testid="conversation-view"]';
  function activityVisible(el) {
    return Boolean(el?.isConnected && !el.closest('[hidden],[inert],[aria-hidden="true"],.agp-scope') &&
      el.getClientRects().length && getComputedStyle(el).visibility === "visible");
  }

  function activityProjects() {
    // 侧栏 projects 只有展示字段，归档位要读宿主导航本身使用的项目服务。
    try {
      const list = findHostCore()?.projectManagementService?.projectsStateProvider?.getState();
      if (!Array.isArray(list)) return null;
      const projects = new Map();
      for (const item of list) {
        const p = item?.project;
        if (!p?.id || typeof p.id !== "string") continue;
        if (projects.has(p.id)) return null;
        projects.set(p.id, { id: p.id, name: p.name, archived: p.archived !== false });
      }
      return projects;
    } catch { return null; }
  }

  /** 同时核对可见边界、宿主焦点和刚读到的 ID，避免重渲染期间复用旧窗格。 */
  function railPane() {
    const panes = Array.from(state.panes.values()).filter((p) => activityVisible(p.bar));
    const roots = Array.from(document.querySelectorAll(ACTIVITY_PANE)).filter(activityVisible);
    const single = panes.length === 1 && roots.length <= 1;
    const active = roots.filter((el) => !el.hasAttribute("data-pane-unfocused"));
    if (!panes.length || (roots.length && active.length !== 1) || (!single && !roots.length)) return null;
    const root = active[0];
    const matches = single ? panes : panes.filter((p) => p.bar.closest(ACTIVITY_PANE) === root);
    if (matches.length !== 1) return null;
    const pane = matches[0];
    if (!pane.id || pane.id !== paneSessionId(pane, single) || panes.some((p) => p !== pane && p.id === pane.id)) return null;
    if (root) {
      const paneId = root.dataset.paneId;
      if (!paneId || roots.some((el) => el !== root && el.dataset.paneId === paneId)) return null;
      const views = Array.from(root.querySelectorAll(ACTIVITY_VIEW)).filter(activityVisible);
      if (views.length !== 1 || views[0].dataset.cascadeId !== pane.id) return null;
      let focused;
      try { focused = findHostStore()?.getState()?.multiConvoLayout?.focusedPaneId; } catch { return null; }
      if ((!single || focused) && focused !== paneId && focused !== pane.id) return null;
    }
    return pane;
  }

  let composing = false, blockedPress = false, navNote = null, navTimer = 0, navSeq = 0;
  function onComposition(e) { composing = e.type === "compositionstart"; }
  function onActivityPress(e) {
    // 鼠标按下会使编辑器失焦并结束合成；在失焦之前记录这一次操作，绝不读取草稿。
    blockedPress = composing && Boolean(e.target.closest?.("[data-agp-activity]"));
    if (blockedPress) e.preventDefault();
  }
  if (state.client) {
    document.addEventListener("compositionstart", onComposition, true);
    document.addEventListener("compositionend", onComposition, true);
    document.addEventListener("pointerdown", onActivityPress, true);
  }

  function clearNavNote() {
    clearTimeout(navTimer);
    navNote?.remove(); navNote = null;
  }

  function navNotice(zh, en, ru) {
    clearNavNote();
    navNote = h("div", { class: "agp-scope agp-nav-status", role: "status", translate: "no",
      text: state.lang === "zh" ? zh : state.lang === "ru" ? ru : en,
      style: { position: "fixed", top: "48px", left: "50%", transform: "translateX(-50%)", zIndex: "2147483646",
        pointerEvents: "none", fontSize: "12px", padding: "7px 12px", borderRadius: "8px", maxWidth: "85vw",
        color: "var(--agp-fg)", background: "var(--agp-tile)", boxShadow: "var(--agp-shadow)" } });
    document.body.append(navNote);
    navTimer = window.setTimeout(clearNavNote, 2600);
  }

  function nativeActivityLink(id) {
    // 宿主可能重开已保存的分组，聚焦到另一个项目并自动取消归档；只检查分组 ID 索引。
    const storage = findHostCore()?.storageService;
    if (typeof storage?.get !== "function") return null;
    const raw = storage.get("antigravity-multi-conversation-layout-v3-index");
    if (raw != null) {
      const groups = JSON.parse(raw);
      if (!Array.isArray(groups) || groups.some((g) => !Array.isArray(g) || g.includes(id))) return null;
    }
    const rows = Array.from(document.querySelectorAll('[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"]'))
      .filter((el) => el.dataset.cascadeId === id && activityVisible(el));
    if (rows.length !== 1 || rows[0].querySelector('input,textarea,[contenteditable="true"],[data-testid="conversation-restore-button"],[data-testid="conversation-delete-button"]')) return null;
    const links = rows[0].querySelectorAll(":scope > a");
    const link = links[0];
    if (links.length !== 1 || !activityVisible(link) || link.closest('[aria-disabled="true"],[disabled]') ||
      link.target || link.hasAttribute("download") || !link.hasAttribute("href") || getComputedStyle(link).pointerEvents === "none") return null;
    const url = new URL(link.href);
    return url.origin === location.origin && url.pathname === new URL("/c/" + id, location.href).pathname ? link : null;
  }

  function navigateActivity(id, ctrl) {
    if (!state.client || state.destroyed || !state.config.enabled || typeof id !== "string" || !ID_RE.test(id) || id === "conversation") return;
    const seq = ++navSeq, bridges = state.bridges;
    clearNavNote();
    if (composing || blockedPress) {
      blockedPress = false;
      return navNotice("请先完成输入法组词", "Finish composing text first", "Завершите ввод текста");
    }
    const manual = () => navNotice("请从原生会话列表切换", "Switch from the native conversation list", "Выберите чат в основном списке");
    try {
      const host = findHostStore()?.getState();
      const entry = host?.trajectorySummaries?.summaries?.[id];
      if (!entry || !activityMain(id, entry, activityProjects(), host)) return manual();
      const before = railPane();
      if (before?.id === id) return;
      const boundaries = Array.from(document.querySelectorAll(ACTIVITY_PANE)).filter(activityVisible);
      if (!before && boundaries.length > 1) return manual();
      const views = Array.from(document.querySelectorAll(ACTIVITY_VIEW)).filter((el) => el.dataset.cascadeId === id && activityVisible(el));
      let target = null;
      if (views.length) {
        target = views[0].closest(ACTIVITY_PANE);
        const panes = Array.from(state.panes.values()).filter((p) => activityVisible(p.bar) && p.bar.closest(ACTIVITY_PANE) === target);
        // 只把按下事件交给宿主窗格根的聚焦处理器，不触发标题工具栏或聊天内控件。
        if (views.length !== 1 || !target?.dataset.paneId || !target.hasAttribute("data-pane-unfocused") || !before ||
          boundaries.filter((el) => el.dataset.paneId === target.dataset.paneId).length !== 1 ||
          panes.length !== 1 || panes[0].id !== id || paneSessionId(panes[0], false) !== id ||
          typeof fiberOf(target)?.memoizedProps?.onMouseDown !== "function") return manual();
      } else if (ctrl) {
        return navNotice("目标未在当前窗口打开", "Not open in this window", "Чат не открыт в этом окне");
      }
      const link = target ? null : nativeActivityLink(id);
      if (!target && !link) return manual();
      navNotice("正在切换会话…", "Switching conversation…", "Переключение чата…");
      if (target) target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
      else {
        // 原生 ButtonLink 走 onActivate；即使宿主卸载了处理器，也禁止浏览器默认整页跳转。
        const prevent = (e) => e.preventDefault();
        link.addEventListener("click", prevent, { once: true });
        try { link.click(); } finally { link.removeEventListener("click", prevent); }
      }
      queueScan();
      const started = Date.now(), previous = before?.id;
      const check = () => {
        if (seq !== navSeq) return;
        const now = railPane();
        if (bridges !== state.bridges || (now && now.id !== previous && now.id !== id) ||
          (now?.id === id && (!target || now.bar.closest(ACTIVITY_PANE) === target))) return clearNavNote();
        if (Date.now() - started >= 1800) return manual();
        later(check, 120);
      };
      later(check, 150);
    } catch { manual(); }
  }

  function destroyActivityNav() {
    navSeq++;
    clearNavNote();
    document.removeEventListener("compositionstart", onComposition, true);
    document.removeEventListener("compositionend", onComposition, true);
    document.removeEventListener("pointerdown", onActivityPress, true);
  }

  /** 是否有进行中的工作：窗格正在生成，或适配器给出了运行中的子智能体 */
  function railLive(pane) {
    if (!pane || !state.client || state.bridgeDown || !state.config.enabled) return false;
    const status = activityFor(pane.id)?.status;
    if (["fail", "stopped", "done", "down"].includes(status)) return false;
    if (pane.running || ["run", "warn", "long"].includes(status)) return true;
    const c = pane.id ? state.rail.calls.get(pane.id) : null;
    const lc = pane.id && state.rail.local && state.rail.local.id === pane.id ? state.rail.local : null;
    // 宿主状态仓库：父会话标记了运行中的子智能体，或任一子调用处于运行状态
    if (lc && (lc.active || lc.rows.some((x) => subState(x) === "run"))) return true;
    return Boolean(c && c.rows.some((x) => x && x.status === "running"));
  }

  // 绑定粒度是当前窗格 + 会话 + 桥代次。切换后，旧轮询、分页和对比一律作废。
  function resetRail(pane = null) {
    const r = state.rail;
    r.generation++;
    failedReserve = null;
    r.target = pane; r.id = pane?.id || "";
    r.pending = r.before = r.pair = r.local = null;
    r.all = r.expanded = r.health = false;
    r.progress.clear(); r.calls.clear();
    clearRailSpace();
    if (railEl) { railEl.replaceChildren(); delete railEl.dataset.key; }
  }

  function railCurrent(pane, generation) {
    return !state.destroyed && state.rail.generation === generation && pane.id === state.rail.id &&
      state.rail.target === pane && railPane() === pane && document.visibilityState === "visible";
  }

  async function loadRail(pane) {
    const r = state.rail;
    if (!state.client || !pane?.id || !railCurrent(pane, r.generation) || state.bridges.length !== 1) return;
    if (r.pending) return r.pending;
    const { id, generation } = r;
    refreshLocal(pane);
    const pending = Promise.all([
      bridgeFetch("/v1/progress?id=" + encodeURIComponent(id) + (r.v1 ? "&currentRun=1" : ""), undefined, true),
      bridgeFetch("/v1/host-meta?id=" + encodeURIComponent(id), undefined, true),
    ]);
    r.pending = pending;
    const [prog, meta] = await pending;
    if (r.pending !== pending) return;
    r.pending = null;
    if (!railCurrent(pane, generation)) return;
    if (!prog && !meta) state.bridgeDown = true;
    const current = r.progress.get(id)?.data;
    const page = prog?.progress;
    if (current && current.runStartIdx !== page?.runStartIdx) {
      r.expanded = r.all = false; r.pair = r.before = null;
      if (state.open?.pane === pane) { clearMcp(state.open); state.open.subOpen = ""; }
    }
    const data = r.v1 && r.expanded ? Core.mergeRunPage(current, page) : page;
    r.progress.set(id, { data, at: Date.now() });
    const calls = meta?.hostMeta?.subagentCalls;
    r.calls.set(id, calls?.hostSource === "desktop" && calls.sessionId === id && Array.isArray(calls.rows) ? calls : null);
    if (r.show.s && !state.bridgeDown) await loadKidMetrics(visibleKids(), pane, true);
  }

  async function earlierSteps(pane) {
    const r = state.rail;
    const { id, generation } = r;
    const data = r.progress.get(id)?.data;
    const before = data?.nextBeforeIdx;
    if (!r.v1 || r.before !== null || !Number.isSafeInteger(before) || !Number.isSafeInteger(data.runStartIdx)) return;
    r.before = before;
    const json = await bridgeFetch("/v1/progress?id=" + encodeURIComponent(id) + "&currentRun=1&beforeIdx=" + before + "&runStartIdx=" + data.runStartIdx, undefined, true);
    if (generation !== r.generation || r.before !== before) return;
    r.before = null;
    const latest = r.progress.get(id)?.data;
    if (!railCurrent(pane, generation) || latest?.nextBeforeIdx !== before || latest.runStartIdx !== data.runStartIdx) return;
    if (!json?.progress) { await loadRail(pane); return; }
    r.progress.set(id, { data: Core.mergeRunPage(latest, json.progress, true), at: Date.now() });
  }

  function visibleKids() {
    const r = state.rail;
    const ids = railKids(r.id);
    if (r.pair) return r.pair.filter((id) => ids.includes(id));
    if (!r.all || !railEl) return ids.slice(0, 3);
    const box = railEl.getBoundingClientRect();
    const visible = Array.from(railEl.querySelectorAll(".agp-subc")).filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.bottom > box.top && rect.top < box.bottom && ids.includes(el.dataset.id);
    }).map((el) => el.dataset.id);
    return visible.length ? visible : ids.slice(0, 3);
  }

  // 数值、进度共用三个请求槽；展开全部仅更新可见项，滚动后不追补已离屏的子项。
  const kidRequests = new Map();
  async function loadKidMetrics(ids, pane, progress) {
    const r = state.rail;
    const gen = r.generation;
    const current = () => pane && railCurrent(pane, gen) && state.bridges.length === 1 && !state.bridgeDown;
    for (const id of new Set(ids)) {
      if (!current()) return;
      while (kidRequests.size >= 3) await Promise.race(kidRequests.values());
      if (!current() || !ID_RE.test(id) || kidRequests.has(id)) continue;
      const selected = () => (state.open?.pane === pane && (state.open.subOpen === id || state.open.kids?.slice(0, 3).includes(id))) ||
        (r.show.s && visibleKids().includes(id));
      if (!selected()) continue;
      const fresh = (entry) => entry && Date.now() - entry.at < 2500;
      if (fresh(state.sessions.get(id)) && (!progress || fresh(r.progress.get(id)))) continue;
      const job = (async () => {
        if (!fresh(state.sessions.get(id))) await loadSession(id);
        if (progress && current() && selected() && !fresh(r.progress.get(id))) await loadSubProgress(id);
      })().finally(() => kidRequests.delete(id));
      kidRequests.set(id, job);
    }
    await Promise.all(ids.map((id) => kidRequests.get(id)));
  }

  /** 空闲快照不代表成功；只有明确的结束证据才标为结束。 */
  function subState(x) {
    if (!x) return "unknown";
    if (x.status === "running") return "run";
    if (x.status === "stopping") return "stopping";
    if (x.status === "stopped") return "stopped";
    if (x.status === "done" || isNum(state.rail.progress.get(x.id)?.data?.runCompletedMs)) return "done";
    return x.raw === 1 ? "idle" : "unknown";
  }

  /** 只显示归属明确的直系快照，桥返回的 partial 不代表完整历史。 */
  function railKidRows(id) {
    const r = state.rail;
    const local = id && r.local && r.local.id === id ? r.local : null;
    const calls = id ? r.calls.get(id) : null;
    const rows = local ? local.rows.slice().sort((a, b) => (b.createdMs || 0) - (a.createdMs || 0)) : calls ? calls.rows.slice() : [];
    return rows.filter((x) => x && typeof x.id === "string" && ID_RE.test(x.id) && x.id !== id);
  }
  /** 当前会话的子智能体 id（顺序与侧卡显示一致） */
  function railKids(id) { return railKidRows(id).map((x) => x.id); }

  /** 宿主状态仓库（带 trajectorySummaries，适配器读的就是它）：不依赖适配器和宿主右侧栏，找到后缓存，失效时重找；找不到时 30 秒内不重复遍历 React 树 */
  let hostStore = null;
  let hostStoreMissAt = 0;
  function findHostStore() {
    if (hostStore) {
      try { if (hostStore.getState().trajectorySummaries.summaries) return hostStore; } catch { /* 仓库失效：重新查找 */ }
      hostStore = null;
    }
    if (Date.now() - hostStoreMissAt < 30000) return null;
    const rootEl = document.getElementById("root") || document.body.firstElementChild;
    const ck = rootEl ? Object.keys(rootEl).find((k) => k.startsWith("__reactContainer$")) : null;
    const start = ck ? rootEl[ck] : null;
    if (start) {
      const stack = [start.stateNode && start.stateNode.current ? start.stateNode.current : start];
      const seen = new Set();
      let n = 0;
      while (stack.length && n < 300000) {
        const x = stack.pop();
        n++;
        if (!x || seen.has(x)) continue;
        seen.add(x);
        const p = x.memoizedProps;
        const s = p && typeof p === "object" ? p.store : null;
        if (s && typeof s.getState === "function") {
          try { if (s.getState().trajectorySummaries.summaries) { hostStore = s; return s; } } catch { /* 不是目标仓库 */ }
        }
        if (x.child) stack.push(x.child);
        if (x.sibling) stack.push(x.sibling);
      }
    }
    hostStoreMissAt = Date.now();
    return null;
  }

  /** 当前会话的子智能体调用：只读状态仓库里的元数据（ID、状态、步数、创建时间），不读标题、摘要或提示词；取不到返回 null（未知，不当作 0）。只在本页内存里使用，不上报 */
  function localSubagents(pane) {
    if (!pane || !pane.id || typeof Core.directSubagentCalls !== "function") return null;
    const store = findHostStore();
    if (!store) return null;
    let summaries;
    try { summaries = store.getState().trajectorySummaries.summaries; } catch { return null; }
    const calls = Core.directSubagentCalls(summaries, pane.id);
    if (!calls) return null;
    const parent = summaries[pane.id];
    return {
      rows: calls.rows.map((r) => ({ ...r, raw: summaries[r.id] ? summaries[r.id].status : undefined })),
      active: Boolean(parent && parent.hasRunningSubagents === true),
    };
  }

  function refreshLocal(pane) {
    const calls = localSubagents(pane);
    state.rail.local = calls ? { id: pane.id, rows: calls.rows, active: calls.active } : null;
  }

  // ---- 步骤时间线（侧卡「运行进度」与会话概览「子智能体记录」共用）：只用步骤类型、序号、起止时间与子智能体元数据，不读步骤内容 ----

  /** 时长显示：不足 1 分钟用「6.2 s」，否则 m:ss / h:mm:ss */
  function fmtDur(ms) {
    if (!isNum(ms) || ms < 0) return "—";
    if (ms < 60000) return `${Core.formatSeconds(ms)} s`;
    const sec = Math.floor(ms / 1000);
    const hh = Math.floor(sec / 3600);
    const mm = Math.floor((sec % 3600) / 60);
    const ss = String(sec % 60).padStart(2, "0");
    return hh ? `${hh}:${String(mm).padStart(2, "0")}:${ss}` : `${mm}:${ss}`;
  }

  /** 进度数据按序号升序；不是数组（未知）时返回 null */
  const ascRows = (data) => (data && Array.isArray(data.rows) ? data.rows.slice().sort((a, b) => a.index - b.index) : null);

  /** 当前一轮：最近一次「用户输入」（类型 14）之后的步骤；旧库没有类型列或窗口内没有用户输入时取全部 */
  function currentRun(rows) {
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i].type === 14) return { input: rows[i], steps: rows.slice(i + 1) };
    return { input: null, steps: rows };
  }

  /** 步骤状态：done 已结束 / run 进行中（库里标记进行中且该会话确在运行，避免中断后的旧行一直闪）/ wait 已记录 */
  const stepState = (x, live) => (isNum(x.completedMs) ? "done" : x.running === true && live ? "run" : "wait");

  /**
   * 合并成时间线分组：相邻、同类型且都已结束的步骤合成一组（×N，耗时相加）；进行中的步骤单独一组。
   * 仅合并已知类型的相邻步骤。缺少真实起止时不拿上一条记录的结束时刻补齐。
   */
  function stepGroups(steps, live, kids, now) {
    const out = [];
    for (const x of steps) {
      const st = stepState(x, live);
      const own = isNum(x.startedMs) ? (st === "done" ? x.completedMs - x.startedMs : st === "run" ? now - x.startedMs : null) : null;
      const ms = isNum(own) && own >= 0 ? own : null;
      const prev = out[out.length - 1];
      if (prev && prev.st === "done" && st === "done" && Number.isInteger(x.type) && prev.type === x.type && prev.index + prev.n === x.index) {
        prev.n += 1;
        prev.ms = isNum(prev.ms) && isNum(ms) ? prev.ms + ms : null;
        continue;
      }
      out.push({ type: x.type, index: x.index, st, ms, n: 1 });
    }
    const running = kids.filter((k) => subState(k) === "run").length;
    for (const g of out) g.desc = g.st === "run" && running ? L("railKidsRunning", { n: running }) : "";
    return out;
  }

  /** 时间线：只显示最近 max 组，更早的折叠成一行说明；状态同时用圆点颜色与读屏文字表达 */
  function timeline(groups, max) {
    const shown = groups.slice(-max);
    const more = groups.length - shown.length;
    const stText = { done: L("railStepDone"), run: L("running"), wait: L("railStepWait") };
    return h("ol", { class: "agp-tl" },
      more > 0 ? h("li", { class: "agp-tl-more", text: L("railEarlier", { n: more }) }) : null,
      shown.map((g) => {
        const name = (Number.isInteger(g.type) ? Core.stepTypeLabel(state.lang, g.type) : L("railStepN", { n: g.index })) + (g.n > 1 ? ` ×${g.n}` : "");
        return h("li", { "data-st": g.st },
          h("b", { text: name, title: name }),
          h("span", { text: g.desc, title: g.desc || null }),
          h("u", { text: isNum(g.ms) && g.ms >= 0 ? fmtDur(g.ms) : g.st === "run" ? L("running") : "—" }),
          h("span", { class: "agp-sr", text: ` · ${stText[g.st]}` }));
      }));
  }

  const SUB_TAG = { run: "running", done: "railEnd", idle: "idle", stopped: "subStopped", stopping: "subStopping" };

  /** 子智能体自己会话库里的数值（Token、费用、模型）；取不到返回 null */
  function subData(id) {
    const c = state.sessions.get(String(id));
    return c && c.data && c.data.found ? c.data : null;
  }

  const railBtn = (act, text, attrs) => h("button", { type: "button", class: "agp-btn", "data-act": act, "data-fkey": act, text, ...attrs });
  const railHint = (text) => h("span", { class: "agp-rail-hint", text });
  const railStates = { wait: "railWait", fail: "railFailed", stopped: "subStopped", done: "railEnd", long: "railLong", warn: "railWarn", down: "railDown", run: "running", idle: "idle" };

  function kidSpan(x) {
    return Core.observedSpan(state.rail.progress.get(x.id)?.data, subState(x) === "run");
  }

  function subCard(x, axis) {
    const st = subState(x);
    const sd = subData(x.id);
    const span = kidSpan(x);
    const parts = [L("railSteps", { n: x.stepCount ?? "—" }), isNum(sd?.totals?.total) ? tok(sd.totals.total) + " Token" : "— Token"];
    if (span) parts.push((span.partial ? L("railObservedTime") + " " : "") + fmtDur(span.end - span.start));
    const bar = axis && span && span.end > span.start ? h("span", { class: "agp-subc-bar", "data-partial": String(span.partial), "aria-hidden": "true" },
      h("i", { style: { left: (span.start - axis.start) * 100 / axis.width + "%", width: (span.end - span.start) * 100 / axis.width + "%" } })) : null;
    return h("button", { type: "button", class: "agp-subc", "data-act": "railSub", "data-id": x.id, "data-fkey": "kid:" + x.id, "data-st": st },
      h("span", { class: "agp-subc-h" }, h("i", { class: "agp-subc-dot", "data-st": st, "aria-hidden": "true" }),
        h("b", { text: x.id.slice(0, 8) }), h("span", { class: "agp-tag", "data-st": st, text: L(SUB_TAG[st] || "unknown") })),
      bar, h("span", { class: "agp-subc-s", text: parts.join(" · ") }));
  }

  function compareKids(kids, pair) {
    return h("section", { class: "agp-sec" }, secH("stacks", L("railCompare")),
      h("div", { class: "agp-dual" }, pair.map((id, i) => {
        const x = kids.find((k) => k.id === id);
        const sd = subData(id), span = kidSpan(x);
        const select = h("select", { "aria-label": L("railPick", { n: i + 1 }), "data-fkey": "pick" + i, "data-pick": i },
          kids.map((k) => h("option", { value: k.id, selected: k.id === id, disabled: k.id === pair[1 - i], text: k.id.slice(0, 12) })));
        const metrics = [[L("railState"), L(SUB_TAG[subState(x)] || "unknown")],
          [L(span?.partial ? "railObservedTime" : "railTime"), span ? fmtDur(span.end - span.start) : "—"],
          [L("railRecords"), x.stepCount ?? "—"], ["Token", isNum(sd?.totals?.total) ? tok(sd.totals.total) : "—"],
          [L("cacheHit"), Core.formatPct(sd?.avg?.hitRate)]];
        return h("div", { class: "agp-rail-card" }, select, metrics.map(([label, value]) => [railHint(label), h("b", { text: value })]));
      })), railHint(L("railCumulative")));
  }

  function railBody(pane, live) {
    const r = state.rail, id = pane.id, now = Date.now();
    const down = state.bridgeDown || state.bridges.length !== 1;
    const p = r.progress.get(id), data = p?.data;
    const rows = ascRows(data);
    const kids = railKidRows(id), activity = activityFor(id);
    const run = currentRun(rows || []), latest = run.steps.at(-1);
    const known = Number.isSafeInteger(data?.runStartIdx) || !!run.input;
    const status = down ? "down" : activity?.status || (live ? "run" : "unknown");
    const stopping = status === "stopped" && activity?.code === 3;
    const ended = !down && !stopping && status !== "wait" && (status === "done" || status === "fail" || status === "stopped" || (!live && isNum(data?.runCompletedMs)));
    const label = L(stopping ? "subStopping" : railStates[status] || "unknown");
    const span = Core.observedSpan(data, live);
    const start = data?.runStartedMs ?? data?.runInputMs;
    const end = data?.runCompletedMs ?? (live ? now : null);
    const time = isNum(start) && isNum(end) && end >= start
      ? L(isNum(data.runStartedMs) ? "railElapsedTime" : "railFromInput") + " " + fmtDur(end - start)
      : span ? L("railObservedTime") + " " + fmtDur(span.end - span.start) : "";
    const head = h("header", { class: "agp-pop-h" }, h("span", { class: "agp-pop-ic" }, icon("side", 16)),
      h("div", { class: "agp-pop-t" }, h("b", { text: L("railTitle") }), h("span", { class: "agp-pop-sub", text: [label, !down && time].filter(Boolean).join(" · ") })),
      h("button", { type: "button", class: "agp-ib", "data-act": "railPin", "data-fkey": "railPin", "aria-label": L("railPinned"), title: L("railPinned"), "aria-pressed": String(state.config.clientRailPinned) }, icon("railPin", 15)),
      h("button", { type: "button", class: "agp-ib", "data-act": "railClose", "data-fkey": "railClose", "aria-label": L("close"), title: L("close") }, icon("close", 16)));
    const groups = stepGroups(run.steps, live, kids, now);
    const lastAt = Math.max(activity?.lastActiveAt || 0, latest?.completedMs || latest?.startedMs || latest?.createdMs || 0);
    const name = latest && Number.isInteger(latest.type) ? Core.stepTypeLabel(state.lang, latest.type) : L("unknown");
    const current = h("section", { class: "agp-rail-card", "data-state": status },
      h("b", { text: ended ? L("railReview") : status === "wait" ? label : (latest?.running && live ? L("railCurrent") + " · " + name : label) }),
      ended ? [railHint(L("railFiles") + " · " + (data?.fileOperationCount ?? (known && rows ? run.steps.filter((x) => x.type === 86).length + " · " + L("railPartial") : "—"))),
        railHint(L("railTest") + " · " + L("railUnsure") + " / " + L("railAccepted") + " · " + L("railUnsure")),
        groups.length ? railBtn("railEvidence", L("railEvidence")) : null] : null,
      railHint(L("railUpdated") + " · " + (lastAt ? Core.formatClock(lastAt) : "—")));
    const hasOlder = Number.isSafeInteger(data?.nextBeforeIdx);
    const earlier = (!r.expanded && groups.length > 3) || hasOlder;
    const progress = h("section", { class: "agp-sec" }, secH("history", L("railRecords"), known && !data?.truncated ? "" : L("railPartial")),
      groups.length ? timeline(r.expanded ? groups : groups.slice(-3), groups.length) : railHint(L(!p ? "loading" : !rows ? "railUnknown" : live && known ? "railWaitFirst" : "railNone")),
      h("div", { class: "agp-rail-tools" }, earlier ? railBtn("railEarlier", L(r.before !== null ? "loading" : "railPrev"), { disabled: r.before !== null }) : null,
        r.expanded ? railBtn("railLess", L("railLess")) : null));
    const spans = kids.map(kidSpan).filter(Boolean);
    const min = Math.min(...spans.map((v) => v.start)), max = Math.max(...spans.map((v) => v.end));
    const axis = !r.compact && max > min ? { start: min, width: max - min } : null;
    const sub = h("section", { class: "agp-sec" }, secH("stacks", L("railSubagents"), L("railObserved", { n: kids.length })),
      kids.length ? [h("div", { class: "agp-rail-tools" }, railBtn("railCompact", L(r.compact ? "railAxis" : "railRows")),
        kids.length > 3 ? railBtn("railAll", L(r.all ? "railLess" : "railExpand") + " " + kids.length, { "aria-expanded": String(r.all) }) : null),
        railHint(L("railSessionLevel")), axis ? railHint(Core.formatClock(min) + " — " + Core.formatClock(max)) : null,
        h("div", { class: "agp-subc-list" }, (r.all ? kids : kids.slice(0, 3)).map((x) => subCard(x, axis)))] : railHint(L("railNoSample")));
    const health = h("section", { class: "agp-rail-card" }, h("b", { text: L("railHealth") }),
      railHint(down ? bridgeDownText() : L("railOnline")), railHint(L("railHint")), railHint(L("railSessionLevel")));
    const body = h("div", { class: "agp-pop-b" }, r.health || down ? health : r.pair ? compareKids(kids, r.pair) :
      [r.show.p ? [current, progress] : null, r.show.s ? sub : null]);
    const foot = h("footer", { class: "agp-pop-f" }, !down && !paneIsNew(pane) ? railBtn("railOverview", L("overview")) : null,
      !down && kids.length >= 2 ? railBtn("railCompare", L(r.pair ? "railLess" : "railCompare"), { "aria-pressed": String(!!r.pair) }) : null,
      railBtn("railHealth", L("railHealth"), { "aria-pressed": String(r.health) }));
    return [head, h("div", { class: "agp-pop-scroll" }, body), foot];
  }

  /** 子智能体自己的运行步骤（/v1/progress，只读元数据）；会话概览展开某条记录时取，运行中随侧卡轮询刷新 */
  async function loadSubProgress(id) {
    if (!state.client || !id || state.bridges.length !== 1) return;
    const r = state.rail, generation = r.generation;
    const prog = await bridgeFetch("/v1/progress?id=" + encodeURIComponent(id) + (r.v1 ? "&currentRun=1" : ""), undefined, true);
    if (state.destroyed || generation !== r.generation || document.visibilityState !== "visible") return;
    r.progress.set(id, { data: prog?.progress, at: Date.now() });
    if (r.progress.size > 70) {
      const keep = new Set([r.id, ...railKids(r.id)]);
      for (const key of r.progress.keys()) if (!keep.has(key)) r.progress.delete(key);
    }
  }

  /** 会话概览「子智能体记录」（仅桌面客户端）：最近在前，每条可展开看它自己的步骤时间线与模型用量 */
  function subRecordsView(pane) {
    if (!state.client || !pane.id) return null;
    const o = state.open;
    let rows = railKidRows(pane.id);
    // 宿主状态仓库与适配器都没有时，退回 Token 统计取到的直系子调用（状态未知）
    if (!rows.length && o && Array.isArray(o.kids)) rows = o.kids.map((k) => ({ id: k }));
    if (!rows.length) return null;
    const note = (text) => h("p", { class: "agp-note", text });
    const now = Date.now();
    return h("div", { class: "agp-sec" }, secH("stacks", L("subRecords"), L("subRecordsAux", { n: rows.length })),
      h("div", { class: "agp-subr-list" }, rows.map((x) => {
        const st = subState(x);
        const open = Boolean(o && o.subOpen === x.id);
        const sd = subData(x.id);
        const val = [sd && sd.totals && isNum(sd.totals.total) ? tok(sd.totals.total) : "", sd && isNum(sd.cost) ? Core.formatUsd(sd.cost) : ""].filter(Boolean).join(" · ") || "—";
        const headBtn = h("button", { type: "button", class: "agp-subr-h", "data-act": "subOpen", "data-id": x.id, "data-fkey": `sub:${x.id}`, "aria-expanded": String(open) },
          h("i", { class: "agp-subc-dot", "data-st": st, "aria-hidden": "true" }),
          h("b", { text: String(x.id).slice(0, 8) }),
          h("span", { class: "agp-grow" }),
          h("span", { class: "agp-tag", "data-st": st, text: L(SUB_TAG[st] || "unknown") }),
          h("span", { class: "agp-subr-v", text: val }),
          icon(open ? "chevUp" : "chevDown", 14));
        let body = null;
        if (open) {
          const p = state.rail.progress.get(x.id);
          const rs = p ? ascRows(p.data) : null;
          const tl = !p ? note(L("loading")) : !rs ? note(L("railUnknown")) : !rs.length ? note(L("railNone")) : timeline(stepGroups(rs, st === "run", [], now), 12);
          const model = sd && sd.totals ? L("subModelLine", { model: sd.model || "—", i: tok(sd.totals.input), c: tok(sd.totals.cache), o: tok(sd.totals.output) }) : "";
          body = h("div", { class: "agp-subr-b" }, tl, mcpDetailView(o, x.id), model ? h("p", { class: "agp-note agp-mono", text: model }) : null);
        }
        return h("div", { class: "agp-subr", "data-open": open ? "1" : "0" }, headBtn, body);
      })));
  }

  /** 标题栏「Open IDE」旁的两个图标（进度、子智能体）：各自开关侧卡里对应的区块；有进行中的工作时图标右上角亮点 */
  function renderRailIcons(pane) {
    const s = pane.railSlot;
    if (!state.client || !state.config.enabled) {
      if (!s.hidden || s.firstChild) { s.hidden = true; s.replaceChildren(); }
      s.dataset.key = "";
      return;
    }
    const r = state.rail;
    const live = railLive(pane);
    const key = [r.show.p, r.show.s, live, state.lang, isLight()].join("|");
    if (s.dataset.key === key && s.firstChild) return;
    s.dataset.key = key;
    s.className = `agp-scope agp-slot agp-k-rail agp-at-bar${isLight() ? " agp-light" : ""}`;
    const make = (sec, ic, label) => h("button", {
      type: "button",
      class: `agp-rail-btn${live ? " agp-live" : ""}`,
      "aria-label": label,
      "aria-pressed": r.show[sec] ? "true" : "false",
      title: label,
      onclick: (e) => { e.stopPropagation(); toggleRail(pane, sec); },
    }, icon(ic, 16));
    s.replaceChildren(make("p", "history", L("railProgress")), make("s", "stacks", L("railSubagents")));
    s.hidden = false;
  }

  function toggleRail(pane, sec) {
    if (railPane() !== pane) { queueScan(); return; }
    const r = state.rail;
    if (sec === "p" || sec === "s") r.show[sec] = !r.show[sec];
    else r.open = !r.open;
    if (!r.open) { closeRail(false); return; }
    if (r.open && pane.id) loadRail(pane).then(renderAll);
    // 手动打开后把焦点放进侧卡，Esc 即可隐藏
    if (r.open) later(() => { if (railEl && !railEl.hidden) railEl.focus({ preventScroll: true }); }, 60);
    for (const p of state.panes.values()) p.needFit = true;
    renderAll();
  }

  function closeRail(refocus) {
    const pane = state.rail.target;
    state.rail.open = false;
    state.rail.pair = null; state.rail.health = false;
    for (const p of state.panes.values()) p.needFit = true;
    renderAll();
    if (refocus) pane?.railSlot.querySelector("button")?.focus({ preventScroll: true });
  }

  function dismissRailDetail() {
    const key = state.rail.pair ? "railCompare" : "railHealth";
    state.rail.pair = null; state.rail.health = false;
    renderRail();
    railEl?.querySelector('[data-act="' + key + '"]')?.focus({ preventScroll: true });
  }

  function changePair(e) {
    const r = state.rail, i = Number(e.target.dataset.pick);
    if (!r.pair || (i !== 0 && i !== 1) || !railKids(r.id).includes(e.target.value) || r.pair[1 - i] === e.target.value) return;
    r.pair[i] = e.target.value;
    renderRail();
    void loadKidMetrics(r.pair, r.target, true).then(renderRail);
  }

  function onRailClick(e) {
    const btn = e.target instanceof Element ? e.target.closest("[data-act]") : null;
    if (!btn || !railEl || !railEl.contains(btn)) return;
    const act = btn.getAttribute("data-act");
    const r = state.rail;
    if (act === "railClose") { closeRail(true); return; }
    if (!r.target || railPane() !== r.target || r.target.id !== r.id) { queueScan(); return; }
    const kids = railKids(r.id);
    switch (act) {
      case "railPin":
        if (!state.configLoaded) return;
        state.config.clientRailPinned = r.pinApplied = !state.config.clientRailPinned;
        saveConfig("clientRailPinned"); break;
      case "railHealth": r.health = !r.health; r.pair = null; break;
      case "railAll": r.all = !r.all; break;
      case "railCompact": r.compact = !r.compact; break;
      case "railCompare":
        r.pair = r.pair || kids.length < 2 ? null : kids.slice(0, 2);
        r.health = false; break;
      case "railEarlier": {
        const data = r.progress.get(r.id)?.data;
        const steps = currentRun(ascRows(data) || []).steps;
        if (r.expanded || stepGroups(steps, false, [], Date.now()).length <= 3) void earlierSteps(r.target).then(renderRail);
        r.expanded = true; break;
      }
      case "railLess": r.expanded = false; break;
      case "railEvidence": r.expanded = true; break;
    }
    if (act === "railOverview" || act === "railSub") {
      const pane = railPane();
      if (!pane || !pane.id || paneIsNew(pane)) return;
      const o = state.open;
      if (!(o && o.kind === "title" && o.pane === pane)) openPop("title", pane);
      const sub = act === "railSub" ? btn.getAttribute("data-id") || "" : "";
      if (sub && state.open) {
        if (!kids.includes(sub)) return;
        clearMcp(state.open);
        state.open.subOpen = sub;
        void loadKidMetrics([sub], pane, true).then(renderAll);
      }
      renderAll();
      // 焦点移进概览：键盘用户可直接操作，Esc 收起后回到原处
      if (popEl) {
        popEl.focus({ preventScroll: true });
        const row = sub ? popEl.querySelector(`[data-fkey="sub:${CSS_ESCAPE(sub)}"]`) : null;
        if (row) { row.scrollIntoView({ block: "nearest" }); row.focus({ preventScroll: true }); }
      }
      return;
    }
    renderRail();
    if (act === "railCompare" || act === "railAll") void loadKidMetrics(visibleKids(), r.target, true).then(renderRail);
    if (act === "railEvidence") railEl.querySelector(".agp-tl")?.scrollIntoView({ block: "nearest" });
  }

  /** 侧卡与右缘光效各自只创建一次，挂在 body 上（固定定位，不改变宿主布局） */
  function ensureRailEls() {
    if (!glowEl) {
      glowEl = h("div", { class: "agp-scope agp-rail-glow", "aria-hidden": "true", translate: "no" });
      [5, 12, 19, 26, 33, 40, 47, 54, 61, 68, 75, 82, 89, 95].forEach((top, i) => {
        const dot = h("i", {});
        dot.style.top = `${top}%`;
        dot.style.animationDelay = `${(i * 0.31).toFixed(2)}s`;
        dot.style.animationDuration = `${2.6 + (i % 3) * 0.5}s`;
        glowEl.appendChild(dot);
      });
      document.body.appendChild(glowEl);
    }
    if (!railEl) {
      railEl = h("aside", { class: "agp-scope agp-rail", translate: "no", hidden: true, tabindex: "-1" });
      railEl.addEventListener("click", onRailClick);
      railEl.addEventListener("change", changePair);
      let scrollTimer;
      railEl.addEventListener("scroll", () => {
        if (!state.rail.all || state.rail.pair) return;
        clearTimeout(scrollTimer);
        scrollTimer = setTimeout(() => {
          if (state.rail.open && !state.destroyed) void loadKidMetrics(visibleKids(), state.rail.target, true).then(renderRail);
        }, 120);
      }, true);
      document.body.appendChild(railEl);
    }
  }

  let reservedView = null, failedReserve = null;
  function clearRailSpace() {
    if (reservedView) {
      // 先在禁用过渡的这一帧恢复宿主间距，否则 500ms 动画会使 Esc 返回时误判为原生占位。
      reservedView.setAttribute("data-agp-rail-space", "release");
      reservedView.style.removeProperty("--agp-rail-space");
      if (reservedView.isConnected) void reservedView.offsetWidth;
      reservedView.removeAttribute("data-agp-rail-space");
      reservedView = null;
    }
  }

  // 只修改已确认的会话容器；测量基于窗格原有边界，不用缩窄后的正文宽度反推断点。
  function positionRail(pane) {
    const root = pane.root || pane.bar.parentElement;
    const bar = pane.bar.getBoundingClientRect(), box = root.getBoundingClientRect();
    const view = root.querySelector('[data-testid="conversation-view"]');
    const sash = root.querySelector('[data-testid="side-panel-sash"]')?.getBoundingClientRect();
    const left = Math.max(0, box.left), top = Math.max(0, bar.bottom) + 8;
    let right = Math.min(innerWidth, box.right);
    if (sash?.height && sash.left > left && sash.left < right) right = sash.left;
    const width = Math.min(state.rail.pair ? 432 : 276, right - left - 16);
    const input = pane.footer?.closest('[data-testid="agent-input-box"]') || pane.footer;
    const bottom = Math.min(box.bottom, innerHeight, input?.getBoundingClientRect().top ?? box.bottom - 96) - 8;
    const height = bottom - top;
    const visible = state.rail.open && height >= 172 && width >= 216;
    const reserve = width + 16;
    const rect = view?.getBoundingClientRect();
    const conflict = view?.dataset.overviewGutterReserve === "true" || parseFloat(view?.style.paddingRight) > 0 || !!sash?.height || openIsDock() || state.rail.pair;
    // 先判断右栏本身能否留位，再从剩余宽度安排左栏，避免两个 ResizeObserver 相互挤占。
    if (activeSpace && (view !== activeSpace || (visible && rect.width - reserve - 238 < 400))) clearActivitySpace();
    const allow = visible && !conflict && view && view.dataset.cascadeId === pane.id && Math.abs(rect.right - right) <= 1 &&
      rect.left >= left - 1 && rect.width - reserve >= 400 && (reservedView === view || px(getComputedStyle(view).paddingRight) === 0);
    if (!allow || reservedView !== view) clearRailSpace();
    if (allow && !reservedView && (failedReserve?.view !== view || failedReserve.width !== rect.width)) {
      view.setAttribute("data-agp-rail-space", "on");
      view.style.setProperty("--agp-rail-space", reserve + "px");
      reservedView = view;
      // 若 CSS 被宿主覆盖、正文横向溢出或输入框未跟随收窄，本尺寸退回浮层，避免重排循环。
      const measured = view.getBoundingClientRect();
      if (Math.abs(measured.width - rect.width) > 1 || view.scrollWidth > view.clientWidth + 1 ||
          view.clientWidth - reserve - px(getComputedStyle(view).paddingLeft) < 400 ||
          Math.abs(px(getComputedStyle(view).paddingRight) - reserve) > 1 ||
          (input && input.getBoundingClientRect().right > right - width - 8)) {
        failedReserve = { view, width: rect.width };
        clearRailSpace();
      }
    }
    railEl.hidden = !visible;
    railEl.dataset.layout = !visible ? "hidden" : reservedView ? "reserve" : "float";
    Object.assign(railEl.style, { width: width + "px", left: (right - width - 8) + "px", top: top + "px",
      maxHeight: height + "px", height: reservedView ? height + "px" : "" });
    const gw = Math.min(200, Math.max(0, right - left));
    Object.assign(glowEl.style, { left: (right - gw) + "px", width: gw + "px", top: bar.bottom + "px", height: Math.max(0, bottom - bar.bottom) + "px" });
    positionActivity(pane, { left, top, bottom, right: right - (visible ? width + 16 : 0), view, input });
  }

  /** 绘制、请求和详情共用同一绑定；不把前一会话的滚动位置或焦点带到另一窗格。 */
  function renderRail() {
    if (!state.client || state.destroyed) return;
    const pane = state.config.enabled && document.visibilityState === "visible" ? railPane() : null;
    const r = state.rail;
    if (pane !== r.target || (pane?.id || "") !== r.id) {
      resetRail(pane);
      if (pane) {
        refreshLocal(pane);
        if (r.open || railLive(pane)) void loadRail(pane).then(renderRail);
      }
    }
    if (!pane) {
      clearRailSpace();
      positionActivity(null);
      if (railEl) railEl.hidden = true;
      if (glowEl) glowEl.classList.remove("agp-on");
      return;
    }
    ensureRailEls();
    const live = railLive(pane);
    glowEl.classList.toggle("agp-on", live);
    glowEl.classList.toggle("agp-light", isLight());
    railEl.classList.toggle("agp-light", isLight());
    if (r.open) {
      const id = pane.id, p = r.progress.get(id), kids = railKidRows(id);
      if (r.pair && (state.bridgeDown || r.pair.some((k) => !kids.some((x) => x.id === k)))) r.pair = null;
      const act = activityFor(id);
      const key = JSON.stringify([id, live, state.lang, state.config.unit, state.config.clientRailPinned, state.bridgeDown, isLight(),
        r.show, r.all, r.expanded, r.before, r.pair, r.health, r.compact, p?.at, p?.data?.rows?.length, act?.status, act?.lastActiveAt,
        kids.map((x) => [x.id, x.status, x.raw, x.stepCount, state.sessions.get(x.id)?.at, r.progress.get(x.id)?.at]),
        paneIsNew(pane), live && !r.pair ? Math.floor(Date.now() / 1000) : 0]);
      const picking = r.pair && railEl.contains(document.activeElement) && document.activeElement.tagName === "SELECT" &&
        window.CSS?.supports?.("selector(select:open)") && document.activeElement.matches(":open");
      if (railEl.dataset.key !== key && !picking) {
        const keep = railEl.querySelector(".agp-pop-scroll")?.scrollTop || 0;
        const focus = railEl.contains(document.activeElement) && document.activeElement?.dataset.fkey;
        railEl.replaceChildren(...railBody(pane, live));
        const again = railEl.querySelector(".agp-pop-scroll");
        if (again) again.scrollTop = keep;
        if (focus) (railEl.querySelector('[data-fkey="' + CSS_ESCAPE(focus) + '"]') || railEl).focus({ preventScroll: true });
        railEl.dataset.key = key;
      }
    }
    positionRail(pane);
  }


  // ============================================================
  // 客户端左侧栏「Agy-Proxy」菜单（仅桌面客户端）：插在宿主「自定义」之后（项目列表之上），
  // 子项「代理设置 / 会话监控」各对应桌面插件的一个 MCP App global 视图，点击经宿主路由 /view/<viewId> 在客户端内部全页打开。
  // 外观直接复用宿主「自定义」菜单项的类名，宿主换肤 / 深浅色切换时自动一致；宿主重渲染侧栏后由扫描循环放回原位。
  // ============================================================

  // 服务名 NAV_SERVER 定义在样式之前（与隐藏宿主重复入口的样式共用）
  const NAV_VIEWS = [
    { key: "proxy", tool: "open_agy_proxy", label: "navProxy", icon: "tune" },
    { key: "monitor", tool: "open_session_monitor", label: "navMonitor", icon: "dashboard" },
  ];
  /** 宿主 MCP App 视图 ID 的格式（宿主源码 q3）：mcp-app/<服务名>/<工具名>，各段 encodeURIComponent */
  const navViewId = (tool) => `mcp-app/${encodeURIComponent(NAV_SERVER)}/${encodeURIComponent(tool)}`;
  let navEl = null;
  /** 子菜单是否展开（只存内存；默认展开，便于第一次就看到两个入口） */
  let navExpanded = true;
  let hostRouter = null;
  let hostRouterMissAt = 0;

  /** 宿主路由（TanStack Router）实例：从 React 树里找带 navigate 与 /view/$viewId 路由的 router 属性；找不到时 30 秒内不重复遍历 */
  function findHostRouter() {
    if (hostRouter) return hostRouter;
    if (Date.now() - hostRouterMissAt < 30000) return null;
    const rootEl = document.getElementById("root") || document.body.firstElementChild;
    const ck = rootEl ? Object.keys(rootEl).find((k) => k.startsWith("__reactContainer$")) : null;
    const start = ck ? rootEl[ck] : null;
    if (start) {
      const stack = [start.stateNode && start.stateNode.current ? start.stateNode.current : start];
      const seen = new Set();
      let n = 0;
      while (stack.length && n < 200000) {
        const x = stack.pop();
        n++;
        if (!x || seen.has(x)) continue;
        seen.add(x);
        const r = x.memoizedProps && x.memoizedProps.router;
        if (r && typeof r.navigate === "function" && r.routesById && Object.keys(r.routesById).some((k) => k.endsWith("/view/$viewId"))) { hostRouter = r; return r; }
        if (x.child) stack.push(x.child);
        if (x.sibling) stack.push(x.sibling);
      }
    }
    hostRouterMissAt = Date.now();
    return null;
  }

  /** 在客户端内部打开插件视图：优先走宿主路由（单页内切换，不重载）；路由不可用时退回整页跳转到同一路径 */
  function openNavView(tool) {
    const viewId = navViewId(tool);
    const r = findHostRouter();
    if (r) {
      try { r.navigate({ to: "/view/$viewId", params: { viewId } }); return; } catch { hostRouter = null; }
    }
    location.assign(`/view/${encodeURIComponent(viewId)}`);
  }

  /** 当前路由对应的子项（未打开本插件视图时为空） */
  function navActiveKey() {
    let p = "";
    try { p = decodeURIComponent(location.pathname); } catch { p = location.pathname; }
    const hit = NAV_VIEWS.find((v) => p.endsWith(`/view/${decodeURIComponent(navViewId(v.tool))}`));
    return hit ? hit.key : "";
  }

  /** 按宿主「自定义」项构建菜单：克隆其类名，保证尺寸、圆角、悬停与深浅色和宿主一致 */
  function buildNav(hostItem) {
    const cls = hostItem.className;
    const item = (attrs, ic, text, extra) => h("a", { ...attrs, class: cls, title: "" },
      h("span", { class: "shrink-0 flex items-center" }, icon(ic, 16)),
      h("span", { class: "truncate", text }),
      extra || null);
    const head = item({ href: `/view/${encodeURIComponent(navViewId(NAV_VIEWS[0].tool))}`, "data-agp-nav": "head", "aria-expanded": String(navExpanded), "aria-label": `Agy-Proxy · ${L("navToggle")}` },
      "shield", "Agy-Proxy", h("span", { class: "agp-nav-chev", "aria-hidden": "true" }, icon("chevDown", 16)));
    const kids = h("div", { class: "agp-nav-kids", role: "group", "aria-label": "Agy-Proxy", hidden: !navExpanded },
      NAV_VIEWS.map((v) => item({ href: `/view/${encodeURIComponent(navViewId(v.tool))}`, "data-agp-nav": v.key, "data-agp-label": v.label }, v.icon, L(v.label))));
    const root = h("div", { class: "agp-nav", "data-agp": "nav", translate: "no", "data-lang": state.lang }, head, kids);
    root.addEventListener("click", (e) => {
      const a = e.target && e.target.closest ? e.target.closest("a[data-agp-nav]") : null;
      if (!a || !root.contains(a)) return;
      // 保留中键 / Ctrl 点击等浏览器默认行为以外，一律在宿主内部切换
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      const key = a.getAttribute("data-agp-nav");
      if (key === "head") {
        // 收起时：展开并打开「代理设置」；展开时：只收起（不跳转）
        navExpanded = !navExpanded;
        if (navExpanded) openNavView(NAV_VIEWS[0].tool);
      } else {
        const v = NAV_VIEWS.find((x) => x.key === key);
        if (v) openNavView(v.tool);
      }
      updateNav();
    });
    return root;
  }

  /** 同步展开状态、当前项高亮与文案语言（只在有变化时写 DOM，避免触发宿主重复渲染） */
  function updateNav() {
    if (!navEl) return;
    const head = navEl.querySelector('[data-agp-nav="head"]');
    const kids = navEl.querySelector(".agp-nav-kids");
    if (head && head.getAttribute("aria-expanded") !== String(navExpanded)) head.setAttribute("aria-expanded", String(navExpanded));
    if (kids && kids.hidden === navExpanded) kids.hidden = !navExpanded;
    const active = navActiveKey();
    for (const a of navEl.querySelectorAll("a[data-agp-nav]")) {
      const key = a.getAttribute("data-agp-nav");
      // 子项高亮当前视图；收起时由父项代为高亮
      const on = key === "head" ? Boolean(active) && !navExpanded : key === active;
      if (on !== a.hasAttribute("aria-current")) { if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
    }
    if (navEl.getAttribute("data-lang") !== state.lang) {
      navEl.setAttribute("data-lang", state.lang);
      for (const a of navEl.querySelectorAll("a[data-agp-label]")) {
        const t = a.querySelector(".truncate");
        if (t) t.textContent = L(a.getAttribute("data-agp-label"));
      }
      if (head) head.setAttribute("aria-label", `Agy-Proxy · ${L("navToggle")}`);
    }
  }

  /** 菜单回位记录（#196）：窗口内的回位时间戳与暂停截止时间，判定逻辑见 Core.navPlacementDecision */
  let navMoves = [];
  let navPausedUntil = 0;

  // 活动会话只投影本窗口的 summaries，不合并 externalSummaries 或跨宿主的候选库。
  function activityProjectId(id, entry, host) {
    const pid = entry.trajectoryMetadata?.projectId ?? host?.newConvoWorkspace?.projectIdsByCascadeId?.[id];
    return pid && pid !== "outside-of-project" ? pid : "";
  }

  function activityMain(id, entry, projects, host) {
    // 2.43 的 JETBOX=18 只在部分环境启用。默认或未指定来源与 IDE 可能重叠，须由本窗口原生行/窗格二次确认。
    if (!ID_RE.test(id) || id === "conversation" || !entry || entry.cloud || entry.offlineRemoteControlCache) return false;
    if (entry.source !== 18) {
      if (![0, 1].includes(entry.source) || typeof document === "undefined") return false;
      const nodes = document.querySelectorAll('[data-testid="conversation-list-sidebar"] [data-testid="conversation-row-sidebar"][data-cascade-id="' + id + '"], [data-testid="conversation-view"][data-cascade-id="' + id + '"]');
      if (!Array.from(nodes).some(activityVisible)) return false;
    }
    const m = entry.trajectoryMetadata, a = entry.annotations, src = m?.sourceMetadata;
    if (a?.archived || a?.coordinator || a?.tags?.includes("proactive_chat") || (a?.tags?.includes("proactive") && !a.tags.includes("proactive_acted"))) return false;
    if (m?.parentConversationId || entry.parentConversationId || m?.subagentSpec || m?.isBattleModeFork || entry.isSideQuestion || m?.isSideQuestion ||
        entry.trajectoryType === 22 || entry.trajectoryType === 23 || src?.hideFromConversationList || src?.cliInvocationMode) return false;
    const pid = activityProjectId(id, entry, host);
    return !pid || projects?.get(pid)?.archived === false;
  }

  function activityTime(stamp, now) {
    const t = Number(stamp?.seconds) * 1000 + Math.floor(Number(stamp?.nanos || 0) / 1e6);
    return Number.isSafeInteger(t) && t > 0 && t <= now ? t : null;
  }

  // 只根据本轮的运行→空闲转换认定结束，不把历史空闲、单步报错或失联视为任务终态。
  function activityState(entry, prev, now, healthy, resumed, childWait) {
    const code = entry.status, reason = entry.latestExecutorTerminationReason;
    const started = activityTime(entry.lastUserInputTime, now);
    const modified = activityTime(entry.lastModifiedTime, now);
    const count = Number.isSafeInteger(entry.stepCount) && entry.stepCount >= 0 ? entry.stepCount : null;
    if (started && prev?.started && started !== prev.started) prev = null;
    const canceling = code === 3 || entry.killed;
    const waiting = !canceling && (entry.waitingSteps?.length > 0 || childWait);
    const background = (code === 0 || code === 1 || code === undefined) && entry.notFullyIdle;
    const running = !canceling && (code === 2 || code === 4 || entry.hasRunningSubagents || background);
    const live = !!(running || waiting);
    const wasLive = prev?.live && !resumed && prev.healthy;
    let status = "unknown", endedAt = null;
    if (!healthy) status = "down";
    else if (canceling) status = "stopped";
    else if (waiting) status = "wait";
    else if (running) status = "run";
    else if (code === 1) {
      if (reason === 2 || prev?.status === "stopped") status = "stopped";
      else if (wasLive || prev?.endedAt) status = reason === 1 ? "fail" : "done";
      else status = "idle";
    }
    if (status === "done" || status === "fail" || status === "stopped" && !live && code !== 3) {
      endedAt = prev?.endedAt || (wasLive || prev?.code === 3 && prev.healthy && !resumed ? now : null);
    }
    // 步数/状态发生变化才更新观测点；同一采样反复读取不会刷新静默计时器。
    const changed = wasLive && (code !== prev.code || count !== null && count !== prev.count || waiting !== prev.waiting) ||
      live && prev?.healthy && !prev.live && !resumed;
    const lastActiveAt = changed ? now : Math.max(modified || 0, started || 0, prev?.lastActiveAt || 0) || null;
    let baseline = null;
    if (status === "run" && lastActiveAt) {
      baseline = resumed || prev && !prev.healthy ? now : Math.max(lastActiveAt, prev?.baseline || 0);
      if (now - baseline >= 300000) status = "long";
      else if (now - baseline >= 120000) status = "warn";
    }
    const visible = live || (status === "stopped" && code === 3) || status === "fail" ||
      (endedAt && now - endedAt < 120000) || (status === "down" && prev?.visible);
    return { status, lastActiveAt, endedAt, started, count, code, waiting, live, healthy, baseline, visible: !!visible };
  }

  function activityLabel(value) {
    if (typeof value !== "string") return "";
    const label = value.replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    return /(?:file:\/\/|[a-z]:[\\/]|^[\\/])/i.test(label) ? "" : label.slice(0, 60);
  }

  function projectActivities(host, projects, previous, current, now, healthy, resumed) {
    const result = new Map(), local = host?.trajectorySummaries, entries = local?.summaries;
    if (!entries) return result;
    const hasWait = !local.indexes?.hasWaitingSteps || Object.keys(local.indexes.hasWaitingSteps).length > 0;
    const seen = new Set();
    for (const id of Object.keys(local.indexes?.topLevel || entries)) {
      const e = entries[id];
      if (!e || seen.has(id.toLowerCase())) continue;
      const prev = previous.get(id);
      // 无需逐条检查历史会话的项目、标题或时间。仅按宿主已有父子索引核对等待状态。
      const childWait = hasWait && Object.keys(local.indexes?.byParent?.[id] || {}).some((kid) => {
        const c = entries[kid];
        return c?.trajectoryMetadata?.parentConversationId === id && c.trajectoryMetadata.subagentSpec && !c.killed && c.waitingSteps?.length > 0;
      });
      if (!prev && current !== id && !childWait && !e.waitingSteps?.length && !e.hasRunningSubagents && !e.notFullyIdle && e.status !== 2 && e.status !== 3 && e.status !== 4) continue;
      if (!activityMain(id, e, projects, host)) continue;
      const row = activityState(e, prev, now, healthy, resumed, childWait);
      if (!row.visible && current !== id) continue;
      seen.add(id.toLowerCase());
      const pid = activityProjectId(id, e, host);
      const first = e.trajectoryMetadata?.workspaceUris?.[0] || e.workspaces?.[0]?.workspaceFolderAbsoluteUri;
      const uri = typeof first === "string" ? first : "";
      let name = pid ? activityLabel(projects?.get(pid)?.name) : "";
      if (!name && uri) {
        try { name = activityLabel(decodeURIComponent(uri.split(/[\\/]/).filter(Boolean).pop() || "")); } catch { /* 解码失败不显示路径 */ }
      }
      // 宿主 summary 可能来自首条输入；这里只使用独立的标题注释或短 ID。
      result.set(id, { ...row, id, title: activityLabel(e.annotations?.title) || id.slice(0, 8), group: pid || uri || "", name });
    }
    return result;
  }

  function activityGroups(rows, only) {
    const priority = ["fail", "wait", "long"], groups = new Map();
    for (const row of rows.values()) {
      if (!row.visible) continue;
      const alert = priority.includes(row.status);
      if (only && !alert) continue;
      const key = alert ? "alert" : row.status === "done" ? "done" : "ws:" + row.group;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }
    const rank = (key) => key === "alert" ? -1 : key === "done" ? 1 : 0;
    for (const items of groups.values()) items.sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status) || (b.lastActiveAt || 0) - (a.lastActiveAt || 0));
    return Array.from(groups).sort(([a], [b]) => rank(a) - rank(b));
  }

  const activeText = {
    dock: ["拖到聊天区左侧，或点击停靠", "Drag to the left of chat or click to dock", "Перетащите влево от чата или нажмите для закрепления"],
    back: ["拖回左栏，或点击放回顶部", "Drag back or click to return to sidebar", "Перетащите или нажмите для возврата в меню"],
    recall: ["将活动会话放回顶部", "Return active sessions to sidebar", "Вернуть активные чаты в меню"],
    drop: ["松开停靠到聊天区左侧", "Release to dock left of chat", "Отпустите для закрепления слева"],
    title: ["活动会话", "Active sessions", "Активные чаты"], alert: ["需要关注", "Needs attention", "Требуют внимания"],
    filter: ["只看关注", "Attention only", "Только важные"], recent: ["刚刚完成", "Recently finished", "Недавно завершены"],
    other: ["未分组", "Ungrouped", "Без группы"], run: ["运行中", "Running", "В работе"], wait: ["等待确认", "Awaiting input", "Ожидает ввода"],
    fail: ["执行失败", "Failed", "Ошибка"], warn: ["120 秒无新活动", "Quiet for 120s", "Нет активности 120 с"],
    long: ["300 秒无新活动", "Quiet for 300s", "Нет активности 300 с"], stopped: ["已停止", "Stopped", "Остановлено"],
    stopping: ["取消中", "Canceling", "Отмена"], down: ["观测中断", "Disconnected", "Нет связи"], done: ["已结束", "Finished", "Завершено"],
    elapsed: ["自本轮输入起", "Since last input", "С последнего ввода"],
    unknown: ["不可用", "Unavailable", "Недоступно"], focus: ["Ctrl+单击：聚焦已打开的会话", "Ctrl+click: focus open session", "Ctrl+щелчок: перейти в открытый чат"],
  };
  const activityText = (key) => activeText[key][state.lang === "zh" ? 0 : state.lang === "ru" ? 2 : 1];
  let activityRows = new Map(), activityUi = null, activityBridge = null, activityPaused = false, projectRetryAt = 0;
  const activityFor = (id) => activityRows.get(id) || null;

  function destroyActivityList() {
    cancelActivityDrag();
    clearActivitySpace();
    activityUi?.recall.remove();
    activityUi?.root.remove();
    activityUi = activityBridge = null;
    activityPaused = false;
    projectRetryAt = 0;
    activityRows.clear();
  }

  function buildActivityList() {
    const style = h("style", { text: `
.agp-active{min-width:0;color:var(--agp-fg);font-size:12px;line-height:1.4;user-select:none;border-top:1px solid var(--agp-line);padding-top:4px}
.agp-active[data-position=left]{position:fixed;z-index:2147482985;display:flex;flex-direction:column;padding:6px;border:1px solid var(--agp-line);border-radius:12px;background:var(--agp-bg);box-shadow:var(--agp-shadow);overflow:hidden}
.agp-active[data-layout=reserve]{box-shadow:none}
.agp-active[data-position=left] .agp-active-list{min-height:0;max-height:none}
.agp-active-head{flex:none;-webkit-app-region:no-drag}
.agp-active .agp-active-head :is([data-agp-grip],[data-agp-collapse]){touch-action:none;cursor:grab}
.agp-active .agp-active-head :is([data-agp-grip],[data-agp-collapse]):active{cursor:grabbing}
.agp-active button[data-agp-grip]{flex:none;width:20px;padding:5px 3px;justify-content:center;color:var(--agp-fg2)}
.agp-active [data-agp-collapse]{padding-inline:2px}
.agp-nav [data-agp-recall]{align-self:flex-start;display:flex;align-items:center;gap:6px;border:0;border-radius:6px;background:transparent;padding:3px 7px;color:var(--agp-fg2);cursor:pointer;font-size:11px}
.agp-nav [data-agp-recall]:hover{background:var(--agp-hover);color:var(--agp-fg)}
[data-agp-drop]{position:fixed;z-index:2147483100;pointer-events:none;padding:12px;display:grid;place-content:center;text-align:center;background:color-mix(in srgb,var(--agp-accent) 10%,transparent);border:2px dashed var(--agp-accent);border-radius:10px;color:var(--agp-fg);font-size:12px}
[data-agp-drop] b{padding:6px;border-radius:6px;background:var(--agp-bg)}
[data-agp-drop=ready]{border-style:solid;background:color-mix(in srgb,var(--agp-accent) 22%,transparent)}
.agp-active[hidden],.agp-active [hidden]{display:none!important}
.agp-active-list{overflow:auto;overscroll-behavior:contain;max-height:min(34vh,320px);scrollbar-width:thin}
.agp-active button,.agp-active-head{display:flex;align-items:center;gap:6px;min-width:0}
.agp-active button{padding:5px 8px;flex:1;width:100%;color:inherit;border:0;background:none;border-radius:7px;cursor:pointer;text-align:left}
.agp-active button:hover,.agp-active button[aria-current=true],.agp-active button[aria-pressed=true]{background:var(--color-sidebar-muted,var(--agp-track))}
.agp-active button[aria-disabled=true]{opacity:.55;cursor:default}
.agp-active button:focus-visible{outline-offset:-2px}
.agp-active button[data-agp-attention]{flex:0 0 auto;width:auto;padding:5px;color:var(--agp-fg2)}
.agp-active button[aria-pressed=true],.agp-active [aria-current=true] b{color:var(--agp-accent)}
.agp-active button[aria-expanded=false] svg{transform:rotate(-90deg)}
.agp-active b,.agp-active small,.agp-active button span{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.agp-active span{flex:1}.agp-active b{font-weight:500}.agp-active small,.agp-active time,.agp-active button[data-group]{font-size:11px;color:var(--agp-fg2)}
.agp-active time{font-variant-numeric:tabular-nums}
.agp-active [data-status]{--dot:var(--agp-fg3);padding-left:12px}.agp-active [data-status]::before{content:"";flex:none;width:6px;height:6px;border-radius:50%;background:var(--dot)}
.agp-active [data-status=run]{--dot:var(--agp-accent)}.agp-active [data-status=done]{--dot:var(--agp-s-cache)}
.agp-active [data-status=fail]{--dot:var(--agp-crit)}.agp-active [data-status=wait]{--dot:var(--agp-src-client)}
.agp-active :is([data-status=long],[data-status=warn]){--dot:var(--agp-warn);background:color-mix(in srgb,var(--dot) 10%,transparent)}
.agp-active :is([data-status=fail],[data-status=wait],[data-status=long]) small{color:color-mix(in srgb,var(--dot) 75%,var(--agp-fg))}
` });
    const toggle = h("button", { type: "button", "data-agp-collapse": true }, icon("chevDown"), h("span"));
    const filter = h("button", { type: "button", "data-agp-attention": true }, icon("warning"));
    const list = h("div", { class: "agp-active-list" });
    const grip = h("button", { type: "button", "data-agp-grip": true, text: "⠿" });
    const recall = h("button", { type: "button", class: "agp-scope", "data-agp-recall": true }, icon("side", 13), h("span"));
    const root = h("section", { class: "agp-scope agp-active", "data-agp-activity": true, translate: "no" }, style, h("div", { class: "agp-active-head" }, grip, toggle, filter), list);
    let left = false;
    try { left = localStorage.getItem("agp.activity.position") === "left"; } catch { /* 隐私窗口只在内存记住 */ }
    const ui = { root, toggle, filter, list, grip, recall, left, closed: new Set(), collapsed: false, only: false, layout: "", current: "" };
    for (const button of [grip, toggle]) button.addEventListener("pointerdown", (event) => startActivityDrag(ui, event));
    grip.onclick = (e) => { if (!skipDragClick(ui, e)) setActivityPosition(ui, root.dataset.position !== "left"); };
    recall.onclick = () => setActivityPosition(ui, false);
    toggle.onclick = (e) => { if (skipDragClick(ui, e)) return; ui.collapsed = !ui.collapsed; paintActivityList(ui); if (ui.left) renderRail(); };
    filter.onclick = () => { ui.only = !ui.only; ui.collapsed = false; paintActivityList(ui); if (ui.left) renderRail(); };
    const release = (e) => {
      if (list.contains(e.relatedTarget)) return;
      queueMicrotask(() => { if (activityUi === ui) paintActivityList(ui); });
    };
    list.addEventListener("mouseleave", release);
    list.addEventListener("focusout", release);
    list.addEventListener("click", (ev) => {
      const btn = ev.target.closest("button[data-agp-session-id]");
      const id = btn?.dataset.agpSessionId;
      if (!id || !activityFor(id)?.visible || ev.shiftKey || ev.altKey) return;
      navigateActivity(id, ev.ctrlKey || ev.metaKey);
    });
    return ui;
  }

  function paintActivityList(ui) {
    const { list, toggle, filter } = ui;
    const groups = activityGroups(activityRows, ui.only);
    const text = (el, value) => { if (el.textContent !== value) el.textContent = value; };
    const attr = (el, key, value) => { if (el.getAttribute(key) !== String(value)) el.setAttribute(key, String(value)); };
    const count = Array.from(activityRows.values()).filter((r) => r.visible && r.status !== "done").length;
    text(ui.recall.lastElementChild, activityText("title") + " · " + count);
    attr(ui.recall, "aria-label", activityText("recall"));
    attr(ui.recall, "title", activityText("recall"));
    text(toggle.lastElementChild, activityText("title") + " · " + count);
    attr(toggle, "aria-expanded", !ui.collapsed);
    attr(filter, "aria-label", activityText("filter"));
    attr(filter, "title", activityText("filter"));
    attr(filter, "aria-pressed", ui.only);
    if (list.hidden !== ui.collapsed) list.hidden = ui.collapsed;
    const layout = JSON.stringify([state.lang, groups.map(([key, items]) => [key, items[0].name, items.map((r) => r.id)])]);
    let scroll;
    // 悬停和键盘焦点期间仅更新原按钮，不挪行；两者均离开后一次重排。
    if (layout !== ui.layout && !list.matches(":hover") && !list.contains(document.activeElement)) {
      scroll = list.scrollTop;
      const sections = groups.map(([key, items]) => {
        const label = key === "alert" ? activityText("alert") : key === "done" ? activityText("recent") : items[0].name || activityText("other");
        const head = h("button", { type: "button", "data-group": true, "aria-expanded": String(!ui.closed.has(key)) }, icon("chevDown", 12), h("span", { text: label }), String(items.length));
        const body = h("div", { role: "group", "aria-label": label, hidden: ui.closed.has(key) }, items.map(({ id }) =>
          h("button", { type: "button", "data-agp-session-id": id }, h("span", null, h("b"), h("small")), h("time"))));
        head.onclick = () => {
          body.hidden = !body.hidden;
          if (body.hidden) ui.closed.add(key); else ui.closed.delete(key);
          attr(head, "aria-expanded", !body.hidden);
        };
        return h("div", null, head, body);
      });
      list.replaceChildren(...sections);
      ui.layout = layout;
    }
    const now = Date.now();
    for (const btn of list.querySelectorAll("[data-agp-session-id]")) {
      const id = btn.dataset.agpSessionId, r = activityFor(id);
      const status = r?.visible ? r.status : "unknown";
      attr(btn, "aria-disabled", !r?.visible);
      attr(btn, "aria-current", id === ui.current);
      attr(btn, "data-status", status);
      attr(btn, "title", r?.visible ? r.title + " · " + activityText("focus") : activityText("unknown"));
      text(btn.querySelector("b"), r?.visible ? r.title : id.slice(0, 8));
      text(btn.querySelector("small"), activityText(status === "stopped" && r.code === 3 ? "stopping" : status));
      const time = btn.querySelector("time");
      attr(time, "title", activityText("elapsed"));
      text(time, r?.visible && r.started && status !== "down" ? fmtDur((r.endedAt || now) - r.started) : "—");
    }
    // 必须先填充文字，再恢复位置；空按钮尚未撑高时恢复会被浏览器截断。
    if (scroll !== undefined) list.scrollTop = scroll;
  }

  // 停靠只移动插件自己的一个列表，不接管宿主项目树，也不保存坐标或会话信息。
  let activeSpace = null;
  function clearActivitySpace() {
    activeSpace?.removeAttribute("data-agp-active-space");
    activeSpace = null;
  }

  function setActivityPosition(ui, left) {
    if (left && !railPane()) {
      navNotice("请先打开一个对话", "Open a conversation first", "Сначала откройте чат");
      return;
    }
    ui.left = left;
    try { localStorage.setItem("agp.activity.position", left ? "left" : "top"); } catch { /* 保留当前窗口选择 */ }
    renderRail();
    ui.grip.focus({ preventScroll: true });
  }

  function positionActivity(pane, box) {
    const ui = activityUi;
    if (!ui || ui.drag || state.destroyed) return;
    const { root, grip, recall } = ui;
    const left = !!(ui.left && pane && box);
    // 并排空间连浮层也放不下时只留召回按钮，扩大窗格后自动恢复，不覆盖输入框。
    const hidden = left && (box.right - box.left < 208 || box.bottom - box.top < 80);
    if (root.hidden !== hidden) root.hidden = hidden;
    const position = left ? "left" : "top";
    const label = activityText(left ? "back" : "dock");
    if (grip.title !== label) { grip.title = label; grip.setAttribute("aria-label", label); }
    const parent = left ? document.body : navEl;
    if (left && navEl?.isConnected && recall.parentElement !== navEl) navEl.appendChild(recall);
    if (!left && recall.parentElement) recall.remove();
    if (parent && root.parentElement !== parent) {
      const scroll = ui.list.scrollTop;
      const focused = root.contains(document.activeElement) ? document.activeElement : null;
      parent.appendChild(root);
      ui.list.scrollTop = scroll;
      focused?.focus({ preventScroll: true });
    }
    root.dataset.position = position;
    if (!left || hidden) {
      clearActivitySpace();
      root.removeAttribute("style");
      delete root.dataset.layout;
      return;
    }
    const { view, input, top, bottom, right } = box;
    const width = Math.min(222, right - box.left - 16);
    const rect = view?.getBoundingClientRect();
    const fit = !ui.collapsed && ui.list.childElementCount > 0 && view && view.dataset.cascadeId === pane.id && !state.rail.pair &&
      Math.abs(rect.left - box.left) < 2 && right - box.left >= 638 && view.dataset.overviewGutterReserve !== "true" &&
      !(parseFloat(view.style.paddingLeft) > 0) && (activeSpace === view || px(getComputedStyle(view).paddingLeft) === 0);
    if (!fit || view !== activeSpace) clearActivitySpace();
    if (fit && !activeSpace && (ui.failedView !== view || ui.failedWidth !== rect.width)) {
      view.setAttribute("data-agp-active-space", "");
      activeSpace = view;
      if (px(getComputedStyle(view).paddingLeft) !== 238 || view.clientWidth - 238 - px(getComputedStyle(view).paddingRight) < 400 ||
          view.scrollWidth > view.clientWidth + 1 || (input && input.getBoundingClientRect().left < box.left + width + 8)) {
        ui.failedView = view; ui.failedWidth = rect.width;
        clearActivitySpace();
      }
    }
    root.dataset.layout = activeSpace ? "reserve" : "float";
    Object.assign(root.style, { left: box.left + 8 + "px", top: top + "px", width: width + "px", maxHeight: bottom - top + "px" });
  }

  function skipDragClick(ui, event) {
    return event?.detail > 0 && Date.now() < ui.suppressUntil;
  }

  function cancelActivityDrag() {
    const drag = activityUi?.drag;
    if (!drag) return;
    activityUi.drag = null;
    drag.events.abort();
    drag.preview?.remove();
    if (drag.handle.hasPointerCapture(drag.id)) drag.handle.releasePointerCapture(drag.id);
    if (drag.moved) activityUi.suppressUntil = Date.now() + 350;
  }

  function startActivityDrag(ui, event) {
    if (event.button !== 0 || ui.drag || composing || blockedPress) return;
    const pane = railPane(), toLeft = ui.root.dataset.position !== "left";
    if (!pane || !navEl?.isConnected) return;
    const target = toLeft ? pane.root || pane.bar.parentElement : ui.recall;
    const drag = ui.drag = { id: event.pointerId, handle: event.currentTarget, events: new AbortController() };
    ui.suppressUntil = 0;
    const opts = { capture: true, signal: drag.events.signal };
    const move = (e) => {
      if (e.pointerId !== drag.id) return;
      if (!drag.moved && Math.hypot(e.clientX - event.clientX, e.clientY - event.clientY) < 6) return;
      if (!target.isConnected || pane !== railPane()) { cancelActivityDrag(); return; }
      if (!drag.moved) {
        drag.moved = true;
        if (drag.handle.isConnected) try { drag.handle.setPointerCapture(drag.id); } catch { /* 窗口监听仍可处理释放 */ }
        drag.preview = h("div", { class: "agp-scope", "data-agp-drop": "", "aria-hidden": "true" }, h("b", { text: activityText(toLeft ? "drop" : "recall") }));
        document.body.appendChild(drag.preview);
      }
      const rect = target.getBoundingClientRect();
      const x = Math.max(0, rect.left), y = toLeft ? pane.bar.getBoundingClientRect().bottom : rect.top;
      const w = toLeft ? Math.min(238, rect.width) : rect.width;
      const end = Math.min(innerHeight, rect.bottom, toLeft ? (pane.footer?.closest('[data-testid="agent-input-box"]') || pane.footer)?.getBoundingClientRect().top ?? Infinity : Infinity);
      drag.ready = e.clientX >= x && e.clientX <= x + w && e.clientY >= y && e.clientY <= end;
      drag.preview.dataset.agpDrop = drag.ready ? "ready" : "pending";
      Object.assign(drag.preview.style, { left: x + "px", top: y + "px", width: w + "px", height: Math.max(0, end - y) + "px" });
      e.preventDefault();
    };
    window.addEventListener("pointermove", move, opts);
    window.addEventListener("pointerup", (e) => {
      if (e.pointerId !== drag.id) return;
      if (drag.moved) move(e);
      const commit = ui.drag === drag && drag.ready;
      cancelActivityDrag();
      if (commit) setActivityPosition(ui, toLeft);
    }, opts);
    window.addEventListener("pointercancel", cancelActivityDrag, opts);
    window.addEventListener("blur", cancelActivityDrag, opts);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancelActivityDrag(); }
    }, opts);
  }

  function syncActivityList(pane) {
    if (!state.client || state.destroyed) return;
    if (!state.config.enabled) { destroyActivityList(); return; }
    if (document.visibilityState !== "visible") { activityPaused = true; cancelActivityDrag(); clearActivitySpace(); return; }
    const current = pane?.id || "";
    const healthy = state.bridges.length === 1 && !state.bridgeDown;
    const resumed = activityPaused || !!activityBridge && activityBridge !== state.bridges;
    try {
      const host = findHostStore()?.getState(), now = Date.now();
      // 独立会话不查项目服务；服务缺失时避免每次 DOM 变化都重新搜索 React 树。
      let projects;
      const get = (pid) => {
        if (projects === undefined && now >= projectRetryAt) {
          projects = activityProjects();
          if (!projects) projectRetryAt = now + 30000;
        }
        return projects?.get(pid);
      };
      activityRows = projectActivities(host, { get }, activityRows, current, now, healthy, resumed);
    } catch { activityRows.clear(); }
    activityPaused = false;
    activityBridge = state.bridges;
    if (!navEl?.isConnected && !activityUi) return;
    if (!activityUi) activityUi = buildActivityList();
    activityUi.current = current;
    activityUi.root.classList.toggle("agp-light", isLight());
    paintActivityList(activityUi);
  }

  /**
   * 把菜单放到宿主「自定义」项之后；宿主侧栏重渲染挤掉后放回去。
   * 只要求在该项之后且同父，不要求紧挨：别的插件插在中间时不再挪回去，避免两个插件互相挤开、反复上下互换（#196）；
   * 万一仍然抢位，由 Core.navPlacementDecision 做回位频率保护。
   */
  function placeNav() {
    if (!state.client || state.destroyed) return;
    const hostItem = document.querySelector('a[href="/customizations"]');
    if (!hostItem || !hostItem.parentElement) return;
    if (!navEl) navEl = buildNav(hostItem);
    // 宿主 2.38.0 起「自定义」项被包进横向 flex 行（plugin-row）：菜单直接插在项之后会落进这一行，被压成窄条（#199）。
    // 沿父节点向上数出连续的横向 flex 行，把锚点放到最外层那一行；旧版宿主没有这层包裹，锚点仍是项本身
    const rowFlags = [];
    for (let p = hostItem.parentElement; p && rowFlags.length < 3; p = p.parentElement) {
      const cs = getComputedStyle(p);
      rowFlags.push((cs.display === "flex" || cs.display === "inline-flex") && String(cs.flexDirection).indexOf("row") === 0);
    }
    let anchor = hostItem;
    for (let i = Core.navAnchorLevels(rowFlags); i > 0 && anchor.parentElement; i--) anchor = anchor.parentElement;
    const sameParent = navEl.parentElement === anchor.parentElement;
    // compareDocumentPosition 返回值的第 3 位（4）表示 navEl 在 anchor 之后
    const after = sameParent && (anchor.compareDocumentPosition(navEl) & 4) !== 0;
    const d = Core.navPlacementDecision({ sameParent, after, now: Date.now(), moves: navMoves, pausedUntil: navPausedUntil });
    navMoves = d.moves;
    navPausedUntil = d.pausedUntil;
    if (d.move) anchor.after(navEl);
    updateNav();
  }

  // ============================================================
  // 桌面客户端左下角：账号与原生设置共用一行，保留宿主自己的设置节点和事件处理器。
  // 点击展开账号浮层：本机显示完整邮箱（用户明确要看），数据只来自本机同源的 GetUserStatus。
  // ============================================================

  /** 宿主「设置」按钮的文案 / 无障碍名称：只认这一个词，避免把别的入口当成锚点 */
  const ACCOUNT_LABEL_RE = /^(设置|Settings|Настройки)$/i;
  const ACCOUNT_MISS_MS = SCAN_MS;
  /** 回位最短间隔：与 placeNav 共用一个扫描循环，避免两者互相触发重排抖动 */
  const ACCOUNT_MOVE_MS = 500;
  let accountChip = null;
  let accountRow = null;
  let accountSettings = null;
  let accountPop = null;
  let accountAnchor = null;
  let accountMissAt = 0;
  let accountMovedAt = 0;
  let accountChipKey = "";

  function isNativeSettings(el) {
    if (!el.isConnected || el.matches(':disabled,[aria-disabled="true"]')) return false;
    if (el.closest('.agp-scope,.agp-nav,dialog,[role="dialog"],[role="menu"],[hidden],[aria-hidden="true"],[contenteditable="true"]')) return false;
    if (el.closest('main,[role="main"]') && !el.closest('aside,nav,[role="navigation"]')) return false;
    return [el.getAttribute("aria-label"), el.getAttribute("title"), el.textContent].some((s) => s && ACCOUNT_LABEL_RE.test(s.trim()));
  }

  // 原按钮被我们隐藏后尺寸为零，缓存只复核身份；宿主换绑节点时先释放旧标记。
  function findAccountAnchor() {
    if (accountAnchor && isNativeSettings(accountAnchor)) return accountAnchor;
    accountAnchor?.removeAttribute("data-agp-native-settings");
    accountAnchor = null;
    if (Date.now() - accountMissAt < ACCOUNT_MISS_MS) return null;
    const half = (window.innerWidth || 0) / 2;
    let best = null;
    let bestTop = -Infinity;
    for (const el of document.querySelectorAll("a,button")) {
      if (!isNativeSettings(el)) continue;
      const r = el.getBoundingClientRect();
      // 隐藏（0 尺寸）的与主内容区里的入口都不算，只看左侧栏最靠下的那个
      if (r.width <= 0 || r.height <= 0 || r.left < 0 || r.left > half || r.top < innerHeight / 2 || r.top >= innerHeight || getComputedStyle(el).visibility !== "visible") continue;
      if (r.top > bestTop) { bestTop = r.top; best = el; }
    }
    if (!best) { accountMissAt = Date.now(); return null; }
    accountMissAt = 0;
    accountAnchor = best;
    return best;
  }

  /** 周额度直接复用 qw 的宿主分组；月度 credits 不再参与周限百分比。 */
  function accountWeeks() {
    const gemini = state.quota.find((g) => g.id === "gemini");
    const claude = state.quota.find((g) => g.id === "3p" || g.id === "claude");
    return [{ id: "gemini", label: L("accountGeminiWeek"), slot: gemini && gemini.week },
      { id: "claude", label: L("accountClaudeWeek"), slot: claude && claude.week, shared: claude && claude.id === "3p" }];
  }
  function accountWeekPct(slot) { return slot && !slot.disabled && isNum(slot.frac) ? Math.round(slot.frac * 100) : null; }
  function accountWeekTone(slot) { const p = accountWeekPct(slot); return p === null ? "" : p < 20 ? "crit" : p < 50 ? "low" : "ok"; }
  function accountPlan(plan) {
    const tier = AccountCore && AccountCore.planTier ? AccountCore.planTier(plan) : /ultra/i.test(plan?.id || "") ? "ultra" : /pro/i.test(plan?.id || "") ? "pro" : "unknown";
    return { tier, label: L({ ultra: "accountUltra", pro: "accountPro", free: "accountFree", unknown: "unknown" }[tier]) };
  }

  /** 头像只接受数据桥给的位图 data: 地址（后台缓存的谷歌头像），页面不直接访问外部图片域名 */
  const AVATAR_DATA_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
  /**
   * 头像组件：图片或首字母；Pro / Ultra 外圈渐变环（CSS 按 data-tier 区分），badge 为真时右上角挂套餐角标。
   * @param {string} src @param {string} initial @param {string} tier @param {""|"sm"|"lg"} size @param {boolean} badge @param {string} [key] data-agp-acc 标记（账号条原位替换用）
   */
  function accountAvatar(src, initial, tier, size, badge, key) {
    const fallback = () => h("span", { class: "agp-acc-face", text: initial || "?" });
    const face = typeof src === "string" && AVATAR_DATA_RE.test(src)
      // 缓存图片损坏时退回首字母，不显示破图
      ? h("img", { class: "agp-acc-face", src, alt: "", draggable: "false", onerror: (e) => e.currentTarget.replaceWith(fallback()) })
      : fallback();
    const tag = badge && (tier === "pro" || tier === "ultra") ? h("span", { class: "agp-acc-badge", text: tier === "ultra" ? "ULTRA" : "PRO" }) : null;
    return h("span", { class: "agp-acc-ava", "data-tier": tier, "data-size": size || null, "data-agp-acc": key || null, "aria-hidden": "true" }, face, tag);
  }
  /** 当前账号头像：保险库状态里的 currentAvatar（数据桥按当前登录账号给出） */
  const currentAvatar = () => (typeof accSw.vault?.currentAvatar === "string" ? accSw.vault.currentAvatar : "");

  // ---- 账号切换（仅客户端）：经本机数据桥读写保险库；登录资料只在客户端完全退出后由重启器写入 ----
  /** 同一次切换结果只自动提示一次（记住已提示的结果时间） */
  const ACC_SEEN_LS = "agp-acc-switch-seen";
  /**
   * vault：保险库状态（只含短 ID / 阶段 / 时间与头像 data: 图片）；list：是否展开「其他账号」列表（顶部箭头切换）；
   * pick：列表里选中的账号（单击选中，点「切换账号」二次确认）；click：上次点击的账号与时间（判断双击）；
   * confirmId：确认中的目标；pending：等回执的操作；avatarTry：{ key: 账号键, n: 已自动补取次数 }（当前账号头像还在后台下载时补取，每个账号最多两次）
   */
  const accSw = { vault: /** @type {any} */ (null), forKey: "", list: false, pick: "", click: { id: "", at: 0 }, confirmId: "", pending: "", error: "", poll: 0, avatarTry: { key: "", n: 0 } };

  // 仅允许明确退出或已识别的账号切换；旧桥返回空 ID 时同样按未知处理。
  const identityUnknown = (v) => v?.identityState === "unknown" || (!v?.currentId && v?.identityState !== "signedOut");
  let vaultRequest = 0;
  function resetAccountVault() {
    ++vaultRequest;
    clearTimeout(accSw.poll);
    accSw.vault = null; accSw.pending = ""; accSw.forKey = ""; accSw.error = "";
    accSw.pick = ""; accSw.confirmId = ""; accSw.click = { id: "", at: 0 };
    accountChipKey = "";
  }

  // 采样缺失时只展示已按短 ID 核验的本地档案，不拿第一个账号猜身份或补填实时额度。
  function displayedAccount() {
    const v = accSw.vault;
    if (v?.identityState === "signedOut") return null;
    if (state.account?.email || !v?.currentId || identityUnknown(v)) return state.account;
    return v.accounts?.find((x) => x.id === v.currentId) || state.account;
  }

  /** 读保险库状态：只走当前唯一的数据桥（多桥无法确定归属） */
  async function loadAccountVault() {
    if (!state.client || state.destroyed || state.bridges.length !== 1 || accSw.pending) return;
    const request = ++vaultRequest;
    const json = await netFetch("/v1/account-vault", undefined, 10000);
    if (request !== vaultRequest || state.destroyed) return;
    accSw.vault = json?.vault || null;
    afterAccountVault();
  }

  /** 状态到达后：进行中 / 等待核验 / 后台补头像时 3 秒后再取；重启后首次拿到最终结果时自动展开一次浮层告知 */
  function afterAccountVault() {
    const v = accSw.vault;
    clearTimeout(accSw.poll);
    const phase = v?.last?.phase || "";
    // 浏览器添加账号进行中（等待授权 / 正在保存）也每 3 秒取一次，完成后列表自动出现新账号
    const logging = ["waiting", "exchanging"].includes(v?.login?.phase || "");
    // 后台查询已保存账号的额度 / 套餐 / 头像：结束时头像也已写入缓存，再取一次就能显示
    const refreshing = Boolean(v?.refresh?.running);
    if (v && (v.busy || phase === "pending" || phase === "applied" || logging || refreshing)) accSw.poll = window.setTimeout(() => { if (!state.destroyed) void loadAccountVault(); }, 3000);
    else if (v && !v.currentAvatar && v.currentId) {
      // 当前账号已保存登录、却还没有头像：第一次取状态本身才会启动后台补头像，所以这里补取（不再要求宿主给出头像地址；
      // 宿主从不提供那个地址，之前的补取条件因此永远不成立）。每个账号最多补两次，避免一直空转
      if (accSw.avatarTry.key !== v.currentId) accSw.avatarTry = { key: v.currentId, n: 0 };
      if (accSw.avatarTry.n < 2) {
        accSw.avatarTry.n += 1;
        accSw.poll = window.setTimeout(() => { if (!state.destroyed) void loadAccountVault(); }, 6000);
      }
    }
    // 头像 / 套餐可能随状态更新：让账号条重新比对一次
    accountChipKey = "";
    updateAccountChip();
    if (v?.last && ["verified", "mismatch", "failed", "cancelled"].includes(phase)) {
      let seen = 0;
      try { seen = Number(localStorage.getItem(ACC_SEEN_LS)) || 0; } catch { /* 存储不可用时每次都提示 */ }
      if (v.last.at > seen) {
        try { localStorage.setItem(ACC_SEEN_LS, String(v.last.at)); } catch { /* 忽略 */ }
        if (!accountPop) { openAccountPop(true); return; }
      }
    }
    if (accountPop) openAccountPop();
  }

  /** 保存 / 切换 / 恢复：只发给当前数据桥，不在多个桥之间重试（避免重复执行写操作） */
  async function accountVaultAct(action, id = "") {
    if (accSw.pending) return;
    const request = ++vaultRequest;
    accSw.pending = action; accSw.error = "";
    if (accountPop) openAccountPop();
    const json = await netFetch("/v1/account-vault", { action, id }, 30000);
    if (request !== vaultRequest || state.destroyed) return;
    accSw.pending = "";
    accSw.vault = json?.vault || null;
    const r = json?.result;
    if (!r || r.ok !== true) accSw.error = r?.reason || "unavailable";
    else accSw.confirmId = "";
    afterAccountVault();
  }

  /** 失败原因：常见原因给可读文案，其余显示原因码（便于反馈排查） */
  function accountSwitchReason(reason) {
    const r = String(reason || "").replace(/^saveCurrent:/, "");
    return ["identityMismatch", "signedOut", "noIdentity", "busy", "alreadyCurrent"].includes(r) ? L("accountSwR_" + r) : r || "—";
  }

  /** 浏览器添加账号的失败原因：常见原因给可读文案，其余显示原因码 */
  function accountLoginReason(reason) {
    const r = String(reason || "");
    return ["denied", "timeout", "noSecret", "secretRejected", "scopeMissing", "noRefresh", "invalidGrant", "network", "listen"].includes(r) ? L("accountLoginR_" + r) : r || "—";
  }
  /** 添加账号的结果只在完成后 2 分钟内提示，避免旧结果一直挂在浮层上 */
  const LOGIN_NOTE_MS = 120000;

  /** 结果里只有短 ID：用保险库里合并的档案名称还原 */
  function accountVaultName(id) {
    const a = (accSw.vault?.accounts || []).find((x) => x.id === id);
    return a?.name || a?.email || id;
  }

  /** 浮层状态行：不支持原因、进行中、上次切换结果（附恢复入口）、最近一次操作失败原因 */
  function accountSwitchBanner() {
    const v = accSw.vault;
    if (!v) return null;
    const line = (tone, text, extra) => h("div", { class: "agp-acc-banner", role: "status", "data-tone": tone }, h("span", { text }), extra || null);
    if (!v.supported) return accSw.list ? line("", v.reason === "unverifiedVersion" ? L("accountSwVersion", { v: v.version || "—" }) : L("accountSwOff", { reason: v.reason || "—" })) : null;
    const restore = v.backup ? h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-restore", disabled: Boolean(accSw.pending) || v.busy }, L("accountRestore")) : null;
    restore?.addEventListener("click", () => void accountVaultAct("restore"));
    const last = v.last;
    if (accSw.error) return line("crit", L("accountSwErr", { reason: accountSwitchReason(accSw.error) }));
    // 浏览器添加账号：等待授权时给「取消」，完成 / 失败短时提示（不影响当前登录）
    const lg = v.login;
    if (lg?.phase === "waiting") {
      const stop = h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-login-cancel" }, L("accountCancel"));
      stop.addEventListener("click", () => void accountVaultAct("loginCancel"));
      return line("run", L("accountLoginWaiting"), stop);
    }
    if (lg?.phase === "exchanging" || accSw.pending === "login") return line("run", L("accountLoginSaving"));
    const fresh = lg && Date.now() - Number(lg.at || 0) < LOGIN_NOTE_MS;
    if (fresh && lg.phase === "done") return line("ok", L("accountLoginDone", { email: lg.email || "—" }));
    if (fresh && lg.phase === "failed") return line("crit", L("accountLoginFailed", { reason: accountLoginReason(lg.reason) }));
    if (accSw.pending === "switch" || accSw.pending === "restore" || v.busy) return line("run", L("accountSwitching"));
    if (accSw.pending === "save") return line("run", L("loading"));
    if (last?.phase === "verified") return line("ok", last.kind === "restore" ? L("accountSwRestored") : L("accountSwVerified", { name: accountVaultName(last.targetId) }));
    if (last?.phase === "mismatch") return line("crit", L("accountSwMismatch"), restore);
    if (last?.phase === "failed") return line("crit", L("accountSwFailed", { step: last.step || "—" }), last.kind === "switch" ? restore : null);
    if (last?.phase === "cancelled") return line("", L("accountSwCancelled"));
    return null;
  }

  /** 其他账号的两项周限（保险库状态里的档案快照：宿主采样或接口实测）；没有数据为 null @param {string} id */
  function accountQuotaOf(id) {
    const x = (accSw.vault?.accounts || []).find((a) => a.id === id) ||
      (Array.isArray(state.accountArchive) ? state.accountArchive : []).find((a) => a.id === id);
    const groups = x && Array.isArray(x.groups) ? x.groups : [];
    const pct = (g) => (g && g.week && !g.week.disabled && isNum(g.week.frac) ? Math.round(g.week.frac * 100) : null);
    return { gemini: pct(groups.find((g) => g.id === "gemini")), claude: pct(groups.find((g) => g.id === "3p" || g.id === "claude")) };
  }
  /** 排序键：两项周限里较低的一项；没有数据的排最后（-1） @param {string} id */
  function accountQuotaRank(id) {
    const q = accountQuotaOf(id);
    const ps = [q.gemini, q.claude].filter((p) => p !== null);
    return ps.length ? Math.min(...ps) : -1;
  }

  /**
   * 单击选中、双击直接进入二次确认：双击的第二下在整层重建后照样能判断（比较同一账号与 450ms 内的上一次点击）。
   * @param {string} id
   */
  function pickAccount(id) {
    const at = Date.now();
    const dbl = accSw.click.id === id && at - accSw.click.at < 450;
    accSw.click = { id, at };
    accSw.pick = id;
    accSw.confirmId = dbl ? id : "";
    openAccountPop();
    if (dbl) accountPop?.querySelector('[data-fkey="acc-go"]')?.focus({ preventScroll: true });
  }

  /** 二次确认：说明会重启客户端，确认后切换并重启 */
  function accountConfirmView(target) {
    const v = accSw.vault;
    const busy = Boolean(v?.busy) || Boolean(accSw.pending);
    const cancel = h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-cancel" }, L("accountCancel"));
    const go = h("button", { type: "button", class: "agp-btn agp-primary", "data-fkey": "acc-go", disabled: busy }, L("accountSwitchRestart"));
    cancel.addEventListener("click", () => { accSw.confirmId = ""; openAccountPop(); });
    go.addEventListener("click", () => void accountVaultAct("switch", target.id));
    return h("div", { class: "agp-acc-sw agp-acc-confirm", role: "group", "aria-label": L("accountSwitchRestart") },
      h("b", { text: L("accountSwitchTo", { name: target.name || target.email || target.id }) }),
      h("p", { class: "agp-note", text: L("accountSwitchConfirm") }), h("div", { class: "agp-acc-f" }, cancel, go));
  }

  /**
   * 「其他账号」列表：头像 + 名称 + 一行额度，按额度从多到少排，可滚动。
   * 只列已保存登录资料的其他账号（没保存登录的无法切换）；单击选中，双击直接确认。
   */
  function accountListView(others) {
    const v = accSw.vault;
    if (!v?.supported) return null;
    if (identityUnknown(v)) return h("p", { class: "agp-note", text: L("accountIdentityUnknown") });
    const busy = Boolean(v?.busy) || Boolean(accSw.pending);
    const row = (x) => {
      const plan = accountPlan(x.plan);
      const label = x.name || x.email || x.id;
      const q = accountQuotaOf(x.id);
      const nums = [q.gemini === null ? "" : `Gemini ${q.gemini}%`, q.claude === null ? "" : `Claude ${q.claude}%`].filter(Boolean);
      const rank = accountQuotaRank(x.id);
      const tone = rank < 0 ? "" : rank < 20 ? "crit" : rank < 50 ? "low" : "ok";
      const picked = accSw.pick === x.id;
      const btn = h("button", { type: "button", class: "agp-acc-item", "data-fkey": "acc-to-" + x.id, "data-id": x.id, "data-pick": String(picked),
        role: "option", "aria-selected": String(picked), disabled: busy, title: L("accountSwitchTo", { name: label }) },
        accountAvatar(x.avatar, (Array.from(label)[0] || "?").toUpperCase(), plan.tier, "sm", false),
        h("span", { class: "agp-acc-txt" },
          h("span", { class: "agp-acc-name", text: label }),
          h("span", { class: "agp-acc-quota", "data-tone": tone, text: nums.length ? nums.join(" · ") : L("accountNoQuota") })),
        plan.tier !== "unknown" ? h("span", { class: "agp-acc-plan", "data-tier": plan.tier, text: plan.label }) : null);
      btn.addEventListener("click", () => pickAccount(x.id));
      return btn;
    };
    return h("div", { class: "agp-acc-list", role: "listbox", "aria-label": L("accountOthers") },
      others.length ? others.map(row) : h("p", { class: "agp-note", text: L(v?.login ? "accountNoOthersAdd" : "accountNoOthers") }));
  }

  /** 列表顶部的操作行：保存当前登录 / 添加账号 */
  function accountListActions() {
    const v = accSw.vault;
    if (!v?.supported) return null;
    const busy = Boolean(v.busy) || Boolean(accSw.pending);
    const currentSaved = Boolean(v.currentId && (v.saved || []).some((s) => s.id === v.currentId));
    const unknown = identityUnknown(v);
    const canSave = unknown ? v.canVerify === true : v.currentId && !currentSaved;
    const save = canSave ? h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-save", disabled: busy }, L(unknown ? "accountVerifySave" : "accountSaveCurrent")) : null;
    save?.addEventListener("click", () => void accountVaultAct("save"));
    // 添加账号：在系统浏览器里登录另一个谷歌账号并保存，不退出、不影响客户端当前登录（宿主不支持联网时不显示）
    const logging = ["waiting", "exchanging"].includes(v.login?.phase || "");
    const add = v.login ? h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-login", disabled: busy || logging, title: L("accountAddTip") }, icon("add", 13), L("accountAdd")) : null;
    add?.addEventListener("click", () => void accountVaultAct("login"));
    return save || add ? h("div", { class: "agp-acc-sw-act" }, save, add) : null;
  }

  function buildAccountChip() {
    const chip = h("button", { type: "button", class: "agp-acc", "data-agp": "account", "data-lang": state.lang,
      title: L("accountTitle"), "aria-haspopup": "dialog", "aria-expanded": "false" },
      accountAvatar("", "", "unknown", "", true, "ava"),
      h("span", { class: "agp-acc-txt" },
        h("span", { class: "agp-acc-name", "data-agp-acc": "name" }),
        h("span", { class: "agp-acc-sub" },
          h("span", { class: "agp-acc-plan", "data-agp-acc": "plan" }),
          h("span", { class: "agp-acc-bars" },
            h("span", { class: "agp-acc-bar", "data-agp-acc": "bar-gemini", "aria-hidden": "true" }, h("i")),
            h("span", { class: "agp-acc-bar", "data-agp-acc": "bar-claude", "aria-hidden": "true" }, h("i")),
            h("span", { class: "agp-acc-pct", "data-agp-acc": "pct" })))));
    chip.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); toggleAccountPop(); });
    return chip;
  }

  function updateAccountChip() {
    if (!accountChip) return;
    const a = displayedAccount();
    const name = a?.name || a?.email || L("accountTitle");
    const plan = accountPlan(a?.plan);
    const weeks = accountWeeks();
    const src = currentAvatar();
    const light = isLight();
    // 头像只比对长度与末尾，避免把整段 data: 图片放进比较键
    const key = JSON.stringify([state.lang, name, plan, a?.email, a?.initial, weeks, state.quotaAt, state.quotaError, src.length, src.slice(-24), light]);
    if (key === accountChipKey) return;
    accountChipKey = key;
    const field = (id) => accountChip.querySelector('[data-agp-acc="' + id + '"]');
    const put = (id, text) => { const el = field(id); if (el && el.textContent !== text) el.textContent = text; };
    // 头像整块替换（图片 / 首字母、环与角标都随套餐变化）；账号条跟随宿主深浅色
    field("ava")?.replaceWith(accountAvatar(src, a?.initial || "?", plan.tier, "", true, "ava"));
    accountChip.setAttribute("data-tier", plan.tier);
    accountRow.classList.toggle("agp-light", light);
    accountSettings.title = L("accountSettings");
    accountSettings.setAttribute("aria-label", L("accountSettings"));
    put("name", name); put("plan", plan.label);
    field("plan")?.setAttribute("data-tier", plan.tier);
    const labels = [];
    for (const w of weeks) {
      const p = accountWeekPct(w.slot);
      const bar = field("bar-" + w.id);
      if (bar?.firstElementChild) bar.firstElementChild.style.width = (p === null ? 0 : p) + "%";
      if (bar) bar.setAttribute("data-tone", accountWeekTone(w.slot));
      labels.push(w.label + " " + (p === null ? "—" : p + "%"));
    }
    put("pct", weeks.map((w) => { const p = accountWeekPct(w.slot); return p === null ? "—" : p + "%"; }).join(" / "));
    const label = [L("accountTitle"), name, plan.label, ...labels].join(" · ");
    accountChip.setAttribute("aria-label", label); accountChip.setAttribute("title", label);
    // 账号确定后（含切换重启后的首次采样）取一次切换状态：桥据此核验上次切换；稍等让本次观测先送达数据桥
    const who = AccountCore?.accountKey ? AccountCore.accountKey(state.account) : "";
    if (who && who !== accSw.forKey && state.quotaAt) {
      accSw.forKey = who;
      later(() => void loadAccountVault(), 1500);
    }
    // 浮层打开时同步新采样；重建函数会恢复焦点与滚动位置。
    if (accountPop) openAccountPop();
  }

  /** 账号按钮和齿轮独立接受点击和键盘焦点，不嵌套 button，也不复制宿主路由。 */
  function placeAccountChip() {
    if (!state.client || state.destroyed) return;
    const anchor = findAccountAnchor();
    if (!anchor) {
      accountRow?.remove();
      closeAccountPop(false);
      return;
    }
    if (!accountRow) {
      accountChip = buildAccountChip();
      const gear = icon("gear", 17);
      accountSettings = h("button", { type: "button", class: "agp-acc-settings" }, gear);
      accountSettings.addEventListener("click", (e) => {
        e.preventDefault(); e.stopPropagation();
        closeAccountPop(false);
        const current = findAccountAnchor();
        if (current) current.click();
      });
      accountRow = h("div", { class: "agp-scope agp-acc-host", translate: "no" }, accountChip, accountSettings);
    }
    if (accountChip.parentElement !== accountRow || accountSettings.parentElement !== accountRow) accountRow.replaceChildren(accountChip, accountSettings);
    updateAccountChip();
    // 同父且在本条之前即视为在位（同 placeNav：别的脚本插在中间时不反复挪动）
    const inPlace = accountRow.parentElement === anchor.parentElement && (anchor.compareDocumentPosition(accountRow) & 2) !== 0;
    if (!inPlace) {
      if (accountRow.isConnected && Date.now() - accountMovedAt < ACCOUNT_MOVE_MS) return;
      accountMovedAt = Date.now();
      anchor.before(accountRow);
      if (accountPop) positionAccountPop();
    }
    if (!anchor.hasAttribute("data-agp-native-settings") && accountSettings.offsetWidth && accountSettings.offsetHeight) {
      anchor.setAttribute("data-agp-native-settings", "");
    }
    if (accountChip.getAttribute("data-lang") !== state.lang) accountChip.setAttribute("data-lang", state.lang);
  }

  /** 账号浮层贴着账号条上方展开；上方放不下就贴到窗口底部上方 */
  function positionAccountPop() {
    if (!accountPop || !accountChip || !accountChip.isConnected) return;
    const r = accountChip.getBoundingClientRect();
    const width = Math.max(240, Math.min(320, innerWidth - 16));
    accountPop.style.width = `${width}px`;
    accountPop.style.left = `${Math.max(8, Math.min(r.left, innerWidth - 8 - width))}px`;
    accountPop.style.top = "";
    accountPop.style.maxHeight = Math.max(160, Math.min(innerHeight - 16, r.top - 16)) + "px";
    accountPop.style.bottom = `${Math.max(8, innerHeight - r.top + 6)}px`;
  }

  function closeAccountPop(refocus) {
    if (!accountPop) return;
    accountPop.remove();
    accountPop = null;
    if (accountChip) accountChip.setAttribute("aria-expanded", "false");
    if (refocus && accountChip && accountChip.isConnected) accountChip.focus({ preventScroll: true });
  }

  function toggleAccountPop() {
    if (accountPop) closeAccountPop(true);
    else openAccountPop();
  }

  /** 账号浮层：名称、完整邮箱、套餐 / 状态、两项额度数值与进度条、三个动作；Esc 或点击外部关闭 */
  /** @param {boolean} [quiet] 自动弹出（切换结果提示）时不抢焦点，避免打断正在输入的用户 */
  function openAccountPop(quiet) {
    const wasOpen = Boolean(accountPop);
    const focused = accountPop && accountPop.contains(document.activeElement) ? document.activeElement.getAttribute("data-fkey") : null;
    const scrollTop = accountPop ? accountPop.scrollTop : 0;
    closeAccountPop(false);
    if (!accountChip || !accountChip.isConnected) return;
    const a = displayedAccount();
    const plan = accountPlan(a?.plan);
    const row = (w) => {
      const p = accountWeekPct(w.slot);
      const slot = w.slot;
      const reset = slot && isNum(slot.resetMs) ? new Date(slot.resetMs).toLocaleString(state.lang === "zh" ? "zh-CN" : state.lang) : "—";
      return h("div", { class: "agp-acc-row", "data-family": w.id, title: w.shared ? L("accountSharedQuota") : w.label },
        h("div", { class: "agp-acc-row-h" }, h("b", { text: w.label }), h("span", { class: "agp-acc-nums", text: slot?.disabled ? L("accountQuotaDisabled") : p === null ? "—" : L("accountLeft", { p }) })),
        p === null ? null : h("span", { class: "agp-acc-track", "data-tone": accountWeekTone(slot), "aria-hidden": "true" }, h("i", { style: { width: p + "%" } })),
        h("div", { class: "agp-acc-meta", text: L("accountReset", { time: reset }) }));
    };
    const head = h("div", { class: "agp-acc-pop-h" },
      accountAvatar(currentAvatar(), a?.initial || "?", plan.tier, "lg", true),
      h("div", { class: "agp-acc-pop-id" },
        h("div", { class: "agp-acc-name-line" }, h("b", { text: a?.name || L("accountTitle") }), h("span", { class: "agp-acc-plan", "data-tier": plan.tier, text: plan.label })),
        h("span", { class: "agp-acc-mail", text: a?.email || L(accSw.vault?.identityState === "signedOut" ? "accountSwR_signedOut" : "accountUnknown") })));
    const openBtn = h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-open" }, icon("dashboard", 14), L("accountOpenPage"));
    // 直达「账号」页：专用视图工具 open_account_page（结果带 page:"ac"），不再落到监控页上次记住的页面
    openBtn.addEventListener("click", () => { closeAccountPop(false); openNavView("open_account_page"); });
    // 打开浮层时总是重新取一次状态：上次取状态时后台可能还在下载头像，浮层不该一直显示首字母
    if (!wasOpen && !accSw.vault?.refresh?.running) {
      void loadAccountVault();
    }
    const v = accSw.vault;
    // 其他账号：按额度从多到少排（两项周限里较低的一项），没有额度数据的排最后
    const others = v?.supported && !identityUnknown(v) ? (v.accounts || []).filter((x) => x.id !== v.currentId).slice()
      .sort((x, y) => accountQuotaRank(y.id) - accountQuotaRank(x.id)) : [];
    if (!others.some((x) => x.id === accSw.pick)) { accSw.pick = ""; accSw.confirmId = ""; accSw.click = { id: "", at: 0 }; }
    const target = accSw.confirmId ? others.find((x) => x.id === accSw.confirmId) : null;
    // 顶部箭头：收起当前账号信息、展开其他账号（再点一次返回）。图标用宿主的 Material Symbols 箭头
    const bar = h("button", { type: "button", class: "agp-acc-more", "data-fkey": "acc-toggle", "aria-expanded": String(accSw.list),
      title: accSw.list ? L("accountBack") : L("accountOthers") },
      icon(accSw.list ? "chevDown" : "chevUp", 14),
      h("span", { class: "agp-acc-more-t", text: accSw.list ? L("accountBack") : L("accountOthers") }),
      !accSw.list && others.length ? h("span", { class: "agp-acc-count", text: String(others.length) }) : null);
    bar.addEventListener("click", () => {
      accSw.list = !accSw.list; accSw.confirmId = ""; accSw.error = ""; accSw.pick = "";
      if (accSw.list && !accSw.vault) void loadAccountVault();
      openAccountPop();
    });
    // 列表模式的底部：选中的账号点「切换账号」进入二次确认（双击列表项也可以直接到这一步）
    const switchBtn = h("button", { type: "button", class: "agp-btn agp-primary", "data-fkey": "acc-switch", disabled: !accSw.pick || !v?.supported || v?.busy },
      icon("refresh", 13), L("accountSwitch"));
    switchBtn.addEventListener("click", () => {
      if (!accSw.pick) return;
      accSw.confirmId = accSw.pick;
      openAccountPop();
      accountPop?.querySelector('[data-fkey="acc-go"]')?.focus({ preventScroll: true });
    });
    // 当前账号模式下的入口：展开其他账号（不再在原地展开，避免浮层越拉越长）
    const listBtn = h("button", { type: "button", class: "agp-btn", "data-fkey": "acc-switch", "aria-expanded": "false" }, L("accountSwitch"));
    listBtn.addEventListener("click", () => { accSw.list = true; accSw.confirmId = ""; accSw.pick = ""; if (!accSw.vault) void loadAccountVault(); openAccountPop(); });
    const at = state.quotaAt || state.accountAt;
    const stamp = h("div", { class: "agp-acc-meta", text: state.quotaError ? L("quotaUnavailable") : at ? L("accountSampled", { time: new Date(at).toLocaleString(state.lang === "zh" ? "zh-CN" : state.lang) }) : L("accountLoading") });
    // 两种视图共用顶部箭头与状态行；列表模式替换掉当前账号的身份与额度区
    const body = accSw.list
      ? (target ? accountConfirmView(target) : [accountListActions(), accountListView(others)])
      : [head, stamp, h("div", { class: "agp-acc-rows", role: "group", "aria-label": L("accountCredits") }, accountWeeks().map(row))];
    const foot = accSw.list ? (target || !others.length ? null : h("div", { class: "agp-acc-f" }, switchBtn)) : h("div", { class: "agp-acc-f" }, openBtn, listBtn);
    accountPop = h("div", { class: "agp-scope agp-acc-pop" + (isLight() ? " agp-light" : "") + (accSw.list ? " agp-acc-pop-list" : ""), role: "dialog", "aria-modal": "false", tabindex: "-1", translate: "no", "aria-label": L("accountTitle") },
      bar, body, accountSwitchBanner(), foot);
    // 已打开时的重建（新采样、点选账号、切换中轮询）不重播入场动画，避免浮层反复闪烁
    if (wasOpen) accountPop.style.animation = "none";
    accountPop.addEventListener("click", (e) => e.stopPropagation());
    accountPop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeAccountPop(true); return; }
      e.stopPropagation();
    });
    document.body.appendChild(accountPop);
    positionAccountPop();
    accountPop.scrollTop = scrollTop;
    accountChip.setAttribute("aria-expanded", "true");
    const again = focused ? accountPop.querySelector('[data-fkey="' + CSS_ESCAPE(focused) + '"]') : null;
    if (again) again.focus({ preventScroll: true }); else if (!wasOpen && !quiet) openBtn.focus({ preventScroll: true });
  }

  function scan() {
    scanQueued = false;
    if (state.destroyed || !document.body) return;
    ensureStyle();
    // 客户端：左侧栏「Agy-Proxy」菜单（宿主重渲染侧栏后放回原位、同步当前项高亮）
    // 菜单出错（宿主侧栏结构变化等）只影响菜单本身，不能打断摘要扫描
    if (state.client) { try { placeNav(); } catch { /* 忽略 */ } }
    // 客户端：左下角账号条（同样在宿主重渲染后放回原位；出错只影响账号条本身）
    if (state.client) { try { placeAccountChip(); } catch { /* 忽略 */ } }
    const bars = Array.from(document.querySelectorAll('[class*="@container/titlebar"]')).filter((el) => !state.client || activityVisible(el));
    const single = bars.length === 1;
    for (const pane of Array.from(state.panes.values())) {
      if (!pane.bar.isConnected || !bars.includes(pane.bar)) dropPane(pane);
    }
    for (const bar of bars) {
      const pane = state.panes.get(bar) || newPane(bar);
      attachPane(pane, single);
      const id = paneSessionId(pane, single);
      if (id !== pane.id) {
        // 切换会话 / New Chat：立即按新 ID 重绘（缓存里没有新会话的数值就显示“—”），再去拉取
        pane.id = id;
        if (state.open?.pane === pane) { state.open.activity = null; state.open.direct = null; /* 同步清空 MCP 调用详情，避免上一会话的参数与返回值残留 */ clearMcp(state.open); state.open.subOpen = ""; state.open.activityReadKey = ""; pane.activityExpanded = false; /* 同步清空 Token 统计，避免上一会话的数值残留 */ state.open.breakdown = undefined; state.open.kids = []; state.open.breakdownKey = ""; /* 语义优化区块也按新会话重取 */ state.open.optUsage = undefined; state.open.optKey = ""; void loadActivity(); }
        // 吐字速度侧栏开着时：模型筛选属于上一会话，清掉后立即按新会话重取，不等 10 秒轮询
        if (state.open?.pane === pane && state.open.speedOpen) {
          state.open.speedModel = "";
          if (id) void loadSpeedTurns(id); else state.open.speedOpen = false;
        }
        pane.needFit = true;
        if (id) {
          loadSession(id).then(renderAll);
        }
      }
      const running = paneRunning(pane);
      if (running !== pane.running) {
        pane.running = running;
        // 客户端：本窗格开始生成（调用激活）时自动展开宿主右侧栏，栏内有进度、子智能体等信息
        if (running) autoOpenSide(pane);
        // 一轮生成结束后数据库稍后才落盘，延迟再取一次
        if (!running && pane.id) {
          const pid = pane.id;
          later(() => loadSession(pid).then(renderAll), 1500);
          // 结束后进度数据稍后才落盘，延迟再取一次侧卡数据
          if (state.client && state.rail.open) later(() => { if (pane.id === pid) loadRail(pane).then(renderAll); }, 1800);
        }
      }
    }
    if (state.client) {
      const focus = railPane();
      syncActivityList(focus);
      if (state.open && state.panes.size > 1 && state.open.pane !== focus) closePop(false, false);
    }
    renderAll();
  }


  // ============================================================
  // 联网自检浮窗（IDE 聊天页与客户端共用）：数据桥按「DLL 加载 → 配置文件 → 代理端口 → 代理协议」诊断宿主的代理链路，
  // 连续两次异常才在页面右下角弹出（避免偶发抖动打扰）；提供自动修复（宿主生成方案 → 写回 config.json → 询问是否重启）
  // 与手动修复步骤。同一宿主的多个页面经 localStorage 共享「稍后」与「已在别处弹出」，不会重复弹。
  // ============================================================

  const NET_FIRST_MS = 12000; // 页面加载后首查延迟（避开宿主启动高峰）
  const NET_POLL_MS = 180000; // 正常时 3 分钟查一次（宿主侧另有 60 秒缓存）
  const NET_CONFIRM_MS = 20000; // 首次异常后隔 20 秒强制复查，两次都异常才弹出
  const NET_SNOOZE_MS = 3600000; // 「稍后」：1 小时内不再弹出
  const NET_SHOWN_GAP_MS = 600000; // 其它页面刚弹过（10 分钟内）时本页不再弹
  const NET_LS = "agp.net.v1";
  const NET_DOT = { ok: "check", fail: "close", warn: "warning", run: "cached", skip: "dash", wait: "dash" };
  const net = {
    /** 最近一次健康结果（来自 /v1/net-health 或修复方案） */
    health: null,
    /** 连续异常次数；下一次检查是否强制刷新 */
    streak: 0, fresh: false,
    nextAt: Date.now() + NET_FIRST_MS,
    checking: false, busy: false,
    /** diag 诊断 / fixing 修复中 / done 修复完成 / nofix 无自动方案 / error 修复失败 / restarting 重启中 */
    phase: "diag",
    /** @type {{ k: string, s: string, detail?: string }[]} 修复步骤 */
    fix: [],
    plan: null, result: null, manual: false, copied: "", error: "",
  };
  let netEl = null;

  /** 联网自检专用请求：固定发给当前数据桥（修复方案只在生成它的那个桥上有效），超时按操作放宽 */
  async function netFetch(path, body, timeoutMs) {
    const b = state.bridges[state.bridgeIdx] || state.bridges[0];
    if (!b) return null;
    try {
      const res = await fetch(`http://127.0.0.1:${b.port}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: body === undefined ? { "x-agp-token": b.token } : { "x-agp-token": b.token, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        cache: "no-store",
        credentials: "omit",
        signal: AbortSignal.timeout(timeoutMs || 20000),
      });
      if (!res.ok) return null;
      const json = await res.json();
      return state.destroyed ? null : json;
    } catch { return null; }
  }

  /** 跨页面共享的提示状态（同源页面共用）：until=稍后到期时间，shownAt=最近一次有页面弹出的时间 */
  function netShared(patch) {
    try {
      const cur = JSON.parse(localStorage.getItem(NET_LS) || "{}") || {};
      if (!patch) return cur;
      const next = { ...cur, ...patch };
      localStorage.setItem(NET_LS, JSON.stringify(next));
      return next;
    } catch { return {}; }
  }
  function netBlocked() {
    const s = netShared();
    const now = Date.now();
    return (Number(s.until) || 0) > now || now - (Number(s.shownAt) || 0) < NET_SHOWN_GAP_MS;
  }

  /** 周期检查（由 tick 调用，页面可见时才会走到这里）；旧版数据桥没有该接口时静默 */
  async function checkNet(force) {
    if (net.checking || net.busy || !state.bridges.length) return;
    net.checking = true;
    net.nextAt = Date.now() + NET_POLL_MS;
    const fresh = force || net.fresh;
    net.fresh = false;
    if (netEl) renderNet();
    const json = await netFetch(`/v1/net-health?lang=${encodeURIComponent(state.lang)}${fresh ? "&fresh=1" : ""}`, undefined, 25000);
    net.checking = false;
    if (state.destroyed) return;
    const hh = json && json.health;
    if (!hh || !Array.isArray(hh.steps)) { if (netEl) renderNet(); return; }
    net.health = hh;
    if (hh.ok) {
      net.streak = 0;
    } else {
      net.streak += 1;
      // 第一次异常：20 秒后强制复查（宿主缓存不算数）
      if (net.streak < 2 && !force) { net.fresh = true; net.nextAt = Date.now() + NET_CONFIRM_MS; }
      else if (!netEl && !netBlocked()) openNet();
    }
    if (netEl) {
      // 本页浮窗还开着：刷新「已在别处弹出」时间，其它页面不再重复弹
      netShared({ shownAt: Date.now() });
      renderNet();
    }
  }

  function openNet() {
    net.phase = "diag";
    net.fix = [];
    net.plan = null;
    net.result = null;
    net.manual = false;
    net.error = "";
    netShared({ shownAt: Date.now() });
    // translate=no：客户端界面翻译引擎跳过本浮窗；自动弹出时不抢焦点（用户可能正在输入）
    netEl = h("div", { role: "dialog", "aria-modal": "false", tabindex: "-1", translate: "no" });
    netEl.addEventListener("click", onNetClick);
    netEl.addEventListener("keydown", (e) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeNet(true); return; }
      // 浮窗里的按键不交给宿主的全局快捷键
      e.stopPropagation();
    });
    document.body.appendChild(netEl);
    renderNet();
  }

  /** 关闭浮窗；snooze=true 时 1 小时内同一宿主的页面都不再弹 */
  function closeNet(snooze) {
    if (snooze) netShared({ until: Date.now() + NET_SNOOZE_MS });
    if (netEl) netEl.remove();
    netEl = null;
  }

  const netApp = () => L(net.health && net.health.target === "ide" ? "netAppIde" : "netAppClient");
  const netType = (t) => (t === "http" ? "HTTP" : t === "socks5" ? "SOCKS5" : String(t || ""));

  function netRow(label, status, detail, message) {
    return h("li", { class: "agp-net-step", "data-s": status },
      h("span", { class: "agp-net-dot", "aria-hidden": "true" }, icon(NET_DOT[status] || "dash", 12)),
      h("div", { class: "agp-net-txt" },
        h("b", null, label, h("span", { class: "agp-net-sr", text: ` · ${L(`netS_${status === "wait" ? "skip" : status}`)}` })),
        detail ? h("span", { text: detail }) : null,
        message && message !== detail ? h("small", { text: message }) : null));
  }

  /** 诊断步骤的说明文字（参数里的协议名转成大写显示） */
  function netStepDetail(st) {
    const p = st.params || {};
    return L(`net_${st.code}`, { ...p, type: netType(p.type), alt: netType(p.alt) });
  }

  function netProposalText(p) {
    if (!p) return "";
    if (p.kind === "restart") return L("netPropRestart", { app: netApp() });
    if (p.kind === "dll") return L("netPropDll");
    return L(p.reason === "protocol" ? "netPropProtocol" : "netPropScan", { host: p.proxy.host, port: p.proxy.port, type: netType(p.proxy.type) });
  }

  /** 按问题给出手动步骤；最后总是附上「重启生效」与「doctor.bat 诊断」 */
  function netManualTips() {
    const hh = net.health;
    const ide = Boolean(hh && hh.target === "ide");
    const map = {
      noDir: [ide ? "netManDllIde" : "netManDll"],
      dllMissing: [ide ? "netManDllIde" : "netManDll"],
      dllNotLoaded: [],
      needRestart: [],
      dllBypass: ["netManInvalid", "netManLogs"],
      configMissing: ["netManCreate", "netManStart"],
      configInvalid: ["netManInvalid"],
      portClosed: ["netManStart", "netManPort"],
      handshake: ["netManType", "netManPort"],
      protocolMismatch: ["netManType"],
      auth: ["netManAuth"],
      tunnel: ["netManNode"],
    };
    const keys = map[hh && hh.issue] || ["netManStart", "netManPort", "netManType"];
    return [...keys, "netManRestart", "netManDoctor"].map((k) => L(k, { app: netApp() }));
  }

  function netCopyRow(label, text, key) {
    return h("div", { class: "agp-net-code" },
      h("span", { class: "agp-net-k", text: label }),
      h("div", { class: "agp-net-cv" },
        h("code", { text }),
        h("button", { type: "button", class: "agp-btn", "data-net": "copy", "data-key": key, text: L(net.copied === key ? "netCopied" : "netCopy") })));
  }

  function netManualView() {
    const hh = net.health;
    const p = net.plan && net.plan.proposal && net.plan.proposal.kind === "proxy" ? net.plan.proposal.proxy
      : hh && hh.issue === "protocolMismatch" && hh.proxy && hh.altType ? { ...hh.proxy, type: hh.altType } : null;
    const snippet = p ? JSON.stringify({ proxy: { host: p.host, port: p.port, type: p.type } }, null, 2) : "";
    return h("section", { class: "agp-net-man", "aria-label": L("netManTitle") },
      h("div", { class: "agp-sec-h" }, icon("tune", 14), h("span", { text: L("netManTitle") })),
      h("ol", null, netManualTips().map((t) => h("li", { text: t }))),
      hh && hh.configPath ? netCopyRow(L("netManPath"), hh.configPath, "path") : null,
      snippet ? netCopyRow(L("netManSnippet"), snippet, "snippet") : null,
      h("div", null, h("button", { type: "button", class: "agp-btn", "data-net": "openProxy" }, icon("open", 14), h("span", { text: L("netOpenProxy") }))));
  }

  function netSubtitle() {
    if (net.phase === "fixing") return L("netSubFixing");
    if (net.phase === "done") return L("netSubDone");
    if (net.phase === "nofix") return L("netSubNoFix");
    if (net.phase === "restarting") return L("netSubRestarting");
    if (net.phase === "error") return net.error || L("netSubFail");
    if (net.checking) return L("netSubChecking");
    return net.health && net.health.ok ? L("netSubOk") : L("netSubFail");
  }

  function renderNet() {
    if (!netEl) return;
    const hh = net.health;
    const good = Boolean(hh && hh.ok) && net.phase === "diag";
    netEl.className = `agp-scope agp-net${isLight() ? " agp-light" : ""}`;
    netEl.setAttribute("aria-label", L("netTitle"));
    netEl.setAttribute("data-lang", state.lang);
    // 重绘前记下焦点所在的按钮，重绘后放回（键盘操作不丢位置）
    const active = /** @type {HTMLElement | null} */ (document.activeElement);
    const fkey = active && netEl.contains(active) ? (active.getAttribute("data-net") || (active.getAttribute("data-act") === "lang" ? "lang" : "")) : "";
    const head = h("header", { class: "agp-pop-h" },
      h("span", { class: `agp-pop-ic ${good || net.phase === "done" ? "agp-good" : "agp-bad"}`, "aria-hidden": "true" }, icon("shield", 16)),
      h("div", { class: "agp-pop-t" }, h("b", { text: L("netTitle") }), h("span", { class: "agp-pop-sub", role: "status", "aria-live": "polite", text: netSubtitle() })),
      langButton(),
      h("button", { type: "button", class: "agp-ib", "data-net": "close", "aria-label": L("close"), title: L("close") }, icon("close", 16)));
    const body = [];
    const fixView = ["fixing", "done", "error", "restarting"].includes(net.phase) || (net.phase === "nofix" && net.fix.length);
    if (fixView) {
      body.push(h("ol", { class: "agp-net-steps", "aria-label": L("netAuto") },
        net.fix.map((f) => netRow(L(`netFix_${f.k}`), f.s, f.detail || ""))));
      if (net.phase === "done") {
        const r = net.result;
        if (r && r.backupPath) body.push(h("p", { class: "agp-note", text: L("netBackup") }));
        body.push(h("p", { class: "agp-net-ask", text: L("netAskRestart", { app: netApp() }) }));
      }
      if (net.phase === "restarting") body.push(h("p", { class: "agp-net-ask", text: L("netRestartingHint", { app: netApp() }) }));
    } else if (hh) {
      body.push(h("ol", { class: "agp-net-steps", "aria-label": L("netTitle") },
        hh.steps.map((st) => netRow(L(`netStep_${st.key}`), st.status, netStepDetail(st), st.status === "fail" ? st.message : ""))));
    }
    if (net.phase === "nofix") body.push(h("p", { class: "agp-note", text: L("netFixNone") }));
    if (net.manual || net.phase === "nofix" || net.phase === "error") body.push(netManualView());

    const btn = (act, label, primary, disabled) => h("button", { type: "button", class: `agp-btn${primary ? " agp-primary" : ""}`, "data-net": act, disabled: Boolean(disabled), text: L(label) });
    let actions;
    if (net.phase === "fixing" || net.phase === "restarting") actions = [];
    else if (net.phase === "done") actions = net.result && net.result.restart === false ? [btn("close", "close", true)] : [btn("later", "netRestartLater"), btn("restart", "netRestartNow", true)];
    else if (net.phase === "nofix" || net.phase === "error") actions = [btn("recheck", "netRecheck", false, net.checking), btn("later", "netLater")];
    else if (good) actions = [btn("close", "close", true)];
    else actions = [
      btn("manual", "netManual"),
      btn("later", "netLater"),
      hh && hh.fixable ? btn("auto", "netAuto", true, net.checking) : btn("recheck", "netRecheck", true, net.checking),
    ];
    const foot = actions.length ? h("footer", { class: "agp-pop-f agp-net-f" }, actions) : null;
    const prevBody = netEl.querySelector(".agp-net-b");
    const scrollTop = prevBody ? prevBody.scrollTop : 0;
    netEl.replaceChildren(...[head, h("div", { class: "agp-net-b" }, body), foot].filter(Boolean));
    const nb = netEl.querySelector(".agp-net-b");
    if (nb) nb.scrollTop = scrollTop;
    const manualBtn = netEl.querySelector('[data-net="manual"]');
    if (manualBtn) manualBtn.setAttribute("aria-pressed", net.manual ? "true" : "false");
    if (fkey) {
      const again = /** @type {HTMLElement | null} */ (netEl.querySelector(fkey === "lang" ? '[data-act="lang"]' : `[data-net="${CSS_ESCAPE(fkey)}"]`));
      // 原按钮在新状态下不存在（例如修复开始后）时，把焦点留在浮窗上
      (again && !again.hasAttribute("disabled") ? again : netEl).focus();
    }
  }

  /** 自动修复：生成方案（宿主侧必要时扫描本机代理）→ 执行 → 验证；每步结果实时显示 */
  async function runNetFix() {
    if (net.busy) return;
    net.busy = true;
    net.phase = "fixing";
    net.error = "";
    net.fix = [{ k: "plan", s: "run" }];
    renderNet();
    const done = (phase) => { net.phase = phase; net.busy = false; renderNet(); };
    const pj = await netFetch("/v1/net-repair", { action: "plan", lang: state.lang }, 60000);
    if (state.destroyed) return;
    const plan = pj && pj.plan;
    if (!plan) { net.fix[0] = { k: "plan", s: "fail", detail: bridgeDownText() }; net.error = L("netFixFailed", { reason: bridgeDownText() }); done("error"); return; }
    net.plan = plan;
    if (plan.health) net.health = plan.health;
    if (!plan.proposal) {
      // 重新检测后已经正常：直接回到诊断视图（显示全绿）
      if (plan.health && plan.health.ok) { net.fix = []; done("diag"); return; }
      net.fix[0] = { k: "plan", s: "fail", detail: L("netFixNone") };
      done("nofix");
      return;
    }
    net.fix[0] = { k: "plan", s: "ok", detail: netProposalText(plan.proposal) };
    if (plan.proposal.kind === "restart") { net.result = { ok: true, restart: true }; done("done"); return; }
    const k = plan.proposal.kind === "dll" ? "dll" : "write";
    net.fix.push({ k, s: "run" });
    renderNet();
    const aj = await netFetch("/v1/net-repair", { action: "apply", id: plan.id, lang: state.lang }, 30000);
    if (state.destroyed) return;
    const r = aj && aj.result;
    if (!r || !r.ok) {
      const reason = r && r.reason ? r.reason : bridgeDownText();
      net.fix[1] = { k, s: "fail", detail: r && r.reason === "expired" ? L("netExpired") : reason };
      net.error = r && r.reason === "expired" ? L("netExpired") : L("netFixFailed", { reason });
      done("error");
      return;
    }
    net.fix[1] = { k, s: "ok", detail: k === "write" && r.proxy ? `${r.proxy.host}:${r.proxy.port} · ${netType(r.proxy.type)}` : "" };
    if (r.verify) net.fix.push({ k: "verify", s: r.verify.ok ? "ok" : "warn", detail: r.verify.ok ? L("net_tunnelOk", { ms: r.verify.latencyMs }) : r.verify.message });
    net.result = r;
    net.streak = 0;
    done("done");
  }

  async function runNetRestart() {
    if (net.busy) return;
    net.busy = true;
    net.phase = "restarting";
    renderNet();
    const j = await netFetch("/v1/net-repair", { action: "restart" }, 20000);
    if (state.destroyed) return;
    const r = j && j.result;
    net.busy = false;
    if (!r || !r.ok) {
      net.error = L("netRestartFailed", { reason: (r && r.reason) || bridgeDownText() });
      net.phase = "error";
    }
    renderNet();
  }

  async function netCopy(key) {
    const hh = net.health;
    const p = net.plan && net.plan.proposal && net.plan.proposal.kind === "proxy" ? net.plan.proposal.proxy
      : hh && hh.issue === "protocolMismatch" && hh.proxy && hh.altType ? { ...hh.proxy, type: hh.altType } : null;
    const text = key === "path" ? (hh && hh.configPath) || "" : p ? JSON.stringify({ proxy: { host: p.host, port: p.port, type: p.type } }, null, 2) : "";
    if (!text) return;
    try { await navigator.clipboard.writeText(text); } catch {
      // 剪贴板接口不可用（非安全上下文等）：退回 execCommand
      const ta = h("textarea", { style: { position: "fixed", opacity: "0" } });
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch { /* 忽略 */ }
      ta.remove();
    }
    net.copied = key;
    renderNet();
    later(() => { if (net.copied === key) { net.copied = ""; renderNet(); } }, 1800);
  }

  /** 中 → 英 → 俄循环（摘要弹层与本浮窗共用）。客户端写入桌面设置 clientUiLang（重启后保留）；IDE 聊天页只钉住本页（仅存内存） */
  function cycleLang() {
    state.lang = LANG_ORDER[(Math.max(0, LANG_ORDER.indexOf(state.lang)) + 1) % LANG_ORDER.length];
    if (state.client) { state.config.clientUiLang = state.lang; saveConfig("clientUiLang"); }
    else state.langPinned = true;
  }

  function onNetClick(e) {
    const b = e.target && e.target.closest ? e.target.closest("button") : null;
    if (!b || !netEl || !netEl.contains(b) || b.disabled) return;
    // 头部语言按钮沿用摘要弹层的处理：切换后整页文案一起更新
    if (b.getAttribute("data-act") === "lang") { cycleLang(); renderNet(); renderAll(); return; }
    const act = b.getAttribute("data-net");
    if (act === "close" || act === "later") closeNet(true);
    else if (act === "manual") { net.manual = !net.manual; renderNet(); }
    else if (act === "auto") void runNetFix();
    else if (act === "restart") void runNetRestart();
    else if (act === "recheck") { net.phase = "diag"; net.fix = []; net.error = ""; void checkNet(true); }
    else if (act === "copy") void netCopy(b.getAttribute("data-key") || "");
    else if (act === "openProxy") {
      if (state.client) openNavView("open_agy_proxy");
      else void sendAction("openProxy");
    }
  }

  let scanQueued = false;
  function queueScan() {
    if (scanQueued || state.destroyed) return;
    scanQueued = true;
    later(scan, 120);
  }

  function later(fn, ms) {
    const id = window.setTimeout(() => {
      state.timers = state.timers.filter((x) => x !== id);
      if (!state.destroyed) fn();
    }, ms);
    state.timers.push(id);
  }

  // 宿主是单页应用：切换会话、New Chat、开始/结束生成都会改 DOM，合并成一次扫描
  const mutObs = new MutationObserver((records) => {
    for (const r of records) {
      const t = r.target;
      const el = t instanceof Element ? t : t.parentElement;
      if (el && (el.closest(".agp-slot,.agp-active") || el.closest(".agp-acc") || (accountPop && accountPop.contains(el)) || (popEl && popEl.contains(el)) || (railEl && railEl.contains(el)) || (glowEl && glowEl.contains(el)) || (netEl && netEl.contains(el)))) continue;
      queueScan();
      return;
    }
  });

  // ============================================================
  // 轮询（只在页面可见时进行）与生命周期
  // ============================================================

  let ticks = 0;
  /** 额度为空期间已发起的请求次数（含常规轮询），达到 QUOTA_FAST_RETRIES 后停止 10 秒快速重试 */
  let quotaRetries = 0;
  function tick() {
    if (state.destroyed || document.visibilityState !== "visible") return;
    ticks += 1;
    const sec = ticks * (SCAN_MS / 1000);
    if (sec % 15 === 0) publishDirectCalls();
    if (sec % 10 === 0) void loadActivity();
    // 吐字速度明细侧栏展开期间：每 10 秒刷新逐轮数据（只在展开时读，平时不增加轮询负担）
    if (sec % 10 === 0 && state.open && state.open.speedOpen && state.open.pane.id) void loadSpeedTurns(state.open.pane.id);
    if (sec % (SESSION_POLL_MS / 1000) === 0) {
      const ids = new Set(Array.from(state.panes.values()).map((p) => p.id).filter(Boolean));
      for (const id of ids) loadSession(id).then(renderAll);
    }
    // 设置每 5 秒回读一次，别处（监控页、另一窗口）的修改很快热更新到本页；本页有未写入的修改时 applyConfig 会跳过
    if (sec % (CONFIG_POLL_MS / 1000) === 0) loadConfig().then(renderAll);
    if (sec % (TODAY_POLL_MS / 1000) === 0) {
      loadToday().then(renderAll);
      // 语义优化用量：摘要位的今日 / 本会话合计按口径 A 并入内置模型的消耗，与今日用量同频刷新；不再显示的会话缓存顺手清掉
      const keys = new Set(["-", ...Array.from(state.panes.values()).map((p) => (paneIsNew(p) ? "-" : p.id || "-"))]);
      for (const k of Array.from(state.optUsage.keys())) if (!keys.has(k)) state.optUsage.delete(k);
      for (const k of keys) void loadOptUsage(k === "-" ? "" : k).then((changed) => { if (changed) renderAll(); });
      // 区间用量只在面板打开时刷新，避免没人看时反复扫会话库
      if (state.open) loadPeriods().then(renderAll);
    }
    // 宿主刚启动时额度接口可能还没就绪：拿到第一份数据之前每 10 秒重试，最多 QUOTA_FAST_RETRIES 次，之后退回 60 秒常规轮询
    // （每次都要遍历宿主 React 树并请求一次云端额度，取不到时不能无限快速重试）
    const quotaDue = sec % (QUOTA_POLL_MS / 1000) === 0;
    const quotaFast = state.quota.length === 0 && sec % 10 === 0 && quotaRetries < QUOTA_FAST_RETRIES;
    if (quotaDue || quotaFast) {
      if (state.quota.length === 0) quotaRetries += 1;
      // 账号与额度同频刷新：先取账号，随后的额度观测会把账号一起带上
      loadAccount().then(() => loadQuota()).then(renderAll);
    }
    // 客户端侧卡：展开或正在运行时定期取进度与子智能体（其余时候不读会话库）
    if (state.client && sec % (RAIL_POLL_MS / 1000) === 0) {
      const rp = railPane();
      // 子智能体状态直接读宿主状态仓库（只读元数据，开销很小），不管侧卡是否展开都刷新，后台子智能体运行时右缘光效也能亮
      if (rp && state.config.enabled) refreshLocal(rp);
      if (rp?.id && state.config.enabled && (state.rail.open || railLive(rp))) loadRail(rp).then(renderAll);
      const so = state.open?.subOpen;
      if (so && rp && state.open.pane === rp) void loadKidMetrics([so], rp, true).then(renderAll);
    }
    if (state.open) positionPop();
    // 联网自检：到点检查（首查在加载 12 秒后；异常时 20 秒后复查）
    if (Date.now() >= net.nextAt) void checkNet(false);
    scan();
  }

  function onVisible() {
    // 重新可见：额度仍为空时重新给一轮快速重试
    if (document.visibilityState === "visible") { quotaRetries = 0; state.accountTriedAt = 0; loadAccount().then(() => loadQuota()).then(renderAll); loadToday().then(renderAll); if (state.open) loadPeriods().then(renderAll); queueScan(); }
    else if (state.client) {
      syncActivityList(null);
      if (state.open) clearMcp(state.open);
      resetRail();
      void publishObservation({ calls: null });
    }
  }

  const onResize = () => { for (const p of state.panes.values()) p.needFit = true; queueScan(); };

  function setBridges(list) {
    const candidates = (Array.isArray(list) ? list : [])
      .filter((b) => state.client ? b?.kind === "desktop" : b?.kind !== "desktop")
      .filter((b) => b && Number.isInteger(b.port) && b.port > 0 && b.port < 65536 && typeof b.token === "string" && /^[0-9a-f]{16,128}$/.test(b.token))
      .map((b) => ({ port: b.port, token: b.token, pid: Number(b.pid) || 0 }));
    // 多个桌面服务无法归属到这个窗口；配置、取数、写入、活动发布一起关闭，不选第一个。
    const ambiguous = state.client && candidates.length > 1;
    const clean = ambiguous ? [] : candidates;
    const sameScope = state.bridgeAmbiguous === ambiguous;
    state.bridgeAmbiguous = ambiguous;
    if (sameScope && clean.length === state.bridges.length && clean.every((b, i) => b.port === state.bridges[i].port && b.token === state.bridges[i].token)) {
      if (!clean.length) state.bridgeDown = true;
      return;
    }
    state.bridgeDown = clean.length === 0;
    if (state.open) { state.open.activity = null; state.open.direct = null; /* 同步清空 MCP 调用详情，避免上一会话的参数与返回值残留 */ clearMcp(state.open); state.open.subOpen = ""; state.open.breakdown = undefined; state.open.kids = []; state.open.breakdownKey = ""; state.open.activityReadKey = ""; }
    activitySeq++; breakdownSeq++;
    if (state.client) {
      resetAccountVault();
      state.rail.v1 = false; resetRail();
      // 解绑作废待写、过期响应和按旧价格计算的缓存。页面本身读取的账户额度不属于桥，保留。
      clearTimeout(saveTimer); saveRevision++; dirtyKeys.clear(); state.pendingSave = false;
      state.configLoaded = false; state.config = Core.sanitizeConfig({}); confirmedConfig = Core.sanitizeConfig({});
      state.sessions.clear(); inflight.clear(); state.rail.progress.clear(); state.rail.calls.clear(); state.today = null; state.todayAt = 0;
      state.periods = null; state.periodsAt = 0; state.periodsFailed = false;
      state.note = clean.length ? "" : bridgeDownText();
      if (state.open) state.open.editing = false;
      // 断桥会恢复默认布局；即使没有后续配置响应，也要让仍可用的额度入口及时回位。
      if (state.panes.size) queueScan();
    }
    state.bridges = clean;
    state.bridgeIdx = 0;
    if (!clean.length) { renderAll(); return; }
    loadConfig().then(renderAll);
    loadToday().then(renderAll);
    if (state.open) loadPeriods().then(renderAll);
    void loadActivity();
    for (const p of state.panes.values()) if (p.id) loadSession(p.id).then(renderAll);
  }

  function destroy() {
    state.destroyed = true;
    resetAccountVault();
    clearTimeout(saveTimer);
    mutObs.disconnect();
    resizeObs.disconnect();
    state.timers.forEach((id) => clearTimeout(id));
    clearInterval(tickTimer);
    document.removeEventListener("pointerdown", onDocPointerDown, true);
    document.removeEventListener("keydown", onDocKeyDown, true);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("resize", onResize);
    if (state.client) { destroyActivityList(); destroyActivityNav(); resetRail(); }
    if (popEl) popEl.remove();
    if (railEl) railEl.remove();
    if (glowEl) glowEl.remove();
    if (navEl) navEl.remove();
    if (accountPop) accountPop.remove();
    accountAnchor?.removeAttribute("data-agp-native-settings");
    accountRow?.remove();
    if (netEl) netEl.remove();
    for (const pane of state.panes.values()) { pane.titleSlot.remove(); pane.usageSlot.remove(); pane.railSlot.remove(); }
    state.panes.clear();
    const st = document.getElementById("agp-summary-style");
    if (st) st.remove();
  }

  window.__agpSummary = Object.freeze({
    version: VERSION,
    setBridges,
    destroy,
    /** 可公开反馈的布局快照：只含计数、布尔值和落点枚举，不读取会话标识或页面文本。 */
    layout: () => ({
      bridges: state.bridges.length, bridgeDown: state.bridgeDown, bridgeAmbiguous: state.bridgeAmbiguous,
      configLoaded: state.configLoaded, enabled: state.config.enabled,
      panes: Array.from(state.panes.values()).map((p) => ({
        toolbar: Boolean(p.toolbar?.isConnected), footer: Boolean(p.footer?.isConnected),
        title: slotHome(p, p.titleSlot), usage: slotHome(p, p.usageSlot),
      })),
    }),
    /** 验收与排障用：只返回窗格状态和适配结果，不含令牌 */
    debug: () => ({
      panes: Array.from(state.panes.values()).map((p) => ({
        id: p.id, running: p.running, model: paneModelLabel(p),
        title: { hidden: p.titleSlot.hidden, fit: p.titleSlot.dataset.fit || "", width: Math.round(widthOf(p.titleSlot)), text: p.titleSlot.textContent },
        usage: { hidden: p.usageSlot.hidden, fit: p.usageSlot.dataset.fit || "", width: Math.round(widthOf(p.usageSlot)), text: p.usageSlot.textContent },
        hasData: Boolean(p.id && state.sessions.has(p.id)),
      })),
      bridges: state.bridges.length, bridgeDown: state.bridgeDown, bridgeAmbiguous: state.bridgeAmbiguous, quotaGroups: state.quota.map((g) => g.id),
      today: state.today ? state.today.totals : null, config: { style: state.config.style, unit: state.config.unit, clientTitleFloat: state.config.clientTitleFloat, clientUsageFloat: state.config.clientUsageFloat, clientAutoSide: state.config.clientAutoSide, clientRailPinned: state.config.clientRailPinned },
      client: state.client, placement: { title: placementOf("title"), usage: placementOf("usage") }, dockClosed: state.dockClosed,
      rail: { open: state.rail.open, live: railLive(railPane()), shown: Boolean(railEl && !railEl.hidden), glow: Boolean(glowEl && glowEl.classList.contains("agp-on")), local: state.rail.local ? { n: state.rail.local.rows.length, active: state.rail.local.active, states: state.rail.local.rows.map((x) => [String(x.id).slice(0, 8), x.status, x.raw, x.stepCount]) } : null },
      open: state.open ? { kind: state.open.kind, editing: state.open.editing } : null,
      net: { shown: Boolean(netEl), phase: net.phase, streak: net.streak, issue: net.health ? net.health.issue : null, ok: net.health ? net.health.ok : null },
    }),
  });

  setBridges(bridgesFromLoader);
  document.addEventListener("pointerdown", onDocPointerDown, true);
  document.addEventListener("keydown", onDocKeyDown, true);
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("resize", onResize);
  mutObs.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-label", "data-testid", "data-pane-id", "data-pane-unfocused", "data-cascade-id", "data-overview-gutter-reserve"] });
  const tickTimer = window.setInterval(tick, SCAN_MS);
  scan();
  publishDirectCalls();
  loadAccount().then(() => loadQuota()).then(renderAll);
})();
