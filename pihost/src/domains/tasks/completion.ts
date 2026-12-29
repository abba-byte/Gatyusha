import {capabilityCompletionReady} from './completion-wait.ts';
import {saveTaskReport} from './report.ts';
import {unfinishedIntents,pendingFollowUps,confirmedCompletionReview} from './completion-review.ts';
import type {Pool,PoolClient} from 'pg';

/** Only explicit human follow-ups reopen an achieved graph. Never revive a terminal task implicitly. */
export async function reopenExploration(pool:Pool,taskId:number):Promise<void>{
 await pool.query('UPDATE tasks SET discovery_finish_request=NULL WHERE id=$1',[taskId]);
 await pool.query('DELETE FROM task_completion_wait WHERE task_id=$1',[taskId]);
 await pool.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);
 await pool.query('DELETE FROM android_task_state WHERE task_id=$1',[taskId]);
 await pool.query("UPDATE task_poc_state SET settlement_deadline_at=NULL,settlement_outcome='',completion_requested=false WHERE task_id=$1",[taskId]);
 await pool.query("UPDATE task_fingerprint_state SET settlement_deadline_at=NULL,settlement_outcome='',completion_requested=false WHERE task_id=$1",[taskId]);
 await pool.query(`UPDATE explorations e SET status='open',updated_at=now() FROM tasks t
   WHERE t.id=$1 AND t.exploration_id=e.id AND t.deleted_at IS NULL
   AND t.status IN('created','running') AND e.status IN('achieved','exhausted')`,[taskId]);
}

/** Called under the task row lock. Goal proof alone cannot replace final acceptance. */
export async function finishAchievedTask(c:PoolClient,taskId:number):Promise<boolean>{
 const task=(await c.query('SELECT execution_mode,status,paused,queued FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
 if(!task||task.execution_mode==='continuous'||task.status!=='running'||task.paused||task.queued)return false;
 const goals=(await c.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE state<>'met')::int AS remaining FROM exploration_nodes WHERE task_id=$1 AND kind='goal'",[taskId])).rows[0];
 if(!goals||!Number(goals.total)||Number(goals.remaining)>0)return false;
 if((await unfinishedIntents(c,taskId)).length||(await pendingFollowUps(c,taskId)).length)return false;
 const review=await confirmedCompletionReview(c,taskId);
 if(!review||review.outcome!=='achieved')return false;
 if((await c.query("SELECT 1 FROM finding_verifications WHERE task_id=$1 AND state IN('pending','running') LIMIT 1",[taskId])).rowCount)return false;
 if(!await capabilityCompletionReady(c,taskId))return false;
 await normalizeFindingsForClosure(c,taskId,'任务目标达成');
 await saveTaskReport(c,taskId,'final','任务目标达成');
 const changed=await c.query(`UPDATE tasks SET status='done',paused=FALSE,queued=FALSE,queued_at=NULL,
   completed_at=COALESCE(completed_at,now()),updated_at=now()
   WHERE id=$1 AND deleted_at IS NULL AND status='running' AND NOT paused AND NOT queued RETURNING id`,[taskId]);
 if(!changed.rowCount)return false;
 await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);
 await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'task_done',$2)",[String(taskId),JSON.stringify({reason:'goals_achieved',review})]);
 return true;
}
/** Terminalize finding verification/report state before a final report snapshot.
 * A closed task must not keep process states such as running/pending, stale
 * verification-running gaps, or open report-gap questions. */
export async function normalizeFindingsForClosure(c:PoolClient,taskId:number,reason:string):Promise<void>{
 await c.query(`UPDATE findings SET verification_status='needs_evidence',updated_at=now()
  WHERE task_id=$1 AND verification_status IN('pending','running')`,[taskId]);
 const gapRows=(await c.query(`SELECT id,payload#>>'{report_gap,finding_id}' AS finding_id,
   payload#>>'{follow_up,question}' AS question,assessment_state,payload#>>'{follow_up,state}' AS follow_state
  FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND payload#>>'{report_gap,finding_id}' IS NOT NULL`,[taskId])).rows;
 const normalize=(value:unknown)=>String(value??'').normalize('NFKC').trim().replace(/\s+/g,' ');
 const resolved=new Map<number,Set<string>>();
 for(const gap of gapRows){
  if(gap.assessment_state==='active'&&['pending','dispatched'].includes(String(gap.follow_state)))continue;
  const id=Number(gap.finding_id),set=resolved.get(id)??new Set<string>();set.add(normalize(gap.question));resolved.set(id,set);
 }
 await c.query(`UPDATE exploration_nodes SET assessment_state='superseded',
  payload=jsonb_set(jsonb_set(payload,'{follow_up,state}','"superseded"'::jsonb),'{follow_up,reason}',$2::jsonb),
  content_version=content_version+1,updated_at=now()
  WHERE task_id=$1 AND kind='fact' AND assessment_state='active'
   AND payload#>>'{report_gap,finding_id}' IS NOT NULL AND payload#>>'{follow_up,state}' IN('pending','dispatched')`,
  [taskId,JSON.stringify(reason)]);
 const rows=(await c.query(`SELECT id,report_status,report_quality,verification_status FROM findings WHERE task_id=$1 ORDER BY id`,[taskId])).rows;
 for(const row of rows){
  let status=String(row.report_status??'basic');
  if(['pending','running','awaiting_verification'].includes(status))status='needs_evidence';
  const quality=row.report_quality&&typeof row.report_quality==='object'?{...row.report_quality}:{};
  if(Array.isArray(quality.gaps)){
   const resolvedQuestions=resolved.get(Number(row.id))??new Set<string>();
   quality.gaps=quality.gaps.filter((gap:unknown)=>{
    if(typeof gap!=='string')return false;
    if(resolvedQuestions.has(normalize(gap)))return false;
    if(String(row.verification_status)==='verified'&&(/verification:\d+:(?:pending|running)/i.test(gap)||/(独立复核|独立验证)[^。\n]*(running|pending|待复核|复核中|尚无复核结论)/i.test(gap)))return false;
    return true;
   });
   if(!quality.gaps.length)delete quality.gaps;
  }
  if(String(row.verification_status)==='verified'){
   const gate=quality.publication_gate&&typeof quality.publication_gate==='object'?{...quality.publication_gate}:{};
   gate.independently_verified=true;
   gate.unresolved_core_gaps=Array.isArray(quality.gaps)&&quality.gaps.length>0;
   quality.publication_gate=gate;
  }
  quality.task_closed=true;quality.closure_reason=reason;
  await c.query('UPDATE findings SET report_status=$2,report_quality=$3::jsonb,updated_at=now() WHERE id=$1',[row.id,status,JSON.stringify(quality)]);
 }
}

