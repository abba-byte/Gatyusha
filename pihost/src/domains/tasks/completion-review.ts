import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {pendingFindingValidations} from '../findings/report-validation.ts';
import {reconcileFindingVerifications} from '../findings/verification-evidence.ts';
import {pendingHypotheses} from './hypotheses.ts';
import {verifyTaskCertificates} from '../reasoning/store.ts';
import {deliveryContract,submissionEvidence,findingRegistrationGap,type DeliveryContract,type FindingRegistrationGap} from './delivery.ts';

type DB=Pick<Pool,'query'>;
type Row=Record<string,any>;
export type CompletionOutcome='achieved'|'coverage_complete'|'conditions_missing'|'goal_not_achieved';
export interface CompletionDisposition {intent_id:number;action:'abandon';reason:string}
export interface CompletionGoalReview {
 goal_id:number;request_quote:string;acceptance:string;evidence_ids:number[];unresolved_items:string[];
}
export interface CompletionValidationDisposition {finding_id:number;evidence_version:number;reason:string;evidence_ids:number[]}
export interface CompletionHypothesisDisposition {hypothesis_id:number;revision:number;reason:string;evidence_ids:number[]}
export interface CompletionConfirmation {token:string;reason:string;evidence_ids:number[];goal_reviews:CompletionGoalReview[];dispositions?:CompletionDisposition[];validation_dispositions?:CompletionValidationDisposition[];hypothesis_dispositions?:CompletionHypothesisDisposition[]}
export interface CompletionReviewContext {
 required:boolean;token?:string;revision?:string;status?:'pending'|'confirmed';
 goals:Row[];unfinished_intents:Row[];pending_follow_ups:Row[];pending_finding_validations:Row[];pending_hypotheses:Row[];pending_proof_obligations:Row[];pending_claim_challenges:Row[];request_sources:Row[];
 delivery?:{contract:DeliveryContract;submitted:boolean;evidence_ids:number[];attempts:number;detail:string};
 finding_registration_gap?:FindingRegistrationGap;
}

/** A disposition applies to one version of one attempt, never to future work. */
export const unfinishedIntentSQL=`(
 n.state IN('blocked','exhausted','stopped') OR
 (n.state='done' AND (n.payload#>>'{worker_result,outcome}' IN('partial','blocked')
   OR n.payload#>>'{worker_completion,outcome}' IN('partial','budget_limited','incomplete')))
) AND NOT COALESCE((n.payload#>>'{completion_disposition,action}'='abandon'
 AND n.payload#>>'{completion_disposition,state}'=n.state
 AND n.payload#>>'{completion_disposition,attempts}'=n.attempts::text
 AND n.payload#>>'{completion_disposition,content_version}'=n.content_version::text),false)`;

export async function unfinishedIntents(db:DB,taskId:number):Promise<Row[]>{
 return (await db.query(`SELECT n.id,n.state,n.attempts,n.content_version,n.title AS summary,n.blocked_reason,n.last_error,
   n.payload->'worker_result' AS worker_result,n.payload->'worker_completion' AS worker_completion,
   h.checkpoint
   FROM exploration_nodes n LEFT JOIN worker_handoffs h ON h.intent_id=n.id AND h.task_id=n.task_id
   WHERE n.task_id=$1 AND n.kind='intent' AND ${unfinishedIntentSQL} ORDER BY n.id`,[taskId])).rows;
}

