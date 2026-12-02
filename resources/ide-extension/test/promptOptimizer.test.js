// 提示词优化单元测试：模型层（内置语言服务器 / 三种自定义协议 / 自适应试探）、项目层（路径 / .gitignore / 排除清单 / 结构树 / 模糊检索）、
// 流程核心（配置白名单 / 打码 / 提示词清洗 / 普通与深层流程 / 取消）。全部用本地模拟服务，不联网。
// 运行：node --test resources/ide-extension/test/promptOptimizer.test.js
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");

const Llm = require("../../shared/optimizer-llm.js");
const Project = require("../../shared/optimizer-project.js");
const Core = require("../../shared/prompt-optimizer-core.js");
const { request } = require("../lib/httpClient.js");

/** 启动一个本地 HTTP 服务，handler(req, body) 返回 { status, json, delayMs } */
function startServer(handler) {
  return new Promise((resolve) => {
    const calls = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try { json = JSON.parse(body || "null"); } catch { /* ignore */ }
        calls.push({ method: req.method, url: req.url, headers: req.headers, json });
        const r = (await handler(req, json)) || { status: 404, json: { error: { message: "nope" } } };
        setTimeout(() => {
          res.writeHead(r.status, { "content-type": "application/json" });
          res.end(JSON.stringify(r.json));
        }, r.delayMs || 0);
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, calls, close: () => new Promise((r) => server.close(r)) }));
  });
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function write(file, text = "") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

const deps = (proxy = null) => ({ request, proxy });

// ============================================================
// 模型层：自定义接口
// ============================================================

test("normalizeRoot / rootVariants：去掉误填的端点与末尾斜杠，缺版本号时补 /v1 变体", () => {
  assert.equal(Llm.normalizeRoot("https://api.x.com/v1/chat/completions/"), "https://api.x.com/v1");
  assert.equal(Llm.normalizeRoot(" https://api.x.com/ "), "https://api.x.com");
  assert.equal(Llm.normalizeRoot("http://127.0.0.1:11434/v1/messages"), "http://127.0.0.1:11434/v1");
  assert.throws(() => Llm.normalizeRoot("ftp://x"), (e) => e.code === "badUrl");
  assert.deepEqual(Llm.rootVariants("https://api.x.com/v1"), ["https://api.x.com/v1"]);
  assert.deepEqual(Llm.rootVariants("https://api.x.com"), ["https://api.x.com", "https://api.x.com/v1"]);
  assert.deepEqual(Llm.rootVariants("https://gw.x.com/openai/v2beta"), ["https://gw.x.com/openai/v2beta"]);
});

test("三种协议适配：请求体与响应解析（含思考识别与 <think> 剥离）", () => {
  const p = { model: "m", system: "S", prompt: "P", maxTokens: 0 };
  assert.deepEqual(Llm.ADAPTERS.chat.body(p).messages, [{ role: "system", content: "S" }, { role: "user", content: "P" }]);
  assert.equal(Llm.ADAPTERS.anthropic.body(p).max_tokens, 8192);
  assert.equal(Llm.ADAPTERS.anthropic.body(p).system, "S");
  assert.equal(Llm.ADAPTERS.responses.body(p).instructions, "S");
  assert.deepEqual(Llm.ADAPTERS.anthropic.headers("k"), { "x-api-key": "k", "anthropic-version": "2023-06-01" });

  assert.deepEqual(Llm.ADAPTERS.chat.parse({ choices: [{ message: { content: "hi", reasoning_content: "…" } }] }), { text: "hi", thinking: true });
  assert.deepEqual(Llm.ADAPTERS.chat.parse({ choices: [{ message: { content: [{ type: "text", text: "a" }, { type: "text", text: "b" }] } }] }), { text: "ab", thinking: false });
  assert.deepEqual(Llm.ADAPTERS.anthropic.parse({ content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "ok" }] }), { text: "ok", thinking: true });
  assert.deepEqual(Llm.ADAPTERS.responses.parse({ output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "r" }] }] }), { text: "r", thinking: true });
  assert.deepEqual(Llm.ADAPTERS.responses.parse({ output_text: "t", usage: { output_tokens_details: { reasoning_tokens: 0 } } }), { text: "t", thinking: false });
});

/** 模拟一个同时支持三种协议的网关：每种协议的延迟不同，/v1 下才可用 */
async function startGateway(opts = {}) {
  const delays = opts.delays || { chat: 60, anthropic: 5, responses: 30 };
  return startServer((req, json) => {
    const url = req.url || "";
    if (!url.startsWith("/v1/")) return { status: 404, json: { error: { message: "no route" } } };
    const auth = req.headers.authorization === "Bearer sk-good" || req.headers["x-api-key"] === "sk-good";
    if (!auth) return { status: 401, json: { error: { message: "bad key" } } };
    if (req.method === "GET" && url === "/v1/models") {
      if (opts.modelsAnthropicOnly && !req.headers["x-api-key"]) return { status: 401, json: { error: { message: "need x-api-key" } } };
      return { status: 200, json: { data: [{ id: "m-1" }, { id: "m-2" }] } };
    }
    if (url === "/v1/chat/completions") return { status: 200, delayMs: delays.chat, json: { choices: [{ message: { content: `chat:${json.messages.at(-1).content}` } }] } };
    if (url === "/v1/messages") return { status: 200, delayMs: delays.anthropic, json: { content: [{ type: "text", text: `anthropic:${json.messages[0].content}` }] } };
    if (url === "/v1/responses") return { status: 200, delayMs: delays.responses, json: { output_text: `responses:${json.input}` } };
    return null;
  });
}

