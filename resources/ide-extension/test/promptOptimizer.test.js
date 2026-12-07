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

// 测试结束时统一删除本文件创建的临时目录（以前每次运行都会在 %TEMP% 留下目录）
const TMP_DIRS = [];
process.on("exit", () => {
  for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 被占用时忽略 */ } }
});
function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(d);
  return d;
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

/**
 * 模拟一个同时支持三种协议的网关：每种协议的延迟不同，/v1 下才可用。
 * 延迟差必须远大于调度抖动：原先 anthropic 5ms / responses 30ms 只差 25ms，CI（Windows 计时器精度约 15.6ms、
 * node --test 多文件并行抢 CPU）偶发选成 responses；本机加压复现 2/120。拉开到约 300ms 档位，测试意图不变
 */
async function startGateway(opts = {}) {
  const delays = opts.delays || { chat: 600, anthropic: 5, responses: 300 };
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
    // opts.usage：模拟较新语言服务器在回复里附带的真实用量
    if (m === "GetModelResponse") return { status: 200, delayMs: opts.delayMs || 0, json: { response: opts.reply ? opts.reply(json) : `echo:${json.model}:${json.prompt.length}`, ...(opts.usage ? { usage: opts.usage } : {}) } };
    if (m === "GetConversationMetadata") {
      const metadata = {};
      if (opts.workspace && json.conversationId === "sess-123456") metadata.workspaces = [{ workspaceFolderAbsoluteUri: opts.workspace }];
      // 会话创建时间（新对话用量归属的核对依据）
      if (opts.created && opts.created[json.conversationId]) metadata.createdAt = opts.created[json.conversationId];
      return { status: 200, json: { metadata } };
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
  // 字数预算只够第一个关键字：只有它算「已检索」；被挡掉的命中不进 seen，下一轮还能取到
  const seen2 = new Set();
  const tight = Project.searchKeywords(files, ["user_name", "panel"], { cache, seen: seen2, maxChars: r1.text.split("\n\n")[0].length + 5 });
  assert.equal(tight.partial, true);
  assert.deepEqual(tight.searched, ["user_name"]);
  assert.ok(![...seen2].some((id) => id.startsWith("src/ui/panel.js:0")), "被挡掉的路径命中不应写入 seen");
  const later = Project.searchKeywords(files, ["panel"], { cache, seen: seen2 });
  assert.ok(later.hits.some((h) => h.file === "src/ui/panel.js"));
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
  // 页面把打码地址改了端口再提交：沿用已保存的账密（以前会被覆盖成「••••」）
  const kept = Core.parseProxyUrl(Core.applyPatch(full, { proxy: { url: masked.proxy.url.replace("7890", "7891") } }).proxy.url);
  assert.deepEqual(kept, { host: "127.0.0.1", port: 7891, type: "socks5", username: "u", password: "p" });
  assert.equal(Core.parseProxyUrl(Core.applyPatch(full, { proxy: { url: "http://a:b@h:1" } }).proxy.url).username, "a");
  assert.equal(Core.parseProxyUrl(Core.applyPatch(full, { proxy: { url: "socks5://127.0.0.1:7892" } }).proxy.url).username, undefined);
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
  // 第 7 条：判断改为结构化理解度自评，核心准则写进提示词；不写“最多 N 轮”
  for (const k of ['"confidence"', '"coverage"', '"gaps"', '"searchable"', "<used_keywords>", "95% 的信心完全理解"]) assert.ok(Core.PROMPTS.judge.includes(k), k);
  assert.ok(!/最多\s*\d+\s*轮/.test(Core.PROMPTS.judge) && Core.PROMPTS.judge.includes("不要为了用满轮数"));
  // 第 8 条：深层流程共用的会话系统提示词
  assert.ok(Core.PROMPTS.session.includes("同一个会话") && Core.PROMPTS.session.includes("95% 的信心"));
  const msg = Core.buildUserMessage({ root: "R", tree: "T", input: "I", context: "C", used: ["k"] });
  assert.ok(msg.indexOf("<project_root>") < msg.indexOf("<code_context>") && msg.indexOf("<code_context>") < msg.indexOf("<user_input>"));
});

/** 本轮任务 → 步骤（深层流程在同一会话里，按最后一条用户消息里的「本轮任务」区分） */
function kindOf(system, last) {
  if (system === Core.PROMPTS.final) return "final";
  if (last.includes("本轮任务：提取检索关键字")) return "keywords";
  if (last.includes("本轮任务：判断是否已理解需求")) return "judge";
  return "final";
}

