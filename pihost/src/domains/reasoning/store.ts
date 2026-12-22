import type { Pool, PoolClient } from "pg";
import {
  PREDICATES,
  ReasoningInputError,
  canonicalAtom,
  canonicalJson,
  claimKey,
  normalizeAtom,
  normalizeScope,
  sha256,
  type Atom,
} from "./model.ts";
import {
  ProofError,
  issueCertificate,
  policyOfObligation,
  reason,
  verifyCertificate,
  type ClaimRecord,
  type ClaimSource,
  type ConvergenceCertificate,
  type ObservedClaimInput,
  type ObligationRecord,
  type QuorumPolicy,
  type ReasoningState,
} from "./engine.ts";

type DB = Pick<Pool, "query">;
type Row = Record<string, any>;

const EVIDENCE_FIELDS = ["summary", "detail", "evidence", "confidence", "claim"] as const;

/**
 * Stable digest binding an observed claim leaf to its fact evidence snapshot.
 * Mutable bookkeeping keys (attempts, follow_up state, counters) are excluded;
 * any change to the recorded observation itself changes the digest.
 */
export function factReceiptDigest(row: Row): string {
  const payload = (row.payload ?? {}) as Row;
  const evidence: Row = {};
  for (const key of EVIDENCE_FIELDS) if (payload[key] !== undefined) evidence[key] = payload[key];
  return sha256(
    canonicalJson({
      id: Number(row.id),
      taskId: Number(row.task_id),
      kind: row.kind,
      evidence,
    }),
  );
}

export interface BaseClaimLoad {
  base: ObservedClaimInput[];
  rows: Row[];
  staleKeys: string[];
}

const FACT_VALID_SQL = `n.kind='fact' AND n.state='confirmed' AND n.assessment_state='active' AND n.payload->>'confidence'='observed'`;

/**
 * Load observed claims that are still bound to a live fact whose snapshot
 * matches the recorded receipt digest. Mutated or superseded facts drop out
 * of the base, so every certificate built on them fails re-verification.
 */
export async function loadObservedBase(db: DB, taskId: number): Promise<BaseClaimLoad> {
  const rows = (
    await db.query(
      `SELECT rc.claim_key,rc.predicate,rc.args,rc.scope,rc.fact_id,rc.receipt_hash,rc.intent_id,
              rc.source_model,rc.source_agent,rc.source_lineage,rc.source_attempt,
              n.id AS live_id,n.task_id AS live_task_id,n.kind AS live_kind,n.payload AS live_payload,
              (${FACT_VALID_SQL}) AS fact_valid
       FROM reasoning_claims rc
       LEFT JOIN exploration_nodes n ON n.id=rc.fact_id AND n.task_id=rc.task_id
       WHERE rc.task_id=$1 AND rc.origin='observed'
       ORDER BY rc.claim_key`,
      [taskId],
    )
  ).rows;
  const base: ObservedClaimInput[] = [];
  const live: Row[] = [];
  const staleKeys: string[] = [];
  for (const row of rows) {
    if (!row.fact_valid) {
      staleKeys.push(String(row.claim_key));
      continue;
    }
    const current = factReceiptDigest({
      id: row.live_id,
      task_id: row.live_task_id,
      kind: row.live_kind,
      payload: row.live_payload,
    });
    if (String(row.receipt_hash ?? "") !== current) {
      staleKeys.push(String(row.claim_key));
      continue;
    }
    const sourceModel = String(row.source_model ?? "");
    const sourceAgent = String(row.source_agent ?? "");
    base.push({
      atom: { predicate: String(row.predicate), args: row.args as Record<string, string> },
      scope: String(row.scope),
      factId: Number(row.fact_id),
      receiptHash: current,
      intentId: row.intent_id == null ? null : Number(row.intent_id),
      source:
        sourceModel || sourceAgent || row.source_lineage
          ? {
              model: sourceModel,
              agent: sourceAgent,
              lineage: String(row.source_lineage ?? "main") || "main",
              attempt: row.source_attempt == null ? null : Number(row.source_attempt),
              intentId: row.intent_id == null ? null : Number(row.intent_id),
            }
          : null,
    });
    live.push(row);
  }
  return { base, rows: live, staleKeys };
}