test("自适应试探：三协议 × 地址变体并发，按最低延迟选出最佳协议", async () => {
  const gw = await startGateway();
  try {
    const cfg = { url: `http://127.0.0.1:${gw.port}`, apiKey: "sk-good", protocol: "auto", model: "m-1", thinking: "auto", timeoutSec: 30, resolved: null };
    const r = await Llm.probeCustom(cfg, deps());
    assert.equal(r.results.length, 6); // 3 协议 × 2 个根地址变体
    assert.equal(r.best.protocol, "anthropic");
    assert.equal(r.best.root, `http://127.0.0.1:${gw.port}/v1`);
    const failed = r.results.filter((x) => !x.ok);
    assert.equal(failed.length, 3);
    assert.ok(failed.every((x) => x.code === "notFound"));
    // 指定协议时只试该协议
    const only = await Llm.probeCustom({ ...cfg, protocol: "responses" }, deps());
    assert.equal(only.results.length, 2);
    assert.equal(only.best.protocol, "responses");
  } finally { await gw.close(); }
});

test("自定义接口：Key 错误映射为 auth；拉取模型在 Bearer 失败时改用 Anthropic 头", async () => {
  const gw = await startGateway({ modelsAnthropicOnly: true });
  try {
    const base = { url: `http://127.0.0.1:${gw.port}/v1`, protocol: "chat", model: "m-1", thinking: "auto", timeoutSec: 30, resolved: null };
    const bad = await Llm.probeCustom({ ...base, apiKey: "sk-bad" }, deps());
    assert.equal(bad.best, null);
    assert.equal(bad.results[0].code, "auth");
    const list = await Llm.listCustomModels({ ...base, apiKey: "sk-good" }, deps());
    assert.deepEqual(list.models, ["m-1", "m-2"]);
    const lastModels = gw.calls.filter((c) => c.url === "/v1/models").at(-1);
    assert.equal(lastModels.headers["x-api-key"], "sk-good");
  } finally { await gw.close(); }
});

test("自定义提供者：首次连接试探并缓存结果；缓存命中时用 /models 校验模型是否存在", async () => {
  const gw = await startGateway();
  try {
    const saved = [];
    const cfg = { source: "custom", custom: { url: `http://127.0.0.1:${gw.port}`, apiKey: "sk-good", protocol: "auto", model: "m-1", thinking: "auto", timeoutSec: 30, resolved: null } };
    const p1 = Llm.createProvider(cfg, { request, saveResolved: (r) => saved.push(r) });
    const info = await p1.connect();
    assert.equal(info.protocol, "anthropic");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].fp, Llm.customFingerprint(cfg.custom));
    assert.equal(await p1.generate("sys", "hello"), "anthropic:hello");

    // 用缓存：不再试探；模型不在列表里时报 modelMissing
    const cfg2 = { source: "custom", custom: { ...cfg.custom, model: "m-404" } };
    cfg2.custom.resolved = { ...saved[0], fp: Llm.customFingerprint(cfg2.custom) };
    await assert.rejects(Llm.createProvider(cfg2, { request }).connect(), (e) => e.code === "modelMissing");
    // 思考模型手动指定
    cfg.custom.resolved = saved[0];
    const p3 = Llm.createProvider({ source: "custom", custom: { ...cfg.custom, thinking: "on" } }, { request });
    assert.equal((await p3.connect()).thinking, true);
    // 未配置
    await assert.rejects(Llm.createProvider({ source: "custom", custom: { ...cfg.custom, model: "" } }, { request }).connect(), (e) => e.code === "notConfigured");
  } finally { await gw.close(); }
});

test("自定义接口：取消请求时报 cancelled", async () => {
  const gw = await startGateway({ delays: { chat: 2000, anthropic: 2000, responses: 2000 } });
  try {
    const ac = new AbortController();
    const target = { protocol: "chat", root: `http://127.0.0.1:${gw.port}/v1` };
    const cfg = { url: target.root, apiKey: "sk-good", protocol: "chat", model: "m", thinking: "auto", timeoutSec: 30, resolved: null };
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(Llm.customGenerate(target, cfg, { model: "m", system: "", prompt: "x" }, deps(), { timeoutMs: 5000, signal: ac.signal }), (e) => e.code === "cancelled");
  } finally { await gw.close(); }
});

test("isLoopbackUrl：本机地址不走代理", () => {
  assert.equal(Llm.isLoopbackUrl("http://localhost:11434/v1"), true);
  assert.equal(Llm.isLoopbackUrl("http://127.0.0.1:1234"), true);
  assert.equal(Llm.isLoopbackUrl("http://[::1]:8080"), true);
  assert.equal(Llm.isLoopbackUrl("https://api.openai.com/v1"), false);
});

// ============================================================
// 模型层：内置（模拟语言服务器）
// ============================================================

const LS_MODELS = {
  clientModelConfigs: [
    { label: "Gemini 4 Neon (High)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M532" }, modelId: "gemini-4-neon-high", quotaInfo: { remainingFraction: 0.5 } },
    { label: "Gemini 4 Neon (Low)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M534" }, modelId: "gemini-4-neon-low" },
    { label: "Claude Sonnet 5.5 (Low)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M403" }, modelId: "claude-sonnet-5-5-low", disabled: true },
    { label: "Orchestrator (Neon)", modelOrAlias: { model: "MODEL_PLACEHOLDER_M537" } },
  ],
  groupedModels: {
    "gemini-4-neon": { displayName: "Gemini 4 Neon", supportedThinkingLevels: [{ thinkingSuffix: "low", thinkingDisplayName: "Low" }, { thinkingSuffix: "high", thinkingDisplayName: "High" }] },
    "claude-sonnet-5-5": { displayName: "Claude Sonnet 5.5", supportedThinkingLevels: [{ thinkingSuffix: "low", thinkingDisplayName: "Low" }] },
  },
};