/** 假模型（支持多轮 chat）：记录每次调用的步骤与收到的完整消息链 */
function fakeProvider(script = {}) {
  const calls = [];
  const convs = [];
  const pv = {
    calls,
    convs,
    async connect() { calls.push("connect"); return { label: "fake", thinking: Boolean(script.thinking), protocol: "chat" }; },
    async chat(system, messages) {
      const last = messages[messages.length - 1].content;
      const kind = kindOf(system, last);
      calls.push(kind);
      convs.push({ system, messages: messages.map((m) => ({ ...m })) });
      if (script[kind]) return script[kind](last, calls.filter((c) => c === kind).length, messages);
      if (kind === "keywords") return '{"keywords":["user_name"]}';
      if (kind === "judge") return '{"confidence":97,"understanding":"ok","coverage":{"goal":"g","scope":"s","constraints":"c","acceptance":"a"},"gaps":[],"keywords":[]}';
      return "以下是优化后的提示词：\n## 目标\n完成";
    },
    async generate(system, prompt) { return pv.chat(system, [{ role: "user", content: prompt }]); },
  };
  return pv;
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

test("深层优化：关键字 → 多轮检索，理解度不足时用新关键字继续，达标即停；全部调用在同一会话里", async () => {
  const root = makeProject();
  const events = [];
  let finalMsgs = [];
  const pv = fakeProvider({
    judge: (_p, n) => (n === 1
      ? '{"confidence":60,"understanding":"…","coverage":{"goal":"g","scope":"","constraints":"","acceptance":""},"gaps":[{"q":"面板怎么显示","searchable":true}],"keywords":["user_name","Session Summary"]}'
      : '{"confidence":96,"understanding":"清楚了","coverage":{"goal":"g","scope":"s","constraints":"c","acceptance":"a"},"gaps":[],"keywords":[]}'),
    final: (_p, _n, msgs) => { finalMsgs = msgs; return "## 目标\nOK"; },
  });
  const r = await Core.runOptimize({ mode: "deep", input: "改用户名", root, provider: pv, maxRounds: 5, emit: (e) => events.push(e), listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
  assert.equal(r.rounds, 2);
  const searches = events.filter((e) => e.type === "step" && e.step === "search");
  assert.deepEqual(searches.map((e) => [e.round, e.total]), [[1, 5], [2, 5]]);
  // 第二轮只用新关键字（user_name 已用过被过滤）
  assert.deepEqual(searches[1].keywords, ["Session Summary"]);
  assert.deepEqual(pv.calls, ["connect", "keywords", "judge", "judge", "final"]);
  // 第 7 条：每轮判断把理解度推给页面，达标的那轮带停止原因
  const judged = events.filter((e) => e.type === "info" && e.step === "search" && "confidence" in e);
  assert.deepEqual(judged.map((e) => [e.round, e.confidence, e.stop]), [[1, 60, ""], [2, 96, "confident"]]);
  // 第 8 条：同一会话——每次调用的消息链都以上一次的消息链 + 上一次的回复开头；代码片段在会话里，最终生成能看到
  for (let i = 1; i < pv.convs.length; i++) {
    const prev = pv.convs[i - 1].messages;
    const cur = pv.convs[i].messages;
    assert.equal(cur.length, prev.length + 2, `第 ${i + 1} 次调用`);
    assert.deepEqual(cur.slice(0, prev.length), prev);
    assert.equal(cur[prev.length].role, "assistant");
    assert.equal(pv.convs[i].system, Core.PROMPTS.session);
  }
  const all = finalMsgs.map((m) => m.content).join("\n");
  assert.ok(all.includes("<code_context") && all.includes("src/userService.js:") && all.includes("src/ui/panel.js:1"));
  // 片段每轮只发新的：第 1 轮的命中只出现一次
  assert.equal(all.split("## 第 1 轮").length - 1, 1);
  assert.ok(/^[0-9a-f]{12}$/.test(r.conv));
});

test("深层优化：最大轮数只是上限——第 1 轮理解度达标即停；只剩需问开发者的缺口也停；无新命中停", async () => {
  const root = makeProject();
  const ls = (r2) => Project.listProjectFiles(r2, { useGit: false });
  const run = (judge) => { const pv = fakeProvider({ judge }); return Core.runOptimize({ mode: "deep", input: "改用户名", root, provider: pv, maxRounds: 5, listFiles: ls }).then((r) => ({ r, pv })); };
  let x = await run(() => '{"confidence":95,"coverage":{"goal":"g","scope":"s","constraints":"c","acceptance":"a"},"gaps":[{"q":"要不要兼容旧版？","searchable":false}],"keywords":["more"]}');
  assert.equal(x.r.rounds, 1);
  assert.deepEqual(x.pv.calls, ["connect", "keywords", "judge", "final"]);
  // 理解度 70，但缺口都只能问开发者：继续检索没有意义
  x = await run(() => '{"confidence":70,"coverage":{"goal":"g","scope":"","constraints":"","acceptance":""},"gaps":[{"q":"按哪个口径统计？","searchable":false}],"keywords":["user_name2"]}');
  assert.equal(x.r.rounds, 1);
  // 第 2 轮新关键字检索不到任何东西：不再判断，直接生成
  x = await run(() => '{"confidence":50,"coverage":{},"gaps":[{"q":"x","searchable":true}],"keywords":["zzzNotExist"]}');
  assert.equal(x.r.rounds, 2);
  assert.deepEqual(x.pv.calls, ["connect", "keywords", "judge", "final"]);
});

test("judgeDecision：95% 判定依据（数字 + 四项覆盖 + 无可检索缺口），不只信模型自报", () => {
  const used = new Set(["a"]);
  const full = { goal: "g", scope: "s", constraints: "c", acceptance: "v" };
  assert.equal(Core.judgeDecision({ confidence: 96, coverage: full, gaps: [], keywords: [] }, used).stop, "confident");
  // 数字够但覆盖不全：继续
  assert.equal(Core.judgeDecision({ confidence: 99, coverage: { ...full, acceptance: "" }, gaps: [], keywords: ["b"] }, used).stop, "");
  // 数字够但还有可检索缺口：继续
  assert.equal(Core.judgeDecision({ confidence: 97, coverage: full, gaps: [{ q: "q", searchable: true }], keywords: ["b"] }, used).stop, "");
  assert.equal(Core.judgeDecision({ confidence: 94, coverage: full, gaps: [], keywords: ["b"] }, used).stop, "");
  assert.equal(Core.judgeDecision({ confidence: 40, gaps: [{ q: "q", searchable: false }], keywords: ["b"] }, used).stop, "userOnly");
  // 新关键字都用过：没有检索方向
  assert.equal(Core.judgeDecision({ confidence: 40, keywords: ["A"] }, used).stop, "noKeywords");
  // 旧格式
  assert.equal(Core.judgeDecision({ sufficient: true }, used).stop, "confident");
  const d = Core.judgeDecision({ confidence: "88.6", coverage: full, gaps: ["字符串缺口"], keywords: ["b", "a"] }, used);
  assert.equal(d.confidence, 89);
  assert.deepEqual(d.gaps, [{ q: "字符串缺口", searchable: true }]);
  assert.deepEqual(d.keywords, ["b"]);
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

async function startOptimizerBridge(service, getConfig = () => ({ enabled: false })) {
  const dir = tmpDir("agp-opt-bridge-");
  const bridge = new SummaryBridge({ host: "ide", registryDir: dir, scripts: [], getConfig, updateConfig: async () => {}, onAction: () => ({ handled: true }), log: () => {}, optimizer: service });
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

// ============================================================
// 用量：协议解析 / 估算 / 计量器 / 账本 / 服务记账与归属 / 数据桥接口
// ============================================================

const Usage = require("../../shared/optimizer-usage.js");
const Catalog = require("../../shared/model-catalog.js");

test("用量解析：三种协议的 usage（输入不含缓存命中、思考计入输出）；没有 usage 为 null；字数估算", () => {
  assert.deepEqual(Llm.ADAPTERS.chat.usage({ usage: { prompt_tokens: 1269, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 1024 }, completion_tokens_details: { reasoning_tokens: 3 } } }),
    { input: 245, output: 10, thinking: 3, cache: 1024 });
  // DeepSeek 写法：prompt_cache_hit_tokens
  assert.deepEqual(Llm.ADAPTERS.chat.usage({ usage: { prompt_tokens: 300, completion_tokens: 5, prompt_cache_hit_tokens: 200 } }), { input: 100, output: 5, thinking: 0, cache: 200 });
  // Anthropic：input_tokens 不含缓存；缓存写入按输入计，缓存读取单列
  assert.deepEqual(Llm.ADAPTERS.anthropic.usage({ usage: { input_tokens: 100, cache_creation_input_tokens: 20, cache_read_input_tokens: 300, output_tokens: 50 } }), { input: 120, output: 50, thinking: 0, cache: 300 });
  assert.deepEqual(Llm.ADAPTERS.responses.usage({ usage: { input_tokens: 500, input_tokens_details: { cached_tokens: 100 }, output_tokens: 40, output_tokens_details: { reasoning_tokens: 10 } } }), { input: 400, output: 40, thinking: 10, cache: 100 });
  assert.equal(Llm.ADAPTERS.chat.usage({ choices: [] }), null);
  assert.equal(Llm.ADAPTERS.responses.usage({ usage: { input_tokens: 0, output_tokens: 0 } }), null);
  // 中日韩约 1 字 1 token，其余约 4 字符 1 token
  assert.equal(Llm.estimateTokens("中文ab"), 3);
  assert.equal(Llm.estimateTokens("abcdefgh"), 2);
  assert.equal(Llm.estimateTokens(""), 0);
});

test("计量器：自定义接口按真实用量累计（含首次试探）；缺 usage 时估算并标记；思考取所有成功试探的“或”", async () => {
  const gw = await startServer((req) => {
    const url = req.url || "";
    if (!url.startsWith("/v1/")) return { status: 404, json: {} };
    if (url === "/v1/chat/completions") return { status: 200, delayMs: 5, json: { choices: [{ message: { content: "c" } }], usage: { prompt_tokens: 100, completion_tokens: 20 } } };
    // 较慢但带推理输出：最快的是 chat（不思考），模型仍应被认作思考模型
    // （延迟差拉开到约 300ms，避免 CI 调度抖动让较慢的协议反超，原因同 startGateway）
    if (url === "/v1/responses") return { status: 200, delayMs: 300, json: { output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "r" }] }], usage: { input_tokens: 50, output_tokens: 30, output_tokens_details: { reasoning_tokens: 25 } } } };
    // 不返回 usage：按字数估算
    if (url === "/v1/messages") return { status: 200, delayMs: 300, json: { content: [{ type: "text", text: "abcd" }] } };
    return null;
  });
  try {
    const custom = { url: `http://127.0.0.1:${gw.port}`, apiKey: "k", protocol: "auto", model: "m", thinking: "auto", timeoutSec: 30, resolved: null };
    const probe = await Llm.probeCustom(custom, deps());
    assert.equal(probe.best.protocol, "chat");
    assert.equal(probe.best.thinking, true);
    const pv = Llm.createProvider({ source: "custom", custom }, { request });
    const info = await pv.connect();
    assert.equal(info.thinking, true);
    // 首次连接的 3 次成功试探计入：chat 100/20 + responses 50/30（思考 25）+ messages 估算
    assert.equal(pv.meter.calls, 3);
    assert.equal(pv.meter.estimated, true);
    assert.ok(pv.meter.input >= 150);
    assert.equal(pv.meter.thinking, 25);
    const before = pv.meter.input;
    await pv.generate("S", "P");
    assert.equal(pv.meter.calls, 4);
    assert.equal(pv.meter.input, before + 100);
  } finally { await gw.close(); }
});

test("内置提供者计量：接口不返回用量，每次调用按字数估算并标记 ≈", async () => {
  const ls = await startFakeLs({ reply: () => "结果文本" });
  try {
    const pv = Llm.createProvider({ source: "builtin", builtin: { modelId: "gemini-4-neon-high" } }, { home: ls.home });
    await pv.connect();
    assert.equal(pv.meter.calls, 0); // 连接只读模型清单，不调用模型
    await pv.generate("系统", "用户输入");
    assert.equal(pv.meter.calls, 1);
    assert.equal(pv.meter.estimated, true);
    assert.equal(pv.meter.input, Llm.estimateTokens("系统\n\n用户输入"));
    assert.equal(pv.meter.output, Llm.estimateTokens("结果文本"));
  } finally { await ls.close(); }
});

test("内置提供者计量：语言服务器附带 usage 时用真实值（不标 ≈；输出与正文之差记为思考）", async () => {
  // 字段与 2026-12 实测一致：数字是字符串，0 值省略
  const ls = await startFakeLs({ reply: () => "结果文本", usage: { model: "MODEL_PLACEHOLDER_M1", inputTokens: "120", outputTokens: "50", responseOutputTokens: "30", cacheReadTokens: "64" } });
  try {
    const pv = Llm.createProvider({ source: "builtin", builtin: { modelId: "gemini-4-neon-high" } }, { home: ls.home });
    await pv.connect();
    await pv.generate("系统", "用户输入");
    assert.equal(pv.meter.estimated, false);
    assert.deepEqual([pv.meter.input, pv.meter.output, pv.meter.thinking, pv.meter.cache], [120, 50, 20, 64]);
    const part = Object.values(pv.meter.byModel)[0];
    assert.equal(part.est, false);
  } finally { await ls.close(); }
});

test("用量账本：记录与聚合（来源分布 / 今日 / 估算 / 费用）、只给空白记录归属、超限截断", () => {
  const home = tmpDir("agp-opt-usage-");
  let clock = new Date(2026, 11, 3, 15, 0, 0).getTime();
  const book = Usage.createUsageBook({ home, now: () => clock });
  const a = book.newRunId();
  const b = book.newRunId();
  const old = book.newRunId();
  assert.match(a, Usage.RUN_ID_RE);
  book.record({ id: old, sessionId: "sess-aaaaaa", source: "ide", mode: "normal", provider: "builtin", model: "Gemini 4 Neon (High)", meter: { calls: 1, input: 10, output: 10, thinking: 0, cache: 0, estimated: true }, ms: 100, result: "ok" });
  clock += 2 * 86400000; // 两天后：上一条不算今天
  book.record({ id: a, sessionId: "sess-aaaaaa", source: "ide", mode: "deep", provider: "builtin", model: "Gemini 4 Neon (High)", meter: { calls: 2, input: 1000, output: 200, thinking: 0, cache: 0, estimated: true }, ms: 3000, result: "ok" });
  book.record({ id: b, sessionId: "", source: "client", mode: "normal", provider: "custom", model: "deepseek-x", meter: { calls: 3, input: 500, output: 100, thinking: 20, cache: 50, estimated: false }, ms: 5000, result: "error", code: "http" });
  const s = book.summary({ sessionId: "sess-aaaaaa", prices: { "gemini-4-neon": { input: 3, cacheRead: 0.15, output: 15 } } });
  assert.equal(s.session.runs, 2);
  assert.equal(s.session.deep, 1);
  assert.equal(s.session.total, 1220);
  assert.equal(s.session.estimated, true);
  assert.equal(s.session.bySource.ide.runs, 2);
  assert.equal(s.session.bySource.client.runs, 0);
  assert.equal(s.session.cost, Math.round(((1010 * 3 + 210 * 15) / 1e6) * 10000) / 10000);
  assert.equal(s.session.recent[0].mode, "deep"); // 最近在前
  assert.equal(s.today.runs, 2);
  assert.equal(s.today.failed, 1);
  assert.equal(s.today.bySource.client.total, 650);
  assert.equal(s.today.costPartial, true); // deepseek-x 没有价目
  // 归属：只补会话 ID 为空的记录；条件不满足或参数非法不归属
  assert.equal(book.link([b], "sess-bbbbbb", () => false), 0);
  assert.equal(book.link([b], "bad id!"), 0);
  assert.equal(book.link([a], "sess-bbbbbb"), 0);
  assert.equal(book.link([b], "sess-bbbbbb"), 1);
  assert.equal(book.link([b], "sess-cccccc"), 0);
  assert.equal(book.summary({ sessionId: "sess-bbbbbb" }).session.runs, 1);
  assert.equal(book.summary({ sessionId: "sess-zzzzzz" }).session, null);
  assert.equal(book.summary({}).session, null);
  // 超过 8 MB：先按时间丢掉 150 天前的记录（以及解析不了的行），近期记录全部保留
  const pad = "x".repeat(500);
  const oldAt = clock - 200 * 86400000;
  fs.appendFileSync(book.file, `${JSON.stringify({ t: "run", id: "00000000000000aa", at: oldAt, pad })}\n`.repeat(17000) + "not-json\n");
  book.record({ id: book.newRunId(), sessionId: "sess-dddddd", source: "client", mode: "normal", provider: "custom", model: "m", meter: { calls: 1, input: 1, output: 1, thinking: 0, cache: 0, estimated: false }, ms: 1, result: "ok" });
  let lines = fs.readFileSync(book.file, "utf8").split("\n").filter(Boolean);
  assert.equal(lines.length, 5); // 原有 3 条运行 + 1 条归属 + 新记录
  assert.equal(book.summary({ sessionId: "sess-dddddd" }).session.runs, 1);
  assert.equal(book.summary({ sessionId: "sess-aaaaaa" }).session.runs, 2);
  // 近期记录本身就超限：从最新往回只保留约 6 MB，之后的追加不再触发整文件重写
  fs.appendFileSync(book.file, `${JSON.stringify({ t: "run", id: "00000000000000bb", at: clock, pad })}\n`.repeat(17000));
  book.record({ id: book.newRunId(), sessionId: "sess-eeeeee", source: "ide", mode: "normal", provider: "builtin", model: "m", meter: { calls: 1, input: 1, output: 1, thinking: 0, cache: 0, estimated: false }, ms: 1, result: "ok" });
  const size = fs.statSync(book.file).size;
  assert.ok(size <= Usage.MAX_BYTES * 0.75 && size > Usage.MAX_BYTES * 0.7, `size=${size}`);
  lines = fs.readFileSync(book.file, "utf8").split("\n").filter(Boolean);
  assert.equal(JSON.parse(lines.at(-1)).sid, "sess-eeeeee");
});

test("用量账本：按来源拆分（内置计入、第三方单列）、第三方按 models.dev 官方价、回退后以实际来源记账、按天分桶", () => {
  const home = tmpDir("agp-opt-usage-pv-");
  let clock = new Date(2026, 11, 5, 10, 0, 0).getTime();
  const book = Usage.createUsageBook({ home, now: () => clock });
  const meter = (calls, input, output, cache, byModel) => ({ calls, input, output, thinking: 0, cache, estimated: false, byModel });
  // 1) 内置单模型
  book.record({ id: book.newRunId(), sessionId: "sess-pv0001", source: "ide", mode: "deep", provider: "builtin", model: "Gemini 4 Neon (High)",
    meter: meter(2, 1000, 100, 0, { "Gemini 4 Neon (High)": { calls: 2, input: 1000, output: 100, cache: 0, est: false, pv: "builtin" } }), ms: 4000, result: "ok" });
  // 2) 主模型是第三方，但实际全由内置回退完成：按实际来源记为内置
  book.record({ id: book.newRunId(), sessionId: "sess-pv0001", source: "client", mode: "normal", provider: "custom", model: "gpt-x-luna",
    meter: meter(1, 500, 50, 0, { "Gemini 4 Neon (High)": { calls: 1, input: 500, output: 50, cache: 0, est: false, pv: "builtin" } }), ms: 1000, result: "ok" });
  // 3) 混用：第三方 + 内置，各自记账
  book.record({ id: book.newRunId(), sessionId: "sess-pv0001", source: "client", mode: "deep", provider: "custom", model: "gpt-x-luna",
    meter: meter(3, 3000, 300, 1000, {
      "gpt-x-luna": { calls: 2, input: 2000, output: 200, cache: 1000, est: false, pv: "custom" },
      "Gemini 4 Neon (High)": { calls: 1, input: 1000, output: 100, cache: 0, est: false, pv: "builtin" },
    }), ms: 6000, result: "ok" });
  const lines = fs.readFileSync(book.file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines[1].provider, "builtin");
  assert.deepEqual(lines[2].parts.map((p) => p.pv), ["custom", "builtin"]);
  const prices = { "gemini-4-neon": { input: 3, cacheRead: 0.3, output: 15 } };
  const catalogPrice = (m) => (m === "gpt-x-luna" ? { input: 2, output: 8, cacheRead: 0.5, approx: true } : null);
  const s = book.summary({ sessionId: "sess-pv0001", prices, catalogPrice, days: 7 });
  const bp = s.session.byProvider;
  assert.equal(bp.builtin.runs, 2);
  assert.equal(bp.custom.runs, 1);
  assert.equal(bp.builtin.total, 1100 + 550 + 1100);
  assert.equal(bp.custom.total, 3200);
  assert.equal(bp.builtin.cost, Math.round(((2500 * 3 + 250 * 15) / 1e6) * 10000) / 10000);
  assert.equal(bp.custom.cost, Math.round(((2000 * 2 + 1000 * 0.5 + 200 * 8) / 1e6) * 10000) / 10000);
  assert.equal(bp.custom.costCatalog, true);
  assert.equal(bp.custom.costApprox, true);
  assert.equal(bp.builtin.costCatalog, false);
  assert.equal(s.session.cost, Math.round((bp.builtin.cost + bp.custom.cost) * 10000) / 10000);
  assert.equal(s.session.costPartial, false);
  // 按模型分组带来源与价目来源
  const luna = s.session.byModel.find((r) => r.model === "gpt-x-luna");
  assert.equal(luna.pv, "custom");
  assert.equal(luna.costSrc, "catalog");
  // 没有目录价、也不在价目表的第三方模型：费用为 null（不猜），合计标部分计价
  const s2 = book.summary({ sessionId: "sess-pv0001", prices });
  assert.equal(s2.session.byProvider.custom.cost, null);
  assert.equal(s2.session.costPartial, true);
  // 按天分桶：今天一桶；两天后再记一条，出现两桶
  assert.equal(s.daily.length, 1);
  assert.equal(s.daily[0].date, Usage.dayKey(clock));
  clock += 2 * 86400000;
  book.record({ id: book.newRunId(), sessionId: "", source: "ide", mode: "normal", provider: "custom", model: "gpt-x-luna",
    meter: meter(1, 10, 10, 0, { "gpt-x-luna": { calls: 1, input: 10, output: 10, cache: 0, est: false, pv: "custom" } }), ms: 10, result: "error" });
  const d = book.summary({ prices, catalogPrice, days: 7 }).daily;
  assert.deepEqual(d.map((x) => x.date), [Usage.dayKey(clock - 2 * 86400000), Usage.dayKey(clock)]);
  assert.equal(d[1].byProvider.custom.failed, 1);
  assert.equal(d[1].byProvider.builtin.runs, 0);
  // 不请求按天分桶时不返回（会话概览轮询的负载不变）
  assert.equal(book.summary({}).daily, undefined);
  // 旧记录：parts 没有 pv 时按整次运行的来源归属
  assert.deepEqual(Usage.partsOf({ provider: "custom", parts: [{ model: "a", calls: 1 }] }).map((p) => p.pv), ["custom"]);
});

test("模型目录：只取官方条目的价目；v1 旧缓存照常可用但标记到期以补价目", () => {
  const cat = Catalog.extractCatalog({
    openai: { models: { "gpt-x": { cost: { input: 1.25, output: 10, cache_read: 0.125 } } } },
    // 转售条目：指向的官方条目存在时用官方价；指向的官方条目不在目录里时不采用转售价（null）
    ofox: { models: { "gpt-x": { canonical_model_id: "openai/gpt-x", cost: { input: 9, output: 9 } }, "reseller-only": { canonical_model_id: "nowhere/reseller-only", cost: { input: 5, output: 5 } } } },
    acme: { models: { "no-out": { cost: { input: 1 } } } },
  });
  assert.deepEqual(cat.models["gpt-x"].cost, { input: 1.25, output: 10, cacheRead: 0.125 });
  assert.equal(cat.models["reseller-only"].cost, null);
  assert.equal(cat.models["no-out"].cost, null);
  const dir = tmpDir("agp-cat-v1-");
  const file = path.join(dir, "model-catalog.json");
  fs.writeFileSync(file, JSON.stringify({ v: 1, fetchedAt: Date.now(), triedAt: 0, models: { "gpt-x": { id: "openai/gpt-x", reasoning: true, effort: ["low"], toggle: false, budget: null, context: 1, output: 1, official: true } } }));
  const c = Catalog.readCache(file);
  assert.equal(c.fetchedAt, 0); // 到期
  assert.equal(c.models["gpt-x"].effort[0], "low"); // 能力照常可用
  const svc = Catalog.createCatalog({ file, now: () => Date.now() });
  assert.equal(svc.price("gpt-x"), null); // 旧缓存没有价目
  Catalog.writeCache(file, { fetchedAt: 1, triedAt: 1, models: cat.models });
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).v, Catalog.CACHE_VERSION);
  const svc2 = Catalog.createCatalog({ file, now: () => 2 });
  assert.deepEqual(svc2.price("gpt-x-2025-08-07"), { input: 1.25, output: 10, cacheRead: 0.125, approx: false });
});

