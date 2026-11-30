// @ts-check
/**
 * 方案 G「极光图标轨」监控页：各页面渲染（IDE Webview 与桌面 MCP App 共用同一份，随 monitor.js 一起加载）。
 *
 * 约束：
 * - 零内联 style="" 属性、零内联脚本：进度与柱图用 SVG 属性，热力图强度用离散档位 class；
 * - 缺失数据显示「—」，实测 0 显示「0」，两者不混用；
 * - 无真实数据源的四页（账号与额度 / 任务进度 / 子智能体 / 侧栏进行中会话）只用明确标注的示例数据，页面顶部常驻「示例数据」徽标；
 * - 只依赖 monitor.js 经 create(ctx) 传入的 h / svgEl / t / state / post，本文件不直接触碰宿主 API。
 */
(function () {
  "use strict";

  /** @type {any} */
  const win = window;

  /**
   * @param {{ h: Function, svgEl: Function, t: (key: string, params?: Record<string, any>) => string, state: any, post: (msg: any) => void, Core: any, host: string, rerender: () => void }} ctx
   */
  function create(ctx) {
    const { h, svgEl, state, post, Core, rerender } = ctx;
    const t = ctx.t;

    // 模型配色：颜色只写在 monitor.css 的 .g-mc-* 类里（不用内联 style），这里只把模型名归到类名。
    // 规则按顺序命中：Gemini 4 系按元素语义配色（氢=天蓝、氖=霓虹红、氩=辉光紫、碳=石墨灰），其余按型号族；
    // 新增模型没命中时走 def 默认色，要给它专属颜色就在这里加一行并在 CSS 加一个类。
    const MODEL_RULES = [
      [/carbon/i, "carbon"], [/argon/i, "argon"], [/neon/i, "neon"], [/hydrogen/i, "hydrogen"],
      [/claude/i, "claude"], [/flash[\s-]*lite/i, "flashlite"], [/flash/i, "flash"], [/\bpro\b/i, "pro"],
    ];
    /** 把「Gemini 4 Neon (XHigh)」拆成型号、思考等级与颜色类；没有括号档位时 level 为空 */
    function modelStyle(name) {
      const raw = String(name || "");
      const m = raw.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
      const base = m ? m[1] : raw;
      const hit = MODEL_RULES.find(([re]) => re.test(base));
      return { base: base || "—", level: m ? m[2].trim() : "", cls: `g-mc-${hit ? hit[1] : "def"}` };
    }

    // ---- 图标：24x24 描边图标，逐个用 svgEl 创建（不用 <use> 引用，避免不同 Webview 下的差异） ----
    const P = (d, extra) => ["path", Object.assign({ d }, extra)];
    const Ci = (cx, cy, r, extra) => ["circle", Object.assign({ cx, cy, r }, extra)];
    const Re = (x, y, width, height, rx) => ["rect", { x, y, width, height, rx }];
    const ICONS = {
      theme: [Ci(12, 12, 8.5), P("M12 3.5v17")],
      bolt: [P("M13 2 4 14h7l-1 8 9-12h-7z")],
      grid: [Re(3, 3, 7, 7, 1.5), Re(14, 3, 7, 7, 1.5), Re(3, 14, 7, 7, 1.5), Re(14, 14, 7, 7, 1.5)],
      list: [P("M8 6h13M8 12h13M8 18h13M3.5 6h.01M3.5 12h.01M3.5 18h.01")],
      alert: [P("M12 3 2 20h20zM12 10v4M12 17h.01")],
      ring: [Ci(12, 12, 8.5, { opacity: 0.35 }), P("M12 3.5a8.5 8.5 0 0 1 8.2 6.3", { "stroke-width": 2.6 })],
      dual: [Ci(12, 12, 9, { opacity: 0.35 }), P("M12 3a9 9 0 0 1 8.6 6.4", { "stroke-width": 2.6 }), Ci(12, 12, 4.5, { opacity: 0.35 }), P("M12 7.5a4.5 4.5 0 0 1 4.3 3.1", { "stroke-width": 2.6 })],
      tag: [P("M3 12V4h8l10 10-8 8zM7.5 8.5h.01")],
      gear: [Ci(12, 12, 3), P("M12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9 7 7M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1")],
      refresh: [P("M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7")],
      layers: [P("m12 3 9 5-9 5-9-5zM3 13l9 5 9-5")],
      receipt: [P("M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6")],
      cache: [P("M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4")],
      info: [Ci(12, 12, 9), P("M12 11v5M12 8h.01")],
      chev: [P("m6 9 6 6 6-6")],
      timer: [Ci(12, 13, 8), P("M12 9v4l2.5 2M9 2h6")],
      check: [P("m5 12 5 5 9-10")],
      copy: [Re(9, 9, 11, 11, 2), P("M5 15V6a2 2 0 0 1 2-2h9")],
      x: [P("M6 6l12 12M18 6 6 18")],
      user: [Ci(12, 8, 4), P("M4 21a8 8 0 0 1 16 0")],
      spin: [P("M12 3a9 9 0 1 0 9 9")],
      circle: [Ci(12, 12, 8.5)],
      bot: [Re(4, 8, 16, 11, 3), P("M12 4v4M9 13h.01M15 13h.01")],
      pause: [Ci(12, 12, 9), P("M10 9v6M14 9v6")],
      folder: [P("M3 6h6l2 2h10v11H3z")],
      plus: [P("M12 5v14M5 12h14")],
    };

    /** @param {string} name 图标名；未知名回落到 info */
    function ic(name) {
      const parts = ICONS[name] || ICONS.info;
      return svgEl("svg", { class: "g-ic", viewBox: "0 0 24 24", "aria-hidden": "true", focusable: "false" }, parts.map(([tag, attrs]) => svgEl(tag, attrs)));
    }

    // ---- 数值与档位：缺失显示「—」，实测 0 显示「0」 ----
    const fmtTok = (n) => (n === null || n === undefined ? "—" : Core.formatCompact(n));
    const usd = (v) => (v === null || v === undefined ? "—" : "$" + Number(v).toFixed(2));
    const pct = (v) => (v === null || v === undefined ? "—" : Number(v).toFixed(1) + "%");
    /** 额度剩余 >=50 正常，20-50 偏低，<20 告急 */
    const quotaTone = (p) => (p >= 50 ? "ok" : p >= 20 ? "low" : "crit");
    /** 上下文占用 <80 正常，80-95 偏高，>=95 告急 */
    const ctxTone = (p) => (p < 80 ? "ok" : p < 95 ? "high" : "crit");
    function toneText(tn) {
      if (tn === "ok") return t("mon.g.toneOk");
      if (tn === "low") return t("mon.g.toneLow");
      if (tn === "high") return t("mon.g.toneHigh");
      return t("mon.g.toneCrit");
    }
    /** 状态一律图标加文字，不只靠颜色 */
    function tone(tn, iconName, text) {
      return h("span", { class: "g-tone", "data-t": tn }, ic(iconName), text);
    }
    /** 热力图强度离散成 0-5 档，对应 CSS 的 l1-l5（不写内联 style） */
    const heatLevel = (v, max) => (!v || max <= 0 ? 0 : Math.min(5, Math.max(1, Math.ceil((v / max) * 5))));

    // ---- SVG 小件：宽度与弧长全部走 SVG 属性 ----
    /** 进度条：p 为 0-100，tn 为 ok / low / high / crit */
    function meter(p, tn, label) {
      const w = Math.max(0, Math.min(100, Number(p) || 0));
      return svgEl("svg", { class: "g-meter-svg", viewBox: "0 0 100 10", preserveAspectRatio: "none", role: "img", "aria-label": label, "data-t": tn },
        svgEl("rect", { class: "g-svg-trk", x: 0, y: 0, width: 100, height: 10, rx: 5 }),
        svgEl("rect", { class: "fill", x: 0, y: 0, width: w, height: 10, rx: 5 }));
    }
    /** 堆叠条：parts 为 [{ cls, v }]，按占比横向排布；总量为 0 时只显示底轨 */
    function stackBar(parts, label) {
      const total = parts.reduce((s, p) => s + (p.v || 0), 0);
      let x = 0;
      const rects = parts.map((p) => {
        const w = total > 0 ? ((p.v || 0) / total) * 100 : 0;
        const r = svgEl("rect", { class: p.cls, x: x.toFixed(2), y: 0, width: w.toFixed(2), height: 10 });
        x += w;
        return r;
      });
      return svgEl("svg", { class: "g-meter-svg", viewBox: "0 0 100 10", preserveAspectRatio: "none", role: "img", "aria-label": label },
        svgEl("rect", { class: "g-svg-trk", x: 0, y: 0, width: 100, height: 10, rx: 5 }), rects);
    }
    /** 环形进度：p 为 0-100 或 null（null 显示空环与「—」），用 stroke-dasharray 属性表达弧长 */
    function ring(p, label) {
      const R = 26;
      const C = 2 * Math.PI * R;
      const len = p === null || p === undefined ? 0 : (C * Math.max(0, Math.min(100, p))) / 100;
      return svgEl("svg", { class: "g-ring", viewBox: "0 0 64 64", width: 56, height: 56, role: "img", "aria-label": label },
        svgEl("circle", { class: "g-ring-trk", cx: 32, cy: 32, r: R }),
        svgEl("circle", { class: "g-ring-val", cx: 32, cy: 32, r: R, "stroke-dasharray": `${len.toFixed(2)} ${(C - len).toFixed(2)}`, transform: "rotate(-90 32 32)" }),
        svgEl("text", { class: "g-ring-txt", x: 32, y: 36, "text-anchor": "middle" }, p === null || p === undefined ? "—" : `${Math.round(p)}%`));
    }

    // ---- 卡片与徽标 ----
    /** bento 卡片：cls 为跨列类（c3-c8），title 为空则不画标题 */
    function card(cls, iconName, title, small, ...kids) {
      return h("section", { class: "g-card" + (cls ? " " + cls : "") },
        title ? h("h2", {}, iconName ? ic(iconName) : null, title, small ? h("small", { text: small }) : null) : null, kids);
    }
    /** 示例数据徽标：无真实数据源的页面常驻，避免示例被当成真实数据 */
    function exampleBadge() {
      return h("span", { class: "g-example-badge", title: t("mon.g.exampleTip") }, ic("info"), t("mon.g.example"));
    }
    /** 折算费用仅供参考徽标 */
    function refBadge() {
      return h("span", { class: "g-ref" }, ic("info"), t("mon.g.costRef"));
    }
    // ---- 页面界面状态：只记选择（时间范围、度量、选中的日期），数据一律来自 state.usage ----
    const ui = { ov: { r: "today", mt: "tokens", day: null } };

    /** 改状态后整页重绘，并把键盘焦点还给刚点的控件（重绘会重建 DOM，不还焦点会丢键盘位置） */
    function act(fn, focusKey) {
      fn();
      rerender();
      if (!focusKey) return;
      const el = document.querySelector(`[data-f="${focusKey}"]`);
      if (el && typeof el.focus === "function") el.focus();
    }

    /** 分段按钮组：list 为 [[id, 文案]]，选中项 aria-pressed=true；keyPrefix 用于重绘后还原焦点 */
    function seg(label, list, cur, onPick, keyPrefix) {
      return h("div", { class: "g-seg", role: "group", "aria-label": label },
        list.map(([id, text]) => h("button", { type: "button", "aria-pressed": String(cur === id), "data-f": `${keyPrefix}:${id}`, on: { click: () => onPick(id) } }, text)));
    }

    /** 缓存命中率 = 缓存读取 / (输入 + 缓存读取)；任一缺失或分母为 0 返回 null */
    function hitRate(cache, input) {
      if (cache === null || cache === undefined || input === null || input === undefined) return null;
      const d = cache + input;
      return d > 0 ? (cache / d) * 100 : null;
    }

    /** 用量尚未收到 / 读不到时的占位：只说明状态，不显示任何数字 */
    function usageGate() {
      const u = state.usage;
      if (u && u.available) return null;
      return h("section", { class: "g-card" }, h("div", { class: "g-empty", text: u ? t("mon.g.unavailable") : t("mon.loading") }));
    }

    /** 热力图 / 趋势按度量取值：没有记录的日子是真实的 0；有记录但没有价目的费用返回 null（显示「—」，不当成 0） */
    function dayVal(d, mt) {
      if (!d.has) return 0;
      return mt === "cost" ? d.cost : mt === "req" ? d.reqs : d.total;
    }

    function fmtMetric(mt, v) {
      if (v === null || v === undefined) return "—";
      return mt === "cost" ? usd(v) : mt === "req" ? String(Math.round(v)) : fmtTok(v);
    }

    /** 图例项：色块 + 文案 + 数值 */
    function legendItem(cls, label, v) {
      return h("span", {}, h("b", { class: cls }), `${label} ${fmtTok(v)}`);
    }

    // ---- 页面 01 概览 ----
    function buildOverview() {
      const gate = usageGate();
      if (gate) return h("div", { class: "g-view" }, gate);
      const u = state.usage;
      const s = ui.ov;
      const RG = [["today", t("mon.g.rangeToday")], ["d3", t("mon.g.rangeD3")], ["d7", t("mon.g.rangeD7")], ["d30", t("mon.g.rangeD30")]];
      const MT = [["tokens", t("mon.g.metricTokens")], ["req", t("mon.g.metricReq")], ["cost", t("mon.g.metricCost")]];
      const per = (u.periods && u.periods.periods && u.periods.periods[s.r]) || null;
      const days = (u.daily && u.daily.days) || [];
      const rows = per ? per.byModel : [];
      const totals = per ? per.totals : null;
      const all = totals ? totals.total : null;
      // 折算费用：缺价目的模型不计入；均价只按「已计价模型的请求数」算，口径与合计一致
      const priced = rows.filter((r) => r.costUsd !== null && r.costUsd !== undefined);
      const missN = rows.length - priced.length;
      const pricedReqs = priced.reduce((a, r) => a + r.reqs, 0);
      const cost = per ? per.cost : null;
      const avgCost = cost !== null && pricedReqs > 0 ? cost / pricedReqs : null;
      // 请求与错误：区间汇总没有错误数，错误数从按天数据里取起点之后的各天累加
      const reqN = per ? per.reqs : null;
      const errN = per ? days.filter((d) => d.tsMs >= per.since).reduce((a, d) => a + (d.errors || 0), 0) : null;
      const okN = reqN !== null && errN !== null ? Math.max(0, reqN - errN) : null;
      const hit = totals ? hitRate(totals.cache, totals.input) : null;
      const rangeName = (RG.find((x) => x[0] === s.r) || ["", ""])[1];

      // 顶部条：时间范围 + 费用口径徽标 + 数据口径提示
      const notes = [];
      if ((u.periods && u.periods.truncated) || (u.daily && u.daily.truncated)) notes.push(h("span", { class: "g-note", text: t("mon.g.truncated") }));
      const unk = (u.periods && u.periods.unknownTs) || 0;
      if (unk > 0) notes.push(h("span", { class: "g-note", text: t("mon.g.unknownTs", { n: unk }) }));
      const bar = h("div", { class: "g-bar" },
        seg(t("mon.g.rangeAria"), RG, s.r, (id) => act(() => { s.r = id; }, `r:${id}`), "r"),
        refBadge(), notes);

      const heroSub = [avgCost !== null ? t("mon.g.costAvg", { cost: usd(avgCost) }) : "", missN > 0 ? t("mon.g.costMissing", { n: missN }) : "", t("mon.g.costRef")].filter(Boolean).join(" · ");
      const hero = card("g-hero c6", "receipt", t("mon.g.costTitle"), "",
        h("div", { class: "g-v xl", text: usd(cost) }),
        h("div", { class: "g-s", text: heroSub }));
      const reqCard = card("c3", "list", t("mon.g.requestsTitle"), "",
        h("div", { class: "g-v", text: Core.formatCount(reqN) }),
        h("div", { class: "g-s", text: t("mon.g.requestsSub", { ok: Core.formatCount(okN), err: Core.formatCount(errN) }) }));
      const hitCard = card("c3", "cache", t("mon.g.hitTitle"), "",
        h("div", { class: "g-v", text: pct(hit) }),
        meter(hit === null ? 0 : hit, "ok", `${t("mon.g.hitTitle")} ${pct(hit)}`));
      const comp = card("c8", "layers", t("mon.g.compTitle"), rangeName,
        h("div", { class: "g-v", text: fmtTok(all) }),
        stackBar([{ cls: "g-fill-in", v: totals ? totals.input : 0 }, { cls: "g-fill-cache", v: totals ? totals.cache : 0 }, { cls: "g-fill-out", v: totals ? totals.output : 0 }], t("mon.g.compTitle")),
        h("div", { class: "g-legend" },
          legendItem("g-sw-in", t("mon.inputTokens"), totals ? totals.input : null),
          legendItem("g-sw-cache", t("mon.cacheRead"), totals ? totals.cache : null),
          legendItem("g-sw-out", t("mon.outputTokens"), totals ? totals.output : null)));
      const priceCard = card("c4", "tag", t("mon.g.priceStatus"), "",
        rows.length === 0 ? h("span", { class: "g-s", text: "—" }) : (missN > 0 ? tone("low", "alert", t("mon.g.costMissing", { n: missN })) : tone("ok", "check", t("mon.g.priceAllOk"))),
        h("div", { class: "g-s", text: t("mon.g.costRef") }));

      // 模型表：只列有真实来源的列（请求 / Token / 占比 / 缓存命中 / 折算费用）；区间汇总没有速度数据，不画速度列
      const body = rows.length
        ? rows.map((r) => {
            // 型号前加固定色点，思考等级单独成小徽标：同一型号的不同等级色点相同、徽标不同，一眼可定位
            const m = modelStyle(r.model);
            return h("tr", {},
              h("td", { class: "g-mono" }, h("span", { class: "g-mdl" },
                h("span", { class: `g-mdot ${m.cls}` }), m.base,
                m.level ? h("span", { class: "g-lv", "data-l": m.level.toLowerCase(), text: m.level }) : null)),
              h("td", { text: Core.formatCount(r.reqs) }),
              h("td", { text: fmtTok(r.total) }),
              h("td", { text: all > 0 ? pct((r.total / all) * 100) : "—" }),
              h("td", { text: pct(hitRate(r.cache, r.input)) }),
              h("td", { text: usd(r.costUsd) }));
          })
        : [h("tr", {}, h("td", { class: "g-empty", colspan: 6, text: t("mon.noData") }))];
      // 占比条与图例按型号合并（同一型号的各思考等级合成一段），颜色与表格色点同源
      const groups = new Map();
      rows.forEach((r) => {
        const m = modelStyle(r.model);
        const g = groups.get(m.base) || { cls: m.cls, total: 0 };
        g.total += r.total || 0;
        groups.set(m.base, g);
      });
      const gList = Array.from(groups.entries());
      const mixBar = gList.length ? h("div", {},
        stackBar(gList.map(([, g]) => ({ cls: g.cls, v: g.total })), t("mon.g.modelTable")),
        h("div", { class: "g-legend" }, gList.map(([name, g]) => h("span", {}, h("b", { class: g.cls }), `${name} ${all > 0 ? pct((g.total / all) * 100) : "—"}`)))) : null;
      const table = card("", "layers", t("mon.g.modelTable"), "",
        mixBar,
        h("div", { class: "g-tw" }, h("table", { class: "g-t" },
          h("thead", {}, h("tr", {},
            h("th", { text: t("mon.g.thModel") }), h("th", { text: t("mon.g.thReqs") }), h("th", { text: t("mon.g.thTokens") }),
            h("th", { text: t("mon.g.thShare") }), h("th", { text: t("mon.g.thHit") }), h("th", { text: t("mon.g.thCost") }))),
          h("tbody", {}, body))));

      // 热力图：每列一周共 7 行；前面补空位让每一行对应同一个星期几，强度离散成 5 档用 class 表达
      const vals = days.map((d) => { const v = dayVal(d, s.mt); return v === null ? 0 : v; });
      const max = Math.max(0, ...vals);
      const pad = days.length ? new Date(days[0].tsMs).getDay() : 0;
      const cells = [];
      for (let i = 0; i < pad; i += 1) cells.push(h("span", { class: "g-heat-pad", "aria-hidden": "true" }));
      days.forEach((d, i) => {
        const lv = heatLevel(vals[i], max);
        const label = `${d.date}: ${fmtMetric(s.mt, dayVal(d, s.mt))}`;
        cells.push(h("button", {
          type: "button", class: `g-heat-cell${lv ? ` l${lv}` : ""}`, "aria-pressed": String(s.day === i), "aria-label": label, title: label, "data-f": `d:${i}`,
          on: { click: () => act(() => { s.day = i; }, `d:${i}`) },
        }));
      });
      const sel = s.day !== null && days[s.day] ? `${days[s.day].date}: ${fmtMetric(s.mt, dayVal(days[s.day], s.mt))}` : t("mon.g.heatHint");
      // 选中日详情：热力图右侧的面板，没点选时默认显示今天，不再留空；数值全部来自按天汇总，缺失显示「—」
      const di = s.day !== null && days[s.day] ? s.day : days.length - 1;
      const dd = days[di];
      const dayKids = [];
      if (dd) {
        dayKids.push(h("div", { class: "g-day-hd", text: t("mon.g.dayTitle", { date: dd.date }) }));
        if (!dd.has) {
          dayKids.push(h("div", { class: "g-s", text: t("mon.g.dayEmpty") }));
        } else {
          // 模型分布：同一型号的各思考等级合成一段，颜色与模型表同源
          const dg = new Map();
          (Array.isArray(dd.byModel) ? dd.byModel : []).forEach((r) => {
            const m = modelStyle(r.model);
            const g = dg.get(m.base) || { cls: m.cls, total: 0 };
            g.total += r.total || 0;
            dg.set(m.base, g);
          });
          const dl = Array.from(dg.entries());
          const row = (label, val) => h("div", { class: "g-row" }, h("span", { class: "g-s", text: label }), h("b", { text: val }));
          dayKids.push(
            h("div", { class: "g-s", text: t("mon.g.dayReqs", { n: Core.formatCount(dd.reqs), e: Core.formatCount(dd.errors || 0) }) }),
            h("div", { class: "g-v", text: fmtTok(dd.total) }),
            stackBar([{ cls: "g-fill-in", v: dd.input }, { cls: "g-fill-cache", v: dd.cache }, { cls: "g-fill-out", v: dd.output }], t("mon.g.compTitle")),
            row(t("mon.g.dayHit"), pct(hitRate(dd.cache, dd.input))),
            row(t("mon.g.dayCost"), usd(dd.cost)),
            row(t("mon.g.dayPeakCtx"), pct(dd.peakCtx)),
            row(t("mon.g.dayTtft"), dd.avgTtft === null || dd.avgTtft === undefined ? "—" : Core.formatMs(dd.avgTtft)));
          if (dl.length) {
            dayKids.push(h("div", { class: "g-s", text: t("mon.g.dayModels") }),
              stackBar(dl.map(([, g]) => ({ cls: g.cls, v: g.total })), t("mon.g.dayModels")),
              h("div", { class: "g-legend" }, dl.map(([name, g]) => h("span", {}, h("b", { class: g.cls }), name))));
          }
          if (Array.isArray(dd.hourly)) {
            // 24 小时请求分布：每小时一根柱，高度按当天最大值归一，全用 SVG 属性
            const hm = Math.max(1, ...dd.hourly);
            dayKids.push(h("div", { class: "g-s", text: t("mon.g.dayHours") }),
              svgEl("svg", { class: "g-hr", viewBox: "0 0 96 28", role: "img", "aria-label": t("mon.g.dayHoursAria") },
                svgEl("line", { class: "g-axis", x1: 0, y1: 27.5, x2: 96, y2: 27.5 }),
                dd.hourly.map((c, i) => svgEl("rect", { class: "g-hr-bar", x: i * 4 + 0.5, y: (27 - (c / hm) * 25).toFixed(1), width: 3, height: ((c / hm) * 25).toFixed(1), rx: 1 }))));
          }
        }
      }
      const heat = card("c8", "grid", t("mon.g.heatTitle"), t("mon.g.heatSub", { weeks: 20 }),
        seg(t("mon.g.metricAria"), MT, s.mt, (id) => act(() => { s.mt = id; s.day = null; }, `m:${id}`), "m"),
        h("div", { class: "g-heat-split" },
          h("div", { class: "g-heat-main" },
            h("div", { class: "g-heat", role: "group", "aria-label": t("mon.g.heatAria", { weeks: 20 }) }, cells),
            h("div", { class: "g-s", "aria-live": "polite", text: sel })),
          dayKids.length ? h("aside", { class: "g-day" }, dayKids) : null));

      // 近 30 天趋势：折线用 SVG path 属性；有记录但没有价目的日子（费用为 null）断开，不画成 0
      // 新增：悬停时显示日期与数值的 tooltip
      const last = days.slice(-30);
      const tv = last.map((d) => dayVal(d, s.mt));
      const tmax = Math.max(0, ...tv.map((v) => (v === null ? 0 : v)));
      let dstr = "";
      let pen = false;
      const trendPoints = []; // 保存点坐标供 tooltip 交互
      tv.forEach((v, i) => {
        if (v === null) { pen = false; return; }
        const x = ((i * 300) / Math.max(1, last.length - 1)).toFixed(1);
        const y = (76 - (tmax > 0 ? (v / tmax) * 66 : 0)).toFixed(1);
        dstr += `${pen ? "L" : "M"}${x} ${y} `;
        trendPoints.push({ x: parseFloat(x), y: parseFloat(y), date: last[i].date, value: v, dayIdx: i });
        pen = true;
      });
      const mName = (MT.find((x) => x[0] === s.mt) || ["", ""])[1];
      // 悬停提示：每个有值的日子一组 <g class="g-tp">（透明命中带 + 竖线 + 圆点 + 提示框），显示由 monitor.css 的 :hover / :focus 控制；
      // 不用内联 style、不挂全局监听，重绘时随 DOM 重建；提示框画在 SVG 内，点在右半边时翻到点的左侧，避免被裁切
      const step = last.length > 1 ? 300 / (last.length - 1) : 300;
      const tips = trendPoints.map((pt) => {
        const val = fmtMetric(s.mt, pt.value);
        const text = `${pt.date}  ${val}`;
        const tw = Math.round(text.length * 5.4 + 12);
        const tx = pt.x > 150 ? pt.x - tw - 6 : pt.x + 6;
        const ty = pt.y < 30 ? pt.y + 6 : pt.y - 22;
        const x0 = Math.max(0, pt.x - step / 2);
        const x1 = Math.min(300, pt.x + step / 2);
        return svgEl("g", { class: "g-tp", tabindex: "0", role: "img", "aria-label": `${pt.date}: ${val}` },
          svgEl("rect", { class: "g-tp-hit", x: x0.toFixed(1), y: 0, width: (x1 - x0).toFixed(1), height: 80 }),
          svgEl("line", { class: "g-tp-guide", x1: pt.x, y1: 0, x2: pt.x, y2: 78 }),
          svgEl("circle", { class: "g-tp-dot", cx: pt.x, cy: pt.y, r: 3 }),
          svgEl("g", { class: "g-tp-tip" },
            svgEl("rect", { x: tx.toFixed(1), y: ty.toFixed(1), width: tw, height: 16, rx: 4 }),
            svgEl("text", { x: (tx + 6).toFixed(1), y: (ty + 11.5).toFixed(1) }, text)));
      });
      const trend = card("c4", "timer", t("mon.g.trendTitle"), mName,
        svgEl("svg", { class: "g-svg-block", viewBox: "0 0 300 80", role: "group", "aria-label": t("mon.g.trendAria", { metric: mName }) },
          svgEl("line", { class: "g-axis", x1: 0, y1: 78, x2: 300, y2: 78 }),
          dstr ? svgEl("path", { class: "g-line-path", d: dstr.trim() }) : null,
          tips));

      return h("div", { class: "g-view" }, bar, h("div", { class: "g-bento" }, hero, reqCard, hitCard, comp, priceCard, table, heat, trend));
    }

    // ---- 会话类页面共用 ----
    /** 重绘后把光标放回输入框末尾（搜索框每输入一次就整页重绘，不处理光标会跳到开头） */
    function caretEnd(key) {
      const el = document.querySelector(`[data-f="${key}"]`);
      if (!el || typeof el.setSelectionRange !== "function") return;
      try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* 个别输入类型不支持，忽略 */ }
    }

    /** 还没有关联会话时的占位：只说明状态，不显示任何数字 */
    function sessionGate() {
      if (state.monitor && state.monitor.snapshot) return null;
      return h("section", { class: "g-card" }, h("div", { class: "g-empty", text: t("mon.g.noSession") }));
    }

    // ---- 页面 02 请求事件 ----
    const uiRq = { q: "", mm: "", rs: "", lim: 8, why: null };

    function buildRequests() {
      const gate = sessionGate();
      if (gate) return h("div", { class: "g-view" }, gate);
      const snap = state.monitor.snapshot;
      const reqs = Array.isArray(snap.requests) ? snap.requests : [];
      const drops = Core.annotateCacheDrops(reqs, snap.cacheIncludedInInput);
      const s = uiRq;
      const needle = s.q.trim().toLowerCase();
      const models = Array.from(new Set(reqs.map((r) => r.model).filter(Boolean)));
      const list = reqs.map((r, k) => [r, k]).filter(([r, k]) => {
        if (s.mm && r.model !== s.mm) return false;
        if (s.rs === "ok" && r.status !== "ok") return false;
        if (s.rs === "err" && r.status !== "error") return false;
        if (s.rs === "drop" && !drops.has(k)) return false;
        return !needle || `${r.model || ""} ${r.label || ""} ${r.id}`.toLowerCase().includes(needle);
      });
      // 改筛选条件时回到第一页并收起骤降说明
      const filt = (key, val, focusKey) => act(() => { s[key] = val; s.lim = 8; s.why = null; }, focusKey);
      // 输入法组字期间不重绘，否则中文输入会被打断；组字结束再应用
      const applyQ = (e) => { if (e.isComposing) return; filt("q", e.target.value, "rq:q"); caretEnd("rq:q"); };
      const search = h("input", { class: "g-in", type: "search", value: s.q, placeholder: t("mon.g.rqSearch"), "aria-label": t("mon.g.rqSearch"), "data-f": "rq:q", on: { input: applyQ, compositionend: applyQ } });
      const sel = (key, label, opts) => h("select", { class: "g-sel", "aria-label": label, "data-f": `rq:${key}`, on: { change: (e) => filt(key, e.target.value, `rq:${key}`) } },
        opts.map(([v, text]) => h("option", { value: v, selected: s[key] === v }, text)));

      const rows = list.slice(0, s.lim).map(([r, k]) => {
        const d = drops.get(k);
        const res = r.status === "ok" ? ["ok", "check", t("mon.g.rqOk")] : r.status === "error" ? ["crit", "x", t("mon.g.rqErr")] : r.status === "warn" ? ["low", "alert", t("mon.g.rqWarn")] : null;
        const lat = Core.formatMs(r.latencyMs) + (r.ttftMs !== null && r.ttftMs !== undefined ? ` · ${Core.formatMs(r.ttftMs)}` : "");
        const hit = Core.computeCacheHitRate(r.inputTokens, r.cacheReadTokens, snap.cacheIncludedInInput);
        const dropBtn = d ? h("button", { type: "button", class: "g-btn", "aria-pressed": String(s.why === k), "data-f": `rq:w${k}`, on: { click: () => act(() => { s.why = s.why === k ? null : k; }, `rq:w${k}`) } }, ic("alert"), t("mon.g.rqDrop")) : null;
        return h("tr", { class: d ? "anom" : null },
          h("td", { class: "l g-mono", text: r.shortTime || "—" }),
          h("td", { class: "l g-mono", text: r.model || "—" }),
          h("td", { class: "l" }, res ? tone(res[0], res[1], res[2]) : "—"),
          h("td", { text: lat }),
          h("td", { text: Core.formatCount(r.inputTokens) }),
          h("td", { text: Core.formatCount(r.cacheReadTokens) }),
          h("td", {}, pct(hit), dropBtn ? " " : null, dropBtn),
          h("td", { text: Core.formatCount(r.outputTokens) }),
          h("td", { text: usd(typeof r.costUsd === "number" ? r.costUsd : null) }));
      });
      const body = rows.length ? rows : [h("tr", {}, h("td", { class: "l g-empty", colspan: 9, text: t("mon.g.rqEmpty") }))];
      const th = (text) => h("th", { text });
      const head = h("thead", {}, h("tr", {}, th(t("mon.g.rqThTime")), h("th", { class: "l", text: t("mon.g.thModel") }), h("th", { class: "l", text: t("mon.g.rqResultAria") }), th(t("mon.g.rqThLat")), th(t("mon.g.rqThIn")), th(t("mon.cacheRead")), th(t("mon.g.thHit")), th(t("mon.g.rqThOut")), th(t("mon.g.thCost"))));
      // 合计只含有价目的请求；成功但没有价目的单独计数，不当成 0
      const priced = list.filter(([r]) => typeof r.costUsd === "number");
      const sum = priced.reduce((a, [r]) => a + r.costUsd, 0);
      const missN = list.filter(([r]) => r.status === "ok" && typeof r.costUsd !== "number").length;
      const foot = h("tfoot", {}, h("tr", {},
        h("td", { class: "l", colspan: 8, text: missN > 0 ? t("mon.g.rqTotalMiss", { n: priced.length, m: missN }) : t("mon.g.rqTotal", { n: priced.length }) }),
        h("td", { text: usd(priced.length ? sum : null) })));
      const more = list.length > s.lim ? h("button", { type: "button", class: "g-btn", "data-f": "rq:more", on: { click: () => act(() => { s.lim += 100; }, "rq:more") } }, t("mon.g.rqMore")) : null;
      const a = s.why !== null ? drops.get(s.why) : null;
      const whyText = a ? (a.gap !== null ? t("mon.g.rqWhy", { prev: pct(a.prev), gap: a.gap, cur: pct(a.cur) }) : t("mon.g.rqWhyNoGap", { prev: pct(a.prev), cur: pct(a.cur) })) : "";
      const noTime = reqs.length > 0 && reqs.every((r) => !r.tsMs);

      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, search,
          sel("mm", t("mon.g.thModel"), [["", t("mon.g.rqModelAll")]].concat(models.map((m) => [m, m]))),
          sel("rs", t("mon.g.rqResultAria"), [["", t("mon.g.rqResAll")], ["ok", t("mon.g.rqOk")], ["err", t("mon.g.rqErr")], ["drop", t("mon.g.rqResDrop")]]),
          refBadge()),
        card("", "", "", "",
          h("div", { class: "g-tw" }, h("table", { class: "g-t" }, head, h("tbody", {}, body), foot)),
          h("div", { class: "g-s g-more", "aria-live": "polite" }, t("mon.g.rqCount", { shown: Math.min(s.lim, list.length), total: list.length }), more),
          whyText ? h("div", { class: "g-s", "aria-live": "polite", text: whyText }) : null,
          noTime ? h("div", { class: "g-s", text: t("mon.g.rqNoTime") }) : null));
    }

    // ---- 页面 03 错误事件 ----
    // 宿主只记录「出错」标记，没有错误文本：卡片只展示已采集的字段，不编造错误信息
    const uiEr = { mm: "", open: {}, cp: null };

    /** 复制文本：IDE 走宿主剪贴板（宿主会弹「已复制」提示）；桌面端用浏览器剪贴板并在按钮上反馈结果 */
    function copyText(text, id) {
      if (ctx.host === "ide") { post({ type: "copy", text }); return; }
      const cb = navigator.clipboard;
      (cb ? cb.writeText(text) : Promise.reject(new Error("no clipboard"))).then(
        () => { uiEr.cp = id; rerender(); },
        () => { uiEr.cp = "!" + id; rerender(); });
    }

    function buildErrors() {
      const gate = sessionGate();
      if (gate) return h("div", { class: "g-view" }, gate);
      const snap = state.monitor.snapshot;
      const all = (Array.isArray(snap.requests) ? snap.requests : []).filter((r) => r.status === "error");
      const s = uiEr;
      const models = Array.from(new Set(all.map((r) => r.model).filter(Boolean)));
      const list = all.filter((r) => !s.mm || r.model === s.mm);
      const sel = h("select", { class: "g-sel", "aria-label": t("mon.g.thModel"), "data-f": "er:mm", on: { change: (e) => act(() => { s.mm = e.target.value; }, "er:mm") } },
        [h("option", { value: "", selected: !s.mm }, t("mon.g.rqModelAll"))].concat(models.map((m) => h("option", { value: m, selected: s.mm === m }, m))));
      const cards = list.map((r) => {
        const open = !!s.open[r.id];
        const lines = [
          `ID: ${r.id}`,
          `${t("mon.model")}: ${r.model || "—"}`,
          `${t("mon.inputTokens")}: ${Core.formatCount(r.inputTokens)}`,
          `${t("mon.outputTokens")}: ${Core.formatCount(r.outputTokens)}`,
          `${t("mon.cacheRead")}: ${Core.formatCount(r.cacheReadTokens)}`,
          `${t("mon.g.rqThLat")}: ${Core.formatMs(r.latencyMs)}`,
        ];
        const copy = `${r.shortTime || "—"} · ${r.label || t("mon.g.rqErr")}\n${lines.join("\n")}`;
        const cpText = s.cp === r.id ? t("mon.g.erCopied") : s.cp === "!" + r.id ? t("mon.g.erCopyFail") : t("mon.g.erCopy");
        return h("section", { class: "g-card c6" },
          h("h2", {}, tone("crit", "alert", r.label || t("mon.g.rqErr")), h("small", { text: `${r.shortTime || "—"} · ${r.model || "—"}` })),
          h("div", { class: "g-err" + (open ? "" : " clamp") }, h("div", { class: "g-err-in", text: lines.join("\n") })),
          h("div", { class: "g-actions" },
            h("button", { type: "button", class: "g-btn", "aria-expanded": String(open), "data-f": `er:o${r.id}`, on: { click: () => act(() => { s.open[r.id] = !open; }, `er:o${r.id}`) } }, open ? t("ui.collapse") : t("ui.expand")),
            h("button", { type: "button", class: "g-btn", "aria-live": "polite", "data-f": `er:c${r.id}`, on: { click: () => copyText(copy, r.id) } }, ic("copy"), cpText)));
      });
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, sel, h("span", { class: "g-note", text: t("mon.g.erNote") })),
        h("div", { class: "g-bento" }, cards.length ? cards : h("section", { class: "g-card" }, h("div", { class: "g-empty", text: t("mon.g.erEmpty") }))));
    }

    // ---- 页面 05 价格 ----
    // 价目只写用户自定义项；内置默认价目不落盘，只能「覆盖」，或「恢复默认」（清空全部自定义项）
    const uiPr = { form: null, msg: "" };

    /** 价目名归一化：去掉末尾括号档位、转小写、空白变连字符；与 summary-core 的 normPriceKey 同口径，只用来判断「覆盖内置」 */
    function normPrice(s) {
      let x = String(s).trim();
      if (x.endsWith(")")) { const i = x.lastIndexOf("("); if (i > 0) x = x.slice(0, i); }
      return x.trim().toLowerCase().split(" ").filter(Boolean).join("-");
    }
    const priceNum = (v) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0);

    function buildPrices() {
      const gate = usageGate();
      if (gate) return h("div", { class: "g-view" }, gate);
      const u = state.usage;
      const B = (u.prices && u.prices.builtin) || {};
      const U = (u.prices && u.prices.user) || {};
      const s = uiPr;
      const userNorms = new Set(Object.keys(U).map(normPrice));
      const builtinNorms = new Set(Object.keys(B).map(normPrice));
      // 用户项在前；归一化后与用户项同名的内置项不再列出（与 sanitizeConfig 的合并口径一致）
      const names = Object.keys(U).concat(Object.keys(B).filter((k) => !userNorms.has(normPrice(k))));
      const saveUser = (next) => post({ type: "savePrices", prices: next });

      const rows = names.map((n, i) => {
        const mine = Object.prototype.hasOwnProperty.call(U, n);
        const p = mine ? U[n] : B[n];
        const src = mine ? (builtinNorms.has(normPrice(n)) ? t("mon.g.prOverride") : t("mon.g.prCustom")) : t("mon.g.prBuiltin");
        const ops = [h("button", { type: "button", class: "g-btn", "data-f": `pr:e${i}`, on: { click: () => act(() => { s.form = { name: n, ro: true, i: p.input, c: p.cacheRead, o: p.output }; s.msg = ""; }, "pr:n") } }, mine ? t("mon.g.prEdit") : t("mon.g.prOverrideBtn"))];
        if (mine) {
          ops.push(" ", h("button", { type: "button", class: "g-btn", "data-f": `pr:d${i}`, on: { click: () => { const next = Object.assign({}, U); delete next[n]; s.form = null; s.msg = ""; saveUser(next); rerender(); } } }, t("mon.g.prDelete")));
        }
        return h("tr", {}, h("td", { class: "l g-mono", text: n }), h("td", { class: "l" }, h("span", { class: "g-chip", text: src })), h("td", { text: String(p.input) }), h("td", { text: String(p.cacheRead) }), h("td", { text: String(p.output) }), h("td", { class: "l" }, ops));
      });
      const th = (text) => h("th", { text });
      const head = h("thead", {}, h("tr", {}, th(t("mon.g.thModel")), h("th", { class: "l", text: t("mon.g.prThSrc") }), th(t("mon.g.rqThIn")), th(t("mon.cacheRead")), th(t("mon.g.rqThOut")), h("th", { class: "l", text: t("mon.g.prThOps") })));

      // 新增 / 编辑表单：输入框不随按键重绘，保存时才从 DOM 读值
      const f = s.form;
      const q = (k) => document.querySelector(`[data-f="pr:${k}"]`);
      const inp = (key, ph, val, extra) => h("input", Object.assign({ class: "g-in", "data-f": `pr:${key}`, placeholder: ph, "aria-label": ph, value: val }, extra || {}));
      const numAttrs = { type: "number", min: 0, step: "any" };
      const onSave = () => {
        const name = ((q("n") || {}).value || "").trim().slice(0, 80);
        const cur = { i: (q("i") || {}).value, c: (q("c") || {}).value, o: (q("o") || {}).value };
        if (!name) {
          // 名称为空时保留已填的数字，只提示，不丢输入
          act(() => { Object.assign(f, cur); s.msg = t("mon.g.prNeedName"); }, "pr:n");
          return;
        }
        const next = Object.assign({}, U);
        next[name] = { input: priceNum(cur.i), cacheRead: priceNum(cur.c), output: priceNum(cur.o) };
        s.form = null; s.msg = "";
        saveUser(next);
        rerender();
      };
      const form = f ? h("div", { class: "g-form" }, card("", "", f.ro ? t("mon.g.prFormEdit") : t("mon.g.prFormNew"), "",
        h("div", { class: "g-bar" },
          inp("n", t("mon.g.prName"), f.name, f.ro ? { readonly: true } : { maxlength: 80 }),
          inp("i", t("mon.g.prInPh"), f.i, numAttrs),
          inp("c", t("mon.g.prCachePh"), f.c, numAttrs),
          inp("o", t("mon.g.prOutPh"), f.o, numAttrs),
          h("button", { type: "button", class: "g-btn pri", on: { click: onSave } }, t("mon.g.prSave")),
          h("button", { type: "button", class: "g-btn", on: { click: () => act(() => { s.form = null; s.msg = ""; }, "pr:new") } }, t("mon.g.prCancel"))))) : null;

      const newBtn = h("button", { type: "button", class: "g-btn", "data-f": "pr:new", on: { click: () => act(() => { s.form = { name: "", ro: false, i: "", c: "", o: "" }; s.msg = ""; }, "pr:n") } }, ic("plus"), t("mon.g.prNew"));
      // 没有自定义项时「恢复默认」没有可恢复的内容，置灰
      const resetBtn = h("button", { type: "button", class: "g-btn", disabled: Object.keys(U).length === 0, on: { click: () => { s.form = null; s.msg = ""; saveUser({}); rerender(); } } }, t("mon.g.prReset"));

      // 价目匹配检查：只看近 30 天真实出现过的模型，没有价目的才列出（costUsd 为 null 即无价目）
      const d30 = u.periods && u.periods.periods && u.periods.periods.d30;
      const miss = d30 ? d30.byModel.filter((r) => r.costUsd === null || r.costUsd === undefined).map((r) => r.model) : [];
      const matchCard = card("c6", "alert", t("mon.g.prMatchTitle"), "",
        miss.length
          ? [h("p", { text: t("mon.g.prMissing") }), h("p", {}, miss.map((m) => h("span", { class: "g-chip g-mono", text: m })))]
          : h("p", { class: "g-s", text: t("mon.g.prAllMatched") }));
      const formulaCard = card("c6", "receipt", t("mon.g.prFormulaTitle"), "",
        h("p", { class: "g-mono", text: t("mon.g.prFormula") }),
        h("p", { class: "g-s", text: t("mon.g.prActual") }));

      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, h("span", { class: "g-note", text: t("mon.g.prNote") }), refBadge()),
        card("", "tag", t("mon.g.prTable"), t("mon.g.prCount", { n: names.length }),
          h("div", { class: "g-tw" }, h("table", { class: "g-t" }, head, h("tbody", {}, rows))),
          h("div", { class: "g-actions" }, newBtn, resetBtn, h("span", { class: "g-s", "aria-live": "polite", text: s.msg }))),
        form,
        h("div", { class: "g-bento g-gap-top" }, matchCard, formulaCard));
    }

    // ---- 页面 06 设置 ----
    // 摘要位的显示与字段：当前值与默认值来自宿主下发的 state.usage.config；
    // 改动先更新本地副本让界面立即响应，再发给宿主校验写回，宿主回推的真实值会覆盖本地副本
    const uiSt = { msg: "" };

    /** 修改设置：先改本地副本，再通知宿主写回；focusKey 用于重绘后还原键盘焦点 */
    function setCfg(patch, focusKey) {
      Object.assign(state.usage.config, patch);
      uiSt.msg = "";
      post({ type: "saveSetting", patch });
      act(() => {}, focusKey);
    }

    /** 设置块：标题 + 说明 + 内容 */
    function pane(cls, title, desc, ...kids) {
      return h("section", { class: "g-card " + cls }, h("h2", { text: title }), h("div", { class: "g-s g-pane-desc", text: desc }), kids);
    }

    /** 字段清单：勾选、上移 / 下移、摘要预览；key 为配置键（titleFields 等），kind 为 title / usage（取字段显示名） */
    function fieldList(key, kind) {
      const c = state.usage.config;
      const list = Array.isArray(c[key]) ? c[key] : [];
      const nm = (id) => (c.names && c.names[kind] && c.names[kind][id]) || id;
      const rows = list.map((f, i) => {
        const fk = `st:${key}:c${i}`;
        const check = h("input", { type: "checkbox", checked: f.on, "data-f": fk, on: { change: (e) => setCfg({ [key]: list.map((x, j) => (j === i ? { id: x.id, on: e.target.checked } : x)) }, fk) } });
        const mv = (d, text, label) => {
          const j = i + d;
          const dis = j < 0 || j >= list.length;
          // 移动后焦点跟着这一项走；这一项到了边界、同方向按钮被禁用时，焦点落到反方向按钮
          const edge = j === 0 || j === list.length - 1;
          const letter = (d < 0) !== edge ? "u" : "d";
          return h("button", { type: "button", class: "g-btn", disabled: dis, "aria-label": `${label} ${nm(f.id)}`, "data-f": `st:${key}:${d < 0 ? "u" : "d"}${i}`, on: { click: () => { const next = list.slice(); [next[i], next[j]] = [next[j], next[i]]; setCfg({ [key]: next }, `st:${key}:${letter}${j}`); } } }, text);
        };
        return h("div", { class: "g-frow" }, h("label", {}, check, nm(f.id)), mv(-1, "↑", t("mon.g.stMoveUp")), mv(1, "↓", t("mon.g.stMoveDown")));
      });
      const on = list.filter((f) => f.on).map((f) => nm(f.id));
      // 返回单个容器节点：h 只会把子数组展开一层，直接返回数组会被当成文本
      return h("div", {}, rows, h("div", { class: "g-s g-pane-prev", text: on.length ? t("mon.g.stPreview", { list: on.join(" · ") }) : t("mon.g.stNone") }));
    }

    function buildSettings() {
      const gate = usageGate();
      if (gate) return h("div", { class: "g-view" }, gate);
      const c = state.usage.config;
      if (!c) return h("div", { class: "g-view" }, h("section", { class: "g-card" }, h("div", { class: "g-empty", text: t("mon.g.unavailable") })));
      const sg = (aria, list, cur, key) => seg(aria, list, cur, (id) => setCfg({ [key]: id }, `st:${key}:${id}`), `st:${key}`);
      const enable = h("label", { class: "g-check" }, h("input", { type: "checkbox", checked: c.enabled, "data-f": "st:enabled", on: { change: (e) => setCfg({ enabled: e.target.checked }, "st:enabled") } }), t("mon.g.stEnableLabel"));
      const styles = [["a", t("mon.g.stStyleA")], ["b", t("mon.g.stStyleB")], ["c", t("mon.g.stStyleC")], ["d", t("mon.g.stStyleD")]];
      const units = [["cn", t("mon.g.stUnitCn")], ["en", t("mon.g.stUnitEn")]];
      const places = [["titlebar", t("mon.g.stPlTitlebar")], ["model", t("mon.g.stPlModel")], ["composer", t("mon.g.stPlComposer")], ["dock", t("mon.g.stPlDock")]];
      // 恢复默认：只重置摘要设置，不动价目；默认值由宿主下发
      const reset = () => {
        const d = JSON.parse(JSON.stringify(c.defaults || {}));
        Object.assign(c, d);
        post({ type: "saveSetting", patch: d });
        act(() => { uiSt.msg = t("mon.g.stResetDone"); }, "st:reset");
      };
      // 界面语言只有 IDE 能改（走宿主的语言选择器）
      const langPane = ctx.host === "ide" ? pane("c4", t("mon.g.stLangTitle"), t("mon.g.stLangDesc"), h("button", { type: "button", class: "g-btn", on: { click: () => post({ type: "pickLanguage" }) } }, t("side2.languageTitle"))) : null;
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, h("span", { class: "g-note", text: t("mon.g.stNote") })),
        h("div", { class: "g-bento" },
          pane("c4", t("mon.g.stEnableTitle"), t("mon.g.stEnableDesc"), enable),
          pane("c4", t("mon.g.stStyleTitle"), t("mon.g.stStyleDesc"), sg(t("mon.g.stStyleTitle"), styles, c.style, "style")),
          pane("c4", t("mon.g.stUnitTitle"), t("mon.g.stUnitDesc"), sg(t("mon.g.stUnitTitle"), units, c.unit, "unit")),
          langPane,
          pane(langPane ? "c8" : "c12", t("mon.g.stPlaceTitle"), t("mon.g.stPlaceDesc"), sg(t("mon.g.stPlaceTitle"), places, c.clientPlacement, "clientPlacement")),
          pane("c6", t("mon.g.stFieldsIdeTitle"), t("mon.g.stFieldsDesc"), fieldList("titleFields", "title")),
          pane("c6", t("mon.g.stFieldsIdeUsage"), t("mon.g.stFieldsDesc"), fieldList("usageFields", "usage")),
          pane("c6", t("mon.g.stFieldsClTitle"), t("mon.g.stFieldsDescCl"), fieldList("clientTitleFields", "title")),
          pane("c6", t("mon.g.stFieldsClUsage"), t("mon.g.stFieldsDescCl"), fieldList("clientUsageFields", "usage")),
          pane("", t("mon.g.stResetTitle"), t("mon.g.stResetDesc"), h("div", { class: "g-actions" }, h("button", { type: "button", class: "g-btn pri", "data-f": "st:reset", on: { click: reset } }, t("mon.g.stReset")), h("span", { class: "g-s", "aria-live": "polite", text: uiSt.msg })))));
    }

    // ---- 页面 07 会话监控浮层 ----
    // 与聊天页点开摘要位后的浮窗同款内容；数据全部取自本机真实采样，额度没有数据源，这里不画
    const uiMo = { r: "session", open: { live: true, comp: true, turns: false, model: false } };

    const fmtClock = (ms) => {
      if (!ms) return "—";
      const d = new Date(ms);
      const p = (n) => String(n).padStart(2, "0");
      return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
    };

    /** 可折叠分区：折叠状态记在 uiMo.open 里，后台轮询重绘后不会弹回默认状态 */
    function fold(key, title, small, ...kids) {
      return h("details", { open: uiMo.open[key], on: { toggle: (e) => { uiMo.open[key] = e.target.open; } } },
        h("summary", {}, ic("chev"), title, small ? h("small", { class: "g-s g-sum-small", text: small }) : null),
        h("div", { class: "g-det-body" }, kids));
    }

    const tile = (k, v, s) => h("div", { class: "g-tile" }, h("div", { class: "g-k", text: k }), h("div", { class: "g-v sm", text: v }), h("div", { class: "g-s", text: s || "" }));
    const moEmpty = (text) => h("div", { class: "g-center g-s", text });

    /** Token 构成：只有缓存口径明确为「不计入输入」时才画堆叠条，口径未知只列数字，不相加 */
    function compBlock(i, c, o, stackable) {
      return h("div", {},
        stackable ? stackBar([{ cls: "g-fill-in", v: i || 0 }, { cls: "g-fill-cache", v: c || 0 }, { cls: "g-fill-out", v: o || 0 }], t("mon.g.compTitle")) : null,
        h("div", { class: "g-legend" }, legendItem("g-sw-in", t("mon.inputTokens"), i), legendItem("g-sw-cache", t("mon.cacheRead"), c), legendItem("g-sw-out", t("mon.outputTokens"), o)),
        stackable ? null : h("div", { class: "g-s", text: t("mon.groupedTrendNote") }));
    }

    /** 本会话范围：请求数、缓存命中、平均耗时、输出，加 Token 构成与逐轮柱图 */
    function moSessionBody(snap) {
      const tt = snap.totals || {};
      const live = h("div", { class: "g-tiles" },
        tile(t("mon.g.metricReq"), Core.formatCount(tt.requestCount), ""),
        tile(t("mon.g.hitTitle"), pct(tt.cacheHitRate), ""),
        tile(t("mon.g.moAvgLat"), Core.formatMs(tt.avgLatencyMs), ""),
        tile(t("mon.outputTokens"), fmtTok(tt.outputTokens), ""));
      const trend = Array.isArray(snap.trend) ? snap.trend : [];
      let turns = moEmpty(t("mon.trendEmpty"));
      if (trend.length && snap.trendMode === "stacked") {
        const mx = Math.max(1, ...trend.map((d) => (d.input || 0) + (d.cacheRead || 0) + (d.output || 0)));
        const bw = 300 / trend.length;
        const bars = trend.map((d, i) => {
          let y = 58;
          return [["g-fill-in", d.input], ["g-fill-cache", d.cacheRead], ["g-fill-out", d.output]].map(([cls, v]) => {
            const hh = ((v || 0) / mx) * 56;
            y -= hh;
            return svgEl("rect", { class: cls, x: (i * bw + 1).toFixed(1), y: y.toFixed(1), width: Math.max(1, bw - 2).toFixed(1), height: hh.toFixed(1), rx: 1.5 });
          });
        });
        // svgEl 的子节点只展开一层，所以先把每根柱子的三段展平成一维再传入
        turns = svgEl("svg", { class: "g-svg-block", viewBox: "0 0 300 60", role: "img", "aria-label": t("mon.trendTitle") },
          svgEl("line", { class: "g-axis", x1: 0, y1: 58.5, x2: 300, y2: 58.5 }), bars.flat());
      } else if (trend.length) {
        turns = h("div", { class: "g-s", text: t("mon.groupedTrendNote") });
      }
      return [
        fold("live", t("mon.g.moLive"), "", live),
        fold("comp", t("mon.g.compTitle"), "", compBlock(tt.inputTokens, tt.cacheReadTokens, tt.outputTokens, snap.cacheIncludedInInput === false)),
        fold("turns", t("mon.g.moTurns"), t("mon.g.moTurnsSub", { n: trend.length }), turns),
      ];
    }

    /** 今天 / 近 N 天范围：请求数、缓存命中、折算费用、Token 合计，加 Token 构成与按模型 */
    function moPeriodBody(per) {
      const tot = per.totals || {};
      const live = h("div", { class: "g-tiles" },
        tile(t("mon.g.metricReq"), Core.formatCount(per.reqs), ""),
        tile(t("mon.g.hitTitle"), pct(hitRate(tot.cache, tot.input)), ""),
        tile(t("mon.g.costTitle"), usd(per.cost), per.costPartial ? t("mon.g.moCostPartial") : t("mon.g.costRef")),
        tile(t("mon.g.thTokens"), fmtTok(tot.total), ""));
      const rows = Array.isArray(per.byModel) ? per.byModel : [];
      const list = rows.length
        ? rows.map((r) => h("div", { class: "g-row" },
            h("span", { class: "g-trunc g-mono", text: r.model }),
            h("span", { text: `${fmtTok(r.total)} · ${tot.total > 0 ? pct((r.total / tot.total) * 100) : "—"} · ${usd(r.costUsd)}` })))
        : moEmpty(t("mon.noData"));
      return [
        fold("live", t("mon.g.moLive"), "", live),
        fold("comp", t("mon.g.compTitle"), "", compBlock(tot.input, tot.cache, tot.output, true)),
        fold("model", t("mon.g.moByModel"), t("mon.g.moByModelSub", { n: rows.length }), list),
      ];
    }

    function buildPopover() {
      const s = uiMo;
      const RG = [["session", t("mon.g.moSession")], ["today", t("mon.g.rangeToday")], ["d3", t("mon.g.rangeD3")], ["d7", t("mon.g.rangeD7")], ["d30", t("mon.g.rangeD30")]];
      const snap = state.monitor && state.monitor.snapshot;
      const u = state.usage;
      let body;
      let stamp = null;
      if (s.r === "session") {
        if (snap) { body = moSessionBody(snap); stamp = snap.sampledAt; } else body = moEmpty(t("mon.g.noSession"));
      } else {
        const per = u && u.available && u.periods && u.periods.periods ? u.periods.periods[s.r] : null;
        if (per) { body = moPeriodBody(per); stamp = u.periods.sampledAt; } else body = moEmpty(u ? t("mon.g.unavailable") : t("mon.loading"));
      }
      return h("div", { class: "g-frame" },
        h("div", { class: "g-frame-hd" }, ic("ring"), h("b", { text: t("mon.panelTitle") })),
        seg(t("mon.g.rangeAria"), RG, s.r, (id) => act(() => { s.r = id; }, `mo:r:${id}`), "mo:r"),
        body,
        h("div", { class: "g-frame-ft" }, h("span", { class: "g-s", text: stamp ? t("mon.g.moUpdated", { time: fmtClock(stamp) }) : "—" }), refBadge()));
    }

    function buildPopoverPage() {
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, h("span", { class: "g-note", text: t("mon.g.moNote") })),
        buildPopover(),
        h("p", { class: "g-s g-pane-desc", text: t("mon.g.moQuotaNote") }));
    }

    // ---- 页面 04 账号与额度（示例数据） ----
    // 额度来自宿主聊天页自己的接口，监控页取不到：本页只用明确标注的示例数据，不代表真实额度
    const SAMPLE_QUOTA = [
      { key: "gemini", five: { p: 94, min: 190 }, wk: { p: 77, min: 5800 } },
      { key: "other", five: { p: 100, min: 0 }, wk: { p: 88, min: 5900 } },
      { key: "demo", five: { p: 38, min: 80 }, wk: { p: 12, min: 2900 } },
    ];

    /** 剩余分钟数格式化成「X 天 Y 小时」或「X 小时 Y 分」；0 表示未使用，无需重置 */
    function fmtReset(min) {
      if (!min) return t("mon.g.acNoReset");
      const d = Math.floor(min / 1440);
      const hh = Math.floor((min % 1440) / 60);
      return d > 0 ? t("mon.g.acResetD", { d, h: hh }) : t("mon.g.acResetH", { h: hh, m: min % 60 });
    }

    /** 单条额度：档位文字加图标加进度条，不只靠颜色 */
    function quotaRow(label, q) {
      const tn = quotaTone(q.p);
      const remain = t("mon.g.acRemain", { p: q.p });
      return h("div", { class: "g-qrow" },
        h("div", { class: "g-qhead" }, h("b", { text: label }), tone(tn, tn === "ok" ? "check" : "alert", `${toneText(tn)} · ${remain}`)),
        meter(q.p, tn, `${label} ${remain}`),
        h("div", { class: "g-s", text: t("mon.g.acReset", { time: fmtReset(q.min) }) }));
    }

    function buildAccount() {
      const names = { gemini: "Gemini", other: t("mon.g.acGroupOther"), demo: t("mon.g.acGroupDemo") };
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, exampleBadge(), h("span", { class: "g-note", text: t("mon.g.acNote") })),
        h("div", { class: "g-bento" }, SAMPLE_QUOTA.map((g) => card("c6", "dual", names[g.key], "",
          quotaRow(t("mon.g.acFive"), g.five), quotaRow(t("mon.g.acWeek"), g.wk)))),
        h("p", { class: "g-s g-pane-desc", text: t("mon.g.acTones") }));
    }

    // ---- 页面 08 摘要位 ----
    // 摘要位在聊天页里的排布预览：数值取自本机真实采样；额度与上下文来自宿主聊天页，监控页取不到，所以不列
    const uiSm = { w: 420, pop: null, sty: "pill" };
    const SM_WIDTHS = [300, 360, 420, 484, 560, 720];

    function buildSummaryPage() {
      const gate = usageGate();
      if (gate) return h("div", { class: "g-view" }, gate);
      const s = uiSm;
      const today = state.usage.periods && state.usage.periods.periods ? state.usage.periods.periods.today : null;
      const tot = today ? today.totals : null;
      const sess = state.monitor && state.monitor.snapshot ? state.monitor.snapshot.totals : null;
      // 摘要项按优先级排列：宽度不够时从末尾起收进「+N」；没有数据的项显示「—」
      const items = [
        { l: t("mon.g.smToday"), v: tot ? fmtTok(tot.total) : "—" },
        { l: t("mon.g.smCost"), v: today ? usd(today.cost) : "—" },
        { l: t("mon.g.smHit"), v: tot ? pct(hitRate(tot.cache, tot.input)) : "—" },
        { l: t("mon.g.smSession"), v: sess ? `${fmtTok(sess.inputTokens)} / ${fmtTok(sess.outputTokens)}` : "—" },
        { l: t("mon.g.smReqs"), v: today ? Core.formatCount(today.reqs) : "—" },
      ];
      // 按字符估算每项占宽：中文约 13px、其余约 7.8px，胶囊样式再加内边距
      const cw = (x) => [...String(x)].reduce((a, ch) => a + (ch.charCodeAt(0) > 255 ? 13 : 7.8), 0);
      const wid = (it) => cw(it.l) + cw(it.v) + (s.sty === "pill" ? 34 : 14);
      const fit = (room) => { let sum = 0; let n = 0; for (const it of items) { const x = wid(it); if (sum + x > room) break; sum += x; n += 1; } return n; };
      const one = (it) => h("span", { class: s.sty === "pill" ? "g-chip g-sm-it" : "g-sm-it" }, it.l + " ", h("b", { text: it.v }));
      // 三种放置位置：res 是该行里其它固定内容占去的宽度
      const PL = [
        ["titlebar", t("mon.g.stPlTitlebar"), 170, h("b", { class: "g-trunc g-sm-grow", text: t("mon.g.smPhTitle") }), null],
        ["model", t("mon.g.stPlModel"), 200, h("span", { class: "g-sm-it", text: t("mon.g.smPhModel") }), null],
        ["composer", t("mon.g.stPlComposer"), 160, h("span", { class: "g-sm-grow" }), h("span", { class: "g-chip g-sm-it", text: t("mon.g.smPhSend") })],
      ];
      const rows = PL.map(([k, title, res, pre, post]) => {
        const n = fit(s.w - res);
        const shown = items.slice(0, n);
        const hid = items.slice(n);
        const more = hid.length ? h("button", { type: "button", class: "g-btn g-sm-it", "aria-expanded": String(s.pop === k), "aria-label": t("mon.g.smMoreAria", { n: hid.length }), "data-f": `sm:p${k}`, on: { click: () => act(() => { s.pop = s.pop === k ? null : k; }, `sm:p${k}`) } }, `+${hid.length}`) : null;
        const pop = hid.length && s.pop === k ? h("div", { class: "g-pop" }, h("b", { text: t("mon.g.smInPop") }), " " + hid.map((it) => `${it.l} ${it.v}`).join(" · ")) : null;
        return card("", "", title, t("mon.g.smShown", { n: shown.length, m: items.length }),
          h("div", { class: `g-bx g-w${s.w}` }, h("div", { class: "g-sm-line" }, pre, h("span", { class: k === "model" ? "g-sm-set tight" : "g-sm-set" }, shown.map(one)), more, post), pop));
      });
      const dock = card("", "", t("mon.g.smDock"), t("mon.g.smDockSub"),
        h("div", { class: "g-frame nar" }, items.map((it) => h("div", { class: "g-row" }, h("span", { text: it.l }), h("b", { text: it.v })))));
      const bar = h("div", { class: "g-bar" },
        seg(t("mon.g.smWidth"), SM_WIDTHS.map((w) => [w, `${w}px`]), s.w, (id) => act(() => { s.w = id; }, `sm:w:${id}`), "sm:w"),
        seg(t("mon.g.smStyleAria"), [["pill", t("mon.g.smPill")], ["text", t("mon.g.smText")]], s.sty, (id) => act(() => { s.sty = id; }, `sm:sy:${id}`), "sm:sy"),
        h("span", { class: "g-note", text: t("mon.g.smNote") }), refBadge());
      return h("div", { class: "g-view" }, bar, h("div", { class: "g-stack-v" }, rows, dock));
    }

    // ---- 页面 09 任务进度（示例数据） ----
    // 任务进度要解析步骤清单（会读到对话正文），与「不读正文」的约定冲突：本页只用明确标注的示例数据
    const uiTk = { k: "run", open: true };

    /** 三种示例状态：进行中 / 全部完成 / 没有步骤清单；步骤名也走词条，三种语言下都不会露出别的语言 */
    function sampleTask(kind) {
      const steps = [
        { n: t("mon.g.tkS1"), s: "done", sec: 3.1 },
        { n: t("mon.g.tkS2"), s: "done", sec: 5.9 },
        { n: t("mon.g.tkS3"), s: "done", sec: 2.4 },
        { n: t("mon.g.tkS4"), s: "run", sec: null },
        { n: t("mon.g.tkS5"), s: "todo", sec: null },
      ];
      const title = t("mon.g.tkSampleTitle");
      if (kind === "none") return { title, steps: [], running: "run_command", elapsed: "1:12", tools: 6 };
      if (kind === "done") return { title, steps: steps.map((x, i) => ({ ...x, s: "done", sec: x.sec === null ? (i === 3 ? 4.7 : 1.8) : x.sec })), running: "", elapsed: "8:40", tools: 34 };
      return { title, steps, running: "", elapsed: "0:38", tools: 9 };
    }

    function buildTask() {
      const s = uiTk;
      const KS = [["run", t("mon.g.tkRun")], ["done", t("mon.g.tkDone")], ["none", t("mon.g.tkNone")]];
      const d = sampleTask(s.k);
      const n = d.steps.length;
      const dn = d.steps.filter((x) => x.s === "done").length;
      const pc = n ? Math.round((dn / n) * 100) : null;
      const cur = d.steps.find((x) => x.s === "run");
      const head = n && dn === n ? t("mon.g.tkAllDone") : t("mon.g.tkDoing", { name: n ? (cur ? cur.n : "—") : d.running });
      const IC = { done: ["check", t("mon.g.tkStDone"), "ok"], run: ["spin", t("mon.g.tkStRun"), "low"], todo: ["circle", t("mon.g.tkStTodo"), ""] };
      const list = n
        ? h("ul", { class: "g-steps" }, d.steps.map((x) => {
            const i = IC[x.s];
            return h("li", {}, tone(i[2], i[0], i[1]), h("span", { class: "g-trunc", text: x.n }), h("span", { class: "sec", text: x.sec === null ? "—" : `${x.sec}s` }));
          }))
        : h("div", { class: "g-s g-pane-desc" }, t("mon.g.tkNoSteps"), " ", h("span", { class: "g-mono", text: d.running }));
      // 示例额度：与「账号与额度」页同一份示例数据；偏低 / 告急时加警示图标，不只靠颜色
      const gn = ["Gemini", t("mon.g.acGroupOther")];
      const quota = SAMPLE_QUOTA.slice(0, 2).map((g, i) => h("div", { class: "g-tk-q" }, h("b", { class: "g-sm-grow", text: gn[i] }),
        [[t("mon.g.tkQ5"), g.five.p], [t("mon.g.tkQW"), g.wk.p]].map(([k, p]) => h("span", { class: "g-chip" }, quotaTone(p) === "ok" ? null : ic("alert"), `${k} ${p}%`))));
      const ringLabel = n ? t("mon.g.tkRingAria", { done: dn, total: n, p: pc }) : t("mon.g.tkRingNone");
      const frame = h("div", { class: "g-frame nar" },
        h("div", { class: "g-tk-hd" }, h("b", { text: t("mon.g.nav.tk") }), h("span", { class: "g-chip", text: n ? `${dn} / ${n}` : "—" }),
          h("button", { type: "button", class: "g-btn g-push", "aria-expanded": String(s.open), "data-f": "tk:tg", on: { click: () => act(() => { s.open = !s.open; }, "tk:tg") } }, s.open ? t("ui.collapse") : t("ui.expand"))),
        s.open
          ? h("div", {},
              h("div", { class: "g-tk-main" }, ring(pc, ringLabel), h("div", { class: "g-tk-txt" }, h("b", { text: head }), h("div", { class: "g-s", text: d.title }))),
              list,
              h("div", { class: "g-tk-ft g-s" }, h("span", { text: t("mon.g.tkTools", { n: d.tools }) }), h("span", { text: t("mon.g.tkElapsed", { time: d.elapsed }) })))
          : h("div", { class: "g-s g-pane-desc", text: `${head} · ${t("mon.g.tkElapsed", { time: d.elapsed })}` }),
        h("div", { class: "g-tk-qbox" }, h("div", { class: "g-s", text: t("mon.g.tkQuota") }), quota));
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, exampleBadge(),
          seg(t("mon.g.tkStateAria"), KS, s.k, (id) => act(() => { s.k = id; }, `tk:k:${id}`), "tk:k"),
          h("span", { class: "g-note", text: t("mon.g.tkNote") })),
        frame);
    }

    // ---- 页面 10 子智能体（示例数据） ----
    // 子智能体的模型、上下文与 Token 要读宿主的子会话记录，监控页没有这个数据源：本页只用明确标注的示例数据
    const uiSa = { open: null, empty: false };
    const SAMPLE_CTX_LIMIT = 983000;
    const SAMPLE_SUBS = [
      { key: "1", st: "done", model: "Carbon", full: "gemini-4-carbon", ctx: 18.4, i: 42000, c: 1200000, o: 18000, tps: 63.5, dur: "3:20", price: [4, 0.2, 20], err: false },
      { key: "2", st: "run", model: "Neon", full: "gemini-4-neon", ctx: 9.2, i: 8000, c: 310000, o: 4200, tps: 71, dur: "1:05", price: [3, 0.15, 15], err: false },
      { key: "3", st: "fail", model: "Hydrogen", full: "gemini-4-hydrogen", ctx: 97, i: 15000, c: 90000, o: 800, tps: null, dur: "0:42", price: [1.5, 0.075, 7.5], err: true },
    ];
    /** 示例费用：按示例价目折算，仅用于演示版式 */
    const subCost = (x) => (x.i * x.price[0] + x.c * x.price[1] + x.o * x.price[2]) / 1e6;

    function buildSubagents() {
      const s = uiSa;
      const titles = { 1: t("mon.g.saT1"), 2: t("mon.g.saT2"), 3: t("mon.g.saT3") };
      const IC = { done: ["check", t("mon.g.saDone"), "ok"], run: ["spin", t("mon.g.saRun"), "low"], fail: ["x", t("mon.g.saFail"), "crit"] };
      const list = s.empty ? [] : SAMPLE_SUBS;
      const toggle = (i) => act(() => { s.open = s.open === i ? null : i; }, `sa:r${i}`);
      const rows = list.map((x, i) => {
        const ico = IC[x.st];
        const open = s.open === i;
        const tn = ctxTone(x.ctx);
        const warn = tn === "ok" ? null : ic("alert");
        const detail = open
          ? h("div", { class: "g-s g-sa-det" },
              h("div", { text: titles[x.key] }),
              h("div", {}, `${t("mon.model")}: `, h("span", { class: "g-mono", text: x.full })),
              h("div", {}, t("mon.g.saCtx", { used: fmtTok(Math.round((SAMPLE_CTX_LIMIT * x.ctx) / 100)), limit: fmtTok(SAMPLE_CTX_LIMIT), p: pct(x.ctx) }), " ", tn === "ok" ? null : tone(tn, "alert", toneText(tn))),
              meter(x.ctx, tn, `${t("mon.g.saCtxAria")} ${pct(x.ctx)}`),
              h("div", { text: t("mon.g.saTokens", { i: fmtTok(x.i), c: fmtTok(x.c), o: fmtTok(x.o) }) }),
              h("div", { text: t("mon.g.saSpeed", { tps: x.tps === null ? "—" : `${x.tps} tok/s`, dur: x.dur }) }),
              h("div", { text: t("mon.g.saCost", { cost: usd(subCost(x)) }) }),
              x.err ? tone("crit", "x", t("mon.g.saErrReason")) : null)
          : null;
        // 整行可点：Enter / 空格同样展开，重绘后焦点还给这一行
        const row = h("div", { class: "g-sa-row", role: "button", tabindex: "0", "aria-expanded": String(open), title: titles[x.key], "data-f": `sa:r${i}`, on: { click: () => toggle(i), keydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(i); } } } },
          tone(ico[2], ico[0], ico[1]), h("span", { class: "g-trunc g-sm-grow", text: titles[x.key] }), h("span", { class: "g-chip", text: x.model }), h("span", { class: "g-mono" }, warn, pct(x.ctx)));
        return h("div", {}, row, detail);
      });
      const tok = list.reduce((a, x) => a + x.i + x.c + x.o, 0);
      const sum = list.reduce((a, x) => a + subCost(x), 0);
      const body = list.length
        ? rows.concat(h("div", { class: "g-s g-pane-desc", text: t("mon.g.saTotal", { n: list.length, tok: fmtTok(tok), cost: usd(sum) }) }))
        : [h("div", { class: "g-s g-center" }, ic("bot"), " ", t("mon.g.saEmpty"))];
      const frame = h("div", { class: "g-frame nar g-sa-frame" },
        h("div", { class: "g-sa-hd" }, ic("bot"), h("b", { text: t("mon.g.nav.sa") }), h("span", { class: "g-chip", text: String(list.length) })),
        body);
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, exampleBadge(),
          seg(t("mon.g.saStateAria"), [[false, t("mon.g.saList")], [true, t("mon.g.saNoList")]], s.empty, (id) => act(() => { s.empty = id; s.open = null; }, `sa:e:${id}`), "sa:e"),
          h("span", { class: "g-note", text: t("mon.g.saNote") }), refBadge()),
        frame);
    }

    // ---- 页面 11 侧栏进行中会话（示例数据） ----
    // 侧栏顶部「进行中的会话」分组要读宿主侧栏的页面结构与状态，监控页取不到：本页只用明确标注的示例数据
    const uiSd = { has: true, sel: null };
    const SAMPLE_SESS = [
      { key: "1", st: "run", proj: "atlas-web", time: "4:12", sub: 2 },
      { key: "2", st: "run", proj: "demo-api", time: "1:08", sub: 0 },
      { key: "3", st: "wait", proj: "atlas-web", time: "0:36", sub: 1 },
      { key: "4", st: "done", proj: "atlas-web", time: "2:03", sub: 0 },
    ];

    function buildSidebarSessions() {
      const s = uiSd;
      const titles = { 1: t("mon.g.sdT1"), 2: t("mon.g.sdT2"), 3: t("mon.g.sdT3"), 4: t("mon.g.sdT4") };
      const ST = { run: ["spin", t("mon.g.saRun"), "low"], wait: ["pause", t("mon.g.sdWait"), "crit"], done: ["check", t("mon.g.sdJustDone"), "ok"] };
      const timeText = (x) => (x.st === "run" ? t("mon.g.sdRunFor", { time: x.time }) : x.st === "wait" ? t("mon.g.sdWaitFor", { time: x.time }) : t("mon.g.sdFinished", { time: x.time }));
      const list = s.has ? SAMPLE_SESS : [];
      const active = list.filter((x) => x.st !== "done").length;
      const pick = (i) => act(() => { s.sel = i; }, `sd:s${i}`);
      const items = list.map((x, i) => {
        const st = ST[x.st];
        return h("div", { class: "g-ss", "data-s": x.st, role: "button", tabindex: "0", "data-f": `sd:s${i}`, on: { click: () => pick(i), keydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); pick(i); } } } },
          h("div", { class: "g-ss-top" }, h("b", { class: "g-trunc g-sm-grow", text: titles[x.key] }), tone(st[2], st[0], st[1])),
          h("div", { class: "g-s g-ss-meta" }, h("span", {}, ic("folder"), " " + x.proj), h("span", { text: timeText(x) }), h("span", { class: "g-push", text: t("mon.g.sdSub", { n: x.sub }) })),
          x.st === "wait" ? h("div", { class: "g-ss-warn" }, tone("crit", "alert", t("mon.g.sdNeedConfirm"))) : null);
      });
      const group = list.length
        ? h("div", { class: "g-sd-grp" }, h("div", { class: "g-sd-hd" }, h("b", { text: t("mon.g.sdTitle") }), h("span", { class: "g-chip g-push", text: t("mon.g.sdActive", { n: active }) })), items)
        : null;
      // 背景示意：按项目分组的会话列表，不属于要呈现的功能，只用来说明分组出现的位置
      const BG = [["atlas-web", [[t("mon.g.sdB1"), "9m"], [t("mon.g.sdB2"), "35m"]]], ["docs-site", [[t("mon.g.sdB3"), "18h"]]]];
      const bg = BG.map(([p, l]) => h("div", {}, h("div", { class: "g-s g-sd-proj" }, ic("folder"), " " + p), l.map((x) => h("div", { class: "g-row g-sd-bg" }, h("span", { class: "g-trunc", text: x[0] }), h("span", { text: x[1] })))));
      const note = !s.has ? t("mon.g.sdEmptyNote") : s.sel === null ? t("mon.g.sdHint") : t("mon.g.sdJumped", { title: titles[SAMPLE_SESS[s.sel].key] });
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, exampleBadge(),
          seg(t("mon.g.sdStateAria"), [[true, t("mon.g.sdHas")], [false, t("mon.g.sdNone")]], s.has, (id) => act(() => { s.has = id; s.sel = null; }, `sd:h:${id}`), "sd:h"),
          h("span", { class: "g-note", text: t("mon.g.sdNote") })),
        h("div", { class: "g-frame nar" }, group, h("div", { class: "g-s", text: t("mon.g.sdBg") }), bg),
        h("div", { class: "g-s g-pane-desc", "aria-live": "polite", text: note }));
    }

    // ==== SECTION:pages-next ====

    /** 页面 id → 渲染函数；尚未实现的页面由 monitor.js 回落到旧板块 */
    const builders = { ov: buildOverview, rq: buildRequests, er: buildErrors, ac: buildAccount, pr: buildPrices, st: buildSettings, mo: buildPopoverPage, sm: buildSummaryPage, tk: buildTask, sa: buildSubagents, sd: buildSidebarSessions };
    // ==== SECTION:export ====
    // ic 一并导出：monitor.js 的图标轨与页头要用同一套图标
    return { builders, ic };
  }

  win.AGPMonitorPages = { create };
})();
