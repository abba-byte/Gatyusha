import type {Pool,PoolClient} from 'pg';
import {matchesSurface} from './surface.ts';

/** A task may require delivering findings to an external submission endpoint
 * (for example a range's /vuln API). The contract is derived from the
 * original user request so the host can promote a delivery intent after a
 * finding is independently verified and refuse to close a task whose
 * required delivery was never accepted. */
export type DeliveryKind='vuln_submission'|'generic_submission';
export interface DeliveryContract {
  required:boolean;
  kind:DeliveryKind;
  submit_url?:string;
  path:string;
  method:'POST';
  content_type:'application/json';
  range_code?:string;
  note:string;
}
export interface DeliverySource {
  goal?:unknown;description?:unknown;original_request?:unknown;
  web_targets?:unknown;modeling_targets?:unknown;
}
type Row=Record<string,any>;

const SUBMIT_URL_RE=/https?:\/\/[^\s<>"'`，。；、）)\]}]+/gi;
const SUBMIT_PATH_RE=/(?:^|[\s"'`(（:：])(\/(?:vuln|submit|validate|report)[A-Za-z0-9_\-/]*)/i;
const VULN_SIGNAL=/\/vuln(?:[\/?#\s"'`，。；、）)\]}:]|$)|range_code|漏洞提交|提交漏洞|提交并核对|靶场标识|提交.{0,8}得分/i;

function sourceText(task:DeliverySource):string{
  const parts:string[]=[];
  if(typeof task.goal==='string')parts.push(task.goal);
  if(typeof task.description==='string')parts.push(task.description);
  const original=task.original_request;
  if(original&&typeof original==='object'&&typeof (original as Row).text==='string')parts.push((original as Row).text);
  return parts.join('\n');
}
function declaredTargets(task:DeliverySource):string[]{
  const out:string[]=[];
  for(const raw of [task.web_targets,task.modeling_targets])if(Array.isArray(raw))for(const item of raw)if(typeof item==='string'&&/^https?:\/\//i.test(item))out.push(item);
  return [...new Set(out)];
}
function extractRangeCode(text:string):string|undefined{
  const patterns=[
    /range_code\s*[:=：]\s*["'`]?([A-Za-z0-9_.-]+)/i,
    /(?:靶场|range)(?:标识|代码|编号|id)\s*[:：=]?\s*["'`]?([A-Za-z0-9_.-]+)/i,
  ];
  for(const pattern of patterns){const match=text.match(pattern);if(match?.[1])return match[1];}
  return undefined;
}
export function deliveryContract(task:DeliverySource):DeliveryContract{
  const text=sourceText(task);
  const empty:DeliveryContract={required:false,kind:'generic_submission',path:'',method:'POST',content_type:'application/json',note:''};
  if(!text.trim()||!VULN_SIGNAL.test(text))return empty;
  let submitUrl:string|undefined,path='';
  const urls=[...text.matchAll(SUBMIT_URL_RE)].map(match=>match[0].replace(/[.,;:]+$/,''));
  for(const raw of urls){
    try{
      const url=new URL(raw);
      if(!['http:','https:'].includes(url.protocol))continue;
      if(/\/(?:vuln|submit|validate|report)(?:[\/?#]|$)/i.test(url.pathname)){
        url.search='';url.hash='';url.pathname=url.pathname.replace(/\/+$/,'')||'/';
        submitUrl=url.href.replace(/\/$/,'');path=url.pathname;break;
      }
    }catch{/* ignore malformed URL fragments in prose */}
  }
  if(!submitUrl){
    const relative=text.match(SUBMIT_PATH_RE)?.[1];
    if(relative){path=relative.replace(/\/+$/,'')||'/';const base=declaredTargets(task)[0];if(base){try{const target=new URL(base);submitUrl=target.origin+path;}catch{/* no usable declared target */}}}
  }
  if(!submitUrl&&!path){
    // /vuln mentioned without an absolute URL: derive from declared targets.
    if(/\/vuln/i.test(text)){path='/vuln';const base=declaredTargets(task)[0];if(base){try{submitUrl=new URL(base).origin+path;}catch{/* ignore */}}}
  }
  const required=!!(submitUrl||path);
  if(!required)return empty;
  const rangeCode=extractRangeCode(text);
  return {
    required:true,kind:'vuln_submission',...(submitUrl?{submit_url:submitUrl}:{}),path,method:'POST',content_type:'application/json',
    ...(rangeCode?{range_code:rangeCode}:{}),
    note:'提交接口通常只接受 POST + JSON 请求体（Content-Type: application/json）并需要正确的靶场标识（range_code）；GET 请求返回的“操作失败/靶场标识不匹配”是通用响应，不代表接口不可用。提交前先核对方法、JSON 字段与 range_code；成功响应通常包含 success:true。',
  };
}

/** Response classification for a submission POST: only an accepted 2xx
 * response counts. A generic failure body such as {"success":false} does not. */
export function submissionResponseSucceeded(result:unknown):boolean{
  if(!result||typeof result!=='object')return false;
  const row=result as Row,status=Number(row.status);
  if(!(status>=200&&status<300))return false;
  const body=typeof row.body==='string'?row.body.trim():'';
  if(!body)return false;
  let parsed:unknown;try{parsed=JSON.parse(body);}catch{/* plain text body */}
  if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)){
    const p=parsed as Row;
    if(typeof p.success==='boolean')return p.success===true;
    if(typeof p.ok==='boolean')return p.ok===true;
    if(p.code!==undefined&&typeof p.code==='number')return p.code===0||p.code===200;
    return !/(失败|不正确|不匹配|invalid|denied|error)/i.test(body);
  }
  return !/(失败|不正确|不匹配|invalid|denied|error)/i.test(body);
}

export interface DeliveryStatus {submitted:boolean;evidence_ids:number[];attempts:number;post_urls:string[];detail:string}
function matchesContract(url:string,contract:DeliveryContract):boolean{
  if(!url)return false;
  if(contract.submit_url)return matchesSurface({url},contract.submit_url);
  try{return new URL(url).pathname.toLowerCase().startsWith(contract.path.toLowerCase());}catch{return false;}
}
/** Scan worker tool receipts for POST submissions to the contract endpoint. */
export async function submissionEvidence(db:Pick<Pool,'query'>,taskId:number,contract:DeliveryContract):Promise<DeliveryStatus>{
  if(!contract.required)return {submitted:false,evidence_ids:[],attempts:0,post_urls:[],detail:''};
  const rows=(await db.query(`SELECT id,params,result,is_error,finished_at FROM tool_calls
    WHERE business_kind='worker' AND business_id LIKE 'task-'||$1::text||'-intent-%'
      AND tool_key='http_request' AND finished_at IS NOT NULL ORDER BY id`,[taskId])).rows;
  let attempts=0;const ids:number[]=[],postUrls:string[]=[];
  for(const row of rows){
    const params=row.params??{},url=String(params.url??'');
    if(!url||!matchesContract(url,contract))continue;
    if(String(params.method??'GET').toUpperCase()!=='POST')continue;
    attempts++;if(!postUrls.includes(url))postUrls.push(url);
    if(row.is_error)continue;
    if(submissionResponseSucceeded(row.result))ids.push(Number(row.id));
  }
  return {submitted:ids.length>0,evidence_ids:ids,attempts,post_urls:postUrls,
    detail:ids.length?`已有 ${ids.length} 次成功提交回执（#${ids.join(',#')}）`:attempts?`已有 ${attempts} 次 POST 尝试但没有成功响应`:'尚无提交接口的 POST 尝试'};
}

export function deliveryGuidance(contract:DeliveryContract):string{
  if(!contract.required)return '';
  return `\n【交付提交契约】任务要求把已验证结果提交到 ${contract.submit_url??contract.path}。必须使用 POST（Content-Type: application/json）${contract.range_code?`，并携带 range_code=${contract.range_code}`:''}。GET 或字段缺失时接口返回的“操作失败/靶场标识不匹配”是通用响应，不代表接口不可用；先核对请求方法、JSON 字段与 range_code，提交成功后把实际回执与响应结果写入事实。宿主会在存在已验证发现后把提交意图提升为 unlock 优先级，并在尚无成功提交回执前拒绝结案。`;
}

/** Create or promote a host-owned delivery intent after a finding is verified.
 * Existing planner/worker submission intents are promoted to unlock priority
 * instead of duplicating work. */
export async function ensureSubmissionIntent(c:PoolClient,task:Row,contract:DeliveryContract):Promise<number|null>{
  if(!contract.required||!task?.id||!task.exploration_id)return null;
  const patch=JSON.stringify({scheduling_class:'unlock',delivery_submission:contract,test_key:'delivery-submission'});
  const existing=(await c.query(`SELECT id,state FROM exploration_nodes
    WHERE task_id=$1 AND kind='intent' AND assessment_state='active'
      AND (payload->>'delivery_submission' IS NOT NULL OR payload->>'test_key'='delivery-submission'
        OR (COALESCE(title,'')||' '||COALESCE(payload->>'summary','')) ~* '(/vuln|漏洞提交|提交漏洞|range_code)')
    ORDER BY CASE WHEN state IN('open','running') THEN 0 ELSE 1 END,id DESC LIMIT 1`,[task.id])).rows[0];
  if(existing){
    const state=String(existing.state);
    if(state==='done')return null;
    if(state==='open'||state==='running'){
      await c.query(`UPDATE exploration_nodes SET payload=payload||$2::jsonb,priority=GREATEST(priority,9),updated_at=now() WHERE id=$1`,[existing.id,patch]);
      return Number(existing.id);
    }
    // blocked/exhausted/stopped/paused: a newly verified finding justifies retrying delivery.
    await c.query(`UPDATE exploration_nodes SET state='open',blocked_reason=NULL,claimed_by=NULL,claimed_at=NULL,not_before=NULL,
      payload=payload||$2::jsonb,priority=GREATEST(priority,9),content_version=content_version+1,updated_at=now() WHERE id=$1`,[existing.id,patch]);
    return Number(existing.id);
  }
  const verified=(await c.query("SELECT 1 FROM findings WHERE task_id=$1 AND verification_status='verified' LIMIT 1",[task.id])).rowCount;
  if(!verified)return null;
  const summary=`提交已验证发现并核对结果：${contract.submit_url??contract.path}`;
  const payload={
    summary,delivery_submission:contract,scheduling_class:'unlock',test_key:'delivery-submission',
    stop_condition:`使用 POST ${contract.submit_url??contract.path}（application/json${contract.range_code?`，range_code=${contract.range_code}`:''}）提交已验证发现，读取并核对响应中的 success/得分字段，记录实际执行回执与结果事实。GET 返回通用“操作失败”不代表接口不可用，先核对方法与字段。`,
  };
  const id=Number((await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
    VALUES($1,$2,'intent','open','delivery',$3,$4,$5::jsonb) RETURNING id`,[task.id,task.exploration_id,9,summary.slice(0,240),JSON.stringify(payload)])).rows[0].id);
  await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'delivery_intent_created',$2)",[String(task.id),JSON.stringify({intent_id:id,submit_url:contract.submit_url??contract.path,range_code:contract.range_code??null})]);
  return id;
}
