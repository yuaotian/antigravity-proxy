"use strict";

// 账号头像缓存、浏览器添加账号与账号服务编排：网络与保险库全部用假实现，不访问谷歌、不读写真实登录资料。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const Avatar = require("../../shared/account-avatar.js");
const Login = require("../../shared/account-login.js");
const { createAccountService } = require("../../shared/account-service.js");
const { createAccountArchive, accountId } = require("../../shared/account-archive.js");
const AccountCore = require("../../shared/account-core.js");

const TMP = [];
process.on("exit", () => { for (const d of TMP) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* 忽略 */ } } });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "agp-acc-svc-")); TMP.push(d); return d; };

// 最小的 1x1 PNG
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");

test("头像地址白名单：只认 https 的谷歌头像 CDN；尺寸后缀替换或补上", () => {
  assert.equal(AccountCore.avatarUrl("https://lh3.googleusercontent.com/a/abc=s96-c"), "https://lh3.googleusercontent.com/a/abc=s96-c");
  for (const bad of ["http://lh3.googleusercontent.com/a/x", "https://evil.com/a.png", "https://lh3.googleusercontent.com.evil.com/x", "https://u:p@lh3.googleusercontent.com/x", "javascript:alert(1)", 42, ""]) {
    assert.equal(AccountCore.avatarUrl(bad), "", String(bad));
  }
  assert.equal(Avatar.sizedUrl("https://lh3.googleusercontent.com/a/abc=s32-c"), "https://lh3.googleusercontent.com/a/abc=s96-c");
  assert.equal(Avatar.sizedUrl("https://lh3.googleusercontent.com/a/abc"), "https://lh3.googleusercontent.com/a/abc=s96-c");
  assert.equal(Avatar.sizedUrl("https://lh3.googleusercontent.com/-x/photo.jpg"), "https://lh3.googleusercontent.com/-x/photo.jpg");
  assert.equal(Avatar.sniffType(PNG), "image/png");
  assert.equal(Avatar.sniffType(Buffer.from("<svg onload=alert(1)>")), "", "不接受 SVG / HTML");
  // 宿主 GetUserStatus 的头像地址进入白名单账号，供后台下载
  const n = AccountCore.normalizeUserStatus({ userStatus: { name: "A", email: "a@e.com", profilePictureUrl: "https://lh3.googleusercontent.com/a/demo" } });
  assert.equal(n.account.avatarUrl, "https://lh3.googleusercontent.com/a/demo");
  assert.equal(AccountCore.normalizeUserStatus({ name: "A", avatarUrl: "https://evil.com/x" }).account.avatarUrl, "");
});

test("头像缓存：下载一次写入 data: 图片；同地址 7 天内不重下；失败冷却；非图片拒收", async () => {
  const home = tmp();
  let calls = 0, body = PNG, t = 1_000_000;
  const store = Avatar.createAvatarStore({ home, now: () => t, request: async (url, opts) => { calls += 1; assert.match(url, /=s96-c$/); assert.equal(opts.maxBytes, Avatar.MAX_BYTES); return { status: 200, body }; } });
  const id = "aaaaaaaaaaaaaaaa";
  assert.equal(await store.ensure(id, "https://lh3.googleusercontent.com/a/x"), true);
  assert.match(store.dataUrl(id), /^data:image\/png;base64,/);
  assert.equal(await store.ensure(id, "https://lh3.googleusercontent.com/a/x"), false);
  assert.equal(calls, 1, "同一地址在有效期内不重复下载");
  assert.deepEqual(store.attach([{ id }, { id: "bbbbbbbbbbbbbbbb" }]).map((a) => Boolean(a.avatar)), [true, false]);
  assert.equal(await store.ensure(id, "https://evil.com/x.png"), false, "非白名单地址不下载");
  body = Buffer.from("<html>");
  const other = "cccccccccccccccc";
  assert.equal(await store.ensure(other, "https://lh3.googleusercontent.com/a/y"), false);
  assert.equal(store.dataUrl(other), "");
  assert.equal(store.error(other), "notImage", "记录失败原因码，便于实机排查");
  body = PNG;
  assert.equal(await store.ensure(other, "https://lh3.googleusercontent.com/a/y"), false, "失败后冷却期内不重试");
  t += 31 * 60 * 1000;
  assert.equal(await store.ensure(other, "https://lh3.googleusercontent.com/a/y"), true);
  store.remove(id);
  assert.equal(store.dataUrl(id), "");
});

