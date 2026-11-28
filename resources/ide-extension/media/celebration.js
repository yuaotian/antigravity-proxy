/*
 * Antigravity-Proxy 公开重置公告轻庆祝动效引擎（方案 E 六款彩蛋池 · 纯 Canvas 本地绘制）。
 *
 * 严格约束（CSP & 无障碍）：
 * - 零内联 style="" 属性、零外部脚本/图片依赖、零 Emoji；
 * - 全部 6 款候选动效（彩带 ribbons / 星芒 stars / 纸飞机 planes / 棱镜涟漪 prism / 几何风铃 origami / 微礼花 burst）
 *   在公告卡片局部 <canvas> 上绘制，目标时长约 800ms，pointer-events: none，绝不抢占键盘焦点；
 * - 系统开启 prefers-reduced-motion: reduce 时绝不创建粒子或绘制动画，仅通过回调函数播报无障碍状态文案；
 * - 预览模式（preview）与真实事件播放严格分离，不修改任何已读或认领游标。
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  } else {
    root.AGPCelebration = api;
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const EFFECT_IDS = Object.freeze(["ribbons", "stars", "planes", "prism", "origami", "burst"]);
  const DURATION_MS = 820;
  const PALETTE = Object.freeze(["#2563EB", "#059669", "#0EA5E9", "#D97706", "#7C3AED", "#EC4899"]);

  /** @param {number} seed */
  function createRng(seed) {
    let x = (seed >>> 0) || 1;
    return () => {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return ((x >>> 0) % 10000) / 10000;
    };
  }

  /** 检测系统是否开启“减少动态效果” */
  function prefersReducedMotion() {
    try {
      return Boolean(
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches
      );
    } catch {
      return false;
    }
  }

  /** 按顺序轮换预览款（纯函数，不改任何持久记录） */
  function nextPreviewEffect(currentId) {
    const idx = EFFECT_IDS.indexOf(String(currentId || ""));
    return EFFECT_IDS[(idx + 1) % EFFECT_IDS.length];
  }

  /** 生成各款动效的粒子/图元初始态 */
  function buildParticles(effectId, width, height, rand) {
    const w = Math.max(180, width);
    const h = Math.max(80, height);

    if (effectId === "ribbons") {
      return Array.from({ length: 22 }, (_, i) => ({
        x: w * (0.06 + rand() * 0.88),
        y: -8 - rand() * 16,
        dx: (rand() - 0.5) * 70,
        dy: h * (0.72 + rand() * 0.45),
        rot: (rand() > 0.5 ? 1 : -1) * (1.8 + rand() * 3.2),
        delay: rand() * 0.16,
        shape: i % 3 === 0 ? "strip" : i % 3 === 1 ? "petal" : "dot",
        color: PALETTE[i % PALETTE.length],
      }));
    }

    if (effectId === "stars") {
      return Array.from({ length: 14 }, (_, i) => ({
        x: w * (0.08 + rand() * 0.84),
        y: h * (0.14 + rand() * 0.72),
        size: 6 + rand() * 7,
        rot: rand() * Math.PI,
        delay: rand() * 0.22,
        color: PALETTE[i % PALETTE.length],
      }));
    }

    if (effectId === "planes") {
      return Array.from({ length: 5 }, (_, i) => ({
        x0: w * (0.04 + i * 0.14),
        y0: h * (0.72 - rand() * 0.32),
        dx: w * (0.34 + rand() * 0.28),
        dy: -(h * (0.28 + rand() * 0.34)),
        delay: i * 0.06,
        color: PALETTE[i % PALETTE.length],
      }));
    }

    if (effectId === "prism") {
      return Array.from({ length: 4 }, (_, i) => ({
        cx: w * 0.5,
        cy: h * 0.52,
        maxR: Math.max(w, h) * (0.24 + i * 0.11),
        delay: i * 0.08,
        color: PALETTE[i % PALETTE.length],
      }));
    }

    if (effectId === "origami") {
      return Array.from({ length: 15 }, (_, i) => ({
        x: w * (0.1 + rand() * 0.8),
        y0: h * (0.78 + rand() * 0.22),
        dx: (rand() - 0.5) * 44,
        dy: -(h * (0.62 + rand() * 0.36)),
        rot: (rand() > 0.5 ? 1 : -1) * (1.2 + rand() * 2.2),
        delay: rand() * 0.18,
        kind: i % 3,
        color: PALETTE[i % PALETTE.length],
      }));
    }

    // burst：左右双侧微礼花
    const origins = [[w * 0.24, h * 0.52], [w * 0.76, h * 0.52]];
    const items = [];
    origins.forEach(([ox, oy], oi) => {
      for (let i = 0; i < 11; i++) {
        const angle = (i / 11) * Math.PI * 2 + rand() * 0.28;
        const dist = 34 + rand() * Math.min(82, w * 0.22);
        items.push({
          ox,
          oy,
          vx: Math.cos(angle) * dist,
          vy: Math.sin(angle) * dist - 14,
          angle,
          delay: oi * 0.07 + rand() * 0.06,
          color: PALETTE[(i + oi * 3) % PALETTE.length],
        });
      }
    });
    return items;
  }

  /** 绘制几何四角星 */
  function drawStar(ctx, x, y, r, rot, color, alpha) {
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.translate(x, y);
    ctx.rotate(rot);
    ctx.fillStyle = color;
    ctx.beginPath();
    const inner = r * 0.32;
    for (let i = 0; i < 8; i++) {
      const rad = i % 2 === 0 ? r : inner;
      const a = (i * Math.PI) / 4;
      const px = Math.cos(a) * rad;
      const py = Math.sin(a) * rad;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fill();
    ctx.restore();
  }

  /** 在指定 Canvas 上渲染一帧 */
  function renderFrame(ctx, effectId, particles, progress, width, height) {
    ctx.clearRect(0, 0, width, height);

    if (effectId === "ribbons") {
      for (const p of particles) {
        const local = Math.max(0, Math.min(1, (progress - p.delay) / (1 - p.delay)));
        if (local <= 0 || local >= 1) continue;
        const ease = 1 - Math.pow(1 - local, 2.2);
        const alpha = local < 0.15 ? local / 0.15 : local > 0.78 ? (1 - local) / 0.22 : 0.92;
        const x = p.x + p.dx * ease + Math.sin(local * Math.PI * 2) * 8;
        const y = p.y + p.dy * ease;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
        ctx.translate(x, y);
        ctx.rotate(p.rot * local);
        ctx.fillStyle = p.color;
        if (p.shape === "strip") ctx.fillRect(-2.5, -7, 5, 14);
        else if (p.shape === "petal") ctx.fillRect(-4, -4, 8, 8);
        else {
          ctx.beginPath();
          ctx.arc(0, 0, 3.2, 0, Math.PI * 2);
          ctx.fill();
        }
        ctx.restore();
      }
      return;
    }

    if (effectId === "stars") {
      for (const p of particles) {
        const local = Math.max(0, Math.min(1, (progress - p.delay) / (1 - p.delay)));
        if (local <= 0 || local >= 1) continue;
        const pulse = Math.sin(local * Math.PI);
        const r = p.size * (0.45 + 0.75 * pulse);
        drawStar(ctx, p.x, p.y, r, p.rot + local * 1.4, p.color, pulse * 0.95);
      }
      return;
    }

    if (effectId === "planes") {
      for (const p of particles) {
        const local = Math.max(0, Math.min(1, (progress - p.delay) / (1 - p.delay)));
        if (local <= 0 || local >= 1) continue;
        const ease = 1 - Math.pow(1 - local, 2);
        const alpha = local < 0.16 ? local / 0.16 : local > 0.8 ? (1 - local) / 0.2 : 0.92;
        const x = p.x0 + p.dx * ease;
        const y = p.y0 + p.dy * ease - Math.sin(local * Math.PI) * 10;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = p.color;
        ctx.fillStyle = p.color;
        ctx.lineWidth = 1.5;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x - 18, y + 6);
        ctx.lineTo(x - 4, y + 2);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.translate(x, y);
        ctx.rotate(-0.24);
        ctx.beginPath();
        ctx.moveTo(11, 0);
        ctx.lineTo(-7, -5);
        ctx.lineTo(-3, 0);
        ctx.lineTo(-7, 5);
        ctx.closePath();
        ctx.globalAlpha = alpha * 0.25;
        ctx.fill();
        ctx.globalAlpha = alpha;
        ctx.stroke();
        ctx.restore();
      }
      return;
    }

    if (effectId === "prism") {
      // 顶部轻扫极光条 + 同心几何涟漪
      const bandAlpha = Math.sin(progress * Math.PI) * 0.58;
      if (bandAlpha > 0.01) {
        const grad = ctx.createLinearGradient(0, 0, width, 0);
        grad.addColorStop(0, "transparent");
        grad.addColorStop(0.25, "#2563EB");
        grad.addColorStop(0.5, "#059669");
        grad.addColorStop(0.75, "#D97706");
        grad.addColorStop(1, "transparent");
        ctx.save();
        ctx.globalAlpha = bandAlpha;
        ctx.fillStyle = grad;
        const bw = width * (0.25 + 0.75 * progress);
        ctx.fillRect((width - bw) / 2, 0, bw, 4);
        ctx.restore();
      }
      for (const p of particles) {
        const local = Math.max(0, Math.min(1, (progress - p.delay) / (1 - p.delay)));
        if (local <= 0 || local >= 1) continue;
        const ease = 1 - Math.pow(1 - local, 2.3);
        const alpha = (1 - local) * 0.65;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        ctx.arc(p.cx, p.cy, 8 + p.maxR * ease, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }
      return;
    }

    if (effectId === "origami") {
      for (const p of particles) {
        const local = Math.max(0, Math.min(1, (progress - p.delay) / (1 - p.delay)));
        if (local <= 0 || local >= 1) continue;
        const ease = 1 - Math.pow(1 - local, 2);
        const alpha = local < 0.18 ? local / 0.18 : (1 - local) * 0.9;
        const x = p.x + p.dx * ease;
        const y = p.y0 + p.dy * ease;
        ctx.save();
        ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
        ctx.translate(x, y);
        ctx.rotate(p.rot * local);
        ctx.strokeStyle = p.color;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        if (p.kind === 0) {
          ctx.arc(0, 0, 5, 0, Math.PI * 2);
        } else if (p.kind === 1) {
          ctx.moveTo(0, -6);
          ctx.lineTo(6, 0);
          ctx.lineTo(0, 6);
          ctx.lineTo(-6, 0);
          ctx.closePath();
        } else {
          ctx.moveTo(0, -6);
          ctx.lineTo(6, 5);
          ctx.lineTo(-6, 5);
          ctx.closePath();
        }
        ctx.stroke();
        ctx.restore();
      }
      return;
    }

    // burst
    for (const p of particles) {
      const local = Math.max(0, Math.min(1, (progress - p.delay) / (1 - p.delay)));
      if (local <= 0 || local >= 1) continue;
      const ease = 1 - Math.pow(1 - local, 2.5);
      const alpha = local < 0.12 ? local / 0.12 : (1 - local) * 0.95;
      const x = p.ox + p.vx * ease;
      const y = p.oy + p.vy * ease + 24 * local * local;
      ctx.save();
      ctx.globalAlpha = Math.max(0, Math.min(1, alpha));
      ctx.translate(x, y);
      ctx.rotate(p.angle + local * 1.8);
      ctx.fillStyle = p.color;
      ctx.fillRect(-4.5, -2, 9, 4);
      ctx.restore();
    }
  }

  /**
   * 创建公告局部动效播放器实例（每个公告卡片绑定一个）。
   * @param {{
   *   cardEl: () => HTMLElement | null,
   *   canvasEl: () => HTMLCanvasElement | null,
   *   liveEl: () => HTMLElement | null,
   *   durationMs?: number,
   * }} hooks
   */
  function createCelebrationPlayer(hooks) {
    let rafId = 0;
    let stopTimer = 0;
    let playing = false;

    function stop() {
      const wasPlaying = playing;
      playing = false;
      if (rafId && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
      }
      rafId = 0;
      if (stopTimer) {
        clearTimeout(stopTimer);
        stopTimer = 0;
      }
      const card = hooks.cardEl ? hooks.cardEl() : null;
      if (card) card.classList.remove("is-celebrating");
      const canvas = hooks.canvasEl ? hooks.canvasEl() : null;
      if (canvas) {
        const ctx = canvas.getContext && canvas.getContext("2d");
        if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
        canvas.hidden = true;
      }
      if (wasPlaying && typeof hooks.onEnd === "function") {
        try { hooks.onEnd(); } catch { /* ignore */ }
      }
    }

    /**
     * 播放一款轻庆祝反馈（目标约 0.8s，不抢焦点；减动模式仅更新无障碍文字）。
     * @param {{ effectId?: string, announceText?: string, forceReducedMotion?: boolean }} opts
     */
    function play(opts = {}) {
      stop();
      const effectId = EFFECT_IDS.includes(String(opts.effectId || "")) ? String(opts.effectId) : EFFECT_IDS[0];
      const live = hooks.liveEl ? hooks.liveEl() : null;
      if (live && opts.announceText) {
        // 先清空再写入，保证读屏在连续播报时能重新触发 aria-live
        live.textContent = "";
        live.textContent = String(opts.announceText);
      }

      const reduced = opts.forceReducedMotion !== undefined ? Boolean(opts.forceReducedMotion) : prefersReducedMotion();
      const card = hooks.cardEl ? hooks.cardEl() : null;
      const canvas = hooks.canvasEl ? hooks.canvasEl() : null;

      if (reduced || !canvas || typeof canvas.getContext !== "function") {
        // 减少动态效果模式：绝不创建粒子、不画 Canvas，仅保留文字播报
        return { effectId, reduced: true, playedParticles: false };
      }

      const rect = (card || canvas).getBoundingClientRect();
      const cssW = Math.max(200, Math.round(rect.width || 320));
      const cssH = Math.max(96, Math.round(rect.height || 120));
      const dpr = Math.min(2, (typeof window !== "undefined" && window.devicePixelRatio) || 1);
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
      canvas.hidden = false;

      const ctx = canvas.getContext("2d");
      if (!ctx) {
        canvas.hidden = true;
        return { effectId, reduced: false, playedParticles: false };
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (card) card.classList.add("is-celebrating");
      playing = true;
      const durationMs = Math.max(500, Math.min(1200, Number(hooks.durationMs) || DURATION_MS));
      const particles = buildParticles(effectId, cssW, cssH, createRng((Date.now() ^ Math.floor(Math.random() * 65535)) >>> 0));
      const startTs = typeof performance !== "undefined" ? performance.now() : Date.now();

      const tick = (nowTs) => {
        const elapsed = (nowTs || Date.now()) - startTs;
        const progress = Math.min(1, Math.max(0, elapsed / durationMs));
        renderFrame(ctx, effectId, particles, progress, cssW, cssH);
        if (progress < 1) {
          rafId = requestAnimationFrame(tick);
        } else {
          stop();
        }
      };

      if (typeof requestAnimationFrame === "function") {
        rafId = requestAnimationFrame(tick);
      } else {
        stopTimer = /** @type {any} */ (setTimeout(stop, durationMs));
      }
      return { effectId, reduced: false, playedParticles: true };
    }

    return { play, stop, isPlaying: () => playing };
  }

  return Object.freeze({
    EFFECT_IDS,
    DURATION_MS,
    prefersReducedMotion,
    nextPreviewEffect,
    createCelebrationPlayer,
  });
});
