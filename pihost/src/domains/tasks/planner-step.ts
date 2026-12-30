import type {Pool} from 'pg';
import {createHash} from 'node:crypto';
import {pendingHypotheses} from './hypotheses.ts';
import {runTool,type GateOptions,type ToolContext} from '../tools/gate.ts';
import type {PlannerPlan,PlannerStrategy} from './planner-recovery.ts';
import {preflightPlannerActions,typedPlannerRef,PlannerStepValidationError} from './planner-refs.ts';
export {PlannerStepValidationError} from './planner-refs.ts';

type Row=Record<string,any>;

/**
 * 有界单步决策 Planner：
 * - 后端确定性构造紧凑快照；
 * - 每轮只调用一次模型，模型只输出 JSON 决策，不运行工具循环；
 * - 宿主校验并确定性执行白名单动作。
 * 这样单轮耗时和上下文大小都有明确上界，事务性工具调用不再嵌套在规划对话中。
 */
export const PLANNER_STEP_ACTION_TOOLS=[
  'add_intent','resume_intent','stop_queued_intent','resolve_follow_up',
  'prove_goal','resolve_goal','goal_met','finish_discovery',
  'confirm_completion_review','record_hypothesis','dispatch_hypothesis',
] as const;

const ALLOWED_ACTIONS=new Set<string>(PLANNER_STEP_ACTION_TOOLS);
export const PLANNER_STEP_MAX_ACTIONS=8;
export const PLANNER_STEP_MAX_INTENTS=2;

export interface PlannerStepAction{tool:string;params:Record<string,unknown>}
export interface PlannerStepDecision{summary:string;memory:string;actions:PlannerStepAction[]}
export interface PlannerStepActionResults{results:Row[];executed:number;failed:number;invalid_signature?:string;repeated_invalid?:boolean}

export function plannerClip(value:unknown,limit=500):string{
  if(value===undefined||value===null)return '';
  const text=typeof value==='string'?value:JSON.stringify(value);
  const chars=Array.from(text);
  return chars.length>limit?chars.slice(0,limit).join('')+'…':text;
}

/** Bound arbitrary nested JSON by a total character budget. */
export function boundPlannerValue(value:unknown,maxChars=5000,maxString=400,maxItems=12):unknown{
  let remaining=maxChars;
  const visit=(item:any,depth=0):any=>{
    if(remaining<=0||depth>7)return {omitted:true};
    if(typeof item==='string'){
      const size=Math.min(maxString,remaining),chars=Array.from(item),text=chars.slice(0,size).join('');
      remaining-=text.length;
      return chars.length>size?text+'…':text;
    }
    if(Array.isArray(item)){
      const out:any[]=[];
      for(const entry of item.slice(0,maxItems)){if(remaining<40)break;out.push(visit(entry,depth+1));}
      if(out.length<item.length)out.push({omitted:item.length-out.length});
      return out;
    }
    if(item&&typeof item==='object'){
      const out:Record<string,unknown>={};let used=0;
      for(const [key,entry] of Object.entries(item)){
        if(remaining<40||used>=maxItems)break;
        remaining-=key.length+6;out[key]=visit(entry,depth+1);used++;
      }
      if(used<Object.keys(item).length)out._omitted_fields=Object.keys(item).length-used;
      return out;
    }
    remaining-=16;
    return item;
  };
  return visit(value);
}

export interface PlannerStepStateInputs{
  overview:Row;
  completionReview:Row;
  constraints:unknown;
  flow?:unknown;
  triggerText?:string;
  login?:{message:string;session_id:string}|null;
}