export async function withReasoningTx<T>(
  pool: Pool,
  taskId: number,
  fn: (c: PoolClient) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT pg_advisory_xact_lock(hashtext('gatyusha_reasoning'),$1::int)", [taskId]);
    const result = await fn(c);
    await c.query("COMMIT");
    return result;
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
}

export interface RecomputeResult {
  state: ReasoningState;
  staleKeys: string[];
  base: ObservedClaimInput[];
}

/**
 * Recompute closure, grounded acceptance and attacks from live facts and
 * persist the result. Runs under the reasoning advisory lock.
 */
export async function recomputeTx(c: DB, taskId: number): Promise<RecomputeResult> {
  const { base, staleKeys } = await loadObservedBase(c, taskId);
  const state = reason(base);

  // Observed claims: live ones active, missing/mutated ones stale.
  const liveKeys = new Set(base.map((item) => claimKey(item.atom, normalizeScope(item.scope))));
  const staleSet = new Set(staleKeys);
  for (const key of liveKeys) staleSet.delete(key);
  if (staleSet.size) {
    await c.query(
      "UPDATE reasoning_claims SET state='stale',updated_at=now() WHERE task_id=$1 AND origin='observed' AND claim_key=ANY($2::text[])",
      [taskId, [...staleSet]],
    );
  }
  for (const claim of state.claims.values()) {
    if (claim.origin === "observed") {
      await c.query(
        "UPDATE reasoning_claims SET status=$2,state='active',updated_at=now() WHERE task_id=$1 AND claim_key=$3 AND origin='observed'",
        [taskId, claim.status, claim.key],
      );
    }
  }

  // Derived claims: upsert accepted/undecided/rejected, mark vanished stale.
  const existingDerived = (
    await c.query("SELECT claim_key FROM reasoning_claims WHERE task_id=$1 AND origin='derived' AND state='active'", [
      taskId,
    ])
  ).rows.map((r) => String(r.claim_key));
  const derivedKeys = new Set<string>();
  for (const claim of state.claims.values()) {
    if (claim.origin !== "derived") continue;
    derivedKeys.add(claim.key);
    await c.query(
      `INSERT INTO reasoning_claims(task_id,claim_key,predicate,args,scope,origin,status,state,derivations,updated_at)
       VALUES($1,$2,$3,$4::jsonb,$5,'derived',$6,'active',$7::jsonb,now())
       ON CONFLICT(task_id,claim_key) DO UPDATE SET
         status=EXCLUDED.status,state='active',derivations=EXCLUDED.derivations,
         predicate=EXCLUDED.predicate,args=EXCLUDED.args,scope=EXCLUDED.scope,updated_at=now()
       WHERE reasoning_claims.origin='derived'`,
      [
        taskId,
        claim.key,
        claim.atom.predicate,
        JSON.stringify(claim.atom.args),
        claim.scope,
        claim.status,
        JSON.stringify(claim.derivations),
      ],
    );
  }
  const vanished = existingDerived.filter((key) => !derivedKeys.has(key));
  if (vanished.length)
    await c.query(
      "UPDATE reasoning_claims SET state='stale',status='undecided',updated_at=now() WHERE task_id=$1 AND origin='derived' AND claim_key=ANY($2::text[])",
      [taskId, vanished],
    );

  // Attacks mirror the recomputed graph; old edges are replaced atomically.
  await c.query("DELETE FROM reasoning_attacks WHERE task_id=$1", [taskId]);
  for (const edge of state.attacks) {
    await c.query(
      "INSERT INTO reasoning_attacks(task_id,attacker_key,target_key,reason) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
      [taskId, edge.attacker, edge.target, edge.reason],
    );
  }
  return { state, staleKeys: [...staleSet], base };
}

/** Read-only recompute (no persistence) used by status and certificate checks. */
export async function computeState(db: DB, taskId: number): Promise<{ state: ReasoningState; base: ObservedClaimInput[]; staleKeys: string[] }> {
  const { base, staleKeys } = await loadObservedBase(db, taskId);
  return { state: reason(base), base, staleKeys };
}

export interface UpsertObservedInput {
  taskId: number;
  atom: Atom;
  scope: string;
  factId: number;
  receiptHash: string;
  intentId: number | null;
  source?: ClaimSource | null;
}

