"use strict";

// 多账号切换保险库：纯逻辑与流程用假 PowerShell 执行器验证，不读写真实登录资料；
// 真实凭据管理器 / DPAPI 往返只在设置 AGP_TEST_WINCRED=1 时运行，且只用临时的假凭据名与临时文件。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const Vault = require("../../shared/account-vault.js");
const { accountId } = require("../../shared/account-archive.js");

const TMP = [];
process.on("exit", () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } } });
const tmpHome = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "agp-vault-")); TMP.push(d); return d; };

const token = (email, extra = {}) => JSON.stringify({ token: { access_token: "AT-" + email, token_type: "Bearer", refresh_token: "RT-SECRET-" + email, expiry: "2026-12-06T00:00:00Z" },
  auth_method: "consumer", id_token_email: email, writer_id: "writer-old", user_tier: "pro", ...extra });

/** 假执行器：按脚本特征模拟版本、读 keyring 与 DPAPI（可逆前缀，仅用于验证流程） */
function fakePs(state) {
  return async (script, input) => {
    state.calls.push(script);
    if (script.includes("VersionInfo.ProductVersion")) return { ok: true, out: state.version };
    // IDE 宿主：判断客户端是否在运行；直接执行切换脚本时模拟脚本写出 applied 状态
    if (script.includes("Get-Process -Name")) return { ok: true, out: state.clientRunning ? "1" : "0" };
    if (script.endsWith("'apply'") && state.applyDir) {
      fs.writeFileSync(path.join(state.applyDir, "switch-state.json"), JSON.stringify({ v: 1, kind: "switch", phase: state.applyPhase || "applied", step: "", targetId: state.applyTarget, fromId: "", at: 1_000_000 }));
      return { ok: true, out: "" };
    }
    if (script.includes("[AgpCred]::Read(")) return state.keyringFail ? { ok: false, out: "" } : { ok: true, out: state.keyring ? Buffer.from(state.keyring).toString("base64") : "" };
    if (script.includes("ProtectedData]::Protect(")) return { ok: true, out: Buffer.from("P:" + input).toString("base64") };
    if (script.includes("ProtectedData]::Unprotect(")) {
      const s = Buffer.from(input, "base64").toString("utf8");
      return s.startsWith("P:") ? { ok: true, out: s.slice(2) } : { ok: false, out: "" };
    }
    return { ok: false, out: "" };
  };
}
const unfake = (buf) => Buffer.from(buf.toString("utf8").slice(2), "base64").toString("utf8");

function setup(over = {}) {
  const home = tmpHome();
  const exe = path.join(home, "Antigravity.exe");
  fs.writeFileSync(exe, "fixture");
  const state = { calls: [], version: "2.38.0.0", keyring: token("a@example.com"), relaunched: [], ...over };
  let t = 1_000_000;
  const vault = Vault.createAccountVault({ home, platform: "win32", host: over.host || "desktop", now: () => t, runPs: fakePs(state),
    getClientExe: () => exe, relaunch: async (exe, hooks) => { state.relaunched.push({ exe, hooks }); return { ok: state.relaunchOk !== false }; } });
  return { home, state, vault, tick: (ms) => { t += ms; }, file: (name) => path.join(vault.dir, name) };
}

test("解析登录资料：只认 consumer + 刷新令牌；keyring 有令牌优先，否则用回退文件", () => {
  assert.equal(Vault.parseStoredToken("").reason, "empty");
  assert.equal(Vault.parseStoredToken("{bad").reason, "badJson");
  assert.equal(Vault.parseStoredToken(JSON.stringify({ token: { refresh_token: "" } })).reason, "noRefresh");
  assert.equal(Vault.parseStoredToken(token("x@e.com", { auth_method: "gcp" })).reason, "authMethod");
  assert.equal(Vault.parseStoredToken(token("X@E.com")).email, "x@e.com", "邮箱统一小写，与账号档案 ID 同口径");
  assert.equal(Vault.pickCurrent({ keyring: token("k@e.com"), file: token("f@e.com") }).email, "k@e.com");
  assert.equal(Vault.pickCurrent({ keyring: null, file: token("f@e.com") }).source, "file");
  assert.equal(Vault.pickCurrent({ keyring: null, file: null }).reason, "signedOut");
  const stripped = JSON.parse(Vault.withoutWriter(JSON.parse(token("a@e.com"))));
  assert.equal(stripped.writer_id, undefined, "应用副本去掉 writer_id，避免新进程跳过刷新落盘");
  assert.equal(stripped.user_tier, "pro", "其余字段原样保留，不按白名单重建");
  assert.equal(Vault.majorMinor("2.38.0.0"), "2.38");
});