test("client secret 运行时读取：IDE main.js 里与 client_id 相邻的最可信，语言服务器的多个候选随后", () => {
  const dir = tmp();
  const ideMain = path.join(dir, "main.js"), ls = path.join(dir, "language_server.exe");
  const s1 = "GOCSPX-" + "a".repeat(28), s2 = "GOCSPX-" + "b".repeat(28);
  fs.writeFileSync(ideMain, `x;oAe="${Login.CLIENT_ID}",lAe="${s1}",zQe="other"`);
  fs.writeFileSync(ls, Buffer.concat([Buffer.alloc(100), Buffer.from(s2 + "\0" + s1)]));
  assert.deepEqual(Login.discoverSecrets({ ideMain: [ideMain], lsExe: [ls] }), [s1, s2]);
  assert.deepEqual(Login.discoverSecrets({ ideMain: [path.join(dir, "missing.js")], lsExe: [] }), []);
});

test("client secret 定长 35：与后续字面量无分隔符粘连时不吞掉多余字符", () => {
  const dir = tmp();
  const ideMain = path.join(dir, "main.js"), ls = path.join(dir, "language_server.exe");
  const secret = "GOCSPX-" + "a".repeat(28);
  // 复刻 Go 二进制 rodata：字符串字面量首尾直接相连（实测 language_server.exe 就是 "GOCSPX-…https" / "…cloudcode-pa" / "…field"）
  fs.writeFileSync(ideMain, `${Login.CLIENT_ID}${secret}https://cloudcode-pa.googleapis.com`);
  fs.writeFileSync(ls, Buffer.concat([Buffer.alloc(32), Buffer.from(`${secret}cloudcode-pa.sandbox.googleapis.com`), Buffer.alloc(32)]));
  const got = Login.discoverSecrets({ ideMain: [ideMain], lsExe: [ls] });
  assert.deepEqual(got, [secret]);
  assert.equal(got[0].length, 35, "Google client secret 固定 35 字符（GOCSPX- + 28）");
});

test("换令牌：扫到候选但全部被 Google 拒绝时，与「一个候选都没有」区分开", async () => {
  const dir = tmp();
  const ls = path.join(dir, "ls.exe");
  fs.writeFileSync(ls, "GOCSPX-" + "z".repeat(28));
  const net = {
    secretSources: () => ({ lsExe: [ls] }),
    request: async () => ({ status: 401, body: Buffer.from(JSON.stringify({ error: "invalid_client" })) }),
  };
  await assert.rejects(() => Login.postToken(net, { grant_type: "refresh_token", refresh_token: "R" }),
    (e) => e.reason === "secretRejected", "候选存在但全被拒绝，不能报告成「未安装」");
  // 一个候选都扫不到时仍然是 noSecret（路径不存在 / 文件读不到）
  const empty = { secretSources: () => ({ lsExe: [path.join(dir, "missing.exe")] }), request: async () => { throw new Error("不应联网"); } };
  await assert.rejects(() => Login.postToken(empty, { grant_type: "refresh_token", refresh_token: "R" }), (e) => e.reason === "noSecret");
});