export async function upsertObservedClaim(db: DB, input: UpsertObservedInput): Promise<string> {
  const atom = canonicalAtom(input.atom);
  const scope = normalizeScope(input.scope);
  const key = claimKey(atom, scope);
  const existing = (
    await db.query("SELECT origin FROM reasoning_claims WHERE task_id=$1 AND claim_key=$2", [input.taskId, key])
  ).rows[0];
  if (existing && existing.origin !== "observed")
    throw new ReasoningInputError("该类型化主张已由宿主推导产生，不能用观察事实覆盖", "derived_collision");
  const source = input.source ?? null;
  await db.query(
    `INSERT INTO reasoning_claims(task_id,claim_key,predicate,args,scope,origin,state,fact_id,receipt_hash,intent_id,
       source_model,source_agent,source_lineage,source_attempt,updated_at)
     VALUES($1,$2,$3,$4::jsonb,$5,'observed','active',$6,$7,$8,$9,$10,$11,$12,now())
     ON CONFLICT(task_id,claim_key) DO UPDATE SET
       fact_id=EXCLUDED.fact_id,receipt_hash=EXCLUDED.receipt_hash,intent_id=EXCLUDED.intent_id,
       source_model=EXCLUDED.source_model,source_agent=EXCLUDED.source_agent,
       source_lineage=EXCLUDED.source_lineage,source_attempt=EXCLUDED.source_attempt,
       state='active',updated_at=now()
     WHERE reasoning_claims.origin='observed'`,
    [
      input.taskId,
      key,
      atom.predicate,
      JSON.stringify(atom.args),
      scope,
      input.factId,
      input.receiptHash,
      input.intentId,
      source?.model ?? null,
      source?.agent ?? null,
      source?.lineage ?? null,
      source?.attempt ?? null,
    ],
  );
  return key;
}

/**
 * Producer provenance for an observed fact: the intent's stamped model,
 * claiming worker session (agent), lineage label and attempt. Returns null
 * when the fact was not produced by a real intent.
 */
export async function producerSource(
  db: DB,
  taskId: number,
  fact: Row,
  intentId: number | null,
): Promise<ClaimSource | null> {
  if (!intentId) return null;
  const intent = (
    await db.query(
      "SELECT claimed_by,attempts,producer_model,lineage_id,payload FROM exploration_nodes WHERE id=$1 AND task_id=$2",
      [intentId, taskId],
    )
  ).rows[0];
  if (!intent) return null;
  const payload = (intent.payload ?? {}) as Row;
  const model = String(fact.producer_model ?? intent.producer_model ?? "").trim();
  const agent = String(intent.claimed_by ?? "").trim() || `intent-${intentId}`;
  const lineage =
    String(intent.lineage_id ?? "").trim() ||
    String(payload.branch_key ?? "").trim() ||
    String(payload.authored_by ?? "").trim() ||
    "main";
  const attempts = payload.intent_attempts && typeof payload.intent_attempts === "object" ? payload.intent_attempts[String(intentId)] : undefined;
  const attemptNumber = Number(attempts);
  const attempt = Number.isSafeInteger(attemptNumber) && attemptNumber > 0 ? attemptNumber : Number(intent.attempts) || 0;
  return { model, agent, lineage: lineage.slice(0, 120), attempt, intentId };
}

/**
 * Shadow-ingest a legacy record_fact.claim into the typed layer when its
 * predicate is catalogued and its value carries the typed argument fields.
 * Unsupported payloads are silently skipped so legacy claims keep working.
 */
export async function ingestLegacyClaim(
  c: DB,
  input: { taskId: number; factId: number; intentId: number | null; claim: { context_key: string; subject: string; predicate: string; value: unknown } },
): Promise<string | null> {
  const predicate = String(input.claim.predicate ?? "").trim().toLowerCase();
  if (!PREDICATES[predicate]) return null;
  if (!input.claim.value || typeof input.claim.value !== "object" || Array.isArray(input.claim.value)) return null;
  let normalized: { atom: Atom; scope: string };
  try {
    normalized = normalizeAtom(predicate, input.claim.value, input.claim.context_key);
  } catch {
    return null;
  }
  const fact = (
    await c.query(
      `SELECT n.id,n.task_id,n.kind,n.payload,(${FACT_VALID_SQL}) AS fact_valid
       FROM exploration_nodes n WHERE n.id=$1 AND n.task_id=$2`,
      [input.factId, input.taskId],
    )
  ).rows[0];
  if (!fact?.fact_valid) return null;
  const key = await upsertObservedClaim(c, {
    taskId: input.taskId,
    atom: normalized.atom,
    scope: normalized.scope,
    factId: Number(fact.id),
    receiptHash: factReceiptDigest(fact),
    intentId: input.intentId,
    source: await producerSource(c, input.taskId, fact, input.intentId),
  });
  await recomputeTx(c, input.taskId);
  return key;
}

