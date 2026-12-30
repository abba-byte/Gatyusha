import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {isExecutionEvidenceTool} from '../../storage/tool-receipt.ts';
import {hostsEquivalent} from './host-aliases.ts';
import statements from './asset-context-sql.json' with {type:'json'};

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
function receiptCommandText(params:unknown):string{
 if(params&&typeof params==='object'&&!Array.isArray(params)){
  const command=(params as Row).command;
  if(typeof command==='string'&&command.trim())return command;
 }
 return '';
}
/** Expand simple command-local shell variables (H=http://host; curl $H/path)
 * so a receipt using a base-URL variable still exposes its actual request URLs. */
export function shellExpandedCommands(command:string):string[]{
 const vars=new Map<string,string[]>();
 const assign=/(?:^|[\s;&|()])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(?:"([^"]*)"|'([^']*)'|([^\s;&|()]+))/g;
 let match:RegExpExecArray|null;
 while((match=assign.exec(command))){
  const name=match[1]!,value=(match[2]??match[3]??match[4]??'').trim();
  if(!name||!value||value.includes('$(')||value.includes('`'))continue;
  const list=vars.get(name)??[];
  if(!list.includes(value)&&list.length<4){list.push(value);vars.set(name,list);}
 }
 let variants=[command];
 for(const [name,values] of vars){
  const pattern=`\\$\\{${name}\\}|\\$${name}(?![A-Za-z0-9_])`;
  const next:string[]=[];
  for(const variant of variants){
   if(!new RegExp(pattern).test(variant)){next.push(variant);continue;}
   for(const value of values){
    if(next.length>=48)break;
    next.push(variant.replace(new RegExp(pattern,'g'),()=>value));
   }
  }
  variants=[...new Set(next)];
 }
 return variants;
}
function receiptTexts(params:unknown):string[]{
 const serialized=JSON.stringify(params??{});
 const texts=[serialized];
 const command=receiptCommandText(params);
 if(command)for(const variant of shellExpandedCommands(command))if(!texts.includes(variant))texts.push(variant);
 return texts;
}
function urlsInTexts(texts:string[]):URL[]{
 const urls:URL[]=[],seen=new Set<string>();
 for(const text of texts)for(const match of text.matchAll(/https?:\/\/[^\s"'`<>\\]+/g)){
  const raw=match[0].replace(/[),.;]+$/,'');
  try{const url=new URL(raw);if(!seen.has(url.href)){seen.add(url.href);urls.push(url);}}catch{/* ignore malformed */}
 }
 return urls;
}
export function receiptVisibleTargets(params:unknown):string[]{
 return urlsInTexts(receiptTexts(params)).map(url=>url.href);
}
export function receiptTargetsAsset(params:unknown,asset:Row):boolean{
 const serialized=JSON.stringify(params??{});
 const texts=receiptTexts(params);
 // A templated url (/api/orders/{order_no}) is not a literal locator: its text
 // never appears in a real request, so fall through to the prefix comparison.
 const templatedUrl=typeof asset.url==='string'&&/\{[^}]+\}/.test(asset.url);
 const candidates=(asset.url&&!templatedUrl?[asset.url]:[asset.domain,asset.ip,asset.root_domain,asset.app_name]).filter((v):v is string=>typeof v==='string'&&v.length>0);
 // A locator must be an actual argument/command token, not a coincidental id.
 const exact=candidates.some(locator=>{
  const escaped=locator.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
  const pattern=new RegExp('(?<![A-Za-z0-9_.-])'+escaped+'(?![A-Za-z0-9_./:%-])');
  return pattern.test(serialized)||texts.some(text=>text!==serialized&&pattern.test(text));
 });
 if(exact)return true;
 // Alias-aware: the same target host may be reached through a loopback or
 // gateway alias, so a receipt for 172.18.0.1 still counts for 127.0.0.1.
 const urls=urlsInTexts(texts);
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
 const receipts=(await db.query(`SELECT c.id,c.tool_key,c.params,c.result,c.is_error,c.finished_at,c.business_id,c.business_kind
   FROM tool_calls c WHERE c.id=ANY($2::bigint[]) AND c.finished_at IS NOT NULL AND NOT c.is_error AND c.result IS NOT NULL
   AND (c.business_id='task-'||$1::text OR c.business_id LIKE 'task-'||$1::text||'-%'
    OR EXISTS(SELECT 1 FROM conversations owner WHERE owner.task_id=$1::bigint AND c.business_id='conv-'||owner.id::text))`,[taskId,ids])).rows;
 if(receipts.length!==ids.length||receipts.some(r=>!isExecutionEvidenceTool(r.tool_key)||!receiptExecutionComplete(r.result,r.params)))throw new Error('覆盖证据须引用本任务已完成、成功的执行工具回执，不能引用清单/图谱/记录工具或仍在后台运行的命令');
 const explicit=assetIds.length>0;
 let assets:Row[];
 if(explicit){
  assets=(await db.query('SELECT id,url,domain,ip,root_domain,app_name FROM assets WHERE id=ANY($1::bigint[])',[assetIds])).rows;
  if(assets.length!==assetIds.length)throw new Error('实测asset_ids包含不存在的资产');
 }else{
  // Host-side auto matching: when asset_ids is omitted, derive coverage from
  // the actual URLs requested by the cited receipts among this task's assets.
  const taskAssets=(await db.query(`WITH ${statements.scopeTargetCTE}
    SELECT a.id,a.url,a.domain,a.ip,a.root_domain,a.app_name
    FROM assets a JOIN target t ON t.id=a.id ORDER BY a.id`,[taskId])).rows;
  assets=taskAssets.filter(asset=>receipts.some(receipt=>receiptTargetsAsset(receipt.params,asset)));
  if(!assets.length)return;
 }
 // Revalidate under a row share lock in this transaction so a concurrent asset
 // delete cannot slip between matching and writing evidence/anchors.
 const lockedIds=new Set((await db.query('SELECT id FROM assets WHERE id=ANY($1::bigint[]) ORDER BY id FOR KEY SHARE',[assets.map(asset=>Number(asset.id))])).rows.map(row=>Number(row.id)));
 if(explicit&&assets.some(asset=>!lockedIds.has(Number(asset.id))))throw new Error('实测asset_ids包含不存在的资产');
 if(!explicit&&assets.some(asset=>!lockedIds.has(Number(asset.id)))){
  const vanished=assets.filter(asset=>!lockedIds.has(Number(asset.id))).map(asset=>Number(asset.id));
  console.warn('[asset-evidence] skipped concurrently removed assets',vanished.join(','));
 }
 assets=assets.filter(asset=>lockedIds.has(Number(asset.id)));
 if(!assets.length)return;
 for(const asset of assets){
  const matching=receipts.filter(r=>receiptTargetsAsset(r.params,asset));
  if(!matching.length){
   const locator=asset.url||asset.domain||asset.ip||`#${asset.id}`;
   const observed=receipts.map(receipt=>{
    const targets=receiptVisibleTargets(receipt.params);
    return `#${receipt.id}(${receipt.tool_key})→${targets.length?targets.slice(0,3).join('、'):'未识别到目标 URL'}`;
   }).join('；');
   throw new Error(`资产定位符校验失败：资产 ${locator}（id=${asset.id}）在 validation.tool_call_ids 引用的回执参数中没有任何定位符：回执的请求参数里必须出现该资产的 url、域名或 ip（127.0.0.1 与 172.18.0.1 等别名视为同一目标）。本次引用回执实际可见目标：${observed}。显式传入 asset_ids 时必须与引用回执实际命中的资产一致：请去掉 asset_ids 让宿主按回执自动匹配，或收缩 asset_ids/改引用真正请求它的执行回执；计分/提交回执、records/清单查询回执、负对照或随机路径回执不能证明目标业务资产；若本事实只是提交或资料记录，请去掉 validation 作为观察记录保存。`);
  }
  for(const receipt of matching){
   const snapshot={id:String(receipt.id),tool:receipt.tool_key,business_id:receipt.business_id,finished_at:receipt.finished_at,params_sha256:createHash('sha256').update(JSON.stringify(receipt.params)).digest('hex')};
   await db.query(`INSERT INTO asset_test_evidence(task_id,asset_id,fact_id,tool_call_id,receipt_id,receipt)
    SELECT $1,a.id,$3,$4,$4,$5::jsonb FROM assets a WHERE a.id=$2 ON CONFLICT(task_id,asset_id,fact_id,receipt_id) DO NOTHING`,[taskId,asset.id,factId,receipt.id,JSON.stringify(snapshot)]);
  }
  if(!explicit)await db.query('INSERT INTO exploration_anchors(node_id,asset_id) SELECT $1,a.id FROM assets a WHERE a.id=$2 ON CONFLICT DO NOTHING',[factId,asset.id]);
 }
}