test("门禁：没有 agy 的 IDE、非 Windows、未核验版本均不支持，状态给出原因", async () => {
  assert.equal((await setup({ host: "ide" }).vault.status()).reason, "noAgy", "IDE 切换依赖 agy 后台，没有时不提供");
  const other = setup({ version: "2.39.1.0" });
  const s = await other.vault.status();
  assert.equal(s.supported, false);
  assert.equal(s.reason, "unverifiedVersion");
  assert.equal((await other.vault.saveCurrent("a@example.com")).reason, "unverifiedVersion");
  assert.equal(other.state.calls.some((c) => c.includes("[AgpCred]::Read(")), false, "未核验版本不读取登录资料");
});

test("#214：版本读取失败可重试，原路径升级时废弃旧版本，未核验不操作登录资料", async () => {
  const home = tmpHome();
  const exe = path.join(home, "Antigravity.exe");
  fs.writeFileSync(exe, "first");
  let reads = 0, version = "";
  const vault = Vault.createAccountVault({ home, platform: "win32", getClientExe: () => exe,
    runPs: async (script) => {
      assert.match(script, /VersionInfo[.]ProductVersion/);
      reads++;
      return { ok: Boolean(version), out: version };
    } });
  assert.equal((await vault.status()).reason, "noVersion");
  assert.equal(reads, 1);
  version = "2.38.0.0";
  assert.equal((await vault.status()).supported, true);
  assert.equal((await vault.status()).version, version);
  assert.equal(reads, 2, "稳定版本避免重复启动 PowerShell");
  fs.writeFileSync(exe, "upgraded");
  version = "2.41.1.0";
  assert.equal((await vault.switchTo(accountId("b@example.com"))).reason, "unverifiedVersion");
  assert.equal((await vault.status()).version, version);
  assert.equal((await vault.restore()).reason, "unverifiedVersion");
  assert.equal(reads, 3);
  assert.equal(fs.existsSync(vault.dir), false);
});

test("#214：新客户端及 agy 仅报告版本，异常版本不按已核验前缀放行", async () => {
  for (const version of ["2.39.0", "2.40.0", "2.41.3", "2.42.0"]) {
    const s = setup({ version });
    const st = await s.vault.status();
    assert.equal(st.version, version);
    assert.equal(st.reason, "unverifiedVersion");
    assert.equal((await s.vault.saveCurrent()).reason, st.reason);
    assert.ok(s.state.calls.every((cmd) => cmd.includes("VersionInfo.ProductVersion")));
  }
  const ide = setup({ host: "ide" });
  fakeAgy(ide.home, "1.6.3");
  assert.equal((await ide.vault.status()).reason, "unverifiedVersion");
  fakeAgy(ide.home, "1.5oops");
  assert.equal((await ide.vault.status()).reason, "noVersion");
  assert.equal((await setup({ version: "2.38.0-beta" }).vault.status()).supported, false);
});

test("保存当前登录：身份不一致拒绝；保存的是去掉 writer_id 的加密副本，状态不含令牌", async () => {
  const s = setup();
  assert.equal((await s.vault.saveCurrent("other@example.com")).reason, "identityMismatch");
  const saved = await s.vault.saveCurrent("A@example.com");
  assert.equal(saved.ok, true);
  assert.equal(saved.id, accountId("a@example.com"), "与账号档案 / 实时采样同一短 ID");
  const raw = fs.readFileSync(s.file(saved.id + ".dat"));
  assert.equal(raw.includes("RT-SECRET"), false, "落盘内容是加密后的副本");
  assert.equal(JSON.parse(unfake(raw)).writer_id, undefined);
  const status = await s.vault.status("a@example.com");
  assert.deepEqual(status.saved.map((x) => x.id), [saved.id]);
  assert.equal(status.currentId, saved.id);
  assert.doesNotMatch(JSON.stringify(status), /RT-SECRET|AT-a@/);
  // 宿主资料里没有邮箱时用实时采样的邮箱；两边都没有则无法绑定
  const noMail = setup({ keyring: token("", { id_token_email: undefined }) });
  assert.equal((await noMail.vault.saveCurrent("")).reason, "noIdentity");
  assert.equal((await noMail.vault.saveCurrent("b@example.com")).id, accountId("b@example.com"));
});

