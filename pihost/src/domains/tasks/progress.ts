import type { Pool, PoolClient } from "pg";

/** Product progress is persisted before slow network/model work begins. */
export async function taskProgress(
	db: Pool | PoolClient,
	taskId: number,
	phase: string,
	message: string,
) {
	await db.query(
		`INSERT INTO activity(exploration_id,worker,kind,summary,metadata)
    SELECT exploration_id,'system','text',$3,jsonb_build_object('task_progress',$2::text)
    FROM tasks WHERE id=$1 AND deleted_at IS NULL AND status IN('created','running','paused')`,
		[taskId, phase, message],
	);
}
export const progressSQL = (
	alias = "t",
) => `COALESCE((SELECT CASE WHEN a.metadata->>'task_progress'='database_wait' THEN jsonb_build_object('phase','database_wait','message',a.summary,'updated_at',a.created_at) END FROM activity a WHERE a.exploration_id=${alias}.exploration_id AND a.metadata ? 'task_progress' AND ${alias}.status='running' AND NOT ${alias}.paused ORDER BY a.id DESC LIMIT 1),(SELECT CASE WHEN ms.state IN ('retrying','waiting') AND ms.updated_at > now()-interval '5 minutes' THEN jsonb_build_object('phase','model_retry','message',ms.message,'updated_at',ms.updated_at,'next_attempt_at',ms.next_retry_at,'model_scheduler',jsonb_build_object('state',ms.state,'attempt',ms.attempt,'max_attempts',ms.max_attempts,'next_retry_at',ms.next_retry_at,'last_error',ms.last_error)) END FROM task_model_scheduler_status ms WHERE ms.task_id=${alias}.id AND ${alias}.status='running' AND NOT ${alias}.paused LIMIT 1),(SELECT jsonb_build_object('phase',CASE WHEN r.last_outcome='planning' THEN CASE WHEN r.strategy='normal' THEN 'planning' ELSE 'planning_recovery' END WHEN r.last_outcome='waiting_condition' THEN 'waiting_condition' ELSE 'planning_retry_wait' END,'message',r.message,'updated_at',r.updated_at,'next_attempt_at',r.next_attempt_at,'strategy',r.strategy,'step_state',r.step_state,'step_detail',r.step_detail,'heartbeat_at',r.heartbeat_at,'round_started_at',r.round_started_at) FROM task_planner_recovery r WHERE r.task_id=${alias}.id AND r.message<>'' AND ${alias}.status='running' AND NOT ${alias}.paused),(SELECT jsonb_build_object('phase',a.metadata->>'task_progress','message',a.summary,'updated_at',a.created_at)
  FROM activity a WHERE a.exploration_id=${alias}.exploration_id AND a.metadata ? 'task_progress' ORDER BY a.id DESC LIMIT 1))`;
export const modelingPendingSQL = (alias = "t") =>
	`(SELECT count(*)::int FROM task_business_models bm JOIN tasks mt ON mt.id=bm.modeling_task_id WHERE bm.task_id=${alias}.id AND bm.version_id IS NULL AND mt.status IN('created','running','paused') AND mt.deleted_at IS NULL)`;
export const modelingUnavailableSQL = (alias = "t") =>
	`(SELECT count(*)::int FROM task_business_models bm LEFT JOIN tasks mt ON mt.id=bm.modeling_task_id WHERE bm.task_id=${alias}.id AND bm.version_id IS NULL AND (mt.id IS NULL OR mt.status IN('failed','timeout') OR mt.deleted_at IS NOT NULL))`;
