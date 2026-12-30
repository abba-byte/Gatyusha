import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {isExecutionEvidenceTool} from '../../storage/tool-receipt.ts';
import {receiptExecutionComplete} from '../assets/test-evidence.ts';
import {matchesSurfaceOrOrigin,terminalFailure} from './evidence-receipts.ts';
import {surfaceTargets} from './surface.ts';
import {settleBlockedIntentIfResolved} from './obligations.ts';

type DB=Pick<Pool,'query'>;
type Row=Record<string,any>;
export interface HypothesisContext {taskId?:number;intentId?:number;agentKey:string}
export interface HypothesisInput {
 statement:string;context_key:string;validation_plan:string;acceptance_criteria:string;rejection_criteria:string;
 basis_evidence_ids?:number[];request_quote?:string;assignment?:'current'|'queued';surface?:string;
}
export interface HypothesisResultInput {
 hypothesis_id:number;revision:number;verdict:'confirmed'|'not_reproduced'|'blocked';summary:string;
 baseline_id?:number;proof_id?:number;control_id?:number;
 /** For completed validation, 1-16 receipts from the current attempt; three
  * facts are still required as baseline/proof/control (one receipt may back several). */
 execution_ids:number[];blocker_evidence_ids?:number[];
}
export interface HypothesisRecord {
 id:number;hypothesis_id:number;fact_id:number;assigned_intent_id:number;revision:number;state:string;
 outcome:'created'|'reused';assignment_state:string;
}
export class UnresolvedHypothesesError extends Error {}
class HypothesisEvidenceError extends Error {}
const normalize=(value:unknown)=>String(value??'').normalize('NFKC').trim().replace(/\s+/g,' ');
const ids=(raw:unknown,name:string,max=32):number[]=>{
 const list=Array.isArray(raw)?raw:(raw===undefined||raw===null?[]:[raw]);
 const parsed=list.flatMap(n=>typeof n==='string'&&/^\d+$/.test(n.trim())?[Number(n.trim())]:[n]);
 if(!parsed.length||parsed.length>max||parsed.some(n=>!Number.isSafeInteger(n)||Number(n)<=0))throw new Error(`${name}需要有效的正整数编号数组`);
 return [...new Set(parsed as number[])];
};
const requiredText=(value:unknown,name:string,max:number)=>{
 const text=normalize(value);if(!text||text.length>max)throw new Error(`${name}不能为空，且最多${max}字符`);return text;
};
const phase=(row:Row,executed=false)=>row.state==='resolved'?'accepted':
 row.intent_state==='open'?'queued':row.intent_state==='running'?(executed?'executed':'running'):
 row.state==='blocked'?'blocked':
 row.intent_state==='paused'?'paused':row.assigned_intent_id?'needs_continuation':'unassigned';
