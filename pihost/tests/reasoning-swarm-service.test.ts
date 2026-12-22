import { test, after } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { ExplorationService } from "../src/domains/exploration/service.ts";
import { ReasoningOrchestration } from "../src/domains/reasoning/tools.ts";
import { verifyTaskCertificates, reasoningSummary } from "../src/domains/reasoning/store.ts";
import {
  enableSwarm,
  rebalanceSwarm,
  swarmPreferredIntents,
} from "../src/domains/swarm/service.ts";
import { claimNextIntent } from "../src/domains/tasks/host.ts";
import { confirmCompletionReview, getCompletionReview } from "../src/domains/tasks/completion-review.ts";

const base = loadConfig();
const schema = "reasoning_" + process.pid + "_" + Date.now();
const admin = new Pool({ connectionString: base.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({ connectionString: base.database.dsn, options: "-c search_path=" + schema });
await runMigrations(pool);
const graph = new ExplorationService(pool);
after(async () => {
  await pool.end();
  await admin.query("DROP SCHEMA " + schema + " CASCADE");
  await admin.end();
});

const SCOPE = "app.example/tenant-a";

async function setupTask() {
  const tid = Number(
    (await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES('reasoning fixture','local authorized fixture','running','pentest') RETURNING id")).rows[0].id,
  );
  await graph.ensure(tid);
  const intent = await graph.addIntent(tid, { summary: "collect observed identity facts" });
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=now() WHERE id=$1", [intent]);
  return { tid, intent };
}

async function observe(tid: number, intent: number, predicate: string, value: Record<string, string>, summary = predicate + " observation") {
  return graph.recordFact(
    tid,
    { summary, confidence: "observed", evidence: "tool response recorded", claim: { context_key: SCOPE, subject: predicate, predicate, value } },
    "worker",
    intent,
  );
}

const workerCtx = (tid: number, intent?: number) =>
  ({ businessKind: "worker", businessId: "task-" + tid + "-intent-" + (intent ?? 0), agentKey: "worker", taskId: tid, intentId: intent }) as any;

test("typed facts ingested from record_fact derive closure, certificate issues and reopens when a leaf fact is invalidated", async () => {
  const { tid, intent } = await setupTask();
  const reasoning = new ReasoningOrchestration(pool);
  const accessFact = await observe(tid, intent, "access", { actor: "alice", resource: "invoice-42", action: "read" });
  await observe(tid, intent, "belongs", { resource: "invoice-42", tenant: "tenant-b" });
  const memberFact = await observe(tid, intent, "member", { actor: "alice", tenant: "tenant-a" });
  await observe(tid, intent, "sensitive", { resource: "invoice-42", level: "critical" });

  const status = await reasoning.proofStatus(workerCtx(tid, intent));
  assert.equal(status.counts.observed, 4);
  assert.equal(status.counts.derived, 4);
  assert.equal(status.counts.accepted, 8);
  assert.equal(status.converged, true);
  const impact = status.claims.find((c: any) => c.predicate === "high_impact");
  assert.ok(impact && impact.status === "accepted" && impact.origin === "derived");

  await reasoning.openObligationTool(workerCtx(tid, intent), {
    predicate: "high_impact",
    args: { actor: "alice", resource: "invoice-42", action: "read" },
    context_key: SCOPE,
    reason: "证明跨租户访问敏感发票",
  });
  const certified = await reasoning.certify(workerCtx(tid, intent), {
    predicate: "high_impact",
    args: { actor: "alice", resource: "invoice-42", action: "read" },
    context_key: SCOPE,
  });
  assert.equal(certified.converged, true);
  assert.equal(certified.verification.valid, true);
  assert.equal(certified.proof_nodes, 7);
  assert.match(certified.digest, /^[0-9a-f]{64}$/);
  const stored = (await pool.query("SELECT * FROM reasoning_certificates WHERE task_id=$1 AND digest=$2", [tid, certified.digest])).rows[0];
  assert.ok(stored);
  assert.equal(stored.certificate.proof.type, "derived");
  const obligation = (await pool.query("SELECT * FROM reasoning_obligations WHERE task_id=$1", [tid])).rows[0];
  assert.equal(obligation.state, "closed");
  assert.equal(obligation.certificate_digest, certified.digest);

  // Superseding a leaf fact invalidates the stored certificate on next check.
  await pool.query("UPDATE exploration_nodes SET assessment_state='requires_review' WHERE id=$1", [memberFact]);
  const check = await verifyTaskCertificates(pool, tid);
  assert.equal(check.reopened.length, 1);
  assert.equal(check.reopened[0]!.goalKey, obligation.goal_key);
  const reopened = (await pool.query("SELECT * FROM reasoning_obligations WHERE id=$1", [obligation.id])).rows[0];
  assert.equal(reopened.state, "open");
  assert.match(String(reopened.reason), /证书复验失败/);
  const afterReopen = await reasoning.proofStatus(workerCtx(tid, intent));
  assert.equal(afterReopen.converged, false);
  assert.equal(afterReopen.counts.observed, 3);
  assert.equal(afterReopen.counts.derived, 1);
  assert.ok(afterReopen.stale_claims >= 4);
  assert.ok(!afterReopen.claims.some((c: any) => c.predicate === "high_impact" && c.status === "accepted"));
  void accessFact;

  // Stale fact cannot be bound by a new observed claim through the worker tool on a new intent.
  const other = await graph.addIntent(tid, { summary: "second observation" });
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=now() WHERE id=$1", [other]);
  await assert.rejects(
    () => reasoning.submitClaim(workerCtx(tid, other), { predicate: "member", args: { actor: "alice", tenant: "tenant-a" }, fact_id: memberFact, context_key: SCOPE }),
    /observed 事实/,
  );
});

test("authorized_access defeats idor and blocks certification; public_resource defeats idor", async () => {
  const { tid, intent } = await setupTask();
  const reasoning = new ReasoningOrchestration(pool);
  await observe(tid, intent, "access", { actor: "bob", resource: "ledger-9", action: "read" });
  await observe(tid, intent, "belongs", { resource: "ledger-9", tenant: "tenant-b" });
  await observe(tid, intent, "member", { actor: "bob", tenant: "tenant-a" });
  await observe(tid, intent, "role_grant", { actor: "bob", role: "auditor" });
  await observe(tid, intent, "role_allows", { role: "auditor", action: "read" });

  const state = await reasoning.proofStatus(workerCtx(tid, intent));
  const idor = state.claims.find((c: any) => c.predicate === "idor");
  const authorized = state.claims.find((c: any) => c.predicate === "authorized_access");
  assert.equal(authorized?.status, "accepted");
  assert.equal(idor?.status, "rejected");

  const idorArgs = { predicate: "idor", args: { actor: "bob", resource: "ledger-9", action: "read" }, context_key: SCOPE };
  await reasoning.openObligationTool(workerCtx(tid, intent), idorArgs);
  await assert.rejects(() => reasoning.certify(workerCtx(tid, intent), idorArgs), /goal_rejected|未被接受|未通过/);
});

test("open challenge is dispatched as an independent intent and blocks certification until dismissed with evidence", async () => {
  const { tid, intent } = await setupTask();
  const reasoning = new ReasoningOrchestration(pool);
  await observe(tid, intent, "access", { actor: "carol", resource: "report-7", action: "read" });
  await observe(tid, intent, "belongs", { resource: "report-7", tenant: "tenant-b" });
  const membership = await observe(tid, intent, "member", { actor: "carol", tenant: "tenant-a" });
  const goal = { predicate: "idor", args: { actor: "carol", resource: "report-7", action: "read" }, context_key: SCOPE };
  await reasoning.openObligationTool(workerCtx(tid, intent), goal);
  const status = await reasoning.proofStatus(workerCtx(tid, intent));
  const idor = status.claims.find((c: any) => c.predicate === "idor");
  assert.equal(idor?.status, "accepted");

  const challenged = await reasoning.challengeClaim(workerCtx(tid, intent), {
    claim_key: idor!.claim_key,
    reason: "该资源可能是租户公开报表，请用独立负对照确认租户边界",
    evidence_id: membership,
  });
  assert.equal(challenged.reused, false);
  assert.ok(challenged.intent_id);
  const challengeIntent = (await pool.query("SELECT * FROM exploration_nodes WHERE id=$1", [challenged.intent_id])).rows[0];
  assert.equal(challengeIntent.kind, "intent");
  assert.equal(challengeIntent.state, "open");
  assert.equal(challengeIntent.origin, "adaptive");
  assert.equal(challengeIntent.payload.scheduling_class, "calibration");
  const edge = (await pool.query("SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='derived_from'", [membership, challenged.intent_id])).rows;
  assert.equal(edge.length, 1);

  await assert.rejects(() => reasoning.certify(workerCtx(tid, intent), goal), /challenge_open|异议/);

  // Only a running intent that owns a fresh observed fact can resolve the challenge.
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=now() WHERE id=$1", [challenged.intent_id]);
  const controlFact = await graph.recordFact(
    tid,
    { summary: "same report returned 403 for anonymous and other tenant members", confidence: "observed", evidence: "negative control response" },
    "worker",
    challenged.intent_id,
  );
  await assert.rejects(
    () => reasoning.resolveChallenge(workerCtx(tid, intent), { challenge_id: challenged.challenge_id, outcome: "dismissed", reason: "control shows tenant boundary", evidence_id: controlFact }),
    /证据必须由当前意图实际取得/,
  );
  const resolved = await reasoning.resolveChallenge(workerCtx(tid, challenged.intent_id), {
    challenge_id: challenged.challenge_id,
    outcome: "dismissed",
    reason: "负对照证明同租户成员被拒绝，异议不成立",
    evidence_id: controlFact,
  });
  assert.equal(resolved.resolved, true);
  const closed = (await pool.query("SELECT state FROM reasoning_challenges WHERE id=$1", [challenged.challenge_id])).rows[0];
  assert.equal(closed.state, "dismissed");

  const certified = await reasoning.certify(workerCtx(tid, intent), goal);
  assert.equal(certified.verification.valid, true);
});

test("derive_claim replays a host rule instance and rejects mismatched premises", async () => {
  const { tid, intent } = await setupTask();
  const reasoning = new ReasoningOrchestration(pool);
  await observe(tid, intent, "access", { actor: "dave", resource: "file-3", action: "write" });
  await observe(tid, intent, "belongs", { resource: "file-3", tenant: "tenant-b" });
  await observe(tid, intent, "member", { actor: "dave", tenant: "tenant-a" });
  const status = await reasoning.proofStatus(workerCtx(tid, intent));
  const keys = new Map((status.claims as any[]).map((c) => [c.predicate, c.claim_key]));
  const derived = await reasoning.deriveClaim(workerCtx(tid, intent), {
    rule_id: "R-CROSS-TENANT",
    premise_keys: [keys.get("access"), keys.get("belongs"), keys.get("member")],
    context_key: SCOPE,
  });
  assert.equal(derived.rule_id, "R-CROSS-TENANT");
  assert.equal(derived.status, "accepted");
  assert.equal(derived.conclusion, "cross_tenant_access(actor=dave, resource=file-3, action=write) @ " + SCOPE);
  await assert.rejects(
    () => reasoning.deriveClaim(workerCtx(tid, intent), { rule_id: "R-IDOR", premise_keys: [keys.get("access")], context_key: SCOPE }),
    /不能构成有效实例/,
  );
  await assert.rejects(
    () => reasoning.deriveClaim(workerCtx(tid, intent), { rule_id: "R-FAKE", premise_keys: [keys.get("access")], context_key: SCOPE }),
    /未知规则/,
  );
  await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1", [intent]);
  await assert.rejects(
    () => reasoning.submitClaim(workerCtx(tid, intent), { predicate: "access", args: { actor: "dave", resource: "file-3", action: "write" }, fact_id: keys.size ? Number((status.claims as any[])[0].fact_id) : 1, context_key: SCOPE }),
    /运行中的独立意图/,
  );
});

test("swarm preselects by pheromone UCB, records visits and deposits on observed facts; non-enabled tasks keep legacy claims", async () => {
  const { tid } = await setupTask();
  const hotA = await graph.addIntent(tid, { summary: "hot branch first probe", branch_key: "lineage-hot", authored_by: "planner" });
  const hotB = await graph.addIntent(tid, { summary: "hot branch second probe", branch_key: "lineage-hot", authored_by: "planner" });
  const cold = await graph.addIntent(tid, { summary: "cold branch probe", branch_key: "lineage-cold", authored_by: "counter_planner" });

  // Not enabled yet: no preselect influence.
  assert.deepEqual(await swarmPreferredIntents(pool, tid), []);

  await enableSwarm(pool, tid, { totalScouts: 5, maxScouts: 5, evaporationSeconds: 3600 });
  await pool.query("UPDATE swarm_lineages SET pheromone=30,visits=3,yields=3 WHERE task_id=$1 AND lineage_id='lineage-hot'", [tid]);
  await pool.query("UPDATE swarm_lineages SET pheromone=0,visits=0 WHERE task_id=$1 AND lineage_id<>'lineage-hot'", [tid]);

  const preferred = await swarmPreferredIntents(pool, tid, 3);
  assert.equal(preferred.length, 3);
  assert.ok(preferred[0]!.lineageId === "lineage-hot");
  assert.ok(preferred[1]!.lineageId === "lineage-hot");
  assert.equal(preferred[2]!.lineageId, "lineage-cold");
  assert.ok(preferred[0]!.score > preferred[2]!.score);

  const claimed = await claimNextIntent(pool, tid, "swarm-worker-1");
  assert.equal(claimed.claimed, true);
  assert.ok([hotA, hotB].includes(Number(claimed.intentId)));
  const node = (await pool.query("SELECT * FROM exploration_nodes WHERE id=$1", [claimed.intentId])).rows[0];
  assert.equal(node.state, "running");
  assert.equal(node.lineage_id, "lineage-hot");
  assert.equal(Number(node.visit_count), 1);
  const lineage = (await pool.query("SELECT * FROM swarm_lineages WHERE task_id=$1 AND lineage_id='lineage-hot'", [tid])).rows[0];
  assert.equal(Number(lineage.visits), 4);

  const before = Number(lineage.pheromone);
  await graph.recordFact(tid, { summary: "hot probe yielded an observed response", confidence: "observed", evidence: "response body recorded" }, "worker", Number(claimed.intentId));
  const afterRow = (await pool.query("SELECT * FROM swarm_lineages WHERE task_id=$1 AND lineage_id='lineage-hot'", [tid])).rows[0];
  assert.ok(Number(afterRow.pheromone) > before);
  assert.equal(Number(afterRow.yields), 4);
  const hotNode = (await pool.query("SELECT pheromone FROM exploration_nodes WHERE id=$1", [claimed.intentId])).rows[0];
  assert.ok(Number(hotNode.pheromone) > 0);

  const plan = await rebalanceSwarm(pool, tid, Date.now());
  assert.ok(plan);
  assert.equal(Object.values(plan.allocation).reduce((a, b) => a + b, 0), 5);
  assert.ok(plan.allocation["lineage-hot"]! > plan.allocation["lineage-cold"]!);
  const coldRow = (await pool.query("SELECT scouts FROM swarm_lineages WHERE task_id=$1 AND lineage_id='lineage-cold'", [tid])).rows[0];
  assert.equal(Number(coldRow.scouts), plan.allocation["lineage-cold"]);

  // Legacy path still claims the remaining cold intent on a task with no swarm state.
  const otherTid = Number((await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES('legacy fixture','local fixture','running','pentest') RETURNING id")).rows[0].id);
  await graph.ensure(otherTid);
  const legacy = await graph.addIntent(otherTid, { summary: "legacy probe" });
  const legacyClaim = await claimNextIntent(pool, otherTid, "legacy-worker");
  assert.equal(legacyClaim.claimed, true);
  assert.equal(Number(legacyClaim.intentId), legacy);
  void cold;
});

test("reasoning summary exposes open obligations and certificates for gates", async () => {
  const { tid, intent } = await setupTask();
  const summary = await reasoningSummary(pool, tid);
  assert.equal(summary.counts.total, 0);
  assert.deepEqual(summary.open_challenges, []);
  await new ReasoningOrchestration(pool).openObligationTool(workerCtx(tid, intent), {
    goal_key: "deadbeef",
    reason: "probe",
  });
  const withObligation = await reasoningSummary(pool, tid);
  assert.equal(withObligation.obligations.filter((o) => o.state === "open").length, 1);
});

test("open proof obligations and claim challenges block completion confirmation until disposed", async () => {
  const tid = Number(
    (await pool.query("INSERT INTO tasks(name,goal,status) VALUES('reasoning gate fixture','controlled reasoning completion result','running') RETURNING id")).rows[0].id,
  );
  await graph.ensure(tid);
  const goal = await graph.addGoal(tid, { text: "controlled reasoning result" });
  const observed = await graph.recordFact(tid, { summary: "controlled observation", confidence: "observed", evidence: "fixture marker" });
  await graph.proveGoal(tid, goal, observed);

  const reasoning = new ReasoningOrchestration(pool);
  await reasoning.openObligationTool({ taskId: tid } as any, { goal_key: "pending-proof-goal", reason: "必须给出可重放证明" });
  const review = await getCompletionReview(pool, tid);
  assert.equal(review.required, true);
  assert.equal(review.pending_proof_obligations.length, 1);
  const makeInput = (current: typeof review) => ({
    token: current.token!,
    reason: "reviewed every goal and pending obligation before confirming",
    evidence_ids: [observed],
    goal_reviews: current.goals.map((g: any) => ({
      goal_id: Number(g.id),
      request_quote: String(current.request_sources[0]?.text ?? ""),
      acceptance: "controlled observation supports the requested result",
      evidence_ids: [Number(observed)],
      unresolved_items: [],
    })),
  });
  await assert.rejects(() => confirmCompletionReview(pool, tid, makeInput(review)), /证明义务/);

  await pool.query("UPDATE reasoning_obligations SET state='waived' WHERE task_id=$1", [tid]);
  const next = await getCompletionReview(pool, tid);
  assert.equal(next.pending_proof_obligations.length, 0);
  const confirmed = await confirmCompletionReview(pool, tid, makeInput(next));
  assert.equal(confirmed.accepted, true);
});


test("scout lineage hint claims from its assigned lineage before global pheromone order", async () => {
  const { tid } = await setupTask();
  await graph.addIntent(tid, { summary: "hot probe a", branch_key: "lineage-hot" });
  await graph.addIntent(tid, { summary: "hot probe b", branch_key: "lineage-hot" });
  const cold = await graph.addIntent(tid, { summary: "cold probe", branch_key: "lineage-cold" });
  await enableSwarm(pool, tid, { totalScouts: 3, maxScouts: 3, evaporationSeconds: 3600 });
  await pool.query("UPDATE swarm_lineages SET pheromone=50,visits=3,yields=3 WHERE task_id=$1 AND lineage_id='lineage-hot'", [tid]);
  await pool.query("UPDATE swarm_lineages SET pheromone=0,visits=0 WHERE task_id=$1 AND lineage_id='lineage-cold'", [tid]);

  const coldOnly = await swarmPreferredIntents(pool, tid, 4, Date.now(), "lineage-cold");
  assert.equal(coldOnly.length, 1);
  assert.equal(coldOnly[0]!.lineageId, "lineage-cold");
  const claimed = await claimNextIntent(pool, tid, "scout-cold-1", undefined, "lineage-cold");
  assert.equal(claimed.claimed, true);
  assert.equal(Number(claimed.intentId), cold);
  const global = await swarmPreferredIntents(pool, tid, 1);
  assert.equal(global[0]!.lineageId, "lineage-hot");
});

test("certificate quorum counts independent worker/model sources and rejects single-source proofs", async () => {
  const { tid } = await setupTask();
  const workerA = await graph.addIntent(tid, { summary: "collect as worker a", branch_key: "line-a" });
  const workerB = await graph.addIntent(tid, { summary: "collect as worker b", branch_key: "line-b" });
  for (const [intentId, name, model] of [
    [workerA, "worker-a", "glm/model-a"],
    [workerB, "worker-b", "openai/model-b"],
  ] as const) {
    await pool.query(
      "UPDATE exploration_nodes SET state='running',attempts=1,claimed_by=$2,producer_model=$3,claimed_at=now() WHERE id=$1",
      [intentId, name, model],
    );
  }
  const observeBy = (intentId: number, predicate: string, value: Record<string, string>) =>
    graph.recordFact(
      tid,
      {
        summary: predicate + " observed",
        confidence: "observed",
        evidence: "tool response recorded",
        claim: { context_key: SCOPE, subject: predicate, predicate, value },
      },
      "worker",
      intentId,
    );
  await observeBy(workerA, "access", { actor: "erin", resource: "vault-3", action: "read" });
  await observeBy(workerA, "member", { actor: "erin", tenant: "tenant-a" });
  await observeBy(workerB, "belongs", { resource: "vault-3", tenant: "tenant-b" });
  await observeBy(workerB, "sensitive", { resource: "vault-3", level: "critical" });

  const rows = (
    await pool.query(
      "SELECT predicate,source_model,source_agent,source_lineage,source_attempt FROM reasoning_claims WHERE task_id=$1 AND origin='observed' ORDER BY predicate",
      [tid],
    )
  ).rows;
  assert.deepEqual(
    rows.map((row) => [row.predicate, row.source_agent, row.source_model, row.source_lineage]),
    [
      ["access", "worker-a", "glm/model-a", "line-a"],
      ["belongs", "worker-b", "openai/model-b", "line-b"],
      ["member", "worker-a", "glm/model-a", "line-a"],
      ["sensitive", "worker-b", "openai/model-b", "line-b"],
    ],
  );

  const reasoning = new ReasoningOrchestration(pool);
  const goal = { predicate: "idor", args: { actor: "erin", resource: "vault-3", action: "read" }, context_key: SCOPE };
  await reasoning.openObligationTool(workerCtx(tid, workerA), {
    ...goal,
    reason: "跨租户读取需要多模型独立证据",
    quorum: 2,
    min_models: 2,
    min_lineages: 2,
  });
  const certified = await reasoning.certify(workerCtx(tid, workerA), goal);
  assert.equal(certified.verification.valid, true);
  const stored = (
    await pool.query("SELECT certificate FROM reasoning_certificates WHERE task_id=$1 AND digest=$2", [tid, certified.digest])
  ).rows[0].certificate;
  assert.equal(stored.quorum.votes, 2);
  assert.deepEqual(stored.quorum.models, ["glm/model-a", "openai/model-b"]);
  assert.deepEqual(stored.quorum.lineages, ["line-a", "line-b"]);

  // A proof whose leaves all come from one worker/model cannot meet quorum 2.
  const single = await setupTask();
  const singleIntent = await graph.addIntent(single.tid, { summary: "single-source collector", branch_key: "line-single" });
  await pool.query(
    "UPDATE exploration_nodes SET state='running',attempts=1,claimed_by='worker-c',producer_model='glm/model-a',claimed_at=now() WHERE id=$1",
    [singleIntent],
  );
  const observeSingle = (predicate: string, value: Record<string, string>) =>
    graph.recordFact(
      single.tid,
      {
        summary: predicate + " observed",
        confidence: "observed",
        evidence: "tool response recorded",
        claim: { context_key: SCOPE, subject: predicate, predicate, value },
      },
      "worker",
      singleIntent,
    );
  await observeSingle("access", { actor: "frank", resource: "ledger-5", action: "read" });
  await observeSingle("belongs", { resource: "ledger-5", tenant: "tenant-b" });
  await observeSingle("member", { actor: "frank", tenant: "tenant-a" });
  const singleGoal = { predicate: "idor", args: { actor: "frank", resource: "ledger-5", action: "read" }, context_key: SCOPE };
  const singleReasoning = new ReasoningOrchestration(pool);
  await singleReasoning.openObligationTool(workerCtx(single.tid, singleIntent), {
    ...singleGoal,
    reason: "多来源独立复核",
    quorum: 2,
  });
  await assert.rejects(
    () => singleReasoning.certify(workerCtx(single.tid, singleIntent), singleGoal),
    /quorum_not_met|独立来源/,
  );
});
