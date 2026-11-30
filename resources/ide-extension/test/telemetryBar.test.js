// 内嵌遥测状态栏核心单测：指标计算、口径区分、中英俄文案与 Markdown 汇总导出
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TelemetryCore = require('../../shared/telemetry-bar-core.js');
const MonitorCore = require('../../shared/monitor-core.js');
const { TrafficTracker } = require('../../shared/traffic-reader.js');

test('telemetry-bar-core：准确计算流式速率、端到端速率、上下文增量与会话统计', () => {
  const snap = MonitorCore.normalizeSessionSnapshot({
    hostSource: 'desktop',
    sessionId: 'sess-demo',
    displayName: 'Demo',
    status: 'active',
    dataSource: 'sqlite-gen-metadata',
    coverage: 'full',
    cacheIncludedInInput: false,
    model: 'gemini-4-neon',
    sampledAt: 1732960000000,
    totals: {
      inputTokens: 10000,
      outputTokens: 1200,
      cacheReadTokens: 90000,
      cacheWriteTokens: 5000,
      requestCount: 4,
      errorCount: 1,
      avgLatencyMs: 6000,
    },
    requests: [
      { id: 'gen_1', model: 'gemini-4-neon', status: 'ok', inputTokens: 4000, outputTokens: 200, cacheReadTokens: 40000, cacheWriteTokens: 0, ttftMs: 1000, decodeMs: 2000, latencyMs: 3000 },
      { id: 'gen_2', model: 'gemini-4-neon', status: 'ok', inputTokens: 6000, outputTokens: 500, cacheReadTokens: 50000, cacheWriteTokens: 2000, ttftMs: 2000, decodeMs: 5000, latencyMs: 7000 },
    ],
  });

  const vm = TelemetryCore.buildTelemetryViewModel(snap, { lang: 'zh-cn' });
  assert.equal(vm.hasData, true);
  assert.equal(vm.status, 'active');
  assert.equal(vm.model, 'gemini-4-neon');
  // requests 在 normalizeSessionSnapshot 中按最新在前反转，因此 gen_2 为 latest
  assert.equal(vm.latest.id, 'gen_2');
  assert.equal(vm.latest.streamTps, 100);
  assert.equal(vm.latest.e2eTps, 71.4);
  assert.equal(vm.latest.contextTokens, 58000);
  assert.equal(vm.latest.contextDelta, 14000);
  assert.equal(vm.latest.cacheHitRate, 89.3);
  assert.equal(vm.session.requestCount, 4);
  assert.equal(vm.session.errorCount, 1);
  assert.equal(vm.session.avgTtftMs, 1500);
  assert.equal(vm.session.p50TtftMs, 1500);
  assert.equal(vm.session.peakStreamTps, 100);
  assert.equal(vm.session.contextLimit, 1000000);
  assert.equal(vm.session.contextPct, 5.8);
  assert.ok(vm.summaryMarkdown.includes('gemini-4-neon'));
  assert.ok(vm.summaryMarkdown.includes('gen_2'));
});

test('telemetry-bar-core：缺失指标保持 null 不伪造，三语文案齐全', () => {
  const vmEmpty = TelemetryCore.buildTelemetryViewModel(null, { lang: 'ru' });
  assert.equal(vmEmpty.hasData, false);
  assert.equal(TelemetryCore.formatCompact(null), '—');
  assert.equal(TelemetryCore.formatDuration(null), '—');
  assert.equal(TelemetryCore.formatTps(null), '—');
  assert.equal(TelemetryCore.formatPct(null), '—');
  for (const lang of ['zh-cn', 'en', 'ru']) {
    const s = TelemetryCore.resolveStrings(lang);
    assert.ok(s.tabOverview && s.tabCalls && s.tabNetwork && s.hint && s.pinTip);
  }
});

test('traffic-reader：聚合 DLL 字节快照、计算会话增量与实时速率，并在无快照时回退日志路由统计', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agp-traffic-'));
  try {
    // 1) 无字节快照时回退 proxy-YYYYMMDD.log
    fs.writeFileSync(
      path.join(tmp, 'proxy-20261130.log'),
      [
        '[2026-11-30 15:00:00] [PID:100][TID:1] [信息] [诊断/IP] 当前代理出口探测完成: 203.0.113.10',
        '[2026-11-30 15:00:01] [PID:100][TID:1] [信息] SOCKS5 握手成功, target=generativelanguage.googleapis.com:443',
        '[2026-11-30 15:00:02] [PID:100][TID:1] [信息] 端口白名单外直连, target=example.com:8080',
        '[2026-11-30 15:00:03] [PID:100][TID:1] [警告] UDP 阻断, target=1.1.1.1:443',
      ].join('\n'),
      'utf8',
    );
    const tracker = new TrafficTracker({ dirs: [tmp] });
    const logSnap = tracker.sample('conv-a', 10000);
    assert.equal(logSnap.available, true);
    assert.equal(logSnap.hasByteStats, false);
    assert.equal(logSnap.total, null);
    assert.equal(logSnap.conns.proxied, 1);
    assert.equal(logSnap.conns.direct, 1);
    assert.equal(logSnap.conns.blocked, 1);
    assert.equal(logSnap.exitIp, '203.0.113.10');

    // 2) 写入 DLL 原子字节快照，验证多进程聚合、会话增量与实时速率
    const now = Date.now();
    fs.writeFileSync(path.join(tmp, 'traffic-stats-100.json'), JSON.stringify({
      proxied_tx_bytes: 1000, proxied_rx_bytes: 9000,
      direct_tx_bytes: 500, direct_rx_bytes: 1500,
      local_tx_bytes: 200, local_rx_bytes: 300,
      proxied_conns: 5, direct_conns: 2, blocked_conns: 1,
      proxy_endpoint: 'socks5://127.0.0.1:10808',
    }));
    const s1 = tracker.sample('conv-b', now);
    assert.equal(s1.hasByteStats, true);
    assert.equal(s1.total.proxiedTotal, 10000);
    assert.equal(s1.total.directTotal, 2000);
    assert.equal(s1.total.grandTotal, 12000);
    assert.equal(s1.session.grandTotal, 0);

    fs.writeFileSync(path.join(tmp, 'traffic-stats-100.json'), JSON.stringify({
      proxied_tx_bytes: 3000, proxied_rx_bytes: 17000,
      direct_tx_bytes: 500, direct_rx_bytes: 2500,
      local_tx_bytes: 200, local_rx_bytes: 300,
      proxied_conns: 6, direct_conns: 2, blocked_conns: 1,
      proxy_endpoint: 'socks5://127.0.0.1:10808',
    }));
    const s2 = tracker.sample('conv-b', now + 2000);
    assert.equal(s2.session.proxiedTotal, 10000);
    assert.equal(s2.session.directTotal, 1000);
    assert.equal(s2.session.grandTotal, 11000);
    assert.equal(s2.rates.totalBps, 5500);
    assert.equal(TelemetryCore.formatBytes(1024 * 1024 * 1.5), '1.50 MB');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