test("服务记账：来源由宿主决定、done 带运行 ID；连接即失败不记；新对话归属要求会话创建时间晚于运行开始", async () => {
  const root = makeProject();
  const rootUri = new URL(`file:///${root.replace(/\\/g, "/")}`).href;
  const ls = await startFakeLs({ reply: () => "## 目标\n记账", created: { "sess-newconv1": new Date(Date.now() + 60000).toISOString(), "sess-oldconv1": "2020-01-01T00:00:00Z" } });
  try {
    const svc = Core.createOptimizerService({ home: ls.home, source: "client", listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
    svc.saveConfig({ builtin: { modelId: "gemini-4-neon-high" } });
    const events = [];
    const r = await svc.run({ mode: "normal", input: "新对话里优化", sessionId: "", hubPort: ls.port, pageRoots: [rootUri] }, (e) => events.push(e));
    assert.match(r.runId, Usage.RUN_ID_RE);
    assert.equal(events.at(-1).type, "done");
    assert.equal(events.at(-1).runId, r.runId);
    const today = svc.usageSummary({}).today;
    assert.equal(today.runs, 1);
    assert.equal(today.bySource.client.runs, 1);
    assert.equal(today.estimated, true);
    assert.equal(today.recent[0].model, "Gemini 4 Neon (High)");
    // 账本里没有输入与结果正文
    assert.ok(!fs.readFileSync(Usage.usageFile(ls.home), "utf8").includes("新对话里优化"));
    // 旧会话（创建早于运行）不归属；查不到创建时间不归属；新建的会话归属成功
    assert.equal(await svc.linkUsage([r.runId], "sess-oldconv1", { hubPort: ls.port }), 0);
    assert.equal(await svc.linkUsage([r.runId], "sess-unknown1", { hubPort: ls.port }), 0);
    assert.equal(await svc.linkUsage([r.runId], "sess-newconv1", { hubPort: ls.port }), 1);
    assert.equal(svc.usageSummary({ sessionId: "sess-newconv1" }).session.runs, 1);
    // 连接阶段就失败（模型不存在）：没有模型调用，不记
    svc.saveConfig({ builtin: { modelId: "gone-model" } });
    await assert.rejects(svc.run({ mode: "normal", input: "x", sessionId: "", hubPort: ls.port, pageRoots: [rootUri] }, () => {}), (e) => e.code === "modelMissing" && !e.runId);
    assert.equal(svc.usageSummary({}).today.runs, 1);
  } finally { await ls.close(); }
});

test("数据桥：GET /v1/optimizer/usage 带上摘要价目；POST /v1/optimizer/link 透传页面端口；失败事件带运行 ID（格式不对不带）", async () => {
  const seen = {};
  const service = {
    getConfig: () => ({}), saveConfig: () => ({}), listModels: async () => ({}), probe: async () => ({}), test: async () => ({}), testProxy: async () => ({}),
    usageSummary: (q) => { seen.usage = q; return { session: null, today: { runs: 3 } }; },
    linkUsage: async (ids, sid, o) => { seen.link = { ids, sid, o }; return ids.length; },
    run: async (req) => { throw Object.assign(new Error("http"), { code: "http", runId: req.input === "good" ? "0123456789abcdef" : "NOT-HEX" }); },
  };
  const prices = { "gemini-4-neon": { input: 3, cacheRead: 0.15, output: 15 } };
  const { bridge, port, host, ok } = await startOptimizerBridge(service, () => ({ enabled: false, prices }));
  try {
    const u = await rawRequest(port, { path: "/v1/optimizer/usage?id=sess-123456", headers: { host, "x-agp-token": bridge.token } });
    assert.equal(u.status, 200);
    assert.equal(u.json.usage.today.runs, 3);
    assert.deepEqual(seen.usage, { sessionId: "sess-123456", prices });
    assert.equal((await rawRequest(port, { path: "/v1/optimizer/usage", headers: { host } })).status, 401);
    const l = await rawRequest(port, { method: "POST", path: "/v1/optimizer/link", headers: ok, body: { ids: ["0123456789abcdef", 5], sessionId: "sess-123456", hubPort: 4321 } });
    assert.equal(l.json.linked, 1);
    assert.deepEqual(seen.link, { ids: ["0123456789abcdef"], sid: "sess-123456", o: { hubPort: 4321 } });
    const lines = [];
    await rawRequest(port, { method: "POST", path: "/v1/optimizer/run", headers: ok, body: { input: "good" }, onLine: (x) => lines.push(x) });
    assert.equal(lines.at(-1).runId, "0123456789abcdef");
    const lines2 = [];
    await rawRequest(port, { method: "POST", path: "/v1/optimizer/run", headers: ok, body: { input: "bad" }, onLine: (x) => lines2.push(x) });
    assert.equal(lines2.at(-1).runId, undefined);
  } finally { bridge.dispose(); }
});

test("页面与配置一致：动画风格清单与配置枚举相同；会话概览的语义优化词条三语齐全", () => {
  const page = fs.readFileSync(path.join(__dirname, "..", "media", "prompt-optimizer-page.js"), "utf8");
  const m = /const ANIM_LIST = Object\.freeze\(\[([^\]]+)\]\)/.exec(page);
  assert.ok(m);
  const list = m[1].split(",").map((x) => x.trim().replace(/"/g, ""));
  assert.deepEqual(list, Core.ENUMS.animation.filter((x) => x !== "auto" && x !== "random"));
  // 每套风格都在注册表里，设置下拉框里也都有
  for (const a of list) {
    assert.ok(new RegExp(`\\n    ${a}: \\{`).test(page), `ANIMS.${a}`);
    assert.ok(page.includes(`["${a}", T(`), `animOpts.${a}`);
  }
  const SummaryCore = require("../../shared/summary-core.js");
  for (const k of ["optTitle", "optTitleToday", "optNotCounted", "optRuns", "optModes", "optFails", "optTokens", "optCalls", "optTime", "optBySource", "optClient", "optSrcVal", "optRecent", "optDeep", "optNormal", "optCancelled", "optEstNote"]) {
    for (const lang of ["zh", "en", "ru"]) assert.notEqual(SummaryCore.t(lang, k), k, `${lang}.${k}`);
  }
  // 口径 A（内置计入、第三方单列）、吐字速度明细与客户端页脚按钮的新词条：三语齐全
  for (const k of ["optBuiltin", "optCustom", "optBuiltinShort", "optCustomShort", "optCounted", "optSeparate", "optTagCustom", "optRunsShort", "optSumLine", "optNone", "optInTotal", "optSrcLine", "optCountedNote", "optCatalogNote", "optCatalogHint", "todayAvg", "openMonitorHint",
    "speedOpen", "speedTitle", "speedAvg", "speedMedian", "speedMax", "speedMin", "speedTtftAvg", "speedGenTotal", "speedCol", "speedDur", "speedOut", "speedBack", "speedEmpty", "speedNote"]) {
    for (const lang of ["zh", "en", "ru"]) assert.notEqual(SummaryCore.t(lang, k), k, `${lang}.${k}`);
  }
  const summary = fs.readFileSync(path.join(__dirname, "..", "media", "summary-page.js"), "utf8");
  assert.ok(summary.includes('"/v1/optimizer/usage?id="'));
});

test("口径 A：mergeOptBuiltin 只并入内置语义优化（Token、构成、费用），请求数不变；缺价标部分计价；无内置用量原样返回", () => {
  const SummaryCore = require("../../shared/summary-core.js");
  const base = { reqs: 3, totals: { input: 100, cache: 200, output: 50, thinking: 5, total: 350 }, cost: 1.25, costPartial: false, byModel: [] };
  const sub = { runs: 2, calls: 4, input: 10, cache: 0, output: 5, total: 15, cost: 0.05, costPartial: false };
  const m = SummaryCore.mergeOptBuiltin(base, sub);
  assert.deepEqual(m.totals, { input: 110, cache: 200, output: 55, thinking: 5, total: 365 });
  assert.equal(m.cost, 1.3);
  assert.equal(m.reqs, 3);
  assert.deepEqual(m.optBuiltin, { runs: 2, calls: 4, total: 15, cost: 0.05 });
  assert.equal(base.totals.total, 350); // 不改入参
  // 内置部分没有价目：合计费用只含聊天部分，并标部分计价
  const noPrice = SummaryCore.mergeOptBuiltin(base, { ...sub, cost: null });
  assert.equal(noPrice.cost, 1.25);
  assert.equal(noPrice.costPartial, true);
  // 聊天部分无价目、内置有价：费用取内置部分并标部分计价
  assert.deepEqual([SummaryCore.mergeOptBuiltin({ ...base, cost: null }, sub).cost, SummaryCore.mergeOptBuiltin({ ...base, cost: null }, sub).costPartial], [0.05, true]);
  // 没有内置用量 / 旧版数据桥没有小计：原样返回同一对象
  assert.equal(SummaryCore.mergeOptBuiltin(base, null), base);
  assert.equal(SummaryCore.mergeOptBuiltin(base, { total: 0 }), base);
  assert.equal(SummaryCore.mergeOptBuiltin(null, sub), null);
});

// ============================================================
// 优化历史（optimizer-history.js / 服务记录 / 数据桥路由 / 页面词条）
// ============================================================

const History = require("../../shared/optimizer-history.js");

/** 16 位十六进制运行 ID @param {number} n */
const rid = (n) => n.toString(16).padStart(16, "0");
/** 测试用记录：pad 控制单条大小 */
const histRec = (n, at, extra = {}) => ({ v: 1, id: rid(n), at, source: "ide", mode: "deep", input: `输入 ${n}`, model: "m", result: "ok", usage: { calls: 2, input: 10, output: 5, cache: 1, estimated: false },
  steps: [{ step: "search", round: 1, info: { hits: [{ file: "a.js", line: 3, keyword: "k", snippet: "x" }] } }], calls: [{ purpose: "final", system: "S", prompt: "P", response: "R".repeat(200) }], ...extra });

test("优化历史：追加为标准 JSON 数组（每条一行）、坏尾容错、按大小切分序号、按日期清理、关闭后不写", () => {
  const dir = tmpDir("agp-opt-hist-");
  const f = path.join(dir, "20261203_01.json");
  History.appendLine(f, JSON.stringify({ id: rid(1) }));
  History.appendLine(f, JSON.stringify({ id: rid(2) }));
  History.appendLine(f, JSON.stringify({ id: rid(3) }));
  const text = fs.readFileSync(f, "utf8");
  assert.deepEqual(JSON.parse(text).map((r) => r.id), [rid(1), rid(2), rid(3)]);
  assert.equal(text.split("\n").filter((l) => l.startsWith("{")).length, 3);
  // 写入中断留下的坏尾：继续追加后按行容错读出完整的几条
  const bad = path.join(dir, "20261203_02.json");
  fs.writeFileSync(bad, `[\n${JSON.stringify({ id: rid(4) })},\n{"id":"${rid(5)}","at":"x`);
  History.appendLine(bad, JSON.stringify({ id: rid(6) }));
  assert.deepEqual(History.scanFile(bad).map((x) => x.rec.id), [rid(4), rid(6)]);

  // 服务写入：单文件超过上限开下一个序号；保留 7 天（今天算第 1 天）
  const own = tmpDir("agp-opt-hist-own-");
  const now = new Date(2026, 11, 3, 10, 0, 0).getTime();
  fs.mkdirSync(path.join(own, "x"), { recursive: true });
  const logsDir = path.join(own, "x");
  const hd = History.historyDir(logsDir);
  fs.mkdirSync(hd, { recursive: true });
  fs.writeFileSync(path.join(hd, "20261126_01.json"), "[\n]\n");
  fs.writeFileSync(path.join(hd, "20261127_01.json"), "[\n]\n");
  fs.writeFileSync(path.join(hd, "notes.txt"), "keep");
  let enabled = true;
  const h = History.createHistory({ source: "ide", ownDirs: () => [hd], keepDays: () => 7, enabled: () => enabled, now: () => now, maxFileBytes: 900 });
  const one = JSON.stringify(histRec(1, "2026-12-03T02:00:00.000Z")).length;
  assert.ok(one > 300 && one < 800, `单条大小 ${one}`);
  assert.equal(h.record(histRec(1, "2026-12-03T02:00:00.000Z")), "20261203_01.json");
  assert.equal(h.record(histRec(2, "2026-12-03T02:01:00.000Z")), "20261203_02.json");
  assert.equal(h.record(histRec(3, "2026-12-03T02:02:00.000Z")), "20261203_03.json");
  const names = fs.readdirSync(hd).sort();
  assert.deepEqual(names, ["20261127_01.json", "20261203_01.json", "20261203_02.json", "20261203_03.json", "notes.txt"]);
  // 锁文件用完即删
  assert.ok(!fs.existsSync(path.join(hd, ".lock")));
  // 关闭记录 / ID 不合法：不写
  enabled = false;
  assert.equal(h.record(histRec(4, "2026-12-03T02:03:00.000Z")), "");
  enabled = true;
  assert.equal(h.record({ ...histRec(5, "x"), id: "../../evil" }), "");
  assert.equal(fs.readdirSync(hd).length, 5);
  // 残留的锁（超过 15 秒）会被清掉，不会卡住写入
  fs.writeFileSync(path.join(hd, ".lock"), "");
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(hd, ".lock"), old, old);
  assert.equal(h.record(histRec(6, "2026-12-03T02:04:00.000Z")), "20261203_04.json");
});

test("优化历史：两端合并、按天分页（单页上限，至少一个文件）、列表只给摘要、按字节位置取详情、引用只认登记目录", () => {
  const ideDir = tmpDir("agp-opt-hist-ide-");
  const cliDir = tmpDir("agp-opt-hist-cli-");
  const now = new Date(2026, 11, 3, 10, 0, 0).getTime();
  const ide = History.createHistory({ source: "ide", ownDirs: () => [ideDir], peerDirs: () => [cliDir], now: () => now, maxFileBytes: 900, pageBytes: 500 });
  const cli = History.createHistory({ source: "client", ownDirs: () => [cliDir], peerDirs: () => [ideDir], now: () => now });
  ide.record(histRec(1, "2026-12-03T01:00:00.000Z"));
  ide.record(histRec(2, "2026-12-03T03:00:00.000Z"));
  cli.record(histRec(3, "2026-12-03T02:00:00.000Z", { source: "client" }));
  // 前一天的一条
  const ideY = History.createHistory({ source: "ide", ownDirs: () => [ideDir], now: () => now - 86400000 });
  ideY.record(histRec(9, "2026-12-02T09:00:00.000Z"));

  const d = ide.days();
  assert.equal(d.own, "ide");
  assert.deepEqual(d.days.map((x) => x.date), ["20261203", "20261202"]);
  // 同一天：新序号在前，同序号本端在前
  assert.deepEqual(d.days[0].files.map((f) => f.ref), ["ide0:20261203_02.json", "ide0:20261203_01.json", "client0:20261203_01.json"]);
  assert.ok(d.days[0].bytes > 0);

  // 单页上限 500 字节：每个文件约 470 字节，所以一页一个文件（至少一个）
  const p1 = ide.page("20261203", 0);
  assert.equal(p1.files.length, 1);
  assert.equal(p1.next, 1);
  assert.equal(p1.total, 3);
  assert.equal(p1.items[0].id, rid(2));
  // 摘要不含大字段与内部字节位置
  for (const k of ["calls", "steps", "output", "offset", "length"]) assert.ok(!(k in p1.items[0]), k);
  assert.equal(p1.items[0].usage.calls, 2);
  const p2 = ide.page("20261203", 1);
  const p3 = ide.page("20261203", 2);
  assert.equal(p3.next, null);
  assert.equal(p3.items[0].source, "client");
  assert.deepEqual([p2.items[0].id, p3.items[0].id], [rid(1), rid(3)]);
  // 单页上限足够大时合并成一页并按时间倒序
  const big = History.createHistory({ source: "ide", ownDirs: () => [ideDir], peerDirs: () => [cliDir], now: () => now });
  assert.deepEqual(big.page("20261203", 0).items.map((x) => x.id), [rid(2), rid(3), rid(1)]);

  // 详情：完整记录（含模型调用与检索命中）；文件追加后缓存失效仍能取到
  const full = ide.item("client0:20261203_01.json", rid(3));
  assert.equal(full.calls[0].response.length, 200);
  assert.equal(full.steps[0].info.hits[0].file, "a.js");
  cli.record(histRec(4, "2026-12-03T04:00:00.000Z", { source: "client" }));
  assert.equal(ide.item("client0:20261203_01.json", rid(3)).id, rid(3));
  // 引用只认 “来源+序号:文件名”，越界、路径穿越、ID 不合法都返回 null
  assert.equal(ide.item("client5:20261203_01.json", rid(3)), null);
  assert.equal(ide.item("ide0:../../x.json", rid(3)), null);
  assert.equal(ide.item("ide0:20261203_01.json", "zz"), null);
  assert.deepEqual(ide.page("../etc", 0), { items: [], files: [], next: null, total: 0 });
  assert.equal(ide.dirOf("client0:20261203_01.json"), path.resolve(cliDir));
  assert.equal(ide.dirOf(""), path.resolve(ideDir));
  // 两端退到同一个目录时只算本端，不会重复列出
  const same = History.createHistory({ source: "ide", ownDirs: () => [ideDir], peerDirs: () => [ideDir], now: () => now });
  assert.equal(same.days().days[0].files.filter((f) => f.source === "client").length, 0);
});

test("服务历史：完整记录深层流程（步骤耗时、关键字、每轮命中与判断、每次调用的提示词与回复、用量）；取消也记；关闭后不记；配置白名单", async () => {
  const root = makeProject();
  const rootUri = new URL(`file:///${root.replace(/\\/g, "/")}`).href;
  let judged = 0;
  // 内置接口只收一个 prompt：同一会话的多轮往来被序列化进去，按最后一条用户消息的「本轮任务」区分步骤
  const lastTurn = (/** @type {string} */ p) => { const i = p.lastIndexOf('<turn role="user"'); return i >= 0 ? p.slice(i) : p; };
  const ls = await startFakeLs({ reply: (j) => {
    const t = lastTurn(j.prompt);
    if (t.includes("本轮任务：提取检索关键字")) return '{"keywords":["user_name"]}';
    if (t.includes("本轮任务：判断是否已理解需求")) return ++judged === 1 ? '{"sufficient":false,"understanding":"还不够","keywords":["Session Summary"]}' : '{"sufficient":true,"understanding":"够了"}';
    return "## 目标\n历史";
  } });
  try {
    const own = tmpDir("agp-opt-hist-svc-");
    const opened = [];
    const svc = Core.createOptimizerService({ home: ls.home, source: "ide", historyDirs: { own: () => [own] }, openPath: (d) => { opened.push(d); },
      listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
    svc.saveConfig({ builtin: { modelId: "gemini-4-neon-high" } });
    const r = await svc.run({ mode: "deep", input: "改用户名显示", sessionId: "", hubPort: ls.port, pageRoots: [rootUri] }, () => {});
    const days = svc.historyDays();
    assert.equal(days.days.length, 1);
    const page = svc.historyPage(days.days[0].date, 0);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].id, r.runId);
    const rec = svc.historyItem(page.items[0].ref, r.runId);
    assert.equal(rec.source, "ide");
    assert.equal(rec.mode, "deep");
    assert.equal(rec.result, "ok");
    assert.equal(rec.output, "## 目标\n历史");
    assert.equal(rec.model, "Gemini 4 Neon (High)");
    assert.deepEqual(rec.steps.map((s) => s.step), ["project", "connect", "tree", "keywords", "search", "search", "thinking"]);
    assert.ok(rec.steps.every((s) => Number.isFinite(s.ms) && s.ms >= 0));
    assert.deepEqual(rec.steps[3].info.keywords, ["user_name"]);
    const s1 = rec.steps[4];
    assert.equal(s1.round, 1);
    assert.ok(s1.info.hits.length >= 1 && s1.info.hits.some((x) => x.file === "src/userService.js" && x.line > 0 && x.snippet.includes("user_name")));
    assert.deepEqual(s1.info.judge, { parsed: true, sufficient: false, stop: "", confidence: null, coverage: { goal: "", scope: "", constraints: "", acceptance: "" }, gaps: [], understanding: "还不够", keywords: ["Session Summary"] });
    assert.equal(rec.steps[5].info.judge.sufficient, true);
    assert.equal(rec.steps[5].info.judge.stop, "confident");
    assert.deepEqual(rec.calls.map((c) => c.purpose), ["keywords", "judge", "judge", "final"]);
    assert.ok(rec.calls.every((c) => c.system && c.prompt && typeof c.response === "string" && c.usage && c.usage.input > 0 && c.usage.output > 0));
    // 第 8 条：全部调用属于同一逻辑会话，轮次递增；历史记下会话 ID 与停止原因；按模型分开计量
    assert.ok(rec.calls.every((c) => c.conv === rec.conv.id && c.model === "Gemini 4 Neon (High)"));
    assert.deepEqual(rec.calls.map((c) => c.turn), [1, 2, 3, 4]);
    assert.equal(rec.conv.stop, "confident");
    assert.equal(rec.usage.byModel["Gemini 4 Neon (High)"].calls, 4);
    assert.equal(rec.calls[3].response, "## 目标\n历史");
    assert.equal(rec.usage.calls, 4);
    assert.equal(rec.usage.estimated, true);
    assert.equal(rec.rounds, 2);
    // 文件本身是可直接解析的 JSON 数组
    const file = path.join(own, page.items[0].ref.split(":")[1]);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 1);

    // 取消：到第一轮检索时中止，结果记为 cancelled
    const ac = new AbortController();
    await assert.rejects(svc.run({ mode: "deep", input: "取消这次", sessionId: "", hubPort: ls.port, pageRoots: [rootUri] }, (e) => { if (e.type === "step" && e.step === "search") ac.abort(); }, ac.signal), (e) => e.code === "cancelled");
    const items = svc.historyPage(days.days[0].date, 0).items;
    assert.equal(items.length, 2);
    const c = items.find((x) => x.input === "取消这次");
    assert.equal(c.result, "cancelled");
    assert.equal(c.code, "cancelled");

    // 关闭记录后不再写
    svc.saveConfig({ history: { enabled: false } });
    await svc.run({ mode: "normal", input: "不记", sessionId: "", hubPort: ls.port, pageRoots: [rootUri] }, () => {});
    assert.equal(svc.historyPage(days.days[0].date, 0).items.length, 2);
    // 配置白名单：只认 enabled（布尔）与 keepDays（1–30 的整数）
    for (const bad of [{ keepDays: 0 }, { keepDays: 31 }, { keepDays: 1.5 }, { enabled: "yes" }, { path: "C:\\x" }]) {
      assert.throws(() => svc.saveConfig({ history: bad }), (e) => e.code === "badConfig", JSON.stringify(bad));
    }
    assert.deepEqual(svc.saveConfig({ history: { enabled: true, keepDays: 14 } }).history, { enabled: true, keepDays: 14 });
    // 打开目录：不传引用打开本端写入目录，传引用打开该文件所在目录
    assert.deepEqual(await svc.historyOpen(""), { dir: path.resolve(own) });
    await svc.historyOpen(page.items[0].ref);
    assert.deepEqual(opened, [path.resolve(own), path.resolve(own)]);
  } finally { await ls.close(); }
});

test("数据桥：历史接口 GET 只读（无需 Origin）、详情找不到返回 422 notFound；打开目录必须 POST + Origin", async () => {
  const seen = {};
  const service = {
    getConfig: () => ({}), saveConfig: () => ({}), listModels: async () => ({}), probe: async () => ({}), test: async () => ({}), testProxy: async () => ({}), run: async () => ({}),
    historyDays: () => ({ days: [{ date: "20261203", bytes: 10, files: [] }], own: "ide" }),
    historyPage: (date, cursor) => { seen.page = [date, cursor]; return { items: [], files: [], next: null, total: 0 }; },
    historyItem: (ref, id) => (id === rid(1) ? { id, ref } : null),
    historyOpen: async (ref) => { seen.open = ref; return { dir: "D" }; },
  };
  const { bridge, port, host, ok } = await startOptimizerBridge(service);
  try {
    const get = (p) => rawRequest(port, { path: p, headers: { host, "x-agp-token": bridge.token } });
    const days = await get("/v1/optimizer/history/days");
    assert.equal(days.status, 200);
    assert.equal(days.json.days[0].date, "20261203");
    assert.equal((await get("/v1/optimizer/history/page?date=20261203&cursor=2")).status, 200);
    assert.deepEqual(seen.page, ["20261203", 2]);
    const item = await get(`/v1/optimizer/history/item?ref=${encodeURIComponent("ide0:20261203_01.json")}&id=${rid(1)}`);
    assert.deepEqual(item.json.item, { id: rid(1), ref: "ide0:20261203_01.json" });
    const miss = await get(`/v1/optimizer/history/item?ref=x&id=${rid(2)}`);
    assert.equal(miss.status, 422);
    assert.equal(miss.json.error.code, "notFound");
    assert.equal((await get("/v1/optimizer/history/nope")).status, 404);
    assert.equal((await rawRequest(port, { path: "/v1/optimizer/history/days", headers: { host } })).status, 401);
    // 打开目录是写操作：没有 Origin 拒绝；带 Origin 的 POST 透传引用
    assert.equal((await rawRequest(port, { method: "POST", path: "/v1/optimizer/history/open", headers: { host, "x-agp-token": bridge.token, "content-type": "application/json" }, body: { ref: "a" } })).status, 403);
    const op = await rawRequest(port, { method: "POST", path: "/v1/optimizer/history/open", headers: ok, body: { ref: "ide0:20261203_01.json" } });
    assert.equal(op.status, 200);
    assert.equal(seen.open, "ide0:20261203_01.json");
  } finally { bridge.dispose(); }
});

test("页面词条：设置与历史页用到的文案键在中 / 英 / 俄三语里都有", () => {
  const page = fs.readFileSync(path.join(__dirname, "..", "media", "prompt-optimizer-page.js"), "utf8");
  const a = page.indexOf("const STR = {");
  const b = page.indexOf("const lang = (");
  const STR = new Function(`return (${page.slice(a + "const STR = ".length, b).trim().replace(/;$/, "")});`)();
  const used = new Set();
  for (const m of page.matchAll(/\bT\(\s*"([^"]+)"/g)) used.add(m[1]);
  // 三元写法里的键
  for (const m of page.matchAll(/\bT\(([^()]*\?[^()]*)\)/g)) for (const k of m[1].matchAll(/"([A-Za-z][\w.]*)"/g)) if (k[1] in STR.zh) used.add(k[1]);
  assert.ok(used.size > 100, `键数 ${used.size}`);
  for (const lang of ["zh", "en", "ru"]) {
    const miss = [...used].filter((k) => !(k in STR[lang]));
    assert.deepEqual(miss, [], lang);
  }
  // 历史页用到的错误码有文案
  for (const code of ["notFound", "noHistoryDir", "unsupported"]) for (const lang of ["zh", "en", "ru"]) assert.ok(STR[lang][`err.${code}`], `${lang}.err.${code}`);
});

// ============================================================
// 语义优化升级（2026-12-03）：思考参数 / 多轮会话 / 流式 / 降级回退 / models.dev 目录 / 写入回报 / 礼物 / 按模型记账
// ============================================================

test("思考参数（第 2 条）：按 models.dev 能力规划（默认以 high 为主、关闭、具体档位、未收录不发），并按协议编码", () => {
  const ds = { reasoning: true, effort: ["low", "high", "max"], toggle: true, budget: null };
  assert.deepEqual(Llm.planReasoning("", ds), { type: "effort", value: "high" });
  assert.deepEqual(Llm.planReasoning("off", ds), { type: "toggle", on: false });
  assert.deepEqual(Llm.planReasoning("max", ds), { type: "effort", value: "max" });
  // 目录没有这一档：不发（严格接口遇到不认识的值会 400）
  assert.equal(Llm.planReasoning("medium", ds), null);
  assert.deepEqual(Llm.planReasoning("off", { reasoning: true, effort: ["none", "low", "medium", "high"], toggle: false }), { type: "effort", value: "none" });
  assert.deepEqual(Llm.planReasoning("", { reasoning: true, effort: ["low", "medium"], toggle: false }), { type: "effort", value: "medium" });
  assert.deepEqual(Llm.planReasoning("", { reasoning: true, effort: [], toggle: true, budget: { min: 1024, max: 63999 } }), { type: "toggle", on: true });
  assert.deepEqual(Llm.planReasoning("", { reasoning: true, effort: [], toggle: false, budget: { min: 1024, max: 4000 } }), { type: "budget", value: 4000 });
  assert.equal(Llm.planReasoning("", null), null);
  assert.equal(Llm.planReasoning("high", { reasoning: false, effort: ["high"] }), null);
  // 编码：chat 发 thinking / reasoning_effort；anthropic 只发预算型（并放大 max_tokens）；responses 发 reasoning.effort
  assert.deepEqual(Llm.reasoningBody("chat", { type: "toggle", on: false }), { thinking: { type: "disabled" } });
  assert.deepEqual(Llm.reasoningBody("chat", { type: "effort", value: "high" }), { reasoning_effort: "high" });
  assert.deepEqual(Llm.reasoningBody("anthropic", { type: "effort", value: "high" }), {});
  assert.deepEqual(Llm.reasoningBody("responses", { type: "effort", value: "low" }), { reasoning: { effort: "low" } });
  const ab = Llm.ADAPTERS.anthropic.body({ model: "m", system: "", prompt: "p", reasoning: { type: "budget", value: 8192 } });
  assert.equal(ab.max_tokens, 8192 + 8192);
  assert.deepEqual(ab.thinking, { type: "enabled", budget_tokens: 8192 });
  // 没有思考参数时请求体与旧版一致
  assert.deepEqual(Llm.ADAPTERS.chat.body({ model: "m", system: "S", prompt: "p" }), { model: "m", messages: [{ role: "system", content: "S" }, { role: "user", content: "p" }], stream: false });
});

test("多轮会话（第 8 条）：三种协议的请求体带完整消息链；内置接口序列化为单个 prompt（单条时与旧版一致）", () => {
  const msgs = [{ role: "user", content: "u1" }, { role: "assistant", content: "a1" }, { role: "user", content: "u2" }];
  assert.deepEqual(Llm.ADAPTERS.chat.body({ model: "m", system: "S", messages: msgs, stream: true }).messages, [{ role: "system", content: "S" }, ...msgs]);
  assert.equal(Llm.ADAPTERS.chat.body({ model: "m", system: "", messages: msgs, stream: true }).stream_options.include_usage, true);
  assert.deepEqual(Llm.ADAPTERS.anthropic.body({ model: "m", system: "S", messages: msgs }).messages, msgs);
  assert.deepEqual(Llm.ADAPTERS.responses.body({ model: "m", system: "S", messages: msgs }).input, msgs);
  assert.equal(Llm.ADAPTERS.responses.body({ model: "m", system: "S", prompt: "p" }).input, "p");
  assert.equal(Llm.serializeConversation("S", [{ role: "user", content: "only" }]), "S\n\nonly");
  const s = Llm.serializeConversation("S", msgs);
  const i1 = s.indexOf('<turn role="user" n="1">\nu1');
  const i2 = s.indexOf('<turn role="assistant" n="1">\na1');
  const i3 = s.indexOf('<turn role="user" n="2">\nu2');
  assert.ok(s.startsWith("S\n\n") && i1 > 0 && i1 < i2 && i2 < i3, s);
});

test("SSE（第 6 条）：三种协议的正文 / 思考增量与用量；分块边界切开多字节字符也能正确拼接", () => {
  const feed = (/** @type {string} */ proto, /** @type {string} */ text) => {
    const ticks = [];
    const r = Llm.createSseReader(proto, (s) => ticks.push({ ...s }));
    const buf = Buffer.from(text, "utf8");
    for (let i = 0; i < buf.length; i += 7) r.push(buf.subarray(i, i + 7));
    return { out: r.finish(text), ticks };
  };
  const chat = feed("chat", ['data: {"choices":[{"delta":{"reasoning_content":"想一想"}}]}', 'data: {"choices":[{"delta":{"content":"你好"}}]}',
    'data: {"choices":[{"delta":{"content":"世界"}}],"usage":{"prompt_tokens":10,"completion_tokens":5,"completion_tokens_details":{"reasoning_tokens":3}}}', "data: [DONE]", ""].join("\n\n"));
  assert.equal(chat.out.text, "你好世界");
  assert.equal(chat.out.think, "想一想");
  assert.equal(chat.out.thinking, true);
  assert.deepEqual(chat.out.usage, { input: 10, output: 5, thinking: 3, cache: 0 });
  assert.ok(chat.ticks.length >= 3 && chat.ticks[chat.ticks.length - 1].text === "你好世界");
  const an = feed("anthropic", [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":4,"output_tokens":1}}}',
    'event: content_block_start\ndata: {"type":"content_block_start","content_block":{"type":"thinking"}}',
    'data: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"嗯"}}',
    'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"OK"}}',
    'data: {"type":"message_delta","usage":{"output_tokens":9}}', ""].join("\n\n"));
  assert.equal(an.out.text, "OK");
  assert.equal(an.out.think, "嗯");
  assert.deepEqual(an.out.usage, { input: 20, output: 9, thinking: 0, cache: 4 });
  const rs = feed("responses", ['data: {"type":"response.reasoning_summary_text.delta","delta":"思"}', 'data: {"type":"response.output_text.delta","delta":"答"}',
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":7,"output_tokens":2}}}', ""].join("\n\n"));
  assert.equal(rs.out.text, "答");
  assert.equal(rs.out.think, "思");
  assert.deepEqual(rs.out.usage, { input: 7, output: 2, thinking: 0, cache: 0 });
});

/** 流式假接口：body.stream 为真时按 SSE 分块推送（块间隔 30 ms），否则回普通 JSON；reject 时对流式 / 思考参数回 400 */
function startSseServer(opts = {}) {
  return new Promise((resolve) => {
    const calls = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        const json = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        calls.push(json);
        if (opts.reject && (json.stream || json.reasoning_effort || json.thinking)) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "unknown parameter" } }));
          return;
        }
        if (!json.stream) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "plain" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
          return;
        }
        res.writeHead(200, { "content-type": "text/event-stream" });
        for (const p of ['{"choices":[{"delta":{"reasoning_content":"aaaa"}}]}', '{"choices":[{"delta":{"reasoning_content":"bbbb"}}]}', '{"choices":[{"delta":{"content":"结果"}}],"usage":{"prompt_tokens":4,"completion_tokens":2}}']) {
          res.write(`data: ${p}\n\n`);
          await new Promise((r) => setTimeout(r, 30));
        }
        // opts.tail：正文之后追加的事件（结束原因 / 错误事件）
        for (const p of opts.tail || []) res.write(`data: ${p}\n\n`);
        res.end("data: [DONE]\n\n");
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, calls, close: () => new Promise((r) => server.close(r)) }));
  });
}

