import type {Pool} from 'pg';

export type PlannerOutcome='progress'|'waiting'|'waiting_condition'|'idle'|'length'|'error'|'invalid_action'|undefined;
export type PlannerStrategy='normal'|'compact'|'single_gap'|'alternate'|'evidence';
export interface PlannerPlan {strategy:PlannerStrategy;failures:number;history:{strategy:string;outcome:string;at:string}[]}
export type PlannerPhaseReporter=(state:string,detail?:Record<string,unknown>)=>Promise<void>;
export interface PlannerGateResult{needed:boolean;reason:string;running:number;open:number;blocked?:number;pending_reviews:number}
export function plannerStrategy(failures:number):PlannerStrategy {
 return failures===0?'normal':failures===1?'compact':(['single_gap','alternate','evidence'] as const)[(failures-2)%3]!;
}
export function plannerRetryDelay(failures:number):number{return Math.min(300000,30000*2**Math.min(4,Math.max(0,failures-1)));}
/** Waiting rounds (no actions while work is already running) back off more conservatively. */
export function plannerWaitDelay(idleRounds:number):number{return Math.min(600000,60000*2**Math.min(4,Math.max(0,idleRounds)));}
/** Invalid action params are a retryable planning error, not an idle task: short bounded retry, then normal error backoff. */
export function plannerInvalidActionDelay(streak:number,failures:number):number{return streak<=3?15000*2**Math.max(0,streak-1):plannerRetryDelay(failures);}
export const plannerMessages:Record<PlannerStrategy,string>={normal:'正在规划下一轮检查，已有检查继续执行',compact:'正在精简上下文继续规划，已有检查继续执行',single_gap:'正在围绕一个未验证缺口规划下一步',alternate:'正在结合已有失败证据寻找替代检查方向',evidence:'正在检查证据缺口和执行条件，准备下一步验证'};

export const plannerModelRevisionSQL=`md5(COALESCE((SELECT jsonb_agg(jsonb_build_array(id,updated_at) ORDER BY id)::text FROM llm_profiles),'[]') ||
      COALESCE((SELECT jsonb_agg(jsonb_build_array(profile_id,position) ORDER BY position)::text FROM task_llm_profiles WHERE task_id=$1),'[]'))`;

/**
 * Two revisions with deliberately different semantics:
 * - work (Planner trigger revision): only changes that can require a planning decision.
 *   Worker tool activity, checkpoints and ordinary fact writes while intents are running
 *   are excluded, so they cannot wake the Planner into an empty round.
 * - progress: graphs touched by the Planner's executed actions; used to detect real changes.
 */
export async function plannerRevisions(pool:Pool,taskId:number):Promise<{model:string;work:string;progress:string}>{
 const r=(await pool.query(`WITH active_work AS (
   SELECT EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(assessment_state,'active')='active' AND state IN('open','running')) AS has_active
 )
 SELECT
  ${plannerModelRevisionSQL} AS model,
  md5(
   COALESCE((SELECT jsonb_agg(jsonb_build_array(id,state,COALESCE(assessment_state,'active'),content_version) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind='goal'),'[]') ||
   COALESCE((SELECT jsonb_agg(jsonb_build_array(id,CASE WHEN state IN('open','running') THEN 'active' ELSE state END,COALESCE(assessment_state,'active'),CASE WHEN state IN('open','running') THEN NULL ELSE blocked_reason END) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind='intent'),'[]') ||
   COALESCE((SELECT jsonb_agg(jsonb_build_array(id,state,COALESCE(assessment_state,'active'),content_version) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind='finding'),'[]') ||
   COALESCE((SELECT jsonb_agg(jsonb_build_array(id,md5(text),kind))::text FROM task_constraints WHERE task_id=$1),'[]') ||
   COALESCE((SELECT jsonb_build_array(goal,description,agent_key,execution_mode)::text FROM tasks WHERE id=$1),'[]') ||
   COALESCE((SELECT jsonb_agg(jsonb_build_array(token,status) ORDER BY token)::text FROM task_completion_reviews WHERE task_id=$1),'[]') ||
   CASE WHEN (SELECT has_active FROM active_work) THEN '[]' ELSE
     COALESCE((SELECT jsonb_agg(jsonb_build_array(id,state,COALESCE(assessment_state,'active'),content_version) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind='fact'),'[]')
   END
  ) AS work,
  md5(COALESCE((SELECT jsonb_agg(jsonb_build_array(id,kind,state,content_version,payload) ORDER BY id)::text FROM exploration_nodes WHERE task_id=$1 AND kind IN('goal','intent','fact','finding')),'[]')) AS progress
`,[taskId])).rows[0];
 return {model:r.model,work:r.work,progress:r.progress};
}

