import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { addIntent, claimNextIntent, createTask, recoverOnBoot, retryIntent, reapStaleIntents } from "../src/domains/tasks/host.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { loadConfig } from "../src/config.ts";

const config = loadConfig();
assert.match(new URL(config.database.dsn).pathname,/test/i);
const schema='host_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});await admin.query('CREATE SCHEMA '+schema);
const pool = new Pool({ connectionString: config.database.dsn,options:'-c search_path='+schema });
await runMigrations(pool);
let taskId: number;

test("setup: create task + intents", async () => {
  taskId = await createTask(pool, { name: "host-test", goal: "测 CAS/重试/恢复" });
  await pool.query("UPDATE tasks SET status='running' WHERE id=$1", [taskId]);
  await addIntent(pool, taskId, "low", 0);
  await addIntent(pool, taskId, "high", 10);
  await addIntent(pool, taskId, "mid", 5);
});

test("claim follows priority order", async () => {
  const c1 = await claimNextIntent(pool, taskId, "w1");
  assert.equal(c1.claimed, true);
  const c2 = await claimNextIntent(pool, taskId, "w1");
  assert.equal(c2.claimed, true);
  const order = [c1.intentId, c2.intentId];
  const priorities = await pool.query(
    "SELECT id, priority FROM exploration_nodes WHERE id = ANY($1) ORDER BY priority DESC",
    [order],
  );
  assert.deepEqual(
    priorities.rows.map((r) => Number(r.id)),
    order,
    "应按 priority DESC 领取",
  );
});

test("concurrent claims never double-claim one intent (CAS)", async () => {
  const claims = await Promise.all(
    Array.from({ length: 6 }, (_, i) => claimNextIntent(pool, taskId, `w${i}`)),
  );
  const ids = claims.filter((c) => c.claimed).map((c) => c.intentId);
  assert.equal(ids.length, 1, "只剩 1 个 open 意图，并发 6 个 worker 只有 1 个领到");
});

test("retryIntent requeues under maxAttempts, exhausts at cap", async () => {
  const fresh = await addIntent(pool, taskId, "retry-target", 0);
  const c = await claimNextIntent(pool, taskId, "w9");
  assert.equal(c.intentId, fresh); // 唯一 open 意图
  const r1 = await retryIntent(pool, fresh, 5);
  assert.equal(r1, "requeued");
  const c2 = await claimNextIntent(pool, taskId, "w9");
  assert.equal(c2.intentId, fresh); // requeue 后可再领取，attempts=2
  const r2 = await retryIntent(pool, fresh, 2);
  assert.equal(r2, "exhausted", "attempts>=2 应落 exhausted");
  assert.equal(await retryIntent(pool,fresh,2),'unchanged','terminal intent cannot be retried by a stale error handler');
});

test("recoverOnBoot resets running intents to open", async () => {
  await addIntent(pool, taskId, "recover-target", 0);
  const c = await claimNextIntent(pool, taskId, "wA");
  assert.ok(c.intentId);
  const claimedAttempts = Number((await pool.query<{ attempts: number }>("SELECT attempts FROM exploration_nodes WHERE id=$1", [c.intentId])).rows[0]!.attempts);
  const before = await pool.query<{ count: string }>("SELECT count(*) AS count FROM exploration_nodes WHERE state='running'");
  assert.ok(Number(before.rows[0]!.count) >= 1);
  const rec = await recoverOnBoot(pool);
  assert.ok(rec.intentsReset >= 1, "running 意图应被重置");
  const after = await pool.query<{ count: string }>("SELECT count(*) AS count FROM exploration_nodes WHERE state='running'");
  assert.equal(Number(after.rows[0]!.count), 0);
  const recoveredAttempts = Number((await pool.query<{ attempts: number }>("SELECT attempts FROM exploration_nodes WHERE id=$1", [c.intentId])).rows[0]!.attempts);
  assert.equal(recoveredAttempts, Math.max(claimedAttempts - 1, 0), "process-restart recovery must not consume a logical attempt");
  const reclaimed = await claimNextIntent(pool, taskId, "wA", c.intentId);
  assert.equal(reclaimed.claimed, true);
  assert.equal(Number((await pool.query<{ attempts: number }>("SELECT attempts FROM exploration_nodes WHERE id=$1", [c.intentId])).rows[0]!.attempts), claimedAttempts, "reclaim after restart keeps the same attempt number so prior-attempt evidence stays valid");
});

