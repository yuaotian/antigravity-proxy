// @ts-check
'use strict';

/**
 * CDP 注入核心：定位调试端口、筛选主界面页面、经 WebSocket 把翻译引擎注入页面（零外部依赖，需要 Node 22+ 内置 WebSocket）。
 *
 * 安全约束：
 * - 只连接 127.0.0.1 / localhost；只处理 type=page 且地址为回环 HTTP(S)（2.40 起为 http）的主界面目标，内嵌浏览器加载的外部网站一律排除；
 * - 只取 DevToolsActivePort 的端口号，不读取、不记录其中的 WebSocket 密钥路径；
 * - Page.addScriptToEvaluateOnNewDocument 的注册随 CDP 会话存在，会话断开即失效，
 *   所以调用方必须保持返回的 client 连接，并在断线后重连。
 */

const fs = require('fs');
const http = require('http');
const path = require('path');

const MAX_LIST_BYTES = 1024 * 1024;

/** 解析 DevToolsActivePort 首行端口号；非法返回 0 */
function parseActivePort(text) {
  const first = String(text || '').split('\n')[0].trim();
  const port = Number(first);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
}

/** 读取 userData 目录下的 DevToolsActivePort，返回端口号；不存在或非法返回 0 */
function readActivePort(userDataDir) {
  try {
    return parseActivePort(fs.readFileSync(path.join(userDataDir, 'DevToolsActivePort'), 'utf8'));
  } catch {
    return 0;
  }
}

function isLocalWsUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === 'ws:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  } catch {
    return false;
  }
}

/** 主界面由本机语言服务器经回环地址提供：2.39 及更早为 HTTPS，2.40 起为 HTTP（#221）；主机必须精确等于 127.0.0.1，端口不限 */
function isMainPageUrl(raw) {
  try {
    const u = new URL(String(raw));
    return (u.protocol === 'https:' || u.protocol === 'http:') && u.hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

/** 是否为允许注入的主界面目标 */
function isMainTarget(t) {
  return Boolean(t) && t.type === 'page' && isMainPageUrl(t.url) && isLocalWsUrl(t.webSocketDebuggerUrl);
}

/** 读取调试端口上的目标列表（/json/list）；超时、超限或解析失败一律返回空数组 */
function fetchTargets(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/json/list', timeout: timeoutMs }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_LIST_BYTES) {
          req.destroy();
          resolve([]);
          return;
        }
        chunks.push(c);
      });
      res.on('end', () => {
        try {
          const list = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          resolve(Array.isArray(list) ? list : []);
        } catch {
          resolve([]);
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve([]));
  });
}

/**
 * 拼装页面内执行的注入脚本：先载入核心与引擎，再以词典启动。
 * @param {{ coreSrc: string, engineSrc: string, dict?: object, opts?: object }} parts
 */
function buildInjectionSource(parts) {
  const payload = JSON.stringify({ dict: parts.dict || {}, opts: parts.opts || {} });
  return '(function(){try{\n' + parts.coreSrc + '\n' + parts.engineSrc + '\nvar p=' + payload + ';\nglobalThis.__AGP_I18N_ENGINE__.start(p.dict,p.opts);\n}catch(e){}})();';
}

/** 最小 CDP 客户端：按 id 关联请求与响应，带超时 */
class CdpClient {
  /** @param {string} wsUrl @param {any} [WS] */
  constructor(wsUrl, WS) {
    this.wsUrl = wsUrl;
    this.WS = WS || globalThis.WebSocket;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    /** @type {null | (() => void)} */
    this.onClose = null;
  }

  open(timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      if (typeof this.WS !== 'function') {
        reject(new Error('no_websocket'));
        return;
      }
      const timer = setTimeout(() => {
        reject(new Error('open_timeout'));
        this.close();
      }, timeoutMs);
      const ws = new this.WS(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(undefined); });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('ws_error')); });
      ws.addEventListener('message', (ev) => this._onMessage(ev.data));
      ws.addEventListener('close', () => {
        this._failAll(new Error('closed'));
        if (this.onClose) this.onClose();
      });
    });
  }

  _onMessage(data) {
    let msg;
    try { msg = JSON.parse(String(data)); } catch { return; }
    const p = msg && this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.error) p.reject(new Error(String(msg.error.message || 'cdp_error')));
    else p.resolve(msg.result || {});
  }

  _failAll(err) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  send(method, params, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      if (!this.ws) { reject(new Error('not_open')); return; }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('timeout:' + method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  close() {
    try { if (this.ws) this.ws.close(); } catch { /* 忽略 */ }
    this.ws = null;
  }
}

/**
 * 附加到一个主界面目标：注册新文档脚本（覆盖后续导航）并对当前页面立即执行。
 * 成功时返回仍处于连接状态的 client，调用方负责保持连接与断线重连。
 * @param {any} target
 * @param {string} source
 * @param {{ WebSocket?: any }} [deps]
 */
async function attachTarget(target, source, deps = {}) {
  if (!isMainTarget(target)) return { ok: false, reason: 'target_rejected' };
  const client = new CdpClient(target.webSocketDebuggerUrl, deps.WebSocket);
  try {
    await client.open();
    await client.send('Page.addScriptToEvaluateOnNewDocument', { source });
    const r = await client.send('Runtime.evaluate', { expression: source, returnByValue: true });
    return { ok: true, client, evalFailed: Boolean(r && r.exceptionDetails) };
  } catch (e) {
    client.close();
    return { ok: false, reason: 'cdp_error', error: String((e && e.message) || e) };
  }
}

module.exports = {
  parseActivePort,
  readActivePort,
  isLocalWsUrl,
  isMainPageUrl,
  isMainTarget,
  fetchTargets,
  buildInjectionSource,
  CdpClient,
  attachTarget,
};
