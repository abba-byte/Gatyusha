import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {isExecutionEvidenceTool} from '../../storage/tool-receipt.ts';
import {hostsEquivalent} from './host-aliases.ts';

type Row=Record<string,any>;
export function receiptExecutionComplete(result:unknown,params:Row={}):boolean{
 if(result==null||params.run_in_background===true)return false;
 const row=result as Row;
 if(row.ok===false||row.isError===true||row.running===true||row.dispatched===true||['pending','running','unknown_outcome','blocked','denied','cancelled'].includes(row.state)||['pending','running'].includes(row.status))return false;
 const content=typeof result==='string'?[result]:Array.isArray(row.content)?row.content.filter((c:Row)=>c.type==='text').map((c:Row)=>String(c.text??'')):[];
 return !content.some((text:string)=>/^Command running in background with ID:|^\[task [^\]]+ \| (?:running|failed|stopped)\]/.test(text));
}
export function validationReceiptIds(raw:unknown):number[]{
 if(raw===undefined)return [];
 if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('validation必须为包含tool_call_ids的对象');
 const ids=(raw as Row).tool_call_ids;
 if(!Array.isArray(ids)||!ids.length||ids.length>16||ids.some(id=>!Number.isSafeInteger(id)||id<=0))throw new Error('validation.tool_call_ids必须包含1至16个真实工具回执ID');
 return [...new Set(ids)];
}
export function receiptTargetsAsset(params:unknown,asset:Row):boolean{
 const serialized=JSON.stringify(params??{});
 // A templated url (/api/orders/{order_no}) is not a literal locator: its text
 // never appears in a real request, so fall through to the prefix comparison.
 const templatedUrl=typeof asset.url==='string'&&/\{[^}]+\}/.test(asset.url);
 const candidates=(asset.url&&!templatedUrl?[asset.url]:[asset.domain,asset.ip,asset.root_domain,asset.app_name]).filter((v):v is string=>typeof v==='string'&&v.length>0);
 // A locator must be an actual argument/command token, not a coincidental id.
 const exact=candidates.some(locator=>{
  const escaped=locator.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  return new RegExp('(?<![A-Za-z0-9_.-])'+escaped+'(?![A-Za-z0-9_./:%-])').test(serialized);
 });
 if(exact)return true;
 // Alias-aware: the same target host may be reached through a loopback or
 // gateway alias, so a receipt for 172.18.0.1 still counts for 127.0.0.1.
 const urls:URL[]=[];
 for(const match of serialized.matchAll(/https?:\/\/[^\s"'`<>\\]+/g)){try{urls.push(new URL(match[0]));}catch{/* ignore malformed */}}
 if(!urls.length)return false;
 if(typeof asset.url==='string'&&asset.url){
  // A template asset such as /api/orders/{order_no} is never reachable at its
  // literal path, so compare fixed segments in place instead of a prefix.
  const templated=/\{[^}]+\}/.test(asset.url);
  let scope:URL;try{scope=new URL(templated?asset.url.replace(/\{[^}]+\}/g,'__seg__'):asset.url);}catch{scope=undefined as unknown as URL;}
  if(!scope||!['http:','https:'].includes(scope.protocol))return false;
  if(templated){
   const pattern=scope.pathname.split('/').filter(Boolean);
   const fixed=pattern.map(segment=>segment!=='__seg__');
   return urls.some(url=>{
    if(url.protocol!==scope.protocol||url.port!==scope.port||!hostsEquivalent(url.hostname,scope.hostname))return false;
    const actual=url.pathname.split('/').filter(Boolean);
    // Extra trailing segments are allowed; a missing fixed segment is not.
    if(actual.length<pattern.length)return false;
    return pattern.every((value,i)=>!fixed[i]||actual[i]===value);
   });
  }
  const prefix=scope.pathname.endsWith('/')?scope.pathname:scope.pathname+'/';
  return urls.some(url=>url.protocol===scope.protocol&&url.port===scope.port&&hostsEquivalent(url.hostname,scope.hostname)
    &&(url.pathname===scope.pathname||url.pathname.startsWith(prefix))&&(!scope.search||url.search===scope.search));
 }
 const hostLocator=[asset.domain,asset.ip,asset.root_domain].find((value):value is string=>typeof value==='string'&&value.length>0);
 return !!hostLocator&&urls.some(url=>hostsEquivalent(url.hostname,hostLocator));
}
/** Called in the fact transaction. Evidence with no execution reference remains
 * a useful observation, but cannot silently turn an inventory entry into tested. */
