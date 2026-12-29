import type { Pool, PoolClient } from "pg";
import { strategicSettings, type StrategicSettings } from "./settings.ts";

export interface StrategicScoreAdjustment {
  /** SQL fragment appended inside the host's effective-priority parentheses; starts with "+". */
  scoreBonus: string;
  /** SQL expression for bounded aging compensation, in priority points (0..3). */
  ageBonus: string;
}

/**
 * Strategic scheduling only *adjusts* the host's effective priority score; it
 * never overrides priority with a queue order. The host orders by
 * scheduling_class first, then:
 *   priority + branch-score bonus + aging bonus + decision bonus + lane bonus
 *
 * The previous implementation placed an "aged intents" bucket and per-lane
 * charged ratio ahead of priority (ORDER BY aged DESC, created_at ASC, ...).
 * Once more than a few intents were older than revisit_seconds that degenerated
 * into plain FIFO: fresh priority-9 intents and independent verifications
 * starved behind the whole backlog. Now:
 *  - aging is a bounded bonus (up to 3 points) reaching full value at
 *    revisit_seconds, so waiting work is compensated without letting an old
 *    backlog erase priority;
 *  - lane accounting is a bounded bonus (0..2 points) that favours under-used
 *    planning lanes without starving planner-authored intents.
 */
export function strategicOrder(cfg: StrategicSettings): StrategicScoreAdjustment {
  const lane =
    "CASE WHEN n.payload->>'authored_by' IN('business_logic','counter_planner') THEN n.payload->>'authored_by' ELSE 'planner' END";
  const plannerWeight = Math.max(0, 100 - cfg.business_weight - cfg.counter_weight);
  const weight =
    "CASE " +
    lane +
    " WHEN 'business_logic' THEN " +
    cfg.business_weight +
    " WHEN 'counter_planner' THEN " +
    cfg.counter_weight +
    " ELSE " +
    plannerWeight +
    " END";
  const charged = (role: string) =>
    "(SELECT COALESCE(sum(d.charged_seconds+CASE WHEN d.finished_at IS NULL THEN GREATEST(d.estimated_seconds,EXTRACT(EPOCH FROM(now()-d.claimed_at))) ELSE 0 END),0) FROM strategy_dispatch d WHERE d.task_id=n.task_id AND d.source_role=" +
    role +
    ")";
  const ratio = (role: string, w: number) => "(" + charged(role) + "::numeric/NULLIF(" + w + ",0))";
  const laneRatio = "(" + charged(lane) + "::numeric/NULLIF(" + weight + ",0))";
  const maxRatio =
    "GREATEST(COALESCE(" +
    ratio("'business_logic'", cfg.business_weight) +
    ",0),COALESCE(" +
    ratio("'counter_planner'", cfg.counter_weight) +
    ",0),COALESCE(" +
    ratio("'planner'", plannerWeight) +
    ",0))";
  return {
    scoreBonus:
      "+ CASE WHEN " +
      maxRatio +
      "<=0 THEN 0 ELSE LEAST(2,GREATEST(0,2*(1-COALESCE(" +
      laneRatio +
      ",0)/NULLIF(" +
      maxRatio +
      ",0)))) END",
    ageBonus:
      "LEAST(3,3*EXTRACT(EPOCH FROM(now()-n.created_at))/NULLIF(" +
      Math.max(1, Math.floor(cfg.revisit_seconds)) +
      ",0))",
  };
}

/** Serialize short claim transactions, never hold a lock during execution. */
export async function withStrategyClaim<T extends { claimed: boolean; intentId?: number }>(
  pool: Pool,
  taskId: number,
  claim: (db: Pool | PoolClient, adjustment: StrategicScoreAdjustment | null) => Promise<T>,
): Promise<T> {
  const cfg = await strategicSettings(pool);
  if (
    !cfg.enabled ||
    !(await pool.query("SELECT 1 FROM task_strategy_state WHERE task_id=$1 AND enabled", [taskId])).rowCount
  )
    return claim(pool, null);
  const db = await pool.connect();
  try {
    await db.query("BEGIN");
    await db.query("SELECT pg_advisory_xact_lock(733774106,$1::int)", [taskId]);
    const result = await claim(db, strategicOrder(cfg));
    if (result.claimed && result.intentId)
      await db.query(
        `INSERT INTO strategy_dispatch(node_id,task_id,source_role,estimated_seconds) SELECT id,task_id,CASE WHEN payload->>'authored_by' IN('business_logic','counter_planner') THEN payload->>'authored_by' ELSE 'planner' END,CASE WHEN payload->'decision'->>'estimated_seconds' ~ '^[0-9]+$' THEN LEAST(3600,GREATEST(1,(payload->'decision'->>'estimated_seconds')::int)) ELSE 60 END FROM exploration_nodes WHERE id=$1 ON CONFLICT(node_id) DO UPDATE SET claimed_at=now(),finished_at=NULL`,
        [result.intentId],
      );
    await db.query("COMMIT");
    return result;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  } finally {
    db.release();
  }
}

export async function finishStrategyDispatch(pool: Pool, nodeId: number) {
  await pool.query(
    "UPDATE strategy_dispatch SET charged_seconds=charged_seconds+GREATEST(0,EXTRACT(EPOCH FROM(now()-claimed_at))),finished_at=now() WHERE node_id=$1 AND finished_at IS NULL",
    [nodeId],
  );
}