test("#210：明确退出需双端缺失；回退文件异常、空文件和损坏数据不得判作退出", async () => {
  const s = setup({ keyring: null });
  assert.equal((await s.vault.saveCurrent()).reason, "signedOut");
  const file = path.join(s.home, ".gemini", Vault.FALLBACK_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "");
  assert.notEqual((await s.vault.saveCurrent()).reason, "signedOut");
  fs.writeFileSync(file, "{bad");
  assert.equal((await s.vault.saveCurrent()).reason, "badJson");
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal((await s.vault.saveCurrent()).reason, "readFailed");
  assert.equal(fs.existsSync(s.vault.dir), false);
});

test("#210：切换前身份与显式核验不一致时拒绝；确认已退出时正常切换", async () => {
  const s = setup();
  const a = accountId("a@example.com"), b = accountId("b@example.com");
  await s.vault.saveStored(JSON.parse(token("b@example.com")));
  assert.equal((await s.vault.switchTo(b, "", "")).reason, "identityMismatch");
  assert.equal((await s.vault.switchTo(b, "", b)).reason, "identityMismatch");
  assert.equal(fs.existsSync(s.file(a + ".dat")), false, "核验冲突时不自动存入新账号");
  s.state.keyring = null;
  assert.equal((await s.vault.switchTo(b, "", a)).reason, "identityMismatch");
  assert.equal(s.state.relaunched.length, 0);
  assert.equal((await s.vault.switchTo(b, "", "")).ok, true);
  assert.equal(s.state.relaunched.length, 1);
});