export async function recordAssetTestEvidence(db:Pick<PoolClient,'query'>,taskId:number,factId:number,payload:Row,assetIds:number[]):Promise<void>{
 const ids=validationReceiptIds(payload.validation);if(!ids.length)return;
 if(payload.confidence!=='observed'||typeof payload.evidence!=='string'||!payload.evidence.trim())throw new Error('计入实测覆盖需要confidence=observed和非空evidence');
 if(!assetIds.length)throw new Error('计入实测覆盖必须提供 asset_ids。请先用 list_assets 查出本次实际测试的资产 id（取返回项的 id 字段），不要填 url、域名或探索节点 id；若本次只是查阅资料或读写图谱，请不要提供 validation，按观察记录写入。');
 const receipts=(await db.query(`SELECT c.id,c.tool_key,c.params,c.result,c.is_error,c.finished_at,c.business_id,c.business_kind
   FROM tool_calls c WHERE c.id=ANY($2::bigint[]) AND c.finished_at IS NOT NULL AND NOT c.is_error AND c.result IS NOT NULL
   AND (c.business_id='task-'||$1::text OR c.business_id LIKE 'task-'||$1::text||'-%'
    OR EXISTS(SELECT 1 FROM conversations owner WHERE owner.task_id=$1::bigint AND c.business_id='conv-'||owner.id::text))`,[taskId,ids])).rows;
 if(receipts.length!==ids.length||receipts.some(r=>!isExecutionEvidenceTool(r.tool_key)||!receiptExecutionComplete(r.result,r.params)))throw new Error('覆盖证据须引用本任务已完成、成功的执行工具回执，不能引用清单/图谱/记录工具或仍在后台运行的命令');
 const assets=(await db.query('SELECT id,url,domain,ip,root_domain,app_name FROM assets WHERE id=ANY($1::bigint[])',[assetIds])).rows;
 if(assets.length!==assetIds.length)throw new Error('实测asset_ids包含不存在的资产');
 for(const asset of assets){
  const matching=receipts.filter(r=>receiptTargetsAsset(r.params,asset));
  if(!matching.length){
   const locator=asset.url||asset.domain||asset.ip||`#${asset.id}`;
   throw new Error(`资产 ${locator}（id=${asset.id}）在 validation.tool_call_ids 引用的回执参数中没有任何定位符：回执的请求参数里必须出现该资产的 url、域名或 ip（127.0.0.1 与 172.18.0.1 等别名视为同一目标）。请改引用实际请求过该资产的那条执行回执；若回执是 Bash 脚本执行，请把目标 URL 直接写入命令参数（如 python script.py https://... 或 curl https://...），或改用 http_request 发起请求，仅含脚本路径的 Bash 回执无法证明请求目标。`);
  }
  for(const receipt of matching){
   const snapshot={id:String(receipt.id),tool:receipt.tool_key,business_id:receipt.business_id,finished_at:receipt.finished_at,params_sha256:createHash('sha256').update(JSON.stringify(receipt.params)).digest('hex')};
   await db.query(`INSERT INTO asset_test_evidence(task_id,asset_id,fact_id,tool_call_id,receipt_id,receipt)
    VALUES($1,$2,$3,$4,$4,$5::jsonb) ON CONFLICT(task_id,asset_id,fact_id,receipt_id) DO NOTHING`,[taskId,asset.id,factId,receipt.id,JSON.stringify(snapshot)]);
  }
 }
}
