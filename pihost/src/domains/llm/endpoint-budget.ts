import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import type {RuntimeProfile} from './profile-runtime.ts';
import {currentCallContext} from './call-policy.ts';
import {isConcurrencyError} from './error-classification.ts';

type Waiter={resolve:()=>void;reject:(reason?:unknown)=>void;signal?:AbortSignal;onAbort?:()=>void;priority:number};
type EndpointState={cooldown:number;tokens:number;updated:number;limit:number;active:number;concurrency:number;configured:number;successStreak:number;capacityFailures:number;waiters:Waiter[]};
const endpoints=new WeakMap<object,Map<string,EndpointState>>();
/** Profiles using one endpoint/model/account share quota without exposing credentials. */
export function endpointBudgetKey(p:Pick<RuntimeProfile,'format'|'base_url'|'model'|'api_key'>){
  return createHash('sha256').update(JSON.stringify([p.format,(p.base_url??'').replace(/\/+$/,''),p.model,p.api_key])).digest('hex');
}
function state(pool:object,p:RuntimeProfile){let map=endpoints.get(pool);if(!map){map=new Map();endpoints.set(pool,map);}const key=endpointBudgetKey(p);let value=map.get(key);if(!value){value={cooldown:0,tokens:0,updated:Date.now(),limit:0,active:0,concurrency:0,configured:0,successStreak:0,capacityFailures:0,waiters:[]};map.set(key,value);}return value;}
export function retryAfterMilliseconds(value:string|null,now=Date.now()){
  if(!value)return 0;const seconds=Number(value),date=Date.parse(value);
  return Math.min(300_000,Math.max(0,Number.isFinite(seconds)?seconds*1000:Number.isFinite(date)?date-now:0));
}
/** Endpoint-wide concurrency budget shared by chat, planner, worker and reporter
 * sessions. One upstream account (for example a gateway with limit=5) sees all
 * roles together, so a per-role limit is not enough. */
export const MAX_ENDPOINT_CONCURRENCY=128;
export const INITIAL_ENDPOINT_CONCURRENCY=4;
export const DEFAULT_ENDPOINT_QUEUE_TIMEOUT_MS=30_000;
export function endpointQueueTimeoutMs(p:Pick<RuntimeProfile,'retry'>){
 const raw=Number((p.retry as Record<string,any>|undefined)?.endpoint_queue_timeout_ms??process.env.GATYUSHA_LLM_SLOT_TIMEOUT_MS??DEFAULT_ENDPOINT_QUEUE_TIMEOUT_MS);
 return Number.isFinite(raw)&&raw>=0?Math.floor(raw):DEFAULT_ENDPOINT_QUEUE_TIMEOUT_MS;
}
/** Explicit profile/env limits win; otherwise concurrency has no low static cap and
 *  follows AIMD from INITIAL up to the process-safety ceiling. */
export function endpointConcurrencyLimit(p:Pick<RuntimeProfile,'retry'>){
  const raw=Number((p.retry as Record<string,any>|undefined)?.endpoint_concurrency??process.env.GATYUSHA_LLM_MAX_CONCURRENCY??0);
  return Number.isFinite(raw)&&raw>0?Math.min(MAX_ENDPOINT_CONCURRENCY,Math.max(1,Math.floor(raw))):MAX_ENDPOINT_CONCURRENCY;
}
function syncConfigured(value:EndpointState,p:Pick<RuntimeProfile,'retry'>){
  const configured=endpointConcurrencyLimit(p);
  if(value.configured!==configured){value.configured=configured;value.concurrency=Math.max(1,Math.min(configured,value.concurrency||Math.min(INITIAL_ENDPOINT_CONCURRENCY,configured)));}
  if(value.concurrency<=0)value.concurrency=Math.min(configured,INITIAL_ENDPOINT_CONCURRENCY);
}
export function endpointConcurrencySnapshot(pool:object,p:Pick<RuntimeProfile,'retry'>){
  const value=state(pool,p as RuntimeProfile);syncConfigured(value,p);
  return {limit:value.concurrency,configured:value.configured,active:value.active,waiting:value.waiters.length,cooldown:Math.max(0,value.cooldown-Date.now()),capacityFailures:value.capacityFailures};
}
function wakeNext(value:EndpointState){
  for(;;){
    let chosen=-1;
    for(let index=0;index<value.waiters.length;index++){
      const candidate=value.waiters[index]!;
      if(candidate.signal?.aborted){
        value.waiters.splice(index,1);
        if(candidate.onAbort)candidate.signal.removeEventListener('abort',candidate.onAbort);
        candidate.reject(candidate.signal.reason??new Error('aborted'));
        index-=1;
        continue;
      }
      // Lower priority number wins; FIFO within the same lane.
      if(chosen<0||candidate.priority<value.waiters[chosen]!.priority)chosen=index;
    }
    if(chosen<0)return false;
    const [waiter]=value.waiters.splice(chosen,1);
    if(waiter!.signal&&waiter!.onAbort)waiter!.signal.removeEventListener('abort',waiter!.onAbort);
    value.active+=1;waiter!.resolve();return true;
  }
}
function releaseSlot(value:EndpointState){value.active=Math.max(0,value.active-1);wakeNext(value);}
/** Reserve one in-flight model request slot. FIFO queue; abort-safe. */
export function endpointPriority(role?:string){
  return /planner|review|verif|completion|reporter|stall/i.test(String(role??''))?0:1;
}
/** Global snapshot for scheduler admission: do not claim new worker work while
 * the shared model endpoint is cooling down or already has queued demand. */
