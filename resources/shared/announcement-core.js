// @ts-check
"use strict";

/**
 * 公开额度重置公告核心与跨进程去重认领账本（单一职责：解析校验公开索引 + 维护基线/缓存/原子认领）。
 *
 * 严格口径（对齐方案 E 第 3 节与验收矩阵 N1/N2/N3）：
 * 1. 数据源为公开状态索引（Antigravity Resets），绝非个人额度查询接口；
 * 2. 界面严格区分「公告发布时间 (publishedAt)」与「上次成功检查时间 (lastCheckedAt)」；
 * 3. 网络失败/超时保留上次可信缓存并标离线提示，绝不清空基线游标；
 * 4. 首次得到可信公告仅建立基线（不播放庆祝）；仅严格更新的已发布 regular 公告且在有效期内、
 *    且存在可见面板时，通过 OS 级原子文件创建 (wx) 认领「来源 + 公告 ID」，确保两宿主并发仅庆祝一次；
 * 5. banked 公告不播放庆祝，提醒查阅领取说明（不写“已到账”）；
 * 6. 重复、乱序、预告 (upcomingReset)、示例/种子源 (source !== "verified")、过期公告均不播放；
 * 7. 「查看详情 (markRead)」「预览动效」「恢复默认配置」均不改认领记录与游标。
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const RESETS_API_URL = "https://antigravity-resets.com/api/v1/status";
const SOURCE_ID = "antigravity-resets";
/** 默认过期窗口：72 小时（超过此时间的历史公告不再补播） */
const DEFAULT_EXPIRY_MS = 72 * 60 * 60 * 1000;
/** 方案 E 六款轻庆祝动效池 */
const EFFECT_POOL = Object.freeze(["ribbons", "stars", "planes", "prism", "origami", "burst"]);

/**
 * 严格校验公开原文链接：仅接受有效 https:// URL，拒绝 http / javascript / data / 带凭据 URL。
 * @param {unknown} raw
 * @returns {string}
 */
function validateHttpsUrl(raw) {
  const text = String(raw || "").trim();
  if (!text || text.length > 2048) return "";
  try {
    const u = new URL(text);
    if (u.protocol !== "https:") return "";
    if (!u.hostname || u.username || u.password) return "";
    return u.toString();
  } catch {
    return "";
  }
}

/**
 * 清理短字符串映射（用于 summary / textI18n）。
 * @param {unknown} obj
 * @returns {Record<string, string>}
 */
function sanitizeStringMap(obj) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  for (const [k, v] of Object.entries(obj)) {
    if (typeof v === "string" && v.trim()) {
      out[String(k).trim()] = v.trim().slice(0, 1200);
    }
  }
  return out;
}

/**
 * 解析并校验 Antigravity Resets 公开状态 API 载荷。
 * @param {any} payload
 */