export async function buildPlannerStepState(pool:Pool,taskId:number,input:PlannerStepStateInputs):Promise<Row>{
  const [followUps,facts,activeIntents,recentIntents,findings,memories]=await Promise.all([
    pool.query(`SELECT id,payload->>'summary' AS summary,payload#>>'{follow_up,state}' AS follow_up_state,
      payload#>>'{follow_up,question}' AS question,payload#>>'{follow_up,next_step}' AS next_step,
      payload#>>'{hypothesis,id}' AS hypothesis_id,payload#>>'{hypothesis,state}' AS hypothesis_state
      FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND assessment_state='active'
        AND state='confirmed' AND payload#>>'{follow_up,state}' IN('pending','dispatched')
      ORDER BY id DESC LIMIT 30`,[taskId]),
    pool.query(`SELECT id,payload->>'summary' AS summary,payload->>'confidence' AS confidence,
      payload->'follow_up' AS follow_up,updated_at::text AS updated_at
      FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND assessment_state='active' AND state='confirmed'
      ORDER BY id DESC LIMIT 40`,[taskId]),
    pool.query(`SELECT id,state,priority,attempts,blocked_reason,payload->>'summary' AS summary,
      payload->>'test_key' AS test_key,payload->>'outcome' AS worker_outcome,updated_at::text AS updated_at
      FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND assessment_state='active'
        AND state IN('open','running','paused') ORDER BY priority DESC,id ASC LIMIT 30`,[taskId]),
    pool.query(`SELECT id,state,attempts,blocked_reason,payload->>'summary' AS summary,
      payload->>'test_key' AS test_key,payload->>'outcome' AS worker_outcome,updated_at::text AS updated_at
      FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND assessment_state='active'
        AND state IN('done','blocked','exhausted','stopped') ORDER BY updated_at DESC,id DESC LIMIT 12`,[taskId]),
    pool.query(`SELECT id,state,assessment_state,payload->>'summary' AS summary,
      payload->>'severity' AS severity,payload->>'vulnclass' AS vulnclass,updated_at::text AS updated_at
      FROM exploration_nodes WHERE task_id=$1 AND kind='finding' ORDER BY id DESC LIMIT 15`,[taskId]),
    pool.query(`SELECT ts::text AS at,COALESCE(payload->>'summary',payload->>'error','') AS summary,COALESCE(payload->>'memory','') AS memory,
      payload->'results' AS results,payload->>'error' AS error,payload->>'tool' AS tool
      FROM business_events WHERE business_kind='task' AND business_id=$1 AND event_type IN('planner_step','planner_action_invalid')
      ORDER BY seq DESC LIMIT 5`,[String(taskId)]),
  ]);
  let pending:Row[]=[];
  try{pending=await pendingHypotheses(pool,taskId);}catch(error){console.warn('[planner-step] pending hypotheses snapshot deferred',String(error));}
  const overview=input.overview??{};
  const pendingSlice=pending.slice(-25);
  const ordinaryFollowUps=followUps.rows.filter((r:Row)=>!r.hypothesis_id);
  const hypothesisFollowUps=followUps.rows.filter((r:Row)=>!!r.hypothesis_id);
  const review=input.completionReview??{required:false};
  // A required completion review is authoritative and must stay structurally exact so
  // the model can produce valid confirm_completion_review dispositions.
  const completionReview=review.required?review:{required:false,status:review.status};
  const task=overview.task??{};
  const state:Row={
    task:{
      id:taskId,goal:plannerClip(task.goal??overview.goal??'',800),description:plannerClip(task.description??overview.description??'',600),
      original_request:boundPlannerValue(task.original_request??null,2200,450,8),
      execution_mode:task.execution_mode??null,
    },
    goals:(overview.goals??[]).map((g:Row)=>({id:typedPlannerRef('goal',g.id),state:g.state,text:plannerClip(g.text,500),objective_type:g.objective_type,
      ...(g.resolution?{resolution:boundPlannerValue(g.resolution,600,200,6)}:{})})),
    target_aliases:overview.target_aliases??undefined,
    delivery:boundPlannerValue(overview.delivery,1200,250,8),
    constraints:boundPlannerValue(input.constraints,2200,350,10),
    active_intents:activeIntents.rows.map(r=>({id:typedPlannerRef('intent',r.id),state:r.state,priority:r.priority,attempts:r.attempts,
      summary:plannerClip(r.summary,650),test_key:r.test_key||undefined,blocked_reason:r.blocked_reason||undefined,
      worker_outcome:r.worker_outcome||undefined})),
    recent_intents:recentIntents.rows.map(r=>({id:typedPlannerRef('intent',r.id),state:r.state,attempts:r.attempts,
      summary:plannerClip(r.summary,350),test_key:r.test_key||undefined,blocked_reason:r.blocked_reason||undefined,
      worker_outcome:r.worker_outcome||undefined,updated_at:r.updated_at})),
    pending_follow_ups:ordinaryFollowUps.map(r=>({fact_id:typedPlannerRef('fact',r.id),state:r.follow_up_state,
      fact_summary:plannerClip(r.summary,260),question:plannerClip(r.question,220),next_step:plannerClip(r.next_step,220)})),
    hypothesis_follow_ups:hypothesisFollowUps.map(r=>({fact_id:typedPlannerRef('fact',r.id),state:r.follow_up_state,
      hypothesis_id:typedPlannerRef('hypothesis',r.hypothesis_id),hypothesis_state:r.hypothesis_state,
      fact_summary:plannerClip(r.summary,220),note:'必须由 Worker 对相应假设 submit_hypothesis_result，不能用 resolve_follow_up'})),
    pending_hypotheses:pendingSlice.map((h:Row)=>({id:typedPlannerRef('hypothesis',h.id),revision:Number(h.revision),state:h.state,
      canonical_state:h.canonical_state,assignment_state:h.assignment_state,
      assigned_intent_id:h.assigned_intent_id?typedPlannerRef('intent',h.assigned_intent_id):null,intent_state:h.intent_state??null,
      statement:plannerClip(h.statement,320),surface:plannerClip(h.surface,180)})),
    pending_hypotheses_omitted:Math.max(0,pending.length-pendingSlice.length),
    recent_facts:facts.rows.map(r=>({id:typedPlannerRef('fact',r.id),summary:plannerClip(r.summary,260),confidence:r.confidence||undefined,
      follow_up:r.follow_up?{state:r.follow_up.state,question:plannerClip(r.follow_up.question,160)}:undefined})),
    findings:findings.rows.map(r=>({id:typedPlannerRef('finding',r.id),state:r.state,assessment_state:r.assessment_state,
      summary:plannerClip(r.summary,300),severity:r.severity||undefined,vulnclass:r.vulnclass||undefined})),
    coverage:boundPlannerValue(overview.coverage,900,200,8),
    hints:(overview.hints??[]).map((h:Row)=>({id:h.id,state:h.state,text:plannerClip(h.text,350)})),
    team_messages:boundPlannerValue(overview.team_messages??[],1600,260,6),
    adaptive:boundPlannerValue(overview.adaptive,1800,240,8),
    browser_environments:boundPlannerValue(overview.browser_environments??[],1200,200,6),
    business_models:boundPlannerValue(overview.business_models,1600,240,8),
    fingerprints:boundPlannerValue(overview.fingerprints,2400,300,10),
    poc_knowledge:boundPlannerValue(overview.poc_knowledge,2400,300,10),
    experience:boundPlannerValue(overview.experience,1800,240,8),
    observed_flow:boundPlannerValue(input.flow??[],2400,220,8),
    completion_review:review.required?completionReview:{required:false,status:review.status},
    trigger:plannerClip(input.triggerText??'',800),
    login:input.login?{message:plannerClip(input.login.message,600),session_id:input.login.session_id}:undefined,
    planning_memory:memories.rows.reverse().map(r=>{
      const failures:Row[]=Array.isArray(r.results)?r.results.filter((item:any)=>item&&item.error).slice(0,5).map((item:any)=>({tool:item.tool,status:item.status,error:plannerClip(item.error,350)})):[];
      if(!failures.length&&r.error)failures.push({tool:r.tool??'',status:'blocked',error:plannerClip(r.error,350)});
      return {at:r.at,summary:plannerClip(r.summary,450),memory:plannerClip(r.memory,450),failures};
    }),
  };
  return state;
}