test("换令牌：缓存的 secret 失效（宿主升级换凭据）后，同一调用内重新扫描并成功", async () => {
  const dir = tmp();
  const ls = path.join(dir, "ls.exe");
  const oldSecret = "GOCSPX-" + "o".repeat(28), newSecret = "GOCSPX-" + "n".repeat(28);
  fs.writeFileSync(ls, oldSecret);
  let accepted = oldSecret; // 当前被 Google 接受的 secret
  const tried = [];
  const net = {
    secretSources: () => ({ lsExe: [ls] }),
    request: async (_url, o) => {
      const s = new URLSearchParams(o.body).get("client_secret");
      tried.push(s);
      return s === accepted
        ? { status: 200, body: Buffer.from(JSON.stringify({ access_token: "AT-" + s.slice(-1) })) }
        : { status: 401, body: Buffer.from(JSON.stringify({ error: "invalid_client" })) };
    },
  };
  assert.equal((await Login.postToken(net, { grant_type: "refresh_token", refresh_token: "R" })).access_token, "AT-o");
  // 模拟客户端升级：文件里的 secret 换了，进程内缓存的旧值会被 Google 拒绝
  fs.writeFileSync(ls, newSecret);
  accepted = newSecret;
  tried.length = 0;
  assert.equal((await Login.postToken(net, { grant_type: "refresh_token", refresh_token: "R" })).access_token, "AT-n");
  assert.deepEqual(tried, [oldSecret, newSecret], "先试缓存值，被拒后立刻重扫，而不是等下一次请求");
});

test("授权地址：同一 OAuth 客户端与 scope、离线刷新令牌、可另选账号、PKCE", () => {
  const u = new URL(Login.buildAuthUrl({ redirect: "http://localhost:1234/oauth-callback", state: "S", challenge: "C" }));
  assert.equal(u.searchParams.get("client_id"), Login.CLIENT_ID);
  assert.equal(u.searchParams.get("access_type"), "offline");
  assert.equal(u.searchParams.get("prompt"), "select_account consent");
  assert.equal(u.searchParams.get("code_challenge_method"), "S256");
  assert.ok(u.searchParams.get("scope").includes("https://www.googleapis.com/auth/aicode"));
  const st = Login.storedToken({ access_token: "A", refresh_token: "R", expires_in: 60 }, "x@e.com", 0);
  assert.deepEqual(Object.keys(st), ["token", "auth_method", "id_token_email"]);
  assert.equal(st.token.expiry, new Date(60000).toISOString());
});

/** 模拟浏览器回调：请求回环端口上的回调地址，返回状态码与页面 */
function hit(url) {
  return new Promise((resolve, reject) => {
    http.get(url.replace("://localhost:", "://127.0.0.1:"), (res) => { let b = ""; res.on("data", (c) => { b += c; }); res.on("end", () => resolve({ status: res.statusCode, body: b })); }).on("error", reject);
  });
}

test("浏览器登录：state 校验、secret 按 invalid_client 排除、换令牌后交给保存；页面与状态不含令牌", async () => {
  const dir = tmp();
  const ls = path.join(dir, "ls.exe");
  const wrong = "GOCSPX-" + "w".repeat(28), right = "GOCSPX-" + "r".repeat(28);
  fs.writeFileSync(ls, wrong + "\0" + right);
  let opened = "";
  const tried = [];
  let saved = null;
  const login = Login.createAccountLogin({
    secretSources: () => ({ lsExe: [ls] }),
    openUrl: (url) => { opened = url; },
    request: async (url, opts) => {
      if (url === Login.TOKEN_URL) {
        const p = new URLSearchParams(opts.body);
        tried.push(p.get("client_secret"));
        assert.ok(p.get("code_verifier"), "带 PKCE 校验码");
        if (p.get("client_secret") !== right) return { status: 401, body: Buffer.from(JSON.stringify({ error: "invalid_client" })) };
        return { status: 200, body: Buffer.from(JSON.stringify({ access_token: "AT-SECRET", refresh_token: "RT-SECRET", expires_in: 3599, scope: Login.SCOPES.filter((s) => s !== "openid").join(" ") })) };
      }
      assert.equal(url, Login.USERINFO_URL);
      assert.equal(opts.headers.authorization, "Bearer AT-SECRET");
      return { status: 200, body: Buffer.from(JSON.stringify({ email: "New@Example.com", name: "New User", picture: "https://lh3.googleusercontent.com/a/p" })) };
    },
    onToken: async (r) => { saved = r; return { ok: true, id: accountId("new@example.com") }; },
  });
  assert.equal((await login.start()).ok, true);
  assert.equal(login.status().phase, "waiting");
  const auth = new URL(opened);
  const redirect = auth.searchParams.get("redirect_uri");
  assert.match(redirect, /^http:\/\/localhost:\d+\/oauth-callback$/);
  assert.equal((await hit(`${redirect}?state=WRONG&code=x`)).status, 404, "state 不符的回调一律忽略");
  const page = await hit(`${redirect}?state=${auth.searchParams.get("state")}&code=CODE`);
  assert.equal(page.status, 200);
  assert.doesNotMatch(page.body, /SECRET/);
  assert.deepEqual(tried, [wrong, right]);
  assert.equal(saved.email, "new@example.com");
  assert.equal(saved.stored.token.refresh_token, "RT-SECRET");
  const st = login.status();
  assert.equal(st.phase, "done");
  assert.equal(st.email, "ne***@example.com", "状态里只有脱敏邮箱");
  assert.doesNotMatch(JSON.stringify(st), /SECRET/);
});

