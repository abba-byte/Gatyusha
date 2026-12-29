import type {Pool} from 'pg';
import {deliveryContract,submissionEvidence} from './delivery.ts';

type Row=Record<string,any>;

export interface SubmittedItem {
  url:string;
  type:string;
  name:string;
  params:unknown;
  raw:Row;
}

function firstString(row:Row,keys:string[]):string{
  for(const key of keys){
    const value=row[key];
    if(typeof value==='string'&&value.trim())return value.trim();
  }
  return '';
}

function extractFromObject(object:Row,out:SubmittedItem[]):void{
  for(const nestedKey of ['vulns','items','vulnerabilities','findings','records']){
    const nested=object[nestedKey];
    if(Array.isArray(nested))for(const item of nested)if(item&&typeof item==='object')extractFromObject(item as Row,out);
  }
  const url=firstString(object,['vuln_url','url','path','endpoint','vuln_path','target']);
  const type=firstString(object,['vuln_type','type','vulnclass','category','vuln_name','title','name']);
  if(!url&&!type)return;
  const title=firstString(object,['name','title']);
  const params=object.params??object.parameters??null;
  out.push({url,type:type||'未分类',name:title||`${type||'提交项'}${url?` · ${url}`:''}`,params,raw:object});
}

function extractSubmittedItems(row:Row):SubmittedItem[]{
  const out:SubmittedItem[]=[];
  if(row.tool_key!=='http_request')return out;
  const body=row.params?.body;
  let parsed:unknown=body;
  if(typeof body==='string'){
    try{parsed=JSON.parse(body);}catch{return out;}
  }
  const visit=(value:unknown)=>{
    if(Array.isArray(value)){for(const item of value)visit(item);}
    else if(value&&typeof value==='object')extractFromObject(value as Row,out);
  };
  visit(parsed);
  return out;
}

function escapeRegExp(value:string):string{return value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');}

function urlMatcher(url:string):RegExp{
  let pattern='';
  for(const token of url.toLowerCase().split(/(\{[^/}]+\}|\*+)/g)){
    if(!token)continue;
    if(token.startsWith('{')&&token.endsWith('}'))pattern+='[^/\\s)"\'，。]+';
    else if(token.startsWith('*'))pattern+='.*';
    else pattern+=escapeRegExp(token);
  }
  return new RegExp(pattern);
}

function alreadyRegistered(item:SubmittedItem,findings:Row[]):boolean{
  if(!item.url)return false;
  const matcher=urlMatcher(item.url);
  const type=item.type.toLowerCase();
  for(const finding of findings){
    const text=[finding.name,finding.summary,finding.evidence,finding.detail,finding.vulnclass].filter(Boolean).join(' ').toLowerCase();
    if(!matcher.test(text))continue;
    const vulnclass=String(finding.vulnclass??'').toLowerCase();
    if(!type||vulnclass.includes(type)||text.includes(type))return true;
  }
  return false;
}

/** Generic delivery-to-finding sync: every accepted submission receipt is mirrored once as a platform finding. */
export async function syncDeliveryFindings(pool:Pool,taskId:number,task:Row):Promise<{added:number;total:number}>{
  const contract=deliveryContract(task);
  if(!contract.required||contract.kind!=='vuln_submission')return {added:0,total:0};
  const evidence=await submissionEvidence(pool,taskId,contract);
  if(!evidence.evidence_ids.length)return {added:0,total:0};
  const calls=(await pool.query('SELECT id,tool_key,params,result FROM tool_calls WHERE id=ANY($1::bigint[]) ORDER BY id',[evidence.evidence_ids])).rows as Row[];
  const items:SubmittedItem[]=[];
  for(const call of calls)for(const item of extractSubmittedItems(call))items.push(item);
  if(!items.length)return {added:0,total:0};
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('delivery-sync:'||$1::text))",[taskId]);
    const owner=(await client.query('SELECT exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
    if(!owner){await client.query('ROLLBACK');return {added:0,total:0};}
    const existing=(await client.query('SELECT id,vulnclass,name,summary,evidence,detail FROM findings WHERE task_id=$1',[taskId])).rows as Row[];
    let added=0;
    for(const item of items){
      if(alreadyRegistered(item,existing))continue;
      const name=item.name.slice(0,200);
      const summary=`交付提交回执自动登记：${item.name}${item.url?` @ ${item.url}`:''}`.slice(0,4000);
      const evidence=JSON.stringify(item.raw).slice(0,4000);
      const severity='medium';
      const payload={vulnclass:item.type,name,severity,summary,evidence:{by:'delivery_sync',poc:evidence},source:'delivery_sync'};
      const node=(await client.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,payload,priority,state,origin) VALUES($1,$2,'finding',$3::jsonb,9,'confirmed','delivery_sync') RETURNING id",
        [taskId,owner.exploration_id,JSON.stringify(payload)])).rows[0].id;
      const finding=(await client.query("INSERT INTO findings(task_id,node_id,vulnclass,name,severity,summary,evidence,worker,asset_ids,detail) VALUES($1,$2,$3,$4,$5,$6,$7,'delivery_sync','[]'::jsonb,$6) RETURNING id",
        [taskId,node,item.type,name,severity,summary,evidence])).rows[0];
      existing.push({id:finding.id,vulnclass:item.type,name,summary,evidence,detail:summary});
      added++;
    }
    await client.query('COMMIT');
    return {added,total:existing.length};
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
}