test("transient model errors requeue without consuming attempts and honour not_before", async () => {
  const id = Number((await pool.query(
    "INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload,attempts,claimed_by,claimed_at) SELECT $1,exploration_id,'intent','running','planner',5,'transient-target','{}',1,'wT',now() FROM tasks WHERE id=$1 RETURNING id",
    [taskId],
  )).rows[0].id);
  assert.equal(await retryIntent(pool, id, 2, { transient: true }), "requeued");
  const row = (await pool.query("SELECT state,attempts,transient_failures,not_before FROM exploration_nodes WHERE id=$1", [id])).rows[0];
  assert.equal(row.state, "open");
  assert.equal(Number(row.attempts), 0, "transient failure must not consume the semantic attempt budget");
  assert.equal(Number(row.transient_failures), 1);
  const firstDelay = new Date(row.not_before).getTime() - Date.now();
  assert.ok(firstDelay > 10_000 && firstDelay <= 20_000, `first transient backoff should be ~15s, got ${firstDelay}ms`);
  assert.equal((await claimNextIntent(pool, taskId, "wT", id)).claimed, false, "intent is not claimable before not_before");
  await pool.query("UPDATE exploration_nodes SET not_before=now()-interval '1 second' WHERE id=$1", [id]);
  assert.equal((await claimNextIntent(pool, taskId, "wT", id)).claimed, true);
  assert.equal(await retryIntent(pool, id, 2, { transient: true }), "requeued");
  const second = (await pool.query("SELECT state,attempts,transient_failures,not_before FROM exploration_nodes WHERE id=$1", [id])).rows[0];
  assert.equal(Number(second.transient_failures), 2);
  const secondDelay = new Date(second.not_before).getTime() - Date.now();
  assert.ok(secondDelay > 20_000 && secondDelay <= 35_000, `second transient backoff should be ~30s, got ${secondDelay}ms`);
  await pool.query("UPDATE exploration_nodes SET not_before=now()-interval '1 second' WHERE id=$1", [id]);
  assert.equal((await claimNextIntent(pool, taskId, "wT", id)).claimed, true);
  assert.equal(await retryIntent(pool, id, 2, { transient: true, backoffSeconds: 120 }), "requeued");
  const third = (await pool.query("SELECT not_before FROM exploration_nodes WHERE id=$1", [id])).rows[0];
  const thirdDelay = new Date(third.not_before).getTime() - Date.now();
  assert.ok(thirdDelay > 100_000 && thirdDelay <= 125_000, `explicit backoffSeconds should be honoured, got ${thirdDelay}ms`);
});

test("top-level seed intent is never auto-exhausted", async () => {
  const seed = Number((await pool.query(
    "INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload,attempts,claimed_by,claimed_at) SELECT $1,exploration_id,'intent','running','seed',8,'seed-target','{}',3,'wS',now() FROM tasks WHERE id=$1 RETURNING id",
    [taskId],
  )).rows[0].id);
  assert.equal(await retryIntent(pool, seed, 3), "requeued");
  const row = (await pool.query("SELECT state,attempts,transient_failures,not_before FROM exploration_nodes WHERE id=$1", [seed])).rows[0];
  assert.equal(row.state, "open", "seed intent must not land in exhausted");
  assert.ok(Number(row.attempts) < 3);
  assert.equal(Number(row.transient_failures), 1);
  assert.ok(row.not_before);
});

test("stale running intent leases are reclaimed unless active in this process", async () => {
  const stale = Number((await pool.query(
    "INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload,attempts,claimed_by,claimed_at,heartbeat_at) SELECT $1,exploration_id,'intent','running','planner',1,'stale-lease','{}',2,'wDead',now()-interval '10 minutes',now()-interval '10 minutes' FROM tasks WHERE id=$1 RETURNING id",
    [taskId],
  )).rows[0].id);
  const active = Number((await pool.query(
    "INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload,attempts,claimed_by,claimed_at,heartbeat_at) SELECT $1,exploration_id,'intent','running','planner',1,'active-lease','{}',2,'wLive',now()-interval '10 minutes',now()-interval '10 minutes' FROM tasks WHERE id=$1 RETURNING id",
    [taskId],
  )).rows[0].id);
  const result = await reapStaleIntents(pool, taskId, [active], 60_000);
  assert.equal(result.requeued, 1);
  const staleRow=(await pool.query("SELECT state,attempts FROM exploration_nodes WHERE id=$1",[stale])).rows[0];
  assert.equal(staleRow.state,'open');
  assert.equal(Number(staleRow.attempts),1,'reclaimed lease must not consume a logical attempt');
  assert.equal((await pool.query("SELECT state FROM exploration_nodes WHERE id=$1",[active])).rows[0].state,'running','active in-process work is never reclaimed');
});

test("teardown", async () => {
  await pool.query("DELETE FROM tasks WHERE id=$1", [taskId]);
  await pool.end();
  await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();
});