test("浏览器登录：用户拒绝授权、缺 scope 都不保存；取消后状态为 cancelled", async () => {
  const mk = (scope) => Login.createAccountLogin({ secretSources: () => ({ lsExe: [] }), openUrl: () => {},
    request: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ access_token: "A", refresh_token: "R", scope })) }),
    onToken: async () => { throw new Error("不应保存"); } });
  const denied = mk("");
  let url = "";
  const d2 = Login.createAccountLogin({ secretSources: () => ({}), openUrl: (u) => { url = u; }, request: async () => { throw new Error("x"); }, onToken: async () => ({ ok: true }) });
  await d2.start();
  const a = new URL(url);
  await hit(`${a.searchParams.get("redirect_uri")}?state=${a.searchParams.get("state")}&error=access_denied`);
  assert.deepEqual([d2.status().phase, d2.status().reason], ["failed", "denied"]);
  await denied.start();
  denied.cancel();
  assert.equal(denied.status().phase, "cancelled");
  // 没有找到 secret：换令牌前就失败（不访问网络）
  let url3 = "";
  const noSecret = Login.createAccountLogin({ secretSources: () => ({}), openUrl: (u) => { url3 = u; }, request: async () => { throw new Error("不应联网"); }, onToken: async () => ({ ok: true }) });
  await noSecret.start();
  const b = new URL(url3);
  await hit(`${b.searchParams.get("redirect_uri")}?state=${b.searchParams.get("state")}&code=C`);
  assert.equal(noSecret.status().reason, "noSecret");
  // 缺少必需 scope：不保存
  const dir = tmp();
  const ls = path.join(dir, "ls.exe");
  fs.writeFileSync(ls, "GOCSPX-" + "r".repeat(28));
  let url4 = "";
  const partial = Login.createAccountLogin({ secretSources: () => ({ lsExe: [ls] }), openUrl: (u) => { url4 = u; },
    request: async () => ({ status: 200, body: Buffer.from(JSON.stringify({ access_token: "A", refresh_token: "R", scope: "https://www.googleapis.com/auth/userinfo.email" })) }),
    onToken: async () => { throw new Error("不应保存"); } });
  await partial.start();
  const c = new URL(url4);
  await hit(`${c.searchParams.get("redirect_uri")}?state=${c.searchParams.get("state")}&code=C`);
  assert.equal(partial.status().reason, "scopeMissing");
});

