// @ts-check
'use strict';

/**
 * 桌面内嵌遥测状态栏 Sidecar（由客户端托管生命周期；仅在客户端带调试端口运行时挂载）。
 * - 复用 resources/shared 下的 i18n-injector-core、session-reader、telemetry-bar-core、dom-telemetry-bar 与 traffic-reader；
 * - 仅读取本机只读遥测与 DLL 流量统计快照，绝不读取提示词/正文，绝不修改任何宿主核心文件；
 * - 找不到调试端口时指数退避（上限 30 秒），退出时自动从页面移除状态栏。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const POLL_MS = 2000;
const MAX_BACKOFF_MS = 30000;

/** @param {string} [base] */
function resolveSharedDir(base) {
  const b = base || __dirname;
  const packaged = path.join(b, '..', '..', 'shared');
  return fs.existsSync(path.join(packaged, 'telemetry-bar-core.js'))
    ? packaged
    : path.join(b, '..', '..', '..', 'shared');
}

function userDataDir(env) {
  const e = env || process.env;
  return path.join(e.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Antigravity');
}

function resolveLang(pref) {
  const p = String(pref || '').toLowerCase();
  if (p === 'zh-cn' || p === 'ru' || p === 'en') return p;
  return 'zh-cn';
}

function start() {
  const dir = resolveSharedDir();
  const Injector = require(path.join(dir, 'i18n-injector-core.js'));
  const Pref = require(path.join(dir, 'i18n-pref.js'));
  const { SessionReader } = require(path.join(dir, 'session-reader.js'));
  const TelemetryCore = require(path.join(dir, 'telemetry-bar-core.js'));
  const { TrafficTracker } = require(path.join(dir, 'traffic-reader.js'));

  const telCoreSrc = fs.readFileSync(path.join(dir, 'telemetry-bar-core.js'), 'utf8');
  const telDomSrc = fs.readFileSync(path.join(dir, 'dom-telemetry-bar.js'), 'utf8');
  const initSrc = `(function(){try{\n${telCoreSrc}\n${telDomSrc}\nglobalThis.__AGP_TELEMETRY_BAR__.start();\n}catch(e){}})();`;

  const reader = new SessionReader();
  const traffic = new TrafficTracker();
  const reqUrls = new Map();
  /** @type {Map<string, any>} */
  const clients = new Map();
  let backoffMs = POLL_MS;
  let lastResetTs = 0;
  let stopped = false;
  let timer = null;

  async function syncTargets() {
    const port = Injector.readActivePort(userDataDir());
    if (!port) {
      for (const c of clients.values()) c.close();
      clients.clear();
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      return;
    }
    const targets = (await Injector.fetchTargets(port)).filter(Injector.isMainTarget);
    if (!targets.length) {
      backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
      return;
    }
    backoffMs = POLL_MS;
    const activeIds = new Set(targets.map((t) => t.id));
    for (const [id, c] of clients.entries()) {
      if (!activeIds.has(id)) {
        c.close();
        clients.delete(id);
      }
    }
    for (const t of targets) {
      if (clients.has(t.id)) continue;
      const res = await Injector.attachTarget(t, initSrc);
      if (res.ok && res.client) {
        const client = res.client;
        client.onClose = () => clients.delete(t.id);
        try {
          if (client.ws) {
            client.ws.addEventListener('message', (ev) => {
              try {
                const msg = JSON.parse(String(ev.data));
                if (msg.method === 'Network.requestWillBeSent' && msg.params?.requestId) {
                  reqUrls.set(msg.params.requestId, String(msg.params.request?.url || ''));
                  if (reqUrls.size > 500) reqUrls.clear();
                } else if (msg.method === 'Network.loadingFinished' && msg.params?.requestId) {
                  const url = reqUrls.get(msg.params.requestId) || '';
                  reqUrls.delete(msg.params.requestId);
                  const bytes = Number(msg.params.encodedDataLength || 0);
                  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/i.test(url) || url.startsWith('plugin://');
                  if (bytes > 0) traffic.recordRendererTransfer(bytes, isLocal);
                }
              } catch {}
            });
          }
          await client.send('Network.enable', {});
        } catch {}
        clients.set(t.id, client);
      }
    }
  }

  async function pushAll() {
    const lang = resolveLang(Pref.readPref());
    for (const [id, client] of clients.entries()) {
      try {
        const r = await client.send('Runtime.evaluate', {
          expression: `(function(){
            const m = /\\/c\\/([a-f0-9-]+)/i.exec(location.pathname);
            const stopBtn = document.querySelector('button[aria-label*="Cancel"], button[aria-label*="取消"], button[aria-label*="Stop"], button[aria-label*="停止"]');
            return { convId: m ? m[1] : null, active: Boolean(stopBtn), resetNetTs: globalThis.__AGP_TELEMETRY_RESET_NET__ || 0 };
          })()`,
          returnByValue: true,
        });
        const info = r?.result?.value || {};
        if (info.resetNetTs && info.resetNetTs > lastResetTs) {
          lastResetTs = info.resetNetTs;
          traffic.resetSession(info.convId || '');
        }
        const trafficSnap = traffic.sample(info.convId || '');
        const snap = info.convId ? reader.readSessionSnapshot('desktop', info.convId) : null;
        const vm = TelemetryCore.buildTelemetryViewModel(snap, {
          lang,
          active: Boolean(info.active),
          traffic: trafficSnap,
        });
        await client.send('Runtime.evaluate', {
          expression: `globalThis.__AGP_TELEMETRY_BAR__ && globalThis.__AGP_TELEMETRY_BAR__.update(${JSON.stringify(vm)})`,
          returnByValue: true,
        });
      } catch {
        clients.delete(id);
      }
    }
  }

  async function loop() {
    if (stopped) return;
    try {
      await syncTargets();
      if (clients.size > 0) await pushAll();
    } catch {}
    if (!stopped) timer = setTimeout(loop, backoffMs);
  }

  async function shutdown() {
    stopped = true;
    if (timer) clearTimeout(timer);
    for (const c of clients.values()) {
      try {
        await c.send('Runtime.evaluate', {
          expression: 'globalThis.__AGP_TELEMETRY_BAR__ && globalThis.__AGP_TELEMETRY_BAR__.stop()',
          returnByValue: true,
        }, 1200);
      } catch {}
      c.close();
    }
    clients.clear();
    process.exit(0);
  }

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  loop();
}

if (require.main === module) start();

module.exports = { POLL_MS, resolveSharedDir, userDataDir, resolveLang, start };