export const PLANNER_STEP_SYSTEM_PROMPT=`你是 Gatyusha 的“有界单步决策 Planner”。你的唯一任务是阅读宿主提供的确定性状态快照，并一次性输出本轮规划决策。

严格规则：
1. 你不是对话助手，本会话没有可用工具；不要描述“我将调用工具”，只输出一个 JSON 对象。
2. 输出不得包含 Markdown 代码块、解释文字或额外字段。格式：
{"summary":"本轮决策摘要","memory":"给下一轮的精简记忆，最多800字","actions":[{"tool":"动作名","params":{...}}]}
3. 每轮最多 8 个动作，最多提交 2 个新意图。快照中的节点引用统一为 typed ref：goal:<id> / intent:<id> / fact:<id> / finding:<id> / hypothesis:<id>。动作参数中原样填写 typed ref，宿主会归一化并校验类型；证据字段（new_evidence_ids、evidence_ids、evidence_id、basis_* 等）只能使用 fact:/finding:，绝不能填 intent:/goal:/hypothesis:。动作会由宿主按顺序校验并执行，执行失败会记录在事件里；planning_memory[].failures 是宿主记录的上轮失败动作和原因，下一轮不得原样重复同一失败动作；不要重复提交已经存在或运行中的同型意图。
4. 先阅读 goals / active_intents / recent_intents / pending_follow_ups / pending_hypotheses / recent_facts / findings / completion_review：
   - 仅对 pending_follow_ups 中确有证据的普通 follow-up 用 resolve_follow_up；hypothesis_follow_ups 关联待验证假设，必须由 Worker 通过 submit_hypothesis_result 验收，绝不使用 resolve_follow_up；需要推进时用 resume_intent/add_intent，已有阴性/受阻证据且不再派发时忽略该 follow-up。
   - 有可执行新方向：用 add_intent，填写清晰的 summary、test_key，以及可选的 validation_hypothesis / validation_contract / stop_condition / new_evidence_ids / recheck。若填写 recheck，必须同时提供 kind（validation_gap|method_change|context_change）、reason、next_step（后两者各 10-2000 字符）。
   - 需要接续未完成意图：用 resume_intent，保留检查点并说明下一步。
   - 目标有充分 observed 事实或发现证明：用 prove_goal；测试阴性/条件不足用 resolve_goal。
   - 只有 completion_review.required=true 时，才可用 confirm_completion_review，并且必须使用快照中的 token 与完整逐项 dispositions；能推进时优先派发或续作。
   - 持续挖掘任务确无可执行方向时才用 finish_discovery；普通任务由目标与宿主收口，不要用 goal_met 结束本轮。
5. 允许的动作与参数（params 必须符合对应工具契约）：
   - add_intent: {"summary":"...","test_key":"稳定去重键","validation_hypothesis":{"statement":"...","context_key":"...","validation_plan":"...","acceptance_criteria":"...","rejection_criteria":"..."},"validation_contract":{"surface":"...","action":"...","invariant":"...","identity_context":"..."},"stop_condition":"...","new_evidence_ids":["fact:2445","finding:53"],"recheck":{"kind":"validation_gap|method_change|context_change","reason":"...","next_step":"..."}}；批量用 {"intents":[{...}]}。
   - resume_intent: {"intent_id":123,"reason":"...","next_step":"...","evidence_ids":[],"follow_up_ids":[]}
   - stop_queued_intent: {"intent_id":123,"reason":"..."}；仅适用于 state=open 且尚未认领的排队意图，running/paused 意图不要使用此动作，等待正常收口。
   - resolve_follow_up: {"fact_id":123,"reason":"...","evidence_ids":[1,2]}
   - prove_goal: {"goal_id":123,"evidence_id":456,"reason":"..."}
   - resolve_goal: {"goal_id":123,"evidence_id":456,"outcome":"tested_negative|blocked","reason":"..."}
   - confirm_completion_review: 使用快照 completion_review.token 与完整字段（reason、evidence_ids、goal_reviews；如需要还有 validation_dispositions / dispositions / hypothesis_dispositions）
   - finish_discovery: {"reason":"...","evidence_ids":[...],"coverage":[...],"dispositions":[...]}
   - record_hypothesis / dispatch_hypothesis：仅在确需独立登记或重派假设时使用，参数遵循字段名及快照中的 revision。
   - goal_met: {"reason":"..."}（仅终局确认，一般不用）
6. 不得编造事实 id、发现 id、证据 id 或目标 id；无法确定时只做有依据的动作，或返回空 actions 并说明等待条件。`;

