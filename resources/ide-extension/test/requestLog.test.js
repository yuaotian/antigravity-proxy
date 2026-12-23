// 请求级日志（request-log.js）单测：按天追加与读回、脱敏、保留 7 天、单日上限裁剪、关键字搜索、参数校验、写入失败不抛。
// 运行：node --test resources/ide-extension/test/requestLog.test.js
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const Log = require("../../shared/request-log.js");

// 测试结束统一删除临时目录
const TMP_DIRS = [];
process.on("exit", () => {
  for (const d of TMP_DIRS) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 被占用时忽略 */ } }
});
function tmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(d);
  return d;
}

const ID1 = "0123456789abcdef";
const ID2 = "fedcba9876543210";
/** 固定基准时间：本地 2026-12-05 10:00 */
const T0 = new Date(2026, 11, 5, 10, 0, 0).getTime();
const TODAY = "20261205";

/** 一条示例记录（at 默认基准时间） */
function rec(over = {}) {
  return {
    id: ID1, at: T0 - 1000, endAt: T0, sid: "", src: "ide", kind: "optimizer", provider: "custom",
    model: "m-1", protocol: "openai", host: "api.example.com", status: 200, ok: true, err: "",
    req: { system: "SYSTEM", messages: [{ role: "user", content: "hi" }], body: '{"model":"m-1"}' },
    res: { text: "hello", truncated: false, sse: null },
    usage: { input: 1, output: 2, cache: 3, thinking: 4 }, conv: "abc123def456", turn: 2,
    ...over,
  };
}

test("请求日志：按天追加与读回，字段固定（多余字段丢弃），days / list / item 一致", () => {
  const home = tmpDir("agp-reqlog-");
  let t = T0;
  const book = Log.createRequestLog({ home, now: () => t });
  assert.equal(path.basename(book.dir), "request-log");

  const id = book.append(rec({ junk: "x", usage: { input: 1, output: 2 } }));
  assert.equal(id, ID1, "传入合法 id 时原样返回");
  assert.deepEqual(fs.readdirSync(book.dir), [`${TODAY}.jsonl`], "文件名是本地时区日期键");

  const item = book.item(TODAY, ID1);
  assert.deepEqual(Object.keys(item), ["v", "t", "id", "at", "endAt", "sid", "src", "kind", "provider", "model", "protocol", "host", "status", "ok", "err", "req", "res", "usage", "conv", "turn"]);
  assert.equal(item.junk, undefined);
  assert.equal(item.v, 1);
  assert.equal(item.t, "req");
  assert.equal(item.endAt, T0);
  assert.deepEqual(item.req.messages, [{ role: "user", content: "hi" }]);
  assert.equal(item.res.text, "hello");
  assert.deepEqual(item.usage, { input: 1, output: 2, cache: 0, thinking: 0 }, "缺失的用量字段记 0");

  // 天数汇总：条数与字节
  const days = book.days();
  assert.equal(days.length, 1);
  assert.equal(days[0].date, TODAY);
  assert.equal(days[0].count, 1);
  assert.ok(days[0].bytes > 0);

  // 第二条：id 不合法时自动生成 16 位 hex；列表新的在前
  t += 1000;
  const id2 = book.append(rec({ id: "zzz", at: t }));
  assert.match(id2, /^[0-9a-f]{16}$/);
  const rows = book.list(TODAY);
  assert.deepEqual(rows.map((r) => r.id), [id2, ID1]);
  assert.equal(rows[0].ms, 0);
  assert.equal(rows[0].turn, 2);
  assert.equal(rows[0].conv, "abc123def456");

  // endAt 为空时 ms 为 null
  book.append(rec({ id: ID2, at: t + 1000, endAt: null }));
  assert.equal(book.list(TODAY)[0].endAt, null);
  assert.equal(book.list(TODAY)[0].ms, null);
});

