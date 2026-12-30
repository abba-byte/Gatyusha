import type {Pool,PoolClient} from 'pg';
import type {BudgetExit} from '../../pi/budget.ts';
import {assertIntentHypothesesResolved,hasUnresolvedIntentHypotheses} from './hypotheses.ts';
import {snapshotIntentBlockedOn} from './obligations.ts';

export interface WorkerResult {
 outcome:'complete'|'partial'|'blocked';
 summary:string;
 acceptance:string;
 evidence_ids:number[];
 next_step:string;
 blockers:string;
 attempt:number;
 submitted_at:string;
 stop_condition:string;
}
type LastMessage={stopReason?:string;content?:{type:string}[]}|undefined;
export function workerCompletion(last:LastMessage,budget?:BudgetExit,result?:WorkerResult):'complete'|'budget_limited'|'partial'|'blocked'|'incomplete'{
 // Settlement confirms that observations were saved, never that the work was completed.
 if(budget)return 'budget_limited';
 if(last?.stopReason!=='stop'||last.content?.some(c=>c.type==='toolCall'))return 'incomplete';
 if(result?.outcome==='complete'&&(result.next_step||result.blockers))return 'partial';
 return result?.outcome??'partial';
}
const text=(v:unknown,max:number)=>typeof v==='string'?v.trim().slice(0,max):'';
const references=(v:unknown)=>[...new Set((Array.isArray(v)?v:[]).map(Number))].filter(n=>Number.isSafeInteger(n)&&n>0);

/** Called under the live task lock. The attempt binds a receipt to one claim. */
export async function submitWorkerResult(c:PoolClient,taskId:number,intentId:number,input:Record<string,unknown>):Promise<WorkerResult>{
 const intent=(await c.query("SELECT attempts,payload FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running' AND assessment_state='active' FOR UPDATE",[intentId,taskId])).rows[0];
 if(!intent)throw Error('需要本任务运行中的有效意图');
 const legacy=Object.keys(input).length===0,outcome=legacy?'partial':String(input.outcome);
 if(!['complete','partial','blocked'].includes(outcome))throw Error('outcome必须为complete、partial或blocked');
 const summary=text(input.summary,2000)||(legacy?'旧版收口未提交显式验收结果，需规划复审':''),acceptance=text(input.acceptance,2000),evidence=references(input.evidence_ids);
 const next=text(input.next_step,2000)||(legacy?'核对已有检查点及未完成事项，再提交明确的完成或阻塞结果':''),blockers=text(input.blockers,1000);
 if(!summary)throw Error('需要本次执行结果摘要');
 if(outcome==='complete'&&(!acceptance||!evidence.length))throw Error('complete需要说明如何满足当前意图的验收条件，并引用本意图事实或发现');
 if(outcome==='complete'&&(next||blockers))throw Error('complete不能同时声明未完成next_step或blockers；请继续当前问题，或提交partial/blocked交接');
 if(outcome==='partial'&&!next)throw Error('partial需要明确next_step，供规划者决定续作');
 if(outcome==='blocked'&&!blockers)throw Error('blocked需要说明缺少的条件');
 if(evidence.length>32)throw Error('最多引用32条证据');
 if(outcome==='complete')await assertIntentHypothesesResolved(c,taskId,intentId);
 if(evidence.length){
  const valid=await c.query(`SELECT n.id FROM exploration_nodes n JOIN exploration_nodes owner ON owner.id=$3 AND owner.task_id=n.task_id WHERE n.task_id=$1 AND n.id=ANY($2::bigint[]) AND n.kind IN('fact','finding') AND n.assessment_state='active'
   AND ($4::boolean=false OR (EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=$3 AND e.dst_id=n.id AND e.rel='yields')
    AND (n.payload#>>ARRAY['intent_attempts',owner.id::text]=owner.attempts::text OR n.created_at>=owner.claimed_at
      OR (owner.attempts<=1 AND owner.claimed_at IS NULL AND n.created_at>=owner.created_at))
    AND (n.kind='finding' OR (n.state='confirmed' AND n.payload->>'confidence'='observed' AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>'')))))`,[taskId,evidence,intentId,outcome==='complete']);
  if(valid.rowCount!==evidence.length)throw Error(outcome==='complete'?'完成证据必须由当前意图当前attempt产生或重新确认，事实需有实际observed证据且仍有效':'证据必须是本任务仍有效的事实或发现');
 }
 if(outcome==='complete'&&(await c.query(`SELECT 1 FROM exploration_nodes f WHERE f.task_id=$1 AND f.kind='fact' AND f.assessment_state='active'
  AND ((f.payload#>>'{follow_up,state}'='dispatched' AND f.payload#>>'{follow_up,intent_id}'=$2::bigint::text)
    OR (f.payload#>>'{follow_up,state}'='pending' AND EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=$2 AND e.dst_id=f.id AND e.rel='yields'))) LIMIT 1`,[taskId,intentId])).rowCount)throw Error('当前意图仍有未解决问题；先用resolve_follow_up以实际证据回答，或提交partial明确交接');
 const result:WorkerResult={outcome:outcome as WorkerResult['outcome'],summary,acceptance,evidence_ids:evidence,next_step:next,blockers,attempt:Number(intent.attempts),submitted_at:new Date().toISOString(),stop_condition:text(intent.payload?.stop_condition,2000)};
 await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{worker_result}',$2::jsonb),updated_at=now() WHERE id=$1",[intentId,JSON.stringify(result)]);
 if(outcome!=='complete')await snapshotIntentBlockedOn(c,taskId,intentId);
 await c.query(`INSERT INTO worker_handoffs(intent_id,task_id,checkpoint) VALUES($1,$2,$3::jsonb)
  ON CONFLICT(intent_id) DO UPDATE SET checkpoint=worker_handoffs.checkpoint||EXCLUDED.checkpoint,revision=worker_handoffs.revision+1,updated_at=now()
  WHERE worker_handoffs.task_id=EXCLUDED.task_id`,[intentId,taskId,JSON.stringify({progress:summary,next_step:next,blockers,evidence_ids:evidence,result})]);
 await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'worker_result_submitted',$2)",[String(taskId),JSON.stringify({intentId,...result})]);
 return result;
}

