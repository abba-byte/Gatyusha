import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { addIntent, claimNextIntent, createTask } from "../src/domains/tasks/host.ts";
import { registerTool, runTool, type ToolSchema } from "../src/domains/tools/gate.ts";
import {
  acquireResourceLock,
  busyResourceKeys,
  DEFAULT_RESOURCE_LOCK_SETTINGS,
  readResourceLockSettings,
  resolveToolResourceKey,
  ResourceLockBusyError,
} from "../src/domains/tools/resource-locks.ts";
import { SettingsService } from "../src/domains/settings/service.ts";
import { executionReceipts } from "../src/domains/tasks/evidence-receipts.ts";

const config = loadConfig();
assert.match(new URL(config.database.dsn).pathname, /test/i);
const schema = "reslock_" + process.pid + "_" + Date.now();
const admin = new Pool({ connectionString: config.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);

let taskId = 0;
let intentId = 0;

async function setupTask() {
  taskId = await createTask(pool, { name: "resource-lock-test", goal: "verify per-host concurrency and TTL" });
  await pool.query("UPDATE tasks SET status='running' WHERE id=$1", [taskId]);
  intentId = await addIntent(pool, taskId, "resource-lock-intent", 0);
  return { taskId, intentId };
}

async function cleanupLocks() {
  await pool.query("DELETE FROM task_resource_locks WHERE task_id=$1", [taskId]);
}

test("setup: task, intent and settings defaults", async () => {
  await setupTask();
  const settings = await readResourceLockSettings(pool);
  assert.deepEqual(settings, DEFAULT_RESOURCE_LOCK_SETTINGS, "默认每 host 并发 32、等待 30s、TTL 60s");
  const svc = new SettingsService(pool, "/tmp/resource-lock-dlq.jsonl");
  const payload = await svc.payload();
  assert.equal(payload.resource_lock_max_per_host, 32);
  assert.equal(payload.resource_lock_wait_seconds, 30);
  assert.equal(payload.resource_lock_ttl_seconds, 60);
});

test("settings: per-host limit and timeouts are configurable and validated", async () => {
  const svc = new SettingsService(pool, "/tmp/resource-lock-dlq.jsonl");
  const bad = await svc.apply({ resource_lock_max_per_host: 0 });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);
  const tooHigh = await svc.apply({ resource_lock_max_per_host: 129 });
  assert.equal(tooHigh.ok, false);
  const good = await svc.apply({ resource_lock_max_per_host: 3, resource_lock_wait_seconds: 5, resource_lock_ttl_seconds: 20 });
  assert.equal(good.ok, true);
  assert.deepEqual(await readResourceLockSettings(pool), { maxPerHost: 3, waitMs: 5000, ttlSeconds: 20 });
  await svc.apply({ resource_lock_max_per_host: 32, resource_lock_wait_seconds: 30, resource_lock_ttl_seconds: 60 });
});

test("key resolution: URL origin, asset id and unrelated tools", () => {
  assert.equal(resolveToolResourceKey("http_request", { url: "https://Example.test:443/a?b=1" }), "host:https://example.test");
  assert.equal(resolveToolResourceKey("download_file", { url: "http://example.test:8080/file.apk" }), "host:http://example.test:8080");
  assert.equal(resolveToolResourceKey("task_browser", { action: "navigate", url: "https://example.test/login" }), "host:https://example.test");
  assert.equal(resolveToolResourceKey("identify_asset", { asset_id: 42 }), "asset:42");
  assert.equal(resolveToolResourceKey("task_browser", { action: "list" }), null);
  assert.equal(resolveToolResourceKey("web_search", { query: "example" }), null);
});