export function endpointPressure(pool:object){
  let active=0,waiting=0,cooldownMs=0;
  for(const value of endpoints.get(pool)?.values()??[]){
    active+=value.active;waiting+=value.waiters.length;cooldownMs=Math.max(cooldownMs,value.cooldown-Date.now());
  }
  return {active,waiting,cooldownMs:Math.max(0,cooldownMs),blocked:waiting>0||cooldownMs>0};
}
export async function acquireEndpointSlot(pool:object,p:RuntimeProfile,signal?:AbortSignal,priorityOverride?:number):Promise<()=>void>{
  const value=state(pool,p);syncConfigured(value,p);
  signal?.throwIfAborted();
  if(value.active<value.concurrency){value.active+=1;return ()=>releaseSlot(value);}
  const priority=priorityOverride??endpointPriority(currentCallContext()?.role);
  const queueTimeout=endpointQueueTimeoutMs(p);
  const timeoutSignal=queueTimeout>0?AbortSignal.timeout(queueTimeout):undefined;
  const waitSignal=signal&&timeoutSignal?AbortSignal.any([signal,timeoutSignal]):signal??timeoutSignal;
  return new Promise<()=>void>((resolve,reject)=>{
    const waiter={resolve:()=>resolve(()=>releaseSlot(value)),reject,signal:waitSignal,priority} as Waiter;
    if(waitSignal){
      waiter.onAbort=()=>{const index=value.waiters.indexOf(waiter);if(index>=0)value.waiters.splice(index,1);
        const reason=signal?.aborted?(signal.reason??new Error('aborted')):new Error(`gateway_concurrency_limit: endpoint queue timeout after ${queueTimeout}ms`);
        reject(reason);};
      waitSignal.addEventListener('abort',waiter.onAbort,{once:true});
    }
    value.waiters.push(waiter);
  });
}
function noteCapacityFailure(value:EndpointState,cooldownMs=0){
  value.capacityFailures=Math.min(value.capacityFailures+1,12);
  value.successStreak=0;
  // AIMD: fractional decrease on capacity pressure (at least one slot), never below one.
  value.concurrency=Math.max(1,value.concurrency-Math.max(1,Math.floor(value.concurrency*0.25)));
  const backoff=cooldownMs||Math.min(60_000,1000*2**Math.min(value.capacityFailures-1,5));
  value.cooldown=Math.max(value.cooldown,Date.now()+backoff);
}
export function observeEndpointResponse(pool:object,p:RuntimeProfile,status:number,headers:Headers){
  if(status!==429&&status!==503)return;
  const wait=retryAfterMilliseconds(headers.get('retry-after'))||(status===429?1000:0);
  const value=state(pool,p);syncConfigured(value,p);
  if(wait){value.cooldown=Math.max(value.cooldown,Date.now()+wait);}
  noteCapacityFailure(value,wait);
}
/** Gateways may report concurrency exhaustion in a 200/4xx body or stream error.
 * Returns true when the message was classified as capacity pressure. */
export function observeEndpointMessage(pool:object,p:RuntimeProfile,message:unknown){
  if(!isConcurrencyError(message))return false;
  const value=state(pool,p);syncConfigured(value,p);noteCapacityFailure(value,0);return true;
}
export function observeEndpointSuccess(pool:object,p:RuntimeProfile){
  const value=state(pool,p);syncConfigured(value,p);
  value.capacityFailures=0;value.successStreak+=1;
  // AIMD additive increase: faster at low concurrency, steady as the pipe widens.
  if(value.concurrency<value.configured&&value.successStreak>=Math.max(2,Math.ceil(value.concurrency/4))){
    value.concurrency+=1;value.successStreak=0;
  }
}
export async function waitEndpointCooldown(pool:object,p:RuntimeProfile,signal?:AbortSignal){
  const value=state(pool,p);
  while(value.cooldown>Date.now())await delay(value.cooldown-Date.now(),undefined,{signal});
  signal?.throwIfAborted();
}
/** Optional administrator TPM is a local admission estimate, never billing usage. */
export async function waitEndpointBudget(pool:object,p:RuntimeProfile,estimatedTokens:number,signal?:AbortSignal){
  const value=state(pool,p);
  await waitEndpointCooldown(pool,p,signal);
  const configured=Number(p.retry?.endpoint_tokens_per_minute??currentCallContext()?.endpointTokensPerMinute)||0;
  if(configured<=0)return (_actual?:number)=>{};
  const limit=Math.max(1,Math.floor(configured)),now=Date.now();
  if(value.limit!==limit){value.limit=limit;value.tokens=limit;value.updated=now;}
  value.tokens=Math.min(limit,value.tokens+(now-value.updated)*limit/60_000);value.updated=now;
  const reservation=Math.min(limit,Math.max(1,Math.ceil(estimatedTokens)));
  value.tokens-=reservation;
  try{if(value.tokens<0)await delay(-value.tokens*60_000/limit,undefined,{signal});
    while(value.cooldown>Date.now())await delay(value.cooldown-Date.now(),undefined,{signal});
  }catch(error){value.tokens=Math.min(limit,value.tokens+reservation);throw error;}
  let released=false;
  return (actual?:number)=>{if(released)return;released=true;
    // Unknown/aborted provider usage is not assumed free.
    if(actual!==undefined&&Number.isFinite(actual)&&actual>0&&actual<reservation)value.tokens=Math.min(limit,value.tokens+reservation-actual);
  };
}