const dto=(row:Row,outcome:'created'|'reused',assignmentState?:string):HypothesisRecord=>({
 id:Number(row.id),hypothesis_id:Number(row.id),fact_id:Number(row.fact_id),assigned_intent_id:Number(row.assigned_intent_id),
 revision:Number(row.revision),state:row.state,outcome,assignment_state:assignmentState??phase(row),
});
async function effectiveDTO(db:DB,row:Row,outcome:'created'|'reused'):Promise<HypothesisRecord>{
 const result=dto(row,outcome);
 if(row.state==='resolved'&&!await acceptedStillValid(db,row)){result.state='needs_revalidation';result.assignment_state='needs_revalidation';}
 return result;
}
async function liveTask(c:PoolClient,taskId:number,ctx:HypothesisContext){
 if(!Number.isSafeInteger(taskId)||taskId<=0||ctx.taskId!==undefined&&ctx.taskId!==taskId)throw new Error('假设需要明确的本任务上下文');
 const task=(await c.query("SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE",[taskId])).rows[0];
 if(!task||task.status!=='running'||task.paused||task.queued||task.archived||!task.exploration_id)throw new Error('仅能在运行中、未暂停且已初始化的任务登记或验收假设');
 return task;
}
async function inputFor(c:PoolClient,task:Row,input:HypothesisInput){
 const data={statement:requiredText(input.statement,'statement',1000),context_key:requiredText(input.context_key,'context_key',600),
  surface:input.surface?requiredText(input.surface,'surface',2000):'',validation_plan:requiredText(input.validation_plan,'validation_plan',2000),
  acceptance_criteria:requiredText(input.acceptance_criteria,'acceptance_criteria',1500),rejection_criteria:requiredText(input.rejection_criteria,'rejection_criteria',1500),
  basis_evidence_ids:input.basis_evidence_ids===undefined||(Array.isArray(input.basis_evidence_ids)&&input.basis_evidence_ids.length===0)?[]:ids(input.basis_evidence_ids,'basis_evidence_ids'),
  request_quote:input.request_quote?requiredText(input.request_quote,'request_quote',4000):'',request_reference:''};
 if(data.surface){
  const targets=surfaceTargets(data.surface);
  if(!targets.length||targets.some(target=>{
   let parsed:URL;try{parsed=new URL(target);}catch{return true;}
   return !/^https?:\/\//i.test(target)||/\s/.test(target)||!['http:','https:'].includes(parsed.protocol)||!parsed.hostname;
  }))throw new Error('surface仅接受绝对HTTP(S) URL（多个地址用分号或换行分隔）；非HTTP命题请省略surface并在context_key和验证计划中说明对象');
 }
 if(!data.basis_evidence_ids.length&&!data.request_quote)throw new Error('假设必须引用实际线索或原始用户待测命题');
 if(data.basis_evidence_ids.length){
  const valid=await c.query(`SELECT n.id FROM exploration_nodes n WHERE n.task_id=$1 AND n.id=ANY($2::bigint[])
   AND n.assessment_state='active' AND n.state='confirmed'
   AND ((n.kind='fact' AND n.payload->>'confidence'='observed' AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>''))
    OR (n.kind='finding' AND EXISTS(SELECT 1 FROM findings f WHERE f.node_id=n.id AND f.task_id=n.task_id AND btrim(f.evidence)<>'')))`,[task.id,data.basis_evidence_ids]);
  if(valid.rowCount!==data.basis_evidence_ids.length)throw new Error('假设依据须为本任务仍有效的实际观察或有证据发现，不能用推断或假设本身自证');
 }
 if(data.request_quote){
  const sources=[{reference:'task.original_request',text:task.original_request?.text},{reference:'task.goal',text:task.goal},{reference:'task.description',text:task.description}];
  const amendments=(await c.query("SELECT a.id,a.summary,a.detail FROM activity a WHERE a.exploration_id=$1 AND a.kind='user' ORDER BY a.id",[task.exploration_id])).rows;
  for(const amendment of amendments){let text=String(amendment.detail||amendment.summary||'');try{const parsed=JSON.parse(text);if(typeof parsed.text==='string')text=parsed.text;}catch{}sources.push({reference:'activity:'+amendment.id,text});}
  const source=sources.find(s=>typeof s.text==='string'&&normalize(s.text).includes(data.request_quote));
  if(!source)throw new Error('request_quote必须引用任务真实原始请求、目标或用户补充，不能引用报告或模型意图');
  data.request_reference=source.reference;
 }
 return data;
}
async function currentIntent(c:PoolClient,taskId:number,intentId:number,running:boolean){
 const row=(await c.query(`SELECT *,claimed_at::text AS claimed_at FROM exploration_nodes WHERE task_id=$1 AND id=$2 AND kind='intent'
  AND assessment_state='active' AND delete_reason IS NULL AND state=ANY($3::text[]) FOR UPDATE`,[taskId,intentId,running?['running']:['open','running']])).rows[0];
 if(!row||running&&(!row.claimed_at||Number(row.attempts)<1))throw new Error('假设必须分配给本任务有效意图；验收须在当前已认领attempt中执行');
 return row;
}
async function mirror(c:PoolClient,row:Row,eid:number){
 const payload={summary:row.statement,confidence:'inferred',hypothesis:{id:Number(row.id),revision:Number(row.revision),state:row.state},
  follow_up:{question:row.statement,next_step:row.validation_plan,state:row.state==='resolved'?'resolved':'dispatched',intent_id:Number(row.assigned_intent_id)},
  context_key:row.context_key,acceptance_criteria:row.acceptance_criteria,rejection_criteria:row.rejection_criteria};
 if(row.fact_id){
  await c.query("UPDATE exploration_nodes SET payload=payload||$2::jsonb,content_version=content_version+1,updated_at=clock_timestamp() WHERE id=$1 AND task_id=$3",[row.fact_id,JSON.stringify(payload),row.task_id]);
 }else{
  const fact=(await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload,created_at,updated_at)
   VALUES($1,$2,'fact','confirmed','hypothesis',8,$3,$4::jsonb,clock_timestamp(),clock_timestamp()) RETURNING id`,[row.task_id,eid,row.statement,JSON.stringify(payload)])).rows[0];
  row.fact_id=fact.id;await c.query('UPDATE task_hypotheses SET fact_id=$2 WHERE id=$1',[row.id,fact.id]);
 }
}
async function link(c:PoolClient,eid:number,src:number,dst:number,rel='derived_from'){
 await c.query('INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[eid,src,rel,dst]);
}
async function event(c:PoolClient,taskId:number,name:string,value:unknown){
 await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,$2,$3::jsonb)",[String(taskId),name,JSON.stringify(value)]);
 await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);
}
function queuedPayload(row:Row){return {summary:`验证假设 #${row.id}：${row.statement}`,hypothesis:row.statement,hypothesis_ids:[Number(row.id)],
 source_hypothesis_id:Number(row.id),hypothesis_revision:Number(row.revision),test_key:`hypothesis-${row.id}-r${row.revision}`,
 validation_plan:row.validation_plan,stop_condition:`成立标准：${row.acceptance_criteria}；未复现标准：${row.rejection_criteria}。必须提交实际执行回执、基线、验证及负对照证据后验收；缺少条件提交blocked。`,
 scheduling_class:'hypothesis_validation',...(row.surface?{validation_contract:{surface:row.surface,action:row.validation_plan,invariant:row.acceptance_criteria,identity_context:row.context_key}}:{})};}