function parseResetsApiPayload(payload) {
  if (!payload || typeof payload !== "object") {
    return { ok: false, trusted: false, latest: null, upcoming: null, generatedAt: "" };
  }
  const latestRaw = payload.latest && typeof payload.latest === "object" ? payload.latest : null;
  const upcomingRaw = payload.upcomingReset && typeof payload.upcomingReset === "object" ? payload.upcomingReset : null;

  /** @type {any} */
  let latest = null;
  if (latestRaw) {
    const id = String(latestRaw.id || "").trim();
    const publishedAt = String(latestRaw.timestamp || "").trim();
    const publishedAtMs = publishedAt && Number.isFinite(Date.parse(publishedAt)) ? Date.parse(publishedAt) : 0;
    const rawType = String(latestRaw.type || "").trim().toLowerCase();
    const type = rawType === "regular" || rawType === "banked" ? rawType : "unknown";
    const feedSource = String(latestRaw.source || "").trim().toLowerCase();
    const url = validateHttpsUrl(latestRaw.url);
    const models = Array.isArray(latestRaw.models)
      ? latestRaw.models.map((m) => String(m || "").trim()).filter(Boolean).slice(0, 12)
      : [];
    const summary = sanitizeStringMap(latestRaw.summary);
    const textI18n = sanitizeStringMap(latestRaw.textI18n);
    const quoteText = typeof latestRaw.quoteText === "string" ? latestRaw.quoteText.trim().slice(0, 1200) : "";
    const authorName = String(latestRaw.authorName || "").trim().slice(0, 80);
    const authorHandle = String(latestRaw.authorHandle || "").trim().slice(0, 80);

    // 可信判定：必须包含稳定 ID、合法时间、明确 regular/banked 类型、官方 verified 标记、以及已校验 HTTPS 原文链接
    const trusted = Boolean(
      id &&
      publishedAtMs > 0 &&
      (type === "regular" || type === "banked") &&
      feedSource === "verified" &&
      url
    );

    latest = {
      source: SOURCE_ID,
      claimKey: id ? `${SOURCE_ID}:${id}` : "",
      id,
      publishedAt,
      publishedAtMs,
      type,
      feedSource,
      trusted,
      url,
      models,
      authorName,
      authorHandle,
      summary,
      textI18n,
      quoteText,
    };
  }

  /** @type {any} */
  let upcoming = null;
  if (upcomingRaw) {
    const uId = String(upcomingRaw.id || "").trim();
    const uUrl = validateHttpsUrl(upcomingRaw.url);
    const announcedAt = String(upcomingRaw.announcedAt || "").trim();
    const expectedBy = String(upcomingRaw.expectedBy || "").trim();
    const rawType = String(upcomingRaw.type || "").trim().toLowerCase();
    upcoming = {
      id: uId,
      type: rawType || "regular",
      status: String(upcomingRaw.status || "expected").trim(),
      announcedAt,
      expectedBy,
      url: uUrl,
      summary: sanitizeStringMap(upcomingRaw.summary),
      quoteText: typeof upcomingRaw.quoteText === "string" ? upcomingRaw.quoteText.trim().slice(0, 1200) : "",
      // 预告绝不触发庆祝
      eligibleForCelebration: false,
    };
  }

  return {
    ok: true,
    trusted: Boolean(latest && latest.trusted),
    latest,
    upcoming,
    generatedAt: String(payload.generatedAt || "").trim(),
  };
}

/**
 * 根据语言选取公告摘要文本（无对应语言时回退英文或原文）。
 * @param {any} item
 * @param {string} [lang]
 * @returns {string}
 */
function pickLocalizedAnnouncementText(item, lang = "zh-cn") {
  if (!item || typeof item !== "object") return "";
  const summary = item.summary || {};
  const textI18n = item.textI18n || {};
  const l = String(lang || "zh-cn").toLowerCase();
  if (l.startsWith("zh")) {
    return summary["zh-CN"] || summary["zh-cn"] || textI18n["zh-CN"] || textI18n["zh-cn"] || summary.en || item.quoteText || "";
  }
  if (l.startsWith("ru")) {
    return summary.ru || textI18n.ru || summary.en || item.quoteText || "";
  }
  return summary.en || item.quoteText || "";
}

/**
 * 选取下一次庆祝动效：
 * - 首次合格事件（lastEffectId 为空）优先返回彩带 ("ribbons")；
 * - 后续事件从其余 5 款中选取，避免与上一款相同。
 * @param {string | null | undefined} lastEffectId
 * @param {() => number} [rng]
 * @returns {string}
 */
function pickNextEffect(lastEffectId, rng = Math.random) {
  if (!lastEffectId || !EFFECT_POOL.includes(lastEffectId)) {
    return EFFECT_POOL[0];
  }
  const candidates = EFFECT_POOL.filter((id) => id !== lastEffectId);
  const r = typeof rng === "function" ? rng() : Math.random();
  const idx = Math.min(candidates.length - 1, Math.max(0, Math.floor(r * candidates.length)));
  return candidates[idx];
}