/** Cheap deterministic gate evaluated before any model call. */
export async function plannerGate(pool:Pool,taskId:number,options:{force?:boolean;triggerChanged?:boolean}={}):Promise<PlannerGateResult>{
 if(options.force)return {needed:true,reason:'forced',running:0,open:0,blocked:0,pending_reviews:0};
 const r=(await pool.query(`SELECT
   (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(assessment_state,'active')='active' AND state='running') AS running,
   (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(assessment_state,'active')='active' AND state='open') AS open,
   (SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(assessment_state,'active')='active' AND state='blocked') AS blocked,
   (SELECT count(*)::int FROM task_completion_reviews WHERE task_id=$1 AND status='pending') AS pending_reviews,
   (SELECT max(ts) FROM business_events WHERE business_kind='task' AND business_id=$2 AND event_type='planner_step') AS last_step
 `,[taskId,String(taskId)])).rows[0];
 const running=Number(r.running),open=Number(r.open),blocked=Number(r.blocked),pendingReviews=Number(r.pending_reviews);
 if(pendingReviews>0)return {needed:true,reason:'completion_review',running,open,blocked,pending_reviews:pendingReviews};
 if(running+open===0){
  if(blocked>0)return options.triggerChanged?{needed:true,reason:'condition_trigger_changed',running,open,blocked,pending_reviews:pendingReviews}:{needed:false,reason:'waiting_condition',running,open,blocked,pending_reviews:pendingReviews};
  return {needed:true,reason:'no_runnable_intent',running,open,blocked,pending_reviews:pendingReviews};
 }
 const lastStep=r.last_step;
 if(!lastStep)return {needed:true,reason:'no_prior_decision',running,open,pending_reviews:pendingReviews};
 const changes=(await pool.query(`SELECT
   EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(assessment_state,'active')='active' AND state IN('done','blocked','exhausted','stopped') AND COALESCE(completed_at,updated_at)>$2) AS terminal,
   EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='finding' AND updated_at>$2) AS finding,
   EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND COALESCE(assessment_state,'active')<>'active' AND updated_at>$2) AS review_fact,
   EXISTS(SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='goal' AND updated_at>$2) AS goal,
   EXISTS(SELECT 1 FROM task_constraints WHERE task_id=$1 AND updated_at>$2) AS constraint
 `,[taskId,lastStep])).rows[0];
 for(const [key,reason] of [['terminal','terminal_intent'],['finding','new_finding'],['review_fact','review_fact'],['goal','goal_changed'],['constraint','constraint_changed']] as const){
  if(changes[key])return {needed:true,reason,running,open,pending_reviews:pendingReviews};
 }
 return {needed:false,reason:'active_intents_waiting',running,open,pending_reviews:pendingReviews};
}

/** At most two rounds per tick: initial truncation + changed-strategy recovery.
 * Subsequent attempts remain scheduled with durable capped backoff.
 * A bounded single-step decision is expected to finish in one model call;
 * heartbeat_at/step_state make an in-flight round observable without changing recovery semantics. */