/** Caller owns the live task lock and surrounding transaction. */
export async function attachIntentHypothesis(c:PoolClient,taskId:number,intentId:number,input:HypothesisInput,ctx:HypothesisContext):Promise<HypothesisRecord>{
 const task=await liveTask(c,taskId,ctx),data=await inputFor(c,task,input);
 const fingerprint=createHash('sha256').update(JSON.stringify([data.context_key,data.statement,data.surface,data.validation_plan,data.acceptance_criteria,data.rejection_criteria].map(s=>s.toLowerCase()))).digest('hex');
 const prior=(await c.query('SELECT h.*,n.state AS intent_state FROM task_hypotheses h LEFT JOIN exploration_nodes n ON n.id=h.assigned_intent_id WHERE h.task_id=$1 AND h.fingerprint=$2 FOR UPDATE OF h',[taskId,fingerprint])).rows[0];
 if(prior)return effectiveDTO(c,prior,'reused');
 const owner=await currentIntent(c,taskId,intentId,ctx.agentKey==='worker');
 if(ctx.agentKey==='worker'&&ctx.intentId!==intentId)throw new Error('Worker仅能在本意图登记当前验证假设');
 const row=(await c.query(`INSERT INTO task_hypotheses(task_id,producer_intent_id,assigned_intent_id,fingerprint,statement,context_key,surface,validation_plan,acceptance_criteria,rejection_criteria,basis_evidence_ids,request_reference,request_quote)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13) RETURNING *`,[taskId,ctx.intentId??null,intentId,fingerprint,data.statement,data.context_key,data.surface,data.validation_plan,data.acceptance_criteria,data.rejection_criteria,JSON.stringify(data.basis_evidence_ids),data.request_reference,data.request_quote])).rows[0];
 await mirror(c,row,Number(task.exploration_id));
 for(const basis of data.basis_evidence_ids)await link(c,Number(task.exploration_id),basis,Number(row.fact_id));
 if(ctx.intentId)await link(c,Number(task.exploration_id),ctx.intentId,Number(row.fact_id),'yields');
 await link(c,Number(task.exploration_id),Number(row.fact_id),intentId);
 await c.query(`UPDATE exploration_nodes SET payload=jsonb_set(payload,'{hypothesis_ids}',COALESCE(payload->'hypothesis_ids','[]'::jsonb)||to_jsonb($2::bigint)),content_version=content_version+1,updated_at=clock_timestamp() WHERE id=$1`,[intentId,row.id]);
 await event(c,taskId,'hypothesis_registered',{hypothesis_id:Number(row.id),revision:1,intent_id:intentId,fact_id:Number(row.fact_id)});
 return dto({...row,intent_state:owner.state},'created');
}


/** A recheck intent that takes over a stopped owner's question must also take
 * over its hypothesis assignment; otherwise the binding stays with the ended
 * intent and the new Worker can neither submit the hypothesis nor answer the
 * question. Bump the revision so stale attempts cannot submit against it. */
