import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { EvidenceStore } from "../src/domains/findings/evidence.ts";
import { TrafficStore } from "../src/domains/traffic/store.ts";
import { routeFindingView } from "../src/api/finding-view.ts";
import type { AppContext } from "../src/api/server.ts";

const config = loadConfig();
assert.match(decodeURIComponent(new URL(config.database.dsn).pathname), /test/i, "finding delete tests require an isolated test database");
const schema = "finding_delete_" + process.pid + "_" + Date.now();
const admin = new Pool({ connectionString: config.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);
const dir = await mkdtemp(path.join(tmpdir(), "gatyusha-finding-delete-"));
const traffic = new TrafficStore(path.join(dir, "traffic"));
const evidence = new EvidenceStore(pool, traffic, path.join(dir, "evidence"));
const findings = new FindingsService(pool, path.join(dir, "dlq"), evidence);
const ctx = { pool, findings } as unknown as AppContext;
const server = createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const handled = await routeFindingView(req, res, url, ctx, (r, status, value) => {
        r.writeHead(status, { "content-type": "application/json" });
        r.end(JSON.stringify(value));
      });
      if (!handled) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      }
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: (error as Error).message }));
    }
  })();
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

after(async () => {
  server.close();
  traffic.close();
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
  await rm(dir, { recursive: true, force: true });
});

async function createTask(name: string) {
  return Number((await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES($1,'finding delete fixture','running','pentest') RETURNING id", [name])).rows[0].id);
}

async function createFinding(taskId: number, name: string) {
  return Number((await pool.query("INSERT INTO findings(task_id,name,severity,status,vulnclass) VALUES($1,$2,'high','pending','fixture') RETURNING id", [taskId, name])).rows[0].id);
}

async function call(method: string, pathname: string, body?: unknown) {
  const response = await fetch(base + pathname, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

test("single finding delete succeeds after its task row was deleted", async () => {
  const taskId = await createTask("deleted task single");
  const id = await createFinding(taskId, "orphan single");
  await pool.query("DELETE FROM tasks WHERE id=$1", [taskId]);
  const response = await call("DELETE", `/api/exploration/findings/${id}`);
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json, { deleted: true, id });
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM findings WHERE id=$1", [id])).rows[0].n, 0);
});

test("bulk finding delete removes live and retired-task findings atomically", async () => {
  const deletedTask = await createTask("deleted task bulk");
  const orphanA = await createFinding(deletedTask, "orphan bulk A");
  const orphanB = await createFinding(deletedTask, "orphan bulk B");
  await pool.query("DELETE FROM tasks WHERE id=$1", [deletedTask]);
  const liveTask = await createTask("live task bulk");
  const live = await createFinding(liveTask, "live bulk");
  const response = await call("DELETE", "/api/exploration/findings", { ids: [String(orphanA), orphanB, live, 99999999] });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.deepEqual(response.json, { deleted: [orphanA, orphanB, live].sort((a, b) => a - b), missing: [99999999] });
  const remaining = await pool.query("SELECT count(*)::int AS n FROM findings WHERE id = ANY($1::bigint[])", [[orphanA, orphanB, live]]);
  assert.equal(remaining.rows[0].n, 0);
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM tasks WHERE id=$1", [liveTask])).rows[0].n, 1);
});

test("bulk finding delete validates the requested ids before changing data", async () => {
  const taskId = await createTask("validation task");
  const id = await createFinding(taskId, "validation finding");
  for (const body of [{}, { ids: [] }, { ids: ["0"] }, { ids: ["not-an-id"] }]) {
    const response = await call("DELETE", "/api/exploration/findings", body);
    assert.equal(response.status, 400, JSON.stringify(body));
  }
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM findings WHERE id=$1", [id])).rows[0].n, 1);
});
