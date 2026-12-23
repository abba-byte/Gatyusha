import type {Pool} from 'pg';
import {isIP} from 'node:net';
import {SourceAssetWrites} from '../assets/source-writes.ts';

/**
 * Seed the task's declared entrypoints as real assets and task scope right after
 * creation. Without this, freescope tasks start with an empty asset inventory,
 * so `list_assets` returns no ids and `record_fact` cannot bind `asset_ids` to
 * execution receipts (coverage stays 0 and findings have no asset anchors).
 */
export async function registerInitialTaskAssets(pool:Pool,taskId:number,webTargets:unknown):Promise<number>{
  const rawUrls=[...new Set((Array.isArray(webTargets)?webTargets:[]).filter((v):v is string=>typeof v==='string'&&/^https?:\/\//i.test(v)))];
  if(!rawUrls.length)return 0;
  const writer=new SourceAssetWrites(pool);
  const origins=new Set<string>();
  let created=0;
  for(const raw of rawUrls){
    let url:URL;try{url=new URL(raw);}catch{continue;}
    const origin=`${url.protocol}//${url.host}`;
    if(origins.has(origin))continue;
    origins.add(origin);
    const host=url.hostname.replace(/^\[|\]$/g,'');
    try{
      await writer.upsert({type:'service',url:`${origin}/`,task_id:taskId,source:'auto'});
      if(isIP(host))await pool.query("INSERT INTO task_scope(task_id,kind,net,source,reason) VALUES($1,'ip',$2::inet::cidr,'auto','任务初始目标') ON CONFLICT DO NOTHING",[taskId,`${host}/${isIP(host)===4?32:128}`]);
      else if(host)await pool.query("INSERT INTO task_scope(task_id,kind,domain,source,reason) VALUES($1,'subdomain',$2,'auto','任务初始目标') ON CONFLICT DO NOTHING",[taskId,host]);
      created++;
    }catch(error){console.warn('[initial-assets] task',taskId,origin,String(error));}
  }
  return created;
}