test("流式生成（第 6 条）：httpClient 逐块回调，生成过程中就能拿到思考字数；接口拒绝流式 / 思考参数（400）时去掉后重试一次", async () => {
  const srv = await startSseServer();
  try {
    const ticks = [];
    const r = await Llm.customGenerate({ protocol: "chat", root: `http://127.0.0.1:${srv.port}/v1` }, /** @type {any} */ ({ apiKey: "k" }),
      { model: "m", system: "", messages: [{ role: "user", content: "hi" }], reasoning: { type: "effort", value: "high" } }, deps(), { timeoutMs: 5000, onDelta: (s) => ticks.push(s.think.length) });
    assert.equal(r.text, "结果");
    assert.deepEqual(r.usage, { input: 4, output: 2, thinking: 0, cache: 0 });
    assert.ok(ticks.includes(4) && ticks.includes(8), JSON.stringify(ticks));
    assert.equal(srv.calls[0].stream, true);
    assert.equal(srv.calls[0].reasoning_effort, "high");
  } finally { await srv.close(); }
  const strict = await startSseServer({ reject: true });
  try {
    const r = await Llm.customGenerate({ protocol: "chat", root: `http://127.0.0.1:${strict.port}/v1` }, /** @type {any} */ ({ apiKey: "k" }),
      { model: "m", system: "", prompt: "hi", reasoning: { type: "toggle", on: false } }, deps(), { timeoutMs: 5000, onDelta: () => {} });
    assert.equal(r.text, "plain");
    assert.equal(strict.calls.length, 2);
    assert.equal(strict.calls[1].stream, false);
    assert.equal(strict.calls[1].thinking, undefined);
  } finally { await strict.close(); }
});