export async function readWorkerResult(pool:Pool,taskId:number,intentId:number):Promise<WorkerResult|undefined>{
 const row=(await pool.query("SELECT attempts,payload->'worker_result' AS result FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND state='running'",[intentId,taskId])).rows[0],r=row?.result;
 if(!r||r.attempt!==Number(row.attempts)||!['complete','partial','blocked'].includes(r.outcome))return undefined;
 return r as WorkerResult;
}

/** Serialize with graph writers before taking the final evidence/question snapshot.
 * All graph mutations lock task first; taking only the intent lock would allow
 * a concurrent question to commit after this UPDATE's snapshot was established. */
export async function completeWorkerIntent(pool:Pool,taskId:number,intentId:number,result:WorkerResult):Promise<boolean>{
 if(result.outcome!=='complete'||!result.acceptance||!result.evidence_ids.length||result.next_step||result.blockers)return false;
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  const task=await c.query("SELECT id FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND deleted_at IS NULL FOR NO KEY UPDATE",[taskId]);
  if(!task.rowCount){await c.query('COMMIT');return false;}
  if(await hasUnresolvedIntentHypotheses(c,taskId,intentId)){await c.query('COMMIT');return false;}
  const changed=await c.query(`UPDATE exploration_nodes n SET state='done',completed_at=now(),updated_at=now(),
  payload=jsonb_set(n.payload,'{worker_completion}',$3::jsonb)
  FROM tasks t WHERE n.id=$1 AND n.task_id=$2 AND t.id=n.task_id AND n.state='running' AND n.assessment_state='active'
  AND t.status='running' AND NOT t.paused AND t.deleted_at IS NULL AND n.attempts=$4 AND n.payload->'worker_result'=$3::jsonb
  AND (SELECT count(DISTINCT ev.id) FROM exploration_nodes ev JOIN exploration_edges e ON e.src_id=n.id AND e.dst_id=ev.id AND e.rel='yields'
   WHERE ev.task_id=n.task_id AND ev.id=ANY($5::bigint[]) AND ev.assessment_state='active'
   AND (ev.payload#>>ARRAY['intent_attempts',n.id::text]=n.attempts::text OR ev.created_at>=n.claimed_at OR (n.attempts<=1 AND n.claimed_at IS NULL AND ev.created_at>=n.created_at)) AND (ev.kind='finding' OR
    (ev.kind='fact' AND ev.state='confirmed' AND ev.payload->>'confidence'='observed' AND (COALESCE(ev.payload->>'evidence','')<>'' OR COALESCE(ev.payload->>'detail','')<>''))))=$6
  AND NOT EXISTS(SELECT 1 FROM exploration_nodes f WHERE f.task_id=n.task_id AND f.kind='fact' AND f.assessment_state='active'
   AND ((f.payload#>>'{follow_up,state}'='dispatched' AND f.payload#>>'{follow_up,intent_id}'=n.id::text)
    OR (f.payload#>>'{follow_up,state}'='pending' AND EXISTS(SELECT 1 FROM exploration_edges q WHERE q.src_id=n.id AND q.dst_id=f.id AND q.rel='yields'))))
  RETURNING n.id`,[intentId,taskId,JSON.stringify(result),result.attempt,result.evidence_ids,result.evidence_ids.length]);
  await c.query('COMMIT');return !!changed.rowCount;
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}