test("脱敏：Bearer / sk- / apiKey / api-key 头整条替换，记录里不残留任何凭据片段", () => {
  const cases = [
    "Authorization: Bearer sk-live-abcdef123456",
    '{"apiKey":"sk-proj-abcdef123456"}',
    '"api_key": "AIzaSyABCDEF123456"',
    "x-api-key: sk-abcdef123456",
    "X-Api-Key: abcdef123456",
    "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
    "sk-abcdef123456",
  ];
  for (const raw of cases) {
    const out = Log.redact(raw);
    assert.equal(/sk-live|sk-proj|sk-abcdef|AIzaSy|eyJhbGci|abcdef123456/i.test(out), false, `${raw} → ${out}`);
    assert.ok(out.includes("[已脱敏]"), `${raw} → ${out}`);
  }
  // 普通文本原样保留（不误伤 model、messages 这类词）
  assert.equal(Log.redact("model=m-1 messages=[user] 普通文本"), "model=m-1 messages=[user] 普通文本");

  // 落盘的一条记录：系统提示词、消息、请求体、响应正文里的凭据都被替换
  const home = tmpDir("agp-reqlog-redact-");
  const book = Log.createRequestLog({ home, now: () => T0 });
  book.append(rec({
    req: {
      system: "key: Authorization: Bearer sk-live-zzz999 系统提示词",
      messages: [{ role: "user", content: "把 apiKey=sk-proj-zzz888 填进去" }],
      body: '{"model":"m","apiKey":"sk-proj-zzz888","messages":[{"role":"user","content":"Bearer sk-live-zzz999"}]}',
    },
    res: { text: "结果：已记录 sk-abcdef999 与 x-api-key: zzz777", truncated: false, sse: null },
  }));
  const item = book.item(TODAY, ID1);
  const dump = JSON.stringify(item);
  for (const secret of ["sk-live-zzz999", "sk-proj-zzz888", "sk-abcdef999", "zzz777", "Bearer sk-live"]) {
    assert.equal(dump.includes(secret), false, secret);
  }
  // 正文的其余部分仍然保留（日志依然可读）
  assert.ok(item.req.system.includes("系统提示词"));
  assert.ok(item.res.text.includes("结果"));
});

test("#228：认证头先脱敏整段，普通 Basic 说明、相邻参数和下一行保留", () => {
  for (const header of ["Authorization: Bearer ab", "proxy-authorization=basic A+/=", "AUTHORIZATION:\tBasic\tZg==", "X-Api-Key: Bearer abcd", 'Authorization: Basic "AUTH_MARK"']) {
    assert.equal(Log.redact("curl -H '" + header + "' URL"), "curl -H '[已脱敏]' URL");
  }
  assert.equal(Log.redact("Basic setup and Basic authentication"), "Basic setup and Basic authentication");
  assert.equal(Log.redact("Cookie: sid=ONE; pref=TWO; auth=THREE\r\nAccept: text/plain"), "[已脱敏]\r\nAccept: text/plain");
  assert.equal(Log.redact("Set-Cookie: sid=ONE; Path=/; HttpOnly\nOK"), "[已脱敏]\nOK");
  for (const quote of ['"', "'"]) {
    const command = "curl -H " + quote + "Cookie: sid=ONE; b=TWO" + quote + " URL";
    const expected = "curl -H " + quote + "[已脱敏]" + quote + " URL";
    assert.equal(Log.redact(command), expected);
    assert.equal(JSON.parse(Log.redact(JSON.stringify({ command }))).command, expected);
  }
  assert.equal(Log.redact('Cookie: sid="ONE"; b=TWO'), "[已脱敏]");
  assert.equal(Log.redact("password: PASS next"), "[已脱敏] next");
  const prompt = JSON.stringify({ text: "Cookie: sid=ONE; auth=TWO", next: "Basic setup" });
  assert.deepEqual(JSON.parse(Log.redact(prompt)), { text: "[已脱敏]", next: "Basic setup" });
  const headers = JSON.stringify({ Authorization: "Basic AUTH_MARK", Cookie: "sid=ONE; auth=TWO", password: 'foo"PASS' });
  const serialized = JSON.stringify({ prompt: headers, model: "keep" });
  for (const raw of [headers, serialized, "prompt: " + serialized, '{"Authorization":"Basic AUTH_MARK', serialized.slice(0, serialized.indexOf("PASS") + 4)]) {
    const out = Log.redact(raw);
    assert.doesNotMatch(out, /AUTH_MARK|ONE|TWO|PASS/);
    assert.match(out, /已脱敏/);
    if (raw.includes("keep")) assert.match(out, /keep/);
  }
});