export async function loadObligations(db: DB, taskId: number): Promise<ObligationRecord[]> {
  return (
    await db.query(
      "SELECT id,goal_key,state,quorum,min_models,min_lineages FROM reasoning_obligations WHERE task_id=$1 ORDER BY id",
      [taskId],
    )
  ).rows.map((row) => ({
    id: Number(row.id),
    goalKey: String(row.goal_key),
    state: String(row.state),
    quorum: Number(row.quorum) || 1,
    minModels: Number(row.min_models) || 1,
    minLineages: Number(row.min_lineages) || 1,
  }));
}

export async function openObligation(
  db: DB,
  taskId: number,
  goalKey: string,
  scope: string,
  reason: string,
  policy: Partial<QuorumPolicy> = {},
): Promise<Row> {
  const normalized = policyOfObligation({
    quorum: policy.k,
    minModels: policy.minModels,
    minLineages: policy.minLineages,
  });
  return (
    await db.query(
      `INSERT INTO reasoning_obligations(task_id,goal_key,scope,state,reason,quorum,min_models,min_lineages)
       VALUES($1,$2,$3,'open',$4,$5,$6,$7)
       ON CONFLICT(task_id,goal_key) DO UPDATE SET
         reason=CASE WHEN reasoning_obligations.state='open' THEN EXCLUDED.reason ELSE reasoning_obligations.reason END,
         quorum=CASE WHEN reasoning_obligations.state='open' THEN EXCLUDED.quorum ELSE reasoning_obligations.quorum END,
         min_models=CASE WHEN reasoning_obligations.state='open' THEN EXCLUDED.min_models ELSE reasoning_obligations.min_models END,
         min_lineages=CASE WHEN reasoning_obligations.state='open' THEN EXCLUDED.min_lineages ELSE reasoning_obligations.min_lineages END
       RETURNING id,goal_key,scope,state,reason,certificate_digest,quorum,min_models,min_lineages`,
      [taskId, goalKey, scope, reason, normalized.k, normalized.minModels, normalized.minLineages],
    )
  ).rows[0]!;
}

/** Re-verify stored certificates; reopen any obligation whose proof no longer holds. */
export async function verifyTaskCertificates(db: DB, taskId: number): Promise<{ reopened: { obligationId: number; goalKey: string; errors: string[] }[]; checked: number }> {
  const rows = (
    await db.query(
      `SELECT o.id,o.goal_key,o.certificate_digest,c.certificate
       FROM reasoning_obligations o
       LEFT JOIN reasoning_certificates c ON c.task_id=o.task_id AND c.digest=o.certificate_digest
       WHERE o.task_id=$1 AND o.state='closed'`,
      [taskId],
    )
  ).rows;
  const { base } = await loadObservedBase(db, taskId);
  const obligations = await loadObligations(db, taskId);
  const reopened: { obligationId: number; goalKey: string; errors: string[] }[] = [];
  let checked = 0;
  for (const row of rows) {
    checked++;
    if (!row.certificate) {
      reopened.push({ obligationId: Number(row.id), goalKey: String(row.goal_key), errors: ["certificate_missing"] });
      continue;
    }
    const result = verifyCertificate(row.certificate as ConvergenceCertificate, {
      taskId,
      base,
      obligations: obligations.map((o) => (o.id === Number(row.id) ? { ...o, state: "closed" } : o)),
    });
    if (!result.valid) reopened.push({ obligationId: Number(row.id), goalKey: String(row.goal_key), errors: result.errors });
  }
  for (const item of reopened) {
    await db.query(
      `UPDATE reasoning_obligations SET state='open',certificate_digest=NULL,closed_at=NULL,
         reason='证书复验失败：'||$3 WHERE id=$1 AND task_id=$2`,
      [item.obligationId, taskId, item.errors.slice(0, 4).join(",")],
    );
  }
  return { reopened, checked };
}

