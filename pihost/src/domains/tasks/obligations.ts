import type {Pool,PoolClient} from 'pg';

type DB=Pick<Pool|PoolClient,'query'>;

export interface IntentObligations {
  hypothesis_ids:number[];
  follow_up_ids:number[];
}

/** SQL 片段：阻塞意图是否仍有结构化未解决事项（假设或 follow-up）。 */
export const intentHasOpenObligationsSQL=(alias='n')=>`(
  EXISTS(
    SELECT 1 FROM task_hypotheses oh
    WHERE oh.task_id=${alias}.task_id AND oh.state<>'resolved'
      AND (oh.assigned_intent_id=${alias}.id OR oh.producer_intent_id=${alias}.id)
  )
  OR EXISTS(
    SELECT 1 FROM exploration_nodes ofact
    WHERE ofact.task_id=${alias}.task_id AND ofact.kind='fact'
      AND COALESCE(ofact.assessment_state,'active')='active'
      AND ofact.payload#>>'{follow_up,state}' IN('pending','dispatched')
      AND (
        ofact.payload#>>'{follow_up,intent_id}'=${alias}.id::text
        OR EXISTS(
          SELECT 1 FROM exploration_edges oe
          WHERE oe.src_id=${alias}.id AND oe.dst_id=ofact.id AND oe.rel='yields'
        )
      )
  )
)`;

export async function openIntentObligations(db:DB,taskId:number,intentId:number):Promise<IntentObligations>{
  const row=(await db.query(`SELECT
    COALESCE((SELECT jsonb_agg(x.id ORDER BY x.id) FROM (
      SELECT DISTINCT h.id FROM task_hypotheses h
      WHERE h.task_id=$1 AND h.state<>'resolved'
        AND (h.assigned_intent_id=$2 OR h.producer_intent_id=$2)
    ) x),'[]'::jsonb) AS hypothesis_ids,
    COALESCE((SELECT jsonb_agg(x.id ORDER BY x.id) FROM (
      SELECT DISTINCT f.id FROM exploration_nodes f
      WHERE f.task_id=$1 AND f.kind='fact' AND COALESCE(f.assessment_state,'active')='active'
        AND f.payload#>>'{follow_up,state}' IN('pending','dispatched')
        AND (
          f.payload#>>'{follow_up,intent_id}'=$2::text
          OR EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=$2 AND e.dst_id=f.id AND e.rel='yields')
        )
    ) x),'[]'::jsonb) AS follow_up_ids`,[taskId,intentId])).rows[0];
  const normalize=(value:unknown)=>Array.isArray(value)?value.map(Number).filter(n=>Number.isSafeInteger(n)&&n>0):[];
  return {hypothesis_ids:normalize(row?.hypothesis_ids),follow_up_ids:normalize(row?.follow_up_ids)};
}

/** 记录该阻塞意图当时的机器可读依赖；没有结构化依赖时不写 blocked_on。 */
export async function snapshotIntentBlockedOn(db:DB,taskId:number,intentId:number):Promise<IntentObligations>{
  const obligations=await openIntentObligations(db,taskId,intentId);
  const hasObligations=obligations.hypothesis_ids.length>0||obligations.follow_up_ids.length>0;
  await db.query(`UPDATE exploration_nodes
    SET payload=CASE WHEN $3 THEN payload || jsonb_build_object('blocked_on',$4::jsonb)
                     ELSE payload #- '{blocked_on}' END
    WHERE id=$1 AND task_id=$2 AND kind='intent'`,
    [intentId,taskId,hasObligations,JSON.stringify(obligations)]);
  return obligations;
}

/** 仅收口曾显式记录结构化依赖、且当前所有依赖均已解决的 blocked 意图。 */
export async function settleBlockedIntentIfResolved(c:PoolClient,taskId:number,intentId:number,reason:string):Promise<boolean>{
  const row=(await c.query(`SELECT id,state,assessment_state,attempts,content_version,payload
    FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' FOR UPDATE`,[intentId,taskId])).rows[0];
  if(!row||row.state!=='blocked'||(row.assessment_state??'active')!=='active')return false;
  const blockedOn=row.payload?.blocked_on;
  if(!blockedOn||(!blockedOn.hypothesis_ids?.length&&!blockedOn.follow_up_ids?.length))return false;
  const open=await openIntentObligations(c,taskId,intentId);
  if(open.hypothesis_ids.length||open.follow_up_ids.length)return false;
  const nextVersion=Number(row.content_version)+1;
  const changed=await c.query(`UPDATE exploration_nodes
    SET state='stopped',blocked_reason=NULL,completed_at=COALESCE(completed_at,now()),
      content_version=$3,
      payload=payload || jsonb_build_object(
        'auto_settled',jsonb_build_object('reason',$4::text,'at',now(),'blocked_on',$5::jsonb),
        'completion_disposition',jsonb_build_object(
          'action','abandon','state','stopped','attempts',$6::text,'content_version',$3::text,'reason',$4::text
        )
      ),
      updated_at=now()
    WHERE id=$1 AND task_id=$2 AND state='blocked' AND content_version=$7
    RETURNING id`,[intentId,taskId,nextVersion,reason,JSON.stringify(blockedOn),String(row.attempts??0),row.content_version]);
  if(!changed.rowCount)return false;
  await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'intent_auto_settled',$2)",
    [String(taskId),JSON.stringify({intent_id:intentId,reason,blocked_on:blockedOn})]);
  await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);
  return true;
}