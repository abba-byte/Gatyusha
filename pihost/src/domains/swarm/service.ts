import type { Pool } from "pg";
import {
  SWARM_DEFAULTS,
  rankCandidates,
  totalVisits,
  type CandidateIntent,
  type SwarmOptions,
} from "./pheromone.ts";
import { PopulationManager } from "./population.ts";
import { MAX_AUTO_WORKERS } from "../tasks/worker-scale.ts";

type DB = Pick<Pool, "query">;
type Row = Record<string, any>;

export const DEFAULT_LINEAGE = "main";

/** Stable lineage label for a node: explicit column, branch, author, then main. */
export function nodeLineage(row: Row): string {
  const payload = row.payload && typeof row.payload === "object" ? (row.payload as Row) : {};
  const raw =
    (typeof row.lineage_id === "string" && row.lineage_id.trim()) ||
    (typeof payload.branch_key === "string" && payload.branch_key.trim()) ||
    (typeof payload.authored_by === "string" && payload.authored_by.trim()) ||
    DEFAULT_LINEAGE;
  return String(raw).normalize("NFKC").trim().slice(0, 80) || DEFAULT_LINEAGE;
}

export interface SwarmState {
  options: SwarmOptions;
  manager: PopulationManager;
}

async function readConfig(db: DB, taskId: number): Promise<SwarmOptions | null> {
  const row = (await db.query("SELECT * FROM task_swarm_state WHERE task_id=$1 AND enabled", [taskId])).rows[0];
  if (!row) return null;
  return {
    totalScouts: Number(row.total_scouts) || SWARM_DEFAULTS.totalScouts,
    // Auto-swarm ignores the legacy per-lineage 16 cap so high queue demand is never throttled.
    maxScouts: Math.max(MAX_AUTO_WORKERS, Number(row.max_scouts) || SWARM_DEFAULTS.maxScouts),
    minScouts: 1,
    evaporationSeconds: Number(row.evaporation_seconds) || SWARM_DEFAULTS.evaporationSeconds,
    ucbExploration: Number.isFinite(Number(row.ucb_exploration))
      ? Number(row.ucb_exploration)
      : SWARM_DEFAULTS.ucbExploration,
    maxPheromone: SWARM_DEFAULTS.maxPheromone,
  };
}

/** Opt a task into swarm scheduling. Idempotent; options override stored values. */
export async function enableSwarm(
  pool: Pool,
  taskId: number,
  patch: Partial<Pick<SwarmOptions, "totalScouts" | "maxScouts" | "evaporationSeconds" | "ucbExploration">> = {},
): Promise<SwarmOptions> {
  const base = (await readConfig(pool, taskId)) ?? SWARM_DEFAULTS;
  const next: SwarmOptions = { ...base, ...patch };
  const totalScouts = Math.max(1, Math.min(MAX_AUTO_WORKERS, Math.floor(next.totalScouts)));
  const maxScouts = Math.max(1, Math.min(MAX_AUTO_WORKERS, Math.floor(next.maxScouts)));
  const evaporationSeconds = Math.max(30, Math.min(86400, Math.floor(next.evaporationSeconds)));
  const ucbExploration = Math.max(0, Math.min(10, next.ucbExploration));
  await pool.query(
    `INSERT INTO task_swarm_state(task_id,enabled,total_scouts,max_scouts,evaporation_seconds,ucb_exploration,updated_at)
     VALUES($1,true,$2,$3,$4,$5,now())
     ON CONFLICT(task_id) DO UPDATE SET enabled=true,total_scouts=$2,max_scouts=$3,evaporation_seconds=$4,ucb_exploration=$5,updated_at=now()`,
    [taskId, totalScouts, maxScouts, evaporationSeconds, ucbExploration],
  );
  await syncLineageRows(pool, taskId);
  return { ...next, totalScouts, maxScouts, evaporationSeconds, ucbExploration };
}