export interface CertifyOutcome {
  certificate: ConvergenceCertificate;
  verification: { valid: boolean; errors: string[] };
}

export async function certifyGoal(pool: Pool, taskId: number, goalKey: string): Promise<CertifyOutcome> {
  return withReasoningTx(pool, taskId, async (c) => {
    // Serialize with graph writers (they lock the task row before claiming/facts).
    const task = (await c.query("SELECT id FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE", [taskId])).rows[0];
    if (!task) throw new ProofError("task_missing", "任务不存在或已删除");
    const { state, base } = await recomputeTx(c, taskId);
    const openChallenges = (
      await c.query("SELECT id,claim_key,reason FROM reasoning_challenges WHERE task_id=$1 AND state='open' ORDER BY id", [
        taskId,
      ])
    ).rows;
    if (openChallenges.length)
      throw new ProofError(
        "challenge_open",
        `仍有 ${openChallenges.length} 项对主张的异议未处理（challenge #${openChallenges.map((r) => r.id).join(",#")}），不能颁发收敛证书`,
      );
    const obligations = await loadObligations(c, taskId);
    const goalObligation = obligations.find((o) => o.goalKey === goalKey);
    if (!goalObligation)
      throw new ProofError("obligation_missing", "目标没有登记证明义务；先调用 open_proof_obligation 登记后再颁发证书");
    const blockers = obligations.filter(
      (o) => o.id !== goalObligation.id && o.state !== "closed" && o.state !== "waived",
    );
    if (blockers.length)
      throw new ProofError(
        "obligation_open",
        `仍有其他证明义务未关闭：${blockers.map((o) => `#${o.id}`).join(",")}`,
      );
    const effective = obligations.map((o) =>
      o.id === goalObligation.id && o.state === "open" ? { ...o, state: "closed" as const } : o,
    );
    const certificate = issueCertificate({
      taskId,
      goalKey,
      state,
      obligations: effective,
      now: new Date(),
      quorum: policyOfObligation(goalObligation),
    });
    const verification = verifyCertificate(certificate, { taskId, base, obligations: effective });
    if (!verification.valid)
      throw new ProofError("certificate_invalid", `证书离线复验失败：${verification.errors.join(",")}`);
    await c.query(
      "INSERT INTO reasoning_certificates(task_id,goal_key,digest,certificate) VALUES($1,$2,$3,$4::jsonb) ON CONFLICT(task_id,digest) DO NOTHING",
      [taskId, goalKey, certificate.digest, JSON.stringify(certificate)],
    );
    await c.query(
      "UPDATE reasoning_obligations SET state='closed',certificate_digest=$2,closed_at=now() WHERE id=$1 AND task_id=$3",
      [goalObligation.id, certificate.digest, taskId],
    );
    await c.query(
      "INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'reasoning_converged',$2)",
      [
        String(taskId),
        JSON.stringify({
          goal_key: goalKey,
          digest: certificate.digest,
          obligation_id: goalObligation.id,
          proof_nodes: countProofNodes(certificate.proof),
          accepted: certificate.acceptedKeys.length,
        }),
      ],
    );
    return { certificate, verification };
  });
}

function countProofNodes(node: unknown): number {
  const item = node as { premises?: unknown[] };
  if (!Array.isArray(item.premises)) return 1;
  let total = 1;
  for (const child of item.premises) total += countProofNodes(child);
  return total;
}

export interface ReasoningSummary {
  task_id: number;
  claims: unknown[];
  counts: Record<string, number>;
  attacks: number;
  obligations: {
    id: number;
    goal_key: string;
    state: string;
    certificate_digest: string | null;
    reason: string;
    scope: string;
    quorum: number;
    min_models: number;
    min_lineages: number;
  }[];
  open_challenges: { id: number; claim_key: string; reason: string; intent_id: number | null }[];
  certificates: { digest: string; goal_key: string; created_at: string }[];
  rules: { id: string; version: number; description: string }[];
  stale_claims: number;
}

