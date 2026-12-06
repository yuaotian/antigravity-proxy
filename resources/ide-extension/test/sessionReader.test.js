// 只读会话读取器单测（合成 SQLite + Protobuf gen_metadata + transcript.jsonl 回退，绝不接触真实个人目录）
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { SessionReader, decodeGenMetadataBlob, getDatabaseSync } = require("../../shared/session-reader.js");
const { readSessionTitles } = require("../../shared/session-reader.js");

test("标题白名单读取：只查指定 ID，跨根取新标题，缺时间列兼容，不读取注释和正文", { skip: !getDatabaseSync() }, () => {
  const dir = makeTmpDir("agp-title-only-");
  const roots = ["ide", "desktop"].map((name) => ({ dir: path.join(dir, name), hostSource: name }));
  const DatabaseSync = getDatabaseSync();
  try {
    for (const [i, root] of roots.entries()) {
      fs.mkdirSync(root.dir, { recursive: true });
      const db = new DatabaseSync(path.join(root.dir, "conversation_summaries.db"));
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, last_modified_time TEXT, preview TEXT, workspace_uris TEXT)");
      const add = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)");
      add.run("session-1", i ? "New title\ncontinued" : "Old title", i ? "2026-12-05T10:00:00Z" : "2026-12-01T10:00:00Z", "PRIVATE-PREVIEW", "PRIVATE-PATH");
      add.run("session-2", "T".repeat(200), "", "PRIVATE-PREVIEW", "PRIVATE-PATH");
      add.run("unselected", "PRIVATE-TITLE", "", "PRIVATE-PREVIEW", "PRIVATE-PATH");
      db.close();
    }
    const originalRead = fs.readFileSync;
    let result;
    try {
      fs.readFileSync = function(file, ...args) {
        if (String(file).startsWith(dir)) throw new Error("只允许 SQLite 摘要列，不读取其他文件");
        return originalRead.call(this, file, ...args);
      };
      result = readSessionTitles(roots, ["session-1", "session-2", "session-1", "../escape", "' OR 1=1 --"]);
    } finally { fs.readFileSync = originalRead; }
    assert.deepEqual(Object.keys(result).sort(), ["session-1", "session-2"]);
    assert.equal(result["session-1"], "New title continued");
    assert.equal(result["session-2"].length, 160);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    assert.deepEqual({ ...readSessionTitles(roots, []) }, {});
    const db = new DatabaseSync(path.join(roots[1].dir, "conversation_summaries.db"));
    db.exec("DROP TABLE conversation_summaries; CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT)");
    db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run("legacy-1", "Legacy title");
    db.close();
    assert.equal(readSessionTitles(roots, ["legacy-1"])["legacy-1"], "Legacy title");
  } finally {
    if (path.dirname(path.resolve(dir)) === path.resolve(os.tmpdir()) && path.basename(dir).startsWith("agp-title-only-")) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** 构造测试用最小 Protobuf Varint 编码 */
function encodeVarint(val) {
  let n = BigInt(val);
  const bytes = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    bytes.push(b);
  } while (n > 0n);
  return Buffer.from(bytes);
}

function encodeTag(fieldNum, wireType) {
  return encodeVarint((fieldNum << 3) | wireType);
}

function encodeBytesField(fieldNum, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
  return Buffer.concat([encodeTag(fieldNum, 2), encodeVarint(buf.length), buf]);
}

function encodeVarintField(fieldNum, val) {
  return Buffer.concat([encodeTag(fieldNum, 0), encodeVarint(val)]);
}

function buildSyntheticGenMetadata({ input, output, cacheRead, ttftMs, decodeMs, modelSlug, cascadeId }) {
  const usage = Buffer.concat([
    encodeVarintField(2, input),
    encodeVarintField(3, output),
    encodeVarintField(5, cacheRead),
  ]);
  const dur = (ms) => Buffer.concat([
    encodeVarintField(1, Math.floor(ms / 1000)),
    encodeVarintField(2, Math.round((ms % 1000) * 1e6)),
  ]);
  const metaEntry = Buffer.concat([
    encodeBytesField(1, "cascade_id"),
    encodeBytesField(2, cascadeId),
  ]);
  const inner = Buffer.concat([
    encodeBytesField(4, usage),
    encodeBytesField(11, dur(ttftMs)),
    encodeBytesField(12, dur(decodeMs)),
    encodeBytesField(19, modelSlug),
    encodeBytesField(20, metaEntry),
  ]);
  return encodeBytesField(1, inner);
}

