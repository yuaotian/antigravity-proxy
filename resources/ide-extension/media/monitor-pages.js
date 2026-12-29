// @ts-check
/**
 * 方案 G「极光图标轨」监控页：各页面渲染（IDE Webview 与桌面 MCP App 共用同一份，随 monitor.js 一起加载）。
 *
 * 约束：
 * - 零内联 style="" 属性、零内联脚本：进度与柱图用 SVG 属性，热力图强度用离散档位 class；
 * - 缺失数据显示「—」，实测 0 显示「0」，两者不混用；
 * - 实时额度、步骤与子调用受各自数据源限制；未接入时的示例独立展示并常驻徽标，绝不混入真实列表；
 * - 只依赖 monitor.js 经 create(ctx) 传入的 h / svgEl / t / state / post，本文件不直接触碰宿主 API。
 */
(function () {
  "use strict";

  /** @type {any} */
  const win = window;

  /**
   * @param {{ h: Function, svgEl: Function, t: (key: string, params?: Record<string, any>) => string, state: any, post: (msg: any) => void, Core: any, host: string, rerender: () => void, openSession: (candidate:any) => void, selectSubagent: (id:string) => void }} ctx
   */
  function create(ctx) {
    const { h, svgEl, state, post, Core, rerender } = ctx;
    const t = ctx.t;
    const AccountCore = win.AGPAccountCore;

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
      // 语义优化（提示词优化）：四角星
      spark: [P("M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.7 1.8 1.8.7-1.8.7L19 21l-.7-1.8-1.8-.7 1.8-.7z")],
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
    // 条形不用「viewBox + preserveAspectRatio=none」拉伸：那样 rx 会随宽高比被横向放大，
    // 长条两端变成细长的椭圆尖头。改为百分比宽高（坐标即 CSS 像素），圆角交给 CSS 的 rx（见 monitor.css .g-meter-svg）。
    /** 进度条：p 为 0-100，tn 为 ok / low / high / crit */
    function meter(p, tn, label) {
      const w = Math.max(0, Math.min(100, Number(p) || 0));
      return svgEl("svg", { class: "g-meter-svg", role: "img", "aria-label": label, "data-t": tn },
        svgEl("rect", { class: "g-svg-trk", x: 0, y: 0, width: "100%", height: "100%" }),
        svgEl("rect", { class: "fill", x: 0, y: 0, width: `${w}%`, height: "100%" }));
    }
    /** 堆叠条：parts 为 [{ cls, v }]，按占比横向排布；总量为 0 时只显示底轨。分段不带圆角，外轮廓由裁剪成胶囊形的底轨决定 */
    function stackBar(parts, label) {
      const total = parts.reduce((s, p) => s + (p.v || 0), 0);
      let x = 0;
      const rects = parts.map((p) => {
        const w = total > 0 ? ((p.v || 0) / total) * 100 : 0;
        const r = svgEl("rect", { class: p.cls, x: `${x.toFixed(2)}%`, y: 0, width: `${w.toFixed(2)}%`, height: "100%" });
        x += w;
        return r;
      });
      return svgEl("svg", { class: "g-meter-svg g-stack-svg", role: "img", "aria-label": label },
        svgEl("rect", { class: "g-svg-trk", x: 0, y: 0, width: "100%", height: "100%" }), rects);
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
    const ui = { ov: { r: "today", mt: "tokens", day: null, hourDate: null, hour: 0 } };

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
      // 只有错误而没有任何 Token 计数时，聚合器的 total 也可能是 0；这里与实测零分开。
      if (mt === "tokens" && d.input === null && d.cache === null && d.output === null) return null;
      const value = mt === "cost" ? d.cost : mt === "req" ? d.reqs : d.total;
      return Number.isFinite(value) ? value : null;
    }

    function fmtMetric(mt, v) {
      if (v === null || v === undefined) return "—";
      return mt === "cost" ? usd(v) : mt === "req" ? String(Math.round(v)) : fmtTok(v);
    }

    /** 只汇总窗口内已观测的活动日：空白日的零不豁免活跃日缺价；峰值只在有实数的活动日中挑。 */
    function trendStats(days, metric) {
      let total = 0, active = 0, known = 0, partial = false, peak = null;
      for (const day of days) {
        if (!day.has || !day.reqs) continue;
        active += 1;
        const value = dayVal(day, metric);
        if (value === null) { partial = true; continue; }
        known += 1;
        total += value;
        if (metric === "cost" && day.costPartial) partial = true;
        if (!peak || value > peak.value) peak = { date: day.date, value };
      }
      return { total: !days.length || (active > 0 && !known) ? null : total, active, partial, peak };
    }

    /** 24 格都占满图高，零柱也可命中。鼠标、触摸、键盘更新同一读数，不重新计算概览或重建 DOM。 */
    function hourlyChart(day) {
      const values = day.hourly;
      if (!Array.isArray(values) || values.length !== 24) return null;
      const s = ui.ov;
      const max = Math.max(1, ...values.filter(Number.isFinite));
      const hour = (i) => String(i).padStart(2, "0");
      const describe = (i) => t("mon.g.hourReadout", { date: day.date, hour: hour(i), n: Core.formatCount(values[i]) });
      const saved = s.hourDate === day.date ? s.hour : null;
      const hint = t("mon.g.hourHint");
      const readout = h("div", { class: "g-hour-readout", role: "status", text: saved === null ? hint : describe(saved) });
      let selected = saved === null ? 0 : saved;
      const buttons = values.map((count, i) => {
        const label = describe(i);
        const select = () => {
          buttons[selected].tabIndex = -1;
          buttons[selected].setAttribute("aria-pressed", "false");
          buttons[i].tabIndex = 0;
          buttons[i].setAttribute("aria-pressed", "true");
          selected = i; s.hourDate = day.date; s.hour = i;
          readout.textContent = label;
        };
        return h("button", { class: "g-hour-bin", type: "button", tabindex: i === selected ? 0 : -1, "aria-pressed": String(saved === i),
          "aria-label": label, title: label, "data-f": `h:${day.date}:${i}`, on: {
            pointerenter: () => { readout.textContent = label; },
            focus: select, click: select,
            keydown: (e) => {
              const to = { ArrowLeft: Math.max(0, i - 1), ArrowRight: Math.min(23, i + 1), Home: 0, End: 23 }[e.key];
              if (to !== undefined) { e.preventDefault(); buttons[to].focus(); }
            },
          } }, svgEl("svg", { "aria-hidden": "true" },
            // 同进度条：百分比定位 + CSS 像素圆角，柱顶不再被拉伸成椭圆
            Number.isFinite(count) ? svgEl("rect", { class: "g-hr-bar", x: "10%", width: "80%", y: `${(100 - 95 * count / max).toFixed(2)}%`, height: `${(95 * count / max).toFixed(2)}%` }) : null));
      });
      return h("div", { class: "g-day-hours" }, h("b", { text: t("mon.g.dayHours") }),
        h("div", { class: "g-hour-scroll" }, h("div", { class: "g-hour-bars", role: "group", "aria-label": t("mon.g.dayHoursAria"),
          on: { pointerleave: () => { readout.textContent = s.hourDate === day.date ? describe(s.hour) : hint; } } }, buttons)), readout);
    }

    /** 图例项：色块 + 文案 + 数值 */
    function legendItem(cls, label, v) {
      return h("span", {}, h("b", { class: cls }), `${label} ${fmtTok(v)}`);
    }

    // ---- 页面 01 概览 ----
    function buildOverview() {
      const gate = usageGate();
      // 「当前会话活动」卡已从概览移除：会话概览弹层已有同类信息，概览只看用量（浮层页仍保留该卡）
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
      // 热力图回溯时间更长；两份统计共享会话，不能把缺时间戳的数量直接相加。
      const unk = (u.daily && u.daily.unknownTs) || (u.periods && u.periods.unknownTs) || 0;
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
                m.level ? h("span", { class: "g-lv", "data-l": m.level.toLowerCase(), text: m.level }) : null,
                // 口径 A：内置模型的语义优化消耗已并入区间合计，行尾带「语义优化」标签区分
                r.opt ? h("span", { class: "g-opt-tag", text: t("mon.g.optTag") }) : null)),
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
      const vals = days.map((d) => dayVal(d, s.mt));
      const max = Math.max(0, ...vals.filter(Number.isFinite));
      // 用数据宿主给出的自然日键而非浏览器时区；跨日刷新时也保持用户选择的日期，而非旧数组下标。
      const dateObj = (date) => new Date(date + "T00:00:00Z");
      const pad = days.length ? dateObj(days[0].date).getUTCDay() : 0;
      const dd = days.find((d) => d.date === s.day) || days[days.length - 1];
      const pickDay = (date) => act(() => { s.day = date; }, `d:${date}`);
      const dateLabel = (d, value) => `${d.date}: ${fmtMetric(s.mt, value)}${s.mt === "cost" && d.costPartial ? " · " + t("mon.g.knownOnly") : ""}`;
      const cells = [];
      for (let i = 0; i < pad; i += 1) cells.push(h("span", { class: "g-heat-pad", "aria-hidden": "true" }));
      days.forEach((d, i) => {
        const lv = heatLevel(vals[i], max);
        const label = dateLabel(d, vals[i]);
        cells.push(h("button", {
          type: "button", class: `g-heat-cell${vals[i] === null ? " g-no-value" : lv ? ` l${lv}` : ""}`, "aria-pressed": String(d === dd), "aria-label": label, title: label, "data-f": `d:${d.date}`,
          tabindex: d === dd ? 0 : -1, on: { click: () => pickDay(d.date), keydown: (e) => {
            const offset = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 }[e.key];
            if (offset !== undefined) { e.preventDefault(); pickDay(days[Math.max(0, Math.min(days.length - 1, i + offset))].date); }
          } },
        }));
      });
      // 月份和星期跟随界面语言，但从宿主的日期键算，绝不把日期移到相邻一天。
      const locale = document.documentElement.lang || undefined;
      const monthFmt = new Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
      const weekFmt = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
      const months = [];
      let lastMonth = "";
      for (let i = 0; i < days.length + pad; i += 7) {
        const date = days[Math.max(0, i - pad)].date;
        const month = date.slice(0, 7);
        months.push(h("span", { text: month !== lastMonth ? monthFmt.format(dateObj(date)) : "" }));
        lastMonth = month;
      }
      const weekdays = Array.from({ length: 7 }, (_, i) => h("span", { text: i % 2 === 0 ? weekFmt.format(new Date(Date.UTC(2024, 0, 7 + i))) : "" }));
      const dayKids = [];
      // 所选日的语义优化（宿主按本地自然日分桶）：内置已并入当天合计，第三方单独列出
      const optDay = dd && u.optimizer && Array.isArray(u.optimizer.daily) ? u.optimizer.daily.find((x) => x.date === dd.date) || null : null;
      if (dd) {
        if (!dd.has) {
          dayKids.push(h("div", { class: "g-s", text: t("mon.g.dayEmpty") }));
          if (optDay) dayKids.push(optDayBand(optDay));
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
          const row = (label, val) => h("div", { class: "g-day-stat" }, h("span", { class: "g-s", text: label }), h("b", { text: val }));
          dayKids.push(
            h("div", { class: "g-day-stats" },
              row(t("mon.g.metricTokens"), fmtTok(dayVal(dd, "tokens"))),
              row(t("mon.g.metricReq"), t("mon.g.dayReqs", { n: Core.formatCount(dd.reqs), e: Core.formatCount(dd.errors) })),
              row(t("mon.g.dayHit"), pct(hitRate(dd.cache, dd.input))),
              row(t("mon.g.dayCost"), usd(dd.cost) + (dd.costPartial ? " · " + t("mon.g.knownOnly") : "")),
              row(t("mon.g.dayPeakCtx"), pct(dd.peakCtx)),
              row(t("mon.g.dayTtft"), dd.avgTtft === null || dd.avgTtft === undefined ? "—" : Core.formatMs(dd.avgTtft))),
            h("div", { class: "g-day-models" }, h("b", { text: t("mon.g.compTitle") }),
              stackBar([{ cls: "g-fill-in", v: dd.input }, { cls: "g-fill-cache", v: dd.cache }, { cls: "g-fill-out", v: dd.output }], t("mon.g.compTitle")),
              h("div", { class: "g-legend" }, legendItem("g-sw-in", t("mon.inputTokens"), dd.input),
                legendItem("g-sw-cache", t("mon.cacheRead"), dd.cache), legendItem("g-sw-out", t("mon.outputTokens"), dd.output))));
          if (dl.length) {
            dayKids.push(h("div", { class: "g-day-models" }, h("b", { text: t("mon.g.dayModels") }),
              stackBar(dl.map(([, g]) => ({ cls: g.cls, v: g.total })), t("mon.g.dayModels")),
              h("div", { class: "g-legend" }, dl.map(([name, g]) => h("span", {}, h("b", { class: g.cls }), name)))));
          }
          dayKids.push(hourlyChart(dd));
          if (optDay) dayKids.push(optDayBand(optDay));
        }
      }
      const calendar = h("div", { class: "g-calendar-scroll" }, h("div", { class: "g-months", "aria-hidden": "true" }, months),
        h("div", { class: "g-heat", role: "group", "aria-label": t("mon.g.heatAria", { weeks: 20 }) }, cells));
      // 窄栏默认选中今天时也要看得见该格；仅移动日历内部横轴，不抢焦点或改变页面纵向位置。
      requestAnimationFrame(() => {
        if (!calendar.isConnected || calendar.scrollWidth <= calendar.clientWidth) return;
        const selected = calendar.querySelector('[aria-pressed="true"]');
        if (!selected) return;
        const r = selected.getBoundingClientRect(), box = calendar.getBoundingClientRect();
        if (r.right > box.right - 3) calendar.scrollLeft += r.right - box.right + 3;
        else if (r.left < box.left + 3) calendar.scrollLeft += r.left - box.left - 3;
      });
      const heat = card("c7 g-history", "grid", t("mon.g.heatTitle"), t("mon.g.heatSub", { weeks: 20 }),
        seg(t("mon.g.metricAria"), MT, s.mt, (id) => act(() => { s.mt = id; }, `m:${id}`), "m"),
        h("div", { class: "g-calendar" }, h("div", { class: "g-weekdays", "aria-hidden": "true" }, weekdays), calendar),
        h("div", { class: "g-cal-foot g-s" }, h("span", { text: t("mon.g.heatHint") }), h("span", { class: "g-heat-scale" },
          t("mon.g.lowUsage"), [0, 1, 2, 3, 4, 5].map((n) => h("i", { class: `g-heat-cell l${n}`, "aria-hidden": "true" })), t("mon.g.highUsage"),
          h("i", { class: "g-heat-cell g-no-value", "aria-hidden": "true" }), t("mon.g.unknownValue"))));
      // 将所选日从高矮不一的左右卡中移出：宽屏利用整行，窄栏自然按摘要、模型、小时顺序排列。
      const detail = dd ? card("g-day", "layers", t("mon.g.dayTitle", { date: dd.date }), "", dayKids[0],
        dayKids.length > 1 ? h("div", { class: "g-day-bands" }, dayKids.slice(1)) : null) : null;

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
      const stats = trendStats(last, s.mt);
      // 悬停提示：每个有值的日子一组 <g class="g-tp">（透明命中带 + 竖线 + 圆点 + 提示框），显示由 monitor.css 的 :hover / :focus 控制；
      // 不用内联 style、不挂全局监听，重绘时随 DOM 重建；提示框画在 SVG 内，点在右半边时翻到点的左侧，避免被裁切
      const step = last.length > 1 ? 300 / (last.length - 1) : 300;
      const tips = trendPoints.map((pt) => {
        const text = dateLabel(last[pt.dayIdx], pt.value);
        const tw = Math.min(298, Math.round(text.length * 5.4 + 12));
        const tx = Math.max(1, Math.min(299 - tw, pt.x > 150 ? pt.x - tw - 6 : pt.x + 6));
        const ty = pt.y < 30 ? pt.y + 6 : pt.y - 22;
        const x0 = Math.max(0, pt.x - step / 2);
        const x1 = Math.min(300, pt.x + step / 2);
        return svgEl("g", { class: "g-tp", tabindex: "0", role: "img", "aria-label": text, "data-f": `trend:${pt.date}` },
          svgEl("rect", { class: "g-tp-hit", x: x0.toFixed(1), y: 0, width: (x1 - x0).toFixed(1), height: 80 }),
          svgEl("line", { class: "g-tp-guide", x1: pt.x, y1: 0, x2: pt.x, y2: 78 }),
          svgEl("circle", { class: "g-tp-dot", cx: pt.x, cy: pt.y, r: 3 }),
          svgEl("g", { class: "g-tp-tip" },
            svgEl("rect", { x: tx.toFixed(1), y: ty.toFixed(1), width: tw, height: 16, rx: 4 }),
            svgEl("text", { x: (tx + 6).toFixed(1), y: (ty + 11.5).toFixed(1) }, text)));
      });
      const trend = card("c5 g-trend", "timer", t("mon.g.trendTitle"), mName,
        svgEl("svg", { class: "g-svg-block", viewBox: "0 0 300 80", role: "group", "aria-label": t("mon.g.trendAria", { metric: mName }) },
          svgEl("line", { class: "g-axis", x1: 0, y1: 78, x2: 300, y2: 78 }),
          dstr ? svgEl("path", { class: "g-line-path", d: dstr.trim() }) : null,
          tips),
        last.length ? h("div", { class: "g-date-range g-s" }, h("span", { text: last[0].date }), h("span", { text: last[last.length - 1].date })) : null,
        h("dl", { class: "g-trend-stats" },
          h("div", {}, h("dt", { text: t("mon.g.observedTotal") }), h("dd", { text: fmtMetric(s.mt, stats.total) })),
          h("div", {}, h("dt", { text: t("mon.g.activeDays") }), h("dd", { text: last.length ? String(stats.active) : "—" })),
          h("div", {}, h("dt", { text: t("mon.g.peakDay") }), h("dd", {}, stats.peak ? h("button", { class: "g-peak-link", type: "button", title: t("mon.g.peakLink"),
            on: { click: () => pickDay(stats.peak.date) } }, fmtMetric(s.mt, stats.peak.value), h("small", { text: stats.peak.date })) : "—"))),
        stats.partial ? h("div", { class: "g-s", text: t("mon.g.knownOnly") }) : null);

      return h("div", { class: "g-view" }, bar, h("div", { class: "g-bento" }, hero, reqCard, hitCard, comp, priceCard, table, optCard(u.optimizer, s.r, rangeName), heat, trend, detail));
    }

    // ---- 概览：语义优化（提示词优化）----
    /** 「N 次 · Token · $」一行；费用缺价时显示无匹配价目 @param {any} g */
    /** 耗时：不足 1 秒用 ms，10 分钟内用秒（一位小数），更长用分钟；语义优化一次常是几十秒到几分钟，统一写成 ms 难读 @param {number | null | undefined} ms */
    const fmtSpan = (ms) => (ms === null || ms === undefined || !Number.isFinite(ms) ? "—" : ms < 1000 ? `${Math.round(ms)} ms` : ms < 600000 ? `${(ms / 1000).toFixed(1)} s` : `${(ms / 60000).toFixed(1)} min`);
    const optLine = (g) => t("mon.g.dayOptVal", { n: Core.formatCount(g.runs), t: (g.estimated ? "≈" : "") + fmtTok(g.total), c: g.cost === null || g.cost === undefined ? t("mon.g.optNoPrice") : (g.costApprox ? "≈" : "") + usd(g.cost) });

    /** 一个来源（内置 / 第三方）的一栏：标题 + 是否计入合计、四项指标、按模型明细 @param {"builtin" | "custom"} pv @param {any} g @param {any[]} models */
    function optCol(pv, g, models) {
      const head = h("div", { class: "g-opt-h" }, h("span", { class: `g-opt-dot ${pv}` }), t(pv === "custom" ? "mon.g.optCustom" : "mon.g.optBuiltin"),
        h("span", { class: `g-opt-badge ${pv}`, text: t(pv === "custom" ? "mon.g.optSeparate" : "mon.g.optCounted") }));
      if (!g || !(g.runs > 0 || g.total > 0)) return h("div", { class: "g-opt-col" }, head, h("div", { class: "g-s", text: t("mon.g.optNone") }));
      const ap = g.estimated ? "≈" : "";
      const stat = (label, value, sub) => h("div", {}, h("b", { text: value }), h("span", { class: "g-s", text: label }), sub ? h("span", { class: "g-s", text: sub }) : null);
      const okRate = g.runs > 0 ? (g.ok / g.runs) * 100 : null;
      const rows = models.filter((r) => (r.pv === "custom") === (pv === "custom")).slice(0, 6);
      return h("div", { class: "g-opt-col" }, head,
        h("div", { class: "g-opt-stats" },
          stat(t("mon.g.optRuns"), Core.formatCount(g.runs), t("mon.g.optOk", { p: pct(okRate) })),
          stat(t("mon.g.metricTokens"), ap + fmtTok(g.total), t("mon.g.optCalls", { n: Core.formatCount(g.calls) })),
          stat(t("mon.g.costTitle"), g.cost === null || g.cost === undefined ? "—" : (g.costApprox ? "≈" : ap) + usd(g.cost), g.cost === null || g.cost === undefined ? t("mon.g.optNoPrice") : g.costCatalog ? t("mon.g.optCatalogShort") : g.costPartial ? t("mon.g.knownOnly") : ""),
          stat(t("mon.g.optTime"), fmtSpan(g.ms), g.runs > 0 ? t("mon.g.optAvg", { v: fmtSpan(g.ms / g.runs) }) : "")),
        stackBar([{ cls: "g-fill-in", v: g.input }, { cls: "g-fill-cache", v: g.cache }, { cls: "g-fill-out", v: g.output }], t("mon.g.compTitle")),
        rows.length ? h("ul", { class: "g-opt-models" }, rows.map((r) => h("li", {},
          h("span", { class: "g-mono", text: r.model, title: r.model }),
          h("span", { text: `${Core.formatCount(r.reqs)} · ${r.est ? "≈" : ""}${fmtTok(r.total)}` }),
          h("b", { text: r.costUsd === null || r.costUsd === undefined ? "—" : (r.costApprox ? "≈" : "") + usd(r.costUsd) })))) : null);
    }

    /**
     * 「语义优化」总统计卡：随顶部时间范围切换，内置（已计入上方费用、Token 与模型表）与第三方（单独计算）左右两栏。
     * 宿主没有提供数据（旧版宿主 / 账本读取失败）或近 30 天都没用过语义优化时不显示（不给从不使用的用户常驻一张空卡）；
     * 近 30 天用过、但所选区间没有记录时显示空态。
     * @param {any} opt usage.optimizer @param {string} key 区间 @param {string} rangeName
     */
    function optCard(opt, key, rangeName) {
      if (!opt || !opt.d30 || !opt.d30.runs) return null;
      const a = opt[key];
      if (!a || !a.runs) return card("", "spark", t("mon.g.optTitle"), rangeName, h("div", { class: "g-s", text: t("mon.g.optEmpty") }));
      const bp = a.byProvider || { builtin: a, custom: null };
      const models = Array.isArray(a.byModel) ? a.byModel : [];
      const notes = [t("mon.g.optNote"), bp.custom && bp.custom.costCatalog ? t("mon.g.optCatalog") : "", a.estimated ? t("mon.g.optEst") : ""].filter(Boolean);
      return card("g-opt", "spark", t("mon.g.optTitle"), rangeName,
        h("div", { class: "g-opt-cols" }, optCol("builtin", bp.builtin, models), optCol("custom", bp.custom, models)),
        notes.map((x) => h("div", { class: "g-s", text: x })));
    }

    /** 日详情里的语义优化一栏：内置 / 第三方各一行 @param {any} d usage.optimizer.daily 的一天 */
    function optDayBand(d) {
      const bp = d.byProvider || {};
      const line = (pv) => {
        const g = bp[pv];
        return h("div", { class: "g-opt-day" }, h("span", { class: `g-opt-dot ${pv}` }), h("span", { text: t(pv === "custom" ? "mon.g.optCustom" : "mon.g.optBuiltin") }),
          h("b", { text: g && g.runs > 0 ? optLine(g) : t("mon.g.optNone") }));
      };
      return h("div", { class: "g-day-models" }, h("b", { text: t("mon.g.dayOpt") }), line("builtin"), line("custom"),
        h("div", { class: "g-s", text: t("mon.g.optDayNote") }));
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
    const uiRq = { q: "", mm: "", rs: "", lim: 8, why: null, copied: "", key: "", expanded: new Set() };
    /**
     * 全部请求默认展示滚动 30 天元数据；只有首次自动选日允许回退，手选日期保持不变。
     * chat 为聊天请求元数据，opt 为语义优化请求摘要（均来自宿主，页面不直接读库）。
     */
    const uiRqAll = { on: true, date: "", q: "", kind: "", ok: "", days: null, chat: null, opt: null, loading: false,
      initialDate: true, fellBack: false, calendar: false, requestId: 0, daysPartial: false, optTruncated: false,
      item: null, itemMeta: null, itemId: "", itemKey: "", returnFocus: "", tab: "sum", copied: "" };
    // 单轮聊天轨迹：默认开启，打开聊天行即向宿主取数（本地库只读）
    const uiTr = { on: false, key: "", loading: false, item: null };
    // 语言服务器会话内容（用户输入与助手最终回复）：与轨迹同开同关；只读回环接口
    const uiAg = { on: false, key: "", loading: false, state: null };
    const pad2 = (n) => String(n).padStart(2, "0");
    /** 本地自然日键 YYYYMMDD（与宿主请求日志一致） */
    const todayKey = () => { const d = new Date(); return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`; };
    /** 时刻 HH:MM:SS，缺失显示「—」 @param {number|null|undefined} ms */
    const clock = (ms) => { if (!Number.isFinite(ms)) return "—"; const d = new Date(ms); return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`; };
    /** 日期键显示成 MM-DD @param {string} k */
    const dayLabel = (k) => (/^\d{8}$/.test(k) ? `${k.slice(4, 6)}-${k.slice(6, 8)}` : k);

    const rqFullDate = (date) => {
      if (!/^\d{8}$/.test(date)) return date;
      return new Date(Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6)))
        .toLocaleDateString(document.documentElement.lang, { year: "numeric", month: "2-digit", day: "2-digit" });
    };

    // 合并错误页时保留单条失败请求的数值与复制操作；不要读取错误正文。
    function errorResult(r, badge) {
      const text = ["ID: " + r.id, t("mon.model") + ": " + (r.model || "—"),
        t("mon.inputTokens") + ": " + Core.formatCount(r.inputTokens), t("mon.outputTokens") + ": " + Core.formatCount(r.outputTokens),
        t("mon.cacheRead") + ": " + Core.formatCount(r.cacheReadTokens), t("mon.g.rqThLat") + ": " + Core.formatMs(r.latencyMs)].join("\n");
      const copy = async () => {
        if (ctx.host === "ide") { post({ type: "copy", text }); return; }
        const key = uiRq.key;
        try { await navigator.clipboard.writeText(text); if (key === uiRq.key) uiRq.copied = r.id; }
        catch { if (key === uiRq.key) uiRq.copied = "!" + r.id; }
        if (key === uiRq.key) rerender();
      };
      return h("details", { class: "g-request-error", open: uiRq.expanded.has(r.id), on: { toggle: (e) => {
        if (e.currentTarget.isConnected) e.currentTarget.open ? uiRq.expanded.add(r.id) : uiRq.expanded.delete(r.id);
      } } }, h("summary", { "data-f": "rq:detail:" + r.id }, badge), h("pre", { text }),
      h("button", { type: "button", class: "g-btn", on: { click: copy }, "data-f": "rq:copy:" + r.id, "aria-live": "polite" },
        ic("copy"), uiRq.copied === r.id ? t("mon.g.erCopied") : uiRq.copied === "!" + r.id ? t("mon.g.erCopyFail") : t("mon.g.erCopy")));
    }

    /** 按自然日回溯，避免夏令时使日期重复或缺失。 */
    function requestDates() {
      const now = new Date();
      now.setHours(0, 0, 0, 0);
      return Array.from({ length: 30 }, (_, n) => {
        const d = new Date(now); d.setDate(d.getDate() - 29 + n);
        return "" + d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate());
      });
    }

    function recentRqDay() {
      const dates = new Set(requestDates());
      return (uiRqAll.days || []).filter((d) => dates.has(d.date) && d.count > 0).map((d) => d.date).sort().at(-1) || "";
    }

    function rqModeBar() {
      return h("div", { class: "g-bar g-rq-modes" },
        seg(t("mon.g.rqMode"), [["all", t("mon.g.rqModeAll")], ["session", t("mon.g.rqModeSession")]], uiRqAll.on ? "all" : "session", (id) => openRqMode(id === "all"), "rq:mode"));
    }

    function openRqMode(all, paint = true) {
      uiRqAll.on = all;
      if (all) {
        if (!uiRqAll.date) uiRqAll.date = todayKey();
        reloadRqAll(paint);
      } else {
        uiRqAll.requestId += 1;
        if (paint) rerender();
      }
    }

    /** 一次取完整的限量元数据，搜索/类型/状态只筛本地快照，不留下服务端旧筛选子集。 */
    function reloadRqAll(paint = true) {
      const s = uiRqAll;
      if (!s.on) return;
      if (!s.date) s.date = todayKey();
      s.loading = true;
      s.item = null; s.itemMeta = null; s.itemId = ""; s.itemKey = "";
      uiTr.on = false; uiTr.key = ""; uiTr.item = null;
      uiAg.on = false; uiAg.key = ""; uiAg.state = null;
      post({ type: "getRequestsDay", date: s.date, q: "", kind: "", ok: "", requestId: ++s.requestId });
      if (paint) rerender();
    }

    function pickRqDay(date) {
      const s = uiRqAll;
      s.initialDate = false; s.fellBack = false; s.calendar = false;
      if (s.date !== date) { s.chat = null; s.opt = null; }
      s.date = date;
      reloadRqAll();
    }

    /** 只处理当前请求；首次自动选择的今天确实为空才退到最近有记录日。 */
    function applyRequestsDay(msg) {
      const s = uiRqAll;
      const date = String(msg.date || s.date || "");
      if (!s.on || (s.date && date !== s.date) || (Number.isSafeInteger(msg.requestId) && msg.requestId !== s.requestId)) return;
      const initial = s.initialDate;
      s.initialDate = false;
      s.date = date;
      s.chat = msg.chat || null;
      s.opt = Array.isArray(msg.opt) ? msg.opt : null;
      if (Array.isArray(msg.days)) s.days = msg.days;
      s.daysPartial = msg.daysPartial === true || !Array.isArray(msg.days);
      s.optTruncated = msg.optTruncated === true;
      s.loading = false;
      const knownEmpty = Array.isArray(s.chat?.rows) && s.chat.rows.length === 0 && s.opt?.length === 0;
      if (initial && date === todayKey() && knownEmpty && !s.daysPartial && !s.chat.truncated && !s.optTruncated && !s.q && !s.kind && !s.ok) {
        const latest = recentRqDay();
        if (latest && latest !== date) {
          s.date = latest; s.fellBack = true; s.chat = null; s.opt = null;
          reloadRqAll();
          return;
        }
      }
      rerender();
    }

    function rqDialogProps(name, close) {
      return { role: "dialog", "aria-modal": "true", "data-modal": name,
        "aria-label": t(name === "calendar" ? "mon.g.rqCalendar" : "mon.g.rqDetail"),
        on: { cancel: (e) => { e.preventDefault(); close(); }, click: (e) => {
          if (e.target !== e.currentTarget) return;
          const r = e.currentTarget.getBoundingClientRect();
          if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) close();
        } } };
    }

    function rqCalendar() {
      const s = uiRqAll;
      if (!s.calendar) return null;
      const dates = requestDates();
      const days = new Map((s.days || []).map((d) => [d.date, d]));
      const max = Math.max(0, ...(s.days || []).map((d) => Number(d.count) || 0));
      const close = () => { s.calendar = false; rerender(); document.querySelector('[data-f="rq:calendar"]')?.focus({ preventScroll: true }); };
      const cells = dates.map((date) => {
        const day = days.get(date);
        const complete = day?.complete === true && !s.daysPartial;
        const count = day && Number.isFinite(day.count) ? day.count : 0;
        const display = complete ? String(count) : count > 0 ? "≥" + count : "—";
        const label = t("mon.g.rqDayTip", { date: rqFullDate(date), requests: display, sessions: day?.conversations ?? "—" }) + (complete ? "" : " · " + t("mon.g.rqHistoryGap"));
        return h("button", { type: "button", class: "g-heat-cell g-rq-day l" + heatLevel(count, max) + (!complete && !count ? " g-no-value" : ""),
          "aria-pressed": String(date === s.date), "aria-label": label, title: label, "data-f": "rq:day:" + date,
          on: { click: () => pickRqDay(date) } }, h("b", { text: dayLabel(date) }), h("span", { text: display }));
      });
      const first = dates[0];
      const pad = (new Date(Number(first.slice(0, 4)), Number(first.slice(4, 6)) - 1, Number(first.slice(6))).getDay() + 6) % 7;
      const weekday = new Intl.DateTimeFormat(document.documentElement.lang, { weekday: "short" });
      const latest = recentRqDay();
      return h("dialog", { ...rqDialogProps("calendar", close), class: "g-rq-calendar" },
        h("div", { class: "g-rq-dh" }, h("b", { text: t("mon.g.rqCalendar") }), h("span", { class: "g-sp" }),
          h("button", { type: "button", class: "g-btn", "aria-label": t("common.close"), "data-f": "rq:cal-close", on: { click: close } }, ic("x"))),
        h("div", { class: "g-rq-cal-body" },
          h("div", { class: "g-s", text: rqFullDate(first) + " — " + rqFullDate(dates.at(-1)) }),
          h("div", { class: "g-rq-calendar-grid", role: "group", "aria-label": t("mon.g.rqCalendar") },
            Array.from({ length: 7 }, (_, i) => h("span", { class: "g-rq-weekday", text: weekday.format(new Date(2024, 0, 1 + i)) })),
            Array.from({ length: pad }, () => h("span", { "aria-hidden": "true" })), cells),
          h("p", { class: "g-s", text: t("mon.g.rqHistoryGap") }),
          h("div", { class: "g-bar" },
            h("button", { type: "button", class: "g-btn", "data-f": "rq:today", on: { click: () => pickRqDay(todayKey()) } }, t("mon.g.rqToday")),
            h("button", { type: "button", class: "g-btn", disabled: !latest, "data-f": "rq:latest", on: { click: () => { if (latest) pickRqDay(latest); } } }, t("mon.g.rqLatest")))));
    }

    /** 宿主回包：单条语义优化请求的完整请求与响应（已脱敏、限长） */
    function applyRequestItem(msg) {
      const id = String(msg.id || "");
      if (!id || id !== uiRqAll.itemId || (msg.date && msg.date !== uiRqAll.date)) return;
      uiRqAll.item = msg.item ? { ...msg.item, title: uiRqAll.itemMeta?.title || "" }
        : uiRqAll.itemMeta ? { ...uiRqAll.itemMeta, metadataOnly: true } : null;
      uiRqAll.itemKey = id;
      rerender();
    }

    function buildRequests() {
      // 「全部请求」独立于会话绑定；显式从会话入口跳来时仍使用当前会话模式。
      if (uiRqAll.on) return buildRequestsAll();
      const gate = sessionGate();
      if (gate) return h("div", { class: "g-view" }, rqModeBar(), gate);
      const snap = state.monitor.snapshot;
      const reqs = Array.isArray(snap.requests) ? snap.requests : [];
      const drops = Core.annotateCacheDrops(reqs, snap.cacheIncludedInInput);
      const s = uiRq;
      if (s.key !== snap.key) { Object.assign(s, { key: snap.key, why: null, copied: "", lim: 8, q: "", mm: "", rs: "" }); s.expanded.clear(); }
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
          h("td", { class: "l" }, r.status === "error" && res ? errorResult(r, tone(res[0], res[1], res[2])) : res ? tone(res[0], res[1], res[2]) : "—"),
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
        rqModeBar(),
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


    /** 打开某条请求的详情抽屉：聊天只有元数据，语义优化再向宿主取完整请求与响应 */
    function openRqItem(kind, row) {
      uiRqAll.item = kind === "chat" ? { kind: "chat", row } : null;
      uiRqAll.itemMeta = kind === "opt" ? row : null;
      uiRqAll.returnFocus = "rq:row:" + (kind === "opt" ? row.id : row.sid + ":" + row.gen);
      uiRqAll.calendar = false;
      uiRqAll.itemId = kind === "opt" ? String(row.id || "") : "";
      uiRqAll.itemKey = "";
      uiRqAll.tab = "sum";
      uiRqAll.copied = "";
      if (kind === "opt" && row.bodyAvailable === false) {
        uiRqAll.item = { ...row, metadataOnly: true };
        uiRqAll.itemKey = uiRqAll.itemId;
      }
      // 单轮轨迹默认开启；换一条请求立即向宿主取数，取消勾选即停止
      const isChat = kind === "chat";
      uiTr.on = isChat;
      uiTr.loading = isChat;
      uiTr.item = null;
      uiTr.key = isChat ? `${row.sid}:${row.gen}` : "";
      uiAg.on = isChat;
      uiAg.loading = isChat;
      uiAg.state = null;
      uiAg.key = isChat ? String(row.sid || "") : "";
      rerender();
      if (isChat) {
        post({ type: "getChatTurn", sessionId: row.sid, gen: row.gen });
        post({ type: "getAgentState", sessionId: row.sid, startMs: row.startMs, endMs: row.endMs });
      } else if (kind === "opt" && uiRqAll.itemId && row.bodyAvailable !== false) post({ type: "getRequestLogItem", date: uiRqAll.date, id: uiRqAll.itemId });
    }

    function closeRqItem() {
      const focusKey = uiRqAll.returnFocus;
      uiRqAll.item = null;
      uiRqAll.itemMeta = null;
      uiRqAll.itemId = "";
      uiRqAll.itemKey = "";
      uiTr.on = false;
      uiTr.loading = false;
      uiTr.item = null;
      uiTr.key = "";
      uiAg.on = false;
      uiAg.loading = false;
      uiAg.state = null;
      uiAg.key = "";
      rerender();
      const el = Array.from(document.querySelectorAll("[data-f]")).find((node) => node.getAttribute("data-f") === focusKey);
      el?.focus({ preventScroll: true });
    }

    /** 宿主回包：语言服务器会话内容；迟到或与当前行不一致的结果直接丢弃 */
    function applyAgentState(msg) {
      if (!uiAg.on || !uiAg.key) return;
      if (String(msg.sessionId || "") !== uiAg.key) return;
      uiAg.state = msg.state || null;
      uiAg.loading = false;
      rerender();
    }

    /** 宿主回包：单轮轨迹；迟到或与当前行不一致的结果直接丢弃 */
    function applyChatTurn(msg) {
      if (!uiTr.on || !uiTr.key) return;
      if (`${msg.sessionId}:${msg.gen}` !== uiTr.key) return;
      uiTr.item = msg.item || null;
      uiTr.loading = false;
      rerender();
    }

    /** 勾选/取消：勾选时才向宿主取数；取消即丢弃已取到的内容 */
    function setChatTurn(on) {
      uiTr.on = on;
      uiTr.item = null;
      uiTr.loading = false;
      uiAg.on = on;
      uiAg.state = null;
      uiAg.loading = false;
      const cur = uiRqAll.item && uiRqAll.item.kind === "chat" ? uiRqAll.item.row : null;
      if (on && cur) {
        uiTr.key = `${cur.sid}:${cur.gen}`;
        uiTr.loading = true;
        uiAg.key = String(cur.sid || "");
        uiAg.loading = true;
        post({ type: "getChatTurn", sessionId: cur.sid, gen: cur.gen });
        post({ type: "getAgentState", sessionId: cur.sid, startMs: cur.startMs, endMs: cur.endMs });
      }
      rerender();
    }

    /** 单轮轨迹渲染：用户输入 + 思考摘要 + 工具调用/结果 + 错误；字段已在宿主侧脱敏限长 */
    function chatTraceBody(cur) {
      const item = uiTr.key === `${cur.sid}:${cur.gen}` ? uiTr.item : null;
      if (uiTr.loading) return h("p", { class: "g-s", text: t("mon.loading") });
      if (!item) return h("p", { class: "g-s", text: t("mon.g.trNone") });
      const pre = (text) => h("pre", { class: "g-tr-pre", text });
      const block = (label, text, truncated) => (text ? h("div", { class: "g-tr-block" },
        h("span", { class: "g-rq-role", text: label }), pre(text), truncated ? h("p", { class: "g-s", text: t("mon.g.trTruncated") }) : null) : null);
      return h("div", { class: "g-tr" },
        item.user ? block(t("mon.g.trUser"), item.user.text, item.user.truncated) : null,
        item.steps && item.steps.length ? h("div", { class: "g-tr-steps" }, item.steps.map((s) => {
          const title = [s.name, s.status].filter(Boolean).join(" · ") || `#${s.idx}`;
          return h("details", { class: "g-tr-step" }, h("summary", {}, h("b", { class: "g-mono", text: title }), h("span", { class: "g-s", text: `#${s.idx}` })),
            block(t("mon.g.trThought"), s.thought, s.thoughtTruncated),
            block(t("mon.g.trArgs"), s.args, s.argsTruncated),
            block(t("mon.g.trResult"), s.result, s.resultTruncated),
            block(t("mon.g.trError"), s.error, s.errorTruncated));
        })) : h("p", { class: "g-s", text: t("mon.g.trNone") }));
    }

    /** 语言服务器会话内容：按时间匹配本轮的用户输入与助手最终回复（本地库没有助手正文） */
    function agentReplyBody(cur) {
      const st = uiAg.key === String(cur.sid || "") ? uiAg.state : null;
      if (uiAg.loading) return h("p", { class: "g-s", text: t("mon.g.agReading") });
      if (!st || st.ok !== true) return h("p", { class: "g-s", text: t("mon.g.agUnavailable") });
      const user = st.user || null;
      const reply = st.reply || null;
      if (!user && !reply) return h("p", { class: "g-s", text: t("mon.g.agNone") });
      const pre = (text) => h("pre", { class: "g-tr-pre", text });
      return h("div", { class: "g-tr" },
        user ? h("div", { class: "g-tr-block" }, h("span", { class: "g-rq-role", text: t("mon.g.agUser") }), pre(user.text),
          user.truncated ? h("p", { class: "g-s", text: t("mon.g.trTruncated") }) : null) : null,
        reply ? h("div", { class: "g-tr-block" }, h("span", { class: "g-rq-role", text: t("mon.g.agReply") }), pre(reply.text),
          reply.truncated ? h("p", { class: "g-s", text: t("mon.g.trTruncated") }) : null,
          reply.thinking ? h("details", { class: "g-tr-step" }, h("summary", {}, t("mon.g.agThinking")), pre(reply.thinking)) : null) : null);
    }

    /** 复制给 AI 排错的精简 Markdown（只含已脱敏的请求与响应摘要） */
    function rqCopyText(item) {
      if (!item) return "";
      const lines = [
        `# ${t("mon.g.rqDetail")}`,
        `- ${t("mon.g.thModel")}: ${item.model || "—"} (${item.provider || "—"})`,
        `- ${t("mon.g.rqThStart")}: ${clock(item.at)} · ${t("mon.g.rqThEnd")}: ${clock(item.endAt)} · ${t("mon.g.rqThLat")}: ${Core.formatMs(item.ms)}`,
        `- ${t("mon.g.rqStatus")}: HTTP ${item.status || "—"}${item.err ? " · " + item.err : ""}`,
        `- ${t("mon.g.rqHost")}: ${item.host || "—"} · ${item.protocol || "—"}`,
        `- ${t("mon.g.rqSid")}: ${item.sid || "—"} · conv ${item.conv || "—"} · #${item.turn || 0}`,
        `- usage: in ${Core.formatCount(item.usage && item.usage.input)} / cache ${Core.formatCount(item.usage && item.usage.cache)} / out ${Core.formatCount(item.usage && item.usage.output)}`,
      ];
      if (item.req) lines.push("", "## request", "```", String(item.req.system || "").slice(0, 4000), "```");
      if (item.res && item.res.text) lines.push("", "## response", "```", String(item.res.text).slice(0, 4000), "```");
      return lines.join("\n");
    }

    function rqCopy(item) {
      const text = rqCopyText(item?.metadataOnly ? { ...item, req: null, res: null } : item);
      if (ctx.host === "ide") { post({ type: "copy", text }); return; }
      Promise.resolve(navigator.clipboard.writeText(text)).then(() => { uiRqAll.copied = "ok"; rerender(); }).catch(() => { uiRqAll.copied = "fail"; rerender(); });
    }

    /** 详情抽屉：概要 / 对话 / 原始 / 事件流 四个页签；聊天请求明确说明正文不可得 */
    function rqDrawer() {
      const cur = uiRqAll.item && uiRqAll.item.kind === "chat" ? uiRqAll.item.row : null;
      const item = uiRqAll.itemId && uiRqAll.itemKey === uiRqAll.itemId ? uiRqAll.item : null;
      if (!cur && !uiRqAll.itemId) return null;
      const close = h("button", { type: "button", class: "g-btn", "data-f": "rq:close", on: { click: closeRqItem }, "aria-label": t("common.close") }, ic("x"));
      if (cur) {
        const kv = (label, val) => h("div", { class: "g-rq-kv" }, h("span", { class: "g-s", text: label }), h("b", { text: val }));
        return h("dialog", { ...rqDialogProps("request", closeRqItem), class: "g-rq-drawer" },
          h("div", { class: "g-rq-dh" }, h("b", { text: t("mon.g.rqDetail") }), h("span", { class: "g-sp" }), close),
          h("div", { class: "g-rq-db", "data-scroll-key": "request-detail:" + cur.sid + ":" + cur.gen },
            kv(t("mon.g.rqThTitle"), cur.title || t("mon.g.rqUnnamed")),
            kv(t("mon.g.rqSid"), cur.sid || "—"),
            kv(t("mon.g.thModel"), cur.model || "—"),
            kv(t("mon.g.rqThStart"), clock(cur.startMs)),
            kv(t("mon.g.rqThEnd"), clock(cur.endMs)),
            kv(t("mon.g.rqThLat"), Core.formatMs(Number.isFinite(cur.ttftMs) || Number.isFinite(cur.decodeMs) ? (cur.ttftMs || 0) + (cur.decodeMs || 0) : null)),
            kv(t("mon.g.rqThIn"), Core.formatCount(cur.input)),
            kv(t("mon.cacheRead"), Core.formatCount(cur.cache)),
            kv(t("mon.g.rqThOut"), Core.formatCount(cur.output)),
            kv(t("mon.g.rqStatus"), cur.error ? t("mon.g.rqErr") : t("mon.g.rqOk")),
            h("p", { class: "g-s", text: t("mon.g.rqChatNoBody") }),
            // 单轮轨迹默认关闭：勾选后才读取本地库里的用户输入、思考摘要与工具调用
            h("label", { class: "g-tr-toggle" }, h("input", { type: "checkbox", checked: uiTr.on, "data-f": "rq:trtoggle",
              on: { change: (e) => setChatTurn(e.target.checked === true) } }), h("span", { text: t("mon.g.trRead") })),
            h("p", { class: "g-s", text: t("mon.g.trReadHint") }),
            uiTr.on ? chatTraceBody(cur) : null,
            uiTr.on ? h("div", { class: "g-tr-sec" },
              h("b", { class: "g-tr-title", text: t("mon.g.agTitle") }),
              h("p", { class: "g-s", text: t("mon.g.agHint") }),
              agentReplyBody(cur)) : null));
      }
      // 语义优化：拿不到（加载中 / 读不到）与有数据分开显示
      const rec = item ? { ...item, ms: Number.isFinite(item.ms) ? item.ms : Number.isFinite(item.at) && Number.isFinite(item.endAt) ? Math.max(0, item.endAt - item.at) : null } : null;
      const tab = uiRqAll.tab;
      const tabBtn = (id, text, disabled) => h("button", { type: "button", class: "g-rq-tab", "aria-pressed": String(tab === id), disabled: Boolean(disabled), "data-f": "rq:tab:" + id,
        on: { click: () => { if (disabled) return; uiRqAll.tab = id; rerender(); } } }, text);
      const kv = (label, val) => h("div", { class: "g-rq-kv" }, h("span", { class: "g-s", text: label }), h("b", { text: val }));
      let body;
      if (!rec) body = h("div", { class: "g-s", text: t("mon.loading") });
      else if (tab === "dialog") {
        const msgs = rec.req && Array.isArray(rec.req.messages) ? rec.req.messages : [];
        body = h("div", { class: "g-rq-chat" },
          rec.req && rec.req.system ? h("details", { class: "g-rq-sys" }, h("summary", { text: t("mon.g.rqSystem", { n: rec.req.system.length }) }), h("pre", { text: rec.req.system })) : null,
          msgs.length ? msgs.map((m) => h("div", { class: `g-rq-msg ${m.role === "assistant" ? "as" : "us"}` }, h("span", { class: "g-rq-role", text: m.role || "user" }), h("pre", { text: m.content })))
            : h("p", { class: "g-s", text: t("mon.g.rqNoMessages") }),
          rec.res && rec.res.text ? h("div", { class: "g-rq-msg as" }, h("span", { class: "g-rq-role", text: t("mon.g.rqResponse") }), h("pre", { text: rec.res.text }), rec.res.truncated ? h("p", { class: "g-s", text: t("mon.g.rqTruncated") }) : null) : null);
      } else if (tab === "raw") {
        body = h("pre", { class: "g-rq-raw", text: JSON.stringify({ req: rec.req, res: rec.res }, null, 2) });
      } else if (tab === "events") {
        const sse = rec.res && rec.res.sse;
        body = sse ? h("div", {},
          kv(t("mon.g.rqSseCount"), String(sse.events || 0)),
          kv(t("mon.g.rqSseFirst"), clock(sse.firstAt)),
          kv(t("mon.g.rqSseLast"), clock(sse.lastAt)),
          kv(t("mon.g.rqSseDone"), sse.done ? t("mon.g.rqOk") : t("mon.g.rqNo")))
          : h("p", { class: "g-s", text: t("mon.g.rqNoSse") });
      } else {
        body = h("div", {},
          kv(t("mon.g.rqThTitle"), rec.title || t(rec.sid ? "mon.g.rqUnnamed" : "mon.g.rqStandalone")),
          kv(t("mon.g.thModel"), `${rec.model || "—"} (${rec.provider || "—"})`),
          kv(t("mon.g.rqThStart"), clock(rec.at)),
          kv(t("mon.g.rqThEnd"), clock(rec.endAt)),
          kv(t("mon.g.rqThLat"), Core.formatMs(rec.ms)),
          kv(t("mon.g.rqStatus"), `HTTP ${rec.status || "—"}${rec.err ? " · " + rec.err : ""}`),
          kv(t("mon.g.rqHost"), `${rec.host || "—"} · ${rec.protocol || "—"}`),
          kv(t("mon.g.rqSid"), rec.sid || "—"),
          kv("conv", `${rec.conv || "—"} · #${rec.turn || 0}`),
          kv(t("mon.g.rqThIn"), Core.formatCount(rec.usage && rec.usage.input)),
          kv(t("mon.cacheRead"), Core.formatCount(rec.usage && rec.usage.cache)),
          kv(t("mon.g.rqThOut"), Core.formatCount(rec.usage && rec.usage.output)),
          h("p", { class: "g-s", text: t("mon.g.rqLogNote") }));
      }
      return h("dialog", { ...rqDialogProps("request", closeRqItem), class: "g-rq-drawer" },
        h("div", { class: "g-rq-dh" }, h("b", { text: t("mon.g.rqDetail") }), h("span", { class: "g-sp" }),
          h("button", { type: "button", class: "g-btn", "data-f": "rq:copyitem", disabled: !rec, on: { click: () => rqCopy(rec) } }, ic("copy"),
            uiRqAll.copied === "ok" ? t("mon.g.erCopied") : uiRqAll.copied === "fail" ? t("mon.g.erCopyFail") : t("mon.g.rqCopyAi")), close),
        h("div", { class: "g-rq-tabs", role: "group", "aria-label": t("mon.g.rqDetail") },
          tabBtn("sum", t("mon.g.rqTabSum"), !rec), tabBtn("dialog", t("mon.g.rqTabDialog"), !rec || rec.metadataOnly),
          tabBtn("raw", t("mon.g.rqTabRaw"), !rec || rec.metadataOnly), tabBtn("events", t("mon.g.rqTabEvents"), !rec)),
        h("div", { class: "g-rq-db", "data-scroll-key": "request-detail:" + uiRqAll.itemId + ":" + tab },
          rec?.metadataOnly ? h("p", { class: "g-s", role: "note", text: t("mon.g.rqBodyExpired") }) : null, body));
    }

    /** 方案 A：紧凑筛选、按需日期面板、完整元数据列表；详情使用原生模态层。 */
    function buildRequestsAll() {
      const s = uiRqAll;
      if (!s.date) { s.date = todayKey(); reloadRqAll(false); }
      const chat = Array.isArray(s.chat?.rows) ? s.chat.rows : [];
      const opt = Array.isArray(s.opt) ? s.opt : [];
      const needle = s.q.trim().toLowerCase();
      const hit = (r) => !needle || [r.title, r.model, r.sid, r.host, r.err].filter(Boolean).join(" ").toLowerCase().includes(needle);
      const rows = [];
      if (s.kind !== "optimizer") for (const r of chat) if (hit(r) && (!s.ok || (s.ok === "err") === Boolean(r.error))) rows.push({ kind: "chat", r, at: r.startMs });
      if (s.kind !== "chat") for (const r of opt) if (hit(r) && (!s.ok || (s.ok === "ok") === Boolean(r.ok))) rows.push({ kind: "opt", r, at: r.at });
      rows.sort((a, b) => (b.at || 0) - (a.at || 0));
      const filtered = Boolean(s.q || s.kind || s.ok);
      const applyQ = (e) => { if (e.isComposing) return; s.q = e.target.value; rerender(); caretEnd("rqall:q"); };
      const search = h("input", { class: "g-in", type: "search", value: s.q, placeholder: t("mon.g.rqSearchAll"), "aria-label": t("mon.g.rqSearchAll"), "data-f": "rqall:q",
        on: { input: applyQ, compositionend: applyQ } });
      const sel = (key, label, options) => h("select", { class: "g-sel", "aria-label": label, "data-f": "rqall:" + key,
        on: { change: (e) => { s[key] = e.target.value; rerender(); } } }, options.map(([v, text]) => h("option", { value: v, selected: s[key] === v }, text)));
      const clear = () => { s.q = ""; s.kind = ""; s.ok = ""; rerender(); document.querySelector('[data-f="rqall:q"]')?.focus(); };
      const title = (r) => r.title || t(r.sid ? "mon.g.rqUnnamed" : "mon.g.rqStandalone");
      const chatLat = (r) => Number.isFinite(r.ttftMs) || Number.isFinite(r.decodeMs) ? (r.ttftMs || 0) + (r.decodeMs || 0) : null;
      const cells = rows.map(({ kind, r }) => {
        const isOpt = kind === "opt";
        const id = isOpt ? r.id : r.sid + ":" + r.gen;
        const ok = isOpt ? r.ok : !r.error;
        const open = () => openRqItem(kind, r);
        const td = (column, text, extra = {}) => h("td", { "data-col": column, title: text, text, ...extra });
        return h("tr", { tabindex: "0", "data-f": "rq:row:" + id, "aria-label": title(r) + " · " + (r.model || "—"),
          on: { click: open, keydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } } } },
          td("start", clock(isOpt ? r.at : r.startMs), { class: "l g-mono" }),
          td("end", clock(isOpt ? r.endAt : r.endMs), { class: "l g-mono" }),
          td("latency", Core.formatMs(isOpt ? r.ms : chatLat(r))),
          h("td", { "data-col": "kind", class: "l" }, h("span", { class: "g-chip" + (isOpt ? " opt" : ""), text: t(isOpt ? "mon.g.rqKindOpt" : "mon.g.rqKindChat") })),
          td("title", title(r), { class: "l g-rq-title", "data-clock": clock(isOpt ? r.at : r.startMs), title: title(r) + (r.sid ? " · " + r.sid : "") }),
          td("model", r.model || "—", { class: "l g-rq-model" }),
          h("td", { "data-col": "status", class: "l" }, tone(ok ? "ok" : "crit", ok ? "check" : "x", t(ok ? "mon.g.rqOk" : "mon.g.rqErr"))),
          td("input", Core.formatCount(isOpt ? r.usage?.input : r.input)),
          td("cache", Core.formatCount(isOpt ? r.usage?.cache : r.cache)),
          td("output", Core.formatCount(isOpt ? r.usage?.output : r.output)));
      });
      const columns = [["start", "rqThStart"], ["end", "rqThEnd"], ["latency", "rqThLat"], ["kind", "rqKind"],
        ["title", "rqThTitle"], ["model", "thModel"], ["status", "rqStatus"], ["input", "rqThIn"], ["cache", "cacheRead"], ["output", "rqThOut"]];
      const head = h("thead", {}, h("tr", {}, columns.map(([column, key]) => h("th", { "data-col": column, class: ["title", "model", "kind", "status"].includes(column) ? "l" : "",
        text: t(key === "cacheRead" ? "mon.cacheRead" : "mon.g." + key) }))));
      const missing = !s.loading && !s.chat && !s.opt;
      const empty = s.loading ? "mon.loading" : missing ? "mon.g.rqNoSource" : filtered ? "mon.g.rqNoMatches" : "mon.g.rqEmptyAll";
      const body = cells.length ? cells : [h("tr", {}, h("td", { class: "g-empty", colspan: 10, text: t(empty) }))];
      const notes = [];
      // 两个来源只取到一个时（另一个读取失败）：明确告诉用户表里缺了哪类，不让「部分记录」看起来像完整的一天
      if (!s.loading && !missing && (!s.chat || !s.opt)) notes.push(t(s.chat ? "mon.g.rqNoOptSource" : "mon.g.rqNoChatSource"));
      if (s.chat?.truncated || s.optTruncated) notes.push(t("mon.g.rqDayTruncated"));
      if (s.chat?.unknownTs) notes.push(t("mon.g.unknownTs", { n: s.chat.unknownTs }));
      if (s.daysPartial) notes.push(t("mon.g.rqIndexPartial"));
      if (s.days?.some((d) => d.complete === false)) notes.push(t("mon.g.rqHistoryGap"));
      const latest = recentRqDay();
      return h("div", { class: "g-view g-requests-view", "aria-busy": String(s.loading) },
        rqModeBar(),
        h("div", { class: "g-bar g-rq-toolbar" }, search,
          sel("kind", t("mon.g.rqKind"), [["", t("mon.g.rqKindAll")], ["chat", t("mon.g.rqKindChat")], ["optimizer", t("mon.g.rqKindOpt")]]),
          sel("ok", t("mon.g.rqStatus"), [["", t("mon.g.rqResAll")], ["ok", t("mon.g.rqOk")], ["err", t("mon.g.rqErr")]]),
          h("button", { type: "button", class: "g-btn", "data-f": "rq:calendar", "aria-haspopup": "dialog", "aria-expanded": String(s.calendar),
            title: t("mon.g.rqCalendar"), on: { click: () => { s.calendar = true; rerender(); } } }, ic("grid"), rqFullDate(s.date)),
          h("button", { type: "button", class: "g-btn", "data-f": "rq:reload", "aria-label": t("mon.refresh"), title: t("mon.refresh"), on: { click: () => reloadRqAll() } }, ic("refresh"))),
        s.fellBack ? h("div", { class: "g-s", role: "status", text: t("mon.g.rqDateFallback", { date: rqFullDate(s.date) }) }) : null,
        h("div", { class: "g-rq-wrap" },
          h("section", { class: "g-card g-rq-table-card" },
            h("div", { class: "g-tw", "data-scroll-key": "requests:" + s.date }, h("table", { class: "g-t" }, head, h("tbody", {}, body))),
            h("div", { class: "g-s g-more", "aria-live": "polite" },
              h("span", { text: t("mon.g.rqAllCount", { n: rows.length }) + (s.loading ? " · " + t("mon.loading") : "") }),
              filtered ? h("button", { type: "button", class: "g-btn", "data-f": "rq:clear", on: { click: clear } }, t("mon.g.rqClear")) : null,
              !rows.length && latest ? h("button", { type: "button", class: "g-btn", "data-f": "rq:return-latest", on: { click: () => pickRqDay(latest) } }, t("mon.g.rqLatest")) : null),
            notes.map((text) => h("div", { class: "g-s g-rq-note", text })),
            h("div", { class: "g-s g-rq-note", text: t("mon.g.rqNoBodyNote") })),
          rqDrawer()), rqCalendar());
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

    /** 修改设置：先改本地副本，再通知宿主写回；focusKey 用于重绘后还原键盘焦点 */
    function setCfg(patch, focusKey) {
      Object.assign(state.usage.config, patch);
      post({ type: "saveSetting", patch });
      act(() => {}, focusKey);
    }

    /** 设置块：标题 + 说明 + 内容 */
    function pane(cls, title, desc, ...kids) {
      return h("section", { class: "g-card " + cls }, h("h2", { text: title }), h("div", { class: "g-s g-pane-desc", text: desc }), kids);
    }

    // 事件按已绑定会话展示；名称与次数来自真实回执，缺失或未提供的指标不显示为零。
    function activityCard() {
      const a = state.activity;
      const bound = state.monitor?.bindState === "bound" && state.monitor?.bound;
      const observed = bound && a?.status === "observed" && a.hostSource === bound.hostSource && a.sessionId === bound.sessionId;
      const val = (v) => observed && Number.isSafeInteger(v) && v >= 0 ? String(v) : t("mon.g.unknown");
      return card("c12", "list", t("mon.g.activity"), observed ? fmtClock(a.sampledAt) : "",
        h("p", { class: "g-s", text: t(bound ? "mon.g.activityHint" : "mon.g.noSession") }),
        h("div", { class: "g-activity" }, [["MCP", a?.mcpCalls], [t("mon.g.nav.sa"), a?.subagentInvocations], [t("mon.g.skills"), null], ["Rules", null], [t("mon.g.compression"), null]].map(([label, num]) => h("span", { class: "g-chip" }, label + " · " + val(num)))),
        observed && Array.isArray(a.events) && a.events.length ? h("ul", { class: "g-receipts" }, a.events.slice(0, 3).map((e) => h("li", {},
          (["ag_proxy_report_progress", "ag_proxy_get_subagents", "invoke_subagent"].includes(e.tool) ? e.tool : t("mon.g.otherMcp")) + " · " + fmtClock(e.at) + " · " + t(e.ok === false ? "mon.check.failed" : e.ok === true ? "mon.check.success" : "mon.g.unknown")))) : null);
    }

    function buildSelfCheck() {
      const s = state.selfCheck;
      const phrase = (v) => t(`mon.check.${["installed", "missing", "changed", "reachable", "pending", "partial", "passed", "expired", "ambiguous"].includes(v) ? v : "unknown"}`);
      const btn = (label, action, disabled = false) => h("button", { type: "button", class: "g-btn", disabled: disabled || state.checkBusy, "data-f": "check:" + action, on: { click: () => post({ type: action }) } }, label);
      // 摘要桥状态词条（字面量键，便于词条扫描）；未知或缺失一律显示「未知」，不当作正常
      const bridgeText = { running: t("mon.check.bridge.running"), pending: t("mon.check.bridge.pending"), ownerUnproven: t("mon.check.bridge.ownerUnproven"), unsupportedPlatform: t("mon.check.bridge.unsupportedPlatform"), startFailed: t("mon.check.bridge.startFailed") };
      const bridgePhrase = (v) => (typeof v === "string" && Object.hasOwn(bridgeText, v) ? bridgeText[v] : t("mon.check.unknown"));
      const prompt = s?.prompt;
      const receipt = (label, yes) => h("span", { class: "g-chip" }, label + " · " + t(yes === true ? "mon.check.seen" : "mon.check.notSeen"));
      // 先检查配置，再由用户生成校验口令；新建并投递是独立的第二个确认动作。
      return card("c12", "check", t("mon.check.title"), "",
        h("p", { class: "g-s", text: t("mon.check.hint") }),
        h("div", { class: "g-activity", role: "status" }, [[t("mon.check.config"), s?.config], ["MCP", s?.mcp], ["Rules", s?.rule], ["Hook", s?.hook]].map(([label, v]) => h("span", { class: "g-chip" }, label + " · " + phrase(v))), h("span", { class: "g-chip", title: t("mon.check.bridgeHint") }, t("mon.check.bridge") + " · " + bridgePhrase(s?.bridge))),
        h("div", { class: "g-actions" }, btn(t("mon.check.inspect"), "inspectCheck"), btn(t("mon.check.prepare"), "beginCheck", s?.mcp !== "reachable")),
        state.checkError ? h("p", { role: "status", text: t("mon.check.error") }) : null,
        prompt ? h("div", {}, h("label", { class: "g-s" }, t("mon.check.manual"), h("textarea", { class: "g-check-prompt", readonly: true, rows: 4, "data-f": "check:prompt", value: prompt })),
          h("div", { class: "g-actions" }, state.canStartChat ? btn(t("mon.check.send"), "startCheckChat", s.status === "expired") : null,
            h("button", { type: "button", class: "g-btn", on: { click: async () => {
              try { await navigator.clipboard.writeText(prompt); }
              catch { const el = document.querySelector('[data-f="check:prompt"]'); if (el) { el.focus(); el.select(); } }
            } } }, ic("copy"), t("mon.check.copy")), btn(t("mon.check.refresh"), "refreshCheck")),
          state.checkDelivery !== null && state.checkDelivery !== undefined ? h("p", { role: "status", text: t(state.checkDelivery ? "mon.check.sent" : "mon.check.deliveryUnknown") }) : null,
          h("p", { role: "status" }, t("mon.check.receipts") + " · " + phrase(s.status)),
          s.status === "passed" ? h("p", { class: "g-s", text: t("mon.check.verifyNew") }) : null,
          h("div", { class: "g-activity" }, receipt(t("mon.check.start"), s.receipts?.started), receipt(t("mon.check.end"), s.receipts?.completed), receipt(t("mon.check.sub"), s.receipts?.subagents), receipt(t("mon.check.native"), s.nativeSubagent))) : null);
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

    /** 客户端插件更新卡：版本、阶段/进度、更新说明与操作；只读状态，检查/重启由宿主执行 */
    function buildUpdateCard() {
      if (ctx.host !== "desktop") return null;
      const u = state.updateStatus;
      const st = (u && u.state) || null;
      const phase = st && typeof st.phase === "string" ? st.phase : "";
      const percent = st && Number.isFinite(st.percent) ? Math.max(0, Math.min(100, st.percent)) : null;
      const release = st && st.release;
      const phaseMap = {
        checking: "mon.g.upPhase.checking",
        downloading: "mon.g.upPhase.downloading",
        extracting: "mon.g.upPhase.extracting",
        installing: "mon.g.upPhase.installing",
        "ready-to-restart": "mon.g.upPhase.ready-to-restart",
        done: "mon.g.upPhase.done",
        "up-to-date": "mon.g.upPhase.up-to-date",
        failed: "mon.g.upPhase.failed",
      };
      const label = phaseMap[phase] ? t(phaseMap[phase]) : t("mon.g.upUnknown");
      const extra = [];
      if (phase === "downloading" && percent !== null) extra.push(`${percent}%`);
      if (st && st.from && st.to) extra.push(`${st.from} → ${st.to}`);
      return pane("c12", t("mon.g.upTitle"), t("mon.g.upDesc"),
        h("div", { class: "g-s" }, t("mon.g.upCurrent", { v: (u && u.current) || "—" })),
        h("div", { class: "g-s", "aria-live": "polite", text: label + (extra.length ? " · " + extra.join(" · ") : "") }),
        phase === "downloading" && percent !== null ? h("progress", { class: "g-progress", max: "100", value: String(percent), "aria-label": label }) : null,
        st && st.error ? h("p", { class: "g-s", text: t("mon.g.upError", { code: String(st.error) }) }) : null,
        release && release.body ? h("details", { class: "g-up-notes" },
          h("summary", {}, t("mon.g.upNotes", { name: release.name || release.tag || "" })),
          h("pre", { class: "g-up-body", text: release.body })) : null,
        h("div", { class: "g-bar" },
          h("button", { type: "button", class: "g-btn", "data-f": "up:check", on: { click: () => post({ type: "checkUpdate" }) } }, ic("refresh"), t("mon.g.upCheck")),
          phase === "ready-to-restart" ? h("button", { type: "button", class: "g-btn", "data-f": "up:restart", on: { click: () => post({ type: "restartClient" }) } }, t("mon.g.upRestart")) : null,
          h("label", { class: "g-check" }, h("input", { type: "checkbox", checked: state.usage?.config?.autoRestart === true, "data-f": "up:autoRestart",
            on: { change: (e) => setCfg({ autoRestart: e.target.checked === true }, "up:autoRestart") } }), t("mon.g.upAutoRestart"))));
    }

    function buildSettings() {
      // 配置源独立于会话采样；即使没有任何用量，也应能配置本端。
      const c = state.usage?.config;
      const desktop = ctx.host === "desktop";
      const selfCheck = desktop ? buildSelfCheck() : null;
      if (!c) return h("div", { class: "g-view" }, h("section", { class: "g-card" }, h("div", { class: "g-empty", text: t(state.usage ? "mon.g.unavailable" : "mon.loading") })), selfCheck);
      const sg = (aria, list, cur, key) => seg(aria, list, cur, (id) => setCfg({ [key]: id }, `st:${key}:${id}`), `st:${key}`);
      const enable = h("label", { class: "g-check" }, h("input", { type: "checkbox", checked: c.enabled, "data-f": "st:enabled", on: { change: (e) => setCfg({ enabled: e.target.checked }, "st:enabled") } }), t("mon.g.stEnableLabel"));
      // 悬浮 / 自动展开右侧栏的开关行：每个开关只写自己的一个布尔键
      const flagRow = (key, label) => h("label", { class: "g-check" }, h("input", { type: "checkbox", checked: c[key] === true, "data-f": `st:${key}`, on: { change: (e) => setCfg({ [key]: e.target.checked }, `st:${key}`) } }), label);
      const styles = [["a", t("mon.g.stStyleA")], ["b", t("mon.g.stStyleB")], ["c", t("mon.g.stStyleC")], ["d", t("mon.g.stStyleD")]];
      const units = [["cn", t("mon.g.stUnitCn")], ["en", t("mon.g.stUnitEn")]];
      const places = [["titlebar", t("mon.g.stPlTitlebar")], ["model", t("mon.g.stPlModel")], ["composer", t("mon.g.stPlComposer")], ["dock", t("mon.g.stPlDock")]];
      // 每张卡只写自己的一个字段键；外观、价目与另一张卡都不参与重置。
      const fieldCard = (key, kind) => pane("c6", t(kind === "title" ? "mon.g.fieldOverview" : "mon.g.fieldUsage"), t("mon.g.stFieldsDesc"), fieldList(key, kind),
        h("button", { type: "button", class: "g-btn", "data-f": "st:reset:" + key, disabled: !Array.isArray(c.defaults?.[key]), on: { click: () => setCfg({ [key]: c.defaults[key].map((f) => ({ ...f })) }, "st:reset:" + key) } }, t("mon.g.stReset")));
      // 界面语言只有 IDE 能改（走宿主的语言选择器）
      const langPane = ctx.host === "ide" ? pane("c4", t("mon.g.stLangTitle"), t("mon.g.stLangDesc"), h("button", { type: "button", class: "g-btn", on: { click: () => post({ type: "pickLanguage" }) } }, t("side2.languageTitle"))) : null;
      // 客户端：面板语言（持久保存在桌面设置 clientUiLang）与客户端界面翻译（共享偏好 i18n-pref.json）
      const uiLangs = [["auto", t("mon.g.stUiLangAuto")], ["zh", t("lang.zh")], ["en", t("lang.en")], ["ru", t("lang.ru")]];
      const uiLangPane = desktop ? pane("c4", t("mon.g.stUiLangTitle"), t("mon.g.stUiLangDesc"), sg(t("mon.g.stUiLangTitle"), uiLangs, c.clientUiLang || "auto", "clientUiLang")) : null;
      const trans = [["zh-cn", t("lang.zh")], ["ru", t("lang.ru")], ["off", t("mon.g.stTransOff")]];
      const pickTrans = (id) => act(() => { state.usage.translation = id; post({ type: "setTranslation", lang: id }); }, `st:tr:${id}`);
      const transPane = desktop ? pane("c4", t("mon.g.stTransTitle"), t("mon.g.stTransDesc"), seg(t("mon.g.stTransTitle"), trans, state.usage.translation || "off", pickTrans, "st:tr")) : null;
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, h("span", { class: "g-note", text: t("mon.g.stNote") })),
        desktop ? buildUpdateCard() : null,
        h("div", { class: "g-bento" },
          pane("c4", t("mon.g.stEnableTitle"), t("mon.g.stEnableDesc"), enable),
          pane("c4", t("mon.g.stStyleTitle"), t("mon.g.stStyleDesc"), sg(t("mon.g.stStyleTitle"), styles, c.style, "style")),
          pane("c4", t("mon.g.stUnitTitle"), t("mon.g.stUnitDesc"), sg(t("mon.g.stUnitTitle"), units, c.unit, "unit")),
          langPane,
          uiLangPane,
          transPane,
          // 会话概览与额度与用量各自独立设置位置，每张卡只写自己的一个键
          desktop ? pane("c6", t("mon.g.stPlaceTitleOverview"), t("mon.g.stPlaceDesc"), sg(t("mon.g.stPlaceTitleOverview"), places, c.clientTitlePlacement, "clientTitlePlacement")) : null,
          desktop ? pane("c6", t("mon.g.stPlaceTitleUsage"), t("mon.g.stPlaceDesc"), sg(t("mon.g.stPlaceTitleUsage"), places, c.clientUsagePlacement, "clientUsagePlacement")) : null,
          desktop ? pane("c12", t("mon.g.stFloatTitle"), t("mon.g.stFloatDesc"), flagRow("clientTitleFloat", t("mon.g.stFloatOverview")), flagRow("clientUsageFloat", t("mon.g.stFloatUsage")), flagRow("clientAutoSide", t("mon.g.stAutoSide")), flagRow("clientRailPinned", t("mon.g.stRailPinned"))) : null,
          fieldCard(desktop ? "clientTitleFields" : "titleFields", "title"),
          fieldCard(desktop ? "clientUsageFields" : "usageFields", "usage"), selfCheck));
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
        activityCard(),
        h("p", { class: "g-s g-pane-desc", text: t("mon.g.moQuotaNote") }));
    }

    // ---- 页面 04 账号与额度；示例仅供用户展开查看，与真实数据分开 ----
    // 真实数据：hostMeta.account（单一账号）或 hostMeta.accounts（多个窗口不同账号时按账号列出），
    // 额度分组仍是 hostMeta.quota.groups；两者都只来自本机桥的短期缓存，页面不联网、不另取账号。
    const SAMPLE_QUOTA = [
      { key: "gemini", five: { p: 94, min: 190 }, wk: { p: 77, min: 5800 } },
      { key: "other", five: { p: 100, min: 0 }, wk: { p: 88, min: 5900 } },
      { key: "demo", five: { p: 38, min: 80 }, wk: { p: 12, min: 2900 } },
    ];

    /** 剩余分钟数只用于未来重置时间；没有时间戳不等于当前额度未使用。 */
    function fmtReset(min) {
      if (!min) return t("mon.g.acNoReset");
      const d = Math.floor(min / 1440);
      const hh = Math.floor((min % 1440) / 60);
      return d > 0 ? t("mon.g.acResetD", { d, h: hh }) : t("mon.g.acResetH", { h: hh, m: min % 60 });
    }

    /**
     * 单条额度：档位文字加图标加进度条，不只靠颜色。
     * empty：没有数据时显示的文字与说明（如接口查询的账号「服务端未返回」），不传时显示「—」。
     * @param {string} label @param {any} q @param {{ text: string, tip: string }} [empty]
     */
    function quotaRow(label, q, empty) {
      if (!q || q.disabled || !Number.isFinite(q.p)) return h("div", { class: "g-qrow" },
        h("div", { class: "g-qhead" }, h("b", { text: label }), h("span", { class: "g-s", text: q?.disabled ? t("mon.g.acDisabled") : empty ? empty.text : "—", title: !q?.disabled && empty ? empty.tip : undefined })));
      const tn = quotaTone(q.p);
      const remain = t("mon.g.acRemain", { p: q.p });
      return h("div", { class: "g-qrow" },
        h("div", { class: "g-qhead" }, h("b", { text: label }), tone(tn, tn === "ok" ? "check" : "alert", `${toneText(tn)} · ${remain}`)),
        meter(q.p, tn, `${label} ${remain}`),
        h("div", { class: "g-s", text: t("mon.g.acReset", { time: q.resetLabel ?? fmtReset(q.min) }) }));
    }

    /** 宿主给的分组键换成可读名称（3p 是第三方分组，其余保留原键） */
    const quotaGroupName = (id) => (id === "3p" ? t("mon.g.acGroupOther") : id === "gemini" ? "Gemini" : id);

    /** 过期时间只显示实际时间；不到刷新时不猜测宿主是否已经恢复满额。 */
    const realSlot = (s) => s && { disabled: s.disabled, p: Number.isFinite(s.frac) ? Math.round(s.frac * 100) : null,
      resetLabel: Number.isFinite(s.resetMs) ? new Date(s.resetMs).toLocaleString(document.documentElement.lang || undefined) : "—" };

    /** 套餐档位徽标：只按 plan.id 判断（含 ultra → Ultra、含 pro → Pro，其余 Free） */
    function planTier(plan) {
      if (AccountCore?.planTier) return t({ pro: "mon.g.acPro", ultra: "mon.g.acUltra", free: "mon.g.acFree", unknown: "mon.g.acUnknown" }[AccountCore.planTier(plan)]);
      const id = String((plan && plan.id) || "").toLowerCase();
      if (id.includes("ultra")) return t("mon.g.acUltra");
      if (id.includes("pro")) return t("mon.g.acPro");
      return t("mon.g.acFree");
    }

    /** 账号额度（提示词 / Flow）：available / monthly 的数值、百分比与进度条；缺月度总额时只显示可用值 */
    function creditRow(label, c) {
      const monthly = c && Number.isFinite(c.monthly) ? c.monthly : null;
      const available = c && Number.isFinite(c.available) ? c.available : null;
      const p = monthly && monthly > 0 && available !== null ? Math.round((available / monthly) * 100) : null;
      const tn = p === null ? null : quotaTone(p);
      const nums = available === null ? "—" : monthly === null ? Core.formatCount(available) : `${Core.formatCount(available)} / ${Core.formatCount(monthly)}`;
      return h("div", { class: "g-qrow" },
        h("div", { class: "g-qhead" }, h("b", { text: label }), h("span", { class: "g-s g-mono", text: nums })),
        p === null ? h("div", { class: "g-s", text: t("mon.g.acUnknown") }) : meter(p, tn, `${label} ${t("mon.g.acRemain", { p })}`),
        p === null ? null : h("div", { class: "g-s", text: `${t("mon.g.acRemain", { p })} · ${toneText(tn)}` }));
    }

    /**
     * 方案 A：每账号一个表面，身份在上、模型周限在下；月度积分和短周期额度按需展开。
     * 实时与归档共用稳定账号 ID，避免同一账号在两个区块重复出现。
     */
    /** 头像只接受宿主给的位图 data: 地址（后台缓存的谷歌头像）；页面不直接访问外部图片域名 */
    const AVATAR_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
    /** 本次渲染的头像索引（账号 ID → data: 图片），由 buildAccount 从档案与保险库状态汇总 */
    let avatarById = new Map();
    /**
     * 账号页的排序与筛选（跨次打开保留，只存选择）：
     * sort：recent 当前优先 + 最近采样 / gemini、claude 该项周限剩余多到少 / name 名称；
     * st：all / saved 可切换（已保存登录）/ unsaved 未保存登录；q：all / ok ≥50% / low 20–50% / crit <20%（两项周限里较低的一项）。
     * animatedFor：已播过「当前」选中动画的账号 ID（进入账号页时清空）。
     */
    const ACC_SORTS = ["recent", "gemini", "claude", "name"], ACC_STS = ["all", "saved", "unsaved"], ACC_QS = ["all", "ok", "low", "crit"];
    const ACC_LABELS = { recent: "mon.g.acSort_recent", gemini: "mon.g.acSort_gemini", claude: "mon.g.acSort_claude", name: "mon.g.acSort_name",
      "st:all": "mon.g.acSt_all", "st:saved": "mon.g.acSt_saved", "st:unsaved": "mon.g.acSt_unsaved",
      "q:all": "mon.g.acQ_all", "q:ok": "mon.g.acQ_ok", "q:low": "mon.g.acQ_low", "q:crit": "mon.g.acQ_crit" };
    const savedView = ctx.persisted && ctx.persisted.accountView || {};
    const uiAcc = {
      sort: ACC_SORTS.includes(savedView.sort) ? savedView.sort : "recent",
      st: ACC_STS.includes(savedView.st) ? savedView.st : "all",
      q: ACC_QS.includes(savedView.q) ? savedView.q : "all",
      animatedFor: "",
      animStart: 0,
    };
    /** 「当前」选中动画时长（毫秒） */
    const SELECT_MS = 1400;
    /** 改排序 / 筛选：记住选择并重绘，焦点还给刚点的控件 @param {"sort"|"st"|"q"} key @param {string} val */
    function setAccView(key, val) {
      act(() => { uiAcc[key] = val; }, `acv:${key}:${val}`);
      if (typeof ctx.persist === "function") ctx.persist({ accountView: { sort: uiAcc.sort, st: uiAcc.st, q: uiAcc.q } });
    }
    /** 某项周限剩余百分比（0–100）；没有数据为 null @param {any} a @param {"gemini"|"claude"} fam */
    function weekPct(a, fam) {
      const g = (Array.isArray(a.groups) ? a.groups : []).find((x) => (fam === "gemini" ? x.id === "gemini" : x.id === "3p" || x.id === "claude"));
      const w = g && g.week;
      return w && !w.disabled && Number.isFinite(w.frac) ? Math.round(w.frac * 100) : null;
    }
    /** 额度档：两项周限里较低的一项；都没有数据为空串 @param {any} a */
    function quotaBand(a) {
      const ps = [weekPct(a, "gemini"), weekPct(a, "claude")].filter((p) => p !== null);
      if (!ps.length) return "";
      const p = Math.min(...ps);
      return p >= 50 ? "ok" : p >= 20 ? "low" : "crit";
    }
    /**
     * 头像：图片或首字母；Pro 蓝环 / Ultra 金环 + 右上角套餐角标（与客户端左下角账号条同一视觉，颜色写在 monitor.css）。
     * @param {string} src @param {string} initial @param {string} tier
     */
    function accountAvatar(src, initial, tier) {
      const fallback = () => h("span", { class: "g-account-face", text: initial || "?" });
      const face = typeof src === "string" && AVATAR_RE.test(src)
        // 缓存图片损坏时退回首字母，不显示破图
        ? h("img", { class: "g-account-face", src, alt: "", draggable: "false", on: { error: (e) => e.currentTarget.replaceWith(fallback()) } })
        : fallback();
      return h("span", { class: "g-account-avatar", "data-tier": tier, "aria-hidden": "true" }, face,
        tier === "pro" || tier === "ultra" ? h("span", { class: "g-account-badge", text: tier === "ultra" ? "ULTRA" : "PRO" }) : null);
    }

    function accountCard(a) {
      const plan = a.plan || {};
      const name = a.name || a.email || t("mon.g.acUnknown");
      const initial = (Array.from(name)[0] || "?").toUpperCase();
      const groups = Array.isArray(a.groups) ? a.groups : [];
      const stamp = a.sampledAt ? new Date(a.sampledAt).toLocaleString(document.documentElement.lang || undefined) : "";
      const tier = AccountCore?.planTier ? AccountCore.planTier(plan) : /ultra/i.test(plan.id || "") ? "ultra" : /pro/i.test(plan.id || "") ? "pro" : "unknown";
      const gemini = groups.find((g) => g.id === "gemini");
      const claude = groups.find((g) => g.id === "3p" || g.id === "claude");
      // 快照来源：宿主实时采样 / 插件后台用该账号登录查询（接口实测）/ 旧快照
      const api = a.status !== "live" && a.source === "api";
      // 接口查询的账号缺某项周限：如实写「服务端未返回」并说明（实测额度接口不返回 Gemini 周限），不只显示「—」
      const missing = api ? { text: t("mon.g.acNotReturned"), tip: t("mon.g.acNotReturnedTip") } : undefined;
      const week = (family, label, group) => h("div", { class: "g-account-week", "data-family": family, title: family === "claude" && group?.id === "3p" ? t("mon.g.acSharedQuota") : undefined }, quotaRow(label, realSlot(group?.week), missing));
      const credits = a.credits;
      const badged = tier === "pro" || tier === "ultra";
      const statusText = !stamp ? t("mon.g.acAccountOnly") : a.status === "live" ? t("mon.g.acLive", { time: stamp }) : api ? t("mon.g.acApi", { time: stamp }) : t("mon.g.acStale", { time: stamp });
      // 后台查询这个账号失败或查不到额度时的原因（登录失效、从未用过 Antigravity 等）
      const v = state.accountVault;
      const rr = v?.refresh?.results?.[a.id];
      const why = rr && rr.reason ? refreshReason(rr.reason) : "";
      // 与其他已保存账号是同一个项目：服务端对它们返回同一份周限（只给短 ID，按保险库 / 档案里的名称还原）
      const shared = Array.isArray(rr?.sharedWith) && rr.sharedWith.length
        ? rr.sharedWith.map((id) => {
          const x = (v?.accounts || []).find((s) => s.id === id) || (Array.isArray(state.accountArchive) ? state.accountArchive : []).find((s) => s.id === id);
          return x?.name || x?.email || id;
        }).join("、") : "";
      // 单卡刷新：已保存登录的其他账号（当前账号的额度来自宿主采样，用顶部「刷新」）；查询中显示转圈
      const canRefreshOne = Boolean(v?.supported && v.refresh && !a.current && (v.saved || []).some((s) => s.id === a.id));
      const refreshingOne = canRefreshOne && (v.refresh.active === a.id || (v.refresh.queued || []).includes(a.id) || uiVault.pending === "refresh:" + a.id);
      const refreshOne = canRefreshOne ? h("button", { type: "button", class: "g-btn g-account-ref", "data-f": "ac:refresh1:" + a.id, disabled: refreshingOne,
        title: t("mon.g.acRefreshOne"), "aria-label": t("mon.g.acRefreshOne"), on: { click: () => vaultAct("refresh", a.id) } },
        refreshingOne ? [h("span", { class: "g-account-spin", "aria-hidden": "true" }), h("span", { text: t("mon.g.acRefreshingOne") })] : ic("refresh")) : null;
      // 「当前」选中动画：进入账号页 / 当前账号变化时起算，只播一次（见 playSelect）
      if (a.current && uiAcc.animatedFor !== a.id) { uiAcc.animatedFor = a.id; uiAcc.animStart = Date.now(); }
      const el = h("article", { class: "g-card g-account-card", "data-account-id": a.id || "", "data-current": String(Boolean(a.current)), "data-tier": tier },
        // 当前使用中的账号：卡片右上角实心徽标（读屏用文字，不只靠颜色）
        a.current ? h("span", { class: "g-account-now", role: "note" }, ic("check"), t("mon.g.acCurrentNow")) : null,
        h("div", { class: "g-account-head" }, accountAvatar(a.avatar || avatarById.get(a.id) || "", initial, tier),
          h("div", { class: "g-account-identity" }, h("div", { class: "g-account-name-row" }, h("h2", { class: "g-trunc", text: name, title: name }),
            // Pro / Ultra 已由头像角标表达，名字旁只给 Free / 未知等无角标的档位留文字
            badged ? null : h("span", { class: "g-account-plan", "data-tier": tier, text: planTier(plan) })),
            h("div", { class: "g-account-mail g-trunc", text: a.email || "—", title: a.email || "" }))),
        h("div", { class: "g-account-status g-s", "data-source": a.status === "live" ? "live" : api ? "api" : "stale" },
          ic(a.status === "live" || api ? "check" : "history"),
          h("span", { text: statusText }), refreshOne),
        why && !(rr.ok && rr.reason === "") ? h("div", { class: "g-account-why g-s", "data-ok": String(Boolean(rr.ok)) }, ic(rr.ok ? "info" : "alert"), why) : null,
        h("div", { class: "g-account-quotas" }, week("gemini", t("mon.g.acGeminiWeek"), gemini), week("claude", t("mon.g.acClaudeWeek"), claude),
          shared ? h("div", { class: "g-account-shared g-s" }, ic("info"), h("span", { text: t("mon.g.acSharedWith", { name: shared }) })) : null),
        groups.length || credits ? h("details", { class: "g-account-details" }, h("summary", { text: t("mon.g.acQuotaDetails") }),
          h("p", { class: "g-s", text: t(tier === "pro" || tier === "ultra" ? "mon.g.acSubscribed" : tier === "free" ? "mon.g.acFreeStatus" : "mon.g.acUnknown") }),
          groups.map((g) => h("div", { class: "g-qrow" }, h("b", { text: quotaGroupName(g.id) }),
            quotaRow(t("mon.g.acFive"), realSlot(g.five)),
            g !== gemini && g !== claude ? quotaRow(t("mon.g.acWeek"), realSlot(g.week)) : null)),
          credits ? [creditRow(t("mon.g.acPromptCredits"), credits.prompt), creditRow(t("mon.g.acFlowCredits"), credits.flow)] : null,
          plan.upgradeText ? h("p", { class: "g-s", text: t("mon.g.acUpgrade", { text: plan.upgradeText }) }) : null) : null,
        // 账号切换操作放在卡片最底部，与身份 / 额度分区（不支持时不占位）
        accountFoot(a, state.accountVault));
      if (a.current) playSelect(el);
      return el;
    }

    /**
     * 当前账号卡的「选中」动画：外圈光环从无到有放大再收拢到静态描边（约 1.4 秒，只播一次）。
     * 页面每收到一条消息都会整页重建 DOM：用 Web Animations 的负 delay 从已播进度接着播，重建不会让动画重来或中断；
     * 不写任何 style 属性（CSP 约束），减少动画模式下不播。
     * @param {HTMLElement} el
     */
    function playSelect(el) {
      const elapsed = Date.now() - uiAcc.animStart;
      if (!(elapsed < SELECT_MS) || typeof el.animate !== "function") return;
      if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      el.animate([
        { boxShadow: "0 0 0 0 color-mix(in srgb, var(--g-accent) 0%, transparent)", transform: "scale(0.985)" },
        { boxShadow: "0 0 0 7px color-mix(in srgb, var(--g-accent) 22%, transparent)", transform: "scale(1.006)", offset: 0.45 },
        { boxShadow: "0 0 0 1.5px var(--g-accent), 0 10px 28px color-mix(in srgb, var(--g-accent) 16%, transparent)", transform: "scale(1)" },
      ], { duration: SELECT_MS, delay: -elapsed, easing: "cubic-bezier(.2,.8,.2,1)" });
    }

    // ---- 账号切换（仅桌面客户端；IDE 面板回 supported=false 只显示说明）----
    // confirmId：哪张卡在内联确认；removeId：哪张卡的「移除」已按过一次；pending：已发出、等回执的操作
    // loginSeen：已据以刷新档案的「添加账号完成」时间（只刷新一次）
    // refreshSeen：已据以重读档案的「后台刷新完成」时间
    const uiVault = { asked: false, confirmId: "", removeId: "", pending: "", poll: 0, loginSeen: 0, refreshSeen: 0, identity: "" };
    // #210：旧桥的空 ID 也不代表已经退出，只有确认退出后才恢复切换入口。
    const identityUnknown = (v) => v?.identityState === "unknown" || (!v?.currentId && v?.identityState !== "signedOut");

    /** 宿主回执：操作结束后清掉确认态；切换进行中每 3 秒刷新一次状态，直到客户端关闭或出结果 */
    function onAccountVault(msg) {
      // 后台刷新（refresh / refreshAuto）只是启动查询，不应清掉用户正在进行的确认态
      if (msg.action && msg.action !== "status" && !/^refresh/.test(msg.action)) {
        uiVault.pending = "";
        if (msg.result?.ok) { uiVault.confirmId = ""; uiVault.removeId = ""; }
      }
      if (/^refresh/.test(msg.action || "")) uiVault.pending = "";
      if (typeof setTimeout !== "function") return;
      clearTimeout(uiVault.poll);
      const v = state.accountVault;
      // 浏览器添加账号进行中（等待授权 / 正在保存）、后台刷新额度进行中都轮询；完成后档案有新数据，顺带重读档案
      const logging = ["waiting", "exchanging"].includes(v?.login?.phase || "");
      const refreshing = Boolean(v?.refresh?.running);
      if (v?.busy || logging || refreshing) uiVault.poll = setTimeout(() => { if (state.page === "ac") post({ type: "getAccountVault" }); }, refreshing ? 2000 : 3000);
      if (v?.login?.phase === "done" && v.login.at !== uiVault.loginSeen) { uiVault.loginSeen = v.login.at; post({ type: "getAccountArchive" }); }
      if (v?.refresh && !v.refresh.running && v.refresh.at && v.refresh.at !== uiVault.refreshSeen) { uiVault.refreshSeen = v.refresh.at; post({ type: "getAccountArchive" }); }
    }

    function vaultAct(action, id = "") {
      uiVault.pending = action + ":" + id;
      post({ type: "accountVaultAction", action, id });
      rerender();
    }

    /** 后台查询失败原因：有词条用词条，否则用通用文案带上原因码 @param {string} reason */
    function refreshReason(reason) {
      const key = "mon.g.acRefreshR_" + reason;
      const s = t(key);
      return s === key ? t("mon.g.acRefreshR_other", { reason }) : s;
    }

    /** 失败原因：常见原因给可读文案，其余显示原因码（便于反馈排查） */
    function vaultReason(reason) {
      const r = String(reason || "").replace(/^saveCurrent:/, "");
      const key = "mon.g.acVaultR_" + r;
      const s = t(key);
      return s === key ? r || "—" : s;
    }

    /** 顶部状态条：不支持的原因、进行中、上次切换结果（附恢复入口）、最近一次操作失败原因 */
    function vaultBanner(v, nameOf) {
      if (!v) return null;
      // 进行中用账号区自己的转圈（与加载卡共用旋转关键帧，但类名独立、不撞名），其余用静态图标
      const line = (tone, icon, text, extra) => h("div", { class: "g-account-banner g-s", role: "status", "data-tone": tone },
        icon === "spin" ? h("span", { class: "g-account-spin", "aria-hidden": "true" }) : ic(icon), h("span", { text }), extra || null);
      if (!v.supported) {
        const text = v.reason === "ideHost" || v.reason === "noAgy" ? t("mon.g.acVaultIde") : v.reason === "unverifiedVersion" ? t("mon.g.acVaultVersion", { v: v.version || "—" }) : t("mon.g.acVaultOff", { reason: v.reason || "—" });
        return line("", "info", text);
      }
      const restore = v.backup ? h("button", { type: "button", class: "g-btn", "data-f": "ac:restore", disabled: v.busy || Boolean(uiVault.pending), on: { click: () => vaultAct("restore") } }, t("mon.g.acRestore")) : null;
      const last = v.last;
      const r = state.accountVaultResult;
      if (r && !r.ok && r.action !== "status") return line("crit", "alert", t("mon.g.acVaultError", { reason: vaultReason(r.reason) }));
      // 浏览器添加账号：等待授权时可取消；完成 / 失败只在 2 分钟内提示
      const lg = v.login;
      if (lg?.phase === "waiting") return line("", "spin", t("mon.g.acLoginWaiting"),
        h("button", { type: "button", class: "g-btn", "data-f": "ac:loginCancel", on: { click: () => vaultAct("loginCancel") } }, t("mon.g.acCancel")));
      if (lg?.phase === "exchanging" || uiVault.pending.startsWith("login")) return line("", "spin", t("mon.g.acLoginSaving"));
      const fresh = lg && Date.now() - Number(lg.at || 0) < 120000;
      if (fresh && lg.phase === "done") return line("ok", "check", t("mon.g.acLoginDone", { email: lg.email || "—" }));
      if (fresh && lg.phase === "failed") return line("crit", "alert", t("mon.g.acLoginFailed", { reason: vaultReason("login_" + (lg.reason || "")) }));
      // IDE 切换成功：资料已写入、agy 后台已结束，宿主马上刷新窗口
      if (r?.ok && r.action === "switch" && r.reload) return line("", "spin", t("mon.g.acVaultReload"));
      // 后台查询已保存账号的额度 / 套餐 / 头像
      if (v.refresh?.running) return line("", "spin", t("mon.g.acRefreshing"));
      if (v.busy || uiVault.pending.startsWith("switch") || uiVault.pending.startsWith("restore")) return line("", "spin", t("mon.g.acVaultBusy"));
      if (last?.phase === "mismatch") return line("crit", "alert", t("mon.g.acVaultMismatch"), restore);
      if (last?.phase === "failed") return line("crit", "alert", t("mon.g.acVaultFailed", { step: last.step || "—" }), last.kind === "switch" ? restore : null);
      if (identityUnknown(v)) return line("", "info", t("mon.g.acIdentityUnknown"));
      if (v.identityState === "signedOut") return line("", "info", t("mon.g.acVaultR_signedOut"));
      if (last?.phase === "verified") return line("ok", "check", last.kind === "restore" ? t("mon.g.acVaultRestored") : t("mon.g.acVaultVerified", { name: nameOf(last.targetId) }));
      if (last?.phase === "cancelled") return line("", "info", t("mon.g.acVaultCancelled"));
      if (r?.ok && r.action === "save") return line("ok", "check", t("mon.g.acVaultSaved"));
      return null;
    }

    /** 卡片底部：当前账号可保存登录；已保存的其他账号可「切换并重启」（内联二次确认）；··· 里移除 */
    function accountFoot(a, v) {
      if (!v?.supported || !a.id || identityUnknown(v)) return null;
      const saved = Array.isArray(v.saved) && v.saved.some((s) => s.id === a.id);
      const busy = v.busy || Boolean(uiVault.pending);
      if (!a.current && saved && uiVault.confirmId === a.id) {
        return h("div", { class: "g-account-confirm", role: "group", "aria-label": t("mon.g.acSwitch") },
          // IDE：写入后刷新窗口（agy 后台重启）；桌面：关闭并重开客户端
          h("p", { class: "g-s", text: t(ctx.host === "ide" ? "mon.g.acSwitchHintIde" : "mon.g.acSwitchHint") }),
          h("div", { class: "g-account-foot" }, h("span", { class: "g-sp" }),
            h("button", { type: "button", class: "g-btn", "data-f": "ac:cancel:" + a.id, on: { click: () => { uiVault.confirmId = ""; rerender(); } } }, t("mon.g.acCancel")),
            h("button", { type: "button", class: "g-btn pri", "data-f": "ac:confirm:" + a.id, disabled: busy, on: { click: () => vaultAct("switch", a.id) } }, t("mon.g.acSwitchConfirm"))));
      }
      // 未保存登录资料的其他账号不放禁用按钮，只给一行完整说明（少一个点不了的控件）
      const main = a.current
        ? (saved ? h("span", { class: "g-chip", text: t("mon.g.acSavedLogin") })
          : h("button", { type: "button", class: "g-btn", "data-f": "ac:save", disabled: busy, on: { click: () => vaultAct("save") } }, ic("check"), t("mon.g.acSaveCurrent")))
        // 能在浏览器添加账号时，提示用「添加账号」补存这个账号的登录（不必在客户端里退出再登录）
        : !saved ? h("span", { class: "g-s g-account-hint", text: t(v.login ? "mon.g.acNeedsLogin" : "mon.g.acNeedsSave") })
        : h("button", { type: "button", class: "g-btn", "data-f": "ac:switch:" + a.id, disabled: busy, title: t("mon.g.acSwitch"),
          on: { click: () => { uiVault.confirmId = a.id; uiVault.removeId = ""; rerender(); document.querySelector('[data-f="ac:confirm:' + a.id + '"]')?.focus(); } } }, ic("refresh"), t("mon.g.acSwitch"));
      const remove = a.current ? null : h("details", { class: "g-account-menu" },
        h("summary", { title: t("mon.g.acMore"), "aria-label": t("mon.g.acMore"), text: "···" }),
        h("button", { type: "button", class: "g-btn", "data-f": "ac:remove:" + a.id, disabled: busy, on: { click: () => {
          if (uiVault.removeId !== a.id) { uiVault.removeId = a.id; rerender(); return; }
          vaultAct("remove", a.id);
        } } }, ic("x"), t(uiVault.removeId === a.id ? "mon.g.acRemoveConfirm" : "mon.g.acRemove")));
      return h("div", { class: "g-account-foot" }, main, h("span", { class: "g-sp" }), remove);
    }

    let quotaExampleOpen = false;
    let archiveAsked = false;
    let archiveClearArmed = false;
    let archiveMenuOpen = false;
    /** 历史与实时使用同一布局，旧快照仅在状态与采样时间上区分。 */
    function archiveCard(a) { return accountCard({ ...a, sampledAt: a.sampledAt || a.lastSeenAt, status: "stale" }); }

    function buildAccount() {
      if (state.accountArchive === undefined && !archiveAsked) {
        archiveAsked = true;
        if (typeof post === "function") post({ type: "getAccountArchive" });
      }
      if (state.accountVault === undefined && !uiVault.asked) {
        uiVault.asked = true;
        if (typeof post === "function") {
          post({ type: "getAccountVault" });
          // 账号页作为上次记住的页面直接打开时也补一次后台刷新（宿主侧 10 分钟节流）
          post({ type: "accountVaultAction", action: "refreshAuto" });
        }
      }
      const vault = state.accountVault;
      const archive = Array.isArray(state.accountArchive) ? state.accountArchive.slice() : [];
      // 已保存的账号可能还没有额度快照；保留可选项，但绝不冒充实时采样。
      for (const saved of vault?.accounts || []) {
        if (saved.id && !archive.some((a) => a.id === saved.id)) archive.push(saved);
      }
      const meta = state.hostMeta || {};
      const q = meta.quota;
      // 完整投影包含账号自己的分组；旧宿主仍可用 account + quota 组合显示。
      const live = Array.isArray(meta.accounts) && meta.accounts.length ? meta.accounts : meta.account ? [{ ...meta.account, groups: q?.groups || [], sampledAt: q?.sampledAt, status: q?.status }] : [];
      const combined = AccountCore?.accountViews ? AccountCore.accountViews(meta, archive) : live.concat(archive);
      // 额度快照和登录身份独立。身份变化时丢弃上一次点击留下的确认，避免误操作。
      const unknown = identityUnknown(vault);
      const identity = vault?.supported ? (unknown ? "unknown" : vault.currentId || "signedOut") : "";
      if (uiVault.identity !== identity) {
        uiVault.identity = identity; uiVault.confirmId = ""; uiVault.removeId = "";
      }
      const accounts = combined.map((a) => ({ ...a,
        status: state.accountMetaFailed ? "stale" : a.status,
        current: vault?.supported ? !unknown && Boolean(a.id && a.id === vault.currentId) : !state.accountMetaFailed && a.current,
      })).sort((a, b) => Number(b.current) - Number(a.current));
      const hasData = (q?.status === "live" || q?.status === "stale") && Array.isArray(q.groups) && q.groups.length > 0;
      const stamp = q?.sampledAt ? new Date(q.sampledAt).toLocaleString(document.documentElement.lang || undefined) : "";
      const note = state.accountMetaFailed || state.accountArchiveError ? t("mon.g.acRefreshFailed")
        : q?.status === "split" ? t("mon.g.acSplit")
        : hasData ? t(q.status === "live" ? "mon.g.acLive" : "mon.g.acStale", { time: stamp })
        : accounts.length ? t("mon.g.acSnapshotsHint") : t(q?.status === "ambiguous" ? "mon.g.acAmbiguous" : "mon.g.acUnavailable");
      // 刷新：重读档案与宿主采样，并让后台立即查询所有已保存账号的额度 / 套餐 / 头像（不受 10 分钟节流）
      const refresh = () => {
        archiveAsked = true; post({ type: "getAccountArchive" }); post({ type: "getAccountVault" });
        const b = state.monitor?.bound; post({ type: "getHostMeta", hostSource: b?.hostSource || "", sessionId: b?.sessionId || "", childId: state.selectedChildId || "" });
        if (vault?.supported) post({ type: "accountVaultAction", action: "refresh" });
      };
      /** 切换结果里只有短 ID：按卡片数据找回名称，找不到时退回短 ID */
      const nameOf = (id) => { const a = accounts.find((x) => x.id === id) || vault?.accounts?.find((x) => x.id === id); return a?.name || a?.email || id; };
      const currentSaved = Boolean(vault?.supported && vault.currentId && vault.saved?.some((s) => s.id === vault.currentId));
      // 头像索引：档案（带 avatar）→ 保险库已保存账号 → 当前账号；卡片按 ID 取
      avatarById = new Map();
      for (const x of archive.concat(vault?.accounts || [])) if (x?.id && x.avatar) avatarById.set(x.id, x.avatar);
      if (vault?.currentId && vault.currentAvatar) avatarById.set(vault.currentId, vault.currentAvatar);
      // 浏览器添加账号：宿主支持联网登录（login 状态存在）且支持切换时显示；进行中置灰
      const logging = ["waiting", "exchanging"].includes(vault?.login?.phase || "");
      const addBtn = vault?.supported && vault.login ? h("button", { type: "button", class: "g-btn pri", "data-f": "ac:login", disabled: vault.busy || logging || Boolean(uiVault.pending),
        title: t("mon.g.acAddTip"), on: { click: () => vaultAct("login") } }, ic("plus"), t("mon.g.acAdd")) : null;
      const example = () => h("details", { open: quotaExampleOpen || undefined, on: { toggle: (e) => { quotaExampleOpen = e.currentTarget.open; } } },
        h("summary", {}, exampleBadge(), " ", t("mon.g.acNote")), h("div", { class: "g-bento" }, SAMPLE_QUOTA.map((g) => card("c6", "dual", g.key === "demo" ? t("mon.g.acGroupDemo") : quotaGroupName(g.key), t("mon.g.example"),
          quotaRow(t("mon.g.acFive"), g.five), quotaRow(t("mon.g.acWeek"), g.wk)))));
      // 筛选：状态（是否已保存登录，可切换）与额度档（两项周限里较低的一项）；当前账号始终视为可切换
      const savedIds = new Set((vault?.saved || []).map((s) => s.id));
      const shown = accounts.filter((a) => {
        const saved = savedIds.has(a.id) || Boolean(a.current && currentSaved);
        if (uiAcc.st === "saved" && !saved) return false;
        if (uiAcc.st === "unsaved" && saved) return false;
        return uiAcc.q === "all" || quotaBand(a) === uiAcc.q;
      });
      // 排序：默认沿用「当前优先 + 最近采样」；按额度排序时没有数据的排最后
      const byPct = (fam) => (x, y) => (weekPct(y, fam) ?? -1) - (weekPct(x, fam) ?? -1);
      if (uiAcc.sort === "gemini" || uiAcc.sort === "claude") shown.sort(byPct(uiAcc.sort));
      else if (uiAcc.sort === "name") shown.sort((x, y) => String(x.name || x.email || "").localeCompare(String(y.name || y.email || ""), document.documentElement.lang || undefined));
      const filtered = uiAcc.st !== "all" || uiAcc.q !== "all";
      const sortSel = h("select", { class: "g-sel", "aria-label": t("mon.g.acSort"), "data-f": "acv:sort", on: { change: (e) => setAccView("sort", e.target.value) } },
        ACC_SORTS.map((s) => h("option", { value: s, selected: uiAcc.sort === s }, t(ACC_LABELS[s]))));
      const viewBar = accounts.length > 1 ? h("div", { class: "g-bar g-account-filters" },
        sortSel,
        seg(t("mon.g.acFilterSt"), ACC_STS.map((s) => [s, t(ACC_LABELS["st:" + s])]), uiAcc.st, (id) => setAccView("st", id), "acv:st"),
        seg(t("mon.g.acFilterQ"), ACC_QS.map((s) => [s, t(ACC_LABELS["q:" + s])]), uiAcc.q, (id) => setAccView("q", id), "acv:q"),
        h("span", { class: "g-sp" }),
        h("span", { class: "g-s", "aria-live": "polite", text: t("mon.g.acShown", { n: shown.length, total: accounts.length }) })) : null;
      return h("div", { class: "g-view g-account-view" },
        h("div", { class: "g-bar g-account-toolbar" }, h("b", { text: t("mon.g.acArchiveTitle") }),
          h("span", { class: "g-s", text: t("mon.g.acAccountsCount", { n: accounts.length }) }), h("span", { class: "g-sp" }),
          // 保存当前登录：桌面端支持且当前账号尚未保存时显示（已保存则卡片上标「可切换」）
          vault?.supported && (unknown ? vault.canVerify === true : vault.currentId && !currentSaved) ? h("button", { type: "button", class: "g-btn", "data-f": "ac:saveTop", disabled: vault.busy || Boolean(uiVault.pending),
            title: t(unknown ? "mon.g.acIdentityUnknown" : "mon.g.acAddHint"), on: { click: () => vaultAct("save") } }, ic("check"), t(unknown ? "mon.g.acVerifySave" : "mon.g.acSaveCurrent")) : null,
          addBtn,
          h("button", { type: "button", class: "g-btn", "data-f": "ac:refreshArchive", title: t("mon.refresh"), "aria-label": t("mon.refresh"), on: { click: refresh } }, ic("refresh")),
          h("details", { class: "g-account-menu", open: archiveMenuOpen || undefined, on: { toggle: (e) => { if (e.currentTarget.isConnected) archiveMenuOpen = e.currentTarget.open; } } },
            h("summary", { title: t("mon.g.acMore"), text: "···" }),
            h("button", { type: "button", class: "g-btn", "data-f": "ac:clearArchive", on: { click: () => {
              if (!archiveClearArmed) { archiveClearArmed = true; archiveMenuOpen = true; rerender(); return; }
              archiveClearArmed = false; post({ type: "clearAccountArchive" });
            } } }, ic("x"), t(archiveClearArmed ? "mon.g.acArchiveConfirm" : "mon.g.acArchiveClear")))),
        h("div", { class: "g-account-note g-s", role: "status" }, ic("info"), note),
        vaultBanner(vault, nameOf),
        // 只有一个可切换账号时提示怎样添加第二个（渐进披露：够用后不再占位）
        vault?.supported && (vault.saved?.length || 0) < 2 ? h("div", { class: "g-account-note g-s" }, ic("plus"), t(vault.login ? "mon.g.acAddHintLogin" : "mon.g.acAddHint")) : null,
        viewBar,
        shown.length ? h("div", { class: "g-account-grid", "data-scroll-key": "accounts" }, shown.map((a) => a.status === "stale" && !a.current ? archiveCard(a) : accountCard(a))) : null,
        // 有账号但全被筛掉：说明并给出一键清除筛选
        accounts.length && !shown.length && filtered ? h("div", { class: "g-empty g-account-nomatch" }, h("span", { text: t("mon.g.acNoMatch") }),
          h("button", { type: "button", class: "g-btn", "data-f": "acv:clear", on: { click: () => { setAccView("st", "all"); setAccView("q", "all"); } } }, t("mon.g.rqClear"))) : null,
        !accounts.length && hasData ? h("div", { class: "g-bento" }, q.groups.map((g) => card("c6", "dual", quotaGroupName(g.id), "", quotaRow(t("mon.g.acFive"), realSlot(g.five)), quotaRow(t("mon.g.acWeek"), realSlot(g.week))))) : null,
        !accounts.length && !hasData ? [h("p", { class: "g-empty", text: t("mon.g.acArchiveEmpty") }), example()] : null);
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

    // ---- 页面 09 执行步骤：有绑定库就读真实时间，命名计划和示例独立 ----
    const uiTk = { k: "run", open: true, expandedKey: "" };

    /** 长耗时以分秒显示；零毫秒与缺失区分，不根据刷新时刻猜测已经结束的时间。 */
    function elapsedLabel(ms) {
      if (!Number.isFinite(ms) || ms < 0) return "—";
      if (ms < 1000) return Core.formatMs(ms);
      if (ms < 60000) return (ms / 1000).toFixed(1) + " s";
      return Math.floor(ms / 60000) + ":" + String(Math.floor(ms / 1000) % 60).padStart(2, "0");
    }

    /** 步骤不是命名计划；仅在所有可见起止都明确时计算该批记录的墙钟跨度，绝不相加并行耗时。 */
    function buildExecutionSteps(snap, data) {
      const rows = data.rows;
      const complete = (r) => Number.isFinite(r.startedMs) && Number.isFinite(r.completedMs) && r.completedMs >= r.startedMs;
      const span = rows.length && rows.every(complete)
        ? Math.max(...rows.map((r) => r.completedMs)) - Math.min(...rows.map((r) => r.startedMs)) : null;
      const expanded = uiTk.expandedKey === snap.key;
      const limit = expanded ? rows.length : 8;
      const list = rows.slice(0, limit).map((r) => {
        const closed = Number.isFinite(r.completedMs) && (!Number.isFinite(r.startedMs) || r.completedMs >= r.startedMs);
        const running = !closed && r.running && snap.status === "active" && state.monitor.bindState === "bound";
        const status = closed ? t("mon.g.tkStDone") : running ? t("mon.g.tkStRun") : Number.isFinite(r.startedMs) ? t("mon.g.tkAwaitEnd") : t("mon.g.tkRecorded");
        const elapsed = complete(r) ? r.completedMs - r.startedMs : running && Number.isFinite(data.sampledAt) && Number.isFinite(r.startedMs) ? data.sampledAt - r.startedMs : null;
        const stamp = fmtClock(r.startedMs || r.createdMs);
        return h("li", {}, tone(closed ? "ok" : running ? "low" : "", closed ? "check" : running ? "spin" : "circle", status),
          h("span", { class: "g-trunc", text: t("mon.g.tkStepN", { n: r.index }) }),
          h("span", { class: "g-s", text: stamp }), h("b", { class: "sec", text: elapsedLabel(elapsed) }));
      });
      return h("div", { class: "g-view" }, card("", "layers", t("mon.g.tkReal"), data.truncated ? t("mon.g.tkRecent", { n: rows.length }) : String(rows.length),
        h("p", { class: "g-note", text: t("mon.g.tkMetaNote") }), rows.length ? h("ul", { class: "g-steps" }, list) : moEmpty(t("mon.g.tkNoRecords")),
        rows.length > 8 ? h("button", { type: "button", class: "g-btn", "aria-expanded": String(expanded), "data-f": "tk:recent", on: { click: () => act(() => { uiTk.expandedKey = expanded ? "" : snap.key; }, "tk:recent") } }, t(expanded ? "ui.collapse" : "ui.expand")) : null,
        rows.length ? h("div", { class: "g-row" }, h("span", { class: "g-s", text: t("mon.g.tkSpan") }), h("b", { text: elapsedLabel(span) })) : null));
    }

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
      const snap = state.monitor?.snapshot;
      if (snap && Array.isArray(snap.executionSteps?.rows)) return buildExecutionSteps(snap, snap.executionSteps);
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
      const ringLabel = n ? t("mon.g.tkRingAria", { done: dn, total: n, p: pc }) : t("mon.g.tkRingNone");
      const frame = h("div", { class: "g-frame nar" },
        h("div", { class: "g-tk-hd" }, h("b", { text: t("mon.g.nav.tk") }), h("span", { class: "g-chip", text: n ? `${dn} / ${n}` : "—" }),
          h("button", { type: "button", class: "g-btn g-push", "aria-expanded": String(s.open), "data-f": "tk:tg", on: { click: () => act(() => { s.open = !s.open; }, "tk:tg") } }, s.open ? t("ui.collapse") : t("ui.expand"))),
        s.open
          ? h("div", {},
              h("div", { class: "g-tk-main" }, ring(pc, ringLabel), h("div", { class: "g-tk-txt" }, h("b", { text: head }), h("div", { class: "g-s", text: d.title }))),
              list,
              h("div", { class: "g-tk-ft g-s" }, h("span", { text: t("mon.g.tkTools", { n: d.tools }) }), h("span", { text: t("mon.g.tkElapsed", { time: d.elapsed }) })))
          : h("div", { class: "g-s g-pane-desc", text: `${head} · ${t("mon.g.tkElapsed", { time: d.elapsed })}` }));
      return h("div", { class: "g-view" },
        h("div", { class: "g-bar" }, exampleBadge(),
          seg(t("mon.g.tkStateAria"), KS, s.k, (id) => act(() => { s.k = id; }, `tk:k:${id}`), "tk:k"),
          h("span", { class: "g-note", text: t("mon.g.tkNote") })),
        frame);
    }

    // ---- 页面 10 子智能体：只接受与当前面板、父会话匹配的实测调用；无源才显示带徽标的示例 ----
    const uiSa = { open: null, empty: false, preview: false };
    const SAMPLE_CTX_LIMIT = 983000;
    const SAMPLE_SUBS = [
      { key: "1", st: "done", model: "Carbon", full: "gemini-4-carbon", ctx: 18.4, i: 42000, c: 1200000, o: 18000, tps: 63.5, dur: "3:20", price: [4, 0.2, 20], err: false },
      { key: "2", st: "run", model: "Neon", full: "gemini-4-neon", ctx: 9.2, i: 8000, c: 310000, o: 4200, tps: 71, dur: "1:05", price: [3, 0.15, 15], err: false },
      { key: "3", st: "fail", model: "Hydrogen", full: "gemini-4-hydrogen", ctx: 97, i: 15000, c: 90000, o: 800, tps: null, dur: "0:42", price: [1.5, 0.075, 7.5], err: true },
    ];
    /** 示例费用：按示例价目折算，仅用于演示版式 */
    const subCost = (x) => (x.i * x.price[0] + x.c * x.price[1] + x.o * x.price[2]) / 1e6;

    function buildSubagents() {
      const bound = state.monitor?.bound;
      const calls = state.hostMeta?.subagentCalls;
      if (ctx.host === "desktop" && bound?.hostSource === "desktop" && calls?.hostSource === "desktop" &&
          calls.sessionId === bound.sessionId && Array.isArray(calls.rows)) {
        const rows = calls.rows.map((x) => {
          // 会话切换或关闭行时由监控消息层撤销选择；只使用属于当前展开行的指标响应。
          const open = state.selectedChildId === x.id;
          const metrics = open && calls.metrics?.childId === x.id ? calls.metrics : null;
          const statusKey = { running: "mon.g.saRun", stopping: "mon.g.saStopping", stopped: "mon.g.saStopped", done: "mon.g.saDone" }[x.status] || "mon.g.saUnknown";
          return h("div", {}, h("button", { type: "button", class: "g-btn g-sa-row", "aria-expanded": String(open), "data-f": "sa:call:" + x.id,
            on: { click: () => act(() => ctx.selectSubagent(open ? "" : x.id), "sa:call:" + x.id) } },
          ic("bot"), h("span", { class: "g-mono", text: x.id.slice(0, 8) }), h("span", { class: "g-chip", text: t(statusKey) })),
          open ? h("div", { class: "g-s g-sa-det" }, h("span", { text: x.id }),
            h("span", { text: t("mon.g.saStarted", { time: fmtClock(x.createdMs) }) }),
            h("span", { text: t("mon.g.saStepCount", { n: x.stepCount ?? "—" }) }),
            h("span", { text: t("mon.model") + ": " + (metrics?.model || "—") }),
            h("span", { text: t("mon.g.saTokens", { i: fmtTok(metrics?.input), c: fmtTok(metrics?.cache), o: fmtTok(metrics?.output) }) })) : null);
        });
        return h("div", { class: "g-view" }, card("", "bot", t("mon.g.saObserved"), String(rows.length),
          h("p", { class: "g-note", text: t("mon.g.saPartial") }), rows.length ? rows : moEmpty(t("mon.g.saNoObserved"))));
      }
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
      // 真实列表在受限时整块屏蔽；示例折叠独立展现，徽标在收起和展开时都保留。
      return h("div", { class: "g-view" }, card("", "info", t("mon.g.saUnavailable"), "",
        h("p", { class: "g-note", role: "note", text: t(ctx.host === "ide" ? "mon.g.saIdeLimit" : "mon.g.saNote") })),
        h("details", { class: "g-card", open: s.preview, on: { toggle: (e) => { s.preview = e.target.open; } } },
          h("summary", {}, exampleBadge(), " ", t("mon.g.saPreview")),
          h("div", { class: "g-bar" },
            seg(t("mon.g.saStateAria"), [[false, t("mon.g.saList")], [true, t("mon.g.saNoList")]], s.empty, (id) => act(() => { s.empty = id; s.open = null; }, `sa:e:${id}`), "sa:e"), refBadge()), frame));
    }

    // 只列出宿主明确标记为活跃的会话。目录修改时间不能作为运行状态或任务耗时。
    function buildSidebarSessions() {
      const all = state.monitor?.candidates || [];
      const active = all.filter((c) => c.status === "active");
      const notice = t("mon.g.sdCoverage");
      return h("div", { class: "g-view" }, card("", "folder", t("mon.g.sdTitle"), String(active.length),
        h("p", { class: "g-note", text: notice }),
        active.length ? active.map((c) => h("button", { type: "button", class: "g-ss g-session-link", "data-f": "sd:" + c.key,
          on: { click: () => ctx.openSession(c) } },
          h("span", { class: "g-ss-top" }, ic("spin"), h("b", { class: "g-mono", text: "#" + c.shortId }), h("span", { class: "g-chip", text: c.hostSource })),
          h("span", { class: "g-ss-meta", text: t("mon.g.sdLastActive", { time: c.lastActiveAt ? new Date(c.lastActiveAt).toLocaleString(document.documentElement.lang) : "—" }) }),
          h("span", { class: "g-s", text: t("mon.g.sdOpenRequests") })))
          : h("div", { class: "g-empty", text: t("mon.g.sdNoConfirmed") })));
    }

    // ==== SECTION:pages-next ====

    /** 页面 id → 渲染函数；尚未实现的页面由 monitor.js 回落到旧板块 */
    const builders = { ov: buildOverview, rq: buildRequests, ac: buildAccount, pr: buildPrices, st: buildSettings, mo: buildPopoverPage, sm: buildSummaryPage, tk: buildTask, sa: buildSubagents, sd: buildSidebarSessions };
    // ==== SECTION:export ====
    // ic 一并导出：monitor.js 的图标轨与页头要用同一套图标；apply* 用于宿主推送的按天请求、单条详情与单轮轨迹
    /** 进入账号页：「当前」选中动画重新播一次 */
    const accountEnter = () => { uiAcc.animatedFor = ""; };
    return { builders, ic, applyRequestsDay, applyRequestItem, applyChatTurn, applyAgentState, accountEnter,
      openRqMode, reloadRequests: reloadRqAll, requestsAll: () => uiRqAll.on,
      // 账号切换回执：清理确认态并在进行中轮询状态
      onAccountVault };
  }

  win.AGPMonitorPages = { create };
})();