export async function reasoningSummary(db: DB, taskId: number): Promise<ReasoningSummary> {
  const { state } = await computeState(db, taskId);
  const counts: Record<string, number> = {
    total: state.claims.size,
    observed: 0,
    derived: 0,
    accepted: 0,
    rejected: 0,
    undecided: 0,
  };
  const claims: unknown[] = [];
  for (const claim of state.claims.values()) {
    if (claim.origin === "observed") counts.observed = (counts.observed ?? 0) + 1;
    else counts.derived = (counts.derived ?? 0) + 1;
    counts[claim.status] = (counts[claim.status] ?? 0) + 1;
    claims.push({
      claim_key: claim.key,
      predicate: claim.atom.predicate,
      args: claim.atom.args,
      scope: claim.scope,
      origin: claim.origin,
      status: claim.status,
      fact_id: claim.factId,
      rule_id: claim.derivations[0]?.ruleId ?? null,
    });
  }
  claims.sort((a, b) => String((a as Row).claim_key).localeCompare(String((b as Row).claim_key)));
  return {
    task_id: taskId,
    claims,
    counts,
    attacks: state.attacks.length,
    obligations: (
      await db.query(
        "SELECT id,goal_key,scope,state,reason,certificate_digest,quorum,min_models,min_lineages FROM reasoning_obligations WHERE task_id=$1 ORDER BY id",
        [taskId],
      )
    ).rows.map((row) => ({
      id: Number(row.id),
      goal_key: String(row.goal_key),
      state: String(row.state),
      certificate_digest: row.certificate_digest ?? null,
      reason: row.reason,
      scope: row.scope,
      quorum: Number(row.quorum) || 1,
      min_models: Number(row.min_models) || 1,
      min_lineages: Number(row.min_lineages) || 1,
    })),
    open_challenges: (
      await db.query(
        "SELECT id,claim_key,reason,intent_id FROM reasoning_challenges WHERE task_id=$1 AND state='open' ORDER BY id",
        [taskId],
      )
    ).rows.map((row) => ({
      id: Number(row.id),
      claim_key: String(row.claim_key),
      reason: String(row.reason),
      intent_id: row.intent_id == null ? null : Number(row.intent_id),
    })),
    certificates: (
      await db.query(
        "SELECT digest,goal_key,created_at::text AS created_at FROM reasoning_certificates WHERE task_id=$1 ORDER BY id DESC LIMIT 20",
        [taskId],
      )
    ).rows.map((row) => ({ digest: String(row.digest), goal_key: String(row.goal_key), created_at: String(row.created_at) })),
    rules: (await import("./model.ts")).DEFAULT_RULES.map((rule) => ({
      id: rule.id,
      version: rule.version,
      description: rule.description,
    })),
    stale_claims: Number(
      (await db.query("SELECT count(*)::int AS n FROM reasoning_claims WHERE task_id=$1 AND state<>'active'", [taskId]))
        .rows[0]?.n ?? 0,
    ),
  };
}

/** Records a challenge row; the caller creates the falsification intent in the same transaction. */
export async function insertChallenge(
  c: DB,
  input: { taskId: number; claimKey: string; reason: string; evidenceFactId: number },
): Promise<{ id: number; reused: boolean; intentId: number | null }> {
  const existing = (
    await c.query(
      "SELECT id,intent_id FROM reasoning_challenges WHERE task_id=$1 AND claim_key=$2 AND state='open'",
      [input.taskId, input.claimKey],
    )
  ).rows[0];
  if (existing) return { id: Number(existing.id), reused: true, intentId: existing.intent_id == null ? null : Number(existing.intent_id) };
  const row = (
    await c.query(
      "INSERT INTO reasoning_challenges(task_id,claim_key,reason,evidence_fact_id) VALUES($1,$2,$3,$4) RETURNING id",
      [input.taskId, input.claimKey, input.reason, input.evidenceFactId],
    )
  ).rows[0]!;
  return { id: Number(row.id), reused: false, intentId: null };
}

export function assertClaimAccepted(state: ReasoningState, key: string): ClaimRecord {
  const claim = state.claims.get(key);
  if (!claim) throw new ProofError("unknown_claim", `主张 ${key} 不存在于当前推理状态`);
  if (claim.status !== "accepted") throw new ProofError("goal_not_accepted", `主张 ${key} 当前状态为 ${claim.status}`);
  return claim;
}