/** Dispatch assigns ownership; a question remains work until evidenced resolution. */
export async function pendingFollowUps(db:DB,taskId:number):Promise<Row[]>{
 return (await db.query(`SELECT id AS fact_id,payload->>'summary' AS summary,payload->'report_gap' AS report_gap,payload->'hypothesis' AS hypothesis,
  payload#>>'{follow_up,question}' AS question,payload#>>'{follow_up,next_step}' AS next_step,
  payload#>>'{follow_up,state}' AS state,payload#>>'{follow_up,intent_id}' AS intent_id
  FROM exploration_nodes n WHERE task_id=$1 AND kind='fact' AND assessment_state='active'
   AND payload#>>'{follow_up,state}' IN('pending','dispatched')
   AND (NOT payload ? 'report_gap' OR EXISTS(SELECT 1 FROM findings f WHERE f.task_id=n.task_id
    AND f.id::text=n.payload#>>'{report_gap,finding_id}' AND f.evidence_version::text=n.payload#>>'{report_gap,evidence_version}'
    AND COALESCE(f.status,'') NOT IN('false_positive','duplicate'))) ORDER BY id`,[taskId])).rows;
}

export function completionOutcome(goals:Row[]):CompletionOutcome{
 if(goals.some(g=>g.state!=='met'&&g.resolution?.outcome==='blocked'))return 'conditions_missing';
 if(goals.some(g=>g.state!=='met'&&g.objective_type!=='coverage'))return 'goal_not_achieved';
 return goals.every(g=>g.state==='met')?'achieved':'coverage_complete';
}

/** Include decision inputs, excluding usage, heartbeats and the review itself. */
export async function completionRevision(db:DB,taskId:number):Promise<string>{
 return 'goal-review-v4:'+String((await db.query(`SELECT md5(
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,kind,state,assessment_state,attempts,content_version,payload) ORDER BY id)::text
   FROM exploration_nodes WHERE task_id=$1 OR task_id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(e.exploration_id,e.src_id,e.rel,e.dst_id) ORDER BY e.exploration_id,e.src_id,e.rel,e.dst_id)::text
   FROM exploration_edges e JOIN tasks owner ON owner.exploration_id=e.exploration_id
   WHERE owner.id=$1 OR owner.id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(c) ORDER BY c.id)::text FROM task_constraints c WHERE c.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.id)::text FROM task_scope s WHERE s.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,sender,recipient,recipient_intent_id,body,reply_to) ORDER BY id)::text FROM team_messages WHERE task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(a.id,a.summary,a.detail) ORDER BY a.id)::text FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=$1 AND a.kind='user'),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(capability) ORDER BY capability.id)::text FROM task_capabilities capability WHERE capability.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(assertion) ORDER BY assertion.id)::text FROM task_assertions assertion WHERE assertion.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(conflict) ORDER BY conflict.id)::text FROM task_conflicts conflict WHERE conflict.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(evidence) ORDER BY evidence.id)::text FROM asset_test_evidence evidence WHERE evidence.task_id=$1 OR evidence.task_id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(intent_id,revision,checkpoint) ORDER BY intent_id)::text FROM worker_handoffs WHERE task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,node_id,status,evidence_version,verification_status,report_status) ORDER BY id)::text FROM findings WHERE task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(v.id,v.finding_id,v.evidence_version,v.state,v.proof_ids,v.evidence_roles,v.evidence_receipts,v.summary) ORDER BY v.id)::text FROM finding_verifications v WHERE v.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(j.id,j.finding_id,j.evidence_version,j.state) ORDER BY j.id)::text FROM finding_report_jobs j JOIN findings f ON f.id=j.finding_id AND f.evidence_version=j.evidence_version WHERE f.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(to_jsonb(h) ORDER BY h.id)::text FROM task_hypotheses h WHERE h.task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_build_array(goal,description,original_request,execution_mode,policy_revision,llm_chain_revision,active_llm_profile_id)::text FROM tasks WHERE id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,revision) ORDER BY id)::text FROM task_traffic_endpoints WHERE task_id=$1),'[]') ||
  COALESCE((SELECT revision::text FROM task_fingerprint_state WHERE task_id=$1),'0') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,goal_key,state,certificate_digest) ORDER BY id)::text FROM reasoning_obligations WHERE task_id=$1),'[]') ||
  COALESCE((SELECT jsonb_agg(jsonb_build_array(id,claim_key,state) ORDER BY id)::text FROM reasoning_challenges WHERE task_id=$1),'[]') ||
  COALESCE((SELECT max(id)::text FROM tool_calls WHERE business_kind='worker' AND business_id LIKE 'task-'||$1::text||'-intent-%' AND tool_key IN('http_request','Bash') AND (upper(COALESCE(params->>'method','GET'))='POST' OR params->>'command' ILIKE '%curl%')),'0') ||
  COALESCE((SELECT revision::text FROM task_poc_state WHERE task_id=$1),'0')) AS revision`,[taskId])).rows[0]?.revision??'');
}