/** 模拟语言服务器 + 临时 home 下的 hub 登记文件 */
async function startFakeLs(opts = {}) {
  const ls = await startServer((req, json) => {
    if (req.headers["x-codeium-csrf-token"] !== "tok") return { status: 403, json: { code: "permission_denied" } };
    const m = (req.url || "").split("/").pop();
    if (m === "GetCascadeModelConfigData") return { status: 200, json: LS_MODELS };
    if (m === "GetModelResponse") return { status: 200, delayMs: opts.delayMs || 0, json: { response: opts.reply ? opts.reply(json) : `echo:${json.model}:${json.prompt.length}` } };
    if (m === "GetConversationMetadata") {
      return opts.workspace && json.conversationId === "sess-123456"
        ? { status: 200, json: { metadata: { workspaces: [{ workspaceFolderAbsoluteUri: opts.workspace }] } } }
        : { status: 200, json: { metadata: {} } };
    }
    return { status: 501, json: { code: "unimplemented", message: "unimplemented" } };
  });
  const home = tmpDir("agp-opt-home-");
  write(path.join(home, ".gemini", "antigravity", "daemon", `hub_${ls.port}.json`), JSON.stringify({ pid: process.pid, httpsPort: ls.port + 1, httpPort: ls.port, csrfToken: "tok" }));
  write(path.join(home, ".gemini", "antigravity", "daemon", "hub_1.json"), JSON.stringify({ pid: 999999, httpPort: 1, csrfToken: "dead" }));
  return { ...ls, home };
}

test("内置：hub 登记按 pid 存活过滤，按页面端口（http / https）选择", () => {
  const hubs = [{ pid: 1, httpPort: 100, httpsPort: 101, csrfToken: "a", mtimeMs: 2 }, { pid: 2, httpPort: 200, httpsPort: 201, csrfToken: "b", mtimeMs: 1 }];
  assert.equal(Llm.pickHub(hubs, 201).pid, 2);
  assert.equal(Llm.pickHub(hubs, 200).pid, 2);
  assert.equal(Llm.pickHub(hubs, 999).pid, 1);
  assert.equal(Llm.pickHub([], 1), null);
  const home = tmpDir("agp-opt-hubs-");
  const dir = path.join(home, ".gemini", "antigravity", "daemon");
  write(path.join(dir, "hub_5.json"), JSON.stringify({ pid: 5, httpPort: 5, csrfToken: "x" }));
  write(path.join(dir, "hub_6.json"), JSON.stringify({ pid: 6, httpPort: 6, csrfToken: "y" }));
  write(path.join(dir, "hub_7.json"), "{broken");
  assert.deepEqual(Llm.listHubs({ home, alive: (pid) => pid === 6 }).map((h) => h.pid), [6]);
});

test("内置：模型清单按分组与思考等级整理，modelId = 分组-等级", () => {
  const groups = Llm.parseBuiltinModels(LS_MODELS);
  assert.deepEqual(groups.map((g) => g.id), ["gemini-4-neon", "claude-sonnet-5-5"]);
  assert.deepEqual(groups[0].levels.map((l) => [l.id, l.modelId, l.model]), [["low", "gemini-4-neon-low", "MODEL_PLACEHOLDER_M534"], ["high", "gemini-4-neon-high", "MODEL_PLACEHOLDER_M532"]]);
  assert.equal(groups[0].levels[1].remaining, 0.5);
  assert.equal(groups[1].levels[0].disabled, true);
  assert.equal(Llm.findBuiltinByLabel(groups, "gemini 4 neon (high)").level.modelId, "gemini-4-neon-high");
  // 旧版没有分组：每个模型单独成组
  const flat = Llm.parseBuiltinModels({ clientModelConfigs: LS_MODELS.clientModelConfigs });
  assert.equal(flat.length, 3);
});

test("内置提供者：首次按输入框所选模型确定并写回；只发 prompt + model，系统提示词拼进 prompt", async () => {
  const ls = await startFakeLs({ reply: (j) => JSON.stringify(Object.keys(j)) + "|" + j.prompt });
  try {
    const saved = [];
    const p = Llm.createProvider({ source: "builtin", builtin: { modelId: "" } }, { home: ls.home, hubPort: ls.port + 1, composerModelLabel: "Gemini 4 Neon (High)", saveBuiltinModel: (id) => saved.push(id) });
    const info = await p.connect();
    assert.equal(info.label, "Gemini 4 Neon (High)");
    assert.equal(info.thinking, true);
    assert.deepEqual(saved, ["gemini-4-neon-high"]);
    assert.equal(await p.generate("SYS", "USER"), '["prompt","model"]|SYS\n\nUSER');
    const gen = ls.calls.find((c) => c.url.endsWith("/GetModelResponse"));
    assert.equal(gen.json.model, "MODEL_PLACEHOLDER_M532");
    // 已保存的模型被禁用 / 不存在
    await assert.rejects(Llm.createProvider({ source: "builtin", builtin: { modelId: "claude-sonnet-5-5-low" } }, { home: ls.home }).connect(), (e) => e.code === "modelDisabled");
    await assert.rejects(Llm.createProvider({ source: "builtin", builtin: { modelId: "gone-model" } }, { home: ls.home }).connect(), (e) => e.code === "modelMissing");
  } finally { await ls.close(); }
  // 没有在线的语言服务器
  await assert.rejects(Llm.createProvider({ source: "builtin", builtin: { modelId: "" } }, { home: tmpDir("agp-opt-empty-") }).connect(), (e) => e.code === "noHub");
});

