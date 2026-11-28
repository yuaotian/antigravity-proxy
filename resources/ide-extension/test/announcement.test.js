// 公开重置公告与跨进程原子认领单测（覆盖验收矩阵 N1 / N2 / N3）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn } = require("child_process");
const Ann = require("../../shared/announcement-core.js");
const Celebration = require("../media/celebration.js");
const ConfigCore = require("../../shared/config-core.js");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makePayload(overrides = {}) {
  const latest = {
    id: "x-1001",
    timestamp: "2026-11-28T08:00:00Z",
    type: "regular",
    authorHandle: "@antigravity",
    authorName: "Antigravity",
    models: ["Gemini"],
    url: "https://x.com/antigravity/status/1001",
    quoteText: "Resetting Gemini quota!",
    summary: { en: "Quota reset!", "zh-CN": "配额已重置！" },
    source: "verified",
    ...(overrides.latest || {}),
  };
  return {
    service: "antigravity-resets",
    latest: overrides.latest === null ? null : latest,
    upcomingReset: overrides.upcomingReset || null,
    generatedAt: "2026-11-28T08:01:00Z",
  };
}

test("N1：公告 A 建基线不触发；更新常规公告 B 仅触发一次且重开/刷新不重播", () => {
  const dir = makeTmpDir("agp-ann-n1-");
  try {
    let clock = Date.parse("2026-11-28T09:00:00Z");
    const store = new Ann.AnnouncementStore({ stateDir: dir, now: () => clock, hostId: "ide-1" });

    // A 建基线 → 不触发庆祝
    const rA = store.ingestPayload({ payload: makePayload({ latest: { id: "x-A", timestamp: "2026-11-28T08:00:00Z" } }), isPanelVisible: true });
    assert.equal(rA.shouldCelebrate, false);
    assert.equal(rA.reason, "baseline_established");

    // 重复送 A → 不触发
    const rA2 = store.ingestPayload({ payload: makePayload({ latest: { id: "x-A", timestamp: "2026-11-28T08:00:00Z" } }), isPanelVisible: true });
    assert.equal(rA2.shouldCelebrate, false);

    // 严格更新的常规公告 B → 首次触发（优先 ribbons），原文链接匹配 B
    clock = Date.parse("2026-11-28T10:30:00Z");
    const payloadB = makePayload({ latest: { id: "x-B", timestamp: "2026-11-28T10:00:00Z", url: "https://x.com/antigravity/status/2002" } });
    const rB = store.ingestPayload({ payload: payloadB, isPanelVisible: true });
    assert.equal(rB.shouldCelebrate, true);
    assert.equal(rB.effectId, "ribbons");
    assert.equal(rB.viewModel.latest.url, "https://x.com/antigravity/status/2002");

    // 刷新 / 重开（新 store 实例）再次收到 B 或检查待播 → 绝不重播
    const storeReopen = new Ann.AnnouncementStore({ stateDir: dir, now: () => clock + 60000, hostId: "ide-2" });
    assert.equal(storeReopen.ingestPayload({ payload: payloadB, isPanelVisible: true }).shouldCelebrate, false);
    assert.equal(storeReopen.claimVisibleIfPending({ isPanelVisible: true }).shouldCelebrate, false);

    // 再来一条更新的常规公告 C → 动效不得与上一款 ribbons 重复
    clock = Date.parse("2026-11-28T12:30:00Z");
    const payloadC = makePayload({ latest: { id: "x-C", timestamp: "2026-11-28T12:00:00Z", url: "https://x.com/antigravity/status/3003" } });
    const rC = storeReopen.ingestPayload({ payload: payloadC, isPanelVisible: true });
    assert.equal(rC.shouldCelebrate, true);
    assert.notEqual(rC.effectId, "ribbons");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("N1 跨进程并发测试：两个独立 Node 进程同时收到公告 B，至多一个进程成功认领", async () => {
  const dir = makeTmpDir("agp-ann-race-");
  try {
    const baseTime = Date.parse("2026-11-28T10:30:00Z");
    // 先建立基线 A
    const initStore = new Ann.AnnouncementStore({ stateDir: dir, now: () => baseTime - 3600 * 1000 });
    initStore.ingestPayload({ payload: makePayload({ latest: { id: "x-A", timestamp: "2026-11-28T08:00:00Z" } }), isPanelVisible: true });

    const annModulePath = path.resolve(__dirname, "../../shared/announcement-core.js");
    const workerCode = `
      const Ann = require(${JSON.stringify(annModulePath)});
      const store = new Ann.AnnouncementStore({
        stateDir: process.env.TEST_STATE_DIR,
        hostId: process.env.TEST_HOST_ID,
        now: () => ${baseTime},
      });
      const payload = ${JSON.stringify(makePayload({ latest: { id: "x-B-race", timestamp: "2026-11-28T10:00:00Z", url: "https://x.com/antigravity/status/9999" } }))};
      const res = store.ingestPayload({ payload, isPanelVisible: true });
      process.stdout.write(JSON.stringify({ hostId: process.env.TEST_HOST_ID, shouldCelebrate: res.shouldCelebrate, reason: res.reason }));
    `;

    const runChild = (hostId) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["-e", workerCode], {
        env: { ...process.env, TEST_STATE_DIR: dir, TEST_HOST_ID: hostId },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d.toString("utf8"); });
      child.stderr.on("data", (d) => { err += d.toString("utf8"); });
      child.on("error", reject);
      child.on("close", (code) => {
        if (code !== 0) return reject(new Error(`child ${hostId} exited ${code}: ${err}`));
        resolve(JSON.parse(out));
      });
    });

    // 同时拉起 IDE 与 Desktop 两个独立进程竞争认领同一条公告 B
    const results = await Promise.all([runChild("ide-proc"), runChild("desktop-proc")]);
    const winners = results.filter((r) => r.shouldCelebrate);
    assert.equal(winners.length, 1, `双进程并发只能有且仅有 1 个胜出，实际: ${JSON.stringify(results)}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("N2：储备额度/预告/乱序旧公告/示例源/非HTTPS/过期/离线缓存与恢复默认配置均不触发庆祝", () => {
  const dir = makeTmpDir("agp-ann-n2-");
  try {
    let clock = Date.parse("2026-11-28T12:00:00Z");
    const store = new Ann.AnnouncementStore({ stateDir: dir, now: () => clock, expiryMs: 24 * 3600 * 1000 });

    // 建立基线 A
    const baseA = makePayload({ latest: { id: "x-A", timestamp: "2026-11-28T08:00:00Z" } });
    assert.equal(store.ingestPayload({ payload: baseA, isPanelVisible: true }).shouldCelebrate, false);

    // 1) 储备额度 banked → 不庆祝
    const banked = makePayload({ latest: { id: "x-banked", timestamp: "2026-11-28T09:00:00Z", type: "banked" } });
    const rBanked = store.ingestPayload({ payload: banked, isPanelVisible: true });
    assert.equal(rBanked.shouldCelebrate, false);
    assert.equal(rBanked.reason, "banked_notice");

    // 2) 预告 upcomingReset（即使含未来预告，latest 未变）→ 不庆祝
    const upcoming = makePayload({
      latest: { id: "x-banked", timestamp: "2026-11-28T09:00:00Z", type: "banked" },
      upcomingReset: { id: "up-1", status: "expected", type: "regular", url: "https://x.com/antigravity/status/5555" },
    });
    assert.equal(store.ingestPayload({ payload: upcoming, isPanelVisible: true }).shouldCelebrate, false);

    // 3) 乱序旧公告（时间早于基线）→ 不庆祝
    const older = makePayload({ latest: { id: "x-old", timestamp: "2026-11-27T01:00:00Z" } });
    assert.equal(store.ingestPayload({ payload: older, isPanelVisible: true }).shouldCelebrate, false);

    // 4) 示例/种子源（source !== "verified"）→ 不庆祝且不覆盖可信缓存
    const seed = makePayload({ latest: { id: "x-seed", timestamp: "2026-11-28T11:00:00Z", source: "seed" } });
    const rSeed = store.ingestPayload({ payload: seed, isPanelVisible: true });
    assert.equal(rSeed.shouldCelebrate, false);
    assert.equal(rSeed.reason, "untrusted_payload");
    assert.equal(rSeed.viewModel.latest.id, "x-banked");

    // 5) 非 HTTPS 链接校验拒绝
    assert.equal(Ann.validateHttpsUrl("http://x.com/test"), "");
    assert.equal(Ann.validateHttpsUrl("javascript:alert(1)"), "");
    assert.equal(Ann.validateHttpsUrl("https://user:pass@x.com/test"), "");
    assert.equal(Ann.validateHttpsUrl("https://x.com/antigravity/status/1"), "https://x.com/antigravity/status/1");

    // 6) 过期公告不补播（发布时间距今超过 24h）
    clock = Date.parse("2026-11-30T12:00:00Z");
    const expired = makePayload({ latest: { id: "x-expired", timestamp: "2026-11-28T11:00:00Z" } });
    const rExp = store.ingestPayload({ payload: expired, isPanelVisible: true });
    assert.equal(rExp.shouldCelebrate, false);
    assert.equal(rExp.reason, "expired");

    // 7) 网络超时/离线 → 保留上次可信缓存与游标
    const rOff = store.recordFetchFailure("timeout");
    assert.equal(rOff.shouldCelebrate, false);
    assert.equal(rOff.viewModel.offline, true);
    assert.equal(rOff.viewModel.hasAnnouncement, true);
    assert.equal(store.loadState().baselineEstablished, true);

    // 8) 恢复配置默认值（ConfigCore.defaultForm / exportObject）完全独立，不触碰公告认领目录
    const beforeClaims = fs.existsSync(store.claimsDir) ? fs.readdirSync(store.claimsDir) : [];
    const defaultCfg = ConfigCore.exportObject(ConfigCore.defaultForm(), {});
    assert.equal(defaultCfg.proxy.port, 7890);
    const afterClaims = fs.existsSync(store.claimsDir) ? fs.readdirSync(store.claimsDir) : [];
    assert.deepEqual(afterClaims, beforeClaims);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("N3：查看详情/预览动效不改认领记录；减动模式仅播报文字不创建粒子", () => {
  const dir = makeTmpDir("agp-ann-n3-");
  try {
    const now = Date.parse("2026-11-28T11:00:00Z");
    const store = new Ann.AnnouncementStore({ stateDir: dir, now: () => now });
    store.ingestPayload({ payload: makePayload({ latest: { id: "x-A", timestamp: "2026-11-28T08:00:00Z" } }), isPanelVisible: false });
    // 新公告 B 到达时窗口不可见（尚未认领）
    const payloadB = makePayload({ latest: { id: "x-B", timestamp: "2026-11-28T10:30:00Z" } });
    const rHidden = store.ingestPayload({ payload: payloadB, isPanelVisible: false });
    assert.equal(rHidden.shouldCelebrate, false);
    assert.equal(store.isClaimed("antigravity-resets:x-B"), false);

    // 标记已读 & 轮换预览 6 款动效：均不修改认领状态
    store.markRead("antigravity-resets:x-B");
    let eff = "ribbons";
    const visited = new Set([eff]);
    for (let i = 0; i < 6; i++) {
      eff = Celebration.nextPreviewEffect(eff);
      visited.add(eff);
    }
    assert.equal(visited.size, 6, "预览应覆盖全部 6 款动效");
    assert.equal(store.isClaimed("antigravity-resets:x-B"), false);

    // 减动模式验证：仅写入无障碍状态文字，playedParticles=false
    const liveNode = { textContent: "" };
    const player = Celebration.createCelebrationPlayer({
      cardEl: () => null,
      canvasEl: () => null,
      liveEl: () => /** @type {any} */ (liveNode),
    });
    const res = player.play({ effectId: "stars", announceText: "已同步最新额度重置公告", forceReducedMotion: true });
    assert.equal(res.reduced, true);
    assert.equal(res.playedParticles, false);
    assert.equal(liveNode.textContent, "已同步最新额度重置公告");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