/**
 * 预览动效轮换（纯函数，不修改任何已读或认领状态）。
 * @param {string | null | undefined} currentEffectId
 * @param {string | null | undefined} [requestedEffectId]
 * @returns {string}
 */
function pickPreviewEffect(currentEffectId, requestedEffectId) {
  if (requestedEffectId && EFFECT_POOL.includes(requestedEffectId)) {
    return requestedEffectId;
  }
  const curIdx = EFFECT_POOL.indexOf(String(currentEffectId || ""));
  return EFFECT_POOL[(curIdx + 1) % EFFECT_POOL.length];
}

/** 默认跨宿主共享状态目录（同一用户、同一设备由 IDE 与桌面宿主共用） */
function defaultSharedStateDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "antigravity-proxy", "monitor-state");
}

/** 原子写 JSON 文件（临时文件 + rename，防止并发半写入） */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    // Windows 并发 rename 偶发 EPERM/EACCES 时回退清理并重试一次
    try {
      fs.copyFileSync(tmp, filePath);
    } finally {
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
    if (err && /** @type {any} */ (err).code !== "EPERM" && /** @type {any} */ (err).code !== "EACCES") {
      throw err;
    }
  }
}

/** 安全读取 JSON 文件，不存在或损坏返回 null */
function readJsonSafe(filePath) {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

/** 计算认领锁文件名 */
function claimFilePathFor(claimsDir, claimKey) {
  const hash = crypto.createHash("sha256").update(String(claimKey)).digest("hex").slice(0, 32);
  return path.join(claimsDir, `${hash}.claim`);
}

class AnnouncementStore {
  /**
   * @param {{
   *   stateDir?: string,
   *   expiryMs?: number,
   *   hostId?: string,
   *   now?: () => number,
   *   rng?: () => number,
   * }} [opts]
   */
  constructor(opts = {}) {
    this.stateDir = opts.stateDir || defaultSharedStateDir();
    this.statePath = path.join(this.stateDir, "announcement-state.json");
    this.claimsDir = path.join(this.stateDir, "claims");
    this.expiryMs = Number.isFinite(Number(opts.expiryMs)) && Number(opts.expiryMs) > 0
      ? Number(opts.expiryMs)
      : DEFAULT_EXPIRY_MS;
    this.hostId = String(opts.hostId || `host-${process.pid}`);
    this.now = typeof opts.now === "function" ? opts.now : Date.now;
    this.rng = typeof opts.rng === "function" ? opts.rng : Math.random;
  }

  /** 读取当前持久化状态（单调合并缺省字段） */
  loadState() {
    const raw = readJsonSafe(this.statePath);
    return {
      version: 1,
      baselineEstablished: Boolean(raw?.baselineEstablished),
      baselinePublishedAtMs: Number(raw?.baselinePublishedAtMs || 0),
      latestPublishedAtMs: Number(raw?.latestPublishedAtMs || 0),
      latestId: String(raw?.latestId || ""),
      cached: raw?.cached && typeof raw.cached === "object" ? raw.cached : null,
      upcoming: raw?.upcoming && typeof raw.upcoming === "object" ? raw.upcoming : null,
      lastCheckedAt: Number(raw?.lastCheckedAt || 0),
      lastError: String(raw?.lastError || ""),
      readIds: raw?.readIds && typeof raw.readIds === "object" ? { ...raw.readIds } : {},
      lastEffectId: String(raw?.lastEffectId || ""),
    };
  }

  /**
   * 单调合并写回状态：避免并发进程用旧快照回退 baseline/cursor 或丢失其他宿主的已读记录。
   * @param {(current: ReturnType<AnnouncementStore["loadState"]>) => void} mutator
   */
  updateState(mutator) {
    const current = this.loadState();
    mutator(current);
    // 再次读取磁盘做单调防回退合并
    const disk = this.loadState();
    const merged = {
      version: 1,
      baselineEstablished: disk.baselineEstablished || current.baselineEstablished,
      baselinePublishedAtMs: Math.max(disk.baselinePublishedAtMs, current.baselinePublishedAtMs),
      latestPublishedAtMs: Math.max(disk.latestPublishedAtMs, current.latestPublishedAtMs),
      latestId: current.latestPublishedAtMs >= disk.latestPublishedAtMs ? current.latestId : disk.latestId,
      cached: (current.cached && (!disk.cached || (current.cached.publishedAtMs || 0) >= (disk.cached.publishedAtMs || 0)))
        ? current.cached
        : disk.cached,
      upcoming: current.upcoming !== undefined ? current.upcoming : disk.upcoming,
      lastCheckedAt: Math.max(disk.lastCheckedAt, current.lastCheckedAt),
      lastError: current.lastError,
      readIds: { ...disk.readIds, ...current.readIds },
      lastEffectId: current.lastEffectId || disk.lastEffectId,
    };
    writeJsonAtomic(this.statePath, merged);
    return merged;
  }

  /** 检查某个「来源 + 公告 ID」是否已被任一宿主认领 */
  isClaimed(claimKey) {
    if (!claimKey) return false;
    return fs.existsSync(claimFilePathFor(this.claimsDir, claimKey));
  }

  /**
   * OS 级跨进程原子认领（O_CREAT | O_EXCL）：同一设备多个宿主同时到达时至多一个进程成功。
   * @param {string} claimKey
   * @param {{ publishedAtMs: number, hostId?: string }} meta
   * @returns {boolean}
   */
  tryAtomicClaim(claimKey, meta) {
    if (!claimKey) return false;
    fs.mkdirSync(this.claimsDir, { recursive: true });
    const filePath = claimFilePathFor(this.claimsDir, claimKey);
    try {
      const fd = fs.openSync(filePath, "wx");
      try {
        const body = JSON.stringify({
          claimKey,
          hostId: meta.hostId || this.hostId,
          claimedAt: this.now(),
          publishedAtMs: meta.publishedAtMs,
        }) + "\n";
        fs.writeFileSync(fd, body, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (e) {
      if (/** @type {NodeJS.ErrnoException} */ (e).code === "EEXIST") {
        return false;
      }
      throw e;
    }
  }

  /**
   * 评估刚拉取到的公开公告载荷，并在满足全部 N1/N2 条件时执行跨进程原子认领。
   * @param {{
   *   payload: any,
   *   isPanelVisible: boolean,
   *   nowMs?: number,
   *   hostId?: string,
   * }} input
   */
  ingestPayload(input) {
    const nowMs = input.nowMs ?? this.now();
    const isPanelVisible = Boolean(input.isPanelVisible);
    const hostId = input.hostId || this.hostId;
    const parsed = parseResetsApiPayload(input.payload);

    // 不可信（示例/种子/缺链接/缺 ID/非 regular|banked）：绝不覆盖可信缓存，也不清空游标
    if (!parsed.trusted || !parsed.latest) {
      const state = this.updateState((s) => {
        s.upcoming = parsed.upcoming || s.upcoming;
        s.lastError = "untrusted_payload";
      });
      return {
        shouldCelebrate: false,
        reason: "untrusted_payload",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    const item = parsed.latest;
    const before = this.loadState();

    // 规则 1：首次收到可信公告仅建立基线（不播放庆祝）
    if (!before.baselineEstablished) {
      // 使用跨进程原子基线锁，避免双宿主冷启动并发误判第二条为新公告
      this.tryAtomicClaim(`baseline:${item.claimKey}`, { publishedAtMs: item.publishedAtMs, hostId });
      const state = this.updateState((s) => {
        s.baselineEstablished = true;
        s.baselinePublishedAtMs = Math.max(s.baselinePublishedAtMs, item.publishedAtMs);
        s.latestPublishedAtMs = Math.max(s.latestPublishedAtMs, item.publishedAtMs);
        s.latestId = item.id;
        s.cached = item;
        s.upcoming = parsed.upcoming;
        s.lastCheckedAt = nowMs;
        s.lastError = "";
      });
      return {
        shouldCelebrate: false,
        reason: "baseline_established",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    // 规则 2：重复或旧于基线/已见时间（乱序到达）→ 不播放庆祝
    const isStrictlyNewerThanBaseline = item.publishedAtMs > before.baselinePublishedAtMs;
    const isOlderThanLatest = item.publishedAtMs < before.latestPublishedAtMs;
    const isSameAsBaseline = item.publishedAtMs === before.baselinePublishedAtMs;

    if (!isStrictlyNewerThanBaseline || isOlderThanLatest || isSameAsBaseline) {
      const state = this.updateState((s) => {
        s.upcoming = parsed.upcoming;
        s.lastCheckedAt = nowMs;
        s.lastError = "";
      });
      return {
        shouldCelebrate: false,
        reason: isOlderThanLatest ? "out_of_order_older" : "duplicate_or_not_newer",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    // 先更新可信缓存与上次检查时间
    let state = this.updateState((s) => {
      if (item.publishedAtMs >= s.latestPublishedAtMs) {
        s.latestPublishedAtMs = item.publishedAtMs;
        s.latestId = item.id;
        s.cached = item;
      }
      s.upcoming = parsed.upcoming;
      s.lastCheckedAt = nowMs;
      s.lastError = "";
    });

    // 规则 3：banked（储备额度）永不触发轻庆祝，提醒用户查阅领取说明
    if (item.type === "banked") {
      return {
        shouldCelebrate: false,
        reason: "banked_notice",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    // 规则 4：已超过过期窗口 → 过期不补播
    const ageMs = nowMs - item.publishedAtMs;
    if (ageMs > this.expiryMs || ageMs < -5 * 60 * 1000) {
      state = this.updateState((s) => {
        s.baselinePublishedAtMs = Math.max(s.baselinePublishedAtMs, item.publishedAtMs);
      });
      return {
        shouldCelebrate: false,
        reason: ageMs > this.expiryMs ? "expired" : "future_timestamp",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    // 规则 5：当前窗口不可见 → 暂不认领与播放（留给可见窗口，或在有效期内打开时再认领）
    if (!isPanelVisible) {
      return {
        shouldCelebrate: false,
        reason: "panel_not_visible",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    // 规则 6：以「来源 + 公告 ID」执行 OS 级原子认领
    const won = this.tryAtomicClaim(item.claimKey, { publishedAtMs: item.publishedAtMs, hostId });
    if (!won) {
      return {
        shouldCelebrate: false,
        reason: "already_claimed",
        effectId: null,
        viewModel: this.buildViewModel(state, { offline: false }),
      };
    }

    const effectId = pickNextEffect(state.lastEffectId, this.rng);
    state = this.updateState((s) => {
      s.lastEffectId = effectId;
    });
    return {
      shouldCelebrate: true,
      reason: "claimed",
      effectId,
      claimKey: item.claimKey,
      viewModel: this.buildViewModel(state, { offline: false }),
    };
  }

  /**
   * 当面板由不可见变为可见时，检查缓存中是否有「尚未认领且未过期」的严格更新 regular 公告。
   * 过期不补播；已认领不重播。
   * @param {{ isPanelVisible: boolean, nowMs?: number, hostId?: string }} input
   */
  claimVisibleIfPending(input) {
    if (!input.isPanelVisible) {
      return { shouldCelebrate: false, reason: "panel_not_visible", effectId: null, viewModel: this.getViewModel() };
    }
    const nowMs = input.nowMs ?? this.now();
    const state = this.loadState();
    const item = state.cached;
    if (!state.baselineEstablished || !item || !item.trusted || item.type !== "regular") {
      return { shouldCelebrate: false, reason: "nothing_pending", effectId: null, viewModel: this.buildViewModel(state) };
    }
    if (item.publishedAtMs <= state.baselinePublishedAtMs) {
      return { shouldCelebrate: false, reason: "not_newer_than_baseline", effectId: null, viewModel: this.buildViewModel(state) };
    }
    const ageMs = nowMs - item.publishedAtMs;
    if (ageMs > this.expiryMs || ageMs < -5 * 60 * 1000) {
      return { shouldCelebrate: false, reason: "expired", effectId: null, viewModel: this.buildViewModel(state) };
    }
    const won = this.tryAtomicClaim(item.claimKey, { publishedAtMs: item.publishedAtMs, hostId: input.hostId || this.hostId });
    if (!won) {
      return { shouldCelebrate: false, reason: "already_claimed", effectId: null, viewModel: this.buildViewModel(state) };
    }
    const effectId = pickNextEffect(state.lastEffectId, this.rng);
    const updated = this.updateState((s) => {
      s.lastEffectId = effectId;
    });
    return {
      shouldCelebrate: true,
      reason: "claimed",
      effectId,
      claimKey: item.claimKey,
      viewModel: this.buildViewModel(updated),
    };
  }

  /**
   * 记录拉取失败/离线：保留上次可信缓存与基线游标，绝不清空历史记录。
   * @param {string} errorMessage
   */
  recordFetchFailure(errorMessage) {
    const state = this.updateState((s) => {
      s.lastError = String(errorMessage || "fetch_failed").slice(0, 300);
    });
    return {
      shouldCelebrate: false,
      reason: "offline_cached",
      effectId: null,
      viewModel: this.buildViewModel(state, { offline: true }),
    };
  }

  /**
   * 标记公告已读（与动效认领状态严格分离：不修改 claims/ 或 baseline 游标）。
   * @param {string} claimKey
   */
  markRead(claimKey) {
    if (!claimKey) return this.getViewModel();
    const state = this.updateState((s) => {
      s.readIds[claimKey] = this.now();
    });
    return this.buildViewModel(state);
  }

  /** 构造下发给前端展示的只读视图模型 */
  buildViewModel(state, opts = {}) {
    const cached = state.cached || null;
    const claimKey = cached?.claimKey || "";
    const isRead = Boolean(claimKey && state.readIds && state.readIds[claimKey]);
    const isClaimed = Boolean(claimKey && this.isClaimed(claimKey));
    const offline = Boolean(opts.offline || state.lastError);
    return {
      source: SOURCE_ID,
      apiUrl: RESETS_API_URL,
      hasAnnouncement: Boolean(cached && cached.trusted),
      // 历史公告仅默认收起；用可信发布时间而非检查时间，也不读取或修改动效游标。
      defaultCollapsed: Boolean(cached?.trusted && Number.isFinite(cached.publishedAtMs) &&
        cached.publishedAtMs > 0 && this.now() - cached.publishedAtMs > 72 * 60 * 60 * 1000),
      offline,
      lastError: state.lastError || "",
      lastCheckedAt: state.lastCheckedAt || 0,
      lastEffectId: state.lastEffectId || EFFECT_POOL[0],
      latest: cached
        ? {
            id: cached.id,
            claimKey: cached.claimKey,
            source: cached.source,
            type: cached.type,
            publishedAt: cached.publishedAt,
            publishedAtMs: cached.publishedAtMs,
            url: cached.url,
            models: cached.models || [],
            authorName: cached.authorName || "",
            authorHandle: cached.authorHandle || "",
            summary: cached.summary || {},
            textI18n: cached.textI18n || {},
            quoteText: cached.quoteText || "",
            isRead,
            isClaimed,
          }
        : null,
      upcoming: state.upcoming || null,
    };
  }

  getViewModel() {
    return this.buildViewModel(this.loadState());
  }
}

module.exports = {
  RESETS_API_URL,
  SOURCE_ID,
  DEFAULT_EXPIRY_MS,
  EFFECT_POOL,
  validateHttpsUrl,
  parseResetsApiPayload,
  pickLocalizedAnnouncementText,
  pickNextEffect,
  pickPreviewEffect,
  defaultSharedStateDir,
  AnnouncementStore,
};