test("输出被截断或流里带错误事件：不当成功（truncated / http）；试探与测试连接（不开 strict）不受截断影响", async () => {
  const trunc = await startSseServer({ tail: ['{"choices":[{"delta":{},"finish_reason":"length"}]}'] });
  const boom = await startSseServer({ tail: ['{"error":{"message":"upstream boom"}}'] });
  const fine = await startSseServer({ tail: ['{"choices":[{"delta":{},"finish_reason":"stop"}]}'] });
  const gen = (srv, strict) => Llm.customGenerate({ protocol: "chat", root: `http://127.0.0.1:${srv.port}/v1` }, /** @type {any} */ ({ apiKey: "k" }),
    { model: "m", system: "", prompt: "hi" }, deps(), { timeoutMs: 5000, onDelta: () => {}, strict });
  try {
    await assert.rejects(gen(trunc, true), (e) => e.code === "truncated");
    assert.equal((await gen(trunc, false)).text, "结果");
    await assert.rejects(gen(boom, false), (e) => e.code === "http" && /upstream boom/.test(String(e.detail || e.message)));
    assert.equal((await gen(fine, true)).text, "结果");
  } finally { await trunc.close(); await boom.close(); await fine.close(); }
});

test("自定义接口：/models 确认 30 分钟内同一配置只做一次；本次运行降级过后不再发流式与思考参数", async () => {
  const seen = { models: 0, posts: [] };
  const srv = await startServer((req, json) => {
    if (String(req.url).endsWith("/models")) { seen.models += 1; return { status: 200, json: { data: [{ id: "m1" }] } }; }
    seen.posts.push(json);
    if (json && json.stream) return { status: 400, json: { error: { message: "unknown parameter: stream" } } };
    return { status: 200, json: { choices: [{ message: { content: "plain" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } } };
  });
  const url = `http://127.0.0.1:${srv.port}/v1`;
  try {
    const c = Core.sanitizeConfig({ source: "custom", custom: { url, apiKey: "k", protocol: "chat", model: "m1" } });
    c.custom.resolved = { fp: Llm.customFingerprint(c.custom), protocol: "chat", root: url, latencyMs: 1, thinking: false, at: 1 };
    const a = Llm.createProvider(c, { request });
    await a.connect();
    await Llm.createProvider(c, { request }).connect();
    assert.equal(seen.models, 1, "第二次连接命中 30 分钟缓存");
    assert.equal(await a.chat("S", [{ role: "user", content: "x" }], { onDelta: () => {} }), "plain");
    assert.equal(await a.chat("S", [{ role: "user", content: "y" }], { onDelta: () => {} }), "plain");
    assert.equal(seen.posts.length, 3, "第一次 400 后重试；之后直接发普通请求");
    assert.equal(seen.posts[2].stream, false);
  } finally { await srv.close(); }
});

test("降级回退（第 1 条）：主模型连不上时依次改用；调用失败时换下一个模型重做这次调用；取消不回退；按实际模型计量", async () => {
  const srv = await startServer((req, json) => {
    if (String(req.url).endsWith("/models")) return { status: 200, json: { data: [{ id: "good" }, { id: "bad" }] } };
    if (json && json.model === "bad") return { status: 500, json: { error: { message: "boom" } } };
    return { status: 200, json: { choices: [{ message: { content: `ok:${json.model}` } }], usage: { prompt_tokens: 5, completion_tokens: 2 } } };
  });
  const url = `http://127.0.0.1:${srv.port}/v1`;
  try {
    // 连接阶段：内置（找不到语言服务器）→ 自定义 bad（试探 500）→ 自定义 good
    const c1 = Core.sanitizeConfig({ source: "builtin", builtin: { modelId: "gemini-4-neon-high" }, custom: { url, apiKey: "k", protocol: "chat", model: "bad" },
      fallback: [{ source: "custom", model: "bad" }, { source: "custom", model: "good" }] });
    const sw1 = [];
    const pv1 = Llm.createChainProvider(c1, { home: tmpDir("agp-chain-"), request, listHubs: () => [], onSwitch: (s) => sw1.push(s) });
    assert.equal((await pv1.connect()).label, "good");
    assert.deepEqual(sw1.map((s) => [s.from, s.to, s.code]), [["bad", "good", "http"]]);
    // 调用阶段：主模型能连上（已缓存协议）但生成时 500 → 换下一个重做这次调用，之后都用新模型
    const c2 = Core.sanitizeConfig({ source: "custom", custom: { url, apiKey: "k", protocol: "chat", model: "bad" }, fallback: [{ source: "custom", model: "good" }] });
    c2.custom.resolved = { fp: Llm.customFingerprint(c2.custom), protocol: "chat", root: url, latencyMs: 1, thinking: false, at: 1 };
    const sw2 = [];
    const pv2 = Llm.createChainProvider(c2, { request, onSwitch: (s) => sw2.push(s) });
    assert.equal((await pv2.connect()).label, "bad");
    assert.equal(await pv2.chat("S", [{ role: "user", content: "x" }]), "ok:good");
    assert.equal(await pv2.generate("S", "y"), "ok:good");
    assert.deepEqual(sw2.map((s) => [s.from, s.to, s.code]), [["bad", "good", "http"]]);
    assert.equal(pv2.label(), "good");
    assert.deepEqual(Object.keys(pv2.meter.byModel), ["good"]);
    assert.equal(pv2.meter.byModel.good.calls, 2);
    // 回退链会跳过与主模型相同的项
    assert.equal(Llm.chainConfigs(Core.sanitizeConfig({ source: "custom", custom: { url, model: "good" }, fallback: [{ source: "custom", model: "good" }] })).length, 1);
    // 取消不回退
    const ac = new AbortController();
    ac.abort();
    const pv3 = Llm.createChainProvider(c2, { request, signal: ac.signal });
    await assert.rejects(pv3.connect(), (e) => e.code === "cancelled");
  } finally { await srv.close(); }
});

test("models.dev 目录（第 2 条）：精简索引（官方条目优先、转售条目解析到官方）、查询（厂商前缀 / 日期后缀 / 近似版本）、72 小时刷新、异常下载不覆盖", async () => {
  const M = require("../../shared/model-catalog.js");
  const cat = {
    deepseek: { models: { "deepseek-v4-flash": { reasoning: true, reasoning_options: [{ type: "toggle" }, { type: "effort", values: ["low", "high", "max"] }], limit: { context: 1048576, output: 393216 } } } },
    relay: { models: {
      "deepseek-v4-flash": { canonical_model_id: "deepseek/deepseek-v4-flash", reasoning: true, reasoning_options: [{ type: "effort", values: ["none", "low"] }], limit: { context: 1 } },
      "gpt-x": { canonical_model_id: "openai/gpt-x", reasoning: true, reasoning_options: [{ type: "effort", values: ["low", "high"] }], limit: { context: 1 } },
    } },
    openai: { models: { "gpt-x": { reasoning: true, reasoning_options: [{ type: "effort", values: ["none", "low", "medium", "high"] }], limit: { context: 400000 } } } },
  };
  const idx = M.extractCatalog(cat);
  assert.equal(idx.count, 4);
  assert.deepEqual(idx.models["deepseek-v4-flash"].effort, ["low", "high", "max"]);
  assert.equal(idx.models["deepseek-v4-flash"].toggle, true);
  assert.equal(idx.models["deepseek-v4-flash"].context, 1048576);
  assert.deepEqual(idx.models["gpt-x"].effort, ["none", "low", "medium", "high"]);
  assert.equal(M.lookup(idx.models, "deepseek-ai/DeepSeek-V4-Flash").approx, false);
  const near = M.lookup(idx.models, "deepseek-v4.1-flash-1017");
  assert.equal(near.key, "deepseek-v4-flash");
  assert.equal(near.approx, true);
  assert.equal(M.lookup(idx.models, "gpt-x-2025-11-13").key, "gpt-x");
  assert.equal(M.lookup(idx.models, "openrouter/gpt-x:free").key, "gpt-x");
  assert.equal(M.lookup(idx.models, "totally-unknown"), null);
  assert.equal(M.REFRESH_MS, 72 * 3600000);
  // 刷新：到期才请求；少于 1000 个模型视为异常（如被拦截页替换），保留旧缓存；失败 1 小时内不再重试
  const big = { p: { models: Object.fromEntries(Array.from({ length: 1000 }, (_, i) => [`m-${i}`, { reasoning: false }])) } };
  const file = path.join(tmpDir("agp-cat-"), "model-catalog.json");
  let t = 1_000_000_000;
  let calls = 0;
  let payload = big;
  const c = M.createCatalog({ file, fetcher: async () => { calls += 1; return { status: 200, body: Buffer.from(JSON.stringify(payload)) }; }, now: () => t });
  assert.equal(await c.refresh(), "updated");
  assert.equal(await c.refresh(), "fresh");
  assert.equal(calls, 1);
  t += 72 * 3600000;
  payload = cat;
  assert.equal(await c.refresh(), "failed");
  assert.equal(c.status().models, 1000);
  t += 10 * 60000;
  assert.equal(await c.refresh(), "fresh");
  assert.equal(calls, 2);
  // 新实例读缓存文件
  assert.equal(M.createCatalog({ file, now: () => t }).status().models, 1000);
});

test("配置（第 1/2 条）：回退链与思考等级走集中校验（非法整笔拒绝、去重、读文件时宽松丢弃）", () => {
  const cfg = Core.sanitizeConfig({});
  assert.deepEqual(cfg.fallback, []);
  assert.equal(cfg.custom.effort, "");
  const next = Core.applyPatch(cfg, { fallback: [{ source: "builtin", modelId: "gemini-4-neon-high" }, { source: "custom", model: " m1 " }, { source: "custom", model: "m1" }], custom: { effort: "high" } });
  assert.deepEqual(next.fallback, [{ source: "builtin", modelId: "gemini-4-neon-high" }, { source: "custom", model: "m1" }]);
  assert.equal(next.custom.effort, "high");
  for (const bad of [{ fallback: "x" }, { fallback: [{ source: "x" }] }, { fallback: [{ source: "builtin", modelId: "../x" }] },
    { fallback: Array.from({ length: Core.MAX_FALLBACK + 1 }, (_, i) => ({ source: "custom", model: `m${i}` })) }, { custom: { effort: "ultra" } }]) {
    assert.throws(() => Core.applyPatch(cfg, bad), (e) => e.code === "badConfig", JSON.stringify(bad).slice(0, 80));
  }
  assert.deepEqual(Core.sanitizeConfig({ fallback: [{ source: "custom", model: "ok" }, { junk: 1 }, null] }).fallback, [{ source: "custom", model: "ok" }]);
  // 打码配置里带回退链（页面据此渲染列表）
  assert.deepEqual(Core.maskConfig(next).fallback, next.fallback);
});

test("写入回报（第 4/5 条）：页面声明 applyReport 时历史等回报到达再落盘（带写入方式与每次尝试，字段白名单）；不声明时立即落盘", async () => {
  const root = makeProject();
  const rootUri = new URL(`file:///${root.replace(/\\/g, "/")}`).href;
  const ls = await startFakeLs({ reply: () => "## 目标\nX" });
  try {
    const own = tmpDir("agp-opt-apply-");
    const svc = Core.createOptimizerService({ home: ls.home, source: "ide", historyDirs: { own: () => [own] }, listFiles: (r2) => Project.listProjectFiles(r2, { useGit: false }) });
    svc.saveConfig({ builtin: { modelId: "gemini-4-neon-high" } });
    const r = await svc.run({ mode: "normal", input: "写入回报", sessionId: "", hubPort: ls.port, pageRoots: [rootUri], applyReport: true }, () => {});
    assert.equal(svc.historyDays().days.length, 0, "回报到达前不落盘");
    assert.deepEqual(svc.applied(r.runId, { ok: false, how: "", tries: [{ m: "beforeinput", r: "caret", b: 10, a: 30 }, { m: "hack", r: "ok" }], restored: true, junk: "x".repeat(100) }), { recorded: true });
    const days = svc.historyDays();
    const page = svc.historyPage(days.days[0].date, 0);
    const rec = svc.historyItem(page.items[0].ref, r.runId);
    assert.equal(rec.apply.ok, false);
    assert.deepEqual(rec.apply.tries, [{ m: "beforeinput", r: "caret", b: 10, a: 30 }]);
    assert.equal(rec.apply.restored, true);
    assert.equal(rec.apply.junk, undefined);
    // 已落盘：再回报忽略
    assert.equal(svc.applied(r.runId, { ok: true }).recorded, false);
    await svc.run({ mode: "normal", input: "立即写", sessionId: "", hubPort: ls.port, pageRoots: [rootUri] }, () => {});
    assert.equal(svc.historyPage(days.days[0].date, 0).items.length, 2);
  } finally { await ls.close(); }
});

test("礼物活动（第 3 条）：在线内容校验（只认 v1、https 链接、过期隐藏、未知字段丢弃）；取不到用内置默认；只打开宿主校验过的链接", async () => {
  assert.equal(Core.sanitizePromo({ v: 2 }), null);
  const p = Core.sanitizePromo({ v: 1, enabled: true, platform: "P", package: "10 元", url: "http://x.com", title: { zh: "免费 {platform}", fr: "x" }, hack: 1 });
  assert.equal(p.url, "");
  assert.deepEqual(p.title, { zh: "免费 {platform}" });
  assert.equal(p.hack, undefined);
  assert.equal(Core.sanitizePromo({ v: 1, enabled: true, url: "https://u:p@x.com" }).url, "");
  assert.equal(Core.sanitizePromo({ v: 1, enabled: true, url: "https://x.com/a" }).url, "https://x.com/a");
  assert.equal(Core.sanitizePromo({ v: 1, enabled: true, until: "2000-01-01" }).enabled, false);
  // 仓库里的在线 JSON 与内置默认都合法
  const repo = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "promo", "gift.json"), "utf8"));
  assert.ok(Core.sanitizePromo(repo) && Core.sanitizePromo(Core.DEFAULT_PROMO));
  assert.ok(Core.PROMO_RAW.endsWith("/main/resources/promo/gift.json"));
  const opened = [];
  const svc = Core.createOptimizerService({ home: tmpDir("agp-promo-"), request: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ v: 1, enabled: true, id: "g2", platform: "Q", url: "https://example.com/claim" })) }), openUrl: (u) => { opened.push(u); } });
  assert.equal((await svc.promo()).id, "g2");
  await svc.promoOpen();
  assert.deepEqual(opened, ["https://example.com/claim"]);
  // 取不到在线内容：用内置默认（赞助商 Apex 的文字卡片，带注册链接，与仓库 gift.json 一致）
  const opened2 = [];
  const svc2 = Core.createOptimizerService({ home: tmpDir("agp-promo2-"), request: async () => { throw new Error("offline"); }, openUrl: (u) => { opened2.push(u); } });
  const def = await svc2.promo();
  assert.equal(def.id, "default");
  assert.equal(def.slides.length, 0);
  await svc2.promoOpen();
  assert.deepEqual(opened2, [repo.url]);
  assert.equal(def.url, Core.sanitizePromo(repo).url);
  // 没有任何链接时报 noPromoUrl
  const svc3 = Core.createOptimizerService({ home: tmpDir("agp-promo3-"), request: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ v: 1, enabled: true, id: "n" })) }), openUrl: () => {} });
  await svc3.promo();
  await assert.rejects(svc3.promoOpen(), (e) => e.code === "noPromoUrl");
});