test("semaphore: explicit limit 2, third caller waits and times out, different hosts/tasks are independent", async () => {
  await cleanupLocks();
  const key = "host:https://semaphore.test";
  const a = await acquireResourceLock(pool, { taskId, resourceKey: key, intentId }, { maxPerHost: 2, waitMs: 200, ttlSeconds: 5 });
  const b = await acquireResourceLock(pool, { taskId, resourceKey: key, intentId }, { maxPerHost: 2, waitMs: 200, ttlSeconds: 5 });
  await assert.rejects(
    acquireResourceLock(pool, { taskId, resourceKey: key, intentId }, { maxPerHost: 2, waitMs: 120, ttlSeconds: 5 }),
    (error: unknown) => error instanceof ResourceLockBusyError && error.retryable === true && error.maxPerHost === 2,
  );
  const otherHost = await acquireResourceLock(pool, { taskId, resourceKey: "host:https://other.test", intentId }, { waitMs: 0, ttlSeconds: 5 });
  const otherTask = await createTask(pool, { name: "resource-lock-other", goal: "isolation" });
  const otherTaskLock = await acquireResourceLock(pool, { taskId: otherTask, resourceKey: key }, { waitMs: 0, ttlSeconds: 5 });
  await a.release();
  await b.release();
  await otherHost.release();
  await otherTaskLock.release();
  assert.equal(Number((await pool.query("SELECT count(*)::int AS n FROM task_resource_locks WHERE task_id=$1", [taskId])).rows[0].n), 0, "release 后无残留锁");
});

test("semaphore: custom limit 1 and waiting caller acquires after release", async () => {
  await cleanupLocks();
  const key = "host:https://wait.test";
  const first = await acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 0, ttlSeconds: 5 });
  let acquired = false;
  const waiter = acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 1500, ttlSeconds: 5 }).then((lease) => {
    acquired = true;
    return lease;
  });
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(acquired, false, "上限为 1 时等待者不得提前进入");
  await first.release();
  const second = await waiter;
  assert.equal(acquired, true);
  await second.release();
});

test("TTL: expired lease auto-releases; heartbeat keeps a live lease", async () => {
  await cleanupLocks();
  const key = "host:https://ttl.test";
  // Simulate a crashed holder: no heartbeat, short TTL.
  const crashed = await acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 0, ttlSeconds: 0.25, heartbeat: false });
  assert.ok(crashed.expiresAt);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const afterExpiry = await acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 0, ttlSeconds: 5 });
  assert.equal(Number((await pool.query("SELECT count(*)::int AS n FROM task_resource_locks WHERE holder_token=$1", [crashed.token])).rows[0].n), 0, "过期行应被清理");
  await afterExpiry.release();

  const alive = await acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 0, ttlSeconds: 0.6 });
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await assert.rejects(
    acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 0, ttlSeconds: 5 }),
    (error: unknown) => error instanceof ResourceLockBusyError,
    "心跳续期期间锁不得被他人取得",
  );
  await alive.release();
  const next = await acquireResourceLock(pool, { taskId, resourceKey: key }, { maxPerHost: 1, waitMs: 0, ttlSeconds: 5 });
  await next.release();
});

