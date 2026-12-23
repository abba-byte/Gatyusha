import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { ExplorationService } from "../src/domains/exploration/service.ts";

const config = loadConfig();
assert.match(new URL(config.database.dsn).pathname, /test/i);
const schema = "planner_guards_" + process.pid + "_" + Date.now();
const admin = new Pool({ connectionString: config.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);
const graph = new ExplorationService(pool);
after(async () => {
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});

async function task() {
  const id = Number(
    (await pool.query("INSERT INTO tasks(name,goal,status) VALUES('planner guard fixture','fixture goal','running') RETURNING id")).rows[0].id,
  );
  await graph.ensure(id);
  return id;
}

test("decision without observed facts explains how to omit it, then accepts a real observed fact", async () => {
  const id = await task();
  const originId = Number(
    (await pool.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND state='origin'", [id])).rows[0].id,
  );
  const decision = {
    question: "登录页是否可访问",
    expected_signal: "HTTP 200 或登录表单",
    information_gain: 1,
    estimated_seconds: 30,
    basis_fact_ids: [originId],
  };
  await assert.rejects(
    graph.addIntent(id, { summary: "检查登录页面并记录基线" , decision }, { viaAgent: true, author: "planner" }),
    /决策依据必须是本任务仍有效的observed事实；当前任务还没有任何 observed 事实，请省略整个 decision 字段/,
  );
  const factId = await graph.recordFact(id, {
    summary: "登录页返回 200",
    confidence: "observed",
    evidence: "GET /login -> HTTP 200",
  });
  const intentId = await graph.addIntent(
    id,
    { summary: "检查登录页面并记录基线", decision: { ...decision, basis_fact_ids: [factId] } },
    { viaAgent: true, author: "planner" },
  );
  assert.ok(Number.isInteger(intentId) && intentId > 0);
  const stored = (await pool.query("SELECT payload FROM exploration_nodes WHERE id=$1", [intentId])).rows[0].payload;
  assert.deepEqual(stored.decision.basis_fact_ids, [factId]);
});

test("active overlapping intents are rejected while a distinct method gets a warning", async () => {
  const id = await task();
  await graph.addIntent(
    id,
    { summary: "抓取 /assets/index-BgcBZbIS.js 和 /vuln 提取 API", test_key: "assets-vuln-api" },
    { viaAgent: true, author: "planner" },
  );
  await assert.rejects(
    graph.addIntent(id, { summary: "抓取 /assets/*.js 和 /vuln 提取 API 列表" }, { viaAgent: true, author: "planner" }),
    /存在重复方向.*共享关键词/,
  );
  const activeApi = await graph.addIntent(
    id,
    { summary: "检查 /api/login 的越权访问", test_key: "login-idor" },
    { viaAgent: true, author: "planner" },
  );
  assert.ok(activeApi > 0);
  const overlap = await graph.submitIntent(
    id,
    { summary: "测试 /api/login 的 SQL 注入", test_key: "login-sqli" },
    { viaAgent: true, author: "planner" },
  );
  assert.equal(overlap.outcome, "created");
  assert.ok(overlap.overlap_warnings?.length, "same endpoint with a different method should surface a warning");
  assert.match(overlap.overlap_warnings!.join("\n"), /\/api\/login/);
});