test("礼物图文轮播：hidden 隐藏、slides 校验、图片按文件头校验并缓存（代理 → wget.la → 直连）、手动刷新跳过 5 分钟缓存、按序号打开链接", async () => {
  assert.equal(Core.sanitizePromo({ v: 1, enabled: true, hidden: true }).enabled, false);
  const p = Core.sanitizePromo({ v: 1, enabled: true, interval: 99, slides: [
    { image: "banner-1.png", text: { zh: "一" }, url: "https://a.example/1" },
    { image: "https://img.example/x.svg", text: { zh: "二" } },
    { image: "../secret.png", text: { zh: "三" }, url: "http://insecure.example" },
    { image: "", text: {} },
    "bad",
  ] });
  assert.equal(p.interval, 15);
  assert.deepEqual(p.slides.map((s) => [s.image, s.text.zh, s.url]), [["banner-1.png", "一", "https://a.example/1"], ["", "二", ""], ["", "三", ""]]);
  assert.equal(Core.sanitizePromo({ v: 1, enabled: true, slides: new Array(20).fill({ text: { zh: "x" } }) }).slides.length, 8);
  // 每项可带说明 body（最多 200 字；不写则为空，页面回落到顶层 body）
  const sb = Core.sanitizePromo({ v: 1, enabled: true, body: { zh: "顶层" }, slides: [{ text: { zh: "标题" }, body: { zh: "说".repeat(300), en: "e" } }, { text: { zh: "无说明" } }] });
  assert.equal(sb.slides[0].body.zh.length, 200);
  assert.equal(sb.slides[0].body.en, "e");
  assert.deepEqual(sb.slides[1].body, {});
  assert.equal(sb.body.zh, "顶层");
  // 相对路径按 gift.json 的目录解析；/ 开头按仓库根解析（图片放进仓库推送即生效）；仍不允许 .. 与 //
  const rawImg = Core.PROMO_RAW.replace("gift.json", "banner-1.png");
  assert.equal(Core.promoImageUrl("banner-1.png"), rawImg);
  const rootImg = "https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/img/sponsor/apex-luna.png";
  assert.equal(Core.promoImageUrl("/img/sponsor/apex-luna.png"), rootImg);
  assert.equal(Core.sanitizePromo({ v: 1, enabled: true, slides: [{ image: "/img/sponsor/apex-luna.png", text: { zh: "x" } }] }).slides[0].image, "/img/sponsor/apex-luna.png");
  for (const bad of ["/../x.png", "//evil.example/x.png", "/img/a.svg"]) assert.equal(Core.sanitizePromo({ v: 1, enabled: true, slides: [{ image: bad, text: { zh: "x" } }] }).slides[0].image, "", bad);
  // 访问顺序：代理 → wget.la（不走代理）→ 直连（不走代理）；没有代理时跳过第一步；不是本仓库 raw 的地址不走镜像
  const px = { type: "socks5", host: "127.0.0.1", port: 7890 };
  assert.deepEqual(Core.promoSources(rootImg, px), [{ url: rootImg, proxy: px }, { url: `https://wget.la/${rootImg}`, proxy: null }, { url: rootImg, proxy: null }]);
  assert.deepEqual(Core.promoSources(rootImg, null), [{ url: `https://wget.la/${rootImg}`, proxy: null }, { url: rootImg, proxy: null }]);
  assert.deepEqual(Core.promoSources("https://img.example/2.png", px), [{ url: "https://img.example/2.png", proxy: px }, { url: "https://img.example/2.png", proxy: null }]);
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  assert.equal(Core.imageMime(PNG), "image/png");
  assert.equal(Core.imageMime(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), "");

  let json = { v: 1, enabled: true, id: "g", slides: [{ image: "banner-1.png", text: { zh: "一" }, url: "https://a.example/1" }, { image: "https://img.example/2.png", text: { zh: "二" } }] };
  const calls = [];
  const opened = [];
  const svc = Core.createOptimizerService({ home: tmpDir("agp-promo-img-"), openUrl: (u) => { opened.push(u); }, request: async (url) => {
    calls.push(url);
    if (url.endsWith("gift.json")) return { status: 200, body: Buffer.from(JSON.stringify(json)) };
    if (url === `https://wget.la/${rawImg}`) throw new Error("blocked");
    if (url === rawImg) return { status: 200, body: PNG };
    if (url === "https://img.example/2.png") return { status: 200, body: Buffer.from("<html>not an image</html>") };
    return { status: 404, body: Buffer.alloc(0) };
  } });
  assert.equal((await svc.promo()).slides.length, 2);
  assert.ok((await svc.promoImage(0)).image.startsWith("data:image/png;base64,"));
  await svc.promoImage(0);
  assert.equal(calls.filter((u) => u.endsWith("banner-1.png")).length, 2, "镜像失败后直连；第二次命中缓存");
  await assert.rejects(svc.promoImage(1), (e) => e.code === "notFound", "不是图片：不缓存、报 notFound");
  await assert.rejects(svc.promoImage(5), (e) => e.code === "notFound");
  // 按序号打开：只打开宿主校验过的链接；第 2 个没有链接
  await svc.promoOpen({ i: 0 });
  assert.deepEqual(opened, ["https://a.example/1"]);
  await assert.rejects(svc.promoOpen({ i: 1 }), (e) => e.code === "noPromoUrl");
  // 5 分钟缓存：在线内容改了，普通读取仍是旧的；手动刷新立即生效
  json = { ...json, id: "g2", hidden: true };
  assert.equal((await svc.promo()).id, "g");
  const fresh = await svc.promo({ refresh: true });
  assert.equal(fresh.id, "g2");
  assert.equal(fresh.enabled, false);
  assert.equal(Core.PROMO_TTL_MS, 5 * 60000);
});