export async function adoptRecheckHypothesis(c:PoolClient,taskId:number,factId:number,intentId:number):Promise<{outcome:'transferred'|'active'|'resolved'|'none';id?:number;revision?:number}>{
 const row=(await c.query('SELECT * FROM task_hypotheses WHERE task_id=$1 AND fact_id=$2 FOR UPDATE',[taskId,factId])).rows[0];
 if(!row)return {outcome:'none'};
 if(row.state==='resolved'&&await acceptedStillValid(c,row))return {outcome:'resolved',id:Number(row.id),revision:Number(row.revision)};
 if(Number(row.assigned_intent_id)===intentId)return {outcome:'active',id:Number(row.id),revision:Number(row.revision)};
 const previous=(await c.query('SELECT state FROM exploration_nodes WHERE id=$1 AND task_id=$2',[Number(row.assigned_intent_id),taskId])).rows[0];
 if(previous&&['open','running','paused'].includes(previous.state))return {outcome:'active',id:Number(row.id),revision:Number(row.revision)};
 const updated=(await c.query("UPDATE task_hypotheses SET assigned_intent_id=$2,revision=revision+1,state='pending',verdict=NULL,summary='',result='{}'::jsonb,assigned_at=clock_timestamp(),updated_at=clock_timestamp(),resolved_at=NULL WHERE id=$1 RETURNING *",[row.id,intentId])).rows[0];
 const patch={summary:updated.statement,confidence:'inferred',hypothesis:{id:Number(updated.id),revision:Number(updated.revision),state:'pending'},context_key:updated.context_key,acceptance_criteria:updated.acceptance_criteria,rejection_criteria:updated.rejection_criteria};
 const follow={question:updated.statement,next_step:updated.validation_plan,state:'dispatched',intent_id:intentId};
 await c.query("UPDATE exploration_nodes SET payload=((payload-'hypothesis_result')||$2::jsonb)||jsonb_build_object('follow_up',COALESCE(payload->'follow_up','{}'::jsonb)||$3::jsonb),content_version=content_version+1,updated_at=clock_timestamp() WHERE id=$1 AND task_id=$4",[factId,JSON.stringify(patch),JSON.stringify(follow),taskId]);
 await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{hypothesis_ids}',COALESCE(payload->'hypothesis_ids','[]'::jsonb)||to_jsonb($2::bigint)),content_version=content_version+1,updated_at=clock_timestamp() WHERE id=$1 AND task_id=$3 AND NOT COALESCE(payload->'hypothesis_ids','[]'::jsonb) @> to_jsonb($2::bigint)",[intentId,Number(updated.id),taskId]);
 const task=(await c.query('SELECT exploration_id FROM tasks WHERE id=$1',[taskId])).rows[0];
 await link(c,Number(task.exploration_id),factId,intentId);
 await event(c,taskId,'hypothesis_reassigned',{hypothesis_id:Number(updated.id),revision:Number(updated.revision),fact_id:factId,from_intent_id:Number(row.assigned_intent_id),to_intent_id:intentId});
 return {outcome:'transferred',id:Number(updated.id),revision:Number(updated.revision)};
}

async function receipts(db:DB,row:Row,intent:Row,receiptIds?:number[],allowFailure=false):Promise<Row[]>{

 const found=(await db.query(`SELECT c.*,c.ts::text AS called_at,c.finished_at::text AS completed_at FROM tool_calls c
  WHERE c.business_kind='worker' AND c.business_id=$1 AND c.execution_ms IS NOT NULL AND c.execution_ms>=0
   AND c.finished_at IS NOT NULL AND c.ts>=GREATEST($2::timestamptz,$3::timestamptz)
   AND ($4::bigint[] IS NULL OR c.id=ANY($4::bigint[])) ORDER BY c.id`,[`task-${row.task_id}-intent-${row.assigned_intent_id}`,row.assigned_at,intent.claimed_at,receiptIds??null])).rows;
 return found.filter(r=>isExecutionEvidenceTool(String(r.tool_key))&&(allowFailure||!r.is_error)&&
  (receiptExecutionComplete(r.result,r.params)||allowFailure&&terminalFailure(r.result,r.params))&&(!row.surface||matchesSurfaceOrOrigin(r.params,String(row.surface))));
}
/** Explain every execution id that did not pass receipt admission so a worker
 * does not have to blind-probe ids after a generic rejection. */