export async function runPlannerRound(pool:Pool,taskId:number,attempt:(plan:PlannerPlan,report:PlannerPhaseReporter)=>Promise<PlannerOutcome>,admitted:()=>Promise<boolean>,clockOrOptions:(()=>number)|{clock?:()=>number;force?:boolean}={},maybeOptions:{force?:boolean}={}):Promise<void>{
 const clock=typeof clockOrOptions==='function'?clockOrOptions:clockOrOptions.clock??Date.now;
 const forced=typeof clockOrOptions==='function'?!!maybeOptions.force:!!clockOrOptions.force;
 if(!await admitted())return;
 let revisions=await plannerRevisions(pool,taskId);
 await pool.query(`INSERT INTO task_planner_recovery(task_id,model_revision,work_revision,next_attempt_at) VALUES($1,$2,$3,$4) ON CONFLICT(task_id) DO NOTHING`,[taskId,revisions.model,revisions.work,new Date(clock())]);
 // Read fresh state after revisions were computed; workers may have changed the trigger between queries.
 const state=(await pool.query('SELECT * FROM task_planner_recovery WHERE task_id=$1',[taskId])).rows[0];
 const modelChanged=state.model_revision!==revisions.model,workChanged=state.work_revision!==revisions.work;
 if(!modelChanged&&!workChanged&&clock()<new Date(state.next_attempt_at).getTime())return;
 let failures=modelChanged?0:Number(state.failures),idleRounds=Number(state.idle_rounds??0),history:PlannerPlan['history']=state.history??[];
 const gate=await plannerGate(pool,taskId,{force:forced||modelChanged||['error','length','invalid_action'].includes(String(state.last_outcome)),triggerChanged:workChanged});
 if(!gate.needed){
  if(gate.reason==='waiting_condition'){
   const message='当前所有活跃意图均在等待条件，等待新证据或条件恢复后重新规划',next=new Date(clock()+3600000);
   await pool.query(`UPDATE task_planner_recovery SET model_revision=$2,work_revision=$3,last_outcome='waiting_condition',idle_rounds=0,message=$4,next_attempt_at=$5,updated_at=now(),
    heartbeat_at=now(),step_state=NULL,step_detail='{}'::jsonb WHERE task_id=$1`,
    [taskId,revisions.model,revisions.work,message,next]);
   await event(pool,taskId,'planner_waiting_condition',{reason:gate.reason,blocked:gate.blocked??0,running:gate.running,open:gate.open,pending_reviews:gate.pending_reviews,next_attempt_at:next.toISOString()});
   return;
  }
  // Deterministic wait: active work exists and no actionable event arrived since the last decision.
  const delay=plannerWaitDelay(idleRounds),next=new Date(clock()+delay),nextIdle=Math.min(20,idleRounds+1);
  await pool.query(`UPDATE task_planner_recovery SET model_revision=$2,work_revision=$3,last_outcome='waiting',idle_rounds=$6,message=$4,next_attempt_at=$5,updated_at=now(),
   heartbeat_at=now(),step_state=NULL,step_detail='{}'::jsonb WHERE task_id=$1`,
   [taskId,revisions.model,revisions.work,plannerMessages[plannerStrategy(failures)],next,nextIdle]);
  await event(pool,taskId,'planner_gate_wait',{reason:gate.reason,running:gate.running,open:gate.open,pending_reviews:gate.pending_reviews,idle_rounds:nextIdle,next_attempt_at:next.toISOString()});
  return;
 }
 for(let round=0;round<2;round++){
  if(!await admitted())return;
  const strategy=plannerStrategy(failures),plan={strategy,failures,history};
  // Reserve the eligible time before calling, so crashes retain the delay.
  await pool.query(`UPDATE task_planner_recovery SET model_revision=$2,work_revision=$3,blocked=FALSE,attempts=0,
   strategy=$4,message=$5,next_attempt_at=$6,last_outcome='planning',updated_at=now(),
   round_started_at=now(),heartbeat_at=now(),step_state='starting',step_detail='{}'::jsonb WHERE task_id=$1`,
   [taskId,revisions.model,revisions.work,strategy,plannerMessages[strategy],new Date(clock()+plannerRetryDelay(failures))]);
  if(strategy!=='normal')await event(pool,taskId,'planner_recovering',{strategy,failures});
  let live=true;const heartbeat=setInterval(()=>{
   if(!live)return;
   void pool.query(`UPDATE task_planner_recovery SET heartbeat_at=now(),updated_at=now() WHERE task_id=$1 AND last_outcome='planning'`,[taskId]).catch(()=>{});
  },10000);heartbeat.unref?.();
  const report:PlannerPhaseReporter=async(state,detail={})=>{
   if(!live)return;
   await pool.query(`UPDATE task_planner_recovery SET heartbeat_at=now(),step_state=$2,step_detail=$3,updated_at=now() WHERE task_id=$1 AND last_outcome='planning'`,[taskId,state,JSON.stringify(detail)]).catch(()=>{});
  };
  let outcome:PlannerOutcome;
  try{outcome=await attempt(plan,report);}finally{live=false;clearInterval(heartbeat);}
  if(!await admitted()||!outcome)return;
  if(outcome==='progress'){await pool.query('DELETE FROM task_planner_recovery WHERE task_id=$1',[taskId]);return;}
  history=[...history,{strategy,outcome,at:new Date(clock()).toISOString()}].slice(-8);
  if(outcome==='waiting_condition'){
   const message='当前所有活跃意图均在等待条件，等待新证据或条件恢复后重新规划',next=new Date(clock()+3600000);
   await pool.query(`UPDATE task_planner_recovery SET failures=$2,idle_rounds=0,history=$3,last_outcome='waiting_condition',message=$4,next_attempt_at=$5,updated_at=now(),
    heartbeat_at=now(),step_state=NULL,step_detail='{}'::jsonb WHERE task_id=$1`,
    [taskId,failures,JSON.stringify(history),message,next]);
   await event(pool,taskId,'planner_waiting_condition',{reason:'active_intents_blocked',blocked:0,running:0,open:0,pending_reviews:0,next_attempt_at:next.toISOString()});
   return;
  }
  const invalidStreak=outcome==='invalid_action'?(()=>{let count=0;for(let i=history.length-1;i>=0&&history[i]!.outcome==='invalid_action';i--)count++;return count;})():0;
  if(outcome==='waiting'||outcome==='idle')idleRounds=Math.min(20,idleRounds+1);
  if(outcome!=='waiting')failures=Math.min(1000000,failures+1);
  const delay=outcome==='invalid_action'?plannerInvalidActionDelay(invalidStreak,failures):
   outcome==='waiting'?plannerWaitDelay(Math.max(0,idleRounds-1)):
   outcome==='idle'?Math.min(600000,Math.max(plannerRetryDelay(failures),plannerWaitDelay(Math.max(0,idleRounds-1)))):plannerRetryDelay(failures);
  const message=outcome==='invalid_action'?`本轮动作参数校验未通过，约 ${delay/1000} 秒后重新规划（不计入空转退避）`:
   outcome==='waiting'?'已有检查正在执行，等待结果并定期复盘独立方向':
   `${outcome==='length'?'规划输出被截断':outcome==='error'?'本轮规划调用未完成':'本轮尚未产生新的有效动作'}，约 ${delay/1000} 秒后切换规划策略继续；新证据可提前唤醒`;
  await pool.query(`UPDATE task_planner_recovery SET failures=$2,idle_rounds=$3,history=$4,last_outcome=$5,message=$6,next_attempt_at=$7,updated_at=now(),
   heartbeat_at=now(),step_state=NULL,step_detail='{}'::jsonb WHERE task_id=$1`,
   [taskId,failures,idleRounds,JSON.stringify(history),outcome,message,new Date(clock()+delay)]);
  await event(pool,taskId,outcome==='length'?'planner_truncated':'planner_review_scheduled',{strategy,outcome,failures,idle_rounds:idleRounds,next_attempt_at:new Date(clock()+delay).toISOString()});
  if(outcome!=='length'||strategy!=='normal')return;
  revisions=await plannerRevisions(pool,taskId);
 }
}
async function event(pool:Pool,id:number,type:string,payload:Record<string,unknown>){
 await pool.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,$2,$3)",[String(id),type,JSON.stringify(payload)]);
}

