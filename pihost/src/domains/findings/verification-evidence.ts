import type {PoolClient} from 'pg';
import {executionReceipts,receiptSnapshot,receiptSnapshotMatches,type DB,type Row} from '../tasks/evidence-receipts.ts';

export interface VerificationIntent {id:number;attempts:number;claimed_at:string|Date|null;}
export interface VerificationRoles {baseline_id?:number|null;proof_id?:number|null;control_id?:number|null;}
export interface VerificationRecord {
 taskId:number;findingId:number;evidenceVersion:number;reviewIntentId:number|null;state:string;createdAt:string|Date;
 evidenceRoles:unknown;evidenceReceipts:unknown;
}

const positiveId=(value:unknown):number=>{const n=Number(value);return Number.isSafeInteger(n)&&n>0?n:0;};
export function roleIds(roles:VerificationRoles):[number,number,number]{
 return [positiveId(roles.baseline_id),positiveId(roles.proof_id),positiveId(roles.control_id)];
}

/** Active observed fact yielded by the review intent in its current attempt. */
async function reviewFact(db:DB,taskId:number,factId:number,intent:VerificationIntent):Promise<Row|undefined>{
 return (await db.query(`SELECT n.id,n.created_at::text AS created_at,
   COALESCE((n.payload#>>ARRAY['intent_confirmed_at',$3::text])::timestamptz,n.created_at)::text AS effective_at
  FROM exploration_nodes n
  WHERE n.task_id=$1 AND n.id=$2 AND n.kind='fact' AND n.state='confirmed' AND n.assessment_state='active'
   AND n.payload->>'confidence'='observed' AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>'')
   AND EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=$3::bigint AND e.dst_id=n.id AND e.rel='yields')
   AND (n.payload#>>ARRAY['intent_attempts',$3::text]=$4::text OR ($5::timestamptz IS NOT NULL AND n.created_at>=$5::timestamptz))`,
  [taskId,factId,intent.id,intent.attempts,intent.claimed_at])).rows[0];
}

/** Validate that baseline/proof/control facts each rest on a distinct completed execution receipt. */
export async function requireVerificationEvidence(c:PoolClient,input:{
 taskId:number;verification:Row;intent:VerificationIntent;roles:VerificationRoles;executionIds?:unknown;
}):Promise<Row[]>{
 const ids=roleIds(input.roles);
 if(ids.some(id=>!id)||new Set(ids).size!==3)throw new Error('verified需baseline_id、proof_id、control_id三个独立事实引用');
 if(!(input.intent.attempts>=1)||!input.intent.claimed_at)throw new Error('verified需要当前复核意图已认领的attempt；请实际执行并保存证据，或提交needs_evidence');
 const facts:Row[]=[];
 for(const id of ids){
  const fact=await reviewFact(c,input.taskId,id,input.intent);
  if(!fact)throw new Error('证据必须由当前复核意图独立取得');
  if(new Date(fact.effective_at)<new Date(input.verification.created_at))throw new Error('需本次复核新取得的证据');
  facts.push(fact);
 }
 const base={taskId:input.taskId,intentId:input.intent.id,assignedAt:input.verification.created_at,claimedAt:input.intent.claimed_at};
 let ordered:Row[];
 if(input.executionIds!==undefined){
  if(!Array.isArray(input.executionIds)||input.executionIds.length!==3||input.executionIds.some(id=>!Number.isSafeInteger(id)||id<=0)||new Set(input.executionIds).size!==3)
   throw new Error('execution_ids需要按baseline、proof、control顺序提供三个不同执行回执');
  const wanted=input.executionIds as number[];
  const found=await executionReceipts(c,{...base,receiptIds:wanted});
  ordered=wanted.map(id=>found.find(r=>Number(r.id)===id)).filter(Boolean) as Row[];
  if(ordered.length!==3)throw new Error('verified需要当前复核意图当前attempt取得的baseline、proof、control三条有效执行回执；请实际执行并保存证据，或提交needs_evidence');
  for(let i=0;i<3;i++)if(new Date(facts[i]!.effective_at)<new Date(ordered[i]!.completed_at))throw new Error('baseline/proof/control事实必须分别在对应执行回执完成后取得');
 }else{
  const all=await executionReceipts(c,base);
  ordered=new Array(3);
  let nextId=Infinity;
  for(let i=2;i>=0;i--){
   const candidate=[...all].reverse().find(r=>Number(r.id)<nextId&&new Date(facts[i]!.effective_at)>=new Date(r.completed_at));
   if(!candidate)throw new Error('verified需要当前复核意图当前attempt取得的baseline、proof、control三条有效执行回执；请实际执行并保存证据，或提交needs_evidence');
   ordered[i]=candidate;nextId=Number(candidate.id);
  }
 }
 return ordered.map(receiptSnapshot);
}

