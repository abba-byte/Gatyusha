import {randomUUID} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {isExecutionEvidenceTool} from '../../storage/tool-receipt.ts';

export type LockDB=Pick<Pool,'query'>|Pick<PoolClient,'query'>;

export interface ResourceLockSettings {
  /** Maximum concurrent holders per (task, resource key). */
  maxPerHost:number;
  /** How long a tool call waits for a free slot before returning a retryable conflict. */
  waitMs:number;
  /** Lease TTL; active holders extend it with heartbeats. */
  ttlSeconds:number;
}

export const DEFAULT_RESOURCE_LOCK_SETTINGS:ResourceLockSettings={maxPerHost:32,waitMs:30_000,ttlSeconds:60};

const KEYS={
  maxPerHost:'settings.resource_lock_max_per_host',
  waitSeconds:'settings.resource_lock_wait_seconds',
  ttlSeconds:'settings.resource_lock_ttl_seconds',
} as const;

function settingInt(value:unknown,fallback:number,min:number,max:number):number {
  const n=Number(value);
  return Number.isInteger(n)&&n>=min&&n<=max?n:fallback;
}

/** Read live settings; missing/invalid rows fall back to the documented defaults (2 / 30s / 60s). */
export async function readResourceLockSettings(db:LockDB):Promise<ResourceLockSettings> {
  const rows=(await db.query('SELECT key,value FROM app_settings WHERE key=ANY($1::text[])',[Object.values(KEYS)])).rows;
  const values=new Map(rows.map(r=>[String(r.key),String(r.value)]));
  return {
    maxPerHost:settingInt(values.get(KEYS.maxPerHost),DEFAULT_RESOURCE_LOCK_SETTINGS.maxPerHost,1,128),
    waitMs:settingInt(values.get(KEYS.waitSeconds),DEFAULT_RESOURCE_LOCK_SETTINGS.waitMs/1000,0,3600)*1000,
    ttlSeconds:settingInt(values.get(KEYS.ttlSeconds),DEFAULT_RESOURCE_LOCK_SETTINGS.ttlSeconds,1,3600),
  };
}

/** Normalize a target URL to its origin key (`host:https://example.test`). */
export function resourceKeyForUrl(value:unknown):string|null {
  if(typeof value!=='string')return null;
  const raw=value.trim();
  if(!/^https?:\/\//i.test(raw))return null;
  try {
    const url=new URL(raw);
    return ['http:','https:'].includes(url.protocol)?'host:'+url.origin:null;
  } catch { return null; }
}

export function resourceKeyForAsset(value:unknown):string|null {
  const n=typeof value==='number'?value:Number(value);
  return Number.isSafeInteger(n)&&n>0?'asset:'+n:null;
}

/**
 * Derive the semaphore key for a tool call from host-owned context/params:
 * HTTP-ish targets use URL origin, otherwise an explicit asset id is used.
 * Returns null for tools that do not touch a target resource.
 */
export function resolveToolResourceKey(toolKey:string,params:Record<string,unknown>):string|null {
  // Bookkeeping/read tools never target a host slot, even when they accept a URL
  // for lookup (for example get_asset_fingerprints).
  if(!isExecutionEvidenceTool(toolKey))return null;
  for(const field of ['url','target','base_url','endpoint','address']){
    const key=resourceKeyForUrl(params[field]);
    if(key)return key;
  }
  const asset=resourceKeyForAsset(params.asset_id);
  if(asset)return asset;
  if(typeof params.resource_key==='string'){
    const key=params.resource_key.trim();
    if(key&&key.length<=300)return key;
  }
  return null;
}

export class ResourceLockBusyError extends Error {
  readonly retryable=true;
  constructor(readonly taskId:number,readonly resourceKey:string,readonly maxPerHost:number,readonly waitedMs:number){
    super(`资源忙（可重试）：${resourceKey} 并发已达上限 ${maxPerHost}，等待 ${waitedMs}ms 仍未释放`);
    this.name='ResourceLockBusyError';
  }
}

export class ResourceLockAbortedError extends Error {
  constructor(){super('运行已取消');this.name='ResourceLockAbortedError';}
}

export interface AcquireResourceLockInput {
  taskId:number;
  resourceKey:string;
  intentId?:number|null;
  toolKey?:string|null;
}

export interface ResourceLockOptions {
  maxPerHost?:number;
  waitMs?:number;
  ttlSeconds?:number;
  /** Gate enables heartbeats; tests may disable them to model a crashed holder. */
  heartbeat?:boolean;
  signal?:AbortSignal;
}

export interface ResourceLease {
  id:number;
  token:string;
  taskId:number;
  resourceKey:string;
  expiresAt:string;
  release():Promise<void>;
}

function sleep(ms:number,signal?:AbortSignal):Promise<void> {
  if(signal?.aborted)return Promise.reject(new ResourceLockAbortedError());
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{signal?.removeEventListener('abort',abort);resolve();},ms);
    const abort=()=>{clearTimeout(timer);reject(new ResourceLockAbortedError());};
    signal?.addEventListener('abort',abort,{once:true});
  });
}

/**
 * Acquire one slot of the (task, resource) semaphore.
 * Uses a short transaction + advisory lock so concurrent workers cannot oversubscribe.
 * Expired leases are purged and never count as holders.
 */
