import {createHash} from 'node:crypto';
import type {Pool} from 'pg';
import {isExecutionEvidenceTool} from '../../storage/tool-receipt.ts';
import {receiptExecutionComplete,receiptTargetsAsset} from '../assets/test-evidence.ts';

export type DB=Pick<Pool,'query'>;
export type Row=Record<string,any>;
export const hashJson=(value:unknown)=>createHash('sha256').update(JSON.stringify(value??null)).digest('hex');

export function terminalFailure(result:unknown,params:Row):boolean{
 if(result==null||params?.run_in_background===true)return false;
 const row=result as Row;
 if(row.running===true||row.dispatched===true||['pending','running','unknown_outcome','blocked','denied','cancelled'].includes(row.state)||['pending','running'].includes(row.status))return false;
 // A completed command error can establish a missing prerequisite; admission
 // denial cannot, because it has no execution duration in the first place.
 return row.ok===false||row.isError===true||row.state==='failed'||row.status==='failed';
}

export function matchesSurface(params:unknown,surface:string):boolean{
 if(receiptTargetsAsset(params,{url:surface}))return true;
 let scope:URL;try{scope=new URL(surface);}catch{return false;}
 if(!['http:','https:'].includes(scope.protocol))return false;
 const values:string[]=[];const walk=(value:unknown,depth=0)=>{if(depth>8)return;if(typeof value==='string')values.push(value);else if(value&&typeof value==='object')for(const item of Object.values(value))walk(item,depth+1);};walk(params);
 return values.some(value=>[...value.matchAll(/https?:\/\/[^\s"'`<>]+/g)].some(match=>{
  let url:URL;try{url=new URL(match[0]);}catch{return false;}
  const prefix=scope.pathname.endsWith('/')?scope.pathname:scope.pathname+'/';
  return url.origin===scope.origin&&(url.pathname===scope.pathname||url.pathname.startsWith(prefix))&&(!scope.search||url.search===scope.search);
 }));
}

export interface ReceiptQuery {
 taskId:number;intentId:number;assignedAt?:string|Date|null;claimedAt?:string|Date|null;
 receiptIds?:number[]|null;surface?:string;allowFailure?:boolean;
}

/** Completed execution receipts owned by one task intent attempt. Shared by hypothesis and finding verification. */
export async function executionReceipts(db:DB,q:ReceiptQuery):Promise<Row[]>{
 const found=(await db.query(`SELECT c.*,c.ts::text AS called_at,c.finished_at::text AS completed_at FROM tool_calls c
  WHERE c.business_kind='worker' AND c.business_id=$1 AND c.execution_ms IS NOT NULL AND c.execution_ms>=0
   AND c.finished_at IS NOT NULL
   AND c.ts>=GREATEST(COALESCE($2::timestamptz,'-infinity'::timestamptz),COALESCE($3::timestamptz,'-infinity'::timestamptz))
   AND ($4::bigint[] IS NULL OR c.id=ANY($4::bigint[])) ORDER BY c.id`,
  [`task-${q.taskId}-intent-${q.intentId}`,q.assignedAt??null,q.claimedAt??null,q.receiptIds??null])).rows;
 return found.filter(r=>isExecutionEvidenceTool(String(r.tool_key))&&(q.allowFailure||!r.is_error)&&
  (receiptExecutionComplete(r.result,r.params)||q.allowFailure&&terminalFailure(r.result,r.params))&&(!q.surface||matchesSurface(r.params,q.surface)));
}

export function receiptSnapshot(r:Row){
 return {id:Number(r.id),tool:String(r.tool_key),finished_at:r.completed_at,execution_ms:Number(r.execution_ms),
  params_sha256:hashJson(r.params),result_sha256:hashJson(r.result)};
}

export function receiptSnapshotMatches(snapshot:Row,r:Row):boolean{
 const finished=Number(new Date(snapshot?.finished_at)),completed=Number(new Date(r.completed_at));
 return Number(snapshot?.id)===Number(r.id)&&snapshot?.tool===String(r.tool_key)&&Number(snapshot?.execution_ms)===Number(r.execution_ms)
  &&Number.isFinite(finished)&&Number.isFinite(completed)&&finished===completed
  &&snapshot?.params_sha256===hashJson(r.params)&&snapshot?.result_sha256===hashJson(r.result);
}
