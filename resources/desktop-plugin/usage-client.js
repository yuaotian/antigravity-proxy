// @ts-check
"use strict";

const fs = require("fs");
const http = require("http");
const os = require("os");
const path = require("path");

/** 跨宿主只读状态探测：只调用 /v1/status；无肯定证据时返回未知，而不是推断已禁用。 */
async function detectIdeActivity(home = os.homedir()) {
  const dir = path.join(home, ".gemini", "antigravity-proxy", "summary-bridge");
  let names;
  try { names = fs.readdirSync(dir); } catch { return null; }
  const entries = [];
  for (const name of names) {
    const m = /^bridge-(\d+)\.json$/.exec(name);
    if (!m) continue;
    try {
      const file = path.join(dir, name);
      if (fs.statSync(file).size > 16384) continue;
      const r = JSON.parse(fs.readFileSync(file, "utf8"));
      if (r.v !== 1 || r.pid !== Number(m[1]) || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535 || !/^[a-f0-9]{48}$/i.test(r.token)) continue;
      const age = Date.now() - r.updatedAt;
      if (!Number.isFinite(age) || age < 0 || age > 150000) continue;
      process.kill(r.pid, 0);
      entries.push(r);
    } catch { /* 过期或无效登记不能作为启用证据。 */ }
  }
  const results = await Promise.all(entries.slice(0, 16).map((r) => new Promise((resolve) => {
    const req = http.get({ hostname: "127.0.0.1", port: r.port, path: "/v1/status", headers: { "x-agp-token": r.token }, timeout: 750 }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; if (data.length > 512) req.destroy(new Error("size")); });
      res.on("end", () => {
        try { const s = JSON.parse(data); resolve(res.statusCode === 200 && s.host === "ide" && s.active === true); } catch { resolve(false); }
      });
      res.on("error", () => resolve(false));
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(false));
  })));
  return results.includes(true) ? true : null;
}

module.exports = { detectIdeActivity };
