import type {PoolClient} from 'pg';

export interface ClaimInput {
  context_key: string;
  subject: string;
  predicate: string;
  value: unknown;
}

const text = (value: unknown, max = 200) =>
  typeof value === 'string' ? value.normalize('NFKC').trim().replace(/\s+/g, ' ').slice(0, max) : '';

/** Parse and validate the optional structured claim carried by record_fact. Returns null when absent. */
export function parseClaim(payload: Record<string, unknown>): ClaimInput | null {
  const raw = payload.claim;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('claim 必须是对象');
  const c = raw as Record<string, unknown>;
  const context_key = text(c.context_key);
  const subject = text(c.subject);
  const predicate = text(c.predicate);
  if (!context_key || !subject || !predicate) throw new Error('claim 需要 context_key、subject 和 predicate');
  if (c.value === undefined) throw new Error('claim 需要 value');
  return {context_key, subject, predicate, value: c.value};
}

/**
 * Record a claim for a fact and open one independent calibration intent for each
 * contradicting active fact. Idempotent: repeated writes reuse the assertion,
 * the conflict row and the calibration intent.
 */
export async function recordClaim(
  c: PoolClient,
  input: {taskId: number; factId: number; intentId: number | null; claim: ClaimInput},
): Promise<number[]> {
  const {taskId, factId, intentId, claim} = input;
  const value = JSON.stringify(claim.value);
  await c.query(
    `INSERT INTO task_assertions(task_id,context_key,subject,predicate,value,fact_id,intent_id)
     VALUES($1,$2,$3,$4,$5::jsonb,$6,$7) ON CONFLICT DO NOTHING`,
    [taskId, claim.context_key, claim.subject, claim.predicate, value, factId, intentId],
  );
  const others = (
    await c.query(
      `SELECT a.fact_id FROM task_assertions a
       JOIN exploration_nodes n ON n.id=a.fact_id AND n.task_id=a.task_id
       WHERE a.task_id=$1 AND a.context_key=$2 AND a.subject=$3 AND a.predicate=$4
         AND a.value<>$5::jsonb AND n.assessment_state='active'
       ORDER BY a.id DESC LIMIT 8`,
      [taskId, claim.context_key, claim.subject, claim.predicate, value],
    )
  ).rows;
  const conflicts: number[] = [];
  for (const other of others) {
    const pair = [Number(other.fact_id), factId].sort((a, b) => a - b);
    if (pair[0] === pair[1]) continue;
    const conflict = (
      await c.query(
        `INSERT INTO task_conflicts(task_id,fact_a,fact_b) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id`,
        [taskId, ...pair],
      )
    ).rows[0];
    if (!conflict) continue;
    const conflictId = Number(conflict.id);
    const summary = `独立校准冲突 #${conflictId}：相同上下文的事实 #${pair[0]} 与 #${pair[1]} 对 ${claim.subject} / ${claim.predicate} 不一致。读取原始证据，检查是否身份、时间或环境改变；最小化对照验证，不扩大授权。用新的observed事实和correct_fact修订错误结论；若两个结论在不同上下文均成立，记录区别，不能强行合并。`;
    const payload = {
      summary,
      conflict_id: conflictId,
      scheduling_class: 'calibration',
      source_fact_ids: pair,
      test_key: 'conflict-' + conflictId,
    };
    const row = (
      await c.query(
        `INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
         SELECT t.id,t.exploration_id,'intent','open','adaptive',9,$2,$3::jsonb
         FROM tasks t WHERE t.id=$1 AND t.deleted_at IS NULL RETURNING id`,
        [taskId, summary.slice(0, 240), JSON.stringify(payload)],
      )
    ).rows[0];
    if (!row) throw new Error('任务不存在或已删除，无法创建校准意图');
    const reviewIntentId = Number(row.id);
    await c.query(
      `INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id)
       SELECT t.exploration_id,$2,'derived_from',$3 FROM tasks t WHERE t.id=$1 ON CONFLICT DO NOTHING`,
      [taskId, factId, reviewIntentId],
    );
    await c.query('UPDATE task_conflicts SET review_intent_id=$2 WHERE id=$1', [conflictId, reviewIntentId]);
    await c.query(
      `INSERT INTO business_events(business_kind,business_id,event_type,payload)
       VALUES('task',$1,'calibration_conflict',$2::jsonb)`,
      [String(taskId), JSON.stringify({conflict_id: conflictId, fact_ids: pair, intent_id: reviewIntentId, source: 'record_fact'})],
    );
    conflicts.push(conflictId);
  }
  return conflicts;
}
