// N-01 桌面 MCP 插件检测与确认式补齐单测：全部使用临时 HOME 与假 agy，不触碰真实用户目录
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Deploy = require("../lib/desktopPluginDeploy.js");

const tmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

/** 构造最小可安装的桌面插件源目录 */
function makeSrc(root) {
  const src = path.join(root, "src");
  fs.mkdirSync(path.join(src, "shared"), { recursive: true });
  fs.writeFileSync(path.join(src, "plugin.json"), "{}");
  fs.writeFileSync(path.join(src, "server.js"), "// server");
  fs.writeFileSync(path.join(src, "shared", "a.js"), "// a");
  return src;
}

test("N-01 检测：插件目录存在即已安装；无 agy 且目录缺失为未安装", async () => {
  const home = tmp("agp-n01-det-");
  try {
    assert.deepEqual(await Deploy.detectDesktopPlugin({ home, agyPath: "" }), { installed: false, via: "" });
    const dir = path.join(Deploy.pluginsDir(home), Deploy.PLUGIN_NAME);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "plugin.json"), "{}");
    assert.deepEqual(await Deploy.detectDesktopPlugin({ home, agyPath: "" }), { installed: true, via: "dir" });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("N-01 检测：目录缺失时用 agy plugin list 兜底", async () => {
  const home = tmp("agp-n01-list-");
  try {
    const calls = [];
    const runAgy = async (_agy, args) => {
      calls.push(args.join(" "));
      return { ok: true, output: JSON.stringify([{ name: Deploy.PLUGIN_NAME }]) };
    };
    assert.deepEqual(await Deploy.detectDesktopPlugin({ home, agyPath: "agy.exe", runAgy }), { installed: true, via: "agy" });
    assert.deepEqual(calls, ["plugin list --json"]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("N-01 安装：缺少源包返回 noSource", async () => {
  const home = tmp("agp-n01-nosrc-");
  try {
    const r = await Deploy.installDesktopPlugin({ srcDir: path.join(home, "missing"), home, agyPath: "" });
    assert.deepEqual(r, { ok: false, reason: "noSource" });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("N-01 安装：有 agy 时先 validate --strict 再 install，且不直接写插件目录", async () => {
  const root = tmp("agp-n01-agy-");
  try {
    const home = path.join(root, "home");
    fs.mkdirSync(home);
    const src = makeSrc(root);
    const calls = [];
    const runAgy = async (_agy, args) => {
      calls.push(args.join(" "));
      return { ok: args[1] !== "list", output: "" };
    };
    const r = await Deploy.installDesktopPlugin({ srcDir: src, home, agyPath: "agy.exe", runAgy });
    const stage = Deploy.stageDir(home);
    assert.deepEqual(r, { ok: true, method: "agy", copied: [] });
    assert.deepEqual(calls, ["plugin list --json", `plugin validate ${stage} --strict`, `plugin install ${stage}`]);
    assert.ok(fs.existsSync(path.join(stage, "shared", "a.js")), "stage 目录应含完整目录树");
    assert.equal(fs.existsSync(path.join(Deploy.pluginsDir(home), Deploy.PLUGIN_NAME)), false, "有 agy 时不应直接写插件目录");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("N-01 安装：validate 失败时不调用 install，也不回退拷贝", async () => {
  const root = tmp("agp-n01-bad-");
  try {
    const home = path.join(root, "home");
    fs.mkdirSync(home);
    const src = makeSrc(root);
    const calls = [];
    const runAgy = async (_agy, args) => {
      calls.push(args[1]);
      return args[1] === "validate" ? { ok: false, output: "bad manifest" } : { ok: false, output: "" };
    };
    const r = await Deploy.installDesktopPlugin({ srcDir: src, home, agyPath: "agy.exe", runAgy });
    assert.equal(r.ok, false);
    assert.equal(r.reason, "validateFailed");
    assert.match(String(r.error), /bad manifest/);
    assert.equal(calls.includes("install"), false);
    assert.equal(fs.existsSync(path.join(Deploy.pluginsDir(home), Deploy.PLUGIN_NAME)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("N-01 安装：无 agy 时只补缺拷贝，已有文件不覆盖；再次检测为已安装", async () => {
  const root = tmp("agp-n01-copy-");
  try {
    const home = path.join(root, "home");
    const src = makeSrc(root);
    const dst = path.join(Deploy.pluginsDir(home), Deploy.PLUGIN_NAME);
    fs.mkdirSync(dst, { recursive: true });
    fs.writeFileSync(path.join(dst, "server.js"), "// custom");
    const r = await Deploy.installDesktopPlugin({ srcDir: src, home, agyPath: "" });
    assert.equal(r.ok, true);
    assert.equal(r.method, "copy");
    assert.equal(fs.readFileSync(path.join(dst, "server.js"), "utf8"), "// custom", "已有文件不得被覆盖");
    assert.ok(r.copied.includes("plugin.json"));
    assert.ok(r.copied.includes("shared/a.js"));
    assert.equal(r.copied.includes("server.js"), false);
    assert.deepEqual(await Deploy.detectDesktopPlugin({ home, agyPath: "" }), { installed: true, via: "dir" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