export async function markWorkerIncomplete(pool:Pool,taskId:number,intentId:number,result?:WorkerResult,reason?:string,context?:{stopReason?:string;lastTool?:string;nudged?:boolean}){
 const outcome=result?.outcome==='blocked'?'blocked':'partial',why=reason??(result?.outcome==='blocked'?'worker_conditions_missing':result?'worker_partial':'worker_result_missing');
 // Keep the real stop reason instead of a generic sentence: the planner needs
 // to know whether the model crashed, stalled on a tool, or simply forgot the
 // handoff (and whether a nudge was already spent on it).
 const detail=[context?.stopReason?`stopReason=${context.stopReason}`:'',context?.lastTool?`last_tool=${context.lastTool}`:'',context?.nudged?'after_finish_nudge':''].filter(Boolean).join('; ');
 const base=result?.summary??'Worker会话已结束，但未提交当前意图的显式验收结果；需规划复审或续作';
 const message=detail?`${base}（${detail}）`:base;
 // A result-less block still owes the planner a resume pointer; an empty
 // next_step leaves nothing to act on.
 const nextStep=result?.next_step||(result?'':'核对已有检查点与已产生的观察，决定继续该方向或改用其他方法后重新派发');
 const completion={...(result??{}),outcome,summary:message,next_step:nextStep,blockers:result?.blockers??'',evidence_ids:result?.evidence_ids??[],review_required:true,...(detail?{diagnostic:detail}:{})};
 const row=await pool.query(`UPDATE exploration_nodes SET state='blocked',blocked_reason=$3,last_error=$4,claimed_by=NULL,claimed_at=NULL,completed_at=now(),updated_at=now(),
  payload=jsonb_set(payload,'{worker_completion}',$5::jsonb) WHERE id=$1 AND task_id=$2 AND state='running'
  AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=task_id AND t.status='running' AND NOT t.paused AND t.deleted_at IS NULL) RETURNING id`,[intentId,taskId,why,message,JSON.stringify(completion)]);
 if(row.rowCount)await snapshotIntentBlockedOn(pool,taskId,intentId);
 return {changed:!!row.rowCount,reason:why,message};
}
export async function markWorkerBudgetBlocked(pool:Pool,taskId:number,intentId:number,budget:BudgetExit){
 const reason=budget.reason==='timeout'?'worker_time_budget':'worker_turn_budget';
 const message=budget.reason==='timeout'?'Worker执行预算已用尽，已有结果已保留；需规划者决定续作':'Worker轮次预算已用尽，已有结果已保留；需规划者决定续作';
 const row=await pool.query(`UPDATE exploration_nodes SET state='blocked',blocked_reason=$3,last_error=$4,
  claimed_by=NULL,claimed_at=NULL,completed_at=now(),updated_at=now(),payload=jsonb_set(payload,'{worker_completion}',$5::jsonb)
  WHERE id=$1 AND task_id=$2 AND state='running'
   AND EXISTS(SELECT 1 FROM tasks t WHERE t.id=task_id AND t.status='running' AND NOT t.paused AND t.deleted_at IS NULL)
  RETURNING id`,[intentId,taskId,reason,message,JSON.stringify({outcome:'budget_limited',...budget,review_required:true})]);
 if(row.rowCount)await snapshotIntentBlockedOn(pool,taskId,intentId);
 return {changed:!!row.rowCount,reason,message};
}