test("#228：请求与响应四处正文写入前脱敏，检查 JSONL 原文、摘要和详情", () => {
  const home = tmpDir("agp-reqlog-auth-");
  const book = Log.createRequestLog({ home, now: () => T0 });
  for (const [id, scheme] of [[ID1, "Bearer"], [ID2, "Basic"]]) {
    const auth = "Authorization: " + scheme + " SYNTHETIC_AUTH_123+/=";
    const text = auth + "\r\nCookie: sid=SYNTHETIC_FIRST; theme=SYNTHETIC_LAST\nBasic setup";
    book.append(rec({ id, req: { system: text, messages: [{ role: "user", content: text }], body: JSON.stringify({ prompt: text }) }, res: { text } }));
    const item = book.item(TODAY, id);
    for (const value of [item.req.system, item.req.messages[0].content, item.req.body, item.res.text]) {
      assert.doesNotMatch(value, /SYNTHETIC_/);
      assert.match(value, /Basic setup/);
      assert.match(value, /已脱敏/);
    }
  }
  for (const dir of [book.dir, book.metadataDir]) {
    const raw = fs.readFileSync(path.join(dir, TODAY + ".jsonl"), "utf8");
    assert.equal(raw.trim().split("\n").length, 2);
    assert.doesNotMatch(raw, /SYNTHETIC_/);
  }
});

test("正文保留 7 天、摘要保留 30 天：清理旧正文前补齐旧版元数据", () => {
  const home = tmpDir("agp-reqlog-keep-");
  let t = T0;
  const book = Log.createRequestLog({ home, now: () => t });
  book.append(rec({ at: T0 }));

  // 手工造一个 7 天前的整天文件（今天 12-05 → 11-28 已超期）
  const staleKey = Log.dateKey(T0 - 7 * 86400000);
  const staleFile = path.join(book.dir, `${staleKey}.jsonl`);
  fs.writeFileSync(staleFile, `${JSON.stringify({ v: 1, t: "req", id: ID2, at: T0 - 7 * 86400000, res: { text: "STALE-BODY" } })}\n`);
  // 正文超期但尚未清理迁移：仍在 30 天摘要窗口内，清理前后都应可见，且只暴露摘要、不参与正文搜索
  assert.deepEqual(book.days().map((d) => d.date), [TODAY, staleKey], "清理前也按摘要计数，不出现「写入后才冒出来」");
  assert.equal(book.list(staleKey)[0].bodyAvailable, false);
  assert.equal(book.list(staleKey, { q: "STALE-BODY" }).length, 0, "超期正文不参与关键字搜索");
  assert.equal(book.item(staleKey, ID2), null);

  // 8 天前的记录只保留元数据，不新建正文文件。
  const oldKey = Log.dateKey(T0 - 8 * 86400000);
  book.append(rec({ id: ID2, at: T0 - 8 * 86400000 }));
  assert.equal(fs.existsSync(path.join(book.dir, `${oldKey}.jsonl`)), false);
  assert.equal(book.list(oldKey).length, 1);
  assert.equal(book.list(oldKey)[0].bodyAvailable, false);
  assert.equal(book.item(oldKey, ID2), null);

  // 清理每 10 分钟一次：推进时间后再写一条，7 天前的文件被删除
  t += 11 * 60000;
  book.append(rec({ id: ID2, at: t }));
  assert.equal(fs.existsSync(staleFile), false);
  assert.deepEqual(book.days().map((d) => d.date), [TODAY, staleKey, oldKey]);
  assert.equal(book.list(staleKey)[0].bodyAvailable, false, "删除旧版正文前应先保存其元数据");
});

