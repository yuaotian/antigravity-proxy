// DLL 加载状态读取与提示判定单测：只读临时目录里的假状态文件，不依赖 vscode
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const L = require("../lib/loadStatus.js");

const ID = "C:/x/version.dll|size=0:1|mtime=2:3";
const body = (o) => JSON.stringify({ v: 1, identity: ID, success: true, pid: 42, process: "Antigravity IDE.exe", time: 1000, ...o });

test("解析：合法记录通过；版本不对、字段缺失或类型错误一律拒绝；BOM 与异常 pid 可容忍", () => {
  assert.deepEqual(L.parseLoadStatus(body({})), { identity: ID, success: true, pid: 42, process: "Antigravity IDE.exe", time: 1000 });
  assert.equal(L.parseLoadStatus("\uFEFF" + body({})).identity, ID);
  assert.equal(L.parseLoadStatus(body({ pid: "x" })).pid, 0);
  assert.equal(L.parseLoadStatus(body({ process: 5 })).process, "");
  for (const bad of [body({ v: 2 }), body({ identity: "" }), body({ identity: 5 }), body({ success: "yes" }), body({ time: "1" }), body({ time: -1 }), "garbage", "null", "[]", ""]) {
    assert.equal(L.parseLoadStatus(bad), null, bad);
  }
});

test("读取：多个候选目录取时间最新的；缺失、损坏、过大的文件跳过", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agp-load-status-"));
  try {
    const mk = (name, text) => {
      const d = path.join(root, name);
      fs.mkdirSync(d, { recursive: true });
      if (text !== null) fs.writeFileSync(path.join(d, L.FILE_NAME), text);
      return d;
    };
    const older = mk("older", body({ time: 1000 }));
    const newer = mk("newer", body({ time: 2000, success: false }));
    const empty = mk("empty", null);
    const broken = mk("broken", "{not json");
    // 过大的文件即使时间戳最新也必须被跳过
    const huge = mk("huge", body({ time: 9999, pad: "x".repeat(20000) }));
    const missing = path.join(root, "missing");
    const got = L.readLoadStatus([older, missing, empty, broken, huge, newer]);
    assert.equal(got.time, 2000);
    assert.equal(got.success, false);
    assert.equal(L.readLoadStatus([missing, empty, broken, huge]), null);
    assert.equal(L.readLoadStatus([]), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("判定：成功按 DLL 版本只提示一次，失败按时间戳每个新状态提示一次，互不影响", () => {
  assert.equal(L.decideNotice(null, {}), null);
  const ok = L.parseLoadStatus(body({}));
  const first = L.decideNotice(ok, undefined);
  assert.equal(first.kind, "success");
  assert.deepEqual(first.seen, { identity: ID });
  assert.equal(L.decideNotice(ok, first.seen), null, "同一版本不再提示");
  const upgraded = L.parseLoadStatus(body({ identity: ID + "|new", time: 3000 }));
  assert.equal(L.decideNotice(upgraded, first.seen).kind, "success", "换了新版 DLL 再提示一次");

  const fail = L.parseLoadStatus(body({ success: false, time: 5000 }));
  const f1 = L.decideNotice(fail, first.seen);
  assert.equal(f1.kind, "failure");
  assert.deepEqual(f1.seen, { identity: ID, failTime: 5000 }, "失败不清掉成功记录");
  assert.equal(L.decideNotice(fail, f1.seen), null, "同一次失败不重复提示");
  const f2 = L.parseLoadStatus(body({ success: false, time: 6000 }));
  assert.equal(L.decideNotice(f2, f1.seen).kind, "failure", "新的失败状态再提示");
  assert.equal(L.decideNotice(ok, f1.seen), null, "失败之后恢复成功，已提示过的版本不再重复");
  // 损坏的记录当作没有
  assert.equal(L.decideNotice(ok, "oops").kind, "success");
});
