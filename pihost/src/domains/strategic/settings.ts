import type { Pool, PoolClient } from "pg";
export type DB = Pick<Pool, "query"> | PoolClient;
export const specialistRoles = ["business_logic", "counter_planner"] as const;
export type SpecialistRole = (typeof specialistRoles)[number];
export const isSpecialist = (key: string): key is SpecialistRole => specialistRoles.includes(key as SpecialistRole);
export interface StrategicSettings {
  enabled: boolean;
  max_rounds: number;
  round_seconds: number;
  cooldown_seconds: number;
  intents_per_round: number;
  pending_per_role: number;
  business_weight: number;
  counter_weight: number;
  revisit_seconds: number;
}
/** Time reserved after the round deadline for a slow model call to finish and
 * save its final review before the session is aborted. One response after a
 * long-context prompt can take up to ~150s, so 25s aborted wrap-ups mid-call. */
export const strategicWrapupGraceMs = 120_000;
export const strategicDefaults: StrategicSettings = {
  enabled: true,
  max_rounds: 24,
  round_seconds: 240,
  cooldown_seconds: 60,
  intents_per_round: 2,
  pending_per_role: 4,
  business_weight: 25,
  counter_weight: 15,
  revisit_seconds: 600,
};
export function validateStrategicSettings(value: Record<string, unknown>): StrategicSettings {
  const out = { ...strategicDefaults };
  const ranges: Record<string, [number, number]> = {
    max_rounds: [1, 100],
    round_seconds: [15, 300],
    cooldown_seconds: [15, 900],
    intents_per_round: [1, 4],
    pending_per_role: [1, 12],
    business_weight: [5, 40],
    counter_weight: [5, 30],
    revisit_seconds: [60, 3600],
  };
  if (typeof value.enabled !== "boolean") throw Error("enabled 必须为布尔值");
  out.enabled = value.enabled;
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const n = value[key];
    if (!Number.isInteger(n) || Number(n) < min || Number(n) > max) throw Error(key + " 超出允许范围");
    (out as any)[key] = n;
  }
  if (out.business_weight + out.counter_weight > 70) throw Error("专项规划总份额不能超过 70%");
  if (out.intents_per_round > out.pending_per_role) throw Error("待办上限须不小于每轮派单上限");
  return out;
}
export async function strategicSettings(db: DB): Promise<StrategicSettings> {
  const row = (await db.query("SELECT config FROM strategic_settings WHERE id=true")).rows[0];
  return row ? validateStrategicSettings(row.config) : { ...strategicDefaults, enabled: false };
}
/** Score metadata, reviews and planning outputs deliberately do not wake planners. */
export async function strategicRevision(db: DB, taskId: number, role: SpecialistRole): Promise<string> {
  return String(
    (
      await db.query(
        `SELECT md5(
 COALESCE((SELECT jsonb_agg(jsonb_build_array(id,kind,state,assessment_state,content_version,payload) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind IN('fact','finding','goal','hint')),'[]')||
 COALESCE((SELECT jsonb_agg(jsonb_build_array(id,state,content_version) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('done','exhausted','blocked','stopped')),'[]')||
 COALESCE((SELECT jsonb_agg(jsonb_build_array(id,revision,state) ORDER BY id)::text FROM task_capabilities WHERE task_id=$1),'[]')||
 COALESCE((SELECT jsonb_agg(jsonb_build_array(l.system_id,l.version_id,md5(r.document::text||r.entities::text)) ORDER BY l.system_id)::text FROM task_business_models l LEFT JOIN business_model_runs r ON r.task_id=l.modeling_task_id WHERE l.task_id=$1),'[]')||
 COALESCE((SELECT jsonb_build_array(goal,description,policy_revision)::text FROM tasks WHERE id=$1),'[]')||
 COALESCE((SELECT jsonb_agg(jsonb_build_array(kind,text) ORDER BY id)::text FROM task_constraints WHERE task_id=$1),'[]')||
 COALESCE((SELECT jsonb_agg(jsonb_build_array(id,sender,body,reply_to) ORDER BY id)::text FROM team_messages WHERE task_id=$1 AND recipient=$2),'[]')||
 CASE WHEN $2='counter_planner' THEN COALESCE((SELECT jsonb_agg(jsonb_build_array(id,payload->'test_key',title) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(payload->>'authored_by','planner') NOT IN('business_logic','counter_planner')),'[]') ELSE '' END) revision`,
        [taskId, role],
      )
    ).rows[0]?.revision ?? "",
  );
}
export async function strategyCompletionReady(db: DB, taskId: number): Promise<boolean> {
  const state = (await db.query("SELECT enabled FROM task_strategy_state WHERE task_id=$1", [taskId])).rows[0];
  if (!state?.enabled) return true;
  const cfg = await strategicSettings(db);
  if (!cfg.enabled) return true;
  const clock = (await db.query("SELECT deadline_at FROM tasks WHERE id=$1", [taskId])).rows[0]?.deadline_at;
  const closing = clock && new Date(clock).getTime() - Date.now() < cfg.round_seconds * 1000 + strategicWrapupGraceMs + 15000;
  const goalDone = !!(
    await db.query(
      "SELECT 1 FROM tasks WHERE id=$1 AND execution_mode<>'continuous' AND EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='goal') AND NOT EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='goal' AND state<>'met')",
      [taskId],
    )
  ).rowCount;
  const roles = (
    await db.query("SELECT p.*,a.enabled FROM task_planning_roles p JOIN agents a ON a.key=p.role WHERE p.task_id=$1", [
      taskId,
    ])
  ).rows;
  for (const r of roles) {
    if (!r.enabled) continue;
    if (r.state === "running" && new Date(r.lease_until).getTime() > Date.now()) return false;
    if (goalDone || closing || r.rounds >= cfg.max_rounds) continue;
    if (r.revision !== (await strategicRevision(db, taskId, r.role))) return false;
  }
  return true;
}