test("切换：先保存当前账号，再交给重启器；进行中拒绝重复切换；脚本里没有任何令牌", async () => {
  const s = setup();
  const target = accountId("b@example.com");
  assert.equal((await s.vault.switchTo(target, "a@example.com")).reason, "notSaved");
  fs.mkdirSync(s.vault.dir, { recursive: true });
  fs.writeFileSync(s.file(target + ".dat"), Buffer.from("P:" + Buffer.from(token("b@example.com")).toString("base64")));
  const r = await s.vault.switchTo(target, "a@example.com");
  assert.equal(r.ok, true);
  assert.ok(fs.existsSync(s.file(accountId("a@example.com") + ".dat")), "切换前自动保存当前账号，保证能切回");
  assert.equal(s.state.relaunched.length, 1);
  const { hooks } = s.state.relaunched[0];
  assert.match(hooks.apply, /switch\.ps1'\)\)\) 'apply'$/);
  assert.match(hooks.cancel, /'cancel'$/);
  const script = fs.readFileSync(s.file("switch.ps1"), "utf8");
  assert.doesNotMatch(script, /RT-SECRET|AT-/, "执行脚本只含路径与短 ID");
  assert.match(script, /\$step='backup'/, "切换会先备份当前两处资料");
  assert.ok(script.includes(target + ".dat"));
  const status = await s.vault.status("a@example.com");
  assert.equal(status.busy, true);
  assert.equal(status.last.phase, "pending");
  assert.equal((await s.vault.switchTo(target, "a@example.com")).reason, "busy");
  s.tick(100 * 1000);
  assert.equal((await s.vault.switchTo(accountId("a@example.com"), "a@example.com")).reason, "alreadyCurrent");
});

test("重启后核验：切到目标为 verified，否则 mismatch；结果只处理一次并按时效过期", async () => {
  const s = setup();
  const target = accountId("b@example.com");
  fs.mkdirSync(s.vault.dir, { recursive: true });
  const applied = (kind = "switch") => fs.writeFileSync(s.file("switch-state.json"), JSON.stringify({ v: 1, kind, phase: "applied", step: "", targetId: target, fromId: accountId("a@example.com"), at: 1_000_000 }));
  applied();
  assert.equal(s.vault.verify("").phase, "applied", "还没读到账号时不下结论");
  assert.equal(s.vault.verify("B@example.com").phase, "verified");
  assert.equal(s.vault.verify("a@example.com").phase, "verified", "已有结论不再改写");
  applied();
  assert.equal(s.vault.verify("a@example.com").phase, "mismatch");
  s.tick(16 * 60 * 1000);
  assert.equal(s.vault.verify("b@example.com"), null, "超过提示时长不再展示旧结果");
});

test("恢复：没有备份时拒绝；有备份时按存在与否逐项还原（去掉 writer_id），不再备份", async () => {
  const s = setup();
  assert.equal((await s.vault.restore()).reason, "noBackup");
  fs.mkdirSync(s.vault.dir, { recursive: true });
  fs.writeFileSync(s.file("backup.json"), JSON.stringify({ v: 1, fromId: accountId("a@example.com"), keyring: true, file: false, at: 1 }));
  fs.writeFileSync(s.file("backup-keyring.dat"), Buffer.from("P:" + Buffer.from(token("a@example.com")).toString("base64")));
  const r = await s.vault.restore();
  assert.equal(r.ok, true);
  assert.equal(JSON.parse(unfake(fs.readFileSync(s.file("restore-keyring.dat")))).writer_id, undefined);
  const script = fs.readFileSync(s.file("switch.ps1"), "utf8");
  assert.doesNotMatch(script, /\$step='backup'/);
  assert.match(script, /\$fSrc=''/, "原本没有回退文件：还原时删除");
  assert.equal((await s.vault.status()).last.kind, "restore");
});

test("移除与失败路径：非法 ID、重启器拉不起来时记录失败且不卡在进行中", async () => {
  const s = setup({ relaunchOk: false });
  assert.equal(s.vault.remove("../x").reason, "badId");
  const target = accountId("b@example.com");
  fs.mkdirSync(s.vault.dir, { recursive: true });
  fs.writeFileSync(s.file(target + ".dat"), Buffer.from("P:" + Buffer.from(token("b@example.com")).toString("base64")));
  const r = await s.vault.switchTo(target, "a@example.com");
  assert.equal(r.ok, false);
  const st = await s.vault.status();
  assert.equal(st.last.phase, "failed");
  assert.equal(st.busy, false);
  assert.equal(s.vault.remove(target).ok, true);
  assert.equal(fs.existsSync(s.file(target + ".dat")), false);
  const failRead = setup({ keyringFail: true });
  assert.equal((await failRead.vault.saveCurrent("a@example.com")).reason, "readFailed");
});

/** 在临时主目录里放一个假的 agy 后台（只需文件存在与版本文件） */
function fakeAgy(home, version = "1.5.25") {
  const bin = path.join(home, ".gemini", "bin");
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, "agy.exe"), "");
  fs.writeFileSync(path.join(bin, "agy.version.json"), JSON.stringify({ version }));
}

test("IDE 宿主：agy 版本门禁；客户端运行中拒绝；否则直接写入并要求刷新窗口，脚本带结束 agy 后台一步", async () => {
  const s = setup({ host: "ide" });
  fakeAgy(s.home, "1.6.0");
  assert.equal((await s.vault.status()).reason, "unverifiedVersion");
  const ok = setup({ host: "ide" });
  fakeAgy(ok.home);
  const st = await ok.vault.status("a@example.com");
  assert.equal(st.supported, true);
  assert.equal(st.version, "1.5.25", "IDE 显示 agy 后台版本");
  const target = accountId("b@example.com");
  fs.mkdirSync(ok.vault.dir, { recursive: true });
  fs.writeFileSync(ok.file(target + ".dat"), Buffer.from("P:" + Buffer.from(token("b@example.com")).toString("base64")));
  ok.state.clientRunning = true;
  assert.equal((await ok.vault.switchTo(target, "a@example.com")).reason, "clientRunning", "客户端在运行时改去客户端切换");
  ok.state.clientRunning = false;
  Object.assign(ok.state, { applyDir: ok.vault.dir, applyTarget: target });
  const r = await ok.vault.switchTo(target, "a@example.com");
  assert.deepEqual(r, { ok: true, reload: true });
  assert.equal(ok.state.relaunched.length, 0, "IDE 不走客户端重启器");
  const script = fs.readFileSync(ok.file("switch.ps1"), "utf8");
  assert.match(script, /\$step='agy'/);
  assert.match(script, /CommandLine -match '--hub'/, "只结束带 --hub 的后台，终端里的 agy 命令行不动");
  // 脚本没写出 applied（例如中途失败）时报告失败
  const bad = setup({ host: "ide" });
  fakeAgy(bad.home);
  fs.mkdirSync(bad.vault.dir, { recursive: true });
  fs.writeFileSync(bad.file(target + ".dat"), Buffer.from("P:" + Buffer.from(token("b@example.com")).toString("base64")));
  Object.assign(bad.state, { applyDir: bad.vault.dir, applyTarget: target, applyPhase: "failed" });
  assert.equal((await bad.vault.switchTo(target, "a@example.com")).reason, "applyFailed");
});

