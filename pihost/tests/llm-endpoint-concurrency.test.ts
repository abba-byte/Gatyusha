import assert from 'node:assert/strict';
import {test} from 'node:test';
import {acquireEndpointSlot,endpointConcurrencySnapshot,endpointPressure,observeEndpointMessage,observeEndpointResponse,observeEndpointSuccess} from '../src/domains/llm/endpoint-budget.ts';
import {isConcurrencyError,isTransientModelError,transientBackoffSeconds} from '../src/domains/llm/error-classification.ts';
import type {RuntimeProfile} from '../src/domains/llm/profile-runtime.ts';

const profile=():RuntimeProfile=>({id:1,name:'fixture',format:'anthropic',model:'fixture-model',api_key:'k',base_url:'https://gateway.invalid',proxy:'',context_window_k:0,max_tokens:0,max_tokens_field:'',thinking_type:'',reasoning_effort:'',streaming:true,session_header_key:'',retry:{},is_default:true,priority:0,pool_exclude:false,rate_per_second:0,rate_per_minute:0});

test('endpoint concurrency gate admits up to the configured limit and wakes waiters FIFO',async()=>{
  const pool={} as any,p=profile();
  const releases=[await acquireEndpointSlot(pool,p),await acquireEndpointSlot(pool,p),await acquireEndpointSlot(pool,p),await acquireEndpointSlot(pool,p)];
  assert.deepEqual({limit:endpointConcurrencySnapshot(pool,p).limit,active:endpointConcurrencySnapshot(pool,p).active},{limit:4,active:4});
  const order:string[]=[];
  const fifth=acquireEndpointSlot(pool,p).then(release=>{order.push('fifth');return release;});
  const sixth=acquireEndpointSlot(pool,p).then(release=>{order.push('sixth');return release;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,[],'waiters must stay queued while all slots are busy');
  releases.shift()!();
  const fifthRelease=await fifth;
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(order,['fifth'],'released slot is handed to the oldest waiter');
  assert.equal(endpointConcurrencySnapshot(pool,p).active,4);
  fifthRelease();const sixthRelease=await sixth;sixthRelease();
  assert.equal(endpointConcurrencySnapshot(pool,p).active,3);
  for(const release of releases)release();
  assert.equal(endpointConcurrencySnapshot(pool,p).active,0);
});

test('endpoint gate aborts queued waiters cleanly',async()=>{
  const pool={} as any,p=profile();
  const releases=await Promise.all([0,1,2,3].map(()=>acquireEndpointSlot(pool,p)));
  const controller=new AbortController();
  const waiting=acquireEndpointSlot(pool,p,controller.signal);
  controller.abort(new Error('cancelled'));
  await assert.rejects(waiting,/cancelled/);
  assert.equal(endpointConcurrencySnapshot(pool,p).waiting,0);
  for(const release of releases)release();
});

test('control-plane roles jump the queue while workers wait FIFO',async()=>{
  const pool={} as any,p=profile();p.retry={endpoint_queue_timeout_ms:1000};
  const releases=await Promise.all([0,1,2,3].map(()=>acquireEndpointSlot(pool,p,undefined,1)));
  const order:string[]=[];
  const w1=acquireEndpointSlot(pool,p,undefined,1).then(release=>{order.push('w1');return release;});
  const w2=acquireEndpointSlot(pool,p,undefined,1).then(release=>{order.push('w2');return release;});
  const control=acquireEndpointSlot(pool,p,undefined,0).then(release=>{order.push('control');return release;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(endpointPressure(pool).blocked,true);
  releases[0]!();
  const c=await control;assert.deepEqual(order,['control'],'control lane gets the released slot before queued workers');
  c();const r1=await w1;assert.deepEqual(order,['control','w1']);
  r1();const r2=await w2;r2();
  for(const release of releases.slice(1))release();
});

test('queued endpoint acquisitions fail fast with a structured concurrency timeout',async()=>{
  const pool={} as any,p=profile();p.retry={endpoint_queue_timeout_ms:30};
  const releases=await Promise.all([0,1,2,3].map(()=>acquireEndpointSlot(pool,p)));
  const started=Date.now();
  await assert.rejects(acquireEndpointSlot(pool,p),/gateway_concurrency_limit: endpoint queue timeout/);
  assert.ok(Date.now()-started<500);
  assert.equal(endpointConcurrencySnapshot(pool,p).waiting,0);
  for(const release of releases)release();
});

test('capacity errors reduce concurrency and set cooldown; successes restore gradually',async()=>{
  const pool={} as any,p=profile();
  assert.equal(observeEndpointMessage(pool,p,'gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later'),true);
  let snapshot=endpointConcurrencySnapshot(pool,p);
  assert.equal(snapshot.limit,3);
  assert.ok(snapshot.cooldown>0);
  observeEndpointResponse(pool,p,429,new Headers({'retry-after':'1'}));
  snapshot=endpointConcurrencySnapshot(pool,p);
  assert.equal(snapshot.limit,2);
  for(let i=0;i<10;i++)observeEndpointSuccess(pool,p);
  snapshot=endpointConcurrencySnapshot(pool,p);
  assert.ok(snapshot.limit>2&&snapshot.limit<=snapshot.configured,'AIMD restores slots after a success streak');
  assert.equal(observeEndpointMessage(pool,p,'validation failed: missing field'),false);
});

test('error classification separates transient infrastructure failures from semantic failures',()=>{
  for(const message of ['Error: terminated: read ETIMEDOUT','status 429 Too Many Requests','Concurrency limit exceeded for user','socket hang up','503 Service Unavailable'])assert.equal(isTransientModelError(message),true,message);
  for(const message of ['invalid api key','validation failed: missing field','tool rejected: forbidden','Pinned tool result missing or ambiguous'])assert.equal(isTransientModelError(message),false,message);
  assert.equal(isConcurrencyError('too many concurrent requests'),true);
  assert.equal(isConcurrencyError('ECONNRESET'),false);
  assert.equal(transientBackoffSeconds(0),15);
  assert.ok(transientBackoffSeconds(5)<=600);
});
