import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { AuthService, authKeyPath } from "../src/auth/service.ts";
import { SettingsService } from "../src/domains/settings/service.ts";
import { SettingsConsumers } from "../src/domains/settings/consumers.ts";
import { routeRequest, type AppContext } from "../src/api/server.ts";
import { disclaimer } from "../src/auth/disclaimer.ts";

const TMP_DATA = "/tmp/pihost-test-data-settings-ops";
await mkdir(TMP_DATA, { recursive: true });
process.env.GATYUSHA_CONFIG ??= "/var/lib/gatyusha/config.json";
const config = loadConfig();
assert.match(new URL(config.database.dsn).pathname, /test/i);
const schema = "settings_ops_" + process.pid + "_" + Date.now();
const admin = new Pool({ connectionString: config.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);

const ctx: AppContext = {
  pool,
  config,
  startedAt: Date.now(),
  auth: new AuthService(pool, authKeyPath(TMP_DATA)),
  settings: new SettingsService(pool, "/tmp/pihost-test-dlq.jsonl"),
  settingsConsumers: new SettingsConsumers(pool, new SettingsService(pool, "/tmp/pihost-test-dlq.jsonl"), "/tmp/pihost-test-dlq.jsonl"),
};
const server = createServer((req, res) => void routeRequest(req, res, ctx));
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
let TOKEN = "";

async function call(method: string, path: string, body?: unknown, token?: string, rawBody?: string): Promise<{ status: number; json: any }> {
  if (method === "POST" && ["/api/auth/login", "/api/auth/init"].includes(path)) {
    body = { ...(body as Record<string, unknown>), disclaimer_accepted: true, disclaimer_version: disclaimer.version };
  }
  const resp = await fetch(BASE + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await resp.text();
  return { status: resp.status, json: text ? JSON.parse(text) : null };
}

test("settings ops endpoints require authentication", async () => {
  assert.equal((await call("POST", "/api/settings/python/detect", {})).status, 401);
  assert.equal((await call("POST", "/api/settings/web-search/test", {})).status, 401);
});

test("login for settings ops", async () => {
  const init = await call("POST", "/api/auth/init", { password: "ops-test-84714" });
  assert.equal(init.status, 200);
  TOKEN = init.json.token;
  assert.ok(TOKEN);
});

test("POST /api/settings/python/detect returns an interpreter", async () => {
  const r = await call("POST", "/api/settings/python/detect", {}, TOKEN);
  assert.equal(r.status, 200);
  assert.equal(typeof r.json.python_interpreter, "string");
  if (r.json.python_interpreter) {
    // 检测结果应可重复探测，并优先沿用已保存的有效解释器。
    await pool.query(
      "INSERT INTO app_settings(key,value,updated_at) VALUES('settings.python_interpreter',$1,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
      [r.json.python_interpreter],
    );
    const again = await call("POST", "/api/settings/python/detect", {}, TOKEN);
    assert.equal(again.status, 200);
    assert.equal(again.json.python_interpreter, r.json.python_interpreter);
  }
});

test("POST /api/settings/web-search/test validates backend, keys, proxy and body", async () => {
  const unsupported = await call("POST", "/api/settings/web-search/test", { web_search_backend: "unknown-backend" }, TOKEN);
  assert.equal(unsupported.status, 200);
  assert.equal(unsupported.json.ok, false);
  assert.equal(unsupported.json.backend, "unknown-backend");
  assert.match(unsupported.json.error, /暂不支持/);

  const braveMissing = await call("POST", "/api/settings/web-search/test", { web_search_backend: "brave", brave_search_api_key: "" }, TOKEN);
  assert.equal(braveMissing.json.ok, false);
  assert.equal(braveMissing.json.error, "所选搜索后端尚未配置密钥");

  const tavilyMissing = await call("POST", "/api/settings/web-search/test", { web_search_backend: "tavily", tavily_search_api_key: "" }, TOKEN);
  assert.equal(tavilyMissing.json.ok, false);
  assert.equal(tavilyMissing.json.error, "所选搜索后端尚未配置密钥");

  // 表单留空时回退到已保存密钥：此处命中代理校验而非“未配置密钥”。
  await pool.query(
    "INSERT INTO app_settings(key,value,updated_at) VALUES('secret.brave_search_api_key','saved-key',now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value",
  );
  const invalidProxy = await call(
    "POST",
    "/api/settings/web-search/test",
    { web_search_backend: "brave-free", brave_search_api_key: "", web_search_proxy: "ftp://127.0.0.1:1" },
    TOKEN,
  );
  assert.equal(invalidProxy.status, 200);
  assert.equal(invalidProxy.json.ok, false);
  assert.equal(invalidProxy.json.backend, "brave");
  assert.match(invalidProxy.json.error, /代理/);

  const badBody = await call("POST", "/api/settings/web-search/test", undefined, TOKEN, "{bad");
  assert.equal(badBody.status, 400);
  assert.equal(badBody.json.error, "请求体格式无效");
});

test("legacy deepseek search backend is normalized to ddgs", async () => {
  const { normalizeSearchBackend } = await import("../src/domains/tools/web-search.ts");
  assert.equal(normalizeSearchBackend("deepseek"), "ddgs");
  assert.equal(normalizeSearchBackend("DeepSeek"), "ddgs");
  assert.equal(normalizeSearchBackend("brave-free"), "brave");
  assert.equal(normalizeSearchBackend(""), "ddgs");
  const saved = await call("PUT", "/api/settings", { web_search_backend: "deepseek" }, TOKEN);
  assert.equal(saved.status, 200);
  assert.equal(saved.json.web_search_backend, "ddgs");
});

test("browser login handoff wait is configurable and bounded", async () => {
  const initial = await call("GET", "/api/settings", undefined, TOKEN);
  assert.equal(initial.status, 200);
  assert.equal(initial.json.browser_login_wait_seconds, 300);
  const saved = await call("PUT", "/api/settings", { browser_login_wait_seconds: 600 }, TOKEN);
  assert.equal(saved.status, 200);
  assert.equal(saved.json.browser_login_wait_seconds, 600);
  const tooLow = await call("PUT", "/api/settings", { browser_login_wait_seconds: 10 }, TOKEN);
  assert.equal(tooLow.status, 400);
  const tooHigh = await call("PUT", "/api/settings", { browser_login_wait_seconds: 2000 }, TOKEN);
  assert.equal(tooHigh.status, 400);
  const persisted = await call("GET", "/api/settings", undefined, TOKEN);
  assert.equal(persisted.json.browser_login_wait_seconds, 600);
});

test("teardown", async () => {
  await pool.query("DELETE FROM app_settings WHERE key LIKE 'settings.%' OR key LIKE 'secret.%'");
  server.close();
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});
