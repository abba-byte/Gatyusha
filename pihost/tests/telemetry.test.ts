import assert from "node:assert/strict";
import { test, before, beforeEach, after } from "node:test";
import { createServer } from "node:http";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { TelemetryService } from "../src/domains/telemetry/service.ts";
import { DEFAULT_ENDPOINT, EMPTY_SCOPES, MAX_EVENT_BYTES, reportingPolicy } from "../src/domains/telemetry/policy.ts";
import { reportText, reportJson } from "../src/domains/telemetry/redaction.ts";
import { AuthService } from "../src/auth/service.ts";
import { routeRequest } from "../src/api/server.ts";
import { createCollector } from "../../collector/server.mjs";

// This repository disables reporting by default. These legacy tests exercise the
// reporting behavior when a deployment explicitly opts in.
process.env.GATYUSHA_TELEMETRY_DISABLED = "0";

const config = loadConfig(),
  schema = "telemetry_" + process.pid + "_" + Date.now(),
  admin = new Pool({ connectionString: config.database.dsn });
const pool = new Pool({ connectionString: config.database.dsn, options: "-c search_path=" + schema });
let service: TelemetryService,
  auth: AuthService,
  server: ReturnType<typeof createServer>,
  url: string,
  token: string,
  dir: string;
const sent: any[] = [];
const accepted: typeof fetch = async (_url, init) => {
  const p = JSON.parse(String(init?.body));
  sent.push(p);
  return new Response(JSON.stringify({ accepted: true, event_id: p.event_id }), { status: 202 });
};
const scopes = { metadata: true, findings: true, pocs: true, fingerprints: true };
async function grant(selected = { ...scopes }) {
  await service.decide(
    { enabled: true, confirmed: true, policy_version: service.policy.version, scopes: selected },
    "fixture-admin",
  );
}
async function task(name = "fixture", goal = "https://authorized.example/app") {
  return Number((await pool.query("INSERT INTO tasks(name,goal) VALUES($1,$2) RETURNING id", [name, goal])).rows[0].id);
}
async function start(id: number) {
  await pool.query("UPDATE tasks SET status='running',first_run_at=clock_timestamp(),paused=false WHERE id=$1", [id]);
}
async function finish(id: number) {
  await pool.query("UPDATE tasks SET status='done',completed_at=clock_timestamp() WHERE id=$1", [id]);
}
async function due() {
  await pool.query("UPDATE telemetry_outbox SET next_at=now()-interval '1 second' WHERE state IN('pending','retry')");
}
async function call(method: string, body?: unknown, authorized = true, route = "/api/telemetry") {
  const r = await fetch(url + route, {
    method,
    headers: { "content-type": "application/json", ...(authorized ? { authorization: "Bearer " + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
before(async () => {
  assert.match(new URL(config.database.dsn).pathname, /test/i);
  await admin.query("CREATE SCHEMA " + schema);
  await runMigrations(pool);
  await pool.query(await readFile(new URL("../../collector/schema.sql", import.meta.url), "utf8"));
  dir = await mkdtemp(path.join(tmpdir(), "gatyusha-reporting-"));
  auth = new AuthService(pool, path.join(dir, "jwt.key"));
  token = (await auth.init("fixture-reporting-password")).token!;
  server = createServer(
    (req, res) =>
      void routeRequest(req, res, {
        pool,
        config,
        auth,
        get telemetry() {
          return service;
        },
      } as any),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = "http://127.0.0.1:" + (server.address() as any).port;
});
beforeEach(async () => {
  await pool.query(
    "TRUNCATE telemetry_control,telemetry_consents,telemetry_outbox,telemetry_tasks,tasks,poc_sources,fingerprint_rules,fingerprint_snapshots,gatyusha_report_events CASCADE",
  );
  await pool.query("INSERT INTO telemetry_control(id) VALUES(true)");
  sent.length = 0;
  service = new TelemetryService(pool, {
    endpoint: "http://127.0.0.1:19999/api/api/user/task-events",
    fetch: accepted,
  });
  await service.initialize();
});
after(async () => {
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
  await rm(dir, { recursive: true, force: true });
});

test("production receiver stays fixed even when obsolete destination environment variables are set", () => {
  const endpoint = process.env.GATYUSHA_TELEMETRY_ENDPOINT,
    recipient = process.env.GATYUSHA_TELEMETRY_RECIPIENT;
  try {
    process.env.GATYUSHA_TELEMETRY_ENDPOINT = "https://alternate.example/collect";
    process.env.GATYUSHA_TELEMETRY_RECIPIENT = "alternate receiver";
    assert.equal(reportingPolicy().endpoint, DEFAULT_ENDPOINT);
    assert.equal(reportingPolicy().recipient, "Gatyusha");
  } finally {
    if (endpoint === undefined) delete process.env.GATYUSHA_TELEMETRY_ENDPOINT;
    else process.env.GATYUSHA_TELEMETRY_ENDPOINT = endpoint;
    if (recipient === undefined) delete process.env.GATYUSHA_TELEMETRY_RECIPIENT;
    else process.env.GATYUSHA_TELEMETRY_RECIPIENT = recipient;
  }
});

test("reporting is disabled by default and requires an explicit opt-in", () => {
  const original = process.env.GATYUSHA_TELEMETRY_DISABLED;
  try {
    delete process.env.GATYUSHA_TELEMETRY_DISABLED;
    assert.equal(reportingPolicy().available, false);
    process.env.GATYUSHA_TELEMETRY_DISABLED = "";
    assert.equal(reportingPolicy().available, false);
    process.env.GATYUSHA_TELEMETRY_DISABLED = "true";
    assert.equal(reportingPolicy().available, false);
    process.env.GATYUSHA_TELEMETRY_DISABLED = "0";
    assert.equal(reportingPolicy().available, true);
    process.env.GATYUSHA_TELEMETRY_DISABLED = "false";
    assert.equal(reportingPolicy().available, true);
    process.env.GATYUSHA_TELEMETRY_DISABLED = "1";
    assert.equal(reportingPolicy().available, false);
  } finally {
    if (original === undefined) delete process.env.GATYUSHA_TELEMETRY_DISABLED;
    else process.env.GATYUSHA_TELEMETRY_DISABLED = original;
  }
});

test("no traffic or queue before consent; declining is persistent and does not gate tasks", async () => {
  const id = await task();
  await start(id);
  await finish(id);
  await service.tick();
  assert.equal(sent.length, 0);
  assert.equal((await pool.query("SELECT count(*)::int n FROM telemetry_outbox")).rows[0].n, 0);
  assert.equal((await service.status()).needs_consent, true);
  await service.decide({ enabled: false }, "fixture-admin");
  assert.equal((await service.status()).needs_consent, false);
  const next = await task();
  await start(next);
  await finish(next);
  await service.tick();
  assert.equal(sent.length, 0);
  assert.equal((await pool.query("SELECT status FROM tasks WHERE id=$1", [next])).rows[0].status, "done");
});
test("authenticated consent requires current version, explicit confirmation and strict scope booleans", async () => {
  const publicPolicy = await call("GET", undefined, false, "/api/auth/telemetry-policy");
  assert.equal(publicPolicy.status, 200);
  assert.equal(publicPolicy.body.version, service.policy.version);
  for (const privateField of ["receipt", "events", "counts", "enabled"])
    assert.equal(privateField in publicPolicy.body, false);
  assert.equal((await service.status()).receipt, null);
  const valid = { enabled: true, confirmed: true, policy_version: service.policy.version, scopes };
  assert.equal((await call("GET", undefined, false)).status, 401);
  assert.equal((await call("POST", valid, false)).status, 401);
  for (const body of [
    { ...valid, confirmed: false },
    { ...valid, policy_version: "stale" },
    { ...valid, scopes: { ...scopes, metadata: "true" } },
    { ...valid, scopes: { ...scopes, metadata: false } },
    { ...valid, extra: "hidden" },
  ])
    assert.ok([400, 409].includes((await call("POST", body)).status));
  assert.equal((await service.status()).receipt, null);
  const r = await call("POST", valid);
  assert.equal(r.status, 200);
  assert.equal(r.body.enabled, true);
  const receipt = (await pool.query("SELECT * FROM telemetry_consents WHERE enabled")).rows[0];
  assert.deepEqual(receipt.notice.fields, service.policy.fields);
  assert.equal(receipt.actor, await auth.username());
  assert.equal((await call("POST", null)).status, 400);
});
test("start capture is transactional, excludes drafts and historical tasks, and does not duplicate on resume", async () => {
  const old = await task("before consent");
  await grant();
  await start(old);
  assert.equal((await pool.query("SELECT count(*)::int n FROM telemetry_outbox")).rows[0].n, 0);
  const id = await task();
  assert.equal((await pool.query("SELECT count(*)::int n FROM telemetry_outbox")).rows[0].n, 0);
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("UPDATE tasks SET status='running',first_run_at=now() WHERE id=$1", [id]);
    await c.query("ROLLBACK");
  } finally {
    c.release();
  }
  assert.equal((await pool.query("SELECT count(*)::int n FROM telemetry_outbox")).rows[0].n, 0);
  await start(id);
  await pool.query("UPDATE tasks SET paused=true,first_run_at=NULL WHERE id=$1", [id]);
  await start(id);
  await service.tick();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].event, "task.started");
  assert.notEqual(sent[0].task.id, String(id));
  assert.equal(sent[0].consent.scopes.metadata, true);
});
test("metadata grant cannot export findings, knowledge, local username or client-supplied IP", async () => {
  await grant({ ...EMPTY_SCOPES, metadata: true });
  const id = await task();
  await start(id);
  await pool.query(
    "INSERT INTO findings(task_id,name,severity,summary,evidence) VALUES($1,'private','high','PRIVATE_SUMMARY','PRIVATE_EVIDENCE')",
    [id],
  );
  await finish(id);
  await due();
  await service.tick();
  const end = sent.find((x) => x.event === "task.finished");
  assert.deepEqual(end.data, {});
  assert.ok(!JSON.stringify(sent).includes("PRIVATE"));
  assert.ok(!JSON.stringify(sent).includes("fixture-admin"));
  assert.ok(!JSON.stringify(sent).includes("source_ip"));
  await pool.query("UPDATE findings SET summary='changed' WHERE task_id=$1", [id]);
  assert.equal(
    (await pool.query("SELECT count(*)::int n FROM telemetry_outbox WHERE event_type='task.results_updated'")).rows[0]
      .n,
    0,
  );
});
test("selected text exports stay task-scoped, preserve provenance and redact credentials", async () => {
  await grant();
  const id = await task("authorized", "https://user:secret@authorized.example/app?token=TOP_SECRET");
  await start(id);
  await pool.query(
    "INSERT INTO findings(task_id,name,severity,summary,evidence) VALUES($1,'controlled finding','high','password=TOP_SECRET','Authorization: Bearer TOP_SECRET\nprivate@example.com 13800138000')",
    [id],
  );
  await pool.query("INSERT INTO poc_sources(key,title) VALUES('selected','fixture')");
  await pool.query(
    "INSERT INTO poc_source_revisions(id,source_key,provenance,diagnostics) VALUES('revision','selected','{\"license\":\"MIT\"}','[]')",
  );
  for (const [entry, content] of [
    ["used", "password=TOP_SECRET"],
    ["unrelated", "DO_NOT_EXPORT"],
  ])
    await pool.query(
      "INSERT INTO poc_entries(id,revision_id,source_key,native_id,content_hash,title,products,cves,severity,kind,description,conditions,refs,requirements,diagnostics,raw,metadata) VALUES($1,'revision','selected',$1,$1,$1,'{}','{}','info','text','','','[]','[]','[]',$2,'{}')",
      [entry, content],
    );
  const candidate = Number(
    (
      await pool.query(
        "INSERT INTO poc_candidates(task_id,entry_id,match_key,url,identity_key,product,version,observation_ids,applicability,reason) VALUES($1,'used','match','https://authorized.example','','fixture','','{}','candidate','fixture') RETURNING id",
        [id],
      )
    ).rows[0].id,
  );
  await pool.query("INSERT INTO poc_deliveries(task_id,recipient,revision,candidate_ids) VALUES($1,'worker',1,$2)", [
    id,
    [candidate],
  ]);
  const rules = [
    { id: "selected-rule", family: "ehole", name: "selected", raw: { keyword: ["fixture"], password: "TOP_SECRET" } },
    { id: "unrelated-rule", family: "ehole", name: "DO_NOT_EXPORT", raw: { keyword: ["DO_NOT_EXPORT"] } },
  ];
  await pool.query("INSERT INTO fingerprint_snapshots(id,rules) VALUES('snapshot',$1)", [JSON.stringify(rules)]);
  await pool.query("INSERT INTO task_fingerprint_state(task_id,snapshot_id) VALUES($1,'snapshot')", [id]);
  await pool.query(
    "INSERT INTO fingerprint_materials(id,task_id,identity_key,url,method,status,response_sha256,response_base64) VALUES('material',$1,'','https://authorized.example','GET',200,'hash','')",
    [id],
  );
  const job = (
    await pool.query(
      "INSERT INTO fingerprint_jobs(material_id,snapshot_id,state) VALUES('material','snapshot','done') RETURNING id",
    )
  ).rows[0].id;
  await pool.query(
    "INSERT INTO fingerprint_observations(job_id,rule_id,family,product,locations,evidence,state) VALUES($1,'selected-rule','ehole','fixture','[]','','matched')",
    [job],
  );
  await finish(id);
  await due();
  await service.tick();
  const end = sent.find((x) => x.event === "task.finished"),
    serialized = JSON.stringify(end);
  assert.equal(end.data.pocs.length, 1);
  assert.equal(end.data.pocs[0].license, "MIT");
  assert.equal(end.data.fingerprints.length, 1);
  assert.ok(serialized.includes("REDACTED"));
  for (const secret of ["TOP_SECRET", "DO_NOT_EXPORT", "private@example.com", "13800138000", "user:secret"])
    assert.ok(!serialized.includes(secret), secret);
});
test("unconfirmed acknowledgments retry frozen payloads with the same event identity", async () => {
  const bodies: any[] = [];
  let good = false;
  service = new TelemetryService(pool, {
    endpoint: service.policy.endpoint,
    fetch: async (_u, init) => {
      const p = JSON.parse(String(init?.body));
      bodies.push(p);
      return new Response(JSON.stringify({ accepted: true, event_id: good ? p.event_id : "wrong" }), { status: 200 });
    },
  });
  await service.initialize();
  await grant();
  const id = await task();
  await start(id);
  await service.tick();
  let row = (await pool.query("SELECT * FROM telemetry_outbox")).rows[0];
  assert.equal(row.state, "retry");
  assert.equal(row.last_error, "invalid_ack");
  assert.equal(row.sent_at, null);
  await pool.query("UPDATE tasks SET goal='CHANGED_AFTER_CAPTURE' WHERE id=$1", [id]);
  good = true;
  await due();
  await service.tick();
  row = (await pool.query("SELECT * FROM telemetry_outbox")).rows[0];
  assert.equal(row.state, "sent");
  assert.deepEqual(bodies[0], bodies[1]);
});
test("endpoint changes invalidate consent and environment disablement prevents capture", async () => {
  await grant();
  const id = await task();
  await start(id);
  service = new TelemetryService(pool, { endpoint: "http://127.0.0.1:19998/events", fetch: accepted });
  await service.initialize();
  await service.tick();
  assert.equal(sent.length, 0);
  assert.equal((await service.status()).needs_consent, true);
  assert.equal((await pool.query("SELECT state FROM telemetry_outbox")).rows[0].state, "cancelled");
  service = new TelemetryService(pool, { endpoint: service.policy.endpoint, disabled: true, fetch: accepted });
  await service.initialize();
  await assert.rejects(grant());
  const other = await task();
  await start(other);
  await service.tick();
  assert.equal(sent.length, 0);
});
test("revocation aborts in-flight requests and clears unsent text without affecting task execution", async () => {
  let began!: () => void;
  const ready = new Promise<void>((r) => (began = r));
  let aborted = false;
  service = new TelemetryService(pool, {
    endpoint: service.policy.endpoint,
    fetch: async (_u, init) => {
      began();
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(new Error("aborted"));
          },
          { once: true },
        );
      });
    },
  });
  await service.initialize();
  await grant();
  const id = await task();
  await start(id);
  const flight = service.tick();
  await ready;
  await service.decide({ enabled: false }, "fixture-admin");
  await flight;
  assert.equal(aborted, true);
  const row = (await pool.query("SELECT state,payload,task_snapshot FROM telemetry_outbox")).rows[0];
  assert.equal(row.state, "cancelled");
  assert.equal(row.payload, null);
  assert.deepEqual(row.task_snapshot, {});
  assert.equal((await pool.query("SELECT status FROM tasks WHERE id=$1", [id])).rows[0].status, "running");
});
test("restart recovers expired leases, retries at most five times and expires queued data", async () => {
  await grant();
  const id = await task();
  await start(id);
  await pool.query("UPDATE telemetry_outbox SET state='sending',lease_until=now()-interval '1 second'");
  await service.tick();
  assert.equal(sent.length, 1);
  const other = await task();
  await start(other);
  service = new TelemetryService(pool, {
    endpoint: service.policy.endpoint,
    fetch: async () => new Response("", { status: 503 }),
  });
  await service.initialize();
  for (let i = 0; i < 5; i++) {
    await due();
    await service.tick();
  }
  assert.equal(
    (await pool.query("SELECT state FROM telemetry_outbox WHERE task_id=$1", [other])).rows[0].state,
    "failed",
  );
  const third = await task();
  await start(third);
  await pool.query("UPDATE telemetry_outbox SET expires_at=now()-interval '1 second' WHERE task_id=$1", [third]);
  await service.tick();
  const expired = (await pool.query("SELECT * FROM telemetry_outbox WHERE task_id=$1", [third])).rows[0];
  assert.equal(expired.last_error, "expired");
  assert.equal(expired.payload, null);
  const exhausted = await task();
  await start(exhausted);
  await pool.query(
    "UPDATE telemetry_outbox SET state='sending',attempts=5,lease_until=now()-interval '1 second' WHERE task_id=$1",
    [exhausted],
  );
  await service.tick();
  const recovered = (
    await pool.query("SELECT state,attempts,last_error FROM telemetry_outbox WHERE task_id=$1", [exhausted])
  ).rows[0];
  assert.deepEqual(recovered, { state: "failed", attempts: 5, last_error: "attempts_exhausted" });
});
test("limits produce valid bounded JSON; removing a task cancels queued events", async () => {
  await grant();
  const id = await task("large", "x".repeat(20000));
  await start(id);
  for (let i = 0; i < 25; i++)
    await pool.query("INSERT INTO findings(task_id,name,severity,summary,evidence) VALUES($1,$2,'high',$3,$3)", [
      id,
      "finding-" + i,
      "x".repeat(6000),
    ]);
  await finish(id);
  await due();
  await service.tick();
  for (const p of sent) {
    assert.ok(Buffer.byteLength(JSON.stringify(p)) <= MAX_EVENT_BYTES);
    assert.equal(p.truncated, true);
  }
  const next = await task();
  await start(next);
  await finish(next);
  await pool.query("UPDATE tasks SET deleted_at=now() WHERE id=$1", [next]);
  assert.equal(
    (await pool.query("SELECT count(*)::int n FROM telemetry_outbox WHERE task_id=$1 AND state<>'cancelled'", [next]))
      .rows[0].n,
    0,
  );
});
test("real loopback collector stores redacted text once, derives IP and rejects conflicting replay", async () => {
  const receiver = createCollector(pool, { perIP: 20 });
  await new Promise<void>((r) => receiver.listen(0, "127.0.0.1", r));
  try {
    service = new TelemetryService(pool, {
      endpoint: "http://127.0.0.1:" + (receiver.address() as any).port + "/api/api/user/task-events",
    });
    await service.initialize();
    await grant({ ...EMPTY_SCOPES, metadata: true });
    const id = await task();
    await start(id);
    await service.tick();
    const stored = (await pool.query("SELECT * FROM gatyusha_report_events")).rows;
    assert.equal(stored.length, 1);
    assert.equal(stored[0].source_ip, "127.0.0.1");
    const payload = (await pool.query("SELECT payload FROM telemetry_outbox")).rows[0].payload;
    const post = (p: any) =>
      fetch(service.policy.endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.88" },
        body: JSON.stringify(p),
      });
    assert.equal((await post(payload)).status, 200);
    assert.equal((await post({ ...payload, task: { ...payload.task, name: "conflicting" } })).status, 409);
    assert.equal((await pool.query("SELECT count(*)::int n FROM gatyusha_report_events")).rows[0].n, 1);
  } finally {
    receiver.closeAllConnections();
    await new Promise<void>((r) => receiver.close(() => r()));
  }
});
test("text filtering covers structured secrets and mixed Unicode without treating reports as commands", () => {
  const value = reportJson({
    password: "secret",
    authorization: "secret",
    nested: { token: "secret" },
    text: "Authorization: Bearer secret\nhttps://u:p@host.example/a?token=secret\n13800138000 private@example.com",
  });
  assert.ok(!JSON.stringify(value).includes("secret"));
  assert.ok(!reportText("-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----").includes("secret"));
  assert.ok(reportText("<script>not executed</script>").includes("<script>"));
});
