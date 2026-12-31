/**
 * A 路骨架集成测：fastify inject 测健康 / 401 / 带管理密钥 200 /
 * 静态首页 / 账号池空形状，另覆盖会话全流程、旧画布下线、501 骨架。
 * 全部用临时 dataDir/webDir 注入，不碰真实 data。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../src/app.js";

const ADMIN_KEY = "test-admin-key";
let app: FastifyInstance;
let tmp: string;
let dataDir: string;
let sessionCookie = "";

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "muse2api-fastify-"));
  dataDir = join(tmp, "data");
  const webDir = join(tmp, "web");
  mkdirSync(join(webDir, "js"), { recursive: true });
  mkdirSync(join(webDir, "css"), { recursive: true });
  writeFileSync(
    join(webDir, "index.html"),
    '<!DOCTYPE html><html><head><link rel="stylesheet" href="css/workbench.css"></head>' +
      '<body><div id="app">北晨工作台</div><script type="module" src="js/app.js"></script></body></html>',
  );
  writeFileSync(join(webDir, "js", "app.js"), "console.log('wb');\n");
  writeFileSync(join(webDir, "css", "workbench.css"), "body{}\n");
  // 旧画布本体即使存在于 webDir 也不得被吐出
  writeFileSync(join(webDir, "canvas.html"), "<html>OLD CANVAS</html>");
  app = await buildApp({
    dataDir,
    webDir,
    adminKey: ADMIN_KEY,
    canvasUpstream: "http://127.0.0.1:1",
    envFile: join(tmp, ".env"),
  });
  await app.ready();
});

after(async () => {
  await app.close();
  rmSync(tmp, { recursive: true, force: true });
});

test("健康检查公开且形状对齐 Python", async () => {
  const r = await app.inject({ method: "GET", url: "/api/health" });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { shell: "ok", kernel: "protocol", accounts: 0 });
  const hz = await app.inject({ method: "GET", url: "/healthz" });
  assert.deepEqual(hz.json(), { status: "ok", kernel: "protocol" });
});

test("未设管理密码时 /api/* 401 请先设置管理密码", async () => {
  const r = await app.inject({ method: "GET", url: "/api/accounts" });
  assert.equal(r.statusCode, 401);
  assert.deepEqual(r.json(), { detail: "请先设置管理密码" });
  const st = await app.inject({ method: "GET", url: "/api/auth/status" });
  assert.deepEqual(st.json(), { has_password: false, authed: false });
});

test("带管理密钥调 /admin/accounts 200 账号池空形状", async () => {
  const r = await app.inject({
    method: "GET",
    url: "/admin/accounts",
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json(), { accounts: [] });
  const bad = await app.inject({
    method: "GET",
    url: "/admin/accounts",
    headers: { authorization: "Bearer wrong" },
  });
  assert.equal(bad.statusCode, 401);
});

test("静态首页注入指纹 + no-store，SPA fallback 回首页", async () => {
  const r = await app.inject({ method: "GET", url: "/" });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers["content-type"] as string, /text\/html/);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.match(r.body, /js\/app\.js\?v=[0-9a-f]{12}/);
  assert.match(r.body, /css\/workbench\.css\?v=[0-9a-f]{12}/);
  const spa = await app.inject({ method: "GET", url: "/some/spa/route" });
  assert.equal(spa.statusCode, 200);
  assert.match(spa.body, /北晨工作台/);
  const js = await app.inject({ method: "GET", url: "/js/app.js" });
  assert.equal(js.statusCode, 200);
  assert.match(js.body, /console\.log/);
});

test("旧画布入口下线：/canvas.html 与 embed 一律跳北晨创作", async () => {
  for (const url of ["/canvas.html", "/canvas.html?embed=1&v=dev"]) {
    const r = await app.inject({ method: "GET", url });
    assert.equal(r.statusCode, 302, url);
    assert.equal(r.headers.location, "/canvas-pro");
    assert.doesNotMatch(r.body, /OLD CANVAS/);
  }
  // 未登录点画布先回首页登录
  const pro = await app.inject({ method: "GET", url: "/canvas-pro" });
  assert.equal(pro.statusCode, 302);
  assert.equal(pro.headers.location, "/");
});

test("设密发会话 Cookie，带会话账号池/额度空形状 200", async () => {
  const setup = await app.inject({
    method: "POST",
    url: "/api/auth/setup",
    payload: { password: "pw123456", remember: true },
  });
  assert.equal(setup.statusCode, 200);
  assert.deepEqual(setup.json(), { ok: true });
  const setCookie = String(setup.headers["set-cookie"]);
  assert.match(setCookie, /^wb_session=/);
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Max-Age=2592000/);
  sessionCookie = setCookie.split(";")[0];

  const again = await app.inject({
    method: "POST",
    url: "/api/auth/setup",
    payload: { password: "x" },
  });
  assert.equal(again.statusCode, 409);

  // https（宝塔 X-Scheme）登录 cookie 须 SameSite=None;Secure，
  // 否则画布 iframe 内 fetch 同源 API 不带 cookie 被 401
  const httpsLogin = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { "x-scheme": "https" },
    payload: { password: "pw123456", remember: true },
  });
  assert.equal(httpsLogin.statusCode, 200);
  assert.match(String(httpsLogin.headers["set-cookie"]), /SameSite=None/);
  assert.match(String(httpsLogin.headers["set-cookie"]), /Secure/);
  // 画布状态接口刷新旧 cookie 属性，免重新登录
  const status = await app.inject({
    method: "GET",
    url: "/api/canvas-pro/status",
    headers: { cookie: sessionCookie, "x-scheme": "https" },
  });
  assert.equal(status.statusCode, 200);
  assert.match(String(status.headers["set-cookie"]), /SameSite=None/);
  assert.match(String(status.headers["set-cookie"]), /Secure/);

  // 无会话 401 请先登录工作台
  const anon = await app.inject({ method: "GET", url: "/api/accounts" });
  assert.equal(anon.statusCode, 401);
  assert.deepEqual(anon.json(), { detail: "请先登录工作台" });

  const accounts = await app.inject({
    method: "GET",
    url: "/api/accounts",
    headers: { cookie: sessionCookie },
  });
  assert.equal(accounts.statusCode, 200);
  assert.deepEqual(accounts.json(), { accounts: [] });

  const quota = await app.inject({
    method: "GET",
    url: "/api/console/quota",
    headers: { cookie: sessionCookie },
  });
  assert.equal(quota.statusCode, 200);
  const q = quota.json();
  assert.deepEqual(q.accounts, []);
  assert.equal(q.total_accounts, 0);
  assert.equal(q.usable_accounts, 0);
  assert.equal(q.total_extra_tokens, null);
  assert.equal(q.avg_weekly_left_pct, null);
  assert.equal(q.best_account_id, null);
  assert.deepEqual(q.alerts, []);
  assert.equal(typeof q.generated_at, "number");

  const consoleAccounts = await app.inject({
    method: "GET",
    url: "/api/console/accounts?sort=quota",
    headers: { cookie: sessionCookie },
  });
  assert.equal(consoleAccounts.statusCode, 200);
  assert.deepEqual(consoleAccounts.json().accounts, []);
  assert.equal(consoleAccounts.json().active_account_id, null);
});

test("账号池脱敏：cookie/代理密码不外泄，额度分与 proxy_source 推导", async () => {
  writeFileSync(
    join(dataDir, "accounts.json"),
    JSON.stringify([
      {
        id: "a1",
        label: "号一",
        ok: true,
        enabled: true,
        cookies: { hatch_sess: "SECRET_COOKIE" },
        cookies_exp: { hatch_sess: 4102444800 },
        proxy: {
          server: "socks5h://proxy.example:1080",
          username: "u1",
          password: "SECRET_PROXY_PW",
        },
        quota: { plan: "pro", weekly_used_pct: 25, extra_left: "1.5K" },
        custom_unknown: { token: "SECRET_TOKEN", keep: 1 },
      },
    ]),
  );
  const r = await app.inject({
    method: "GET",
    url: "/api/accounts",
    headers: { cookie: sessionCookie },
  });
  assert.equal(r.statusCode, 200);
  assert.doesNotMatch(r.body, /SECRET_COOKIE|SECRET_PROXY_PW|SECRET_TOKEN/);
  const [a] = r.json().accounts;
  assert.equal(a.cookie_count, 1);
  assert.equal(a.essential_ok, true);
  assert.deepEqual(a.proxy, {
    server: "socks5h://proxy.example:1080",
    username: "u1",
    has_password: true,
  });
  assert.equal(a.proxy_masked, "socks5h://u1:***@proxy.example:1080");
  assert.equal(a.proxy_source, "individual");
  assert.deepEqual(a.custom_unknown, { keep: 1 });

  const quota = await app.inject({
    method: "GET",
    url: "/api/console/quota",
    headers: { cookie: sessionCookie },
  });
  const row = quota.json().accounts[0];
  assert.equal(row.weekly_left_pct, 75);
  assert.equal(row.extra_tokens, 1500);
  assert.equal(quota.json().best_account_id, "a1");
});

test("未实现侧边栏接口明确 501 不假数据，未知接口 404", async () => {
  const r = await app.inject({
    method: "GET",
    url: "/api/home-summary",
    headers: { cookie: sessionCookie },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.json().health.shell, "ok");
  assert.ok(Array.isArray(r.json().accounts));
  const settings = await app.inject({
    method: "GET",
    url: "/api/settings",
    headers: { cookie: sessionCookie },
  });
  assert.equal(settings.statusCode, 200);
  assert.ok(Array.isArray(settings.json().settings));
  const media = await app.inject({
    method: "GET",
    url: "/api/media",
    headers: { cookie: sessionCookie },
  });
  assert.equal(media.statusCode, 200);
  assert.ok(Array.isArray(media.json().media));
  const browser = await app.inject({
    method: "GET",
    url: "/api/settings/browser",
    headers: { cookie: sessionCookie },
  });
  assert.equal(browser.statusCode, 200);
  assert.equal(browser.json().mode, "protocol");
  const unknown = await app.inject({
    method: "GET",
    url: "/api/nope",
    headers: { cookie: sessionCookie },
  });
  assert.equal(unknown.statusCode, 404);
});

test("/v1 先验管理密钥（OpenAI 错误形），带密钥由模块接管", async () => {
  const anon = await app.inject({ method: "GET", url: "/v1/models" });
  assert.equal(anon.statusCode, 401);
  assert.equal(anon.json().error.code, "invalid_api_key");
  const r = await app.inject({
    method: "GET",
    url: "/v1/models",
    headers: { authorization: `Bearer ${ADMIN_KEY}` },
  });
  // modules 已注册时 200 模型表；骨架单独存在时 501 not_implemented
  assert.ok([200, 501].includes(r.statusCode), `status=${r.statusCode}`);
  if (r.statusCode === 501) {
    assert.equal(r.json().error.code, "not_implemented");
  }
});

test("登录/登出会话失效，错密码 401", async () => {
  const bad = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { password: "wrong" },
  });
  assert.equal(bad.statusCode, 401);
  assert.deepEqual(bad.json(), { detail: "管理密码不正确" });

  const login = await app.inject({
    method: "POST",
    url: "/api/auth/login",
    payload: { password: "pw123456", remember: false },
  });
  assert.equal(login.statusCode, 200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0];
  assert.doesNotMatch(String(login.headers["set-cookie"]), /Max-Age/);

  const out = await app.inject({
    method: "POST",
    url: "/api/auth/logout",
    headers: { cookie },
    payload: {},
  });
  assert.equal(out.statusCode, 200);
  const after = await app.inject({
    method: "GET",
    url: "/api/accounts",
    headers: { cookie },
  });
  assert.equal(after.statusCode, 401);
});

test("history 路由深链刷新回首页（/accounts 等不带井号）", async () => {
  for (const url of ["/accounts", "/quota", "/docs", "/proxy", "/tasks", "/cleanup", "/settings"]) {
    const r = await app.inject({ method: "GET", url });
    assert.equal(r.statusCode, 200, url);
    assert.match(r.body, /北晨工作台/, url);
    assert.ok(r.headers["x-beichen-build"], url);
  }
});

test("登录器 exe 下载：未登录 401，带密钥下本地 exe 不再 501", async () => {
  const no = await app.inject({ method: "GET", url: "/api/downloads/account-login" });
  assert.equal(no.statusCode, 401);
  mkdirSync(join(dataDir, "downloads"), { recursive: true });
  writeFileSync(join(dataDir, "downloads", "Muse账号登录器.exe"), "MZ-fake");
  // 缓存版本标记与当前 VERSION 对齐才算有效缓存（过期会去 Release 重取）
  const ver = readFileSync(join(process.cwd(), "..", "VERSION"), "utf-8").trim();
  writeFileSync(join(dataDir, "downloads", ".login-exe-tag"), "v" + ver);
  const r = await app.inject({
    method: "GET", url: "/api/downloads/account-login",
    headers: { cookie: sessionCookie },
  });
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, "MZ-fake");
  assert.match(String(r.headers["content-disposition"]), /attachment/);
});
