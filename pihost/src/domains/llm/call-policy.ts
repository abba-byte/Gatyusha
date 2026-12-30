import {AsyncLocalStorage} from 'node:async_hooks';

export interface CallContextPolicy {
  role:string;
  stage:string;
  /** Owning task for task-level model scheduler progress. */
  taskId?:number;
  /** A stage target, not permission to exceed the configured model/profile cap. */
  outputTokens?:number;
  reasoningEffort?:string;
  thinkingType?:string;
  /** Explicit profile choices remain authoritative unless an administrator opts in. */
  allowReasoningOverride?:boolean;
  worksetBytes?:number;
  historyBytes?:number;
  projectedHistoryBytes?:number;
  indexedCharacters?:number;
  endpointTokensPerMinute?:number;
}
export interface ContextRuntimePolicy {
  mode?:'shadow'|'active';
  roles?:Record<string,'shadow'|'active'>;
  keepRecentMessages?:number;
  softCharacters?:number;
  allowReasoningOverride?:boolean;
  endpointTokensPerMinute?:number;
  stages?:Record<string,{outputTokens?:number;reasoningEffort?:string;thinkingType?:string}>;
}
export function contextMode(role:string,config?:ContextRuntimePolicy){
  return (config?.roles?.[role]??config?.mode??'active')==='active'?'active':'shadow';
}
export function stagePolicy(stage:string,config?:ContextRuntimePolicy){
  const chosen=config?.stages?.[stage]??(['routine','formatting'].includes(stage)?{outputTokens:2048}:{});
  return {...(positive(chosen.outputTokens)?{outputTokens:positive(chosen.outputTokens)}:{}),
    ...(typeof chosen.reasoningEffort==='string'&&chosen.reasoningEffort.trim()?{reasoningEffort:chosen.reasoningEffort.trim()}:{}),
    ...(typeof chosen.thinkingType==='string'&&chosen.thinkingType.trim()?{thinkingType:chosen.thinkingType.trim()}:{}),
    allowReasoningOverride:config?.allowReasoningOverride===true};
}
const policies=new AsyncLocalStorage<CallContextPolicy>();
export function withCallContext<T>(policy:CallContextPolicy,run:()=>T):T{return policies.run({...policy},run);}
export function currentCallContext(){return policies.getStore();}
const positive=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)&&value>0?Math.floor(value):undefined;
/** A profile is a ceiling, not a reason to discard a smaller explicit call budget. */
export function resolveOutputLimit(profile:unknown,requested:unknown,stage:unknown=currentCallContext()?.outputTokens):number|undefined{
  const values=[profile,requested,stage].map(positive).filter((n):n is number=>n!==undefined);
  return values.length?Math.min(...values):undefined;
}
export function effectiveCallControls(profile:{max_tokens?:number;thinking_type?:string;reasoning_effort?:string}|undefined,requested?:{maxTokens?:number}){
  const policy=currentCallContext();
  const profileThinking=profile?.thinking_type??'',profileEffort=profile?.reasoning_effort??'';
  return {maxTokens:resolveOutputLimit(profile?.max_tokens,requested?.maxTokens),
    thinkingType:policy?.thinkingType&&(!profileThinking||policy.allowReasoningOverride)?policy.thinkingType:profileThinking,
    reasoningEffort:policy?.reasoningEffort&&(!profileEffort||policy.allowReasoningOverride)?policy.reasoningEffort:profileEffort,
    source:policy?.outputTokens?'stage_and_configured_ceilings':requested?.maxTokens?'call_and_profile_ceilings':'profile_or_provider_default'};
}