test("内置：语言服务器返回 unimplemented 时映射为 lsUnsupported", async () => {
  const ls = await startFakeLs();
  try {
    await assert.rejects(Llm.lsCall({ httpPort: ls.port, csrfToken: "tok" }, "GetCommandModelConfigs", {}), (e) => e.code === "lsUnsupported");
  } finally { await ls.close(); }
});

// ============================================================
// 项目层
// ============================================================

test("排除清单：依赖 / 编译产物 / 锁文件 / 二进制", () => {
  for (const p of ["node_modules/a/index.js", "src/dist/x.js", "a/__pycache__/m.pyc", "cmake-build-debug/x.cpp", "package-lock.json", "web/app.min.js", "img/logo.png", "x/Release/y.cpp", ".vscode/settings.json"]) {
    assert.equal(Project.isExcludedPath(p), true, p);
  }
  for (const p of ["src/index.ts", "lib/builder.js", "docs/readme.md", "src/buildInfo.ts", "a/icon.svg", "CMakeLists.txt"]) {
    assert.equal(Project.isExcludedPath(p), false, p);
  }
});

test("简化 .gitignore：通配、锚定、目录、取反与嵌套规则", () => {
  const stack = [{ base: "", rules: Project.compileGitignore("# c\n*.log\n/secret.txt\ntmp/\n**/gen/**\n!keep.log\ndocs/*\n") }];
  assert.equal(Project.isIgnored(stack, "a/b.log", false), true);
  assert.equal(Project.isIgnored(stack, "keep.log", false), false);
  assert.equal(Project.isIgnored(stack, "secret.txt", false), true);
  assert.equal(Project.isIgnored(stack, "x/secret.txt", false), false);
  assert.equal(Project.isIgnored(stack, "x/tmp", true), true);
  assert.equal(Project.isIgnored(stack, "x/tmp", false), false);
  assert.equal(Project.isIgnored(stack, "a/gen/b.ts", false), true);
  assert.equal(Project.isIgnored(stack, "docs/a.md", false), true);
  const nested = [...stack, { base: "pkg", rules: Project.compileGitignore("*.ts\n") }];
  assert.equal(Project.isIgnored(nested, "pkg/a/b.ts", false), true);
  assert.equal(Project.isIgnored(nested, "other/b.ts", false), false);
});

function makeProject() {
  const root = tmpDir("agp-opt-proj-");
  write(path.join(root, ".gitignore"), "*.log\nsecret/\n");
  write(path.join(root, "src", "userService.js"), "function getUserName(id) {\n  return db.user_name(id);\n}\n");
  write(path.join(root, "src", "ui", "panel.js"), "const title = 'Session Summary';\n// user-name label\nrender(userName);\n");
  write(path.join(root, "src", "nested", ".gitignore"), "*.tmp.js\n");
  write(path.join(root, "src", "nested", "a.tmp.js"), "x");
  write(path.join(root, "src", "nested", "b.js"), "user name in prose\n");
  write(path.join(root, "debug.log"), "x");
  write(path.join(root, "secret", "k.js"), "x");
  write(path.join(root, "node_modules", "dep", "index.js"), "userName");
  write(path.join(root, "dist", "bundle.js"), "userName");
  write(path.join(root, "README.md"), "# demo\n");
  write(path.join(root, "bin.dat"), "\0\0\0");
  return root;
}

test("listProjectFiles：无 git 时遍历目录，遵守根与嵌套 .gitignore 及内置排除清单", async () => {
  const root = makeProject();
  const r = await Project.listProjectFiles(root, { useGit: false });
  assert.equal(r.source, "walk");
  assert.deepEqual(r.files, [".gitignore", "README.md", "src/nested/.gitignore", "src/nested/b.js", "src/ui/panel.js", "src/userService.js"]);
});

test("listProjectFiles：git 仓库走 ls-files（含未跟踪但未忽略的文件），再过内置清单", async (t) => {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); } catch { t.skip("没有 git"); return; }
  const root = makeProject();
  execFileSync("git", ["init", "-q"], { cwd: root });
  const r = await Project.listProjectFiles(root);
  assert.equal(r.source, "git");
  assert.ok(r.files.includes("src/userService.js"));
  assert.ok(!r.files.some((f) => f.startsWith("node_modules/") || f.startsWith("dist/") || f.startsWith("secret/") || f.endsWith(".log") || f.endsWith(".tmp.js")));
});

test("renderTree：超出预算时从深层开始折叠成 dir/ (N files)", () => {
  const files = [];
  for (let i = 0; i < 30; i++) files.push(`src/deep/level/a${i}.js`);
  files.push("README.md");
  const full = Project.renderTree(files, { maxChars: 100000 }).text;
  assert.ok(full.includes("src/\n  deep/\n    level/\n      a0.js"));
  const small = Project.renderTree(files, { maxChars: 120 }).text;
  assert.ok(small.length <= 122);
  assert.ok(/\(30 files\)/.test(small));
  const capped = Project.renderTree(files, { maxChars: 100000, maxPerDir: 5 }).text;
  assert.ok(capped.includes("… (+25 files)"));
});