test("账号服务：状态合并档案名称与头像；读到宿主账号时记录档案并补头像；新增账号只在档案缺失时补条目", async () => {
  const home = tmp();
  const archive = createAccountArchive({ file: path.join(home, "archive.json") });
  const A = accountId("a@example.com"), B = accountId("b@example.com");
  const ensured = [];
  const avatars = { ensure: async (id, url) => { ensured.push([id, url]); return true; }, dataUrl: (id) => (id === A ? "data:image/png;base64,AAAA" : ""), attach: (l) => l.map((x) => ({ ...x, avatar: x.id === A ? "data:image/png;base64,AAAA" : "" })), remove: () => {} };
  const vault = {
    verify: () => null,
    status: async (email) => ({ supported: true, reason: "", saved: [{ id: A, savedAt: 1 }, { id: B, savedAt: 2 }], currentId: email ? accountId(email) : "", busy: false, last: null, backup: null }),
    saveStored: async (json) => ({ ok: true, id: accountId(json.id_token_email) }),
    remove: () => ({ ok: true }),
  };
  const meta = { account: { email: "a@example.com" }, accounts: [{ name: "Alice", email: "a@example.com", avatarUrl: "https://lh3.googleusercontent.com/a/a", plan: { id: "g1-ultra-tier" }, groups: [], sampledAt: 5 }] };
  const svc = createAccountService({ archive, vault, avatars, readMeta: () => meta,
    login: { status: () => ({ phase: "idle" }), start: async () => ({ ok: true }), cancel: () => ({ ok: true }), dispose: () => {} } });
  const st = await svc.status();
  assert.deepEqual(ensured, [[A, "https://lh3.googleusercontent.com/a/a"]], "状态读取时顺带补当前账号头像");
  assert.equal(st.currentAvatar, "data:image/png;base64,AAAA");
  assert.deepEqual(st.avatarDiag, { seen: true, error: "" }, "排查信息：收到过头像地址、没有下载失败");
  assert.equal(st.accounts.find((x) => x.id === A).name, "Alice");
  assert.equal(st.accounts.find((x) => x.id === A).avatar, "data:image/png;base64,AAAA");
  assert.equal(st.login.phase, "idle");
  assert.equal(svc.archiveList()[0].avatar, "data:image/png;base64,AAAA");
  assert.equal((await svc.action("remove", A)).result.reason, "isCurrent");
  assert.equal((await svc.action("nope")).result.reason, "action");
  // 浏览器登录回调：保险库保存后补档案（已有账号不覆盖套餐）
  const svc2 = createAccountService({ archive, vault, avatars, readMeta: () => null, request: async () => ({ status: 500, body: Buffer.alloc(0) }), openUrl: () => {} });
  assert.equal((await svc2.status()).login.phase, "idle", "有联网能力时提供浏览器登录");
  svc2.dispose();
});

test("#210：无采样时不猜测身份，显式核验只能短暂确认当前账号或已退出", async () => {
  const home = tmp(), A = accountId("a@example.com"), B = accountId("b@example.com");
  const archive = createAccountArchive({ file: path.join(home, "archive.json") });
  let now = 1000, meta = { account: null, accounts: [], accountRevision: 1 };
  let check = { ok: true, id: A };
  const writes = [];
  const vault = {
    verify: () => null,
    status: async (email) => ({ supported: true, saved: [{ id: A }, { id: B }], currentId: email ? accountId(email) : "" }),
    saveCurrent: async () => { writes.push("save"); return check; },
    switchTo: async (id, email, expected) => { writes.push(["switch", id, expected]); return { ok: true }; },
    remove: (id) => { writes.push(["remove", id]); return { ok: true }; },
  };
  const svc = createAccountService({ home, archive, vault, readMeta: () => meta, now: () => now });
  const identity = async () => { const s = await svc.status(); return [s.identityState, s.currentId]; };
  assert.deepEqual(await identity(), ["unknown", ""]);
  assert.equal((await svc.status()).canVerify, true);
  for (const action of ["switch", "remove"]) assert.equal((await svc.action(action, B)).result.reason, "noIdentity");
  assert.deepEqual(writes, []);
  await svc.action("save");
  assert.deepEqual(await identity(), ["identified", A]);
  assert.equal((await svc.action("remove", A)).result.reason, "isCurrent");
  assert.equal((await svc.action("switch", A)).result.reason, "alreadyCurrent");
  now += 60000;
  assert.equal((await svc.action("remove", B)).result.reason, "noIdentity", "不能凭过期的页面状态移除");
  assert.deepEqual(writes, ["save"]);
  await svc.action("save");
  meta.accountRevision++;
  assert.deepEqual(await identity(), ["unknown", ""], "显式失效的宿主观测撤销核验快照");
  check = { ok: false, reason: "signedOut" };
  const signedOut = await svc.action("save");
  assert.deepEqual(signedOut.result, { ok: true, signedOut: true });
  assert.deepEqual(await identity(), ["signedOut", ""]);
  assert.equal((await svc.action("switch", B)).result.ok, true);
  assert.deepEqual(writes.at(-1), ["switch", B, ""]);
  assert.deepEqual(await identity(), ["unknown", ""]);
  check = { ok: false, reason: "readFailed" };
  assert.equal((await svc.action("save")).result.reason, "readFailed");
  assert.deepEqual(await identity(), ["unknown", ""]);
  meta = { account: { email: "B@EXAMPLE.COM" } };
  assert.deepEqual(await identity(), ["identified", B]);
  assert.equal((await svc.action("remove", B)).result.reason, "isCurrent");
  assert.equal((await svc.action("remove", A)).result.ok, true);
  assert.deepEqual(writes.at(-1), ["remove", A]);
});