test("滚动 30 个自然日：正文到期后数值、计数与长度仍可读，摘要中没有正文", () => {
  const home = tmpDir("agp-reqlog-meta-");
  let t = T0;
  const book = Log.createRequestLog({ home, now: () => t });
  book.append(rec({ at: t, req: { system: "PRIVATE-SYSTEM", messages: [{ role: "user", content: "PRIVATE-INPUT" }], body: "PRIVATE-BODY" },
    res: { text: "PRIVATE-REPLY", truncated: true, sse: null } }));
  const file = path.join(book.metadataDir, TODAY + ".jsonl");
  const metadata = fs.readFileSync(file, "utf8");
  assert.deepEqual(book.coverage(), { since: TODAY });
  assert.doesNotMatch(metadata, /PRIVATE-|\"system\"|\"content\"|\"text\"/);
  t += 8 * 86400000;
  assert.deepEqual(book.coverage(), { since: TODAY }, "重载和时间推进不重置采集起点");
  assert.equal(book.item(TODAY, ID1), null, "正文即使尚未物理清理也不返回");
  const row = book.list(TODAY)[0];
  assert.equal(row.bodyAvailable, false);
  assert.deepEqual(row.usage, { input: 1, output: 2, cache: 3, thinking: 4 });
  assert.deepEqual(row.req, { systemChars: 14, messages: 1, bodyChars: 12 });
  assert.equal(row.res.chars, 13);
  assert.equal(row.res.truncated, true);
  book.append(rec({ id: ID2, at: t }));
  assert.equal(fs.existsSync(path.join(book.dir, TODAY + ".jsonl")), false);
  assert.equal(book.days().find((d) => d.date === TODAY).count, 1);
  t = T0 + 29 * 86400000;
  assert.equal(book.list(TODAY).length, 1, "第 30 个自然日仍在窗口内");
  t = T0 + 30 * 86400000;
  assert.deepEqual(book.list(TODAY), []);
  book.append(rec({ id: ID2, at: t }));
  assert.equal(fs.existsSync(file), false, "第 31 个自然日清理元数据");
});

test("升级与并存写入：旧正文、新索引去重计数，损坏行跳过，标题只批量查询返回的行", () => {
  const home = tmpDir("agp-reqlog-legacy-");
  const book = Log.createRequestLog({ home, now: () => T0 });
  fs.mkdirSync(book.dir, { recursive: true });
  fs.writeFileSync(path.join(book.dir, TODAY + ".jsonl"), JSON.stringify(Log.normalizeEntry(rec({ sid: "session-1" }), ID1, T0)) + "\n");
  book.append(rec({ id: ID2, sid: "session-2", at: T0 }));
  fs.appendFileSync(path.join(book.metadataDir, TODAY + ".jsonl"), "{broken\n");
  assert.equal(book.days()[0].count, 2);
  let queried = null;
  const rows = book.list(TODAY, { limit: 1, titles: (ids) => { queried = ids; return { "session-2": "Title only" }; } });
  assert.deepEqual(queried, ["session-2"]);
  assert.equal(rows[0].title, "Title only");
  assert.equal(rows[0].bodyAvailable, true);
  assert.doesNotMatch(fs.readFileSync(path.join(book.metadataDir, TODAY + ".jsonl"), "utf8"), /SYSTEM|hello|\"content\"/);
});

test("单日上限：超出时只保留最新的部分（临时文件 + rename），没有残留", () => {
  const home = tmpDir("agp-reqlog-trim-");
  const book = Log.createRequestLog({ home, now: () => T0, maxBytes: 4096 });
  const ids = [];
  for (let i = 1; i <= 40; i++) {
    const id = i.toString(16).padStart(16, "0");
    ids.push(id);
    book.append(rec({ id, at: T0 + i, req: { system: "S".repeat(400), messages: [], body: "" } }));
  }
  const file = path.join(book.dir, `${TODAY}.jsonl`);
  assert.ok(fs.statSync(file).size <= 4096, `文件 ${fs.statSync(file).size} 字节`);
  const rows = book.list(TODAY, { limit: 500 });
  assert.ok(rows.length > 0 && rows.length < 40, `保留 ${rows.length} 条`);
  // 保留的是最新的
  assert.equal(rows[0].id, ids[ids.length - 1]);
  assert.deepEqual(fs.readdirSync(book.dir).filter((n) => n.endsWith(".tmp")), []);
});

test("关键字搜索：model / host / 错误码 / 响应正文 / 系统提示词里不区分大小写匹配，返回摘要不含正文", () => {
  const home = tmpDir("agp-reqlog-q-");
  const book = Log.createRequestLog({ home, now: () => T0 });
  book.append(rec({ id: ID1, sid: "sess-aaaaaa", model: "DeepSeek-V4", at: T0 - 2000, res: { text: "AuthFailed 401", truncated: false, sse: null }, req: { system: "PROMPT-TEXT-UNIQUE", messages: [], body: '{"a":1}' } }));
  book.append(rec({ id: ID2, sid: "sess-bbbbbb", model: "gemini", at: T0 - 1000, status: 500, ok: false, err: "rateLimited", host: "gw.internal", res: { text: "boom", truncated: false, sse: { events: 3, firstAt: T0 - 900, lastAt: T0 - 800, done: true } } }));

  assert.deepEqual(book.list(TODAY, { q: "deepseek" }).map((r) => r.id), [ID1]);
  assert.deepEqual(book.list(TODAY, { q: "AUTHFAILED" }).map((r) => r.id), [ID1], "命中响应正文");
  assert.deepEqual(book.list(TODAY, { q: "prompt-text" }).map((r) => r.id), [ID1], "命中系统提示词");
  assert.deepEqual(book.list(TODAY, { q: "GW.INTERNAL" }).map((r) => r.id), [ID2], "命中主机名");
  assert.deepEqual(book.list(TODAY, { q: "ratelimited" }).map((r) => r.id), [ID2], "命中错误码");
  assert.deepEqual(book.list(TODAY, { q: "nope" }), []);

  // 摘要行不含正文，只给长度与 SSE 统计
  const rows = book.list(TODAY, { q: "gemini" });
  const dump = JSON.stringify(rows);
  assert.equal(dump.includes("boom"), false);
  assert.equal(dump.includes("PROMPT-TEXT-UNIQUE"), false);
  assert.deepEqual(rows[0].res, { chars: 4, truncated: false, sse: { events: 3, firstAt: T0 - 900, lastAt: T0 - 800, done: true } });
  assert.deepEqual(rows[0].req, { systemChars: 6, messages: 1, bodyChars: 15 });
  assert.ok(rows[0].req.systemChars > 0);

  // sid / ok / limit 过滤
  assert.deepEqual(book.list(TODAY, { sid: "sess-aaaaaa" }).map((r) => r.id), [ID1]);
  assert.deepEqual(book.list(TODAY, { ok: false }).map((r) => r.id), [ID2]);
  assert.deepEqual(book.list(TODAY, { ok: true }).map((r) => r.id), [ID1]);
  assert.equal(book.list(TODAY, { limit: 1 }).length, 1);
});

test("参数校验与写入失败：非法日期 / id 返回空，写不进去只记日志、不抛", () => {
  const home = tmpDir("agp-reqlog-bad-");
  const book = Log.createRequestLog({ home, now: () => T0 });
  assert.deepEqual(book.days(), []);
  assert.deepEqual(book.list("2026-12-05"), [], "只接受 YYYYMMDD");
  assert.deepEqual(book.list("../../etc"), []);
  assert.deepEqual(book.list(""), []);
  assert.equal(book.item("20261205", "zz"), null);
  assert.equal(book.item("bad", ID1), null);
  assert.equal(book.item(TODAY, ID1), null, "文件不存在");

  // 写入失败：home 指向一个普通文件，mkdirSync 必然失败，只记日志
  const logs = [];
  const blocked = path.join(home, "blocked");
  fs.writeFileSync(blocked, "x");
  const broken = Log.createRequestLog({ home: blocked, now: () => T0, log: (level, text) => logs.push([level, text]) });
  const id = broken.append(rec({ at: T0 }));
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal(logs.length, 1);
  assert.equal(logs[0][0], "warn");
  assert.ok(logs[0][1].includes("请求日志写入失败"));
  // 空记录也不抛
  assert.match(broken.append(null), /^[0-9a-f]{16}$/);
});
