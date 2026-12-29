import type { Pool } from "pg";

/**
 * Fully elastic worker sizing from queue demand.
 *
 * The task policy's worker count stays the floor (a task never runs with fewer
 * workers than configured). Every eligible open+running intent gets its own
 * worker slot so a queue never waits on a fixed pool; MAX_AUTO_WORKERS is only
 * a process-safety ceiling, not a scheduling budget. Extra workers retire
 * gracefully once demand falls below the floor — a retiring worker finishes its
 * current intent before exiting.
 */
export const MAX_AUTO_WORKERS = 128;
export const DEFAULT_INTENTS_PER_WORKER = 1;
/** Keep extra slots long enough for a temporary backlog dip, then shrink back to base. */
export const SHRINK_HOLD_MS = 30_000;

export function autoWorkerCeiling(_baseWorkers: number, maxWorkers = MAX_AUTO_WORKERS): number {
  const cap = Math.min(MAX_AUTO_WORKERS, Math.max(1, Math.floor(maxWorkers || MAX_AUTO_WORKERS)));
  return cap;
}

/** Desired live worker slots for the given queued+in-flight demand. */
export function desiredWorkers(input: { base: number; demand: number; max?: number; intentsPerWorker?: number }): number {
  const base = Math.min(MAX_AUTO_WORKERS, Math.max(1, Math.floor(input.base || 1)));
  const ceiling = autoWorkerCeiling(base, input.max ?? MAX_AUTO_WORKERS);
  const perWorker = Math.max(1, Math.floor(input.intentsPerWorker ?? DEFAULT_INTENTS_PER_WORKER));
  const demand = Math.max(0, Math.floor(input.demand || 0));
  return Math.min(ceiling, Math.max(base, Math.ceil(demand / perWorker)));
}

/**
 * Count eligible queued and in-flight intents using the same admission rules as
 * claimIntentOnce (active state, not_before, active derived_from basis and
 * satisfied intent dependencies). Resource-lock skips are transient and are not
 * treated as missing demand.
 */
export async function claimableIntentDemand(pool: Pool, taskId: number): Promise<number> {
  const row = (
    await pool.query(
      `SELECT count(*)::int n FROM exploration_nodes n
        WHERE n.task_id=$1 AND n.kind='intent' AND n.state IN ('open','running') AND n.assessment_state='active'
          AND (n.state='running' OR n.not_before IS NULL OR n.not_before<=now())
          AND NOT EXISTS(SELECT 1 FROM exploration_edges e JOIN exploration_nodes basis ON basis.id=e.src_id
            WHERE e.dst_id=n.id AND e.rel='derived_from' AND basis.kind IN('fact','finding') AND basis.assessment_state<>'active')
          AND NOT EXISTS (SELECT 1 FROM intent_dependencies d LEFT JOIN exploration_nodes p ON p.id=d.prerequisite_intent_id LEFT JOIN task_capabilities c ON c.id=d.capability_id
            WHERE d.intent_id=n.id AND ((d.prerequisite_intent_id IS NOT NULL AND (p.state<>'done' OR p.assessment_state<>'active')) OR (d.capability_id IS NOT NULL AND (c.state<>'active' OR (d.capability_revision IS NOT NULL AND c.revision<>d.capability_revision)))))`,
      [taskId],
    )
  ).rows[0];
  return Number(row?.n ?? 0);
}

/** Swarm-mode worker total: the configured total_scouts is the floor; backlog floats it up to the ceiling. */
export function effectiveSwarmScouts(configuredTotal: number, demand: number): number {
  const base = Math.min(MAX_AUTO_WORKERS, Math.max(1, Math.floor(Number(configuredTotal) || 1)));
  return desiredWorkers({ base, demand });
}