test("模糊检索：大小写与分隔符无关，路径与内容都命中，跨轮去重", async () => {
  const root = makeProject();
  const { files } = await Project.listProjectFiles(root, { useGit: false });
  const cache = Project.createFileCache(root);
  const seen = new Set();
  const r1 = Project.searchKeywords(files, ["user_name", "x"], { cache, seen });
  const where = r1.hits.map((h) => `${h.file}:${h.line}`);
  assert.ok(where.includes("src/userService.js:1"));
  assert.ok(where.includes("src/ui/panel.js:2"));
  assert.ok(where.includes("src/nested/b.js:1"));
  assert.ok(r1.text.includes("### user_name"));
  assert.ok(r1.text.includes("    1| function getUserName(id) {"));
  // 路径命中
  const r2 = Project.searchKeywords(files, ["UserService"], { cache, seen: new Set() });
  assert.ok(r2.hits.some((h) => h.file === "src/userService.js" && h.line === 0));
  // 第二轮同一关键字：已返回过的位置不再重复
  const again = Project.searchKeywords(files, ["userName"], { cache, seen });
  assert.ok(!again.hits.some((h) => where.includes(`${h.file}:${h.line}`)));
});

test("resolveProjectRoot：语言服务器 → 会话库 → 宿主兜底，file URI 正确解码", async () => {
  const root = makeProject();
  const uri = new URL(`file:///${root.replace(/\\/g, "/")}`).href.replace(":", "%3A").replace("file%3A", "file:");
  const ls = await startFakeLs({ workspace: uri });
  try {
    const hub = { httpPort: ls.port, csrfToken: "tok" };
    const a = await Project.resolveProjectRoot({ sessionId: "sess-123456", hub, lsCall: Llm.lsCall });
    assert.deepEqual(a, { root: path.normalize(root), source: "ls" });
    const b = await Project.resolveProjectRoot({ sessionId: "sess-other1", hub, lsCall: Llm.lsCall, lookupDbUris: () => [new URL(`file:///${root.replace(/\\/g, "/")}`).href] });
    assert.equal(b.source, "db");
    const c = await Project.resolveProjectRoot({ sessionId: "", fallbackRoots: ["relative/path", root] });
    assert.equal(c.source, "host");
    assert.equal(await Project.resolveProjectRoot({ sessionId: "sess-other1", hub, lsCall: Llm.lsCall, fallbackRoots: [path.join(root, "nope")] }), null);
  } finally { await ls.close(); }
});

// ============================================================
// 流程核心
// ============================================================

test("配置：默认值、白名单拒绝、URL/Key 变化清空试探缓存、打码不泄露 Key 与代理密码", () => {
  const d = Core.sanitizeConfig({ source: "x", deepMaxRounds: 99, custom: { timeoutSec: 5 } });
  assert.equal(d.source, "builtin");
  assert.equal(d.deepMaxRounds, 5);
  assert.equal(d.custom.timeoutSec, 120);
  assert.throws(() => Core.applyPatch(d, { hack: 1 }), (e) => e.code === "badConfig");
  assert.throws(() => Core.applyPatch(d, { custom: { url: "ftp://x" } }), (e) => e.code === "badConfig");
  assert.throws(() => Core.applyPatch(d, { deepMaxRounds: 11 }), (e) => e.code === "badConfig");
  assert.throws(() => Core.applyPatch(d, { proxy: { url: "not a proxy" } }), (e) => e.code === "badConfig");
  const withRes = Core.sanitizeConfig({ custom: { url: "https://a.com", resolved: { fp: "f", protocol: "chat", root: "https://a.com/v1" } } });
  assert.ok(withRes.custom.resolved);
  assert.equal(Core.applyPatch(withRes, { custom: { thinking: "on" } }).custom.resolved.protocol, "chat");
  assert.equal(Core.applyPatch(withRes, { custom: { apiKey: "sk-new" } }).custom.resolved, null);
  const full = Core.applyPatch(d, { source: "custom", custom: { url: "https://a.com/v1", apiKey: "sk-secret-1234", model: "m" }, proxy: { mode: "custom", url: "socks5://u:p@127.0.0.1:7890" }, deepMaxRounds: 3, animation: "fill" });
  const masked = Core.maskConfig(full);
  const text = JSON.stringify(masked);
  assert.ok(!text.includes("sk-secret") && !text.includes(":p@"));
  assert.equal(masked.custom.keyHint, "••••1234");
  assert.equal(masked.proxy.url, "socks5://••••@127.0.0.1:7890");
  assert.equal(masked.proxy.hasAuth, true);
});

test("parseProxyUrl：socks5 / http / 省略协议 / 账号密码", () => {
  assert.deepEqual(Core.parseProxyUrl("socks5://127.0.0.1:7890"), { host: "127.0.0.1", port: 7890, type: "socks5" });
  assert.deepEqual(Core.parseProxyUrl("127.0.0.1:8080"), { host: "127.0.0.1", port: 8080, type: "http" });
  assert.deepEqual(Core.parseProxyUrl("http://a%40b:p%3Aw@h:1"), { host: "h", port: 1, type: "http", username: "a@b", password: "p:w" });
  assert.equal(Core.parseProxyUrl("ftp://h:1"), null);
  assert.equal(Core.parseProxyUrl("h"), null);
});

test("结果清洗与 JSON 宽松解析", () => {
  assert.equal(Core.cleanResult("以下是优化后的提示词：\n## 目标\nX"), "## 目标\nX");
  assert.equal(Core.cleanResult("```markdown\n## 目标\nX\n```"), "## 目标\nX");
  assert.equal(Core.cleanResult("<think>hmm</think>\n## Goal\nY"), "## Goal\nY");
  assert.equal(Core.cleanResult("## 目标\n保留：这一行"), "## 目标\n保留：这一行");
  assert.deepEqual(Core.parseJsonLoose('好的\n```json\n{"keywords":["a"]}\n```'), { keywords: ["a"] });
  assert.equal(Core.parseJsonLoose("no json"), null);
  assert.deepEqual(Core.sanitizeKeywords(["A", "a", " b ", "", 3, "x".repeat(65)]), ["A", "b"]);
  assert.deepEqual(Core.fallbackKeywords("修改 summaryBridge 里的 `getConfig` 和 the data"), ["getConfig", "summaryBridge"]);
});