test("桌面切换也顺带结束 agy 后台（存在时）；没有 agy 时脚本不含这一步", async () => {
  const with_ = setup();
  fakeAgy(with_.home);
  const target = accountId("b@example.com");
  fs.mkdirSync(with_.vault.dir, { recursive: true });
  fs.writeFileSync(with_.file(target + ".dat"), Buffer.from("P:" + Buffer.from(token("b@example.com")).toString("base64")));
  assert.equal((await with_.vault.switchTo(target, "a@example.com")).ok, true);
  assert.match(fs.readFileSync(with_.file("switch.ps1"), "utf8"), /\$step='agy'/);
  const without = setup();
  fs.mkdirSync(without.vault.dir, { recursive: true });
  fs.writeFileSync(without.file(target + ".dat"), Buffer.from("P:" + Buffer.from(token("b@example.com")).toString("base64")));
  assert.equal((await without.vault.switchTo(target, "a@example.com")).ok, true);
  assert.doesNotMatch(fs.readFileSync(without.file("switch.ps1"), "utf8"), /\$step='agy'/);
});

test("保存浏览器登录的资料：格式校验、去 writer_id、加密落盘，不受客户端版本门禁限制", async () => {
  const s = setup({ version: "2.99.0.0" });
  assert.equal((await s.vault.saveStored({ token: { refresh_token: "" } })).reason, "noRefresh");
  assert.equal((await s.vault.saveStored(JSON.parse(token("", { id_token_email: undefined })))).reason, "noIdentity");
  const r = await s.vault.saveStored(JSON.parse(token("New@Example.com")));
  assert.equal(r.ok, true);
  assert.equal(r.id, accountId("new@example.com"));
  const raw = fs.readFileSync(s.file(r.id + ".dat"));
  assert.equal(raw.includes("RT-SECRET"), false);
  assert.equal(JSON.parse(unfake(raw)).writer_id, undefined);
  assert.equal(s.state.calls.some((c) => c.includes("[AgpCred]::Read(")), false, "新增账号不读取宿主当前登录");
});

test("重启器钩子：apply 在客户端退出后、重新打开前；cancel 在放弃重开时；无钩子时脚本不变", () => {
  const { relaunchScripts } = require("../../desktop-plugin/proxy-console.js");
  const plain = relaunchScripts("C:\\A\\Antigravity.exe", "C:\\ps.exe").restarter;
  const hooked = relaunchScripts("C:\\A\\Antigravity.exe", "C:\\ps.exe", { apply: "APPLY_HOOK", cancel: "CANCEL_HOOK" }).restarter;
  assert.equal(plain.includes("HOOK"), false);
  assert.ok(hooked.indexOf("CANCEL_HOOK; exit 1") > 0);
  assert.ok(hooked.indexOf("APPLY_HOOK") > hooked.indexOf("exit 1") && hooked.indexOf("APPLY_HOOK") < hooked.indexOf("explorer.exe"), "资料写入必须在客户端退出之后、重新打开之前");
});