async function snapshot(db:DB,taskId:number):Promise<CompletionReviewContext>{
 const task=(await db.query('SELECT status,paused,queued,execution_mode,original_request,goal,description,web_targets,target_aliases FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
 const goals=(await db.query(`SELECT n.id,n.state,n.payload->>'text' AS text,n.payload->>'objective_type' AS objective_type,n.payload->'resolution' AS resolution,
  COALESCE((SELECT jsonb_agg(e.src_id ORDER BY e.src_id) FROM exploration_edges e WHERE e.dst_id=n.id AND e.rel=CASE WHEN n.state='met' THEN 'proves' ELSE 'resolves' END),'[]'::jsonb) AS evidence_ids
  FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind='goal' ORDER BY n.id`,[taskId])).rows;
 const requestSources:Row[]=[];
 if(typeof task?.original_request?.text==='string'&&task.original_request.text.trim())requestSources.push({reference:'task.original_request',kind:task.original_request.kind??'legacy',text:task.original_request.text});
 else if(task)requestSources.push({reference:'task.goal',kind:'legacy',text:[task.goal,task.description].filter(Boolean).join('\n\n')});
 const amendments=(await db.query("SELECT a.id,a.summary,a.detail FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=$1 AND a.kind='user' ORDER BY a.id",[taskId])).rows;
 for(const row of amendments){
  let text=typeof row.detail==='string'&&row.detail.trim()?row.detail:String(row.summary??'');
  try{const parsed=JSON.parse(text);if(typeof parsed?.text==='string')text=parsed.text;}catch{/* Legacy user activities contain plain text. */}
  if(text.trim())requestSources.push({reference:'activity:'+row.id,kind:'user',text});
 }
 const unfinished=await unfinishedIntents(db,taskId),followUps=await pendingFollowUps(db,taskId),validations=await pendingFindingValidations(db,taskId),hypotheses=await pendingHypotheses(db,taskId);
 const proofObligations=(await db.query("SELECT id,goal_key,reason,state FROM reasoning_obligations WHERE task_id=$1 AND state='open' ORDER BY id",[taskId])).rows;
 const claimChallenges=(await db.query("SELECT id,claim_key,reason,state FROM reasoning_challenges WHERE task_id=$1 AND state='open' ORDER BY id",[taskId])).rows;
 const active=(await db.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running','paused') LIMIT 1",[taskId])).rowCount;
 const closed=goals.length>0&&goals.every(g=>g.state==='met'||['tested_negative','blocked'].includes(g.resolution?.outcome));
 const required=!!task&&task.status==='running'&&!task.paused&&!task.queued&&task.execution_mode!=='continuous'&&!active&&closed;
 const contract=deliveryContract(task??{});
 const delivery=contract.required?{contract,...await submissionEvidence(db,taskId,contract)}:undefined;
 const gap=delivery?await findingRegistrationGap(db,taskId,delivery.evidence_ids):null;
 return {required,goals,unfinished_intents:unfinished,pending_follow_ups:followUps,pending_finding_validations:validations,pending_hypotheses:hypotheses,pending_proof_obligations:proofObligations,pending_claim_challenges:claimChallenges,request_sources:requestSources,...(delivery?{delivery}:{}),...(gap?{finding_registration_gap:gap}:{})};
}

/** Only the host supplies this challenge as a planning-round input. No tool refreshes it. */
export async function getCompletionReview(pool:Pool,taskId:number):Promise<CompletionReviewContext>{
 await verifyTaskCertificates(pool,taskId);
 const c=await pool.connect();
 try{
  await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ');
  await c.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);
  const current=await snapshot(c,taskId);
  if(!current.required){await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);await c.query('COMMIT');return current;}
  const revision=await completionRevision(c,taskId);
  const row=(await c.query(`INSERT INTO task_completion_reviews(task_id,token,revision,snapshot)
   VALUES($1,$2,$3,$4) ON CONFLICT(task_id) DO UPDATE SET
    token=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.token ELSE EXCLUDED.token END,
    status=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.status ELSE 'pending' END,
    confirmation=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.confirmation ELSE NULL END,
    confirmed_at=CASE WHEN task_completion_reviews.revision=EXCLUDED.revision THEN task_completion_reviews.confirmed_at ELSE NULL END,
    revision=EXCLUDED.revision,snapshot=EXCLUDED.snapshot,updated_at=now()
   RETURNING token,status`,[taskId,randomUUID(),revision,JSON.stringify(current)])).rows[0];
  await c.query('COMMIT');return {...current,token:row.token,revision,status:row.status};
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}

/** A blocked disposition preserves unanswered questions and can authorize suspension only. */
async function validateBlockedFindings(db:DB,taskId:number,pending:Row[],raw:unknown):Promise<CompletionValidationDisposition[]>{
 if(!Array.isArray(raw)||raw.length!==pending.length||new Set(raw.map(d=>d?.finding_id)).size!==raw.length)
  throw new Error('条件不足暂停必须逐项提交当前发现的validation_dispositions，不能省略未复核发现或核心报告缺口');
 const result:CompletionValidationDisposition[]=[];
 for(const item of raw){
  if(!item||!Number.isSafeInteger(item.finding_id)||!Number.isSafeInteger(item.evidence_version)||item.evidence_version<0||
   typeof item.reason!=='string'||item.reason.trim().length<10||item.reason.length>2000||!Array.isArray(item.evidence_ids)||
   !item.evidence_ids.length||item.evidence_ids.length>100||item.evidence_ids.some((id:unknown)=>!Number.isSafeInteger(id)||Number(id)<=0))
   throw new Error('validation_dispositions需要当前发现编号、证据版本、具体缺失条件与实际观察事实证据');
  const finding=pending.find(row=>Number(row.finding_id)===item.finding_id&&Number(row.evidence_version)===item.evidence_version);
  if(!finding)throw new Error('validation_dispositions已过期或不属于本任务当前待验证发现');
  if(['pending','running'].includes(finding.verification_state))throw new Error('独立复核仍待执行或运行中，不能按条件不足跳过可执行验证');
  if(['pending','running'].includes(finding.report_job_state))throw new Error('报告质检仍待执行或运行中，不能跳过其可能交回的核心证据缺口');
  const evidence=[...new Set<number>(item.evidence_ids)];
  const observed=await db.query(`SELECT n.id FROM exploration_nodes n WHERE n.task_id=$1 AND n.id=ANY($2::bigint[])
   AND n.kind='fact' AND n.state='confirmed' AND n.assessment_state='active' AND n.payload->>'confidence'='observed'
   AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>'')
   AND n.created_at>=$3::timestamptz
   AND NOT EXISTS(SELECT 1 FROM exploration_edges source JOIN exploration_edges proof ON proof.src_id=source.src_id AND proof.rel='yields'
    WHERE source.dst_id=$4 AND source.rel='yields' AND proof.dst_id=n.id)`,
  [taskId,evidence,finding.validation_started_at,finding.finding_node_id]);
  if(observed.rowCount!==evidence.length)throw new Error('受阻验证处置需本任务新取得的有效observed事实说明缺失条件，不能用原发现或原执行者证据自证');
  result.push({finding_id:item.finding_id,evidence_version:item.evidence_version,reason:item.reason.trim(),evidence_ids:evidence});
 }
 return result;
}

/** An accepted blocker authorizes suspension only; the hypothesis remains unanswered. */
async function validateBlockedHypotheses(db:DB,taskId:number,pending:Row[],raw:unknown):Promise<CompletionHypothesisDisposition[]>{
 if(!Array.isArray(raw)||raw.length!==pending.length||new Set(raw.map(d=>d?.hypothesis_id)).size!==raw.length)
  throw new Error('条件不足暂停必须逐项提交hypothesis_dispositions，不能省略尚未验收的执行假设');
 const result:CompletionHypothesisDisposition[]=[];
 for(const item of raw){
  if(!item||!Number.isSafeInteger(item.hypothesis_id)||item.hypothesis_id<=0||!Number.isSafeInteger(item.revision)||item.revision<1||
   typeof item.reason!=='string'||item.reason.trim().length<10||item.reason.length>2000||!Array.isArray(item.evidence_ids)||
   !item.evidence_ids.length||item.evidence_ids.length>100||item.evidence_ids.some((id:unknown)=>!Number.isSafeInteger(id)||Number(id)<=0))
   throw new Error('hypothesis_dispositions需要假设编号、当前revision、具体缺失条件及实际观察证据');
  const hypothesis=pending.find(row=>Number(row.id)===item.hypothesis_id&&Number(row.revision)===item.revision);
  if(!hypothesis)throw new Error('hypothesis_dispositions已过期或不属于本任务当前待验收假设');
  if(hypothesis.state!=='blocked')throw new Error('假设尚未提交有据受阻结果，不能跳过待派发或待执行验证');
  const owner=(await db.query("SELECT id,state,attempts FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[hypothesis.assigned_intent_id,taskId])).rows[0];
  if(!owner||['open','running','paused'].includes(owner.state))throw new Error('假设验证仍待执行或运行中，不能用条件不足跳过验证');
  if(Number(hypothesis.assigned_attempt)!==Number(owner.attempts))throw new Error('假设受阻结果不属于当前验证attempt，不能使用旧轮次的阻塞说明');
  const evidence=[...new Set<number>(item.evidence_ids)];
  const acceptedBlockers=new Set((Array.isArray(hypothesis.result?.evidence_ids)?hypothesis.result.evidence_ids:[]).map(Number));
  if(evidence.some(id=>!acceptedBlockers.has(id)))throw new Error('受阻处置必须引用当前验证受阻结果已核验的条件证据，不能换成无关观察');
  const observed=await db.query(`SELECT n.id FROM exploration_nodes n JOIN exploration_nodes owner ON owner.id=$4 AND owner.task_id=n.task_id
   WHERE n.task_id=$1 AND n.id=ANY($2::bigint[]) AND n.kind='fact' AND n.state='confirmed' AND n.assessment_state='active'
    AND n.payload->>'confidence'='observed' AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>'')
    AND EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=owner.id AND e.dst_id=n.id AND e.rel='yields')
    AND (n.payload#>>ARRAY['intent_attempts',owner.id::text]=owner.attempts::text OR n.created_at>=owner.claimed_at)
    AND (n.created_at>=$3::timestamptz OR (n.payload#>>ARRAY['intent_confirmed_at',owner.id::text])::timestamptz>=$3::timestamptz)`,
  [taskId,evidence,hypothesis.validation_started_at??hypothesis.created_at,hypothesis.assigned_intent_id]);
  if(observed.rowCount!==evidence.length)throw new Error('假设受阻处置需当前验证attempt新取得或重新确认的observed事实，不能用旧材料、推断或假设本身代替');
  result.push({hypothesis_id:item.hypothesis_id,revision:item.revision,reason:item.reason.trim(),evidence_ids:evidence});
 }
 return result;
}

function unhandledFollowUps(followUps:Row[],blocked:CompletionValidationDisposition[],hypotheses:Row[]=[],blockedHypotheses:CompletionHypothesisDisposition[]=[]):Row[]{
 return followUps.filter(row=>{
  if(row.report_gap&&blocked.some(disposition=>disposition.finding_id===Number(row.report_gap.finding_id)&&disposition.evidence_version===Number(row.report_gap.evidence_version)))return false;
  // Trust the canonical hypothesis -> fact binding, never a payload-forged ID.
  if(blockedHypotheses.some(disposition=>hypotheses.some(h=>Number(h.id)===disposition.hypothesis_id&&Number(h.revision)===disposition.revision&&Number(h.fact_id)===Number(row.fact_id))))return false;
  return true;
 });
}

/** Reject a stale challenge even if the caller acquired new evidence in this round. */
export async function confirmCompletionReview(pool:Pool,taskId:number,input:CompletionConfirmation):Promise<{accepted:true;outcome:CompletionOutcome}>{
 const reason=typeof input.reason==='string'?input.reason.trim():'';
 const evidence=Array.isArray(input.evidence_ids)?[...new Set(input.evidence_ids)]:[];
 const dispositions=input.dispositions??[];
 const goalReviews=input.goal_reviews;
 if(!/^[0-9a-f-]{36}$/i.test(input.token??'')||reason.length<10||reason.length>4000||!evidence.length||evidence.length>100||evidence.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('结案复审需要本轮 token、明确理由和有效证据 ID');
 if(!Array.isArray(dispositions)||dispositions.length>1000||dispositions.some(d=>!d||!Number.isSafeInteger(d.intent_id)||d.intent_id<=0||d.action!=='abandon'||typeof d.reason!=='string'||d.reason.trim().length<5||d.reason.length>1000)||new Set(dispositions.map(d=>d.intent_id)).size!==dispositions.length)throw new Error('未完成意图必须逐项明确处置，不得重复或省略理由');
 const c=await pool.connect();
 try{
  await c.query('BEGIN');
  const task=(await c.query("SELECT id FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND execution_mode<>'continuous' AND deleted_at IS NULL FOR UPDATE",[taskId])).rows[0];
  if(!task)throw new Error('任务不在普通执行状态，不能确认结案');
  // Reconcile before comparing the token revision so a lost evidence chain invalidates the challenge.
  await reconcileFindingVerifications(c,taskId);
  await verifyTaskCertificates(c,taskId);
  const review=(await c.query('SELECT * FROM task_completion_reviews WHERE task_id=$1 FOR UPDATE',[taskId])).rows[0];
  const revision=await completionRevision(c,taskId);
  if(!review||review.token!==input.token||review.revision!==revision)throw new Error('结案复审已过期或证据已变化；必须在下一轮读取最新态势后重新判断');
  if(review.status==='confirmed'){await c.query('COMMIT');return {accepted:true,outcome:review.confirmation.outcome};}
  const current=await snapshot(c,taskId);
  if(!current.required)throw new Error('仍有可执行工作或未收口目标，不能确认结案');
  if(current.pending_proof_obligations.length)throw new Error('仍有未关闭的证明义务（#'+current.pending_proof_obligations.map((row:Row)=>row.id).join(',#')+'），不能确认结案；补齐证据后用certify_convergence颁发证书，或明确说明条件不足');
  if(current.pending_claim_challenges.length)throw new Error('仍有未处理的类型化主张异议（#'+current.pending_claim_challenges.map((row:Row)=>row.id).join(',#')+'），不能确认结案；先由独立证伪意图处置并resolve_challenge');
  if(current.delivery?.contract.required&&!current.delivery.submitted)throw new Error(`任务要求向 ${current.delivery.contract.submit_url??current.delivery.contract.path} 提交交付物，但尚无成功提交回执（${current.delivery.detail}）；请用 POST + application/json 提交并核对 success 响应后再结案，不能以未提交或 0 分状态结案`);
  if(current.finding_registration_gap)throw new Error(`${current.finding_registration_gap.detail}；向外部接口或记分板提交成功不替代平台发现登记，请先用 report_finding 登记已复现漏洞（含 evidence、intent_id、受影响 asset_ids）后再结案`);
  let outcome=completionOutcome(current.goals);
  let validationDispositions:CompletionValidationDisposition[]=[];
  let hypothesisDispositions:CompletionHypothesisDisposition[]=[];
  if(current.pending_finding_validations.length){
   if(outcome!=='conditions_missing'&&!input.validation_dispositions?.length)throw new Error('仍有发现未通过当前证据版本的独立复核或存在核心报告缺口，不能充分结案；请继续验证或有据说明条件不足');
   validationDispositions=await validateBlockedFindings(c,taskId,current.pending_finding_validations,input.validation_dispositions);
   // Goal proof can predate independent validation. Preserve that history but
   // suspend the task when the current validation frontier is evidenced blocked.
   outcome='conditions_missing';
  }else if(input.validation_dispositions?.length)throw new Error('没有对应的待验证发现，不能提交validation_dispositions');
  if(current.pending_hypotheses.length){
   if(!input.hypothesis_dispositions?.length)throw new Error('仍有执行假设尚未实际验证并验收，不能充分结案；具备条件应继续执行，确实受阻需逐项提交hypothesis_dispositions');
   hypothesisDispositions=await validateBlockedHypotheses(c,taskId,current.pending_hypotheses,input.hypothesis_dispositions);
   outcome='conditions_missing';
  }else if(input.hypothesis_dispositions?.length)throw new Error('没有对应的未验收假设，不能提交hypothesis_dispositions');
  if(unhandledFollowUps(current.pending_follow_ups,validationDispositions,current.pending_hypotheses,hypothesisDispositions).length)throw new Error('仍有待跟进问题未解决；派发接手不等于回答，请先调用resolve_follow_up提交实际证据，不得在结案复审中忽略');
  const pending=new Map(current.unfinished_intents.map(n=>[Number(n.id),n]));
  if(dispositions.length!==pending.size||dispositions.some(d=>!pending.has(d.intent_id)))throw new Error('尚有未完成意图未被复审；请继续工作，或逐项说明放弃理由');
  if(!Array.isArray(goalReviews)||goalReviews.length!==current.goals.length||new Set(goalReviews.map(g=>g?.goal_id)).size!==goalReviews.length||goalReviews.some(g=>!g||!Number.isSafeInteger(g.goal_id)||!current.goals.some(goal=>Number(goal.id)===g.goal_id)||typeof g.request_quote!=='string'||!g.request_quote.trim()||g.request_quote.length>10000||typeof g.acceptance!=='string'||g.acceptance.trim().length<10||g.acceptance.length>4000||!Array.isArray(g.evidence_ids)||!g.evidence_ids.length||g.evidence_ids.length>100||g.evidence_ids.some(id=>!Number.isSafeInteger(id)||id<=0)||!Array.isArray(g.unresolved_items)||g.unresolved_items.length))throw new Error('结案复审必须逐项目标提交goal_reviews：原始请求引用、验收说明、证据及空的unresolved_items；存在未解决事项时应继续工作');
  const normalize=(text:string)=>text.normalize('NFKC').trim().replace(/\s+/g,' ');
  const reviewedGoals=goalReviews.map(g=>{
   const source=current.request_sources.find(s=>normalize(s.text).includes(normalize(g.request_quote)));
   if(!source)throw new Error('逐目标request_quote必须引用任务原始请求或本任务真实用户补充，不能引用模型改写');
   const goal=current.goals.find(goal=>Number(goal.id)===g.goal_id)!;
   if(!g.evidence_ids.some(id=>(goal.evidence_ids??[]).some((linked:unknown)=>Number(linked)===id)))throw new Error('逐目标验收必须引用已通过proves/resolves关联该目标的证据');
   return {...g,request_quote:g.request_quote.trim(),request_reference:source.reference,acceptance:g.acceptance.trim(),evidence_ids:[...new Set(g.evidence_ids)]};
  });
  const allEvidence=[...new Set([...evidence,...reviewedGoals.flatMap(g=>g.evidence_ids),...validationDispositions.flatMap(d=>d.evidence_ids),...hypothesisDispositions.flatMap(d=>d.evidence_ids)])];
  const found=await c.query(`SELECT id FROM exploration_nodes WHERE (task_id=$1 OR task_id IN(SELECT source_task_id FROM task_relations WHERE task_id=$1)) AND id=ANY($2::bigint[])
   AND assessment_state='active' AND state='confirmed' AND (kind='finding' OR (kind='fact' AND payload->>'confidence'='observed'
    AND (COALESCE(payload->>'evidence','')<>'' OR COALESCE(payload->>'detail','')<>'')))`,[taskId,allEvidence]);
  if(found.rowCount!==allEvidence.length)throw new Error('结案依据必须是当前任务或直接关联任务仍有效、有实际证据的observed事实或确认发现');
  for(const d of dispositions){
   const node=pending.get(d.intent_id)!;
   const disposition={action:'abandon',reason:d.reason.trim(),state:node.state,attempts:Number(node.attempts),content_version:Number(node.content_version)+1,review_token:review.token};
   await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{completion_disposition}',$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1",[d.intent_id,JSON.stringify(disposition)]);
  }
  const confirmation={reason,evidence_ids:evidence,goal_reviews:reviewedGoals,dispositions,validation_dispositions:validationDispositions,hypothesis_dispositions:hypothesisDispositions,outcome};
  await c.query("UPDATE task_completion_reviews SET status='confirmed',revision=$2,confirmation=$3,confirmed_at=now(),updated_at=now() WHERE task_id=$1",[taskId,await completionRevision(c,taskId),JSON.stringify(confirmation)]);
  await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'completion_review_confirmed',$2)",[String(taskId),JSON.stringify({...confirmation,token:review.token})]);
  await c.query('COMMIT');return {accepted:true,outcome};
 }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
}

/** Caller holds the task row lock; a confirmed review can be consumed only once. */
export async function confirmedCompletionReview(c:PoolClient,taskId:number):Promise<Row|null>{
 // Downgrading a non-converged confirmation changes the revision, so reconcile before validating it.
 await reconcileFindingVerifications(c,taskId);
 const review=(await c.query("SELECT * FROM task_completion_reviews WHERE task_id=$1 AND status='confirmed'",[taskId])).rows[0];
 if(!review||review.revision!==await completionRevision(c,taskId)||(await unfinishedIntents(c,taskId)).length)return null;
 const validations=await pendingFindingValidations(c,taskId);
 const hypotheses=await pendingHypotheses(c,taskId);
 let blocked:CompletionValidationDisposition[]=[];
 let blockedHypotheses:CompletionHypothesisDisposition[]=[];
 if(validations.length){
  if(review.confirmation?.outcome!=='conditions_missing')return null;
  try{blocked=await validateBlockedFindings(c,taskId,validations,review.confirmation.validation_dispositions);}catch{return null;}
 }
 if(hypotheses.length){
  if(review.confirmation?.outcome!=='conditions_missing')return null;
  try{blockedHypotheses=await validateBlockedHypotheses(c,taskId,hypotheses,review.confirmation.hypothesis_dispositions);}catch{return null;}
 }
 if(unhandledFollowUps(await pendingFollowUps(c,taskId),blocked,hypotheses,blockedHypotheses).length)return null;
 return review.confirmation;
}