test("Protobuf gen_metadata 解码器准确提取数字、耗时与来源键，且过滤分叉父会话记录", () => {
  const blob = buildSyntheticGenMetadata({
    input: 1200,
    output: 350,
    cacheRead: 4800,
    ttftMs: 420,
    decodeMs: 980,
    modelSlug: "gemini-3.1-pro",
    cascadeId: "sess-1",
  });
  const decoded = decodeGenMetadataBlob(blob, 0);
  assert.equal(decoded.inputTokens, 1200);
  assert.equal(decoded.outputTokens, 350);
  assert.equal(decoded.cacheReadTokens, 4800);
  assert.equal(decoded.ttftMs, 420);
  assert.equal(decoded.decodeMs, 980);
  assert.equal(decoded.latencyMs, 1400);
  assert.equal(decoded.model, "gemini-3.1-pro");
  assert.equal(decoded.originCascadeId, "sess-1");
});

test("SessionReader 支持合成 SQLite 与 transcript.jsonl 回退，且绝不泄露正文/提示词", () => {
  const root = makeTmpDir("agp-reader-");
  try {
    const ideRoot = path.join(root, "antigravity-ide");
    const desktopRoot = path.join(root, "antigravity");
    fs.mkdirSync(path.join(ideRoot, "brain", "sess-jsonl", ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(ideRoot, "annotations"), { recursive: true });
    fs.writeFileSync(path.join(ideRoot, "annotations", "sess-jsonl.pbtxt"), 'title: "合成 JSONL 会话"\n', "utf8");
    // 刻意写入敏感正文 content/thinking/lastUserInput，确认读取器严格丢弃
    const secretLine = JSON.stringify({
      type: "PLANNER_RESPONSE",
      status: "DONE",
      model: "gemini-3.1-flash",
      created_at: "2026-11-28T10:00:00Z",
      input_tokens: 500,
      output_tokens: 120,
      cache_read_tokens: 1500,
      content: "TOP_SECRET_REPLY_BODY",
      thinking: "TOP_SECRET_THINKING",
      lastUserInput: "TOP_SECRET_USER_PROMPT",
    });
    fs.writeFileSync(
      path.join(ideRoot, "brain", "sess-jsonl", ".system_generated", "logs", "transcript.jsonl"),
      `${secretLine}\n{broken json line\n`,
      "utf8",
    );

    const DatabaseSync = getDatabaseSync();
    if (DatabaseSync) {
      fs.mkdirSync(path.join(desktopRoot, "conversations"), { recursive: true });
      const sumDb = new DatabaseSync(path.join(desktopRoot, "conversation_summaries.db"));
      sumDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          status TEXT,
          last_modified_time TEXT,
          workspace_uris TEXT,
          not_fully_idle INTEGER,
          killed INTEGER,
          app_data_dir TEXT
        );
      `);
      sumDb.prepare(`INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        "sess-sql",
        "合成 SQLite 会话",
        "CASCADE_RUN_STATUS_RUNNING",
        "2026-11-28T10:05:00Z",
        JSON.stringify(["file:///E:/Workspace/demo-repo"]),
        1,
        0,
        "antigravity",
      );
      sumDb.close();

      const convDb = new DatabaseSync(path.join(desktopRoot, "conversations", "sess-sql.db"));
      convDb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
      const ownBlob = buildSyntheticGenMetadata({
        input: 800, output: 200, cacheRead: 3200, ttftMs: 300, decodeMs: 700,
        modelSlug: "gemini-3.1-pro", cascadeId: "sess-sql",
      });
      // 模拟分叉克隆自父会话的记录，必须被过滤掉
      const parentClonedBlob = buildSyntheticGenMetadata({
        input: 99999, output: 9999, cacheRead: 99999, ttftMs: 50, decodeMs: 50,
        modelSlug: "gemini-3.1-pro", cascadeId: "parent-other",
      });
      convDb.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(0, parentClonedBlob, parentClonedBlob.length);
      convDb.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(1, ownBlob, ownBlob.length);
      convDb.close();
    }

    const reader = new SessionReader({
      roots: [
        { hostSource: "desktop", dir: desktopRoot },
        { hostSource: "ide", dir: ideRoot },
      ],
    });
    const candidates = reader.listCandidates();
    assert.ok(candidates.some((c) => c.sessionId === "sess-jsonl" && c.hostSource === "ide"));

    const jsonlSnap = reader.readSessionSnapshot("ide", "sess-jsonl");
    // 数值面板保留已确认的运行态，但不打开聊天日志、注释或跨宿主的同名文件。
    const strict = new SessionReader({ roots: reader.roots, metadataOnly: true });
    const originalRead = fs.readFileSync;
    const bodyReads = [];
    try {
      fs.readFileSync = function (file, ...args) {
        if (/transcript.jsonl$|.pbtxt$/i.test(String(file))) bodyReads.push(String(file));
        return originalRead.call(fs, file, ...args);
      };
      const strictCandidates = strict.listCandidates();
      assert.equal(strict.readSessionSnapshot("ide", "sess-jsonl"), null);
      if (DatabaseSync) {
        assert.equal(strictCandidates.find((c) => c.sessionId === "sess-sql").status, "active");
        assert.equal(strict.readSessionSnapshot("ide", "sess-sql"), null);
        assert.equal(strict.readSessionSnapshot("desktop", "sess-sql").totals.inputTokens, 800);
        assert.ok(strictCandidates.every((c) => !c.displayName.includes("合成")));
      }
    } finally { fs.readFileSync = originalRead; }
    assert.deepEqual(bodyReads, []);
    assert.equal(jsonlSnap.totals.inputTokens, 500);
    assert.equal(jsonlSnap.totals.outputTokens, 120);
    assert.equal(jsonlSnap.totals.cacheReadTokens, 1500);
    assert.equal(jsonlSnap.totals.cacheHitRate, 75);
    assert.equal(jsonlSnap.coverage, "partial");
    assert.equal(jsonlSnap.dataSource, "transcript-jsonl");
    const serialized = JSON.stringify(jsonlSnap);
    assert.equal(serialized.includes("TOP_SECRET"), false, "快照中绝不得泄露提示词或回复正文");

    if (DatabaseSync) {
      const sqlSnap = reader.readSessionSnapshot("desktop", "sess-sql");
      assert.equal(sqlSnap.totals.inputTokens, 800);
      assert.equal(sqlSnap.totals.outputTokens, 200);
      assert.equal(sqlSnap.totals.cacheReadTokens, 3200);
      assert.equal(sqlSnap.totals.requestCount, 1, "分叉克隆的父会话记录应被剔除");
      assert.equal(sqlSnap.coverage, "full");
      assert.equal(sqlSnap.workspaceName, "demo-repo");

      // 回归验证：若 desktop/conversation_summaries.db 跨索引了物理位于 antigravity-ide/conversations/ 的会话，
      // 应归属到真实物理宿主 ide，绝不产生 desktop::<id> 与 ide::<id> 重复候选项
      fs.mkdirSync(path.join(ideRoot, "conversations"), { recursive: true });
      const ideConvDb = new DatabaseSync(path.join(ideRoot, "conversations", "sess-ide-only.db"));
      ideConvDb.exec("CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);");
      const ideBlob = buildSyntheticGenMetadata({
        input: 320, output: 80, cacheRead: 960, ttftMs: 120, decodeMs: 280,
        modelSlug: "gemini-3.1-pro", cascadeId: "sess-ide-only",
      });
      ideConvDb.prepare("INSERT INTO gen_metadata VALUES (?, ?, ?)").run(0, ideBlob, ideBlob.length);
      ideConvDb.close();

      const sumDb2 = new DatabaseSync(path.join(desktopRoot, "conversation_summaries.db"));
      sumDb2.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
        "sess-ide-only",
        "IDE 跨索引会话",
        "CASCADE_RUN_STATUS_IDLE",
        "2026-11-28T10:06:00Z",
        "[]",
        0,
        0,
        "", // 故意留空 app_data_dir，验证物理目录反查去重
      );
      sumDb2.close();

      const dedupList = reader.listCandidates().filter((c) => c.sessionId === "sess-ide-only");
      assert.equal(dedupList.length, 1, "同一物理会话不得同时出现在 desktop 与 ide 两条候选项中");
      assert.equal(dedupList[0].hostSource, "ide");
      assert.equal(dedupList[0].displayName, "IDE 跨索引会话");
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