async function diagnoseExecutionIds(db:DB,row:Row,intent:Row,requested:number[],allowFailure:boolean,accepted:Set<number>):Promise<string[]>{
 const missing=requested.filter(id=>!accepted.has(id));
 if(!missing.length)return [];
 const rows=(await db.query(`SELECT id,business_kind,business_id,tool_key,is_error,execution_ms,result,params,
   (ts < GREATEST($2::timestamptz,$3::timestamptz)) AS before_window,(finished_at IS NULL) AS unfinished
   FROM tool_calls WHERE id=ANY($1::bigint[])`,[missing,row.assigned_at,intent.claimed_at])).rows;
 const byId=new Map(rows.map(r=>[Number(r.id),r]));
 const businessId=`task-${row.task_id}-intent-${row.assigned_intent_id}`;
 return missing.map(id=>{
  const r=byId.get(id);
  if(!r)return `#${id} 不存在`;
  if(r.business_kind!=='worker'||r.business_id!==businessId)return `#${id} 不属于当前意图`;
  if(r.before_window)return `#${id} 早于当前attempt（旧回执）`;
  if(r.unfinished||r.execution_ms===null||Number(r.execution_ms)<0)return `#${id} 未完成执行或无执行耗时（后台受理/预检拒绝）`;
  if(!isExecutionEvidenceTool(String(r.tool_key)))return `#${id} 的工具 ${r.tool_key} 不是执行证据类`;
  if(r.is_error&&!allowFailure)return `#${id} 调用失败`;
  if(!(receiptExecutionComplete(r.result,r.params)||allowFailure&&terminalFailure(r.result,r.params)))return `#${id} 结果未完整返回或仅后台受理`;
  if(row.surface&&!matchesSurfaceOrOrigin(r.params,String(row.surface)))return `#${id} 请求目标不属于 surface ${row.surface} 或其同源地址`;
  return `#${id} 不满足当前验收条件`;
 });
}
async function observeReasons(c:DB,row:Row,intent:Row,evidence:number[],since:string):Promise<string[]>{
 const rows=(await c.query(`SELECT n.id,n.kind,n.state,n.assessment_state,n.created_at,
   to_char(n.created_at AT TIME ZONE 'UTC','HH24:MI:SS') AS created_hms,
   n.payload->>'confidence' AS confidence,
   COALESCE(n.payload->>'evidence','') AS evidence,
   COALESCE(n.payload->>'detail','') AS detail,
   n.payload#>>ARRAY['intent_attempts',$3::text] AS recorded_attempt,
   n.payload#>>ARRAY['intent_confirmed_at',$3::text] AS confirmed_at,
   EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=$2 AND e.dst_id=n.id AND e.rel='yields') AS yielded
   FROM exploration_nodes n WHERE n.id=ANY($1::bigint[]) AND n.task_id=$4`,
  [evidence,row.assigned_intent_id,intent.attempts,row.task_id])).rows;
 const byId=new Map(rows.map(r=>[Number(r.id),r]));
 const sinceMs=new Date(since).getTime();
 const sinceHms=new Date(since).toISOString().slice(11,19);
 const claimedMs=new Date(intent.claimed_at).getTime();
 const reasons:string[]=[];
 for(const id of evidence){
  const r=byId.get(id);
  if(!r){reasons.push(`#${id} 不存在或不属于当前任务`);continue;}
  if(r.kind!=='fact'){reasons.push(`#${id} 不是 fact（实际 kind=${r.kind}）`);continue;}
  if(r.state!=='confirmed'||r.assessment_state!=='active'){reasons.push(`#${id} 不是仍有效的 confirmed 事实（state=${r.state}，assessment_state=${r.assessment_state}）`);continue;}
  if(r.confidence!=='observed'){reasons.push(`#${id} 不是 observed 事实（confidence=${r.confidence||'空'}）`);continue;}
  if(!String(r.evidence).trim()&&!String(r.detail).trim()){reasons.push(`#${id} 缺少观察内容（evidence/detail 为空）`);continue;}
  if(!r.yielded){reasons.push(`#${id} 不是当前分配意图 #${row.assigned_intent_id} yields 取得的事实`);continue;}
  const createdMs=new Date(r.created_at).getTime();
  const confirmedMs=r.confirmed_at?new Date(r.confirmed_at).getTime():NaN;
  const currentAttempt=String(r.recorded_attempt??'')===String(intent.attempts)||createdMs>=claimedMs;
  if(!currentAttempt){reasons.push(`#${id} 不是当前 attempt=${intent.attempts} 取得的证据（attempt=${r.recorded_attempt??'空'}，claimed_at=${new Date(claimedMs).toISOString().slice(11,19)}）`);continue;}
  if(!(createdMs>=sinceMs||(Number.isFinite(confirmedMs)&&confirmedMs>=sinceMs))){
   reasons.push(`#${id} 取得时间早于引用的执行回执完成时间（事实 ${r.created_hms} < 回执 ${sinceHms}；请先执行并取得回执，再 record_fact，且提交 execution_ids 应早于事实）`);
   continue;
  }
 }
 return reasons;
}
async function observed(c:DB,row:Row,intent:Row,evidence:number[],since:string){
 const reasons=await observeReasons(c,row,intent,evidence,since);
 if(reasons.length)throw new HypothesisEvidenceError('假设验收需当前分配意图当前attempt在对应执行之后取得或宿主重确认的有效observed事实，不能用原假设、旧证据或其他意图自证；无效事实：'+reasons.join('；')+'。修正顺序：先完成 execution_ids 对应请求，再 record_fact 记录 baseline/proof/control，最后 submit_hypothesis_result。');
}

