import type {Pool} from 'pg';

export type PlannerRefKind='goal'|'intent'|'fact'|'finding'|'hypothesis';

export interface PlannerStepActionLike{tool:string;params:Record<string,unknown>}
export interface PlannerDecisionLike{summary:string;memory:string;actions:PlannerStepActionLike[]}

/** Planner 动作参数校验失败：与“任务没有可执行方向”的空转区分开。 */
export class PlannerStepValidationError extends Error{
  constructor(public tool:string,public actionIndex:number,public field:string,message:string){
    super(message);this.name='PlannerStepValidationError';
  }
}

const REF_RE=/^(goal|intent|fact|finding|hypothesis):(\d+)$/;
const KINDS:PlannerRefKind[]=['goal','intent','fact','finding','hypothesis'];

export function typedPlannerRef(kind:PlannerRefKind,id:number|string):string{
  return `${kind}:${Number(id)}`;
}

function preview(value:unknown):string{
  try{return JSON.stringify(value).slice(0,80);}catch{return String(value).slice(0,80);}
}

export function parsePlannerRef(value:unknown,expected:readonly PlannerRefKind[],field:string,tool='planner',actionIndex=0):{id:number;declared?:PlannerRefKind}{
  if(typeof value==='number'&&Number.isSafeInteger(value)&&value>0)return {id:value};
  if(typeof value==='string'){
    const trimmed=value.trim();
    if(/^\d+$/.test(trimmed)&&Number.isSafeInteger(Number(trimmed))&&Number(trimmed)>0)return {id:Number(trimmed)};
    const match=REF_RE.exec(trimmed);
    if(match){
      const declared=match[1] as PlannerRefKind,id=Number(match[2]);
      if(!Number.isSafeInteger(id)||id<=0)throw new PlannerStepValidationError(tool,actionIndex,field,`${field} 非法：${trimmed} 不是有效节点引用`);
      if(!expected.includes(declared))throw new PlannerStepValidationError(tool,actionIndex,field,`${field} 非法：${trimmed} 是 ${declared}，只能使用 ${expected.join('/')} 引用`);
      return {id,declared};
    }
    throw new PlannerStepValidationError(tool,actionIndex,field,`${field} 引用了非法值 ${preview(value)}，请使用 ${expected.map(kind=>`${kind}:<id>`).join(' | ')}`);
  }
  throw new PlannerStepValidationError(tool,actionIndex,field,`${field} 必须是 ${expected.join('/')} 节点引用`);
}

interface RefUse{
  tool:string;actionIndex:number;field:string;expected:PlannerRefKind[];
  holder:Record<string,unknown>|unknown[];key:string;id:number;declared?:PlannerRefKind;
}

const asObject=(value:unknown):Record<string,any>|undefined=>
  value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:undefined;
const asArray=(value:unknown):unknown[]=>Array.isArray(value)?value:[];

/**
 * Planner 输出的 typed refs（fact:2445 / intent:2451 / ...）在执行前被确定性归一化为数字 id，
 * 并按实际图节点类型做预检。任何非法引用在产生副作用之前整轮拒绝。
 */
