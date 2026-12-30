import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createAssistantMessageEventStream} from '@earendil-works/pi-ai/utils/event-stream';
import {profileCall} from '../src/domains/llm/profile-wire.ts';

const profile={id:1,name:'fixture',format:'anthropic',model:'fixture-model',api_key:'k',base_url:'https://gateway.invalid',proxy:'',context_window_k:0,max_tokens:0,max_tokens_field:'',thinking_type:'',reasoning_effort:'',streaming:true,session_header_key:'',retry:{},is_default:true,priority:0,pool_exclude:false,rate_per_second:0,rate_per_minute:0} as any;
const model={api:'anthropic-messages',provider:'fixture',id:'fixture-model'} as any;
const usage={input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};
const errorMessage=(text:string)=>({role:'assistant',content:[],api:'anthropic-messages',provider:'fixture',model:'fixture-model',usage,stopReason:'error',errorMessage:text,timestamp:Date.now()} as any);
const okMessage={role:'assistant',content:[{type:'text',text:'ok'}],api:'anthropic-messages',provider:'fixture',model:'fixture-model',usage,stopReason:'stop',timestamp:Date.now()} as any;

test('upstream 503 is retried inside profileCall and does not surface intermediate errors',async()=>{
 let calls=0;
 const native:any=()=>{calls++;const out=createAssistantMessageEventStream();queueMicrotask(()=>{
  if(calls<3){const message=errorMessage('HTTP 503: 503 {"error":{"message":"Service temporarily unavailable","type":"api_error"}}');out.push({type:'error',reason:'error',error:message});out.end(message);}
  else{out.push({type:'done',reason:'stop',message:okMessage});out.end(okMessage);}
 });return out;};
 const holder:any={};
 const stream=profileCall(native,{} as any,profile,model,{messages:[],systemPrompt:''},{}, {transient:{attempts:2,interval_ms:1}},holder);
 const events:any[]=[];for await(const event of stream)events.push(event);
 const result=await stream.result() as any;
 assert.equal(calls,3,'two transient failures should be absorbed by model scheduler');
 assert.equal(result.stopReason,'stop');
 assert.equal(events.some(event=>event.type==='error'),false,'role sees no intermediate 503');
 assert.notEqual(holder.retryExhausted,true);
});

test('after 10 transient retries the scheduler returns one final failure and marks retries exhausted',async()=>{
 let calls=0;
 const native:any=()=>{calls++;const out=createAssistantMessageEventStream();queueMicrotask(()=>{
  const message=errorMessage('HTTP 503: 503 {"error":{"message":"Service temporarily unavailable","type":"api_error"}}');out.push({type:'error',reason:'error',error:message});out.end(message);
 });return out;};
 const holder:any={};
 const stream=profileCall(native,{} as any,profile,model,{messages:[],systemPrompt:''},{}, {transient:{attempts:10,interval_ms:1}},holder);
 const events:any[]=[];for await(const event of stream)events.push(event);
 const result=await stream.result() as any;
 assert.equal(calls,11,'initial attempt plus ten scheduler retries');
 assert.equal(result.stopReason,'error');
 assert.match(String(result.errorMessage),/503/);
 assert.equal(events.filter(event=>event.type==='error').length,1,'only the final failure reaches the role');
 assert.equal(holder.retryExhausted,true);
});

test('capacity and admission queue errors are retried inside profileCall without reaching the role',async()=>{
 let calls=0;
 const native:any=()=>{calls++;const out=createAssistantMessageEventStream();queueMicrotask(()=>{
  if(calls<3){const message=errorMessage('HTTP 503: gateway_concurrency_limit: endpoint queue timeout after 30000ms');out.push({type:'error',reason:'error',error:message});out.end(message);}
  else{out.push({type:'done',reason:'stop',message:okMessage});out.end(okMessage);}
 });return out;};
 const holder:any={};
 const stream=profileCall(native,{} as any,profile,model,{messages:[],systemPrompt:''},{}, {transient:{attempts:2,interval_ms:1}},holder);
 const events:any[]=[];for await(const event of stream)events.push(event);
 const result=await stream.result() as any;
 assert.equal(calls,3,'capacity retries stay inside the model scheduler');
 assert.equal(result.stopReason,'stop');
 assert.equal(events.some(event=>event.type==='error'),false,'role sees no intermediate capacity error');
 assert.notEqual(holder.retryExhausted,true);
});

test('locally timed-out admission waits are retried inside profileCall',async()=>{
 let calls=0;
 const native:any=()=>{calls++;if(calls<2)throw new Error('gateway_concurrency_limit: endpoint queue timeout after 30000ms');const out=createAssistantMessageEventStream();queueMicrotask(()=>{out.push({type:'done',reason:'stop',message:okMessage});out.end(okMessage);});return out;};
 const holder:any={};
 const stream=profileCall(native,{} as any,profile,model,{messages:[],systemPrompt:''},{}, {transient:{attempts:2,interval_ms:1}},holder);
 const events:any[]=[];for await(const event of stream)events.push(event);
 const result=await stream.result() as any;
 assert.equal(calls,2,'admission timeout is absorbed by one scheduler retry');
 assert.equal(result.stopReason,'stop');
 assert.equal(events.some(event=>event.type==='error'),false,'role sees no intermediate admission timeout');
});