test("#210：歧义桥、多来源、过期快照和采样异常均不选取列表首项", async () => {
  const { currentCard } = require("../../shared/account-service.js");
  const home = tmp(), archive = createAccountArchive({ file: path.join(home, "archive.json") });
  const a = { email: "a@example.com" }, b = { email: "b@example.com" };
  for (const meta of [
    { quota: { status: "unavailable", groups: [], sampledAt: null }, subagentCalls: null },
    { accounts: [a] },
    { quota: { status: "ambiguous" }, accounts: [a] },
    { quota: { status: "split" }, accounts: [a, b] },
    { account: a, accounts: [b] },
    { account: null, accounts: [b] },
    null,
  ]) {
    const svc = createAccountService({ home, archive, vault: { verify() {}, status: async () => ({ supported: true, saved: [] }) },
      readMeta: () => { if (!meta) throw new Error("bridge down"); return meta; } });
    assert.equal(currentCard(meta), null);
    assert.equal((await svc.status()).identityState, "unknown");
    assert.equal((await svc.status()).canVerify, false);
    for (const action of ["save", "remove", "switch"]) assert.equal((await svc.action(action, accountId(a.email))).result.reason, "noIdentity");
  }
});

test("#210：移除前重新检查版本、忙状态和最新观测；核验中若身份变化则不沿用旧结果", async () => {
  const home = tmp(), archive = createAccountArchive({ file: path.join(home, "archive.json") });
  let meta = { account: null, accountRevision: 1 }, beforeStatus = () => {};
  const st = { supported: true, busy: false, saved: [] };
  const id = accountId("a@example.com");
  const vault = {
    verify() {},
    status: async () => { beforeStatus(); return st; },
    saveCurrent: async () => { meta.accountRevision++; return { ok: true, id }; },
    remove: () => assert.fail("拒绝时不写保险库或档案"),
  };
  const svc = createAccountService({ home, archive, vault, readMeta: () => meta });
  assert.equal((await svc.action("save")).result.reason, "noIdentity");
  assert.equal((await svc.status()).identityState, "unknown");
  meta = { account: { email: "b@example.com" } };
  st.busy = true;
  assert.equal((await svc.action("remove", id)).result.reason, "busy");
  Object.assign(st, { supported: false, busy: false, reason: "unverifiedVersion" });
  assert.equal((await svc.action("remove", id)).result.reason, "unverifiedVersion");
  Object.assign(st, { supported: true, reason: "" });
  beforeStatus = () => { meta = { account: null, accountRevision: 2 }; };
  assert.equal((await svc.action("remove", id)).result.reason, "noIdentity");
});