/** Generic host auto-close: once every goal node is met, stop remaining work and finalize immediately. */
export async function autoFinishAchievedTask(pool:Pool,taskId:number):Promise<boolean>{
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  const task=(await c.query('SELECT id,status,paused,execution_mode,exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[taskId])).rows[0];
  if(!task||task.status!=='running'||task.paused||task.execution_mode==='continuous'){await c.query('ROLLBACK');return false;}
  const goals=(await c.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE state<>'met')::int AS remaining FROM exploration_nodes WHERE task_id=$1 AND kind='goal'",[taskId])).rows[0];
  if(!Number(goals?.total)||Number(goals?.remaining)>0){await c.query('ROLLBACK');return false;}
  const reason='所有目标已达成，宿主自动收尾';
  const stopReason='目标已达成，宿主自动收口';
  const active=(await c.query("SELECT id,attempts FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running','paused')",[taskId])).rows;
  for(const intent of active){
   const disposition={action:'abandon',reason:stopReason,state:'stopped',attempts:intent.attempts};
   await c.query("UPDATE exploration_nodes SET state='stopped',blocked_reason=$2,completed_at=now(),content_version=content_version+1,updated_at=now(),payload=payload||jsonb_build_object('completion_disposition',$3::jsonb) WHERE id=$1",[intent.id,stopReason,JSON.stringify(disposition)]);
  }
  await c.query("UPDATE finding_verifications SET state='superseded',finished_at=COALESCE(finished_at,now()) WHERE task_id=$1 AND state IN('pending','running')",[taskId]);
  await c.query("UPDATE finding_report_jobs SET state='superseded',finished_at=COALESCE(finished_at,now()),updated_at=now() WHERE finding_id IN(SELECT id FROM findings WHERE task_id=$1) AND state IN('pending','running','awaiting_verification','needs_evidence')",[taskId]);
  await normalizeFindingsForClosure(c,taskId,reason);
  await c.query("UPDATE explorations SET status='achieved',updated_at=now() WHERE id=$1",[task.exploration_id]);
  const done=await c.query("UPDATE tasks SET status='done',paused=FALSE,queued=FALSE,queued_at=NULL,stopped_reason=$2,completed_at=COALESCE(completed_at,now()),updated_at=now() WHERE id=$1 AND status='running' RETURNING id",[taskId,reason]);
  if(!done.rowCount){await c.query('ROLLBACK');return false;}
  await saveTaskReport(c,taskId,'final',reason);
  await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);
  await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'task_done',$2::jsonb)",[String(taskId),JSON.stringify({reason:'goals_achieved'})]);
  await c.query('COMMIT');
  return true;
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}
export async function completeAchievedTask(pool:Pool,taskId:number):Promise<boolean>{
 const c=await pool.connect();
 try{await c.query('BEGIN');const t=(await c.query('SELECT exploration_id,execution_mode FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR UPDATE',[taskId])).rows[0];if(!t)throw new Error('task not found');
  if(t.execution_mode==='continuous'){await c.query('COMMIT');return false;}
  const goals=(await c.query("SELECT count(*)::int AS total,count(*) FILTER(WHERE state<>'met')::int AS remaining FROM exploration_nodes WHERE task_id=$1 AND kind='goal'",[taskId])).rows[0];
  const eligible=Number(goals?.total)>0&&Number(goals?.remaining)===0;
  // A premature goal_met must not manufacture a pending-completion signal that
  // changes the next planner wake into a knowledge-cleanup-only wait.
  const completed=eligible&&await finishAchievedTask(c,taskId),pending=eligible&&!completed;
  await c.query('UPDATE task_fingerprint_state SET completion_requested=$2 WHERE task_id=$1',[taskId,pending]);
  await c.query('UPDATE task_poc_state SET completion_requested=$2 WHERE task_id=$1',[taskId,pending]);
  if(completed)await c.query("UPDATE explorations SET status='achieved',updated_at=now() WHERE id=$1",[t.exploration_id]);await c.query('COMMIT');return completed;
 }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