/** Re-verify stored receipts and facts. Used by completion gates and report validation. */
export async function findingVerificationConverged(db:DB,record:VerificationRecord):Promise<boolean>{
 try{
  if(record.state!=='verified'||!record.reviewIntentId||!record.createdAt)return false;
  const ids=roleIds((record.evidenceRoles??{}) as VerificationRoles);
  if(ids.some(id=>!id)||new Set(ids).size!==3)return false;
  const snapshots=Array.isArray(record.evidenceReceipts)?record.evidenceReceipts as Row[]:[];
  if(snapshots.length!==3)return false;
  const receiptIds=snapshots.map(s=>positiveId(s?.id));
  if(receiptIds.some(id=>!id)||new Set(receiptIds).size!==3)return false;
  const intentRow=(await db.query("SELECT id,attempts,claimed_at::text AS claimed_at FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[record.reviewIntentId,record.taskId])).rows[0];
  if(!intentRow||Number(intentRow.attempts)<1||!intentRow.claimed_at)return false;
  const intent:VerificationIntent={id:Number(intentRow.id),attempts:Number(intentRow.attempts),claimed_at:intentRow.claimed_at};
  const current=await executionReceipts(db,{taskId:record.taskId,intentId:intent.id,assignedAt:record.createdAt,claimedAt:intent.claimed_at,receiptIds});
  if(current.length!==3)return false;
  for(let i=0;i<3;i++){
   const snapshot=snapshots[i]!,receipt=current.find(r=>Number(r.id)===receiptIds[i]);
   if(!receipt||!receiptSnapshotMatches(snapshot,receipt))return false;
   const fact=await reviewFact(db,record.taskId,ids[i]!,intent);
   if(!fact||new Date(fact.effective_at)<new Date(record.createdAt)||new Date(fact.effective_at)<new Date(receipt.completed_at))return false;
  }
  return true;
 }catch{return false;}
}

/** Downgrade confirmed findings whose stored verification no longer has three valid receipts. */
export async function reconcileFindingVerifications(db:DB,taskId:number):Promise<number>{
 const rows=(await db.query(`SELECT v.id,v.finding_id,v.task_id,v.evidence_version,v.review_intent_id,v.state,v.created_at::text AS created_at,
   v.evidence_roles,v.evidence_receipts
  FROM finding_verifications v JOIN findings f ON f.id=v.finding_id AND f.evidence_version=v.evidence_version
  WHERE v.task_id=$1 AND v.state='verified' ORDER BY v.id`,[taskId])).rows;
 let changed=0;
 for(const row of rows){
  const converged=await findingVerificationConverged(db,{
   taskId:Number(row.task_id),findingId:Number(row.finding_id),evidenceVersion:Number(row.evidence_version),
   reviewIntentId:row.review_intent_id==null?null:Number(row.review_intent_id),state:row.state,createdAt:row.created_at,
   evidenceRoles:row.evidence_roles,evidenceReceipts:row.evidence_receipts,
  });
  if(converged)continue;
  await db.query("UPDATE finding_verifications SET state='needs_evidence',summary=CASE WHEN btrim(summary)='' THEN '缺少基线/证明/负对照三条有效执行回执，需重新独立复核' ELSE summary END,finished_at=COALESCE(finished_at,now()) WHERE id=$1 AND state='verified'",[row.id]);
  await db.query("UPDATE findings SET verification_status='needs_evidence' WHERE id=$1 AND evidence_version=$2 AND verification_status='verified'",[row.finding_id,row.evidence_version]);
  changed++;
 }
 // A verified finding without a matching verified record is not confirmed evidence either.
 const orphaned=await db.query(`UPDATE findings f SET verification_status='needs_evidence'
  WHERE f.task_id=$1 AND f.verification_status='verified'
   AND NOT EXISTS(SELECT 1 FROM finding_verifications v WHERE v.finding_id=f.id AND v.evidence_version=f.evidence_version AND v.state='verified')`,[taskId]);
 changed+=orphaned.rowCount??0;
 return changed;
}