test("后台刷新已保存账号：刷新令牌 → 套餐与项目 → 额度 → 头像，写入档案；令牌只在内存里", async () => {
  const { createAccountRefresher } = require("../../shared/account-refresh.js");
  const SummaryCore = require("../../shared/summary-core.js");
  const dir = tmp();
  const ls = path.join(dir, "ls.exe");
  fs.writeFileSync(ls, "GOCSPX-" + "r".repeat(28));
  const archive = createAccountArchive({ file: path.join(dir, "archive.json"), now: () => 1 });
  archive.record([{ name: "New", email: "new@example.com" }]);
  const NEW = accountId("new@example.com"), OLD = accountId("old@example.com"), FRESH = accountId("fresh@example.com");
  const stored = { [NEW]: { token: { refresh_token: "RT-NEW" } }, [OLD]: { token: { refresh_token: "RT-OLD" } }, [FRESH]: { token: { refresh_token: "RT-FRESH" } } };
  const calls = [];
  const ensured = [];
  let t = 10_000_000;
  const request = async (url, opts) => {
    calls.push(url);
    const body = (j, status = 200) => ({ status, body: Buffer.from(JSON.stringify(j)) });
    if (url === Login.TOKEN_URL) {
      const rt = new URLSearchParams(opts.body).get("refresh_token");
      if (rt === "RT-OLD") return body({ error: "invalid_grant" }, 400);
      return body({ access_token: "AT-" + rt, expires_in: 3599 });
    }
    const auth = opts.headers && opts.headers.authorization;
    if (url.endsWith("v1internal:loadCodeAssist")) {
      assert.equal(JSON.parse(opts.body).metadata.ideType, "ANTIGRAVITY");
      return auth === "Bearer AT-RT-FRESH" ? body({ currentTier: { id: "free-tier" } }) : body({ cloudaicompanionProject: { id: "proj-1" }, paidTier: { id: "g1-ultra-tier", name: "Google AI Ultra" } });
    }
    if (url.endsWith("v1internal:retrieveUserQuotaSummary")) {
      assert.deepEqual(JSON.parse(opts.body), { project: "proj-1" });
      return body({ groups: [{ displayName: "Gemini", buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.9, resetTime: "2026-12-07T05:00:00Z" }, { bucketId: "gemini-weekly", remainingFraction: 0.62, resetTime: "2026-12-14T00:00:00Z" }] },
        { displayName: "Other", buckets: [{ bucketId: "3p-weekly", remainingFraction: 0.18 }] }] });
    }
    if (url === Login.USERINFO_URL) return body({ picture: "https://lh3.googleusercontent.com/a/new" });
    throw new Error("unexpected " + url);
  };
  const vault = { useStored: async (id, fn) => (stored[id] ? fn(stored[id]) : { ok: false, reason: "notSaved" }), status: async () => ({ saved: [{ id: NEW }, { id: OLD }, { id: FRESH }] }) };
  const ref = createAccountRefresher({ vault, archive, avatars: { ensure: async (id, u) => { ensured.push([id, u]); return true; } }, request, secretSources: () => ({ lsExe: [ls] }), now: () => t });
  assert.equal(ref.refresh().running, true);
  assert.equal(ref.refresh().running, true, "进行中再次调用不重复启动");
  await ref.wait();
  const st = ref.status();
  assert.equal(st.running, false);
  assert.deepEqual(st.results[NEW], { ok: true, reason: "", at: t, sharedWith: [] }, "没有其他账号共用同一项目时不标共用");
  assert.equal(st.results[OLD].reason, "reauth", "刷新令牌失效提示重新添加");
  assert.equal(st.results[FRESH].reason, "noProject", "从未用过 Antigravity 的账号没有项目");
  const a = archive.list().find((x) => x.id === NEW);
  assert.equal(a.source, "api");
  assert.equal(a.plan.id, "g1-ultra-tier");
  assert.equal(a.groups.find((g) => g.id === "gemini").week.frac, 0.62);
  assert.equal(a.groups.find((g) => g.id === "gemini").week.resetMs, Date.parse("2026-12-14T00:00:00Z"), "REST 的字符串重置时间也能解析");
  assert.equal(a.groups.find((g) => g.id === "3p").week.frac, 0.18);
  assert.deepEqual(ensured, [[NEW, "https://lh3.googleusercontent.com/a/new"], [FRESH, "https://lh3.googleusercontent.com/a/new"]]);
  assert.doesNotMatch(JSON.stringify(st) + JSON.stringify(archive.list()), /AT-|RT-/, "状态与档案里没有任何令牌");
  // 节流：10 分钟内非强制刷新直接跳过，强制刷新照常
  const before = calls.length;
  assert.equal(ref.refresh().skipped, true);
  assert.equal(calls.length, before);
  assert.equal(ref.refresh({ force: true }).running, true);
  await ref.wait();
  assert.ok(calls.length > before);
  assert.equal(SummaryCore.normalizeQuota({ groups: [{ buckets: [{ bucketId: "gemini-weekly", remainingFraction: 0.5, resetTime: "bad" }] }] })[0].week.resetMs, null);
});