test("提示词：三套系统提示词结构完整", () => {
  for (const h of ["## 目标", "## 背景", "## 相关代码", "## 要求", "## 约束", "## 输出与验收", "[待确认", "<code_context>", "只输出提示词正文"]) assert.ok(Core.PROMPTS.final.includes(h), h);
  assert.ok(Core.PROMPTS.keywords.includes('{"keywords"'));
  assert.ok(Core.PROMPTS.judge.includes('"sufficient"') && Core.PROMPTS.judge.includes("<used_keywords>"));
  const msg = Core.buildUserMessage({ root: "R", tree: "T", input: "I", context: "C", used: ["k"] });
  assert.ok(msg.indexOf("<project_root>") < msg.indexOf("<code_context>") && msg.indexOf("<code_context>") < msg.indexOf("<user_input>"));
});

/** 假模型：按系统提示词区分步骤，记录调用 */
function fakeProvider(script = {}) {
  const calls = [];
  return {
    calls,
    async connect() { calls.push("connect"); return { label: "fake", thinking: Boolean(script.thinking), protocol: "chat" }; },
    async generate(system, prompt) {
      const kind = system === Core.PROMPTS.keywords ? "keywords" : system === Core.PROMPTS.judge ? "judge" : "final";
      calls.push(kind);
      if (script[kind]) return script[kind](prompt, calls.filter((c) => c === kind).length);
      if (kind === "keywords") return '{"keywords":["user_name"]}';
      if (kind === "judge") return '{"sufficient":true,"understanding":"ok","keywords":[]}';
      return "以下是优化后的提示词：\n## 目标\n完成";
    },
  };
}

