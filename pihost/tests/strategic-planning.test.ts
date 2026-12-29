import assert from "node:assert/strict";
import { test, after } from "node:test";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { ExplorationService } from "../src/domains/exploration/service.ts";
import { StrategicPlanning } from "../src/domains/strategic/service.ts";
import { scoreExploration } from "../src/domains/strategic/scoring.ts";
import { strategicDefaults, strategicRevision, strategyCompletionReady } from "../src/domains/strategic/settings.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { TaskArchives } from "../src/domains/tasks/archives.ts";
import { claimNextIntent } from "../src/domains/tasks/host.ts";
const base = loadConfig();
assert.match(new URL(base.database.dsn).pathname, /test/i);
const schema = "strategy_" + process.pid + "_" + Date.now(),
  admin = new Pool({ connectionString: base.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: base.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);
const service = new StrategicPlanning(pool),
  graph = new ExplorationService(pool);
await service.seed();
after(async () => {
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});
async function task() {
  const id = Number(
    (
      await pool.query(
        "INSERT INTO tasks(name,goal,status) VALUES('isolated strategy fixture','fixture','running') RETURNING id",
      )
    ).rows[0].id,
  );
  await graph.ensure(id);
  await service.initialize(id);
  return id;
}
const contract = (name: string) => ({
  surface: "/fixture",
  action: "read " + name,
  invariant: "tenant ownership",
  identity_context: "account-a/account-b",
});
const intent = (name: string) => ({
  summary: name,
  validation_contract: contract(name),
  branch_key: name,
  hypothesis: "compare the same object across accounts",
  stop_condition: "one controlled response",
});
test("specialist admission is bounded, round-owned and deduplicates across producers", async () => {
  const id = await task(),
    round = await service.reserve(id, "counter_planner");
  assert.ok(round);
  const ctx = {
    businessKind: "planner",
    businessId: "fixture",
    agentKey: "counter_planner",
    taskId: id,
    planningToken: round.token,
  };
  await assert.rejects(service.context(ctx, true), /独立/);
  await service.review(ctx, {
    phase: "independent",
    summary: "check tenant ownership",
    hypotheses: ["different account"],
    basis_ids: [],
  });
  assert.ok((await service.context(ctx, true)).primary_directions);
  const one = await graph.addIntent(id, intent("a"), {
    viaAgent: true,
    author: "counter_planner",
    planningToken: round.token,
  });
  const duplicate = await graph.addIntent(
    id,
    { ...intent("a"), summary: "another display title" },
    { viaAgent: true, author: "planner" },
  );
  assert.equal(one, duplicate);
  await graph.addIntent(id, intent("b"), { viaAgent: true, author: "counter_planner", planningToken: round.token });
  await assert.rejects(
    graph.addIntent(id, intent("c"), { viaAgent: true, author: "counter_planner", planningToken: round.token }),
    /上限/,
  );
  await assert.rejects(
    graph.addIntent(id, intent("d"), { viaAgent: true, author: "counter_planner", planningToken: "forged" }),
    /租约/,
  );
  await pool.query("UPDATE tasks SET paused=true WHERE id=$1", [id]);
  await assert.rejects(service.review(ctx, { phase: "final", summary: "stale round" }), /暂停/);
  await service.finish(id, round, "", true);
  assert.equal((await pool.query("SELECT paused FROM tasks WHERE id=$1", [id])).rows[0].paused, true);
});
test("scoring and review writes do not wake planning; new observed evidence does", async () => {
  const id = await task(),
    before = await strategicRevision(pool, id, "business_logic");
  await service.values.refresh(id);
  assert.equal(before, await strategicRevision(pool, id, "business_logic"));
  const count = (await pool.query("SELECT count(*) n FROM exploration_score_history WHERE task_id=$1", [id])).rows[0].n;
  await service.values.refresh(id);
  assert.equal(
    count,
    (await pool.query("SELECT count(*) n FROM exploration_score_history WHERE task_id=$1", [id])).rows[0].n,
  );
  const r = await service.reserve(id, "business_logic");
  assert.ok(r);
  await service.review(
    { taskId: id, agentKey: "business_logic", planningToken: r.token, businessKind: "planner", businessId: "fixture" },
    { phase: "final", summary: "no evidence; revisit after model publication" },
  );
  assert.equal(before, await strategicRevision(pool, id, "business_logic"));
  await service.finish(id, r);
  assert.equal(await service.reserve(id, "business_logic"), null);
  await graph.recordFact(id, {
    summary: "fresh fixture observation",
    confidence: "observed",
    evidence: "HTTP 200 from local fixture",
  });
  assert.notEqual(before, await strategicRevision(pool, id, "business_logic"));
});
test("business scenarios are task-scoped and supported states require observed evidence", async () => {
  const id = await task(),
    other = await task(),
    system = Number(
      (
        await pool.query(
          "INSERT INTO business_systems(name,target) VALUES('local fixture','http://127.0.0.1') RETURNING id",
        )
      ).rows[0].id,
    );
  await pool.query("INSERT INTO task_business_models(task_id,system_id) VALUES($1,$2)", [id, system]);
  const round = await service.reserve(id, "business_logic");
  assert.ok(round);
  const ctx = {
    taskId: id,
    agentKey: "business_logic",
    planningToken: round.token,
    businessKind: "planner",
    businessId: "fixture",
  };
  const input = {
    system_id: system,
    scenario_key: "order-replay",
    title: "replay after cancellation",
    hypothesis: "cancelled order remains payable",
    invariant: "cancelled order cannot change balance",
    actors: ["buyer"],
    steps: ["read status", "cancel", "replay once"],
  };
  const scenario = await service.scenario(ctx, input);
  assert.equal(scenario.state, "hypothesis");
  await assert.rejects(service.scenario(ctx, { ...input, state: "supported" }), /observed/);
  const f = await graph.recordFact(other, { summary: "foreign evidence", confidence: "observed", evidence: "fixture" });
  await assert.rejects(service.scenario(ctx, { ...input, basis_fact_ids: [f] }), /当前任务/);
  const plan = await graph.addIntent(
    id,
    { ...intent("business-step"), business_system_id: system, scenario_id: scenario.id },
    { viaAgent: true, author: "business_logic", planningToken: round.token },
  );
  assert.ok(plan);
  await service.finish(id, round, "model error");
  assert.equal((await pool.query("SELECT status FROM tasks WHERE id=$1", [id])).rows[0].status, "running");
});
test("three concurrent claims share one queue, preserve dependencies and charge source time", async () => {
  const id = await task();
  const main = await graph.addIntent(id, { summary: "main", test_key: "main" }),
    business = await graph.addIntent(id, { summary: "logic", test_key: "logic" }),
    counter = await graph.addIntent(id, { summary: "counter", test_key: "counter" });
  await pool.query(
    "UPDATE exploration_nodes SET payload=payload||jsonb_build_object('authored_by',$2::text) WHERE id=$1",
    [business, "business_logic"],
  );
  await pool.query(
    "UPDATE exploration_nodes SET payload=payload||jsonb_build_object('authored_by',$2::text) WHERE id=$1",
    [counter, "counter_planner"],
  );
  const claimed = await Promise.all([1, 2, 3].map((i) => claimNextIntent(pool, id, "worker-" + i)));
  assert.deepEqual(new Set(claimed.map((c) => c.intentId)), new Set([main, business, counter]));
  assert.equal((await pool.query("SELECT count(*)::int n FROM strategy_dispatch WHERE task_id=$1", [id])).rows[0].n, 3);
  const low = await graph.addIntent(id, { summary: "low", priority: 1, test_key: "old-low" }),
    high = await graph.addIntent(id, { summary: "high", priority: 10, test_key: "new-high" });
  await pool.query("UPDATE exploration_nodes SET created_at=now()-interval '20 minutes' WHERE id=$1", [low]);
  // Priority dominates aging: an aged priority-1 intent must not starve a fresh priority-10 intent.
  assert.equal((await claimNextIntent(pool, id, "worker-priority")).intentId, high);
  // Aging compensation is bounded but still lets a long-waiting near-priority intent overtake a fresh one.
  const agedMid = await graph.addIntent(id, { summary: "aged-mid", priority: 6, test_key: "aged-mid" }),
    freshHigher = await graph.addIntent(id, { summary: "fresh-higher", priority: 7, test_key: "fresh-higher" });
  await pool.query("UPDATE exploration_nodes SET created_at=now()-interval '20 minutes' WHERE id=$1", [agedMid]);
  assert.equal((await claimNextIntent(pool, id, "worker-compensation")).intentId, agedMid);
  // Independent verification gets a bounded scheduling bonus so pending findings are not starved.
  const verify = await graph.addIntent(id, { summary: "verify-finding", priority: 6, test_key: "verify-finding" });
  await pool.query("UPDATE exploration_nodes SET payload=payload||'{\"scheduling_class\":\"verification\"}'::jsonb WHERE id=$1", [verify]);
  assert.equal((await claimNextIntent(pool, id, "worker-verification")).intentId, verify);
  await pool.query("UPDATE tasks SET paused=true WHERE id=$1", [id]);
  assert.equal((await claimNextIntent(pool, id, "paused")).claimed, false);
  assert.equal((await pool.query("SELECT state FROM exploration_nodes WHERE id=$1", [freshHigher])).rows[0].state, "open");
});
test("ordinary completion waits for roles, but errors, disabled roles and deadline reserve stay bounded", async () => {
  const id = await task();
  assert.equal(await strategyCompletionReady(pool, id), false);
  for (const role of ["business_logic", "counter_planner"] as const) {
    const round = await service.reserve(id, role);
    assert.ok(round);
    assert.equal(await strategyCompletionReady(pool, id), false);
    await service.finish(id, round, "fixture unavailable");
  }
  assert.equal(await strategyCompletionReady(pool, id), true);
  await graph.recordFact(id, { summary: "changed", confidence: "observed", evidence: "fixture" });
  assert.equal(await strategyCompletionReady(pool, id), false);
  await pool.query("UPDATE tasks SET deadline_at=now()+interval '10 seconds' WHERE id=$1", [id]);
  assert.equal(await strategyCompletionReady(pool, id), true);
  assert.equal(await service.reserve(id, "counter_planner"), null);
});
test("exploration scores distinguish confirmed impact, cost and causal branches without path summation", () => {
  const nodes = [
    { id: "1", kind: "intent", state: "open", priority: 5, payload: {} },
    { id: "2", kind: "fact", state: "confirmed", payload: { confidence: "observed", evidence: "real" } },
    { id: "3", kind: "intent", state: "open", priority: 5, payload: {} },
    { id: "4", kind: "finding", state: "confirmed", payload: { severity: "critical" } },
  ];
  const edges = [
    { src: "1", dst: "2", rel: "yields" },
    { src: "2", dst: "3", rel: "derived_from" },
    { src: "3", dst: "4", rel: "yields" },
  ];
  const a = scoreExploration(1, nodes, edges),
    b = scoreExploration(1, nodes, edges, [], [{ node_id: "4", verification_status: "verified" }]);
  assert.ok(b.scores.get("4")!.score > a.scores.get("4")!.score);
  assert.equal(a.branches.length, 1);
  assert.equal(new Set(a.branches[0]!.node_ids).size, 4);
  const expensive = scoreExploration(1, nodes, edges, [], [], [{ node_id: "3", charged_seconds: 900 }]);
  assert.ok(expensive.scores.get("3")!.score < a.scores.get("3")!.score);
  assert.equal(nodes[0]!.payload && "exploration_value" in nodes[0]!.payload, false);
  const cycle = scoreExploration(1, nodes, [...edges, { src: "3", dst: "1", rel: "derived_from" }]);
  assert.equal(cycle.scores.size, 4);
});

test("strategic score history and round reviews survive cold archive restore", async () => {
  const id = await task(),
    round = await service.reserve(id, "counter_planner");
  assert.ok(round);
  await service.review(
    {
      taskId: id,
      agentKey: "counter_planner",
      planningToken: round.token,
      businessKind: "planner",
      businessId: "fixture",
    },
    { phase: "independent", summary: "preserve review provenance" },
  );
  await service.finish(id, round, "fixture finished");
  await service.values.refresh(id);
  await pool.query("UPDATE tasks SET status='done',completed_at=now() WHERE id=$1", [id]);
  const before = await service.state(id),
    count = Number(
      (await pool.query("SELECT count(*) n FROM exploration_score_history WHERE task_id=$1", [id])).rows[0].n,
    );
  const dir = await mkdtemp(path.join(tmpdir(), "strategy-archive-"));
  try {
    const archives = new TaskArchives(pool, dir),
      job = await archives.queue(id);
    await archives.runOne();
    assert.equal((await pool.query("SELECT state FROM task_archives WHERE id=$1", [job.id])).rows[0].state, "ready");
    await archives.queueRestore(Number(job.id));
    await archives.runOne();
    assert.deepEqual((await service.state(id)).reviews, before.reviews);
    assert.equal(
      Number((await pool.query("SELECT count(*) n FROM exploration_score_history WHERE task_id=$1", [id])).rows[0].n),
      count,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