test("后台刷新：单卡只查一个账号；进行中点单个账号排到本轮之后；同一项目的账号标共用；日志只有短 ID / 状态 / 结构", async () => {
  const { createAccountRefresher, projectKey } = require("../../shared/account-refresh.js");
  const dir = tmp();
  const ls = path.join(dir, "ls.exe");
  fs.writeFileSync(ls, "GOCSPX-" + "s".repeat(28));
  const archive = createAccountArchive({ file: path.join(dir, "archive.json"), now: () => 1 });
  archive.record([{ name: "A", email: "a@example.com" }, { name: "B", email: "b@example.com" }]);
  const A = accountId("a@example.com"), B = accountId("b@example.com");
  const stored = { [A]: { token: { refresh_token: "RT-A" } }, [B]: { token: { refresh_token: "RT-B" } } };
  const order = [];
  let releaseFirst;
  const gate = new Promise((res) => { releaseFirst = res; });
  const request = async (url, opts) => {
    const body = (j, status = 200) => ({ status, body: Buffer.from(JSON.stringify(j)) });
    if (url === Login.TOKEN_URL) {
      const rt = new URLSearchParams(opts.body).get("refresh_token");
      order.push("token:" + rt);
      // 第一个账号的额度请求挂起，用来模拟「这一轮还在跑」
      if (rt === "RT-A" && order.filter((x) => x === "token:RT-A").length === 1) await gate;
      return body({ access_token: "AT-" + rt });
    }
    if (url.endsWith("v1internal:loadCodeAssist")) return body({ cloudaicompanionProject: "proj-shared", paidTier: { id: "g1-pro-tier" } });
    if (url.endsWith("v1internal:retrieveUserQuotaSummary")) return body({ groups: [{ displayName: "Other", buckets: [{ bucketId: "3p-weekly", remainingFraction: 0.7, resetTime: "2026-12-09T14:22:30Z" }] }] });
    if (url === Login.USERINFO_URL) return body({ picture: "https://lh3.googleusercontent.com/a/x" });
    throw new Error("unexpected " + url);
  };
  const vault = { useStored: async (id, fn) => fn(stored[id]), status: async () => ({ saved: [{ id: A }, { id: B }] }) };
  const logFile = path.join(dir, "logs", "account-refresh.log");
  const ref = createAccountRefresher({ vault, archive, avatars: { ensure: async () => true }, request, secretSources: () => ({ lsExe: [ls] }), now: () => 5_000_000, logFile, logTag: "测试" });
  ref.refresh();
  // 这一轮还在跑时单点 B：排到之后，不丢弃
  const again = ref.refresh({ force: true, ids: [B] });
  assert.deepEqual(again.queued, true);
  assert.deepEqual(ref.status().queued, [B]);
  releaseFirst();
  await ref.wait();
  const st = ref.status();
  assert.equal(st.running, false);
  assert.equal(st.active, "");
  // 同一项目：两个账号互相标为共用
  assert.deepEqual(st.results[A].sharedWith, [B]);
  assert.deepEqual(st.results[B].sharedWith, [A]);
  assert.equal(projectKey("proj-shared").length, 8);
  // 排队的 B 在本轮之后又查了一次
  assert.equal(order.filter((x) => x === "token:RT-B").length, 2, "B 在第一轮查过一次，排队后又查一次");
  assert.equal(order.filter((x) => x === "token:RT-A").length, 1, "A 不会被排队重复查");
  // 日志：有短 ID、项目哈希与分组结构；没有令牌与邮箱
  const log = fs.readFileSync(logFile, "utf8");
  assert.match(log, new RegExp(A));
  assert.match(log, new RegExp(projectKey("proj-shared")));
  assert.match(log, /retrieveUserQuotaSummary http=200/);
  assert.match(log, /服务端未返回 gemini 分组/);
  assert.doesNotMatch(log, /AT-|RT-|@example\.com|proj-shared/);
});