export async function acquireResourceLock(pool:Pool,input:AcquireResourceLockInput,options:ResourceLockOptions={}):Promise<ResourceLease> {
  const stored=await readResourceLockSettings(pool);
  const maxPerHost=Math.max(1,Math.floor(options.maxPerHost??stored.maxPerHost));
  const waitMs=Math.max(0,options.waitMs??stored.waitMs);
  const ttlSeconds=Math.max(0.05,options.ttlSeconds??stored.ttlSeconds);
  const heartbeat=options.heartbeat!==false;
  const started=Date.now();
  const deadline=started+waitMs;
  const token=randomUUID();
  const advisory=`resource-lock:${input.taskId}:${input.resourceKey}`;
  for(;;){
    if(options.signal?.aborted)throw new ResourceLockAbortedError();
    const c=await pool.connect();
    let lease:ResourceLease|undefined;
    try{
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1))',[advisory]);
      await c.query('DELETE FROM task_resource_locks WHERE task_id=$1 AND resource_key=$2 AND expires_at<=now()',[input.taskId,input.resourceKey]);
      const active=Number((await c.query('SELECT count(*)::int AS n FROM task_resource_locks WHERE task_id=$1 AND resource_key=$2 AND expires_at>now()',[input.taskId,input.resourceKey])).rows[0]?.n??0);
      if(active<maxPerHost){
        const row=(await c.query(
          `INSERT INTO task_resource_locks(task_id,resource_key,holder_intent_id,holder_token,tool_key,expires_at,heartbeat_at)
           VALUES($1,$2,$3,$4,$5,now()+($6::double precision * interval '1 second'),now())
           RETURNING id,expires_at::text AS expires_at`,
          [input.taskId,input.resourceKey,input.intentId??null,token,input.toolKey??null,ttlSeconds],
        )).rows[0]!;
        await c.query('COMMIT');
        let timer:ReturnType<typeof setInterval>|undefined;
        const stopHeartbeat=()=>{if(timer){clearInterval(timer);timer=undefined;}};
        if(heartbeat){
          const interval=Math.max(50,Math.min(15_000,(ttlSeconds*1000)/3));
          timer=setInterval(()=>{
            void pool.query(
              `UPDATE task_resource_locks SET heartbeat_at=now(),expires_at=now()+($3::double precision * interval '1 second')
               WHERE holder_token=$1 AND task_id=$2 AND expires_at>now()`,
              [token,input.taskId,ttlSeconds],
            ).catch(error=>console.warn('[resource-locks] heartbeat failed',String(error)));
          },interval);
          timer.unref?.();
        }
        lease={
          id:Number(row.id),token,taskId:input.taskId,resourceKey:input.resourceKey,expiresAt:String(row.expires_at),
          release:async()=>{
            stopHeartbeat();
            await pool.query('DELETE FROM task_resource_locks WHERE holder_token=$1 AND task_id=$2',[token,input.taskId]);
          },
        };
      } else {
        await c.query('COMMIT');
      }
    }catch(error){
      await c.query('ROLLBACK').catch(()=>{});
      throw error;
    }finally{
      c.release();
    }
    if(lease)return lease;
    const remaining=deadline-Date.now();
    if(remaining<=0)throw new ResourceLockBusyError(input.taskId,input.resourceKey,maxPerHost,Date.now()-started);
    await sleep(Math.min(50,remaining),options.signal);
  }
}

/**
 * Resource keys whose active holders have reached the per-host limit.
 * Asset ids referenced by open intents whose URL origin is saturated are also
 * returned as `asset:<id>` so claimNextIntent can skip them.
 */
export async function busyResourceKeys(db:LockDB,taskId:number,maxPerHost:number):Promise<string[]> {
  const rows=(await db.query(
    `SELECT resource_key FROM task_resource_locks
     WHERE task_id=$1 AND expires_at>now()
     GROUP BY resource_key HAVING count(*) >= $2`,
    [taskId,maxPerHost],
  )).rows;
  const busy=new Set(rows.map(r=>String(r.resource_key)));
  if([...busy].some(key=>key.startsWith('host:'))){
    const assets=(await db.query(
      `SELECT DISTINCT a.id,a.url FROM assets a WHERE a.url IS NOT NULL AND a.id IN (
         SELECT ea.asset_id FROM exploration_anchors ea
         JOIN exploration_nodes n ON n.id=ea.node_id
         WHERE n.task_id=$1 AND n.kind='intent' AND n.state='open'
         UNION
         SELECT CASE WHEN v ~ '^[1-9][0-9]*$' THEN v::bigint END FROM exploration_nodes n,
           jsonb_array_elements_text(CASE WHEN jsonb_typeof(n.payload->'asset_ids')='array' THEN n.payload->'asset_ids' ELSE '[]'::jsonb END) v
         WHERE n.task_id=$1 AND n.kind='intent' AND n.state='open' AND v ~ '^[1-9][0-9]*$'
         UNION
         SELECT CASE WHEN v ~ '^[1-9][0-9]*$' THEN v::bigint END FROM exploration_nodes n,
           jsonb_array_elements_text(CASE WHEN jsonb_typeof(n.payload->'target_ids')='array' THEN n.payload->'target_ids' ELSE '[]'::jsonb END) v
         WHERE n.task_id=$1 AND n.kind='intent' AND n.state='open' AND v ~ '^[1-9][0-9]*$'
         UNION
         SELECT CASE WHEN COALESCE(n.payload->>'target_id','') ~ '^[1-9][0-9]*$' THEN (n.payload->>'target_id')::bigint END
         FROM exploration_nodes n
         WHERE n.task_id=$1 AND n.kind='intent' AND n.state='open' AND COALESCE(n.payload->>'target_id','') ~ '^[1-9][0-9]*$'
       )`,
      [taskId],
    )).rows;
    for(const asset of assets){
      const key=resourceKeyForUrl(asset.url);
      if(key&&busy.has(key))busy.add('asset:'+asset.id);
    }
  }
  return [...busy];
}