test("gate: enforces per-host limit, releases on completion/error, and conflict is not an execution receipt", async () => {
  await cleanupLocks();
  const url = "https://gate-lock.test/api";
  let releaseFirst: (() => void) | undefined;
  let releaseSecond: (() => void) | undefined;
  const started: Record<string, () => void> = {};
  const startedPromise = (name: string) => new Promise<void>((resolve) => { started[name] = resolve; });
  const firstStarted = startedPromise("first");
  const secondStarted = startedPromise("second");
  const blockingTool = (key: string, startedName: string, setRelease: (fn: () => void) => void): ToolSchema => ({
    key,
    description: "lock holder",
    params: { url: "string" },
    required: ["url"],
    schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    execute: async () => {
      started[startedName]!();
      await new Promise<void>((done) => { setRelease(done); });
      return { ok: true };
    },
  });
  registerTool(blockingTool("test.resource_lock_first", "first", (fn) => { releaseFirst = fn; }));
  registerTool(blockingTool("test.resource_lock_second", "second", (fn) => { releaseSecond = fn; }));
  registerTool({
    key: "test.resource_lock_probe",
    description: "lock probe",
    params: { url: "string" },
    required: ["url"],
    schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    execute: async () => ({ ok: true }),
  });
  registerTool({
    key: "test.resource_lock_boom",
    description: "lock failure releases",
    params: { url: "string" },
    required: ["url"],
    schema: { type: "object", properties: { url: { type: "string" } }, required: ["url"], additionalProperties: false },
    execute: async () => { throw new Error("boom"); },
  });
  const ctx = {
    businessKind: "worker",
    businessId: `task-${taskId}-intent-${intentId}`,
    agentKey: "worker",
    taskId,
    intentId,
  };
  const locks = { maxPerHost: 2, waitMs: 0, ttlSeconds: 5 };
  const first = runTool(pool, "test.resource_lock_first", { url }, ctx, { resourceLocks: locks });
  await firstStarted;
  const second = runTool(pool, "test.resource_lock_second", { url }, ctx, { resourceLocks: locks });
  await secondStarted;
  const third = await runTool(pool, "test.resource_lock_probe", { url }, ctx, { resourceLocks: locks });
  assert.equal(third.status, "resource-busy");
  assert.equal(third.retryable, true);
  assert.match(third.error ?? "", /可重试/);
  assert.ok(third.toolCallId);
  const conflictRow = (await pool.query("SELECT is_error,execution_ms,error_text FROM tool_calls WHERE id=$1", [third.toolCallId])).rows[0];
  assert.equal(conflictRow.is_error, true);
  assert.equal(conflictRow.execution_ms, null, "锁冲突未执行，不产生执行时长");
  const receipts = await executionReceipts(pool, { taskId, intentId });
  assert.ok(!receipts.some((r) => Number(r.id) === Number(third.toolCallId)), "锁冲突回执不得作为漏洞执行证据");
  releaseFirst?.();
  releaseSecond?.();
  const firstResult = await first;
  const secondResult = await second;
  assert.equal(firstResult.status, "executed");
  assert.equal(secondResult.status, "executed");
  const retry = await runTool(pool, "test.resource_lock_probe", { url }, ctx, { resourceLocks: locks });
  assert.equal(retry.status, "executed", "锁释放后重试成功");
  const completedReceipts = await executionReceipts(pool, { taskId, intentId });
  assert.ok(completedReceipts.some((r) => Number(r.id) === Number(retry.toolCallId)), "成功执行回执可被证据查询");
  const boom = await runTool(pool, "test.resource_lock_boom", { url }, ctx, { resourceLocks: locks });
  assert.equal(boom.status, "blocked");
  const afterBoom = await runTool(pool, "test.resource_lock_probe", { url }, ctx, { resourceLocks: locks });
  assert.equal(afterBoom.status, "executed", "工具抛错后锁也必须释放");
  await cleanupLocks();
});

test("claimNextIntent: skips saturated host/asset intent until its resource is free", async () => {
  await cleanupLocks();
  const asset = (await pool.query(
    "INSERT INTO assets(type,url,domain) VALUES('service',$1,'claim-lock.test') RETURNING id",
    ["https://claim-lock.test/login"],
  )).rows[0];
  const assetId = Number(asset.id);
  await pool.query("UPDATE exploration_nodes SET state='done' WHERE task_id=$1 AND state='open'", [taskId]);
  const blockedIntent = await addIntent(pool, taskId, "needs saturated host", 10);
  await pool.query("UPDATE exploration_nodes SET payload=$2::jsonb WHERE id=$1", [blockedIntent, JSON.stringify({ asset_ids: [assetId] })]);
  await pool.query("INSERT INTO exploration_anchors(node_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [blockedIntent, assetId]);
  const freeIntent = await addIntent(pool, taskId, "free host", 0);

  const hostKey = "host:https://claim-lock.test";
  const held = await acquireResourceLock(pool, { taskId, resourceKey: hostKey, intentId }, { maxPerHost: 2, waitMs: 0, ttlSeconds: 5 });
  // Saturate the configured limit (2) for the host.
  const held2 = await acquireResourceLock(pool, { taskId, resourceKey: hostKey, intentId }, { maxPerHost: 2, waitMs: 0, ttlSeconds: 5 });
  assert.deepEqual((await busyResourceKeys(pool, taskId, 2)).sort(), [hostKey, `asset:${assetId}`].sort());
  const claim1 = await claimNextIntent(pool, taskId, "w-lock");
  assert.equal(claim1.claimed, true);
  assert.equal(claim1.intentId, freeIntent, "资源饱和的意图应被跳过，先领取无冲突意图");
  const claim2 = await claimNextIntent(pool, taskId, "w-lock");
  assert.equal(claim2.claimed, false, "仅剩资源饱和意图时暂不领取");
  await held.release();
  await held2.release();
  const claim3 = await claimNextIntent(pool, taskId, "w-lock");
  assert.equal(claim3.claimed, true);
  assert.equal(claim3.intentId, blockedIntent, "锁释放后原意图可领取");
  await cleanupLocks();
});

test("teardown", async () => {
  await pool.query("DELETE FROM tasks WHERE id=$1", [taskId]);
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});