test("Windows 实机：假凭据名上的写入 / 备份 / 恢复往返（需 AGP_TEST_WINCRED=1）", { skip: process.platform !== "win32" || process.env.AGP_TEST_WINCRED !== "1" }, async () => {
  const home = tmpHome();
  const target = "agp-test:" + crypto.randomBytes(6).toString("hex");
  const fallbackFile = path.join(home, ".gemini", "fake-oauth-token");
  const vault = Vault.createAccountVault({ home, platform: "win32", target, fallbackFile, getClientExe: () => process.execPath, relaunch: async () => ({ ok: true }) });
  const ps = (s, input) => new Promise((resolve) => {
    const exe = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = require("node:child_process").execFile(exe, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(s, "utf16le").toString("base64")],
      { windowsHide: true, timeout: 60000, encoding: "utf8" }, (err, out) => resolve({ ok: !err, out: String(out || "").trim(), err }));
    child.stdin.end(input || "");
  });
  const readCred = async () => (await ps(Vault.PS_HEAD + `\n$b=[AgpCred]::Read('${target}'); if ($b) { [Console]::Out.Write([Convert]::ToBase64String($b)) }`)).out;
  const protect = async (text) => Buffer.from((await ps(Vault.PS_HEAD + "\n[Console]::Out.Write([Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect([Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()), $null, 'CurrentUser')))", Buffer.from(text).toString("base64"))).out, "base64");
  try {
    // 初始状态：假凭据里是账号 A，回退文件不存在
    const a = token("a@example.com"), b = token("b@example.com");
    await ps(Vault.PS_HEAD + `\n[AgpCred]::Write('${target}', 'antigravity', [Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd()))`, a);
    assert.equal(Buffer.from(await readCred(), "base64").toString("utf8"), a);
    fs.mkdirSync(vault.dir, { recursive: true });
    const idB = accountId("b@example.com");
    fs.writeFileSync(path.join(vault.dir, idB + ".dat"), await protect(Vault.withoutWriter(JSON.parse(b))));
    const script = Vault.applyScript({ dir: vault.dir, kind: "switch", targetId: idB, fromId: accountId("a@example.com"), keyringSrc: path.join(vault.dir, idB + ".dat"),
      fileSrc: path.join(vault.dir, idB + ".dat"), backup: true, target, user: "antigravity", fallbackFile });
    fs.writeFileSync(path.join(vault.dir, "switch.ps1"), "\uFEFF" + script);
    const r = await ps(`& ([ScriptBlock]::Create([IO.File]::ReadAllText('${path.join(vault.dir, "switch.ps1").replace(/'/g, "''")}'))) 'apply'`);
    assert.equal(r.ok, true, String(r.err || ""));
    const st = JSON.parse(fs.readFileSync(path.join(vault.dir, "switch-state.json"), "utf8"));
    assert.equal(st.phase, "applied", JSON.stringify(st));
    const now = JSON.parse(Buffer.from(await readCred(), "base64").toString("utf8"));
    assert.equal(now.id_token_email, "b@example.com");
    assert.equal(now.writer_id, undefined);
    assert.equal(JSON.parse(fs.readFileSync(fallbackFile, "utf8")).id_token_email, "b@example.com", "回退文件写入同一份资料");
    const backup = JSON.parse(fs.readFileSync(path.join(vault.dir, "backup.json"), "utf8"));
    assert.deepEqual([backup.keyring, backup.file], [true, false]);
    // 恢复脚本：凭据回到 A，原本不存在的回退文件被删除
    const restoreScript = Vault.applyScript({ dir: vault.dir, kind: "restore", targetId: accountId("a@example.com"), fromId: "", keyringSrc: path.join(vault.dir, "backup-keyring.dat"),
      fileSrc: "", backup: false, target, user: "antigravity", fallbackFile });
    fs.writeFileSync(path.join(vault.dir, "switch.ps1"), "\uFEFF" + restoreScript);
    assert.equal((await ps(`& ([ScriptBlock]::Create([IO.File]::ReadAllText('${path.join(vault.dir, "switch.ps1").replace(/'/g, "''")}'))) 'apply'`)).ok, true);
    assert.equal(Buffer.from(await readCred(), "base64").toString("utf8"), a, "原样还原切换前的凭据");
    assert.equal(fs.existsSync(fallbackFile), false);
  } finally {
    await ps(Vault.PS_HEAD + `\n[AgpCred]::Delete('${target}')`);
  }
});