test("用量账本（额度与用量）：回退时按模型拆账；byModel 合并各次运行（估算标记、按 Token 降序）；近 3 / 7 / 30 天区间", () => {
  const Usage = require("../../shared/optimizer-usage.js");
  const home = tmpDir("agp-usage-parts-");
  let now = new Date(2026, 11, 3, 12).getTime();
  const book = Usage.createUsageBook({ home, now: () => now });
  const m1 = Llm.createMeter();
  m1.add({ input: 100, output: 10, thinking: 0, cache: 0 }, true, "Gemini 4 Neon (High)");
  m1.add({ input: 50, output: 5, thinking: 0, cache: 5 }, false, "good");
  book.record({ id: "0123456789abcdef", source: "ide", mode: "deep", provider: "builtin", model: "good", meter: m1, ms: 10, result: "ok" });
  now -= 5 * 86400000;
  const m2 = Llm.createMeter();
  m2.add({ input: 1000, output: 0, thinking: 0, cache: 0 }, false, "old");
  book.record({ id: "1123456789abcdef", source: "client", mode: "normal", provider: "custom", model: "old", meter: m2, ms: 10, result: "ok" });
  now += 5 * 86400000;
  const s = book.summary({});
  assert.deepEqual(s.today.byModel.map((r) => [r.model, r.total, r.est, r.reqs]), [["Gemini 4 Neon (High)", 110, true, 1], ["good", 60, false, 1]]);
  assert.equal(s.ranges.d3.byModel.length, 2);
  assert.deepEqual(s.ranges.d7.byModel.map((r) => r.model), ["old", "Gemini 4 Neon (High)", "good"]);
  assert.equal(s.ranges.d30.runs, 2);
});

