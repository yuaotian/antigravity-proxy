/*
 * 提示词语义优化 · 聊天页注入脚本（IDE 聊天页与桌面客户端主界面共用）。
 *
 * 加载方式：version.dll 的主进程钩子在会话摘要脚本之前注入本文件（可选第三个脚本），并下发
 *   window.__AGP_OPT_HOST = { kind: "ide" | "client" } 与 window.__AGP_OPT_BRIDGES = [{ port, token, pid }]；
 *   页面启动时读取后立即删除这两个全局变量。同版本重复注入只更新数据桥，版本变化才替换旧实例。
 * 职责：
 * - 在输入框工具栏的模型按钮旁放一个优化图标：单击按默认模式优化，箭头 / 右键弹出菜单（普通 / 深层 / 设置）；
 * - 设置弹层：模型来源（内置 / 自定义）、模型与思考等级、接口地址 / Key / 协议 / 自适应探测 / 拉取与测试模型、代理与代理测试、默认模式、轮数、动画；
 * - 优化过程：输入框上方的步骤浮条 + 与步骤绑定的进度动画（环形描边 / 分段步进 / 水位填充；完成部分定格，只有当前段在推进）；
 * - 完成后用编辑器自身的输入事件替换内容（进入 Lexical 撤销栈），5 秒内可点红色“撤销”或按 Ctrl+Z 还原。
 * 约束：只用 DOM API 构建界面（不使用 innerHTML）；API Key 与语言服务器令牌只在宿主进程，页面只拿到打码后的配置。
 */