/** Bound nested summaries including wide objects. Full constraints stay separate. */
export function compactPlannerContext(value:unknown,failures=1):unknown{
 let remaining=failures>=2?10000:18000;
 const textLimit=failures>=2?240:600,listLimit=failures>=2?4:8;
 function visit(v:unknown,depth=0):unknown{
  if(remaining<=0||depth>7)return {omitted:true};
  if(typeof v==='string'){const size=Math.min(textLimit,remaining),text=v.slice(0,size);remaining-=text.length;return v.length>size?text+'…（按 ID 查询详情）':text;}
  if(Array.isArray(v)){const out:unknown[]=[];for(const item of v.slice(0,listLimit)){if(remaining<100)break;out.push(visit(item,depth+1));}if(out.length<v.length)out.push({omitted:v.length-out.length});return out;}
  if(v&&typeof v==='object'){
   const entries=Object.entries(v),out:Record<string,unknown>={};let used=0;
   for(const [k,item] of entries){if(remaining<100||used>=24)break;remaining-=k.length+8;out[k]=visit(item,depth+1);used++;}
   if(used<entries.length)out._omitted_fields=entries.length-used;return out;
  }
  remaining-=16;return v;
 }
 return visit(value);
}
export function plannerRecoveryContext(overview:Record<string,any>,plan:PlannerPlan):unknown{
 if(plan.strategy==='normal')return overview;
 const goals=(overview.goals??[]).filter((g:any)=>g.state!=='met'&&!g.resolution);
 const focus=goals.length?goals[Math.max(0,plan.failures-2)%goals.length]:undefined;
 return compactPlannerContext({...overview,...(plan.failures>=2?{goals:focus?[focus]:overview.goals,other_goal_ids:goals.filter((g:any)=>g!==focus).map((g:any)=>g.id)}:{}),planning_memory:plan.history},plan.failures);
}
export function plannerRecoveryPrompt(plan:PlannerPlan):string{
 const common='已有工具动作均已持久化，先查看当前 open/running 与已完成意图及其结果，避免重复派发。新意图应提供稳定 test_key、待验证 hypothesis、stop_condition，引用事实/发现；重新执行已验收方向须有新证据。未完成工作使用resume_intent接续已有检查点，不因没有结束后新证据而丢弃。add_intent返回reused不表示新工作入队。不得凭空制造发现或为了保持忙碌重复检查。执行条件缺失时判断是否有可行后继；本轮提供结案复审时逐项决定继续、续作或有依据地放弃，不能用正常stop代替确认。已有 Worker 在验证同一问题时等待其结果并寻找独立方向。';
 const actions:Record<PlannerStrategy,string>={normal:'结合最新证据推进未达成目标。',compact:'上一轮未完成或没有有效动作，精简规划，优先通过工具提交至多两个尚未执行的检查。',single_gap:'本轮只处理选中的一个未验证缺口，尽快通过工具提交一个最小可执行检查。',alternate:'上一种规划方式未推进。根据已完成/失败检查的事实，选择不同方法或独立方向，说明新检查与旧检查的区别。',evidence:'复核目标与证据之间的缺口，优先派发验证前提、负对照或缺失证据的最小检查。有事实支持时用工具解决目标；缺少条件应明确记录，不要宣布成功。'};
 return `【持续规划：${plan.strategy}】${actions[plan.strategy]}\n${common}\n近期规划记忆：${JSON.stringify(plan.history)}`;
}