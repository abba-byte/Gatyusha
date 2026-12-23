import {createHash} from 'node:crypto';

export type ContextSourcePolicy='task'|'intent'|'owned'|'snapshot'|'none';
/** All ownership fields come from the host, never tool arguments. */
export interface ContextScope {
  taskId?:number;conversationId?:number;role:string;businessId:string;sessionId:string;intentId?:number;attempt?:number;
  sourcePolicy:ContextSourcePolicy;
}
export interface ContextDocumentInput {sourceKey:string;sourceKind:string;text:string;metadata?:Record<string,unknown>}
export interface ContextReference {ref:string;version:string;characters:number;source_key:string;source_kind:string}
export interface ContextCheckpointState {
  stage:string;next_steps:string[];unknown_actions:string[];evidence_refs:string[];
  analyzed_refs?:string[];executed_receipts?:string[];hypothesis_versions?:string[];
}
export interface ContextCheckpointHost {
  pinnedTools?:Record<string,string>;
  /** tool: refs the host could not resolve; reported back to the model, never persisted. */
  droppedTools?:string[];
  messageWatermark:number;messageFingerprint:string;authorityFingerprint?:string;intentAttempt?:number;coveredMessages?:number;
}
export type ContextDB=Pick<import('pg').Pool,'query'>;
export type ContextRow=Record<string,any>;
export function contextHash(value:unknown):string {
  return createHash('sha256').update(JSON.stringify(value,(_key,item)=>{
    if(item&&typeof item==='object'&&!Array.isArray(item)&&!(item instanceof Date))return Object.fromEntries(Object.entries(item).sort(([a],[b])=>a.localeCompare(b)));
    return item;
  })).digest('hex');
}
export function contextScopeKey(scope:ContextScope):string {
  if(!scope.role||!scope.businessId||!scope.sessionId||!['task','intent','owned','snapshot','none'].includes(scope.sourcePolicy))throw new Error('Invalid host context ownership');
  if(scope.taskId!==undefined&&(!Number.isSafeInteger(scope.taskId)||scope.taskId<=0))throw new Error('Invalid context task');
  if(scope.conversationId!==undefined&&(!Number.isSafeInteger(scope.conversationId)||scope.conversationId<=0))throw new Error('Invalid context conversation');
  return contextHash([scope.taskId??null,scope.conversationId??null,scope.role,scope.businessId,scope.intentId??null,scope.sourcePolicy]);
}
export function missingContextTable(error:unknown):boolean{return (error as {code?:string})?.code==='42P01';}