test("数据桥：写入回报 / 模型能力 / 礼物活动路由；旧宿主没有对应方法时 404", async () => {
  const seen = {};
  const base = { getConfig: () => ({}), saveConfig: () => ({}), listModels: async () => ({}), probe: async () => ({}), test: async () => ({}), testProxy: async () => ({}), run: async () => ({}),
    usageSummary: () => ({}), linkUsage: async () => 0, historyDays: () => ({}), historyPage: () => ({}), historyItem: () => null, historyOpen: async () => ({}) };
  const service = { ...base,
    applied: (id, rep) => { seen.applied = [id, rep.ok]; return { recorded: true }; },
    modelInfo: async (o) => { seen.info = o; return { model: o.model, found: true }; },
    promo: async (o) => { seen.refresh = Boolean(o && o.refresh); return { v: 1, enabled: true, id: "x" }; },
    promoImage: async (i) => { seen.img = i; return { image: "data:image/png;base64,AA" }; },
    promoOpen: async (o) => { seen.open = o; return { opened: true }; } };
  const a = await startOptimizerBridge(service);
  try {
    let r = await rawRequest(a.port, { method: "POST", path: "/v1/optimizer/applied", headers: a.ok, body: { runId: "0123456789abcdef", ok: true } });
    assert.equal(r.status, 200);
    assert.equal(r.json.recorded, true);
    assert.deepEqual(seen.applied, ["0123456789abcdef", true]);
    r = await rawRequest(a.port, { method: "POST", path: "/v1/optimizer/model-info", headers: a.ok, body: { model: "m".repeat(300), refresh: true } });
    assert.equal(r.json.info.model.length, 200);
    assert.equal(seen.info.refresh, true);
    const get = { host: a.host, "x-agp-token": a.bridge.token };
    r = await rawRequest(a.port, { path: "/v1/optimizer/promo", headers: get });
    assert.equal(r.json.promo.id, "x");
    assert.equal(seen.refresh, false);
    await rawRequest(a.port, { path: "/v1/optimizer/promo?refresh=1", headers: get });
    assert.equal(seen.refresh, true);
    r = await rawRequest(a.port, { path: "/v1/optimizer/promo/image?i=1", headers: get });
    assert.equal(r.json.image, "data:image/png;base64,AA");
    assert.equal(seen.img, 1);
    assert.equal((await rawRequest(a.port, { path: "/v1/optimizer/promo/image?i=abc", headers: get })).status, 400);
    r = await rawRequest(a.port, { method: "POST", path: "/v1/optimizer/promo/open", headers: a.ok, body: {} });
    assert.equal(r.status, 200);
    assert.deepEqual(seen.open, {});
    await rawRequest(a.port, { method: "POST", path: "/v1/optimizer/promo/open", headers: a.ok, body: { i: 2 } });
    assert.deepEqual(seen.open, { i: 2 });
    // run 透传 applyReport（只认布尔 true）
  } finally { a.bridge.dispose(); }
  const b = await startOptimizerBridge(base);
  try {
    assert.equal((await rawRequest(b.port, { method: "POST", path: "/v1/optimizer/applied", headers: b.ok, body: { runId: "x" } })).status, 404);
    assert.equal((await rawRequest(b.port, { path: "/v1/optimizer/promo", headers: { host: b.host, "x-agp-token": b.bridge.token } })).status, 404);
    assert.equal((await rawRequest(b.port, { path: "/v1/optimizer/promo/image?i=0", headers: { host: b.host, "x-agp-token": b.bridge.token } })).status, 404);
  } finally { b.bridge.dispose(); }
});

test("礼物访问顺序：跟随 DLL 代理时先经代理访问 raw，失败后走 wget.la、再直连（后两步不走代理）；仓库根路径图片同样如此", async () => {
  const px = { type: "socks5", host: "127.0.0.1", port: 7890 };
  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)]);
  const seen = [];
  const svc = Core.createOptimizerService({ home: tmpDir("agp-promo-order-"), getFollowProxy: () => px, request: async (url, o) => {
    seen.push([url, o.proxy ? "proxy" : "direct"]);
    if (o.proxy) throw new Error("代理不可用");
    if (url.startsWith("https://wget.la/")) return { status: 502, body: Buffer.alloc(0) };
    if (url.endsWith("gift.json")) return { status: 200, body: Buffer.from(JSON.stringify({ v: 1, enabled: true, id: "apex", slides: [{ image: "/img/sponsor/apex-luna.png", text: { zh: "Apex" } }] })) };
    return { status: 200, body: PNG };
  } });
  assert.equal((await svc.promo()).id, "apex");
  const gift = Core.PROMO_RAW;
  assert.deepEqual(seen.splice(0), [[gift, "proxy"], [`https://wget.la/${gift}`, "direct"], [gift, "direct"]]);
  assert.ok((await svc.promoImage(0)).image.startsWith("data:image/png;base64,"));
  const img = "https://raw.githubusercontent.com/yuaotian/antigravity-proxy/main/img/sponsor/apex-luna.png";
  assert.deepEqual(seen, [[img, "proxy"], [`https://wget.la/${img}`, "direct"], [img, "direct"]]);
});

// ============================================================
// 请求事件（request-log）：每次真实模型调用落一条，含请求体与响应正文，凭据不落盘
// ============================================================

test("请求事件：内置与第三方流式调用各记一条（模型 / 主机 / SSE 统计 / 用量 / 会话与轮次），正文里不含 Key", async () => {
  const root = makeProject();
  const rootUri = new URL(`file:///${root.replace(/\\/g, "/")}`).href;
  const projects = (r2) => Project.listProjectFiles(r2, { useGit: false });
  const ls = await startFakeLs({ reply: () => "## 目标\n内置结果" });
  const srv = await startSseServer();
  try {
    // 内置：整条对话序列化进 req.system，messages 为空
    const a = Core.createOptimizerService({ home: ls.home, source: "ide", historyDirs: { own: () => [tmpDir("agp-reqlog-hist-")] }, listFiles: projects });
    a.saveConfig({ builtin: { modelId: "gemini-4-neon-high" } });
    await a.run({ mode: "normal", input: "记一次内置请求", sessionId: "sess-123456", hubPort: ls.port, pageRoots: [rootUri] }, () => {});
    const days = a.requestLogDays();
    assert.equal(days.length, 1);
    const date = days[0].date;
    assert.match(date, /^\d{8}$/);
    assert.ok(days[0].count >= 1 && days[0].bytes > 0);
    const builtin = a.requestLogList(date, { q: "gemini 4 neon" });
    assert.equal(builtin.length, 1);
    assert.equal(builtin[0].provider, "builtin");
    assert.equal(builtin[0].protocol, "builtin");
    assert.equal(builtin[0].host, "127.0.0.1");
    assert.equal(builtin[0].sid, "sess-123456");
    assert.equal(builtin[0].turn, 1);
    assert.equal(builtin[0].status, 200);
    assert.equal(builtin[0].ok, true);
    assert.ok(builtin[0].req.systemChars > 0 && builtin[0].res.chars > 0);
    const bi = a.requestLogItem(date, builtin[0].id);
    assert.ok(bi.req.system.includes("记一次内置请求"));
    assert.deepEqual(bi.req.messages, []);
    assert.equal(bi.res.text, "## 目标\n内置结果");
    assert.equal(bi.res.sse, null);
    assert.match(bi.conv, /^[0-9a-f]{12}$/);
    assert.ok(bi.usage.input > 0 && bi.usage.output > 0);
    assert.equal(bi.endAt >= bi.at, true);

    // 第三方流式：请求体（含 stream）、消息链、SSE 统计（事件数 / 首末事件 / [DONE]）与用量
    const homeB = tmpDir("agp-reqlog-custom-");
    // 预置模型目录缓存（未到期）：离线跑测试时不会去 models.dev 刷新，避免挂到超时
    write(path.join(homeB, ".gemini", "antigravity-proxy", "model-catalog.json"), JSON.stringify({ v: 2, fetchedAt: Date.now(), triedAt: Date.now(), models: {} }));
    const b = Core.createOptimizerService({ home: homeB, request, source: "ide", historyDirs: { own: () => [tmpDir("agp-reqlog-hist2-")] }, listFiles: projects });
    b.saveConfig({ source: "custom", custom: { url: `http://127.0.0.1:${srv.port}/v1`, apiKey: "sk-secret-key-999", protocol: "chat", model: "deepseek-v4-flash" } });
    await b.run({ mode: "normal", input: "记一次第三方请求", sessionId: "", pageRoots: [rootUri] }, () => {});
    const dateB = b.requestLogDays()[0].date;
    const custom = b.requestLogList(dateB, { q: "deepseek" });
    assert.ok(custom.length >= 1);
    const stream = custom.find((r) => r.res && r.res.sse);
    assert.ok(stream, `没有流式记录：${JSON.stringify(custom.map((r) => r.protocol))}`);
    assert.equal(stream.provider, "custom");
    assert.equal(stream.protocol, "openai");
    assert.equal(stream.host, "127.0.0.1");
    assert.equal(stream.sid, "");
    assert.equal(stream.ok, true);
    assert.ok(stream.res.sse.events >= 4, JSON.stringify(stream.res.sse));
    assert.equal(stream.res.sse.done, true);
    assert.ok(stream.res.sse.firstAt > 0 && stream.res.sse.lastAt >= stream.res.sse.firstAt);
    assert.ok(stream.ms >= 0 && stream.endAt !== null);
    const ci = b.requestLogItem(dateB, stream.id);
    assert.ok(ci.req.body.includes('"stream":true'));
    assert.deepEqual(ci.req.messages.at(-1).role, "user");
    assert.ok(ci.req.messages.at(-1).content.includes("记一次第三方请求"));
    assert.ok(ci.req.system.length > 0);
    assert.equal(ci.res.text, "结果");
    assert.deepEqual(ci.usage, { input: 4, output: 2, thinking: 0, cache: 0 });
    // Key 只在请求头里：日志的任何字段都不含它
    const dump = JSON.stringify(ci);
    assert.equal(dump.includes("sk-secret-key-999"), false);
    assert.equal(dump.toLowerCase().includes("authorization"), false);
  } finally {
    await ls.close();
    await srv.close();
  }
});

test("数据桥：请求事件 GET 只读（无需 Origin），日期 / id / 关键字 / 条数严格校验，找不到返回 422", async () => {
  const seen = {};
  const service = {
    getConfig: () => ({}), saveConfig: () => ({}), listModels: async () => ({}), probe: async () => ({}), test: async () => ({}), testProxy: async () => ({}), run: async () => ({}),
    requestLogDays: () => [{ date: "20261205", count: 2, bytes: 100 }],
    requestLogList: (date, opts) => { seen.list = [date, opts]; return [{ id: rid(1), model: "m-1" }]; },
    requestLogItem: (date, id) => (id === rid(1) ? { id, req: { system: "S", messages: [], body: "" }, res: { text: "R", truncated: false, sse: null } } : null),
  };
  const { bridge, port, host } = await startOptimizerBridge(service);
  try {
    const get = (p) => rawRequest(port, { path: p, headers: { host, "x-agp-token": bridge.token } });
    const days = await get("/v1/request-log/days");
    assert.equal(days.status, 200);
    assert.equal(days.json.ok, true);
    assert.deepEqual(days.json.days, [{ date: "20261205", count: 2, bytes: 100 }]);

    const list = await get("/v1/request-log/list?date=20261205&q=deep&ok=1&limit=5");
    assert.equal(list.status, 200);
    assert.deepEqual(seen.list, ["20261205", { q: "deep", sid: "", kind: "", ok: true, limit: 5 }]);
    assert.deepEqual(list.json.rows, [{ id: rid(1), model: "m-1" }]);
    // ok 省略时传 null（不过滤）；limit 默认 200
    await get("/v1/request-log/list?date=20261205");
    assert.deepEqual(seen.list, ["20261205", { q: "", sid: "", kind: "", ok: null, limit: 200 }]);

    // 参数校验：日期 / 关键字长度 / limit / ok / kind / id
    for (const bad of ["/v1/request-log/list?date=2026-12-05", "/v1/request-log/list", `/v1/request-log/list?date=20261205&q=${"a".repeat(201)}`,
      "/v1/request-log/list?date=20261205&limit=501", "/v1/request-log/list?date=20261205&limit=0", "/v1/request-log/list?date=20261205&limit=1.5",
      "/v1/request-log/list?date=20261205&ok=maybe", "/v1/request-log/list?date=20261205&kind=chat", "/v1/request-log/item?date=20261205&id=zz",
      "/v1/request-log/item?date=bad&id=" + rid(1)]) {
      assert.equal((await get(bad)).status, 400, bad);
    }
    const hit = await get(`/v1/request-log/item?date=20261205&id=${rid(1)}`);
    assert.equal(hit.status, 200);
    assert.equal(hit.json.item.res.text, "R");
    const miss = await get(`/v1/request-log/item?date=20261205&id=${rid(2)}`);
    assert.equal(miss.status, 422);
    assert.equal(miss.json.error.code, "notFound");
    assert.equal((await get("/v1/request-log/nope?date=20261205")).status, 404);
    // 令牌仍然必须（与其它数据桥接口一致）
    assert.equal((await rawRequest(port, { path: "/v1/request-log/days", headers: { host } })).status, 401);
  } finally { bridge.dispose(); }
  // 旧宿主没有这些方法时视为不支持
  const legacy = { getConfig: () => ({}), saveConfig: () => ({}), listModels: async () => ({}), probe: async () => ({}), test: async () => ({}), testProxy: async () => ({}), run: async () => ({}) };
  const b = await startOptimizerBridge(legacy);
  try {
    assert.equal((await rawRequest(b.port, { path: "/v1/request-log/days", headers: { host: b.host, "x-agp-token": b.bridge.token } })).status, 404);
  } finally { b.bridge.dispose(); }
});
