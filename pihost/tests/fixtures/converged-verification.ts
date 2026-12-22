import type {Pool} from 'pg';
import type {ExplorationService} from '../../src/domains/exploration/service.ts';
import {requireVerificationEvidence} from '../../src/domains/findings/verification-evidence.ts';

/** Insert a completed worker execution receipt for a fixture intent attempt. */
export async function recordExecutionReceipt(pool:Pool,taskId:number,intentId:number,options:Record<string,any>={}):Promise<number>{
 const label=String(options.label??'probe');
 const params=options.params??{url:`http://fixture.invalid/${label}`};
 const result=options.result??{ok:true,status:200,body:`fixture ${label}`};
 const row=(await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,finished_at)
  VALUES('worker',$1,$2,$3::jsonb,$4::jsonb,$5,$6,COALESCE($7::timestamptz,clock_timestamp())) RETURNING id`,[
  `task-${taskId}-intent-${intentId}`,String(options.toolKey??'http_request'),JSON.stringify(params),JSON.stringify(result),
  options.isError??false,options.executionMs??25,options.finishedAt??null])).rows[0];
 return Number(row.id);
}

/** Seed a genuinely converged verification (three receipts, three facts, current attempt) for integration fixtures. */
export async function seedConvergedFindingVerification(pool:Pool,graph:ExplorationService,input:{
 taskId:number;findingId:number;evidenceVersion?:number;state?:string;label?:string;
}):Promise<Record<string,any>>{
 const state=input.state??'verified';
 const evidenceVersion=input.evidenceVersion??Number((await pool.query('SELECT evidence_version FROM findings WHERE id=$1',[input.findingId])).rows[0].evidence_version);
 const existing=(await pool.query('SELECT * FROM finding_verifications WHERE finding_id=$1 AND evidence_version=$2',[input.findingId,evidenceVersion])).rows[0];
 const verificationId=existing?Number(existing.id):Number((await pool.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state) VALUES($1,$2,$3,'pending') RETURNING id",[input.findingId,input.taskId,evidenceVersion])).rows[0].id);
 if(state!=='verified'){
  await pool.query("UPDATE finding_verifications SET state=$2,summary=$3,proof_ids='[]'::jsonb,evidence_roles='{}'::jsonb,evidence_receipts='[]'::jsonb,finished_at=now() WHERE id=$1",[verificationId,state,state==='not_reproduced'?'Independent fixture not reproduced':'Independent fixture needs evidence']);
  await pool.query('UPDATE findings SET verification_status=$2 WHERE id=$1',[input.findingId,state]);
  return (await pool.query('SELECT * FROM finding_verifications WHERE id=$1',[verificationId])).rows[0];
 }
 const label=input.label??('fixture-'+verificationId+'-'+Date.now());
 const reviewId=Number((await pool.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload,attempts,claimed_at)
  SELECT t.id,t.exploration_id,'intent','done','verification',7,$2,'{}'::jsonb,1,clock_timestamp()
  FROM tasks t WHERE t.id=$1 RETURNING id`,[input.taskId,`independent fixture review ${label}`])).rows[0].id);
 for(const role of ['baseline','proof','control'])await recordExecutionReceipt(pool,input.taskId,reviewId,{label:`${role}-${label}`,params:{url:`http://fixture.invalid/${label}/${role}`},result:{ok:true,status:200,body:`fixture ${role} ${label}`}});
 const factIds:number[]=[];
 for(const role of ['baseline','proof','control'])factIds.push(await graph.recordFact(input.taskId,{summary:`independent ${role} ${label}`,confidence:'observed',evidence:`fixture response ${role} ${label}`},'worker',reviewId));
 const roles={baseline_id:factIds[0]!,proof_id:factIds[1]!,control_id:factIds[2]!};
 const verification=(await pool.query('SELECT * FROM finding_verifications WHERE id=$1',[verificationId])).rows[0];
 const intent=(await pool.query("SELECT id,attempts,claimed_at::text AS claimed_at FROM exploration_nodes WHERE id=$1",[reviewId])).rows[0];
 const snapshots=await requireVerificationEvidence(pool as any,{taskId:input.taskId,verification,intent:{id:Number(intent.id),attempts:Number(intent.attempts),claimed_at:intent.claimed_at},roles});
 await pool.query(`UPDATE finding_verifications SET review_intent_id=$2,state='verified',summary=$3,proof_ids=$4::jsonb,evidence_roles=$5::jsonb,evidence_receipts=$6::jsonb,finished_at=now() WHERE id=$1`,
  [verificationId,reviewId,'Independent fixture verification',JSON.stringify(factIds),JSON.stringify(roles),JSON.stringify(snapshots)]);
 await pool.query('UPDATE findings SET verification_status=$2 WHERE id=$1',[input.findingId,state]);
 return (await pool.query('SELECT * FROM finding_verifications WHERE id=$1',[verificationId])).rows[0];
}