test("普通优化：连接 → 结构 → 思考生成，结果已清洗", async () => {
  const root = makeProject();
  const events = [];
  const pv = fakeProvider({ thinking: true });
  const r = await Core.runOptimize({ mode: "normal", input: "改一下用户名", root, provider: pv, emit: (e) => events.push(e), listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
  assert.equal(r.result, "## 目标\n完成");
  assert.deepEqual(events.filter((e) => e.type === "step").map((e) => e.step), ["connect", "tree", "thinking"]);
  assert.equal(events.find((e) => e.step === "thinking").thinking, true);
  assert.deepEqual(pv.calls, ["connect", "final"]);
});

test("深层优化：关键字 → 多轮检索，判断不足时用新关键字继续，充分即停", async () => {
  const root = makeProject();
  const events = [];
  let finalPrompt = "";
  const pv = fakeProvider({
    judge: (_p, n) => (n === 1 ? '{"sufficient":false,"understanding":"…","keywords":["user_name","Session Summary"]}' : '{"sufficient":true}'),
    final: (p) => { finalPrompt = p; return "## 目标\nOK"; },
  });
  const r = await Core.runOptimize({ mode: "deep", input: "改用户名", root, provider: pv, maxRounds: 5, emit: (e) => events.push(e), listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
  assert.equal(r.rounds, 2);
  const searches = events.filter((e) => e.type === "step" && e.step === "search");
  assert.deepEqual(searches.map((e) => [e.round, e.total]), [[1, 5], [2, 5]]);
  // 第二轮只用新关键字（user_name 已用过被过滤）
  assert.deepEqual(searches[1].keywords, ["Session Summary"]);
  assert.ok(finalPrompt.includes("<code_context>") && finalPrompt.includes("src/userService.js:") && finalPrompt.includes("src/ui/panel.js:1"));
  assert.deepEqual(pv.calls, ["connect", "keywords", "judge", "judge", "final"]);
});

test("深层优化：达到轮数上限不再判断；关键字 JSON 两次失败时用输入兜底", async () => {
  const root = makeProject();
  const pv = fakeProvider({ keywords: () => "不是 JSON", judge: () => '{"sufficient":false,"keywords":["more1"]}' });
  const r = await Core.runOptimize({ mode: "deep", input: "fix getUserName please", root, provider: pv, maxRounds: 2, listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
  assert.equal(r.rounds, 2);
  assert.deepEqual(pv.calls, ["connect", "keywords", "keywords", "judge", "final"]);
  assert.ok(r.hits >= 1);
});

test("流程取消：signal 中止后抛 cancelled", async () => {
  const root = makeProject();
  const ac = new AbortController();
  const pv = fakeProvider();
  const origConnect = pv.connect;
  pv.connect = async () => { const r = await origConnect(); ac.abort(); return r; };
  await assert.rejects(Core.runOptimize({ mode: "deep", input: "x", root, provider: pv, signal: ac.signal, listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) }), (e) => e.code === "cancelled");
});

test("服务门面：内置模型端到端（模拟语言服务器解析项目路径 → 优化 → 首次默认模型写回配置）", async () => {
  const root = makeProject();
  const ls = await startFakeLs({ workspace: new URL(`file:///${root.replace(/\\/g, "/")}`).href, reply: () => "## 目标\n端到端" });
  try {
    const svc = Core.createOptimizerService({ home: ls.home, listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
    // 空输入 / 无项目
    await assert.rejects(svc.run({ input: "  " }, () => {}), (e) => e.code === "noInput");
    await assert.rejects(svc.run({ input: "x", sessionId: "sess-other1", hubPort: ls.port }, () => {}), (e) => e.code === "noProject");
    const events = [];
    const r = await svc.run({ mode: "normal", input: "优化一下", sessionId: "sess-123456", hubPort: ls.port, composerModelLabel: "Gemini 4 Neon (Low)" }, (e) => events.push(e));
    assert.equal(r.result, "## 目标\n端到端");
    assert.equal(events[0].step, "project");
    assert.equal(events[1].type, "project");
    assert.equal(events[1].source, "ls");
    assert.equal(svc.getConfig().builtin.modelId, "gemini-4-neon-low");
    const models = await svc.listModels({ hubPort: ls.port });
    assert.equal(models.source, "builtin");
    assert.equal(models.current, "gemini-4-neon-low");
    // 保存配置走白名单；打码配置不含 Key
    const saved = svc.saveConfig({ source: "custom", custom: { url: "https://x.com/v1", apiKey: "sk-abcdef", model: "m" } });
    assert.equal(saved.custom.hasKey, true);
    assert.ok(!JSON.stringify(saved).includes("sk-abcdef"));
    assert.ok(fs.readFileSync(svc.configFile, "utf8").includes("sk-abcdef"));
  } finally { await ls.close(); }
});

// ============================================================
// 数据桥路由（/v1/optimizer/*）
// ============================================================

const { SummaryBridge } = require("../lib/summaryBridge.js");

/** 原始 HTTP 请求（不经 httpClient，便于自定义 Host / Origin 与读取流） */
function rawRequest(port, { method = "GET", path: p, headers = {}, body, onLine, abortAfterFirstStep }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, method, path: p, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        text += c;
        if (onLine) for (const line of c.split("\n").filter(Boolean)) onLine(JSON.parse(line));
        if (abortAfterFirstStep && text.includes('"step"')) { req.destroy(); resolve({ status: res.statusCode, text, aborted: true }); }
      });
      res.on("end", () => { let json = null; try { json = JSON.parse(text); } catch { /* NDJSON */ } resolve({ status: res.statusCode, headers: res.headers, text, json }); });
    });
    req.on("error", (e) => (abortAfterFirstStep ? resolve({ aborted: true }) : reject(e)));
    if (body !== undefined) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

async function startOptimizerBridge(service) {
  const dir = tmpDir("agp-opt-bridge-");
  const bridge = new SummaryBridge({ host: "ide", registryDir: dir, scripts: [], getConfig: () => ({ enabled: false }), updateConfig: async () => {}, onAction: () => ({ handled: true }), log: () => {}, optimizer: service });
  const port = await bridge.start();
  const host = `127.0.0.1:${port}`;
  const ok = { host, origin: "http://127.0.0.1:14826", "x-agp-token": bridge.token, "content-type": "application/json" };
  return { bridge, port, host, ok };
}

test("数据桥：优化接口与摘要开关无关；GET 配置可读，写操作必须带 Origin 与 JSON，业务错误返回 422 + 稳定错误码", async () => {
  const saved = [];
  const service = {
    getConfig: () => ({ source: "builtin", custom: { hasKey: true, keyHint: "••••1234" } }),
    saveConfig: (patch) => { if (patch && patch.hack) throw Object.assign(new Error("x"), { code: "badConfig", detail: "hack" }); saved.push(patch); return { source: "custom" }; },
    listModels: async (o) => ({ source: "builtin", groups: [], hub: o.hubPort }),
    probe: async () => ({ results: [], best: null }),
    test: async () => { throw Object.assign(new Error("auth"), { code: "auth", detail: "HTTP 401 bad key" }); },
    testProxy: async (o) => ({ ok: true, latencyMs: 5, target: o.url }),
    run: async () => ({}),
  };
  const { bridge, port, host, ok } = await startOptimizerBridge(service);
  try {
    const cfg = await rawRequest(port, { path: "/v1/optimizer/config", headers: { host, "x-agp-token": bridge.token } });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.json.config.custom.keyHint, "••••1234");
    assert.equal((await rawRequest(port, { path: "/v1/optimizer/config", headers: { host } })).status, 401);
    // 写操作：缺 Origin 403；不是 JSON 415；越界字段 422
    assert.equal((await rawRequest(port, { method: "POST", path: "/v1/optimizer/config", headers: { host, "x-agp-token": bridge.token, "content-type": "application/json" }, body: { patch: {} } })).status, 403);
    assert.equal((await rawRequest(port, { method: "POST", path: "/v1/optimizer/config", headers: { ...ok, "content-type": "text/plain" }, body: "{}" })).status, 415);
    const bad = await rawRequest(port, { method: "POST", path: "/v1/optimizer/config", headers: ok, body: { patch: { hack: 1 } } });
    assert.equal(bad.status, 422);
    assert.deepEqual(bad.json.error, { code: "badConfig", detail: "hack" });
    const good = await rawRequest(port, { method: "POST", path: "/v1/optimizer/config", headers: ok, body: { patch: { source: "custom" } } });
    assert.equal(good.json.ok, true);
    assert.deepEqual(saved, [{ source: "custom" }]);
    assert.equal((await rawRequest(port, { method: "POST", path: "/v1/optimizer/models", headers: ok, body: { hubPort: 1234 } })).json.hub, 1234);
    const t = await rawRequest(port, { method: "POST", path: "/v1/optimizer/test", headers: ok, body: {} });
    assert.equal(t.status, 422);
    assert.equal(t.json.error.code, "auth");
    assert.equal((await rawRequest(port, { method: "POST", path: "/v1/optimizer/nope", headers: ok, body: {} })).status, 404);
    // 请求体上限 256 KB（其余接口 16 KB）
    const big = await rawRequest(port, { method: "POST", path: "/v1/optimizer/proxy-test", headers: ok, body: { url: "x", pad: "a".repeat(100 * 1024) } });
    assert.equal(big.status, 200);
  } finally { bridge.dispose(); }
});

test("数据桥：未注入优化服务时 404；/run 以 NDJSON 推送步骤与结果，页面断开即中止", async () => {
  const noOpt = new SummaryBridge({ host: "ide", registryDir: tmpDir("agp-opt-b0-"), scripts: [], getConfig: () => ({}), updateConfig: async () => {}, onAction: () => ({}), log: () => {} });
  const p0 = await noOpt.start();
  try {
    assert.equal((await rawRequest(p0, { path: "/v1/optimizer/config", headers: { host: `127.0.0.1:${p0}`, "x-agp-token": noOpt.token } })).status, 404);
  } finally { noOpt.dispose(); }

  let aborted = null;
  const service = {
    getConfig: () => ({}), saveConfig: () => ({}), listModels: async () => ({}), probe: async () => ({}), test: async () => ({}), testProxy: async () => ({}),
    run: async (req, emit, signal) => {
      emit({ type: "step", step: "connect" });
      if (req.input === "slow") {
        await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
        aborted = signal.aborted;
        throw Object.assign(new Error("cancelled"), { code: "cancelled" });
      }
      if (req.input === "fail") throw Object.assign(new Error("noProject"), { code: "noProject" });
      emit({ type: "done", result: `R:${req.input}:${req.mode}:${req.sessionId}:${req.hubPort}` });
    },
  };
  const { bridge, port, ok } = await startOptimizerBridge(service);
  try {
    const lines = [];
    const r = await rawRequest(port, { method: "POST", path: "/v1/optimizer/run", headers: ok, body: { mode: "deep", input: "hi", sessionId: "sess-123456", hubPort: 9 }, onLine: (l) => lines.push(l) });
    assert.equal(r.status, 200);
    assert.match(String(r.headers["content-type"]), /ndjson/);
    assert.equal(r.headers["access-control-allow-origin"], "http://127.0.0.1:14826");
    assert.deepEqual(lines.map((l) => l.type), ["accepted", "step", "done"]);
    assert.equal(lines[2].result, "R:hi:deep:sess-123456:9");
    const failLines = [];
    await rawRequest(port, { method: "POST", path: "/v1/optimizer/run", headers: ok, body: { input: "fail" }, onLine: (l) => failLines.push(l) });
    assert.deepEqual(failLines.at(-1), { type: "error", code: "noProject", detail: "" });
    // 页面断开：服务端收到中止信号
    await rawRequest(port, { method: "POST", path: "/v1/optimizer/run", headers: ok, body: { input: "slow" }, abortAfterFirstStep: true });
    for (let i = 0; i < 50 && aborted === null; i++) await new Promise((r2) => setTimeout(r2, 20));
    assert.equal(aborted, true);
  } finally { bridge.dispose(); }
});

test("内置：输入框按钮文字与模型配置标签写法不同（Extra High ↔ (XHigh)）也能对应上", () => {
  const groups = Llm.parseBuiltinModels({
    clientModelConfigs: [
      { label: "Gemini 4 Neon (XHigh)", modelOrAlias: { model: "M535" }, modelId: "gemini-4-neon-xhigh" },
      { label: "Gemini 4 Neon (High)", modelOrAlias: { model: "M532" }, modelId: "gemini-4-neon-high" },
      { label: "Claude Opus 5.5 (Low)", modelOrAlias: { model: "M400" }, modelId: "claude-opus-5-5-low" },
    ],
    groupedModels: {
      "gemini-4-neon": { displayName: "Gemini 4 Neon", supportedThinkingLevels: [{ thinkingSuffix: "high", thinkingDisplayName: "High" }, { thinkingSuffix: "xhigh", thinkingDisplayName: "XHigh" }] },
      "claude-opus-5-5": { displayName: "Claude Opus 5.5", supportedThinkingLevels: [{ thinkingSuffix: "low", thinkingDisplayName: "Low" }] },
    },
  });
  assert.equal(Llm.findBuiltinByLabel(groups, "Gemini 4 Neon Extra High").level.modelId, "gemini-4-neon-xhigh");
  assert.equal(Llm.findBuiltinByLabel(groups, "Gemini 4 Neon High").level.modelId, "gemini-4-neon-high");
  assert.equal(Llm.findBuiltinByLabel(groups, "Claude Opus 5.5 Low").level.modelId, "claude-opus-5-5-low");
  assert.equal(Llm.findBuiltinByLabel(groups, "Gemini 4 Neon Medium"), null);
});

test("resolveProjectRoot：新对话没有会话元数据时用页面选中的项目，且仍要求是存在的目录", async () => {
  const root = makeProject();
  const uri = new URL(`file:///${root.replace(/\\/g, "/")}`).href;
  const lsCall = async () => ({ metadata: {} });
  const r = await Project.resolveProjectRoot({ sessionId: "sess-new-0001", hub: {}, lsCall, pageRoots: ["file:///Z:/no/such/dir", uri], fallbackRoots: [os.tmpdir()] });
  assert.deepEqual(r, { root: path.normalize(root), source: "page" });
  const r2 = await Project.resolveProjectRoot({ sessionId: "", pageRoots: ["file:///Z:/no/such/dir", "not-a-uri"], fallbackRoots: [] });
  assert.equal(r2, null);
});