(function () {
  "use strict";

  // 版本 1：首个版本
  const VERSION = "1";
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
      iconTitle: "语义优化：{mode}（右键或点箭头选择模式）", iconBusy: "正在优化，点击取消（Esc）",
      modeNormal: "普通优化", modeDeep: "深层优化", menuSettings: "优化设置…", deepRounds: "最多 {n} 轮检索", isDefault: "默认",
      "step.project": "确认项目路径", "step.connect": "连接模型", "step.tree": "获取项目结构", "step.keywords": "提取专属关键字",
      "step.search": "检索上下文 · 第 {r}/{n} 轮", "step.thinking": "正在思考", "step.generating": "正在生成", "step.optimize": "正在优化",
      short_connect: "连接", short_tree: "结构", short_keywords: "关键字", short_search: "检索", short_thinking: "思考", short_optimize: "优化",
      infoFiles: "{n} 个源码文件", infoHits: "命中 {n} 处", cancelHint: "Esc 取消",
      undoDone: "已优化", undoBtn: "撤销", undoHint: "或按 Ctrl+Z", undone: "已恢复原文", cancelled: "已取消优化",
      emptyInput: "请先在输入框写下需求", changed: "输入框内容已变化，未替换优化结果", copy: "复制结果", copied: "已复制到剪贴板",
      richWarn: "输入框里有 @ 引用等特殊内容，替换后会变成纯文本", replace: "仍然替换", discard: "放弃",
      writeFail: "无法写入输入框，结果已复制到剪贴板", failed: "优化失败：{msg}", openSettings: "设置",
      title: "提示词优化设置", source: "模型来源", srcBuiltin: "Antigravity 内置", srcCustom: "自定义接口",
      model: "模型", level: "思考等级", quota: "剩余额度 {p}%", test: "测试模型", testing: "测试中…", testOk: "可用 · {ms} ms · 回复「{r}」",
      url: "接口地址", urlPh: "https://api.example.com/v1", key: "API Key", keyPh: "sk-…", keySaved: "已保存 {hint}，留空不修改", clearKey: "清除",
      protocol: "协议", pAuto: "自适应（探测并选最低延迟）", pChat: "Chat Completions", pAnthropic: "Anthropic Messages", pResponses: "Responses",
      probe: "探测协议", probing: "探测中…", probeBest: "最佳：{p} · {ms} ms", resolved: "当前使用：{p} · {ms} ms", modelName: "模型名",
      fetchModels: "拉取模型", fetching: "拉取中…", modelsN: "共 {n} 个模型", thinkingModel: "思考模型", thAuto: "自动识别", thOn: "是", thOff: "否",
      timeout: "超时（秒）", proxy: "代理", pxFollow: "跟随代理配置（config.json）", pxCustom: "自定义代理", pxDirect: "直连", pxPh: "socks5://127.0.0.1:7890",
      pxTest: "测试代理", pxOk: "代理可用 · {ms} ms", optSection: "优化", defMode: "默认模式", rounds: "深层最大轮数", anim: "进度动画",
      aAuto: "自动（普通 = 环形，深层 = 步进）", aRing: "环形进度描边", aSteps: "分段步进条", aFill: "水位填充",
      privacy: "优化时会把输入内容与项目目录结构（深层模式还包括检索到的代码片段）发送给所选模型；内置模型会消耗 Antigravity 额度。",
      saved: "已保存", close: "关闭", loading: "加载中…", noModels: "没有可用的模型",
      "err.noInput": "输入框为空", "err.noProject": "当前对话不在任何项目中，无法优化（请在项目里打开对话）",
      "err.noHub": "找不到本机 Antigravity 语言服务器，请确认客户端或 IDE 正在运行", "err.notConfigured": "模型未配置完整，请在优化设置中填写",
      "err.modelMissing": "所选模型不存在或已下线，请在优化设置中重新选择", "err.modelDisabled": "所选模型当前不可用，请换一个模型",
      "err.auth": "API Key 无效或没有权限", "err.notFound": "接口地址或模型不存在（404）", "err.rateLimited": "请求过于频繁或额度不足（429）",
      "err.http": "接口返回错误", "err.network": "网络连接失败", "err.timeout": "请求超时", "err.badUrl": "接口地址格式不正确",
      "err.emptyResult": "模型没有返回内容", "err.lsUnsupported": "当前 Antigravity 版本不支持内置模型调用，请改用自定义接口",
      "err.lsError": "内置模型调用失败", "err.disabled": "提示词优化已关闭", "err.inputTooLong": "输入内容过长（超过 32000 字）",
      "err.busy": "已有优化正在进行", "err.badConfig": "设置值不合法", "err.noModel": "请先填写模型名", "err.noProxy": "没有可用的代理配置",
      "err.noBridge": "插件数据桥未连接（请确认 Antigravity Proxy 插件已启用）", "err.internal": "内部错误", "err.default": "未知错误",
    },
    en: {
      iconTitle: "Optimize prompt: {mode} (right-click or arrow to choose)", iconBusy: "Optimizing — click to cancel (Esc)",
      modeNormal: "Quick optimize", modeDeep: "Deep optimize", menuSettings: "Optimizer settings…", deepRounds: "Up to {n} search rounds", isDefault: "default",
      "step.project": "Locating project", "step.connect": "Connecting to model", "step.tree": "Reading project structure", "step.keywords": "Extracting keywords",
      "step.search": "Searching context · round {r}/{n}", "step.thinking": "Thinking", "step.generating": "Generating", "step.optimize": "Applying",
      short_connect: "Connect", short_tree: "Tree", short_keywords: "Keywords", short_search: "Search", short_thinking: "Think", short_optimize: "Apply",
      infoFiles: "{n} source files", infoHits: "{n} hits", cancelHint: "Esc to cancel",
      undoDone: "Optimized", undoBtn: "Undo", undoHint: "or press Ctrl+Z", undone: "Original restored", cancelled: "Optimization cancelled",
      emptyInput: "Type your request in the input box first", changed: "The input changed meanwhile; the result was not applied", copy: "Copy result", copied: "Copied to clipboard",
      richWarn: "The input contains @ mentions or other rich content; replacing turns it into plain text", replace: "Replace anyway", discard: "Discard",
      writeFail: "Could not write into the input box; the result was copied to the clipboard", failed: "Optimization failed: {msg}", openSettings: "Settings",
      title: "Prompt optimizer settings", source: "Model source", srcBuiltin: "Antigravity built-in", srcCustom: "Custom API",
      model: "Model", level: "Thinking level", quota: "{p}% quota left", test: "Test model", testing: "Testing…", testOk: "OK · {ms} ms · replied “{r}”",
      url: "API base URL", urlPh: "https://api.example.com/v1", key: "API key", keyPh: "sk-…", keySaved: "Saved {hint}; leave empty to keep", clearKey: "Clear",
      protocol: "Protocol", pAuto: "Adaptive (probe and pick the fastest)", pChat: "Chat Completions", pAnthropic: "Anthropic Messages", pResponses: "Responses",
      probe: "Probe", probing: "Probing…", probeBest: "Best: {p} · {ms} ms", resolved: "In use: {p} · {ms} ms", modelName: "Model name",
      fetchModels: "Fetch models", fetching: "Fetching…", modelsN: "{n} models", thinkingModel: "Thinking model", thAuto: "Auto-detect", thOn: "Yes", thOff: "No",
      timeout: "Timeout (s)", proxy: "Proxy", pxFollow: "Follow proxy config (config.json)", pxCustom: "Custom proxy", pxDirect: "Direct", pxPh: "socks5://127.0.0.1:7890",
      pxTest: "Test proxy", pxOk: "Proxy OK · {ms} ms", optSection: "Optimization", defMode: "Default mode", rounds: "Max deep rounds", anim: "Progress animation",
      aAuto: "Auto (quick = ring, deep = steps)", aRing: "Progress ring", aSteps: "Step bar", aFill: "Fill level",
      privacy: "Optimizing sends the input text and the project tree (plus matched code snippets in deep mode) to the selected model; built-in models use your Antigravity quota.",
      saved: "Saved", close: "Close", loading: "Loading…", noModels: "No models available",
      "err.noInput": "The input box is empty", "err.noProject": "This conversation is not in a project, so it cannot be optimized",
      "err.noHub": "Cannot find the local Antigravity language server; make sure the app or IDE is running", "err.notConfigured": "The model is not fully configured; open the optimizer settings",
      "err.modelMissing": "The selected model no longer exists; choose another one in the settings", "err.modelDisabled": "The selected model is currently unavailable",
      "err.auth": "Invalid API key or no permission", "err.notFound": "API URL or model not found (404)", "err.rateLimited": "Rate limited or out of quota (429)",
      "err.http": "The API returned an error", "err.network": "Network error", "err.timeout": "Request timed out", "err.badUrl": "Invalid API URL",
      "err.emptyResult": "The model returned nothing", "err.lsUnsupported": "This Antigravity version does not support built-in model calls; use a custom API",
      "err.lsError": "Built-in model call failed", "err.disabled": "The prompt optimizer is turned off", "err.inputTooLong": "The input is too long (over 32000 characters)",
      "err.busy": "Another optimization is running", "err.badConfig": "Invalid setting", "err.noModel": "Enter a model name first", "err.noProxy": "No proxy configured",
      "err.noBridge": "The plugin bridge is not connected (make sure the Antigravity Proxy plugin is enabled)", "err.internal": "Internal error", "err.default": "Unknown error",
    },
    ru: {
      iconTitle: "Оптимизировать запрос: {mode} (ПКМ или стрелка — выбор режима)", iconBusy: "Идёт оптимизация — нажмите для отмены (Esc)",
      modeNormal: "Быстрая оптимизация", modeDeep: "Глубокая оптимизация", menuSettings: "Настройки оптимизации…", deepRounds: "До {n} раундов поиска", isDefault: "по умолчанию",
      "step.project": "Определение проекта", "step.connect": "Подключение к модели", "step.tree": "Чтение структуры проекта", "step.keywords": "Извлечение ключевых слов",
      "step.search": "Поиск контекста · раунд {r}/{n}", "step.thinking": "Размышление", "step.generating": "Генерация", "step.optimize": "Применение",
      short_connect: "Связь", short_tree: "Дерево", short_keywords: "Слова", short_search: "Поиск", short_thinking: "Мысль", short_optimize: "Итог",
      infoFiles: "файлов: {n}", infoHits: "совпадений: {n}", cancelHint: "Esc — отмена",
      undoDone: "Оптимизировано", undoBtn: "Отменить", undoHint: "или Ctrl+Z", undone: "Исходный текст восстановлен", cancelled: "Оптимизация отменена",
      emptyInput: "Сначала введите запрос в поле ввода", changed: "Поле ввода изменилось — результат не применён", copy: "Копировать результат", copied: "Скопировано",
      richWarn: "В поле есть @-упоминания или другое форматирование; после замены останется только текст", replace: "Всё равно заменить", discard: "Отказаться",
      writeFail: "Не удалось записать в поле ввода; результат скопирован в буфер обмена", failed: "Ошибка оптимизации: {msg}", openSettings: "Настройки",
      title: "Настройки оптимизации запросов", source: "Источник модели", srcBuiltin: "Встроенные Antigravity", srcCustom: "Свой API",
      model: "Модель", level: "Уровень размышления", quota: "Осталось квоты: {p}%", test: "Проверить модель", testing: "Проверка…", testOk: "Работает · {ms} мс · ответ «{r}»",
      url: "Адрес API", urlPh: "https://api.example.com/v1", key: "API-ключ", keyPh: "sk-…", keySaved: "Сохранён {hint}; оставьте пустым, чтобы не менять", clearKey: "Удалить",
      protocol: "Протокол", pAuto: "Адаптивный (проверить и выбрать быстрейший)", pChat: "Chat Completions", pAnthropic: "Anthropic Messages", pResponses: "Responses",
      probe: "Проверить протоколы", probing: "Проверка…", probeBest: "Лучший: {p} · {ms} мс", resolved: "Используется: {p} · {ms} мс", modelName: "Имя модели",
      fetchModels: "Получить модели", fetching: "Загрузка…", modelsN: "моделей: {n}", thinkingModel: "Модель с размышлением", thAuto: "Автоопределение", thOn: "Да", thOff: "Нет",
      timeout: "Тайм-аут (с)", proxy: "Прокси", pxFollow: "Как в настройках прокси (config.json)", pxCustom: "Свой прокси", pxDirect: "Напрямую", pxPh: "socks5://127.0.0.1:7890",
      pxTest: "Проверить прокси", pxOk: "Прокси работает · {ms} мс", optSection: "Оптимизация", defMode: "Режим по умолчанию", rounds: "Макс. раундов (глубокий)", anim: "Анимация прогресса",
      aAuto: "Авто (быстрый = кольцо, глубокий = шаги)", aRing: "Кольцо прогресса", aSteps: "Шкала шагов", aFill: "Заливка",
      privacy: "При оптимизации текст запроса и структура проекта (в глубоком режиме — и найденные фрагменты кода) отправляются выбранной модели; встроенные модели расходуют квоту Antigravity.",
      saved: "Сохранено", close: "Закрыть", loading: "Загрузка…", noModels: "Нет доступных моделей",
      "err.noInput": "Поле ввода пустое", "err.noProject": "Этот диалог не относится к проекту, оптимизация невозможна",
      "err.noHub": "Не найден локальный языковой сервер Antigravity; убедитесь, что приложение или IDE запущены", "err.notConfigured": "Модель настроена не полностью; откройте настройки",
      "err.modelMissing": "Выбранная модель больше недоступна; выберите другую", "err.modelDisabled": "Выбранная модель сейчас недоступна",
      "err.auth": "Неверный API-ключ или нет доступа", "err.notFound": "Адрес API или модель не найдены (404)", "err.rateLimited": "Слишком много запросов или закончилась квота (429)",
      "err.http": "API вернул ошибку", "err.network": "Ошибка сети", "err.timeout": "Превышено время ожидания", "err.badUrl": "Неверный адрес API",
      "err.emptyResult": "Модель ничего не вернула", "err.lsUnsupported": "Эта версия Antigravity не поддерживает вызов встроенных моделей; используйте свой API",
      "err.lsError": "Ошибка вызова встроенной модели", "err.disabled": "Оптимизация запросов выключена", "err.inputTooLong": "Слишком длинный текст (более 32000 символов)",
      "err.busy": "Уже выполняется другая оптимизация", "err.badConfig": "Недопустимое значение настройки", "err.noModel": "Сначала укажите имя модели", "err.noProxy": "Прокси не настроен",
      "err.noBridge": "Мост плагина не подключён (проверьте, что плагин Antigravity Proxy включён)", "err.internal": "Внутренняя ошибка", "err.default": "Неизвестная ошибка",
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
    /** @type {HTMLElement | null} 失败 / 提示浮条 */
    note: null,
    noteTimer: 0,
    raf: 0,
    destroyed: false,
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
.agp-opt-set{width:420px;padding:12px 14px 14px}
.agp-opt-set h3{margin:0 0 8px;font-size:13px;font-weight:600}
.agp-opt-set h4{margin:14px 0 6px;font-size:11px;font-weight:600;color:var(--o-fg3);text-transform:uppercase;letter-spacing:.04em}
.agp-opt-row{display:flex;align-items:center;gap:8px;margin:6px 0}
.agp-opt-row>label{flex:0 0 92px;color:var(--o-fg2)}
.agp-opt-row>.agp-opt-grow{flex:1 1 auto;min-width:0}
.agp-opt-in,.agp-opt-sel{width:100%;height:26px;padding:0 8px;border:1px solid var(--o-line);border-radius:6px;background:var(--o-tile);outline:none}
.agp-opt-in:focus,.agp-opt-sel:focus{border-color:var(--o-accent)}
.agp-opt-seg{display:inline-flex;padding:2px;border-radius:7px;background:var(--o-tile);border:1px solid var(--o-line)}
.agp-opt-seg button{appearance:none;border:0;border-radius:5px;padding:3px 10px;background:transparent;color:var(--o-fg2);cursor:pointer}
.agp-opt-seg button[aria-pressed="true"]{background:var(--o-hover);color:var(--o-fg);font-weight:600}
.agp-opt-act{appearance:none;flex:0 0 auto;height:26px;padding:0 10px;border:1px solid var(--o-line);border-radius:6px;background:var(--o-tile);cursor:pointer;white-space:nowrap}
.agp-opt-act:hover{background:var(--o-hover)}
.agp-opt-act:disabled{opacity:.55;cursor:default}
.agp-opt-res{margin:2px 0 4px 100px;font-size:11px;color:var(--o-fg2);word-break:break-word}
.agp-opt-res[data-tone="ok"]{color:var(--o-ok)}
.agp-opt-res[data-tone="err"]{color:var(--o-crit)}
.agp-opt-res ul{margin:2px 0 0;padding-left:14px}
.agp-opt-res li[data-best="1"]{font-weight:600;color:var(--o-ok)}
.agp-opt-note{margin-top:12px;padding:8px 10px;border-radius:6px;background:var(--o-tile);color:var(--o-fg3);font-size:11px}
.agp-opt-x{appearance:none;position:absolute;top:8px;right:8px;width:22px;height:22px;border:0;border-radius:5px;background:transparent;color:var(--o-fg3);cursor:pointer}
.agp-opt-x:hover{background:var(--o-hover);color:var(--o-fg)}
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
.agp-opt-strip{position:relative;height:32px;min-width:380px;margin:4px 14px 0}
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
.agp-opt-cap .agp-opt-time{color:var(--o-fg3);font-variant-numeric:tabular-nums}
.agp-opt-cap .agp-opt-link{appearance:none;border:0;padding:0 2px;background:transparent;color:var(--o-fg2);cursor:pointer;text-decoration:underline}
.agp-opt-cap .agp-opt-undo{appearance:none;border:0;padding:0 2px;background:transparent;color:var(--o-crit);font-weight:700;cursor:pointer;text-decoration:underline}
.agp-opt-cap[data-tone="err"]{border-color:color-mix(in srgb,var(--o-crit) 55%,transparent)}
.agp-opt-cap[data-tone="err"] .agp-opt-txt{color:var(--o-crit)}
.agp-opt-cap .agp-opt-count{position:absolute;left:8px;right:8px;bottom:2px;height:2px;border-radius:1px;background:var(--o-crit);transform-origin:left;transform:scaleX(1)}
.agp-opt-cap .agp-opt-count.agp-opt-go{transform:scaleX(0);transition:transform ${UNDO_MS}ms linear}
.agp-opt-spin{width:8px;height:8px;border-radius:50%;background:var(--o-accent);animation:agp-opt-blink 1.1s ease-in-out infinite}
.agp-opt-ovl.agp-opt-fade{opacity:0;transition:opacity .6s ease}
@media (prefers-reduced-motion: reduce){.agp-opt-water::after,.agp-opt-node[data-s="on"] .agp-opt-dot,.agp-opt-tick[data-s="on"],.agp-opt-spin{animation:none}.agp-opt-cap .agp-opt-count.agp-opt-go{transition:none}}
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
  // 等编辑器提交更新：只用定时器，不能用 requestAnimationFrame——窗口不在前台时 Chromium 会暂停 rAF，写回会一直挂起（真机实测）
  const nextFrame = () => new Promise((r) => setTimeout(r, 60));

  /** 选中编辑器全部内容 @param {HTMLElement} editor */
  function selectAll(editor) {
    editor.focus({ preventScroll: true });
    const sel = window.getSelection();
    if (!sel) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
    return true;
  }

  /**
   * 写入输入框：只走编辑器自身的输入事件，让 Lexical 更新状态并记入撤销栈；每种方式写完都核对文本，失败再换下一种。
   * 1) beforeinput + dataTransfer：Lexical 按行拆成段落（insertRawText），未处理时没有任何副作用；
   * 2) execCommand("insertText")：浏览器原生输入；
   * 3) 粘贴事件：最后手段（宿主可能对长文本粘贴有特殊处理）。
   * @param {HTMLElement} editor @param {string} text @returns {Promise<string>} 成功的方式，失败返回空串
   */
  async function writeEditorText(editor, text) {
    const ok = () => normText(readEditorText(editor)) === normText(text);
    const tries = [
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
    for (const [name, fn] of tries) {
      if (!selectAll(editor)) return "";
      try { /** @type {() => void} */ (fn)(); } catch { /* 换下一种 */ }
      await nextFrame();
      if (ok()) return /** @type {string} */ (name);
    }
    return "";
  }

  /** 撤销：先让编辑器执行自己的撤销（Ctrl+Z），文本没回到原文再直接写回原文 @param {HTMLElement} editor @param {string} original */
  async function undoEditor(editor, original) {
    editor.focus({ preventScroll: true });
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "z", code: "KeyZ", keyCode: 90, ctrlKey: true, bubbles: true, cancelable: true }));
    await nextFrame();
    if (normText(readEditorText(editor)) === normText(original)) return true;
    return Boolean(await writeEditorText(editor, original));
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
    const title = busy ? T("iconBusy") : T("iconTitle", { mode: modeName(defaultMode()) });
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
      h("button", { class: "agp-opt-mi", type: "button", role: "menuitem", onclick: () => { closeMenu(); openSettings(pane); } }, h("span", { class: "agp-opt-ck" }), T("menuSettings")));
    document.body.append(menu);
    placeAbove(menu, pane.slot, 240);
    state.menu = menu;
    pane.slot.querySelector(".agp-opt-caret")?.setAttribute("aria-expanded", "true");
    /** @type {HTMLElement | null} */ (menu.querySelector("button"))?.focus();
  }

  // ============================================================
  // 设置弹层
  // ============================================================

  function closeSettings() {
    if (!state.settings) return;
    state.settings.el.remove();
    if (state.settings.ac) state.settings.ac.abort();
    state.settings = null;
  }

  /** @param {{ footer: Element, slot: HTMLElement }} pane */
  function openSettings(pane) {
    closeSettings();
    const el = h("div", { class: `agp-opt-scope agp-opt-pop agp-opt-set${isLight() ? " agp-opt-light" : ""}`, role: "dialog", "aria-label": T("title") });
    state.settings = { el, pane, ac: new AbortController(), builtin: null, customModels: null, results: {} };
    document.body.append(el);
    placeAbove(el, pane.slot, 420);
    renderSettings();
    void (async () => {
      await loadConfig();
      if (state.settings && state.config && state.config.source === "builtin") await loadBuiltinModels();
      renderSettings();
    })();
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

  /** 设置项变更：立即保存，失败时在结果行提示 @param {any} patch @param {string} [resKey] */
  async function savePatch(patch, resKey) {
    const s = state.settings;
    try {
      await saveConfig(patch);
      if (s && resKey) s.results[resKey] = { tone: "ok", text: T("saved") };
    } catch (e) {
      if (s) s.results[resKey || "save"] = { tone: "err", text: `${errText(/** @type {any} */ (e).code)}${/** @type {any} */ (e).detail ? `（${/** @type {any} */ (e).detail}）` : ""}` };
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
      s.results[key] = { tone: "err", text: `${errText(err.code)}${err.detail ? `：${err.detail}` : ""}` };
    } finally {
      if (state.settings === s) { s.busy = ""; renderSettings(); }
    }
  }

  const protoName = (p) => ({ chat: T("pChat"), anthropic: T("pAnthropic"), responses: T("pResponses"), builtin: T("srcBuiltin") }[p] || p);

  function renderSettings() {
    const s = state.settings;
    if (!s) return;
    const cfg = state.config;
    const el = s.el;
    // 重绘会重建所有控件：记住正在编辑的输入框（含尚未提交的文字），重绘后放回去
    const active = /** @type {any} */ (document.activeElement && el.contains(document.activeElement) ? document.activeElement : null);
    const focusedId = active ? active.id : "";
    const pendingValue = active && active.tagName === "INPUT" ? active.value : null;
    el.replaceChildren();
    // 追加时跳过空值：Element.append(null) 会插入文字 “null”（真机实测）
    const add = (/** @type {any[]} */ ...nodes) => el.append(...nodes.filter((n) => n !== null && n !== undefined && n !== false));
    add(h("button", { class: "agp-opt-x", type: "button", title: T("close"), "aria-label": T("close"), onclick: closeSettings }, "✕"), h("h3", { text: T("title") }));
    if (!cfg) { add(h("div", { class: "agp-opt-res", text: T("loading") })); return; }
    const res = (key) => {
      const r = s.results[key];
      return r ? h("div", { class: "agp-opt-res", "data-tone": r.tone }, r.text) : null;
    };
    const row = (label, ...ctrl) => h("div", { class: "agp-opt-row" }, h("label", { text: label }), ...ctrl);
    const select = (id, value, options, onchange) => h("select", { id, class: "agp-opt-sel agp-opt-grow", onchange: (e) => onchange(e.target.value) },
      ...options.map(([v, t]) => { const o = h("option", { value: v, text: t }); if (v === value) o.setAttribute("selected", ""); return o; }));
    const btn = (key, text, busyText, fn) => h("button", { class: "agp-opt-act", type: "button", disabled: Boolean(s.busy), onclick: () => void action(key, fn) }, s.busy === key ? busyText : text);

    // 模型来源
    const seg = h("div", { class: "agp-opt-seg", role: "group" },
      ...[["builtin", T("srcBuiltin")], ["custom", T("srcCustom")]].map(([v, t]) => h("button", {
        type: "button", "aria-pressed": cfg.source === v ? "true" : "false",
        onclick: async () => { if (cfg.source === v) return; await savePatch({ source: v }); if (v === "builtin" && !s.builtin) { await loadBuiltinModels(); renderSettings(); } },
      }, t)));
    add(row(T("source"), seg));

    if (cfg.source === "builtin") {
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
          add(row(T("level"), select("agp-opt-bl", lv ? lv.modelId : "", g.levels.map((l) => [l.modelId, `${l.label || l.id}${l.disabled ? " ✕" : ""}`]), (v) => void savePatch({ builtin: { modelId: v } }))));
        }
        if (lv && typeof lv.remaining === "number") add(h("div", { class: "agp-opt-res", text: T("quota", { p: Math.round(lv.remaining * 100) }) }));
      }
    } else {
      const c = cfg.custom;
      const input = (id, value, ph, onchange, type) => h("input", { id, class: "agp-opt-in agp-opt-grow", type: type || "text", value, placeholder: ph, spellcheck: "false", autocomplete: "off", onchange: (e) => onchange(e.target.value) });
      add(row(T("url"), input("agp-opt-url", c.url, T("urlPh"), (v) => void savePatch({ custom: { url: v } }, "url"))), res("url"));
      add(row(T("key"),
        input("agp-opt-key", "", c.hasKey ? T("keySaved", { hint: c.keyHint }) : T("keyPh"), (v) => { if (v.trim()) void savePatch({ custom: { apiKey: v } }, "key"); }, "password"),
        c.hasKey ? h("button", { class: "agp-opt-act", type: "button", onclick: () => void savePatch({ custom: { apiKey: "" } }, "key") }, T("clearKey")) : null), res("key"));
      add(row(T("protocol"), select("agp-opt-proto", c.protocol, [["auto", T("pAuto")], ["chat", T("pChat")], ["anthropic", T("pAnthropic")], ["responses", T("pResponses")]], (v) => void savePatch({ custom: { protocol: v } })),
        btn("probe", T("probe"), T("probing"), async () => {
          const j = await api("/v1/optimizer/probe", {}, s.ac.signal);
          await loadConfig();
          const list = h("ul", null, ...j.results.map((r) => h("li", { "data-best": j.best && r.protocol === j.best.protocol && r.root === j.best.root ? "1" : "0" },
            `${r.ok ? "✓" : "✗"} ${protoName(r.protocol)} · ${r.root.replace(/^https?:\/\/[^/]+/, "") || "/"} · ${r.ok ? `${r.latencyMs} ms` : `${errText(r.code)}${r.detail ? ` (${r.detail.slice(0, 80)})` : ""}`}`)));
          return { tone: j.best ? "ok" : "err", text: h("div", null, j.best ? T("probeBest", { p: protoName(j.best.protocol), ms: j.best.latencyMs }) : errText("network"), list) };
        })));
      add(res("probe") || (c.resolved ? h("div", { class: "agp-opt-res", text: T("resolved", { p: protoName(c.resolved.protocol), ms: c.resolved.latencyMs }) }) : null));
      const dl = h("datalist", { id: "agp-opt-models" }, ...(s.customModels || []).map((m) => h("option", { value: m })));
      const modelIn = input("agp-opt-model", c.model, "gpt-4o-mini / claude-sonnet-…", (v) => void savePatch({ custom: { model: v } }, "fetch"));
      modelIn.setAttribute("list", "agp-opt-models");
      add(row(T("modelName"), modelIn, dl, btn("fetch", T("fetchModels"), T("fetching"), async () => {
        const j = await api("/v1/optimizer/models", { source: "custom" }, s.ac.signal);
        s.customModels = j.models || [];
        return { tone: "ok", text: T("modelsN", { n: s.customModels.length }) };
      })), res("fetch"));
      add(row(T("thinkingModel"), select("agp-opt-th", c.thinking, [["auto", T("thAuto")], ["on", T("thOn")], ["off", T("thOff")]], (v) => void savePatch({ custom: { thinking: v } }))));
      add(row(T("timeout"), input("agp-opt-to", String(c.timeoutSec), "120", (v) => { const n = Number(v); if (Number.isInteger(n)) void savePatch({ custom: { timeoutSec: n } }, "save"); }, "number")));

      // 代理（只对自定义接口生效；内置模型由语言服务器自己联网）
      add(h("h4", { text: T("proxy") }));
      add(row(T("proxy"), select("agp-opt-px", cfg.proxy.mode, [["follow", T("pxFollow")], ["custom", T("pxCustom")], ["direct", T("pxDirect")]], (v) => void savePatch({ proxy: { mode: v } }))));
      if (cfg.proxy.mode === "custom") {
        add(row("", input("agp-opt-pxurl", cfg.proxy.url, T("pxPh"), (v) => void savePatch({ proxy: { url: v } }, "pxurl"))), res("pxurl"));
      }
      if (cfg.proxy.mode !== "direct") {
        add(row("", btn("pxtest", T("pxTest"), T("testing"), async () => {
          const j = await api("/v1/optimizer/proxy-test", {}, s.ac.signal);
          if (j.code === "noProxy") return { tone: "err", text: errText("noProxy") };
          return { tone: j.ok ? "ok" : "err", text: j.ok ? `${T("pxOk", { ms: j.latencyMs })}${j.target ? ` → ${j.target}` : ""}` : String(j.message || errText("network")) };
        })), res("pxtest"));
      }
    }

    add(row("", btn("test", T("test"), T("testing"), async () => {
      const j = await api("/v1/optimizer/test", { hubPort: hubPort(), composerModelLabel: modelLabelOf(s.pane.footer) }, s.ac.signal);
      await loadConfig();
      return { tone: "ok", text: `${T("testOk", { ms: j.latencyMs, r: j.reply })} · ${j.model}${j.thinking ? " · 💭" : ""}` };
    })), res("test"));

    // 优化行为
    add(h("h4", { text: T("optSection") }));
    add(row(T("defMode"), select("agp-opt-dm", cfg.defaultMode, [["normal", T("modeNormal")], ["deep", T("modeDeep")]], (v) => void savePatch({ defaultMode: v }))));
    const rounds = h("input", { id: "agp-opt-rounds", class: "agp-opt-in agp-opt-grow", type: "number", min: "1", max: "10", value: String(cfg.deepMaxRounds),
      onchange: (e) => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 10) void savePatch({ deepMaxRounds: n }, "save"); } });
    add(row(T("rounds"), rounds));
    add(row(T("anim"), select("agp-opt-anim", cfg.animation, [["auto", T("aAuto")], ["ring", T("aRing")], ["steps", T("aSteps")], ["fill", T("aFill")]], (v) => void savePatch({ animation: v }))));
    add(res("save"));
    add(h("div", { class: "agp-opt-note", text: T("privacy") }));
    if (focusedId) {
      const again = /** @type {any} */ (el.querySelector(`#${focusedId}`));
      if (again) { if (pendingValue !== null && again.tagName === "INPUT") again.value = pendingValue; again.focus(); }
    }
  }

  // ============================================================
  // 优化流程（页面侧）：读输入 → 流式接收宿主步骤 → 写回输入框 → 撤销窗口
  // ============================================================

  /** @param {{ footer: Element, slot: HTMLElement }} pane @param {"normal" | "deep"} mode */
  async function startRun(pane, mode) {
    if (state.run) { cancelRun(); return; }
    closeMenu();
    closeSettings();
    endUndo();
    hideNote();
    const ed = editorOf(pane.footer);
    if (!ed) { showNote(pane, "err", errText("internal")); return; }
    const original = readEditorText(ed.editor);
    if (!original.trim()) { showNote(pane, "err", T("emptyInput")); return; }
    const cfg = state.config || (await loadConfig());
    const anim = cfg && cfg.animation && cfg.animation !== "auto" ? cfg.animation : mode === "deep" ? "steps" : "ring";
    const run = {
      pane, mode, ed, original, anim,
      ac: new AbortController(),
      steps: STEPS[mode],
      step: "project", round: 0, total: 0, hits: 0, files: 0, model: "", thinking: true,
      segA: 0, segB: 0, segAt: performance.now(), segEst: EST_MS.project, shown: 0,
      startedAt: performance.now(),
      /** @type {HTMLElement | null} */ ovl: null, /** @type {HTMLElement | null} */ cap: null,
    };
    state.run = run;
    lockEditor(run, true);
    mountOverlay(run);
    setStep(run, "project");
    renderSlot(pane);
    try {
      const res = await bridgeFetch("/v1/optimizer/run", {
        mode, input: original, sessionId: sessionIdOf(pane.footer), hubPort: hubPort(), composerModelLabel: modelLabelOf(pane.footer),
        pageRoots: composerRootsOf(pane.footer),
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
        else if (ev.type === "done") { finished = true; await finishRun(run, String(ev.result || "")); break; }
        else if (ev.type === "error") throw Object.assign(new Error(ev.code), { code: ev.code, detail: ev.detail });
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
    run.step = step;
    if (ev && step === "search") { run.round = Number(ev.round) || 1; run.total = Number(ev.total) || 1; }
    if (ev && step === "thinking" && typeof ev.thinking === "boolean") run.thinking = ev.thinking;
    const [a, b] = stepRange(run, step);
    run.segA = a;
    run.segB = b;
    run.segAt = performance.now();
    run.segEst = EST_MS[step] || 1000;
    if (reducedMotion()) run.shown = Math.max(run.shown, a);
    renderRun(run);
    startTicker();
  }

  /** @param {any} run @param {any} ev */
  function applyInfo(run, ev) {
    if (ev.step === "connect") { run.model = String(ev.model || ""); run.thinking = ev.thinking !== false; }
    if (ev.step === "tree") run.files = Number(ev.files) || 0;
    if (ev.step === "search" && typeof ev.totalHits === "number") run.hits = ev.totalHits;
    renderRun(run);
  }

  /** 收到结果：核对输入框没被改动 → 写入 → 进入撤销窗口 @param {any} run @param {string} result */
  async function finishRun(run, result) {
    setStep(run, "optimize");
    const { editor } = run.ed;
    if (!editor.isConnected || normText(readEditorText(editor)) !== normText(run.original)) {
      teardownRun(run);
      showResultNote(run.pane, T("changed"), result);
      return;
    }
    if (hasRichContent(editor) && !(await confirmRich(run))) {
      teardownRun(run);
      showResultNote(run.pane, T("cancelled"), result);
      return;
    }
    lockEditor(run, false);
    const how = await writeEditorText(editor, result);
    run.shown = 1;
    run.segA = 1;
    run.segB = 1;
    renderRun(run);
    if (!how) {
      teardownRun(run);
      await copyText(result);
      showNote(run.pane, "err", T("writeFail"), true);
      return;
    }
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

  /** @param {any} run */
  function mountOverlay(run) {
    const light = isLight() ? " agp-opt-light" : "";
    const ovl = h("div", { class: `agp-opt-scope agp-opt-ovl agp-opt-a-${run.anim}${light}` });
    if (run.anim === "ring") ovl.append(h("div", { class: "agp-opt-ring" }));
    else if (run.anim === "fill") ovl.append(h("div", { class: "agp-opt-fill" }, h("div", { class: "agp-opt-water" })));
    // 分段步进：输入框只加边缘辉光与顶边细进度线；步骤节点放在浮条第二行（有底色，不压住宿主输入框上方的项目选择器）
    else ovl.append(h("div", { class: "agp-opt-edge" }), h("div", { class: "agp-opt-topline" }, h("div", { class: "agp-opt-trackfill" })));
    const cap = h("div", { class: `agp-opt-scope agp-opt-cap${light}${run.anim === "steps" ? " agp-opt-has-strip" : ""}`, role: "status", "aria-live": "polite" });
    document.body.append(ovl, cap);
    run.ovl = ovl;
    run.cap = cap;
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
      // 环形从左上角开始顺时针：conic-gradient 的 0deg 在正上方，左上角方向 = 360° - atan(宽/高)
      if (run.anim === "ring") s.setProperty("--agp-from", `${360 - (Math.atan2(r.width, r.height) * 180) / Math.PI}deg`);
    }
    if (run.cap) {
      const capH = run.cap.offsetHeight || 28;
      run.cap.style.left = `${Math.max(8, r.left)}px`;
      run.cap.style.top = `${Math.max(4, r.top - capH - 8)}px`;
    }
  }

  /** 每帧：当前段的进度按预估耗时逼近本段终点的 92%（永不越过），完成部分不回退 */
  function startTicker() {
    if (state.raf) return;
    const loop = (/** @type {number} */ now) => {
      state.raf = 0;
      const run = state.run;
      if (!run || state.destroyed) return;
      if (!reducedMotion()) {
        const t = now - run.segAt;
        const target = run.segA + (run.segB - run.segA) * 0.92 * (1 - Math.exp(-t / run.segEst));
        run.shown += (Math.max(target, run.segA) - run.shown) * 0.2;
      }
      const pv = run.shown.toFixed(4);
      if (run.ovl) run.ovl.style.setProperty("--agp-p", pv);
      if (run.cap && run.anim === "steps") run.cap.style.setProperty("--agp-p", pv);
      positionOverlay(run);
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

  /** @param {any} run */
  function renderRun(run) {
    if (run.cap && !run.capLocked) {
      const { num, name } = stepText(run);
      const meta = [];
      if (run.step === "tree" && run.files) meta.push(T("infoFiles", { n: run.files }));
      if (run.step === "search") meta.push(T("infoHits", { n: run.hits }));
      if ((run.step === "thinking" || run.step === "optimize") && run.model) meta.push(run.model);
      const row = [
        h("span", { class: "agp-opt-spin" }),
        num ? h("span", { class: "agp-opt-num", text: num }) : null,
        h("span", { class: "agp-opt-txt", text: name }),
        meta.length ? h("span", { class: "agp-opt-meta", text: `· ${meta.join(" · ")}` }) : null,
        h("span", { class: "agp-opt-time", text: `${Math.floor((performance.now() - run.startedAt) / 1000)}s` }),
        h("button", { class: "agp-opt-link", type: "button", onclick: cancelRun }, T("cancelHint")),
      ].filter(Boolean); // replaceChildren(null) 会插入文字 “null”
      // 分段步进：第一行文字，第二行步骤节点
      if (run.anim === "steps") run.cap.replaceChildren(h("div", { class: "agp-opt-caprow" }, ...row), h("div", { class: "agp-opt-strip" }));
      else run.cap.replaceChildren(...row);
    }
    if (run.anim === "steps") renderStrip(run);
    if (reducedMotion()) {
      if (run.ovl) run.ovl.style.setProperty("--agp-p", run.shown.toFixed(4));
      if (run.cap) run.cap.style.setProperty("--agp-p", run.shown.toFixed(4));
    }
    positionOverlay(run);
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

  /** @param {KeyboardEvent} e */
  function onKeyDown(e) {
    if (e.key === "Escape") {
      if (state.run) { e.preventDefault(); e.stopPropagation(); cancelRun(); return; }
      if (state.menu) { closeMenu(); return; }
      if (state.settings) { closeSettings(); return; }
    }
    // 撤销窗口内用户自己按了 Ctrl+Z：编辑器会自行撤销，这里只收起倒计时
    if (state.undo && (e.ctrlKey || e.metaKey) && (e.key === "z" || e.key === "Z") && e.target instanceof Node && state.undo.ed.editor.contains(e.target)) {
      const u = state.undo;
      setTimeout(() => { if (state.undo === u) endUndo(normText(readEditorText(u.ed.editor)) === normText(u.original) ? T("undone") : ""); }, 60);
    }
  }

  /** @param {PointerEvent} e */
  function onPointerDown(e) {
    const t = e.target instanceof Node ? e.target : null;
    if (state.menu && t && !state.menu.contains(t) && !(t instanceof Element && t.closest(".agp-opt-slot"))) closeMenu();
    if (state.settings && t && !state.settings.el.contains(t) && !(t instanceof Element && t.closest(".agp-opt-slot"))) closeSettings();
  }

  function onResize() {
    if (state.menu) closeMenu();
    if (state.settings) placeAbove(state.settings.el, state.settings.pane.slot, 420);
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
      running: state.run ? { mode: state.run.mode, step: state.run.step, round: state.run.round, total: state.run.total, progress: Number(state.run.shown.toFixed(3)) } : null,
      undo: Boolean(state.undo),
    }),
  });

  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  for (const t of BLOCK_EVENTS) document.addEventListener(t, blockInput, true);
  window.addEventListener("resize", onResize);
  mutObs.observe(document.documentElement, { childList: true, subtree: true });
  setBridges(bridgesIn);
  scan();
})();
