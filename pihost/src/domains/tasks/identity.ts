import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {registerTool,type ToolContext} from '../tools/gate.ts';

export const IDENTITY_TOOLS=['identity_status','claim_identity_attempt','complete_identity_attempt'];
/** Coordinates participating Workers; arbitrary shell traffic is not a network sandbox. */
export class IdentityAttempts {
 constructor(readonly pool:Pool,private onEstablished?:(c:PoolClient,t:any,ctx:ToolContext,p:Record<string,unknown>,attempt:any)=>Promise<unknown>,private notify:(taskId:number)=>void=()=>{}){}
 async run(action:string,p:Record<string,unknown>,ctx:ToolContext){
  if(!ctx.taskId)throw new Error('需要当前任务上下文');
  const c=await this.pool.connect();
  try{
   await c.query('BEGIN');
   const task=(await c.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE',[ctx.taskId])).rows[0];
   if(!task)throw new Error('任务不存在');
   if(action==='identity_status'){
    const rows=(await c.query('SELECT a.*, (SELECT count(*)::int FROM identity_attempts i WHERE i.task_id=a.task_id AND i.origin=a.origin AND i.username=a.username) AS attempts FROM identity_accounts a WHERE a.task_id=$1 ORDER BY a.origin,a.username LIMIT 100',[ctx.taskId])).rows;
    const attempts=(await c.query('SELECT id,origin,username,intent_id,candidate_hash,outcome,evidence_id,created_at FROM identity_attempts WHERE task_id=$1 ORDER BY created_at DESC LIMIT 100',[ctx.taskId])).rows;
    await c.query('COMMIT');return {accounts:rows,attempts,note:'reserved/unknown 也消耗预算；锁定或预算耗尽不是口令无效或全部候选穷尽。'};
   }
   if(task.status!=='running'||task.paused||task.queued)throw new Error('任务当前不可执行');
   if(!ctx.intentId||!(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running'",[ctx.intentId,ctx.taskId])).rowCount)throw new Error('需要本任务运行中的 Worker 意图');
   if(action==='complete_identity_attempt'){
    const attempt=(await c.query('SELECT * FROM identity_attempts WHERE id=$1 AND task_id=$2 AND intent_id=$3',[p.attempt_id,ctx.taskId,ctx.intentId])).rows[0];
    if(!attempt)throw new Error('attempt_id 不属于当前 Worker');
    // All paths lock account first, then attempt, to serialize claims and completions.
    await c.query('SELECT 1 FROM identity_accounts WHERE task_id=$1 AND origin=$2 AND username=$3 FOR UPDATE',[ctx.taskId,attempt.origin,attempt.username]);
    const current=(await c.query('SELECT outcome FROM identity_attempts WHERE id=$1 FOR UPDATE',[attempt.id])).rows[0];
    if(current.outcome!=='reserved')throw new Error('该尝试已完成');
    const evidence=Number(p.evidence_id);
    if(evidence&&!(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind IN ('fact','finding')",[evidence,ctx.taskId])).rowCount)throw new Error('evidence_id 必须为本任务事实或发现');
    if(p.outcome==='established'&&!evidence)throw new Error('身份建立需引用受保护资源验证的事实；token/HTTP200不够');
    await c.query('UPDATE identity_attempts SET outcome=$2,evidence_id=$3,completed_at=now() WHERE id=$1',[attempt.id,p.outcome,evidence||null]);
    const blocked=p.outcome==='locked'||p.outcome==='rate_limited';
    await c.query("UPDATE identity_accounts SET blocked=blocked OR $4,blocked_reason=CASE WHEN $4 THEN $5 ELSE blocked_reason END,established=established OR $6 WHERE task_id=$1 AND origin=$2 AND username=$3",[ctx.taskId,attempt.origin,attempt.username,blocked,String(p.outcome),p.outcome==='established']);
    const handoff=p.outcome==='established'&&this.onEstablished?await this.onEstablished(c,task,ctx,p,attempt):null;
    await c.query('COMMIT');this.notify(ctx.taskId);return {recorded:true,stop:blocked||p.outcome==='established',handoff};
   }
   const u=new URL(String(p.origin));if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw new Error('origin 必须是 HTTP(S) 站点');
   const origin=u.origin,username=String(p.username??'').trim().toLowerCase(),hash=String(p.candidate_hash??'');
   if(!username||username.length>200||!(/^[a-f0-9]{64}$/).test(hash))throw new Error('需要用户名与候选明文 UTF8 SHA256；不要传密码');
   await c.query('INSERT INTO identity_accounts(task_id,origin,username) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[ctx.taskId,origin,username]);
   const a=(await c.query('SELECT *,lease_until>now() live,next_attempt_at>now() waiting FROM identity_accounts WHERE task_id=$1 AND origin=$2 AND username=$3 FOR UPDATE',[ctx.taskId,origin,username])).rows[0];
   const attempts=(await c.query('SELECT * FROM identity_attempts WHERE task_id=$1 AND origin=$2 AND username=$3 ORDER BY created_at',[ctx.taskId,origin,username])).rows;
   let reason='';
   if(a.blocked)reason='account_blocked';
   else if(a.established)reason='reuse_established_identity';
   else if(a.live&&Number(a.owner_intent)!==ctx.intentId&&(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND state='running'",[a.owner_intent])).rowCount)reason='owned_by_other_worker';
   else if(attempts.some(x=>x.candidate_hash===hash))reason='candidate_already_reserved_or_tested';
   else if(attempts.length>=5)reason='account_budget_exhausted_not_credentials_invalid';
   else if(attempts.some(x=>x.outcome==='reserved'&&Date.now()-new Date(x.created_at).getTime()<120000))reason='attempt_in_flight';
   else if(a.waiting)reason='minimum_interval';
   if(reason){await c.query('COMMIT');return {claimed:false,reason,owner_intent:a.owner_intent,attempts:attempts.length,next_attempt_at:a.next_attempt_at};}
   const id=randomUUID();
   await c.query("UPDATE identity_accounts SET owner_intent=$4,lease_until=now()+interval '5 minutes',next_attempt_at=now()+($5::double precision*interval '1 second') WHERE task_id=$1 AND origin=$2 AND username=$3",[ctx.taskId,origin,username,ctx.intentId,Math.max(1.5,Math.min(600,Number(p.interval_seconds)||1.5))]);
   await c.query('INSERT INTO identity_attempts(id,task_id,origin,username,intent_id,candidate_hash) VALUES($1,$2,$3,$4,$5,$6)',[id,ctx.taskId,origin,username,ctx.intentId,hash]);
   await c.query('COMMIT');return {claimed:true,attempt_id:id,remaining:4-attempts.length,note:'只验证此候选一次，随后 complete_identity_attempt；宿主停止即停，不运行后台猜测循环。'};
  }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
 }
 register(){
  const schemas:Record<string,Record<string,unknown>>={
   identity_status:{},
   claim_identity_attempt:{origin:{type:'string'},username:{type:'string'},candidate_hash:{type:'string',pattern:'^[a-f0-9]{64}$'},interval_seconds:{type:'number',minimum:1.5,maximum:600}},
   complete_identity_attempt:{attempt_id:{type:'string',format:'uuid'},outcome:{type:'string',enum:['invalid','locked','rate_limited','unknown','established']},evidence_id:{type:'integer',minimum:1},scope_url:{type:'string'},session_ref:{type:'string',description:'established 时传当前意图内会话文件路径，如 evidence/sessions/user.cookie.txt；宿主自动补全 i<当前意图ID>/ 前缀，禁止传 Cookie/token 正文'},roles:{type:'array',items:{type:'string'},maxItems:20},tenants:{type:'array',items:{type:'string'},maxItems:20}}
  };
  for(const key of IDENTITY_TOOLS)registerTool({key,description:key==='identity_status'?'读取本任务共享账号尝试与锁定状态，不包含明文密码。':key==='claim_identity_attempt'?'登录候选发包前逐次认领，同站点同账号互斥、去重、总计最多5次；未领取不能执行。':'记录实际尝试结果；限流/锁定停止，不等于凭据无效。身份建立需事实引用，并在 established 时带 scope_url 与 session_ref（当前意图内会话文件路径如 evidence/sessions/user.cookie.txt，宿主自动补全 i<当前意图ID>/ 前缀，禁止 Cookie/token 正文）。',schema:{type:'object',properties:schemas[key],required:key==='claim_identity_attempt'?['origin','username','candidate_hash']:key==='complete_identity_attempt'?['attempt_id','outcome']:[],additionalProperties:false},params:{},required:[],execute:(p,ctx)=>this.run(key,p,ctx)});
 }
 async seed(){
  for(const key of IDENTITY_TOOLS){
   if((await this.pool.query('SELECT 1 FROM tools WHERE key=$1 AND system=false',[key])).rowCount)throw new Error('身份工具名称与自定义工具冲突');
   await this.pool.query("INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,'{}',$3,TRUE,'builtin') ON CONFLICT(key) DO NOTHING",[key,key==='identity_status'?'查看本任务共享身份验证进度与账号锁定':key==='claim_identity_attempt'?'逐次认领登录候选；同账号去重互斥且累计最多5次':'回填实际登录结果；锁定停止，身份建立需事实引用',JSON.stringify(key==='identity_status'?['planner','worker','pentest']:['worker','pentest'])]);
  }
 }
}