export async function preflightPlannerDecision<T extends PlannerDecisionLike>(pool:Pool,taskId:number,decision:T):Promise<T>{
  const normalized=JSON.parse(JSON.stringify(decision)) as T;
  const uses:RefUse[]=[];

  const rewrite=(holder:Record<string,any>|any[],key:string,expected:PlannerRefKind[],tool:string,actionIndex:number,field:string)=>{
    const value=(holder as any)[key];
    if(value===undefined||value===null)return;
    if(Array.isArray(value)){
      for(let i=0;i<value.length;i++){
        const parsed=parsePlannerRef(value[i],expected,`${field}[${i}]`,tool,actionIndex);
        uses.push({tool,actionIndex,field:`${field}[${i}]`,expected,holder:value,key:String(i),id:parsed.id,declared:parsed.declared});
      }
      return;
    }
    const parsed=parsePlannerRef(value,expected,field,tool,actionIndex);
    uses.push({tool,actionIndex,field,expected,holder,key,id:parsed.id,declared:parsed.declared});
  };

  normalized.actions.forEach((action,actionIndex)=>{
    const tool=action.tool,params=asObject(action.params);
    if(!params)return;
    switch(tool){
      case 'add_intent':{
        const items=Array.isArray(params.intents)&&params.intents.length?params.intents: [params];
        for(const item of items){
          const entry=asObject(item);if(!entry)continue;
          rewrite(entry,'new_evidence_ids',['fact','finding'],tool,actionIndex,'new_evidence_ids');
          rewrite(entry,'parent_ids',['fact','finding'],tool,actionIndex,'parent_ids');
          rewrite(entry,'follow_up_ids',['fact'],tool,actionIndex,'follow_up_ids');
          const hypothesis=asObject(entry.validation_hypothesis);
          if(hypothesis)rewrite(hypothesis,'basis_evidence_ids',['fact','finding'],tool,actionIndex,'validation_hypothesis.basis_evidence_ids');
          const recheck=asObject(entry.recheck);
          if(recheck)rewrite(recheck,'evidence_ids',['fact','finding'],tool,actionIndex,'recheck.evidence_ids');
          const decision=asObject(entry.decision);
          if(decision)rewrite(decision,'basis_fact_ids',['fact'],tool,actionIndex,'decision.basis_fact_ids');
        }
        break;
      }
      case 'resume_intent':
        rewrite(params,'intent_id',['intent'],tool,actionIndex,'intent_id');
        rewrite(params,'evidence_ids',['fact','finding'],tool,actionIndex,'evidence_ids');
        rewrite(params,'follow_up_ids',['fact'],tool,actionIndex,'follow_up_ids');
        break;
      case 'stop_queued_intent':
        rewrite(params,'intent_id',['intent'],tool,actionIndex,'intent_id');
        break;
      case 'resolve_follow_up':
        rewrite(params,'fact_id',['fact'],tool,actionIndex,'fact_id');
        rewrite(params,'evidence_ids',['fact','finding'],tool,actionIndex,'evidence_ids');
        break;
      case 'prove_goal':
      case 'resolve_goal':
        rewrite(params,'goal_id',['goal'],tool,actionIndex,'goal_id');
        rewrite(params,'evidence_id',['fact','finding'],tool,actionIndex,'evidence_id');
        break;
      case 'confirm_completion_review':
        rewrite(params,'evidence_ids',['fact','finding'],tool,actionIndex,'evidence_ids');
        for(const item of asArray(params.goal_reviews)){
          const entry=asObject(item);if(!entry)continue;
          rewrite(entry,'goal_id',['goal'],tool,actionIndex,'goal_reviews.goal_id');
          rewrite(entry,'evidence_ids',['fact','finding'],tool,actionIndex,'goal_reviews.evidence_ids');
        }
        for(const item of asArray(params.validation_dispositions)){
          const entry=asObject(item);if(!entry)continue;
          rewrite(entry,'finding_id',['finding'],tool,actionIndex,'validation_dispositions.finding_id');
          rewrite(entry,'evidence_ids',['fact','finding'],tool,actionIndex,'validation_dispositions.evidence_ids');
        }
        for(const item of asArray(params.dispositions)){
          const entry=asObject(item);if(!entry)continue;
          rewrite(entry,'intent_id',['intent'],tool,actionIndex,'dispositions.intent_id');
        }
        for(const item of asArray(params.hypothesis_dispositions)){
          const entry=asObject(item);if(!entry)continue;
          rewrite(entry,'hypothesis_id',['hypothesis'],tool,actionIndex,'hypothesis_dispositions.hypothesis_id');
          rewrite(entry,'evidence_ids',['fact','finding'],tool,actionIndex,'hypothesis_dispositions.evidence_ids');
        }
        break;
      case 'finish_discovery':
        rewrite(params,'evidence_ids',['fact','finding'],tool,actionIndex,'evidence_ids');
        for(const item of asArray(params.dispositions)){
          const entry=asObject(item);if(!entry)continue;
          rewrite(entry,'intent_id',['intent'],tool,actionIndex,'dispositions.intent_id');
        }
        break;
      case 'record_hypothesis':
        rewrite(params,'basis_evidence_ids',['fact','finding'],tool,actionIndex,'basis_evidence_ids');
        break;
      case 'dispatch_hypothesis':
        rewrite(params,'hypothesis_id',['hypothesis'],tool,actionIndex,'hypothesis_id');
        rewrite(params,'intent_id',['intent'],tool,actionIndex,'intent_id');
        break;
      default:
        break;
    }
  });

  if(uses.length){
    const ids=[...new Set(uses.map(use=>use.id))];
    const kinds=new Map<number,string>();
    const graph=await pool.query('SELECT id,kind FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[])',[taskId,ids]);
    for(const row of graph.rows)kinds.set(Number(row.id),String(row.kind));
    if(uses.some(use=>use.expected.includes('hypothesis'))){
      const hypothesisIds=[...new Set(uses.filter(use=>use.expected.includes('hypothesis')).map(use=>use.id))];
      const hypotheses=await pool.query('SELECT id FROM task_hypotheses WHERE task_id=$1 AND id=ANY($2::bigint[])',[taskId,hypothesisIds]);
      for(const row of hypotheses.rows)if(!kinds.has(Number(row.id)))kinds.set(Number(row.id),'hypothesis');
    }
    for(const use of uses){
      const actual=kinds.get(use.id);
      if(!actual)throw new PlannerStepValidationError(use.tool,use.actionIndex,use.field,`${use.field} 引用了不存在或不属于本任务的节点 ${use.id}`);
      if(!use.expected.includes(actual as PlannerRefKind))throw new PlannerStepValidationError(use.tool,use.actionIndex,use.field,`${use.field} 非法：${use.id} 实际是 ${actual}，只能使用 ${use.expected.join('/')} 引用`);
      (use.holder as any)[use.key]=use.id;
    }
  }
  for(let actionIndex=0;actionIndex<normalized.actions.length;actionIndex++){
    const action=normalized.actions[actionIndex]!,params=asObject(action.params);
    if(!params)continue;
    if(action.tool==='add_intent'){
      const items=Array.isArray(params.intents)&&params.intents.length?params.intents:[params];
      for(const item of items){
        const entry=asObject(item);if(!entry||entry.recheck===undefined)continue;
        const recheck=asObject(entry.recheck);
        const kind=String(recheck?.kind??''),reason=String(recheck?.reason??'').trim(),nextStep=String(recheck?.next_step??'').trim();
        if(!recheck||!['validation_gap','method_change','context_change'].includes(kind)||reason.length<10||reason.length>2000||nextStep.length<10||nextStep.length>2000){
          throw new PlannerStepValidationError(action.tool,actionIndex,'recheck',`add_intent.recheck 缺少有效字段：必须提供 kind=validation_gap|method_change|context_change、reason、next_step（reason/next_step 各 10-2000 字符）；当前 kind=${preview(kind)}`);
        }
      }
    }
    if(action.tool==='stop_queued_intent'){
      const intentId=Number(params.intent_id);
      if(!Number.isSafeInteger(intentId)||intentId<=0)throw new PlannerStepValidationError(action.tool,actionIndex,'intent_id','intent_id 必须是有效的 intent:<id>');
      const target=(await pool.query("SELECT id,state,claimed_by FROM exploration_nodes WHERE task_id=$1 AND id=$2 AND kind='intent'",[taskId,intentId])).rows[0];
      if(!target)throw new PlannerStepValidationError(action.tool,actionIndex,'intent_id',`intent:${intentId} 不存在或不属于当前任务`);
      if(String(target.state)!=='open'||target.claimed_by){
        throw new PlannerStepValidationError(action.tool,actionIndex,'intent_id',`intent:${intentId} 当前 state=${target.state}${target.claimed_by?`，claimed_by=${target.claimed_by}`:''}；stop_queued_intent 仅适用于尚未认领的 open 排队意图，running 意图不能由此工具停止，请等待正常收口，不要重复调用该动作`);
      }
    }
  }
  return normalized;
}

export interface PlannerActionPreflightFailure{index:number;tool:string;field?:string;message:string}
export interface PlannerActionPreflightResult{
  actions:Array<{index:number;action:PlannerStepActionLike}>;
  failures:PlannerActionPreflightFailure[];
}

/** 动作级预检：单个动作非法只隔离该动作，不再让同轮其他合法动作一起失败。 */
export async function preflightPlannerActions(pool:Pool,taskId:number,decision:PlannerDecisionLike):Promise<PlannerActionPreflightResult>{
  const actions:Array<{index:number;action:PlannerStepActionLike}>=[];
  const failures:PlannerActionPreflightFailure[]=[];
  for(let index=0;index<decision.actions.length;index++){
    const action=decision.actions[index]!;
    try{
      const single=await preflightPlannerDecision(pool,taskId,{summary:decision.summary,memory:decision.memory,actions:[action]});
      actions.push({index,action:single.actions[0]!});
    }catch(error){
      if(error instanceof PlannerStepValidationError){
        failures.push({index,tool:action.tool,field:error.field,message:error.message});
      }else throw error;
    }
  }
  return {actions,failures};
}