export class TaskHypotheses {
 constructor(readonly pool:Pool,private readonly notify:(taskId:number)=>void=()=>{}){}
 private wake(taskId:number){try{this.notify(taskId);}catch{console.warn('[hypotheses] task wake failed');}}
 async record(taskId:number,input:HypothesisInput,ctx:HypothesisContext):Promise<HypothesisRecord>{
  if(!['worker','planner','mainagent','business_logic','counter_planner'].includes(ctx.agentKey))throw new Error('当前岗位不能登记执行假设');
  const c=await this.pool.connect();let result:HypothesisRecord;
  try{await c.query('BEGIN');const task=await liveTask(c,taskId,ctx),data=await inputFor(c,task,input);
   if(ctx.agentKey==='worker'){if(!ctx.intentId)throw new Error('Worker登记假设缺少当前意图');await currentIntent(c,taskId,ctx.intentId,true);}
   if(input.assignment!==undefined&&!['current','queued'].includes(input.assignment))throw new Error('assignment仅支持current或queued');
   const fingerprint=createHash('sha256').update(JSON.stringify([data.context_key,data.statement,data.surface,data.validation_plan,data.acceptance_criteria,data.rejection_criteria].map(s=>s.toLowerCase()))).digest('hex');
   const prior=(await c.query('SELECT h.*,n.state AS intent_state FROM task_hypotheses h LEFT JOIN exploration_nodes n ON n.id=h.assigned_intent_id WHERE h.task_id=$1 AND h.fingerprint=$2',[taskId,fingerprint])).rows[0];
   if(prior){const previous=await effectiveDTO(c,prior,'reused');await c.query('COMMIT');return previous;}
   const inCurrent=input.assignment==='current'||ctx.agentKey==='worker'&&input.assignment!=='queued';
   let intentId:number;
   if(inCurrent){if(!ctx.intentId)throw new Error('current分配缺少当前意图');await currentIntent(c,taskId,ctx.intentId,true);intentId=ctx.intentId;}
   else{
    const intent=(await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
     VALUES($1,$2,'intent','open','hypothesis',8,$3,'{}'::jsonb) RETURNING id`,[taskId,task.exploration_id,`验证假设：${data.statement}`])).rows[0];intentId=Number(intent.id);
   }
   // Host-created queued work is distinct from the reporting Worker's identity.
   result=await attachIntentHypothesis(c,taskId,intentId,data,{...ctx,agentKey:inCurrent?'worker':'planner'});
   if(!inCurrent){const row=(await c.query('SELECT * FROM task_hypotheses WHERE id=$1',[result.id])).rows[0];await c.query('UPDATE exploration_nodes SET payload=payload||$2::jsonb WHERE id=$1',[intentId,JSON.stringify(queuedPayload(row))]);}
   await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  this.wake(taskId);return result!;
 }
 async dispatch(taskId:number,input:{hypothesis_id:number;revision:number;intent_id?:number},ctx:HypothesisContext):Promise<HypothesisRecord>{
  if(!['planner','mainagent'].includes(ctx.agentKey))throw new Error('仅任务规划者能重派未完成假设');
  const c=await this.pool.connect();let result:HypothesisRecord;
  try{await c.query('BEGIN');const task=await liveTask(c,taskId,ctx);
   const row=(await c.query('SELECT * FROM task_hypotheses WHERE task_id=$1 AND id=$2 FOR UPDATE',[taskId,input.hypothesis_id])).rows[0];
   if(!row||Number(row.revision)!==input.revision)throw new Error('假设不存在或版本已变化');
   const needsRevalidation=row.state==='resolved'&&!await acceptedStillValid(c,row);
   if(row.state==='resolved'&&!needsRevalidation)throw new Error('已验收问题不能因重复派发而重新打开；新的上下文应登记新命题');
   const previous=row.assigned_intent_id?(await c.query('SELECT state FROM exploration_nodes WHERE id=$1 AND task_id=$2',[row.assigned_intent_id,taskId])).rows[0]:null;
   if(!needsRevalidation&&previous&&['open','running','paused'].includes(previous.state)){
    if(!input.intent_id||input.intent_id===Number(row.assigned_intent_id)){await c.query('COMMIT');return dto({...row,intent_state:previous.state},'reused');}
    throw new Error('假设仍由有效意图持有，不能重复并行派发');
   }
   row.revision=Number(row.revision)+1;
   let owner:Row;
   if(input.intent_id)owner=await currentIntent(c,taskId,input.intent_id,false);
   else owner=(await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
    VALUES($1,$2,'intent','open','hypothesis',8,$3,$4::jsonb) RETURNING *`,[taskId,task.exploration_id,`继续验证假设 #${row.id}：${row.statement}`,JSON.stringify(queuedPayload(row))])).rows[0];
   Object.assign(row,(await c.query("UPDATE task_hypotheses SET assigned_intent_id=$2,revision=$3,state='pending',verdict=NULL,summary='',result='{}'::jsonb,assigned_at=clock_timestamp(),updated_at=clock_timestamp(),resolved_at=NULL WHERE id=$1 RETURNING *",[row.id,owner.id,row.revision])).rows[0]);
   await mirror(c,row,Number(task.exploration_id));await link(c,Number(task.exploration_id),Number(row.fact_id),Number(owner.id));
   await event(c,taskId,'hypothesis_dispatched',{hypothesis_id:Number(row.id),revision:Number(row.revision),intent_id:Number(owner.id)});
   result=dto({...row,intent_state:owner.state},'created');await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  this.wake(taskId);return result!;
 }
 async submit(taskId:number,input:HypothesisResultInput,ctx:HypothesisContext){
  if(ctx.agentKey!=='worker'||!ctx.intentId)throw new Error('仅当前验证Worker能提交假设结论');
  if(!Number.isSafeInteger(input.hypothesis_id)||!Number.isSafeInteger(input.revision)||input.revision<1)throw new Error('需要有效的假设编号和版本');
  const summary=requiredText(input.summary,'summary',2000),executionIds=ids(input.execution_ids,'execution_ids',16);
  if(!['confirmed','not_reproduced','blocked'].includes(input.verdict))throw new Error('假设结论仅支持confirmed、not_reproduced或blocked');
  const c=await this.pool.connect();let result:Row;
  try{await c.query('BEGIN');const task=await liveTask(c,taskId,ctx);
   const row=(await c.query('SELECT *,created_at::text AS created_at,assigned_at::text AS assigned_at FROM task_hypotheses WHERE id=$1 AND task_id=$2 FOR UPDATE',[input.hypothesis_id,taskId])).rows[0];
   if(!row||Number(row.revision)!==input.revision||Number(row.assigned_intent_id)!==ctx.intentId)throw new Error('假设版本已变化或不属于当前分配意图');
   if(row.state==='resolved')throw new Error('本版本假设已验收，不重复覆盖结论');
   const owner=await currentIntent(c,taskId,ctx.intentId,true);
   const allowFailure=input.verdict==='blocked';
   const receiptRows=await receipts(c,row,owner,executionIds,allowFailure);
   if(!executionIds.length||receiptRows.length!==executionIds.length){
    const reasons=await diagnoseExecutionIds(c,row,owner,executionIds,allowFailure,new Set(receiptRows.map(r=>Number(r.id))));
    throw new Error('必须引用本假设分配后当前attempt实际完成的执行回执，不能用预检拒绝、管理工具、后台受理、其他任务或旧attempt回执'+(reasons.length?`；无效回执：${reasons.join('；')}`:''));
   }
   const ordered=executionIds.map(id=>receiptRows.find(r=>Number(r.id)===id)!);
   let evidence:number[],roles:Record<string,number>={};
   if(input.verdict==='blocked'){
    evidence=ids(input.blocker_evidence_ids,'blocker_evidence_ids');if(!evidence.length)throw new Error('blocked需要新的实际条件证据，不能用一句无法验证关闭假设');
    await observed(c,row,owner,evidence,ordered.at(-1)!.completed_at);
   }else{
    const missingRoles=[['baseline_id',input.baseline_id],['proof_id',input.proof_id],['control_id',input.control_id]]
      .filter(([,value])=>!(Number.isSafeInteger(value)||typeof value==='string'&&/^\d+$/.test(String(value).trim()))||Number(value)<=0).map(([name])=>name);
    if(missingRoles.length)throw new Error(`confirmed/not_reproduced 必须同时提供 baseline_id、proof_id、control_id 三个正整数字段，缺少或无效：${missingRoles.join('、')}`);
    evidence=ids([input.baseline_id,input.proof_id,input.control_id],'baseline/proof/control');
    if(evidence.length!==3)throw new Error('假设验收需要三个不同的事实分别作为基线/验证/负对照（baseline_id、proof_id、control_id 不能重复或缺失）');
    // Multiple receipts from this attempt may jointly back the three facts;
    // require every fact to be obtained after at least one cited execution.
    const earliest=[...ordered].sort((a,b)=>String(a.completed_at).localeCompare(String(b.completed_at)))[0]!.completed_at;
    for(let i=0;i<3;i++)await observed(c,row,owner,[evidence[i]!],earliest);
    roles={baseline_id:Number(input.baseline_id),proof_id:Number(input.proof_id),control_id:Number(input.control_id)};
   }
   const accepted=input.verdict!=='blocked',receiptSnapshots=ordered.map(r=>({id:Number(r.id),tool:String(r.tool_key),finished_at:r.completed_at,execution_ms:Number(r.execution_ms),params_sha256:hashJson(r.params),result_sha256:hashJson(r.result)}));
   const conclusion={verdict:input.verdict,summary,revision:Number(row.revision),intent_id:ctx.intentId,attempt:Number(owner.attempts),claimed_at:owner.claimed_at,evidence_ids:evidence,evidence_roles:roles,execution_ids:executionIds,receipts:receiptSnapshots};
   Object.assign(row,(await c.query(`UPDATE task_hypotheses SET state=$2,verdict=$3,summary=$4,result=$5::jsonb,
    updated_at=clock_timestamp(),resolved_at=CASE WHEN $6 THEN clock_timestamp() ELSE NULL END WHERE id=$1 RETURNING *`,[row.id,accepted?'resolved':'blocked',input.verdict,summary,JSON.stringify(conclusion),accepted])).rows[0]);
   await mirror(c,row,Number(task.exploration_id));
   await c.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('hypothesis_result',$2::jsonb) WHERE id=$1 AND task_id=$3",[row.fact_id,JSON.stringify(conclusion),taskId]);
   await event(c,taskId,'hypothesis_result_accepted',{hypothesis_id:Number(row.id),...conclusion,state:row.state});
   if(accepted){
    const candidates=new Set<number>([Number(row.producer_intent_id)||0]);
    for(const r of (await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='blocked' AND payload->'blocked_on'->'hypothesis_ids' @> to_jsonb($2::bigint)",[taskId,Number(row.id)])).rows)candidates.add(Number(r.id));
    for(const candidate of candidates)if(candidate>0)await settleBlockedIntentIfResolved(c,taskId,candidate,`hypothesis_resolved:${row.id}`);
   }
   result={hypothesis_id:Number(row.id),revision:Number(row.revision),state:row.state,verdict:input.verdict,accepted,unresolved:!accepted,evidence_ids:evidence};
   await c.query('COMMIT');
  }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  this.wake(taskId);return result!;
 }
 async list(taskId:number,intentId?:number){const items=await hypothesisRows(this.pool,taskId,false);return {items:intentId===undefined?items:items.filter(row=>Number(row.assigned_intent_id)===intentId)};}
}

const hashJson=(value:unknown)=>createHash('sha256').update(JSON.stringify(value??null)).digest('hex');
async function acceptedStillValid(db:DB,row:Row):Promise<boolean>{
 const saved=row.result as Row;if(!saved||!saved.claimed_at||saved.revision!==Number(row.revision)||!['confirmed','not_reproduced'].includes(saved.verdict))return false;
 let receiptIds:number[],roles:number[];
 try{receiptIds=ids(saved.execution_ids,'execution_ids',16);roles=ids([saved.evidence_roles?.baseline_id,saved.evidence_roles?.proof_id,saved.evidence_roles?.control_id],'evidence_roles',3);}catch{return false;}
 try{
  if(receiptIds.length<1||receiptIds.length>16||roles.length!==3||!Array.isArray(saved.receipts)||saved.receipts.length!==receiptIds.length)return false;
  const epoch={...row,assigned_intent_id:saved.intent_id},owner={attempts:saved.attempt,claimed_at:saved.claimed_at};
  const current=await receipts(db,epoch,owner,receiptIds);
  if(current.length!==receiptIds.length)return false;
  const ordered=receiptIds.map(id=>current.find(r=>Number(r.id)===id)!);
  for(let i=0;i<receiptIds.length;i++){
   const receipt=ordered[i]!,snapshot=saved.receipts.find((r:Row)=>Number(r.id)===receiptIds[i]);
   if(!receipt||!snapshot||snapshot.params_sha256!==hashJson(receipt.params)||snapshot.result_sha256!==hashJson(receipt.result))return false;
  }
  const earliest=[...ordered].sort((a,b)=>String(a.completed_at).localeCompare(String(b.completed_at)))[0]!.completed_at;
  for(let i=0;i<3;i++)await observed(db,epoch,owner,[roles[i]!],earliest);
  return true;
 }catch(error){if(error instanceof HypothesisEvidenceError)return false;throw error;}
}
async function hypothesisRows(db:DB,taskId:number,pending:boolean):Promise<Row[]>{
 const rows=(await db.query(`SELECT h.*,h.id AS hypothesis_id,h.created_at::text AS created_at,h.assigned_at::text AS validation_started_at,
  h.assigned_at::text AS assigned_at,n.state AS intent_state,n.attempts AS intent_attempts,n.claimed_at::text AS claimed_at,
  (h.result->>'attempt')::integer AS assigned_attempt
  FROM task_hypotheses h LEFT JOIN exploration_nodes n ON n.id=h.assigned_intent_id AND n.task_id=h.task_id
  WHERE h.task_id=$1 ORDER BY h.id`,[taskId])).rows;
 for(const row of rows){
  row.last_result_execution_count=Array.isArray(row.result?.execution_ids)?row.result.execution_ids.length:0;
  if(row.state==='resolved'&&!await acceptedStillValid(db,row)){row.canonical_state='resolved';row.state='needs_revalidation';row.assignment_state='needs_revalidation';row.execution_count=0;row.current_attempt_execution_count=0;continue;}
  const actual=row.intent_state==='running'?await receipts(db,row,{claimed_at:row.claimed_at}):[];
  row.assignment_state=phase(row,actual.length>0);
  row.current_attempt_execution_count=actual.length;
  const currentResult=Number(row.assigned_attempt)===Number(row.intent_attempts)&&Number(row.result?.revision)===Number(row.revision);
  row.execution_count=row.state==='resolved'?row.last_result_execution_count:Math.max(actual.length,currentResult?row.last_result_execution_count:0);
 }
 return pending?rows.filter(row=>row.state!=='resolved'):rows;
}
export async function pendingHypotheses(db:DB,taskId:number):Promise<Row[]>{return hypothesisRows(db,taskId,true);}
export async function hasUnresolvedIntentHypotheses(db:DB,taskId:number,intentId:number):Promise<boolean>{
 return (await pendingHypotheses(db,taskId)).some(row=>Number(row.assigned_intent_id)===intentId||Number(row.producer_intent_id)===intentId);
}
export async function assertIntentHypothesesResolved(db:DB,taskId:number,intentId:number):Promise<void>{
 if(await hasUnresolvedIntentHypotheses(db,taskId,intentId))throw new UnresolvedHypothesesError('当前意图产生或接手的假设尚未完成实际验证验收；入队、认领和口头总结不算完成，请继续验证或提交partial/blocked交接');
}
