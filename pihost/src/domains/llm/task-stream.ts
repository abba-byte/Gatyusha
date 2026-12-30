/** Task-safe replay around Pi's native provider stream. */
import type {AgentSession} from '@earendil-works/pi-coding-agent';
import type {AssistantMessage,AssistantMessageEvent} from '@earendil-works/pi-ai';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {setTimeout as delay} from 'node:timers/promises';
import {isQuotaExhausted} from './task-chain.ts';
import {isConcurrencyError} from './error-classification.ts';
import type {TaskModelResolver,TaskModelSelection} from './profile-runtime.ts';
import {profileCall,capturedCall} from './profile-wire.ts';
import {resolveOutputLimit} from './call-policy.ts';
type StreamFn=AgentSession['agent']['streamFunction'];
export interface RouterFailure {routerHandled:boolean;chainExhausted:boolean}
export function canonicalProviderError(error:string){return error.replace(/^(\d{3})\b/,'status $1');}
export function retryableStream(error:string){const s=canonicalProviderError(error).toLowerCase();return !isConcurrencyError(s)&&!isQuotaExhausted(s)&&!['too long','context length','context_length','maximum context','status 413'].some(x=>s.includes(x))&&!/status (400|401|403|404|422)\b/.test(s);}
function commits(ev:AssistantMessageEvent){switch(ev.type){case'text_delta':case'thinking_delta':case'toolcall_delta':return !!ev.delta;case'toolcall_start':case'done':return true;default:return false;}}
function emptyError(model:Parameters<StreamFn>[0],error:string,aborted=false):AssistantMessage{return {role:'assistant',content:[],api:model.api,provider:model.provider,model:model.id,usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:aborted?'aborted':'error',errorMessage:error,timestamp:Date.now()};}
export function taskStream(native:StreamFn,resolver:TaskModelResolver,reportFailure:(v:RouterFailure|undefined)=>void,onAttempt?:(s:TaskModelSelection,m:AssistantMessage,context:Parameters<StreamFn>[1],latencyMs:number,capture?:import('./profile-wire.ts').WireCapture)=>Promise<void>,invoke?:(s:TaskModelSelection,model:Parameters<StreamFn>[0],context:Parameters<StreamFn>[1],options:Parameters<StreamFn>[2],wire:import('./profile-wire.ts').WireCaptureHolder)=>ReturnType<StreamFn>,onActivity?:()=>void):StreamFn {
 return (initial,context,options)=>{
  const out=createAssistantMessageEventStream();
  reportFailure(undefined);
  void(async()=>{let model=initial,hasCommittedOutput=false;
   const deadlineMs=Math.max(50,Number(process.env.GATYUSHA_LLM_CALL_DEADLINE_MS)||300_000);
   const idleMs=Math.max(50,Number(process.env.GATYUSHA_LLM_STREAM_IDLE_MS)||120_000);
   const abort=new AbortController();let abortMessage='';let idleTimer:NodeJS.Timeout|undefined;
   const abortWith=(message:string)=>{if(!abort.signal.aborted){abortMessage=message;abort.abort(new Error(message));}};
   const clearIdle=()=>{if(idleTimer){clearTimeout(idleTimer);idleTimer=undefined;}};
   const armIdle=()=>{clearIdle();idleTimer=setTimeout(()=>abortWith(`LLM stream idle timeout (${idleMs}ms)`),idleMs);onActivity?.();};
   let totalTimer:NodeJS.Timeout|undefined;
   const armTotal=()=>{if(totalTimer)clearTimeout(totalTimer);totalTimer=setTimeout(()=>abortWith(`LLM request deadline exceeded (${deadlineMs}ms)`),deadlineMs);};
   const touch=()=>{armTotal();armIdle();};
   armTotal();
   const cleanup=()=>{clearIdle();if(totalTimer){clearTimeout(totalTimer);totalTimer=undefined;}};
   const baseSignal=options?.signal;
   const callOptions={...options,signal:baseSignal?AbortSignal.any([baseSignal,abort.signal]):abort.signal};
   const abortError=()=>new Error(abortMessage||`LLM request deadline exceeded (${deadlineMs}ms)`);
   try{for(;;){if(callOptions.signal.aborted)throw abortError();const selected=await resolver.current();model=selected.model;
    const p=selected.profile,policyRaw=(await resolver.pool.query("SELECT value FROM app_settings WHERE key='llm.retry_policy'")).rows[0]?.value;
    let policy:Record<string,any>={};try{policy=JSON.parse(policyRaw??'{}');}catch{}
    const override=p?.retry??{},streamCount=override.stream?.attempts||policy.stream?.attempts||2,interval=override.stream?.interval_ms||policy.stream?.interval_ms||0;
    const connect=override.connect?.attempts||policy.connect?.attempts||3;
    let committed=false,pending:AssistantMessageEvent[]=[],failure:AssistantMessage|undefined,connectAttempt=0,streamAttempt=0;
    for(;;){
     committed=false;pending=[];failure=undefined;const start=Date.now();const wire:import('./profile-wire.ts').WireCaptureHolder={touch};
     armIdle();
     // API key belongs to this immutable selection; parallel profile edits cannot
     // make an already selected request borrow another profile's credentials.
     const direct=!invoke||selected.source==='task_chain'||!p;
     const requestOptions=direct&&p?{...callOptions,apiKey:p.api_key,maxTokens:resolveOutputLimit(p.max_tokens,callOptions?.maxTokens),maxRetries:0,
      headers:{...callOptions?.headers,...(p.session_header_key?{[p.session_header_key]:callOptions?.sessionId??''}:{})}}:{...callOptions,maxRetries:0};
     const stream=await (direct&&p?profileCall(native,resolver.pool,p,model,context,requestOptions,undefined,wire):!p?capturedCall(native,model,context,requestOptions,wire):invoke?invoke(selected,model,context,requestOptions,wire):native(model,context,requestOptions));
     const terminal:AssistantMessageEvent[]=[];
     for await(const event of stream){
      armIdle();
      if(event.type==='error'){failure=event.error;break;}
      if(!committed&&!commits(event)){pending.push(event);continue;}
      if(!committed){for(const prior of pending)out.push(prior);pending=[];committed=true;hasCommittedOutput=true;}
      if(event.type==='done')terminal.push(event);else out.push(event);
     }
     clearIdle();
     let result=failure??await stream.result();
     if(abort.signal.aborted&&!baseSignal?.aborted)result={...result,stopReason:'error',errorMessage:abortError().message};
     await onAttempt?.(selected,result,context,Date.now()-start,wire.capture);
     if(result.stopReason!=='error'){cleanup();for(const prior of pending)out.push(prior);for(const event of terminal)out.push(event);out.end(result);return;}
     failure=result;
     // SDK connect retry is suppressed so explicit quota 429 cannot consume the
     // backup's budget in the first SDK before the router sees its body.
     if(!committed&&!callOptions.signal.aborted&&!wire.retryExhausted&&retryableStream(failure.errorMessage??'')){
      const connecting=pending.length===0,connectInterval=override.connect?.interval_ms||policy.connect?.interval_ms||0;
      if(connecting&&connectAttempt<Math.max(0,connect)){const wait=connectInterval||Math.min(500*2**connectAttempt,4000);connectAttempt++;touch();await delay(wait,undefined,{signal:callOptions.signal});continue;}
      if(streamAttempt<Math.max(0,streamCount)){const wait=interval||Math.min(500*2**streamAttempt,4000);streamAttempt++;connectAttempt=0;touch();await delay(wait,undefined,{signal:callOptions.signal});continue;}
     }break;
    }
    const reason=failure?.errorMessage??'provider stream failed';
    if(!callOptions.signal.aborted&&selected.chainProfile&&isQuotaExhausted(canonicalProviderError(reason))){
     const transition=await resolver.chains.exhaust(resolver.taskId,selected.chainProfile,selected.revision,reason);
     if(!committed&&(transition.stale||transition.next_profile_id)){touch();continue;}
     reportFailure({routerHandled:true,chainExhausted:transition.chain_exhausted});
     const err={...failure!,errorMessage:transition.chain_exhausted?`task ${resolver.taskId} LLM profile chain exhausted: ${reason}`:reason};for(const prior of pending)out.push(prior);cleanup();out.push({type:'error',reason:err.stopReason==='aborted'?'aborted':'error',error:err});out.end(err);return;
    }
    for(const prior of pending)out.push(prior);out.push({type:'error',reason:failure!.stopReason==='aborted'?'aborted':'error',error:failure!});cleanup();out.end(failure);return;
   }}catch(e){cleanup();const error=emptyError(model,abort.signal.aborted&&!baseSignal?.aborted?abortError().message:(e as Error).message||String(e),!!baseSignal?.aborted);if(hasCommittedOutput||error.errorMessage?.includes('LLM profile chain exhausted'))reportFailure({routerHandled:true,chainExhausted:!!error.errorMessage?.includes('LLM profile chain exhausted')});out.push({type:'error',reason:error.stopReason==='aborted'?'aborted':'error',error});out.end(error);}
  })();return out;
 };
}