const STRATEGY_GUIDANCE:Record<PlannerStrategy,string>={
  normal:'结合最新证据推进未达成目标。',
  compact:'上一轮未完成或没有产生有效动作，精简规划，最多提交两个尚未执行的最小检查。',
  single_gap:'本轮只聚焦一个未验证缺口，提交一个最小可执行检查。',
  alternate:'上一种规划未推进，请基于失败或已完成证据改换方法或独立方向，并说明与旧检查的区别。',
  evidence:'复核目标与证据缺口，优先提交验证前提、负对照或缺失证据的最小检查；有事实支持时证明目标，缺条件则如实记录。',
};
export function plannerStepPrompt(plan:PlannerPlan,state:Row):string{
  return [
    `【持续规划：${plan.strategy}】${STRATEGY_GUIDANCE[plan.strategy]} 近期规划恢复记录：${JSON.stringify(plan.history)}`,
    '【有界单步决策】以下是宿主确定性生成的紧凑状态快照。请一次性输出 JSON 决策对象（只输出 JSON，不要 Markdown，不要调用工具）。',
    JSON.stringify(state),
  ].join('\n');
}

function extractJsonObject(text:string):unknown{
  const trimmed=text.trim();
  if(!trimmed)throw new Error('规划模型返回空内容');
  const fenced=/```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidates=[fenced?.[1]?.trim(),trimmed].filter((v):v is string=>!!v);
  for(const candidate of candidates){
    try{return JSON.parse(candidate);}catch{/* try next candidate or balanced object */}
  }
  const start=trimmed.indexOf('{');
  if(start<0)throw new Error('规划模型输出不是 JSON 对象');
  let depth=0,inString=false,escaped=false;
  for(let i=start;i<trimmed.length;i++){
    const ch=trimmed[i];
    if(inString){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')inString=false;continue;}
    if(ch==='"')inString=true;
    else if(ch==='{')depth++;
    else if(ch==='}'){depth--;if(depth===0){try{return JSON.parse(trimmed.slice(start,i+1));}catch(error){throw new Error(`规划模型输出 JSON 无法解析: ${String((error as Error)?.message??error).slice(0,200)}`);}}}
  }
  throw new Error('规划模型输出 JSON 不完整');
}

export function parsePlannerDecision(text:string):PlannerStepDecision{
  const raw=extractJsonObject(text) as Row;
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('规划决策必须是 JSON 对象');
  const rawActions=Array.isArray(raw.actions)?raw.actions:[];
  if(rawActions.length>PLANNER_STEP_MAX_ACTIONS)throw new Error(`规划决策动作过多（${rawActions.length}>${PLANNER_STEP_MAX_ACTIONS}）`);
  let intentCount=0;const actions:PlannerStepAction[]=[];
  for(let i=0;i<rawActions.length;i++){
    const item=rawActions[i];
    if(!item||typeof item!=='object'||Array.isArray(item))throw new Error(`规划动作 #${i+1} 必须是对象`);
    const tool=String((item as Row).tool??'').trim();
    if(!ALLOWED_ACTIONS.has(tool))throw new Error(`规划动作 #${i+1} 使用了不允许的工具: ${tool||'<空>'}`);
    const rawParams=(item as Row).params;
    if(rawParams!==undefined&&(rawParams===null||typeof rawParams!=='object'||Array.isArray(rawParams)))throw new Error(`规划动作 #${i+1} params 必须是对象`);
    const params=(rawParams??{}) as Record<string,unknown>;
    if(tool==='add_intent'){
      const count=Array.isArray(params.intents)?params.intents.length:1;
      intentCount+=count;
      if(intentCount>PLANNER_STEP_MAX_INTENTS)throw new Error(`每轮最多提交 ${PLANNER_STEP_MAX_INTENTS} 个新意图`);
    }
    actions.push({tool,params});
  }
  return {summary:plannerClip(raw.summary??'',800),memory:plannerClip(raw.memory??'',800),actions};
}