/**
 * Default-on swarm for a task that has never been configured. An existing row
 * (including an explicit enabled=false opt-out) is left untouched.
 */
export async function ensureSwarm(pool: Pool, taskId: number, baseWorkers?: number): Promise<boolean> {
  const totalScouts = Math.max(1, Math.min(MAX_AUTO_WORKERS, Math.floor(Number(baseWorkers) || SWARM_DEFAULTS.totalScouts)));
  const inserted = await pool.query(
    `INSERT INTO task_swarm_state(task_id,enabled,total_scouts,max_scouts,evaporation_seconds,ucb_exploration,updated_at)
     VALUES($1,true,$2,GREATEST($3::int,$4),$5,$6,now()) ON CONFLICT(task_id) DO NOTHING RETURNING task_id`,
    [taskId, totalScouts, SWARM_DEFAULTS.maxScouts, totalScouts, SWARM_DEFAULTS.evaporationSeconds, SWARM_DEFAULTS.ucbExploration],
  );
  if (inserted.rowCount) await syncLineageRows(pool, taskId);
  return !!inserted.rowCount;
}

/** Create lineage rows for lineages present on exploration work; never resets counters. */
async function syncLineageRows(db: DB, taskId: number): Promise<void> {
  const rows = (
    await db.query(
      `SELECT DISTINCT ON (COALESCE(NULLIF(lineage_id,''), NULLIF(payload->>'branch_key',''), NULLIF(payload->>'authored_by',''), $2))
              COALESCE(NULLIF(lineage_id,''), NULLIF(payload->>'branch_key',''), NULLIF(payload->>'authored_by',''), $2) AS lineage_id,
              COALESCE(NULLIF(payload->>'viewpoint',''), NULLIF(payload->>'authored_by',''), 'general') AS viewpoint
       FROM exploration_nodes
       WHERE task_id=$1 AND kind='intent'
       ORDER BY COALESCE(NULLIF(lineage_id,''), NULLIF(payload->>'branch_key',''), NULLIF(payload->>'authored_by',''), $2), id DESC
       LIMIT 200`,
      [taskId, DEFAULT_LINEAGE],
    )
  ).rows;
  for (const row of rows) {
    await db.query(
      `INSERT INTO swarm_lineages(task_id,lineage_id,viewpoint,last_active_at) VALUES($1,$2,$3,now())
       ON CONFLICT(task_id,lineage_id) DO UPDATE SET viewpoint=EXCLUDED.viewpoint WHERE swarm_lineages.viewpoint='general'`,
      [taskId, String(row.lineage_id), String(row.viewpoint)],
    );
  }
}

export async function loadSwarmState(db: DB, taskId: number): Promise<SwarmState | null> {
  const options = await readConfig(db, taskId);
  if (!options) return null;
  await syncLineageRows(db, taskId);
  const rows = (await db.query("SELECT * FROM swarm_lineages WHERE task_id=$1 ORDER BY lineage_id", [taskId])).rows;
  const manager = new PopulationManager(options);
  manager.hydrate(
    rows.map((row) => ({
      lineageId: String(row.lineage_id),
      viewpoint: String(row.viewpoint ?? "general"),
      pheromone: Number(row.pheromone) || 0,
      visits: Number(row.visits) || 0,
      yields: Number(row.yields) || 0,
      scouts: Number(row.scouts) || 1,
      lastActiveAt: row.last_active_at ? new Date(row.last_active_at).getTime() : 0,
    })),
  );
  return { options, manager };
}

/**
 * Evaporate trails and redistribute scouts. Returns spawn/retire deltas and
 * persists the new allocation for the next claim round.
 */
