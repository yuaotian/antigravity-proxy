// 桌面 MCP App 协议、能力协商、空参降级、CSP 无内联样式与 IDE 单例面板单测（覆盖 H1 / H2 / M1）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const DesktopServer = require("../../desktop-plugin/server.js");
const { buildDesktopAppHtml, MAX_MCP_APP_HTML_BYTES } = require("../../desktop-plugin/ui-builder.js");
const { MonitorService } = require("../lib/monitorService.js");
const { MonitorPanel } = require("../lib/monitorPanel.js");
const { SessionReader } = require("../../shared/session-reader.js");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("H1 桌面 MCP App：能力协商、aux_pane/global 声明、单文件资源加载与空参 {} 降级未关联态", async () => {
  const stateDir = makeTmpDir("agp-desktop-mcp-");
  try {
    const syntheticProvider = {
      listCandidates: () => [
        { hostSource: "desktop", sessionId: "desk-1", displayName: "桌面会话 A", status: "active", sampledAt: 1732780800000 },
      ],
      readSnapshot: (h, s) => (h === "desktop" && s === "desk-1"
        ? { hostSource: "desktop", sessionId: "desk-1", displayName: "桌面会话 A", status: "active", sampledAt: 1732780800000, cacheIncludedInInput: false, totals: { inputTokens: 640, outputTokens: 160, cacheReadTokens: 1920 } }
        : null),
    };
    const server = DesktopServer.createDesktopMcpServer({
      stateDir,
      sessionReader: new SessionReader({ syntheticProvider }),
      proxyInfoProvider: () => ({ configPath: "", proxy: { type: "socks5", host: "127.0.0.1", port: 7890 }, proxySummary: "socks5://127.0.0.1:7890", recentLogs: [] }),
    });

    // 1) MCP initialize 能力协商
    const initRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {
          extensions: {
            "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
            "com.google.antigravity/ui": { entrypoints: ["aux_pane", "global"] },
          },
        },
      },
    });
    assert.equal(initRes.result.protocolVersion, "2025-11-25");
    assert.ok(initRes.result.capabilities.resources);
    assert.ok(initRes.result.capabilities.tools);
    assert.equal(server.getClientState().supportsUi, true);
    assert.deepEqual(server.getClientState().entrypoints, ["aux_pane", "global"]);

    // 2) tools/list 校验 aux_pane + global + app-only visibility
    const toolsRes = await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const openTool = toolsRes.result.tools.find((t) => t.name === "open_session_monitor");
    assert.ok(openTool);
    assert.equal(openTool._meta.ui.resourceUri, DesktopServer.APP_RESOURCE_URI);
    const eps = openTool._meta["com.google.antigravity/ui"].entrypoints.map((e) => e.type);
    assert.deepEqual(eps, ["aux_pane", "global"]);
    const snapTool = toolsRes.result.tools.find((t) => t.name === "monitor_get_snapshot");
    assert.deepEqual(snapTool._meta.ui.visibility, ["app"]);

    // 3) resources/read 校验单文件 HTML 资源（MIME 正确、体积合规、无 .tmp/ 与远程字体依赖）
    const resRead = await server.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: DesktopServer.APP_RESOURCE_URI },
    });
    const content = resRead.result.contents[0];
    assert.equal(content.mimeType, DesktopServer.APP_MIME_TYPE);
    assert.ok(content.text.length > 2000 && Buffer.byteLength(content.text, "utf8") < MAX_MCP_APP_HTML_BYTES);
    assert.equal(content.text.includes(".tmp"), false, "正式构建绝不得引用 .tmp/");
    assert.equal(/https?:\/\/fonts\.googleapis\.com|cdn\.tailwindcss\.com/i.test(content.text), false, "不得依赖远程字体或 CDN");

    // 4) 手动从菜单打开（入参 {}）→ 必须降级到 unbound 未关联态，不猜第一条
    const openEmpty = await server.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "open_session_monitor", arguments: {} },
    });
    assert.equal(openEmpty.result.structuredContent.monitor.bindState, "unbound");
    assert.equal(openEmpty.result.structuredContent.monitor.snapshot, null);
    assert.equal(openEmpty.result.structuredContent.monitor.candidates.length, 1);

    // 5) 显式绑定会话 → 返回对应快照
    const boundRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "monitor_get_snapshot", arguments: { hostSource: "desktop", sessionId: "desk-1", visible: true } },
    });
    assert.equal(boundRes.result.structuredContent.monitor.bindState, "bound");
    assert.equal(boundRes.result.structuredContent.monitor.snapshot.totals.inputTokens, 640);
    // 7. 解除绑定必须回到 unbound 状态（验证 unbind: true 路径，不残留旧会话）
    const unbindRes = await server.handleMessage({
      jsonrpc: "2.0",
      id: 51,
      method: "tools/call",
      params: { name: "monitor_get_snapshot", arguments: { unbind: true, visible: true } },
    });
    assert.equal(unbindRes.result.structuredContent.monitor.bindState, "unbound");
    assert.equal(unbindRes.result.structuredContent.monitor.bound, null);
    assert.equal(unbindRes.result.structuredContent.monitor.snapshot, null);

    // 8. 静态核对 desktop-bridge.js 在 unbindSession 时显式传递 unbind: true
    const bridgeCode = fs.readFileSync(path.join(__dirname, "..", "..", "desktop-plugin", "desktop-bridge.js"), "utf8");
    assert.match(bridgeCode, /case\s+"unbindSession"[\s\S]*?unbind:\s*true/);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("H1/H2 静态 CSP 守卫：IDE 前端脚本与模板绝不使用 style 属性或内联脚本，不依赖 .tmp/", () => {
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\r\n]*/g, "$1");
  const ideFiles = [
    path.join(__dirname, "../media/monitor.js"),
    // G 方案监控页各页面渲染，同样受 CSP 约束：不得出现内联 style 与内联事件
    path.join(__dirname, "../media/monitor-pages.js"),
    path.join(__dirname, "../media/sidebar.js"),
    path.join(__dirname, "../lib/monitorPanel.js"),
    path.join(__dirname, "../lib/monitorService.js"),
  ];
  for (const file of ideFiles) {
    const code = stripComments(fs.readFileSync(file, "utf8"));
    assert.equal(/style\s*=\s*["']/.test(code), false, `${path.basename(file)} 代码不得出现内联 style="" 属性`);
    assert.equal(/\.setAttribute\(\s*["']style["']/.test(code), false, `${path.basename(file)} 代码不得通过 setAttribute 设置 style`);
    assert.equal(/\.style\./.test(code), false, `${path.basename(file)} 代码不得直接写内联 .style 属性`);
    assert.equal(/\.tmp[\\/]/.test(code), false, `${path.basename(file)} 代码不得引用 .tmp/`);
  }

  // 桌面单文件 HTML 同样不得包含 HTML 标签内联 style="" 属性或 .tmp 引用
  const html = buildDesktopAppHtml();
  assert.equal(/<[a-z][^>]*\sstyle\s*=/i.test(html), false, "桌面 MCP App HTML 标签不得包含内联 style 属性");
  assert.equal(/\.tmp[\\/]/.test(stripComments(html)), false, "桌面 MCP App HTML 代码不得引用 .tmp/");
});

test("P1 IDE MonitorPanel 单例复用与首帧 CSP/data-lang 注入", () => {
  const stateDir = makeTmpDir("agp-ide-panel-");
  try {
    let createdCount = 0;
    let revealedCount = 0;
    let disposedCb = () => {};
    let msgCb = () => {};
    const posted = [];
    const fakeWebview = {
      cspSource: "vscode-webview://test",
      html: "",
      asWebviewUri: (u) => ({ toString: () => `https://file+.vscode-resource.vscode-cdn.net/${u.parts.join("/")}` }),
      postMessage: (m) => { posted.push(m); return Promise.resolve(true); },
      onDidReceiveMessage: (cb) => { msgCb = cb; return { dispose: () => {} }; },
    };
    const fakePanel = {
      title: "",
      visible: true,
      iconPath: null,
      webview: fakeWebview,
      reveal: () => { revealedCount += 1; },
      onDidChangeViewState: () => ({ dispose: () => {} }),
      onDidDispose: (cb) => { disposedCb = cb; return { dispose: () => {} }; },
    };
    const fakeVscode = {
      ViewColumn: { Active: 1 },
      Uri: {
        joinPath: (base, ...more) => ({ parts: [...(base.parts || ["ext"]), ...more] }),
        parse: (s) => ({ toString: () => s }),
      },
      window: {
        createWebviewPanel: () => { createdCount += 1; return fakePanel; },
      },
      env: {
        openExternal: () => Promise.resolve(true),
        clipboard: { writeText: () => Promise.resolve() },
      },
    };

    const svc = new MonitorService({
      stateDir,
      sessionReader: new SessionReader({ syntheticProvider: { listCandidates: () => [], readSnapshot: () => null } }),
      getProxy: () => null,
      getProxyHealth: () => ({ proxy: null, reach: null, egress: null, gemini: null }),
      t: (k) => k,
      log: () => {},
    });
    const deps = {
      vscode: /** @type {any} */ (fakeVscode),
      extensionUri: /** @type {any} */ ({ parts: ["ext"] }),
      monitorService: svc,
      openSettings: () => {},
      openLogsWindow: () => {},
      pickLanguage: () => Promise.resolve(),
      t: (k) => k,
      lang: () => "zh-cn",
      version: "2.6.7",
    };

    MonitorPanel.show(deps);
    MonitorPanel.show(deps);
    assert.equal(createdCount, 1, "命令面板与侧栏再次打开必须复用同一个单例标签页");
    assert.equal(revealedCount, 1);
    assert.match(fakeWebview.html, /default-src 'none'/);
    assert.match(fakeWebview.html, /data-lang="zh-cn"/);
    assert.match(fakeWebview.html, /monitor\.js/);

    // 前端 ready 后收到 init 快照，且空会话时不混入假数据
    msgCb({ type: "ready" });
    const initMsg = posted.find((m) => m.type === "init");
    assert.ok(initMsg);
    assert.equal(initMsg.monitor.bindState, "unbound");
    assert.equal(initMsg.monitor.snapshot, null);

    disposedCb();
    svc.dispose();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("桌面请求事件工具：按天合并聊天元数据与语义优化摘要，单条详情按 id 读取", async () => {
  const stateDir = makeTmpDir("agp-desktop-rq-");
  const calls = [];
  const usageClient = {
    getConfig: () => ({ lang: "zh-cn" }),
    requestsForDay: (date) => { calls.push(["day", date]); return { truncated: false, unknownTs: 0, rows: [{ sid: "s1", gen: 1, model: "M", startMs: 1, endMs: 2, ttftMs: 1, decodeMs: 1, input: 1, cache: 0, output: 1, error: false }] }; },
    requestLogList: (date, opts) => { calls.push(["list", date, opts]); return [{ id: "o1", ok: true }]; },
    requestLogDays: () => [{ date: "20261205", count: 1 }],
    getRequestsIndex: () => ({ days: [{ date: "20261205", count: 2, chat: 1, optimizer: 1 }], truncated: false }),
    requestLogItem: (date, id) => { calls.push(["item", date, id]); return { id, model: "M" }; },
    getChatTurn: (sessionId, gen) => { calls.push(["turn", sessionId, gen]); return { gen, user: { text: "hi", truncated: false }, steps: [], count: 0 }; },
    getAgentState: async (sessionId, startMs, endMs) => { calls.push(["agent", sessionId, startMs, endMs]); return { ok: true, user: { text: "u", truncated: false }, reply: { text: "reply", thinking: "t", truncated: false }, sampledAt: 1 }; },
    getAccountArchive: () => [{ id: "0123456789abcdef", email: "a***@e.com" }],
    clearAccountArchive: () => { calls.push(["clearArchive"]); },
  };
  const server = DesktopServer.createDesktopMcpServer({ stateDir, usageClient });
  try {
    const call = async (name, args) => (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.structuredContent;
    const day = await call("monitor_get_requests_day", { date: "2026-12-05", q: "xx", kind: "", ok: "err" });
    assert.equal(day.requestsDay.date, "20261205", "日期统一成 YYYYMMDD");
    assert.equal(day.requestsDay.chat.rows.length, 1);
    assert.equal(day.requestsDay.opt.length, 1);
    assert.deepEqual(calls[0], ["day", "20261205"]);
    assert.deepEqual(calls[1][2], { q: "xx", ok: false, limit: 500 });
    assert.equal(day.requestsDay.days[0].count, 2, "日期计数合并聊天与优化，不再只算优化");
    assert.equal(day.requestsDay.daysPartial, false);
    // 只取语义优化时不再读聊天元数据
    calls.length = 0;
    const onlyOpt = await call("monitor_get_requests_day", { date: "20261205", kind: "optimizer" });
    assert.equal(onlyOpt.requestsDay.chat, null);
    assert.equal(calls[0][0], "list");
    const item = await call("monitor_get_request_item", { date: "2026-12-05", id: "o1" });
    assert.deepEqual(item.requestItem, { date: "20261205", id: "o1", item: { id: "o1", model: "M" } });
    // 超长 id 截断到 16 字符，避免把任意字符串透传给读取层
    await call("monitor_get_request_item", { date: "20261205", id: "x".repeat(40) });
    assert.equal(calls.at(-1)[2].length, 16);
    // 单轮轨迹：会话 ID 限长、生成序号必须是安全整数
    const turn = await call("monitor_get_chat_turn", { sessionId: "s".repeat(80), gen: 7 });
    assert.equal(turn.chatTurn.sessionId.length, 64);
    assert.equal(turn.chatTurn.item.gen, 7);
    assert.deepEqual(calls.at(-1), ["turn", "s".repeat(64), 7]);
    const badTurn = await call("monitor_get_chat_turn", { sessionId: "s1", gen: -1 });
    assert.equal(badTurn.chatTurn.item, null);
    // 语言服务器会话内容：异步读取，按本轮时间匹配并返回用户输入与助手回复
    const agent = await call("monitor_get_agent_state", { sessionId: "s1", startMs: 1000, endMs: 2000 });
    assert.equal(agent.agentState.state.ok, true);
    assert.equal(agent.agentState.state.reply.text, "reply");
    assert.deepEqual(calls.at(-1), ["agent", "s1", 1000, 2000]);
    // 多账号档案：读取与清空都走宿主
    const archive = await call("monitor_get_account_archive", {});
    assert.equal(archive.accountArchive.archive[0].email, "a***@e.com");
    const cleared = await call("monitor_clear_account_archive", {});
    assert.deepEqual(cleared.accountArchive.archive, []);
    assert.deepEqual(calls.at(-1), ["clearArchive"]);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("桌面插件更新工具：状态只读、检查走自更新、状态文件可读进度与说明", async () => {
  const stateDir = makeTmpDir("agp-desktop-upd-");
  const calls = [];
  const server = DesktopServer.createDesktopMcpServer({
    stateDir,
    home: stateDir,
    usageClient: { getConfig: () => ({ lang: "zh-cn" }) },
    selfUpdate: { run: async (opts) => { calls.push(["run", opts]); } },
  });
  try {
    const call = async (name, args) => (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).result.structuredContent;
    const st = await call("monitor_get_update_status", {});
    assert.equal(typeof st.update.current, "string");
    assert.equal(st.update.state, null);
    const checked = await call("monitor_check_update", {});
    assert.deepEqual(calls[0], ["run", { force: true }]);
    assert.ok("update" in checked);
    // 共享状态文件写入后，状态工具能读到进度与 release 说明
    const UpdateState = require("../../shared/desktop-update-state.js");
    UpdateState.write(stateDir, { phase: "downloading", percent: 42, release: { name: "v9", body: "notes" } });
    const after = await call("monitor_get_update_status", {});
    assert.equal(after.update.state.percent, 42);
    assert.equal(after.update.state.release.body, "notes");
    // 重启工具存在；这里不实际触发，避免影响本机客户端
    const tools = (await server.handleMessage({ jsonrpc: "2.0", id: 2, method: "tools/list" })).result.tools.map((t) => t.name);
    assert.ok(tools.includes("monitor_restart_client"));
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("tools/list 全部工具的 inputSchema 满足 Gemini 工具声明校验（#220）", async () => {
  const stateDir = makeTmpDir("agp-desktop-schema-");
  const server = DesktopServer.createDesktopMcpServer({ stateDir, home: stateDir, usageClient: { getConfig: () => ({ lang: "zh-cn" }) } });
  try {
    const tools = (await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" })).result.tools;
    // app-only 工具同样会被 agy CLI 放进 GenerateContentRequest.tools，所以逐个检查，不按 visibility 过滤
    assert.ok(tools.length >= 20, `工具数 ${tools.length}`);
    /** 递归检查一个 schema 节点，返回违规描述列表 */
    const check = (node, at) => {
      if (!node || typeof node !== "object") return [];
      const bad = [];
      if ("const" in node) bad.push(`${at}: 不支持 const`);
      if (Array.isArray(node.enum)) {
        if (node.type !== "string") bad.push(`${at}: enum 缺少 type: "string"`);
        node.enum.forEach((v, i) => { if (typeof v !== "string" || v === "") bad.push(`${at}.enum[${i}]: 不能为空`); });
      }
      if (node.type === "array" && !node.items) bad.push(`${at}: array 缺少 items`);
      for (const [k, v] of Object.entries(node.properties || {})) bad.push(...check(v, `${at}.properties.${k}`));
      if (node.items) bad.push(...check(node.items, `${at}.items`));
      return bad;
    };
    const problems = tools.flatMap((t) => check(t.inputSchema, t.name));
    assert.deepEqual(problems, []);
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});