export async function executePlannerStep(pool:Pool,taskId:number,rawDecision:PlannerStepDecision,ctx:ToolContext,gate:GateOptions={}):Promise<PlannerStepActionResults>{
  const checked=await preflightPlannerActions(pool,taskId,rawDecision);
  const validByIndex=new Map(checked.actions.map(item=>[item.index,item.action]));
  const failureByIndex=new Map(checked.failures.map(item=>[item.index,item]));
  const results:Row[]=[];
  let executed=0,failed=0;
  for(let index=0;index<rawDecision.actions.length;index++){
    const failure=failureByIndex.get(index);
    if(failure){
      failed++;
      results.push({action_index:index,tool:failure.tool,status:'blocked',error:plannerClip(`预检拒绝${failure.field?`（${failure.field}）`:''}：${failure.message}`,500)});
      continue;
    }
    const action=validByIndex.get(index);
    if(!action){failed++;continue;}
    if(ctx.signal?.aborted){results.push({action_index:index,tool:action.tool,status:'blocked',error:'本轮执行已取消'});failed++;continue;}
    try{
      const result=await runTool(pool,action.tool,action.params,ctx,gate);
      if(result.status==='executed')executed++;else failed++;
      results.push({action_index:index,tool:action.tool,status:result.status,
        ...(result.toolCallId?{tool_call_id:result.toolCallId}:{}),
        ...(result.error?{error:plannerClip(result.error,500)}:{}),
        ...(result.output!==undefined?{output:boundPlannerValue(result.output,900,260,6)}:{})});
    }catch(error){
      failed++;results.push({action_index:index,tool:action.tool,status:'error',error:plannerClip(error instanceof Error?error.message:String(error),500)});
    }
  }
  let invalid_signature:string|undefined,repeated_invalid=false;
  if(executed===0&&failed>0){
    invalid_signature=createHash('sha256').update(JSON.stringify(results.map(row=>({tool:row.tool,error:row.error??''})))).digest('hex').slice(0,24);
    const previous=(await pool.query("SELECT payload->>'invalid_signature' AS sig FROM business_events WHERE business_kind='task' AND business_id=$1 AND event_type='planner_step' AND payload ? 'invalid_signature' ORDER BY seq DESC LIMIT 1",[String(taskId)])).rows[0]?.sig;
    repeated_invalid=previous===invalid_signature;
  }
  return {results,executed,failed,invalid_signature,repeated_invalid};
}