export async function rebalanceSwarm(
  pool: Pool,
  taskId: number,
  now = Date.now(),
  totalScouts?: number,
): Promise<{ totalScouts: number; allocation: Record<string, number>; spawn: { lineageId: string; from: number; to: number }[]; retire: { lineageId: string; from: number; to: number }[]; ranked: string[] } | null> {
  const loaded = await loadSwarmState(pool, taskId);
  if (!loaded) return null;
  // Effective pool size may float above the configured total_scouts when queue
  // demand exceeds capacity; the configured value stays the floor.
  const effectiveTotal = Math.max(1, Math.min(MAX_AUTO_WORKERS, Math.floor(totalScouts ?? loaded.options.totalScouts)));
  const plan = loaded.manager.plan(effectiveTotal, now);
  for (const state of plan.evaporated) {
    await pool.query(
      `UPDATE swarm_lineages SET pheromone=$3,scouts=$4,last_active_at=to_timestamp($5::double precision / 1000.0),updated_at=now()
       WHERE task_id=$1 AND lineage_id=$2`,
      [taskId, state.lineageId, state.pheromone, plan.allocation[state.lineageId] ?? 0, now],
    );
  }
  return { totalScouts: plan.totalScouts, allocation: plan.allocation, spawn: plan.spawn, retire: plan.retire, ranked: plan.ranked };
}

export interface PreferredIntent {
  intentId: number;
  lineageId: string;
  score: number;
}

/**
 * Rank eligible open intents by lineage UCB, attempt novelty and coverage.
 * Returns [] when the task is not swarm-enabled, letting the host fall back to
 * its regular strategy ordering.
 */
export async function swarmPreferredIntents(
  pool: Pool,
  taskId: number,
  limit = 4,
  now = Date.now(),
  lineageHint: string | null = null,
): Promise<PreferredIntent[]> {
  const loaded = await loadSwarmState(pool, taskId);
  if (!loaded) return [];
  const rows = (
    await pool.query(
      `SELECT n.id,n.title,n.attempts,n.lineage_id,n.payload
       FROM exploration_nodes n
       WHERE n.task_id=$1 AND n.kind='intent' AND n.state='open' AND n.assessment_state='active'
        AND NOT EXISTS(SELECT 1 FROM exploration_edges e JOIN exploration_nodes b ON b.id=e.src_id
          WHERE e.dst_id=n.id AND e.rel='derived_from' AND b.kind IN('fact','finding') AND b.assessment_state<>'active')
        AND NOT EXISTS(SELECT 1 FROM intent_dependencies d
          LEFT JOIN exploration_nodes p ON p.id=d.prerequisite_intent_id LEFT JOIN task_capabilities c ON c.id=d.capability_id
          WHERE d.intent_id=n.id AND ((d.prerequisite_intent_id IS NOT NULL AND (p.state<>'done' OR p.assessment_state<>'active'))
            OR (d.capability_id IS NOT NULL AND (c.state<>'active' OR (d.capability_revision IS NOT NULL AND c.revision<>d.capability_revision)))))
       ORDER BY n.id LIMIT 64`,
      [taskId],
    )
  ).rows;
  if (!rows.length) return [];
  const coverageRows = (
    await pool.query(
      `SELECT COALESCE(NULLIF(lineage_id,''), NULLIF(payload->>'branch_key',''), NULLIF(payload->>'authored_by',''), $2) AS lineage,
              COALESCE(payload->>'branch_key', payload->>'test_key', '') AS sig, count(*)::int AS n
       FROM exploration_nodes WHERE task_id=$1 AND kind='intent' GROUP BY 1,2`,
      [taskId, DEFAULT_LINEAGE],
    )
  ).rows;
  const coverage: Record<string, number> = {};
  for (const row of coverageRows) {
    const sig = String(row.sig ?? "");
    if (sig) coverage[`${String(row.lineage)}:${sig.slice(0, 120)}`] = Number(row.n) || 0;
  }
  const candidates: CandidateIntent[] = rows.map((row) => {
    const payload = (row.payload ?? {}) as Row;
    return {
      key: String(row.id),
      lineageId: nodeLineage(row),
      attempts: Number(row.attempts) || 0,
      signature: String(payload.branch_key ?? payload.test_key ?? row.title ?? "").slice(0, 120),
    };
  });
  // A scout bound to a lineage prefers that lineage's work; if no eligible
  // intent exists there it falls back to the whole board instead of idling.
  const hint = typeof lineageHint === "string" && lineageHint.trim() ? lineageHint.trim() : null;
  const scoped = hint ? candidates.filter((candidate) => candidate.lineageId === hint) : candidates;
  const ranked = rankCandidates(scoped.length ? scoped : candidates, loaded.manager.tick(now), loaded.options, coverage);
  return ranked.slice(0, Math.max(1, limit)).map((item) => ({
    intentId: Number(item.key),
    lineageId: item.lineageId,
    score: item.score,
  }));
}

