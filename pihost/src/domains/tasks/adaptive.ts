import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {registerTool,type ToolContext} from '../tools/gate.ts';
import {requireVerificationEvidence} from '../findings/verification-evidence.ts';
import {submitWorkerResult} from './worker-completion.ts';
import {deliveryContract,ensureSubmissionIntent} from './delivery.ts';
export const ADAPTIVE_TOOLS=['orchestration_state','publish_capability','invalidate_capability','record_assertion','resolve_conflict','correct_fact','verification_context','submit_finding_verification','finish_intent'];
const digest=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex');
const ids=(v:unknown)=>[...new Set((Array.isArray(v)?v:[]).map(Number))].filter(n=>Number.isSafeInteger(n)&&n>0);
export function normalizeSessionRef(intentId:number,raw:unknown):string{
 const original=String(raw??'').trim();
 if(!original)return '';
 const looksSecret=/[\r\n;]/.test(original)||/^[A-Za-z_][A-Za-z0-9_.-]*\s*=/.test(original)||/(?:cookie|token|bearer|authorization)\s*[:=]/i.test(original);
 if(looksSecret)throw Error('session_ref 不能传 Cookie/token 正文；请传当前意图内会话文件路径，例如 i'+intentId+'/evidence/sessions/user.cookie.txt');
 const ref=original.replace(/^\.\//,'');
 if(ref.includes('..')||ref.includes('\\')||ref.startsWith('/'))throw Error('session_ref只能引用当前意图内的相对产物路径，例如 i'+intentId+'/evidence/sessions/user.cookie.txt，不传Cookie/token正文');
 const prefix='i'+intentId+'/';
 if(ref.startsWith(prefix))return ref;
 if(/^i\d+\//.test(ref))throw Error('session_ref 必须位于当前意图目录 '+prefix+' 下，不能引用其他意图：'+ref);
 if(!/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/.test(ref)||ref.includes('=')||/\s/.test(ref))throw Error('session_ref 格式无效：请传当前意图内相对产物路径（例如 '+prefix+'evidence/sessions/user.cookie.txt），不传Cookie/token正文');
 return prefix+ref;
}
export class AdaptiveOrchestration{
 constructor(readonly pool:Pool,private notify:(taskId:number)=>void=()=>{},private finish:(ctx:ToolContext)=>Promise<void>=async()=>{}){}
 async transact<T>(ctx:ToolContext,write:(c:PoolClient,t:any)=>Promise<T>):Promise<T>{
  if(!ctx.taskId)throw Error('需要当前任务上下文');
  const c=await this.pool.connect();try{await c.query('BEGIN');
   const task=(await c.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE',[ctx.taskId])).rows[0];
   if(!task||task.status!=='running'||task.paused||task.queued)throw Error('任务已暂停或结束');
   if(!ctx.intentId||!(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running' AND assessment_state='active'",[ctx.intentId,ctx.taskId])).rowCount)throw Error('需要本任务运行中的独立意图');
   const result=await write(c,task);await c.query('COMMIT');this.notify(ctx.taskId);return result;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
 async observed(c:PoolClient,taskId:number,id:number,intentId?:number){
  const row=(await c.query("SELECT * FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='fact' AND state='confirmed' AND assessment_state='active' AND payload->>'confidence'='observed'",[id,taskId])).rows[0];
  if(!row)throw Error('证据必须是本任务仍有效的observed事实');
  if(intentId&&!(await c.query("SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='yields'",[intentId,id])).rowCount)throw Error('证据必须由当前复核意图独立取得');
  return row;
 }
 async event(c:PoolClient,taskId:number,type:string,payload:unknown){await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,$2,$3)",[String(taskId),type,JSON.stringify(payload)]);}
 async intent(c:PoolClient,t:any,summary:string,payload:Record<string,unknown>,parent:number,priority=9){
  const id=Number((await c.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload) VALUES($1,$2,'intent','open','adaptive',$3,$4,$5) RETURNING id",[t.id,t.exploration_id,priority,summary.slice(0,240),JSON.stringify({summary,...payload})])).rows[0].id);
  await c.query("INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES($1,$2,'derived_from',$3) ON CONFLICT DO NOTHING",[t.exploration_id,parent,id]);
  await this.event(c,Number(t.id),'exploration_node_created',{id,kind:'intent',state:'open'});return id;
 }
 async publish(ctx:ToolContext,p:Record<string,unknown>){
  return this.transact(ctx,(c,t)=>this.publishTx(c,t,ctx,p));
 }
 async publishTx(c:PoolClient,t:any,ctx:ToolContext,p:Record<string,unknown>){
   await this.observed(c,Number(t.id),Number(p.evidence_id),ctx.intentId);
   const url=new URL(String(p.scope_url));if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)throw Error('scope_url需不含凭据、查询和片段的HTTP(S)应用入口');
   const principal=String(p.principal??'').trim(),kind=String(p.kind),roles=(Array.isArray(p.roles)?p.roles:[]).map(String).sort(),tenants=(Array.isArray(p.tenants)?p.tenants:[]).map(String).sort();
   if(!['identity','role','tenant','decryption','endpoint'].includes(kind)||!String(p.description??'').trim())throw Error('需要能力类型及已验证说明');
   const scope=url.href,ref=normalizeSessionRef(Number(ctx.intentId),p.session_ref);
   const key=digest([scope,principal,roles,tenants]),existing=(await c.query('SELECT * FROM task_capabilities WHERE task_id=$1 AND kind=$2 AND context_key=$3 FOR UPDATE',[t.id,kind,key])).rows[0];
   if(existing&&existing.state==='active')return {capability_id:Number(existing.id),followup_intent_id:Number(existing.followup_intent_id),created:false};
   const row=(await c.query("INSERT INTO task_capabilities(task_id,kind,context_key,scope_url,principal,description,evidence_id,source_intent_id,session_ref) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(task_id,kind,context_key) DO UPDATE SET state='active',revision=task_capabilities.revision+1,description=EXCLUDED.description,evidence_id=EXCLUDED.evidence_id,source_intent_id=EXCLUDED.source_intent_id,session_ref=EXCLUDED.session_ref,updated_at=now() RETURNING *",[t.id,kind,key,scope,principal,String(p.description),p.evidence_id,ctx.intentId,ref])).rows[0];
   const summary='关键能力已验证，优先展开增量业务面：'+scope+'；主体 '+(principal||'见事实')+'。读取能力 #'+row.id+' 和证据 #'+p.evidence_id+'，先复用同任务会话并核对身份/受保护资源；再重新读取登录后菜单、JS/接口目录、角色、租户、业务对象与状态转换，仅验证相对匿名阶段新增的可达面。将业务模型/接口差异分批写回，按真实对象派发后续线索。不重复报告身份发现，不把正常管理员权限当越权。认证失效则记录新observed事实并invalidate_capability交接，不反复猜密。';
   const next=await this.intent(c,t,summary,{capability_id:Number(row.id),capability_revision:Number(row.revision),scheduling_class:'unlock',test_key:'capability-'+row.id+'-'+row.revision,roles,tenants,stop_condition:'核对会话、完成登录后增量测绘，并对至少一个新增业务操作作基线与对照；或证据化标记能力已失效/条件不足'},Number(p.evidence_id));
   await c.query('INSERT INTO intent_dependencies(task_id,intent_id,capability_id,capability_revision) VALUES($1,$2,$3,$4)',[t.id,next,row.id,row.revision]);
   await c.query('UPDATE task_capabilities SET followup_intent_id=$2 WHERE id=$1',[row.id,next]);
   await this.event(c,Number(t.id),'capability_ready',{capability_id:Number(row.id),kind,scope_url:scope,followup_intent_id:next});
   return {capability_id:Number(row.id),followup_intent_id:next,created:true};
 }

 async invalidate(ctx:ToolContext,p:Record<string,unknown>){
  return this.transact(ctx,async(c,t)=>{
   await this.observed(c,Number(t.id),Number(p.evidence_id),ctx.intentId);
   if(!String(p.reason??'').trim())throw Error('需要失效原因');
   const cap=(await c.query("UPDATE task_capabilities SET state='stale',updated_at=now() WHERE id=$1 AND task_id=$2 AND state='active' RETURNING id,revision",[p.capability_id,t.id])).rows[0];
   if(!cap)throw Error('能力不属于本任务或已失效');
   await c.query("UPDATE exploration_nodes n SET state='blocked',blocked_reason='capability_stale',assessment_state='requires_review',updated_at=now() WHERE n.state IN('open','paused') AND EXISTS(SELECT 1 FROM intent_dependencies d WHERE d.intent_id=n.id AND d.capability_id=$1)",[cap.id]);
   await this.event(c,Number(t.id),'capability_invalidated',{capability_id:Number(cap.id),revision:cap.revision,evidence_id:p.evidence_id,reason:String(p.reason)});
   return {invalidated:true,note:'保留原始证据；依赖能力的排队方向已阻止，重新验证后需按新版本重新派单。'};
  });
 }
 async assertion(ctx:ToolContext,p:Record<string,unknown>){
  return this.transact(ctx,async(c,t)=>{
   await this.observed(c,Number(t.id),Number(p.fact_id),ctx.intentId);
   const context=String(p.context_key??''),subject=String(p.subject??''),predicate=String(p.predicate??'');
   if(!context.trim()||!subject.trim()||!predicate.trim()||p.value===undefined)throw Error('断言需要明确相同应用/主体/环境状态上下文、对象、属性和值');
   const others=(await c.query('SELECT a.* FROM task_assertions a JOIN exploration_nodes n ON n.id=a.fact_id WHERE a.task_id=$1 AND a.context_key=$2 AND a.subject=$3 AND a.predicate=$4 AND n.assessment_state=\'active\' AND a.value<>$5::jsonb ORDER BY a.id DESC LIMIT 8',[t.id,context,subject,predicate,JSON.stringify(p.value)])).rows;
   await c.query('INSERT INTO task_assertions(task_id,context_key,subject,predicate,value,fact_id,intent_id) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',[t.id,context,subject,predicate,JSON.stringify(p.value),p.fact_id,ctx.intentId]);
   const conflicts:number[]=[];
   for(const other of others){
    const pair=[Number(other.fact_id),Number(p.fact_id)].sort((a,b)=>a-b);if(pair[0]===pair[1])continue;
    const conflict=(await c.query('INSERT INTO task_conflicts(task_id,fact_a,fact_b) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING id',[t.id,...pair])).rows[0];if(!conflict)continue;
    const next=await this.intent(c,t,'独立校准冲突 #'+conflict.id+'：相同上下文的事实 #'+pair[0]+' 与 #'+pair[1]+' 对 '+subject+' / '+predicate+' 不一致。读取原始证据，检查是否身份、时间或环境改变；最小化对照验证，不扩大授权。用新observed事实和correct_fact修订错误结论；若两个结论在不同上下文均成立，记录区别，不能强行合并。',{conflict_id:Number(conflict.id),scheduling_class:'calibration',source_fact_ids:pair,test_key:'conflict-'+conflict.id},Number(p.fact_id),9);
    await c.query('UPDATE task_conflicts SET review_intent_id=$2 WHERE id=$1',[conflict.id,next]);await this.event(c,Number(t.id),'calibration_conflict',{conflict_id:Number(conflict.id),fact_ids:pair,intent_id:next});conflicts.push(Number(conflict.id));
   }
   return {recorded:true,conflict_ids:conflicts};
  });
 }
 async resolveConflict(ctx:ToolContext,p:Record<string,unknown>){
  return this.transact(ctx,async(c,t)=>{
   await this.observed(c,Number(t.id),Number(p.evidence_id),ctx.intentId);
   const row=(await c.query("SELECT * FROM task_conflicts WHERE id=$1 AND task_id=$2 AND review_intent_id=$3 AND state='pending' FOR UPDATE",[p.conflict_id,t.id,ctx.intentId])).rows[0];
   if(!row||!['different_context','inconclusive'].includes(String(p.outcome))||!String(p.reason??'').trim())throw Error('需当前独立校准作业、新证据与明确解释');
   await c.query("UPDATE task_conflicts SET state=$2,resolution_evidence_id=$3,resolution_note=$4 WHERE id=$1",[row.id,p.outcome==='different_context'?'resolved':'needs_evidence',p.evidence_id,String(p.reason)]);
   await this.event(c,Number(t.id),'calibration_resolved',{conflict_id:Number(row.id),outcome:p.outcome,evidence_id:p.evidence_id});
   return {saved:true,outcome:p.outcome,note:'未自动推翻原始事实；后续按新的上下文使用证据。'};
  });
 }
 async checkpoint(taskId:number,revision:string){
  const c=await this.pool.connect();try{await c.query('BEGIN');
   const t=(await c.query("SELECT * FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND deleted_at IS NULL FOR NO KEY UPDATE",[taskId])).rows[0];if(!t){await c.query('ROLLBACK');return null;}
   const key=digest(revision);
   const existing=(await c.query("SELECT r.review_intent_id FROM task_calibration_reviews r JOIN exploration_nodes n ON n.id=r.review_intent_id WHERE r.task_id=$1 AND n.assessment_state='active' AND (r.revision=$2 OR n.state IN('open','running')) ORDER BY r.id DESC LIMIT 1",[taskId,key])).rows[0];if(existing){await c.query('COMMIT');return existing.review_intent_id;}
   const source=(await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND assessment_state='active' ORDER BY id DESC LIMIT 1",[taskId])).rows[0];if(!source){await c.query('ROLLBACK');return null;}
   const next=await this.intent(c,t,'定期执行校准：先orchestration_state与graph_overview，核对当前目标、约束、可用身份/业务模型、已消耗失败方向及待复核发现。抽查会影响下一步派单的关键事实与原始工具证据，避免将code当密码、锁定当穷尽、正常权限当越权或匿名阴性当后台覆盖。发现矛盾时record_assertion；取得独立新证据后correct_fact；无需纠正时明确记录核对范围与阴性结论后finish_intent，不制造新方向。',{scheduling_class:'review',test_key:'calibration-checkpoint-'+key},Number(source.id),6);
   await c.query('INSERT INTO task_calibration_reviews(task_id,revision,review_intent_id) VALUES($1,$2,$3)',[taskId,key,next]);
   await this.event(c,taskId,'calibration_checkpoint',{review_intent_id:next});await c.query('COMMIT');this.notify(taskId);return next;
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
 async correct(ctx:ToolContext,p:Record<string,unknown>){
  return this.transact(ctx,async(c,t)=>{
   const evidence=await this.observed(c,Number(t.id),Number(p.evidence_id),ctx.intentId);
   const old=(await c.query("SELECT * FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='fact' FOR UPDATE",[p.fact_id,t.id])).rows[0];
   if(!old||old.assessment_state!=='active'||Number(old.id)===Number(evidence.id)||!String(p.reason??'').trim())throw Error('需旧事实、新独立证据与纠正原因');
   if((await c.query("SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='yields'",[ctx.intentId,old.id])).rowCount)throw Error('纠错需由不同意图独立验证，不能自我确认');
   const affected=(await c.query("WITH RECURSIVE descendants(id) AS (SELECT dst_id FROM exploration_edges WHERE exploration_id=$1 AND src_id=$2 AND rel IN('derived_from','proves','resolves') UNION SELECT e.dst_id FROM exploration_edges e JOIN descendants d ON d.id=e.src_id WHERE e.exploration_id=$1 AND e.rel IN('derived_from','yields','proves','resolves')) SELECT n.id FROM descendants d JOIN exploration_nodes n ON n.id=d.id WHERE n.task_id=$3 AND n.id<>$4 AND n.id<>$5",[t.exploration_id,old.id,t.id,evidence.id,ctx.intentId])).rows.map(n=>Number(n.id));
   await c.query('INSERT INTO fact_revisions(task_id,fact_id,evidence_id,old_payload,reason,review_intent_id,affected_ids) VALUES($1,$2,$3,$4,$5,$6,$7)',[t.id,old.id,evidence.id,JSON.stringify(old.payload),String(p.reason),ctx.intentId,JSON.stringify(affected)]);
   await c.query("UPDATE exploration_nodes SET assessment_state='superseded',content_version=content_version+1,updated_at=now() WHERE id=$1",[old.id]);
   if(affected.length)await c.query("UPDATE exploration_nodes SET assessment_state=CASE WHEN kind='intent' AND assessment_state='superseded' THEN 'superseded' ELSE 'requires_review' END,state=CASE WHEN kind='intent' AND state IN('open','paused') THEN 'blocked' ELSE state END,blocked_reason=CASE WHEN kind='intent' THEN 'evidence_superseded' ELSE blocked_reason END,content_version=content_version+1,updated_at=now() WHERE id=ANY($1::bigint[]) AND id<>$2",[affected,ctx.intentId]);
   // Any active intent derived from a now-invalid basis is permanently unclaimable; settle it explicitly
   // and release its calibration mapping so the next checkpoint can create a fresh review intent.
   const stale= (await c.query(`SELECT n.id FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind='intent'
     AND COALESCE(n.assessment_state,'active')='active' AND n.id<>$2
     AND EXISTS(SELECT 1 FROM exploration_edges e JOIN exploration_nodes basis ON basis.id=e.src_id
       WHERE e.dst_id=n.id AND e.rel='derived_from' AND basis.kind IN('fact','finding')
         AND COALESCE(basis.assessment_state,'active')<>'active')`,[t.id,ctx.intentId])).rows.map(n=>Number(n.id));
   if(stale.length){
    await c.query("UPDATE exploration_nodes SET assessment_state=CASE WHEN assessment_state='superseded' THEN 'superseded' ELSE 'requires_review' END,state=CASE WHEN state IN('open','paused') THEN 'blocked' ELSE state END,blocked_reason=CASE WHEN kind='intent' THEN 'evidence_superseded' ELSE blocked_reason END,content_version=content_version+1,updated_at=now() WHERE id=ANY($1::bigint[])",[stale]);
    await c.query('DELETE FROM task_calibration_reviews WHERE task_id=$1 AND review_intent_id=ANY($2::bigint[])',[t.id,stale]);
    const allAffected=[...new Set([...affected,...stale])];
    await c.query('UPDATE fact_revisions SET affected_ids=$4::jsonb WHERE task_id=$1 AND fact_id=$2 AND evidence_id=$3',[t.id,p.fact_id,p.evidence_id,JSON.stringify(allAffected)]);
   }
   if(affected.length)await c.query("UPDATE exploration_nodes SET state='open',assessment_state='active',payload=payload-'resolution',updated_at=now() WHERE id=ANY($1::bigint[]) AND kind='goal'",[affected]);
   if(affected.length)await c.query("UPDATE findings SET verification_status='needs_evidence' WHERE task_id=$1 AND node_id=ANY($2::bigint[])",[t.id,affected]);
   await c.query("UPDATE task_capabilities SET state='stale',updated_at=now() WHERE task_id=$1 AND evidence_id=$2",[t.id,old.id]);
   await c.query("UPDATE task_conflicts SET state='resolved',resolution_evidence_id=$2 WHERE task_id=$1 AND (fact_a=$3 OR fact_b=$3) AND review_intent_id=$4",[t.id,evidence.id,old.id,ctx.intentId]);
   const review=await this.intent(c,t,'事实已修订，重新核对受影响业务方向：旧事实 #'+old.id+' 被新事实 #'+evidence.id+' 替代。原因：'+String(p.reason)+'。读取fact_revisions与orchestration_state，复核依赖该结论的方向；只重开条件已重新满足的检查，保留原始阴性/漏洞记录，不直接推翻未复核的发现。',{scheduling_class:'calibration',corrected_fact_id:Number(old.id),replacement_evidence_id:Number(evidence.id),affected_ids:affected,test_key:'fact-correction-'+old.id+'-'+evidence.id},Number(evidence.id),9);
   await this.event(c,Number(t.id),'fact_corrected',{fact_id:Number(old.id),evidence_id:Number(evidence.id),affected_ids:affected,review_intent_id:review});
   return {corrected:true,affected_ids:affected,review_intent_id:review};
  });
 }
 async state(taskId:number){
  return {summary:(await this.pool.query("SELECT (SELECT count(*)::int FROM task_capabilities WHERE task_id=$1 AND state='active') active_capabilities,(SELECT count(*)::int FROM task_capabilities WHERE task_id=$1) total_capabilities,(SELECT count(*)::int FROM task_conflicts WHERE task_id=$1 AND state='pending') pending_conflicts,(SELECT count(*)::int FROM fact_revisions WHERE task_id=$1) corrections,(SELECT count(*)::int FROM findings WHERE task_id=$1 AND verification_status='verified') verified_findings,(SELECT count(*)::int FROM findings WHERE task_id=$1 AND verification_status<>'not_reviewed') review_findings",[taskId])).rows[0],capabilities:(await this.pool.query('SELECT * FROM task_capabilities WHERE task_id=$1 ORDER BY id DESC LIMIT 60',[taskId])).rows,
   dependencies:(await this.pool.query('SELECT d.* FROM intent_dependencies d JOIN exploration_nodes n ON n.id=d.intent_id WHERE n.task_id=$1',[taskId])).rows,
   conflicts:(await this.pool.query('SELECT * FROM task_conflicts WHERE task_id=$1 ORDER BY id DESC LIMIT 40',[taskId])).rows,
   corrections:(await this.pool.query('SELECT id,fact_id,evidence_id,reason,affected_ids,created_at FROM fact_revisions WHERE task_id=$1 ORDER BY id DESC LIMIT 30',[taskId])).rows,
   requires_review:(await this.pool.query("SELECT id,kind,state,title,assessment_state FROM exploration_nodes WHERE task_id=$1 AND assessment_state<>'active' ORDER BY id DESC LIMIT 60",[taskId])).rows,
   verifications:(await this.pool.query('SELECT v.id,v.finding_id,v.review_intent_id,v.state,v.summary FROM finding_verifications v JOIN findings f ON f.id=v.finding_id AND f.evidence_version=v.evidence_version WHERE v.task_id=$1 ORDER BY v.id DESC LIMIT 50',[taskId])).rows};
 }
 async verificationContext(ctx:ToolContext){
  return this.transact(ctx,async(c,t)=>{
   const row=(await c.query("SELECT v.*,to_jsonb(f) finding FROM finding_verifications v JOIN findings f ON f.id=v.finding_id WHERE v.task_id=$1 AND v.review_intent_id=$2 AND v.state IN('pending','running','needs_evidence') AND v.evidence_version=f.evidence_version FOR UPDATE OF v",[t.id,ctx.intentId])).rows[0];
   if(!row||Number(row.source_intent_id)===ctx.intentId)throw Error('需要独立且当前有效的复核作业');
   await c.query("UPDATE finding_verifications SET state='running',finished_at=NULL WHERE id=$1",[row.id]);
   await c.query("UPDATE findings SET verification_status='running' WHERE id=$1 AND evidence_version=$2",[row.finding_id,row.evidence_version]);
   return {...row,instructions:'本会话独立验证；新证据用record_fact，verified分别提供baseline_id/proof_id/control_id，并实际完成基线、证明、负对照三次执行：可在execution_ids按baseline、proof、control顺序提供对应tool_call_id（省略时按事实取得时间自动匹配当前attempt完成的三条执行回执）。每条事实须在其对应执行回执完成后取得；不能用原发现证据自证。无法安全验证用needs_evidence；not_reproduced不等于已修复。'};
  });
 }
 async submitVerification(ctx:ToolContext,p:Record<string,unknown>){
  return this.transact(ctx,async(c,t)=>{
   const row=(await c.query("SELECT v.*,f.evidence_version current_version,n.attempts::int AS review_attempts,n.claimed_at::text AS review_claimed_at FROM finding_verifications v JOIN findings f ON f.id=v.finding_id JOIN exploration_nodes n ON n.id=v.review_intent_id AND n.task_id=v.task_id WHERE v.task_id=$1 AND v.review_intent_id=$2 AND v.state IN('pending','running','needs_evidence') FOR UPDATE OF v",[t.id,ctx.intentId])).rows[0];
   if(!row||Number(row.evidence_version)!==Number(row.current_version)||Number(row.source_intent_id)===ctx.intentId)throw Error('复核已结束、证据已变化或复核会话不独立');
   const roles={baseline_id:Number(p.baseline_id)||null,proof_id:Number(p.proof_id)||null,control_id:Number(p.control_id)||null};
   const proof=ids([...(Array.isArray(p.proof_ids)?p.proof_ids:[]),...Object.values(roles)]),verdict=String(p.verdict),summary=String(p.summary??'').trim();
   if(!['verified','not_reproduced','needs_evidence'].includes(verdict)||!summary)throw Error('需复核结论与摘要');
   if(verdict==='verified'&&(ids(Object.values(roles)).length!==3))throw Error('verified需baseline_id、proof_id、control_id三个独立事实引用');
   if(verdict==='not_reproduced'&&proof.length<2)throw Error('未复现需至少基线及对照；缺前置应为needs_evidence');
   for(const id of proof){const fact=await this.observed(c,Number(t.id),id,ctx.intentId);if(new Date(fact.created_at)<new Date(row.created_at))throw Error('需本次复核新取得的证据');}
   let receipts:Record<string,unknown>[]=[];
   if(verdict==='verified')receipts=await requireVerificationEvidence(c,{taskId:Number(t.id),verification:row,intent:{id:ctx.intentId!,attempts:Number(row.review_attempts),claimed_at:row.review_claimed_at},roles,executionIds:p.execution_ids??undefined});
   await c.query('UPDATE finding_verifications SET state=$2,summary=$3,proof_ids=$4,evidence_roles=$5,evidence_receipts=$6::jsonb,finished_at=now() WHERE id=$1',[row.id,verdict,summary,JSON.stringify(proof),JSON.stringify(roles),JSON.stringify(receipts)]);
   await c.query('UPDATE findings SET verification_status=$2 WHERE id=$1',[row.finding_id,verdict]);
   await this.event(c,Number(t.id),'finding_verification_completed',{finding_id:Number(row.finding_id),verdict,review_intent_id:ctx.intentId,proof_ids:proof,evidence_receipt_ids:receipts.map(receipt=>Number(receipt.id))});
   // A verified finding unlocks the task's delivery/submission requirement:
   // create or promote the submission intent so it is not starved behind open work.
   if(verdict==='verified')await ensureSubmissionIntent(c,t,deliveryContract(t));
   return {saved:true,verdict,note:'原始漏洞、原始证据及人工处置状态保留；复核状态与报告整理状态分开。'};
  });
 }
 async seed(){
  const descriptions:Record<string,string>={orchestration_state:'读取当前任务能力、依赖、冲突、修订和独立漏洞复核状态。',publish_capability:'发布已经验证的新身份/角色/租户/解密或接口能力，生成高优先级增量业务检查；session_ref 传当前意图内会话文件路径（如 evidence/sessions/user.cookie.txt，宿主自动补全 i<当前意图ID>/ 前缀），禁止传 Cookie/token 正文。',invalidate_capability:'用新observed事实标记身份/会话等能力失效，阻止依赖方向，保留原证据。',record_assertion:'用observed事实登记结构化断言，同上下文矛盾自动派独立校准。',resolve_conflict:'用独立证据说明上下文差异或证据不足，不强制推翻事实。',correct_fact:'用不同意图取得的新证据修订旧事实，保留原文并标记下游待复核。',verification_context:'读取当前意图唯一关联的独立漏洞复核作业。',submit_finding_verification:'保存独立复核结论；verified必须有当前复核意图当前attempt实际完成并取得的三条执行回执，以及在其后取得的基线/证明/负对照三个新observed事实。',finish_intent:'保存证据后收口当前意图，停止后续工具动作，释放槽位由宿主完成。'};
  descriptions.finish_intent='提交当前意图的结构化验收结果：complete需acceptance与当前attempt有效证据，且不能有next_step、blockers或本意图未解决问题；partial需next_step；blocked需blockers。仅保存收尾不代表完成。提交后停止工具动作并输出最后摘要。';
  for(const key of ADAPTIVE_TOOLS){
   if((await this.pool.query('SELECT 1 FROM tools WHERE key=$1 AND NOT system',[key])).rowCount)throw Error('编排工具与自定义工具冲突');
   await this.pool.query("INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,'{}',$3,true,'builtin') ON CONFLICT DO NOTHING",[key,descriptions[key],JSON.stringify(key==='orchestration_state'?['planner','worker','pentest','mainagent']:['worker'])]);
  }
  const str={type:'string'},num={type:'integer',minimum:1},list={type:'array',items:num,maxItems:32};
  const specs:Record<string,{fields:Record<string,unknown>;required:string[];run:(p:any,ctx:ToolContext)=>Promise<unknown>}>={
   orchestration_state:{fields:{},required:[],run:async(_p,ctx)=>{if(!ctx.taskId)throw Error('需要任务上下文');return this.state(ctx.taskId);}},
   publish_capability:{fields:{kind:{type:'string',enum:['identity','role','tenant','decryption','endpoint']},scope_url:str,principal:str,roles:{type:'array',items:str,maxItems:20},tenants:{type:'array',items:str,maxItems:20},description:str,evidence_id:num,session_ref:{type:'string',description:'当前意图内会话文件路径，如 evidence/sessions/user.cookie.txt；宿主自动补全 i<当前意图ID>/ 前缀；禁止 Cookie/token 正文'}},required:['kind','scope_url','description','evidence_id'],run:(p,c)=>this.publish(c,p)},
   invalidate_capability:{fields:{capability_id:num,evidence_id:num,reason:str},required:['capability_id','evidence_id','reason'],run:(p,c)=>this.invalidate(c,p)},
   record_assertion:{fields:{context_key:str,subject:str,predicate:str,value:{},fact_id:num},required:['context_key','subject','predicate','value','fact_id'],run:(p,c)=>this.assertion(c,p)},
   resolve_conflict:{fields:{conflict_id:num,evidence_id:num,outcome:{type:'string',enum:['different_context','inconclusive']},reason:str},required:['conflict_id','evidence_id','outcome','reason'],run:(p,c)=>this.resolveConflict(c,p)},
   correct_fact:{fields:{fact_id:num,evidence_id:num,reason:str},required:['fact_id','evidence_id','reason'],run:(p,c)=>this.correct(c,p)},
   verification_context:{fields:{},required:[],run:(_p,c)=>this.verificationContext(c)},
   submit_finding_verification:{fields:{verdict:{type:'string',enum:['verified','not_reproduced','needs_evidence']},summary:str,proof_ids:list,baseline_id:num,proof_id:num,control_id:num,execution_ids:list},required:['verdict','summary','proof_ids'],run:(p,c)=>this.submitVerification(c,p)},
   finish_intent:{fields:{outcome:{type:'string',enum:['complete','partial','blocked']},summary:str,acceptance:str,evidence_ids:list,next_step:str,blockers:str},required:[],run:async(p,c)=>{
    const result=await this.transact(c,(db,t)=>submitWorkerResult(db,Number(t.id),c.intentId!,p));
    await this.finish(c);
    return {finishing:true,outcome:result.outcome,message:result.outcome==='complete'?'验收结果已提交；宿主仍会校验当前证据与结束原因，本轮执行到此结束。':'未完成状态与交接已保存；规划者将决定续作或等待，本轮执行到此结束。'};
   }}
  };
  for(const key of ADAPTIVE_TOOLS){const spec=specs[key]!;registerTool({key,description:descriptions[key]!,schema:{type:'object',properties:spec.fields,required:spec.required,additionalProperties:false},params:{},required:[],stopAfterTool:key==='finish_intent',execute:(p,c)=>spec.run(p,c)});}
 }
}

export const ADAPTIVE_WORKER_GUIDANCE='\n【自适应编排】身份、角色、租户、可用解密链或新业务面已经真实验证时，立即publish_capability交接scope_url、主体、证据和会话文件（session_ref 传当前意图内相对路径如 evidence/sessions/user.cookie.txt，宿主自动补全 i<当前意图ID>/ 前缀，禁止传 Cookie/token 正文）；不能只在摘要写IDENTITY_READY。complete_identity_attempt为established时带实际应用scope_url，宿主原子交接。登录后重新读取菜单/接口目录/业务模型，区分匿名与当前身份上下文。对会影响规划的关键事实，用record_assertion写明确的应用/主体/环境状态上下文和结构化属性；矛盾需独立校准，不反复猜测。意图含verification_id时先verification_context，实际执行并独立取得基线、证明和负对照，再submit_finding_verification；verified必须分别提供baseline_id/proof_id/control_id三个新事实，且每个事实都要在其对应执行回执（本意图当前attempt实际完成、非后台/非失败的execution receipt）之后取得：可用execution_ids按baseline、proof、control顺序引用三条tool_call_id，省略时按事实取得时间自动匹配最近三条有效回执；无法满足则提交needs_evidence。不能用原Worker事实自证或重复report_finding。旧事实标记requires_review/superseded时不能继续作为执行前置，改用有效证据。record_fact计入资产覆盖时优先只传validation.tool_call_ids并省略asset_ids，由宿主按回执实际请求URL自动匹配任务资产，不要手工猜资产id；只有明确限定资产时才传asset_ids，此时必须与引用回执实际请求命中一致。计分/提交回执、records/清单查询回执、负对照或随机路径回执不能证明目标业务端点已实测，涉及这类记录时省略validation作为观察记录，或另起事实引用真正请求该资产的回执。失败报错会列出引用回执实际可见目标，按报错去掉asset_ids让宿主匹配或更换对应回执，不要原样重试。\n【待跟进问题】当前意图之外仍需解释的线索，使用record_fact.follow_up={question,next_step}明确交接，不只埋在摘要中；pending与dispatched均属未解决问题；派发不代表回答。用resolve_follow_up引用实际证据逐项回答当前意图接手或产生的问题，确需交给后继时提交partial及next_step，Planner实际接续或重派。\n【执行结果契约】结束前必须调用finish_intent提交outcome与summary。complete必须说明acceptance如何满足当前意图的stop_condition/交付要求，并提供当前attempt产生或重新确认的有效observed事实或发现evidence_ids；complete不能带next_step、blockers或未解决问题。允许在当前问题与用户授权内执行合理必要的连续子步骤；局部观察、正常结束会话和成功保存总结都不是验收完成。尚有工作用partial并写next_step，缺少必要条件用blocked并写blockers；先用save_worker_checkpoint保存进度与证据。预算到点只保存已有结果，不把预算中断改称完成。无参数旧调用只能保存为待复审，不能完成意图。提交后输出最后摘要，不再执行工具或空转等待知识更新。';
export const ADAPTIVE_PLANNER_GUIDANCE='\n【自适应调度与校准】读取adaptive状态和orchestration_state。关键突破由宿主生成高优先级增量测绘意图，不重复派同一能力的身份获取工作。新意图可用depends_on/requires_capabilities表达已知前置；无需硬性保留固定数量Worker，按可执行独立方向并发。优先解除依赖和新解锁业务面，保留独立公开面；不要把匿名阶段阴性当作登录后覆盖。将增量测绘结果关联业务系统business_system_id，按主体/对象/状态转换派后续方向。对冲突事实先独立最小对照，复核新证据后correct_fact；下游待复核项不能当完成覆盖。独立漏洞复核与报告整理分开，verified需新基线/证明/负对照；未复现不等于已修复。未完成工作用resume_intent接续；已验收方向存在验证缺口、方法变化或上下文变化时，用add_intent.recheck说明具体理由与下一步，同一复核幂等去重。';
