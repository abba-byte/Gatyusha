import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {taskStream,retryableStream} from '../src/domains/llm/task-stream.ts';

const profile={id:1,name:'fixture',format:'anthropic',model:'fixture-model',api_key:'k',base_url:'https://gateway.invalid',proxy:'',context_window_k:0,max_tokens:0,max_tokens_field:'',thinking_type:'',reasoning_effort:'',streaming:true,session_header_key:'',retry:{},is_default:true,priority:0,pool_exclude:false,rate_per_second:0,rate_per_minute:0} as any;

test('capacity failures are surfaced to the host instead of retried inside the stream',()=>{
 assert.equal(retryableStream('gateway_concurrency_limit: Concurrency limit exceeded for user'),false);
 assert.equal(retryableStream('gateway_concurrency_limit: endpoint queue timeout after 30000ms'),false);
 assert.equal(retryableStream('503 Service temporarily unavailable'),true);
});

test('a hanging model stream is terminated by the hard call deadline',async()=>{
 const previous=process.env.GATYUSHA_LLM_CALL_DEADLINE_MS;process.env.GATYUSHA_LLM_CALL_DEADLINE_MS='60';
 try{
  const model={api:'fixture',provider:'fixture',id:'fixture-model'} as any;
  const resolver={current:async()=>({model,profile,source:'profile'}),pool:{query:async()=>({rows:[]})}} as any;
  const started=Date.now();
  const streamFn=taskStream((()=>{throw new Error('native must not be used');}) as any,resolver,()=>{},undefined,(_selection:any,_model:any,_context:any,options:any)=>{
   const out=createAssistantMessageEventStream();
   const finish=(aborted:boolean)=>{
    const message={role:'assistant',content:[],api:'fixture',provider:'fixture',model:'fixture-model',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:aborted?'aborted':'error',errorMessage:aborted?'aborted':'stuck',timestamp:Date.now()};
    out.push({type:'error',reason:aborted?'aborted':'error',error:message} as any);out.end(message as any);
   };
   if(options.signal?.aborted)finish(true);else options.signal?.addEventListener('abort',()=>finish(true),{once:true});
   return out;
  });
  const stream=await (streamFn as any)(model,{messages:[],systemPrompt:''},{});
  const result=await stream.result() as any;
  assert.equal(result.stopReason,'error');
  assert.match(String(result.errorMessage),/deadline exceeded/i);
  assert.ok(Date.now()-started<1000,'deadline must abort promptly');
 }finally{if(previous===undefined)delete process.env.GATYUSHA_LLM_CALL_DEADLINE_MS;else process.env.GATYUSHA_LLM_CALL_DEADLINE_MS=previous;}
});
test('a stream with no progress is cut by the idle timeout before the total deadline',async()=>{
 const prevTotal=process.env.GATYUSHA_LLM_CALL_DEADLINE_MS,prevIdle=process.env.GATYUSHA_LLM_STREAM_IDLE_MS;
 process.env.GATYUSHA_LLM_CALL_DEADLINE_MS='5000';process.env.GATYUSHA_LLM_STREAM_IDLE_MS='50';
 try{
  const model={api:'fixture',provider:'fixture',id:'fixture-model'} as any;
  const resolver={current:async()=>({model,profile,source:'profile'}),pool:{query:async()=>({rows:[]})}} as any;
  const streamFn=taskStream((()=>{throw new Error('native must not be used');}) as any,resolver,()=>{},undefined,(_s:any,_m:any,_c:any,options:any)=>{
   const out=createAssistantMessageEventStream();
   const finish=()=>{const message={role:'assistant',content:[],api:'fixture',provider:'fixture',model:'fixture-model',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'aborted',errorMessage:'aborted',timestamp:Date.now()};out.push({type:'error',reason:'aborted',error:message} as any);out.end(message as any);};
   if(options.signal?.aborted)finish();else options.signal?.addEventListener('abort',finish,{once:true});
   return out;
  });
  const started=Date.now();
  const stream=await (streamFn as any)(model,{messages:[],systemPrompt:''},{});
  const result=await stream.result() as any;
  assert.equal(result.stopReason,'error');
  assert.match(String(result.errorMessage),/stream idle timeout/i);
  assert.ok(Date.now()-started<1000);
 }finally{
  if(prevTotal===undefined)delete process.env.GATYUSHA_LLM_CALL_DEADLINE_MS;else process.env.GATYUSHA_LLM_CALL_DEADLINE_MS=prevTotal;
  if(prevIdle===undefined)delete process.env.GATYUSHA_LLM_STREAM_IDLE_MS;else process.env.GATYUSHA_LLM_STREAM_IDLE_MS=prevIdle;
 }
});

test('model-layer retry progress resets stream idle timer and reports activity',async()=>{
 const prevIdle=process.env.GATYUSHA_LLM_STREAM_IDLE_MS;process.env.GATYUSHA_LLM_STREAM_IDLE_MS='50';
 try{
  const model={api:'fixture',provider:'fixture',id:'fixture-model'} as any;
  const resolver={current:async()=>({model,profile,source:'profile'}),pool:{query:async()=>({rows:[]})}} as any;
  let activity=0;
  const streamFn=taskStream((()=>{throw new Error('native must not be used');}) as any,resolver,()=>{},undefined,(_s:any,_m:any,_c:any,_o:any,wire:any)=>{
   const out=createAssistantMessageEventStream();
   setTimeout(()=>wire.touch?.(),25);
   setTimeout(()=>wire.touch?.(),50);
   setTimeout(()=>{const message={role:'assistant',content:[{type:'text',text:'ok'}],api:'fixture',provider:'fixture',model:'fixture-model',usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}},stopReason:'stop',timestamp:Date.now()};out.push({type:'done',reason:'stop',message} as any);out.end(message as any);},75);
   return out;
  },()=>{activity+=1;});
  const stream=await (streamFn as any)(model,{messages:[],systemPrompt:''},{});
  const result=await stream.result() as any;
  assert.equal(result.stopReason,'stop','scheduler retry progress must prevent idle abort');
  assert.ok(activity>=2,'scheduler progress callback must be invoked');
 }finally{if(prevIdle===undefined)delete process.env.GATYUSHA_LLM_STREAM_IDLE_MS;else process.env.GATYUSHA_LLM_STREAM_IDLE_MS=prevIdle;}
});