export async function swarmPreferredIntentIds(
  pool: Pool,
  taskId: number,
  limit = 4,
  lineageHint: string | null = null,
): Promise<number[]> {
  try {
    return (await swarmPreferredIntents(pool, taskId, limit, Date.now(), lineageHint)).map((item) => item.intentId);
  } catch {
    // Swarm ordering is an optimization; eligibility and CAS remain authoritative.
    return [];
  }
}

/** Record a claim visit on the shared board (best-effort, non-transactional). */
export async function swarmOnClaim(pool: Pool, taskId: number, intentId: number): Promise<void> {
  const options = await readConfig(pool, taskId);
  if (!options) return;
  const node = (
    await pool.query("SELECT id,lineage_id,payload FROM exploration_nodes WHERE id=$1 AND task_id=$2", [intentId, taskId])
  ).rows[0];
  if (!node) return;
  const lineage = nodeLineage(node);
  await pool.query(
    "UPDATE exploration_nodes SET lineage_id=$2,visit_count=visit_count+1,last_visited_at=now() WHERE id=$1 AND task_id=$3",
    [intentId, lineage, taskId],
  );
  await pool.query(
    `INSERT INTO swarm_lineages(task_id,lineage_id,visits,last_active_at) VALUES($1,$2,1,now())
     ON CONFLICT(task_id,lineage_id) DO UPDATE SET visits=swarm_lineages.visits+1,last_active_at=now(),updated_at=now()`,
    [taskId, lineage],
  );
}

/** Deposit pheromone when an intent yields an observed fact. Safe inside graph transactions. */
export async function swarmDepositForFact(
  db: DB,
  taskId: number,
  intentId: number,
  gain = 1,
): Promise<void> {
  if (!Number.isSafeInteger(intentId) || intentId <= 0) return;
  const enabled = (await db.query("SELECT 1 FROM task_swarm_state WHERE task_id=$1 AND enabled", [taskId])).rowCount;
  if (!enabled) return;
  const node = (
    await db.query("SELECT id,lineage_id,payload FROM exploration_nodes WHERE id=$1 AND task_id=$2", [intentId, taskId])
  ).rows[0];
  if (!node) return;
  const lineage = nodeLineage(node);
  const amount = Math.max(0, gain);
  await db.query(
    "UPDATE exploration_nodes SET lineage_id=$2,pheromone=pheromone+$3 WHERE id=$1 AND task_id=$4",
    [intentId, lineage, amount, taskId],
  );
  await db.query(
    `INSERT INTO swarm_lineages(task_id,lineage_id,pheromone,yields,last_active_at) VALUES($1,$2,$3,1,now())
     ON CONFLICT(task_id,lineage_id) DO UPDATE SET
       pheromone=LEAST(10000::double precision, swarm_lineages.pheromone + EXCLUDED.pheromone),
       yields=swarm_lineages.yields+1,last_active_at=now(),updated_at=now()`,
    [taskId, lineage, amount],
  );
}

export function swarmCounts(states: ReturnType<PopulationManager["list"]>): { lineages: number; visits: number; yields: number; scouts: number } {
  return {
    lineages: states.length,
    visits: totalVisits(states),
    yields: states.reduce((sum, state) => sum + state.yields, 0),
    scouts: states.reduce((sum, state) => sum + state.scouts, 0),
  };
}
