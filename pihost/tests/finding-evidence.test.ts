import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {AdaptiveOrchestration} from '../src/domains/tasks/adaptive.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {pendingFindingValidations} from '../src/domains/findings/report-validation.ts';
import {findingVerificationConverged,reconcileFindingVerifications} from '../src/domains/findings/verification-evidence.ts';
import {getCompletionReview,confirmCompletionReview} from '../src/domains/tasks/completion-review.ts';
import {recordExecutionReceipt} from './fixtures/converged-verification.ts';

const base=loadConfig(),schema='finding_evidence_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});
await admin.query('CREATE SCHEMA '+schema);
const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
await runMigrations(pool);
const graph=new ExplorationService(pool),adaptive=new AdaptiveOrchestration(pool),findings=new FindingsService(pool,'');
await adaptive.seed();
after(async()=>{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();});

let sequence=0;
async function setup(){
 const tid=Number((await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES('evidence fixture','local authorized fixture','running','pentest') RETURNING id")).rows[0].id);
 await graph.ensure(tid);
 const source=await graph.addIntent(tid,{summary:'source intent '+tid});
 await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[source]);
 const sourceFact=await graph.recordFact(tid,{summary:'source observation '+tid,confidence:'observed',evidence:'source fixture response'},'worker',source);
 const found=await findings.record({task_id:tid,intent_id:source,name:'evidence fixture finding '+tid,vulnclass:'authorization',severity:'medium',summary:'source observation',evidence:'source fixture response'});
 const findingId=Number(found.finding_id);
 const job=(await pool.query('SELECT * FROM finding_verifications WHERE finding_id=$1',[findingId])).rows[0];
 assert.ok(job?.review_intent_id,'finding verification job enqueued');
 const review=Number(job.review_intent_id);
 await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[review]);
 const ctx={taskId:tid,intentId:review,agentKey:'worker',businessKind:'worker',businessId:`task-${tid}-intent-${review}`};
 const sourceCtx={...ctx,intentId:source,businessId:`task-${tid}-intent-${source}`};
 await adaptive.verificationContext(ctx);
 const label=()=>`fixture-${tid}-${++sequence}`;
 async function receipt(intent:number=review,options:Record<string,any>={}){return recordExecutionReceipt(pool,tid,intent,{label:label(),...options});}
 async function fact(intent:number=review,text='independent observation'){
  const l=label();
  return graph.recordFact(tid,{summary:`${text} ${l}`,confidence:'observed',evidence:`fixture response ${l}`},'worker',intent);
 }
 async function threeRoles(){
  const roles:Record<string,number>={};
  for(const role of ['baseline','proof','control']){await receipt();roles[`${role}_id`]=await fact(review,`independent ${role}`);}
  return roles;
 }
 async function submit(verdict:string,p:Record<string,unknown>={}){
  return adaptive.submitVerification(ctx,{verdict,summary:'independent fixture verification conclusion',proof_ids:[],...p});
 }
 return {tid,source,sourceFact,sourceCtx,findingId,job,review,ctx,receipt,fact,threeRoles,submit};
}

test('verified requires three ordered execution receipts and auto-matches facts to receipts',async()=>{
 const s=await setup(),roles=await s.threeRoles();
 await s.submit('verified',{proof_ids:Object.values(roles),...roles});
 const row=(await pool.query('SELECT state,evidence_roles,evidence_receipts FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0];
 assert.equal(row.state,'verified');
 assert.equal(row.evidence_receipts.length,3);
 const ids=row.evidence_receipts.map((snapshot:Record<string,any>)=>Number(snapshot.id));
 assert.equal(new Set(ids).size,3);
 for(const snapshot of row.evidence_receipts){
  assert.equal(snapshot.tool,'http_request');
  assert.equal(typeof snapshot.finished_at,'string');
  assert.equal(snapshot.execution_ms,25);
  assert.match(snapshot.params_sha256,/^[a-f0-9]{64}$/);
  assert.match(snapshot.result_sha256,/^[a-f0-9]{64}$/);
 }
 assert.equal(Number(row.evidence_roles.baseline_id),roles.baseline_id);
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[s.findingId])).rows[0].verification_status,'verified');
 assert.equal((await pool.query('SELECT finding_report_verification_passed($1,$2) AS ok',[s.findingId,0])).rows[0].ok,true);
 const event=(await pool.query("SELECT payload FROM business_events WHERE business_id=$1 AND event_type='finding_verification_completed' ORDER BY seq DESC LIMIT 1",[String(s.tid)])).rows[0].payload;
 assert.deepEqual(event.evidence_receipt_ids,ids);
 assert.equal(await findingVerificationConverged(pool,{taskId:s.tid,findingId:s.findingId,evidenceVersion:0,reviewIntentId:s.review,state:'verified',createdAt:(await pool.query('SELECT created_at::text AS created_at FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0].created_at,evidenceRoles:row.evidence_roles,evidenceReceipts:row.evidence_receipts}),true);
 // A converged verification can publish; the SQL guard checks receipts, not only state.
 await pool.query("UPDATE finding_report_jobs SET state='completed' WHERE finding_id=$1",[s.findingId]);
 await pool.query('UPDATE findings SET report_status=\'completed\',report_evidence_version=evidence_version WHERE id=$1',[s.findingId]);
 assert.equal((await pool.query('SELECT report_status FROM findings WHERE id=$1',[s.findingId])).rows[0].report_status,'completed');
 assert.deepEqual(await pendingFindingValidations(pool,s.tid),[]);
});

test('explicit execution_ids order is enforced and duplicate or foreign receipts are rejected',async()=>{
 const s=await setup(),receiptIds:number[]=[],facts:number[]=[];
 for(const role of ['baseline','proof','control']){receiptIds.push(await s.receipt());facts.push(await s.fact(s.review,`independent ${role}`));}
 const roles={baseline_id:facts[0]!,proof_id:facts[1]!,control_id:facts[2]!};
 await assert.rejects(s.submit('verified',{proof_ids:facts,...roles,execution_ids:[receiptIds[2],receiptIds[1],receiptIds[0]]}),/回执完成后|对应执行回执/);
 await assert.rejects(s.submit('verified',{proof_ids:facts,...roles,execution_ids:[receiptIds[0],receiptIds[0],receiptIds[2]]}),/三个不同执行回执/);
 const foreign=await s.receipt(s.source);
 await assert.rejects(s.submit('verified',{proof_ids:facts,...roles,execution_ids:[receiptIds[0],receiptIds[1],foreign]}),/三条有效执行回执/);
 await s.submit('verified',{proof_ids:facts,...roles,execution_ids:receiptIds});
 const row=(await pool.query('SELECT state,evidence_receipts FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0];
 assert.equal(row.state,'verified');
 assert.deepEqual(row.evidence_receipts.map((snapshot:Record<string,any>)=>Number(snapshot.id)),receiptIds);
});

test('missing, background, failed, or too-early receipts cannot support verified',async(t)=>{
 await t.test('no receipts at all',async()=>{
  const s=await setup(),facts=[await s.fact(s.review,'baseline'),await s.fact(s.review,'proof'),await s.fact(s.review,'control')];
  await assert.rejects(s.submit('verified',{proof_ids:facts,baseline_id:facts[0],proof_id:facts[1],control_id:facts[2]}),/三条有效执行回执/);
 });
 await t.test('background receipt',async()=>{
  const s=await setup(),roles:Record<string,number>={};
  await s.receipt(s.review,{params:{url:'http://fixture.invalid/background',run_in_background:true},result:{ok:true,status:200,body:'started'}});
  roles.baseline_id=await s.fact(s.review,'baseline');
  for(const role of ['proof','control']){await s.receipt();roles[`${role}_id`]=await s.fact(s.review,`independent ${role}`);}
  await assert.rejects(s.submit('verified',{proof_ids:Object.values(roles),...roles}),/三条有效执行回执/);
 });
 await t.test('background completion text receipt',async()=>{
  const s=await setup(),roles:Record<string,number>={};
  await s.receipt(s.review,{result:{content:[{type:'text',text:'Command running in background with ID: fixture-job'}]}});
  roles.baseline_id=await s.fact(s.review,'baseline');
  for(const role of ['proof','control']){await s.receipt();roles[`${role}_id`]=await s.fact(s.review,`independent ${role}`);}
  await assert.rejects(s.submit('verified',{proof_ids:Object.values(roles),...roles}),/三条有效执行回执/);
 });
 await t.test('failed receipt',async()=>{
  const s=await setup(),roles:Record<string,number>={};
  await s.receipt(s.review,{isError:true,result:{ok:false,error:'denied'}});
  roles.baseline_id=await s.fact(s.review,'baseline');
  for(const role of ['proof','control']){await s.receipt();roles[`${role}_id`]=await s.fact(s.review,`independent ${role}`);}
  await assert.rejects(s.submit('verified',{proof_ids:Object.values(roles),...roles}),/三条有效执行回执/);
 });
 await t.test('fact recorded before its matching receipt',async()=>{
  const s=await setup();
  const baseline=await s.fact(s.review,'baseline before receipt');
  const proofReceipt=await s.receipt();const proof=await s.fact(s.review,'proof');
  const controlReceipt=await s.receipt();const control=await s.fact(s.review,'control');
  assert.ok(proofReceipt&&controlReceipt);
  await assert.rejects(s.submit('verified',{proof_ids:[baseline,proof,control],baseline_id:baseline,proof_id:proof,control_id:control}),/三条有效执行回执/);
 });
});

test('ownership, attempt and fact quality are enforced',async(t)=>{
 await t.test('source-intent fact cannot self-verify',async()=>{
  const s=await setup();const roles:Record<string,number>={};
  for(const role of ['baseline','proof']){await s.receipt();roles[`${role}_id`]=await s.fact(s.review,`independent ${role}`);}
  roles.control_id=await s.fact(s.source,'source fact');
  await assert.rejects(s.submit('verified',{proof_ids:Object.values(roles),...roles}),/独立/);
 });
 await t.test('old attempt facts and receipts are rejected',async()=>{
  const s=await setup(),roles=await s.threeRoles();
  await pool.query("UPDATE exploration_nodes SET attempts=attempts+1,claimed_at=clock_timestamp() WHERE id=$1",[s.review]);
  await assert.rejects(s.submit('verified',{proof_ids:Object.values(roles),...roles}),/独立|回执|当前复核意图/);
 });
 await t.test('unclaimed attempt without receipts cannot prove verified',async()=>{
  const s=await setup();
  const facts=[await s.fact(s.review,'baseline'),await s.fact(s.review,'proof'),await s.fact(s.review,'control')];
  await pool.query("UPDATE exploration_nodes SET attempts=0,claimed_at=NULL WHERE id=$1",[s.review]);
  await assert.rejects(s.submit('verified',{proof_ids:facts,baseline_id:facts[0],proof_id:facts[1],control_id:facts[2]}),/已认领的attempt/);
 });
 await t.test('fact without actual evidence is rejected',async()=>{
  const s=await setup(),roles:Record<string,number>={};
  for(const role of ['baseline','proof']){await s.receipt();roles[`${role}_id`]=await s.fact(s.review,`independent ${role}`);}
  await s.receipt();
  roles.control_id=await graph.recordFact(s.tid,{summary:'claimed observation without evidence',confidence:'observed'},'worker',s.review);
  await assert.rejects(s.submit('verified',{proof_ids:Object.values(roles),...roles}),/独立|observed|证据/);
 });
});

test('not_reproduced and needs_evidence remain supported without three receipts',async()=>{
 const s=await setup();
 const baselineReceipt=await s.receipt();assert.ok(baselineReceipt);
 const baseline=await s.fact(s.review,'baseline observation');
 await assert.rejects(s.submit('not_reproduced',{proof_ids:[baseline],baseline_id:baseline}),/未复现/);
 const control=await s.fact(s.review,'control observation');
 await s.submit('not_reproduced',{proof_ids:[baseline,control],baseline_id:baseline,control_id:control});
 let row=(await pool.query('SELECT state,evidence_receipts FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0];
 assert.equal(row.state,'not_reproduced');assert.equal(row.evidence_receipts.length,0);
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[s.findingId])).rows[0].verification_status,'not_reproduced');
 const second=await setup();
 await second.submit('needs_evidence',{proof_ids:[]});
 row=(await pool.query('SELECT state,evidence_receipts FROM finding_verifications WHERE id=$1',[second.job.id])).rows[0];
 assert.equal(row.state,'needs_evidence');assert.equal(row.evidence_receipts.length,0);
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[second.findingId])).rows[0].verification_status,'needs_evidence');
 await assert.rejects(second.submit('needs_evidence',{proof_ids:[]}),/已结束/);
});

test('tampering, fact invalidation, re-claim and SQL gate all revoke confirmation and publication',async(t)=>{
 await t.test('receipt tampering downgrades and revokes completed reports',async()=>{
  const s=await setup(),roles=await s.threeRoles();
  await s.submit('verified',{proof_ids:Object.values(roles),...roles});
  await pool.query("UPDATE finding_report_jobs SET state='completed' WHERE finding_id=$1",[s.findingId]);
  await pool.query('UPDATE findings SET report_status=\'completed\',report_evidence_version=evidence_version WHERE id=$1',[s.findingId]);
  const stored=(await pool.query('SELECT id,evidence_receipts,created_at::text AS created_at,evidence_roles FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0];
  const tamperedId=Number(stored.evidence_receipts[1].id);
  await pool.query('UPDATE tool_calls SET result=$2::jsonb WHERE id=$1',[tamperedId,JSON.stringify({ok:true,status:200,body:'rewritten after confirmation'})]);
  assert.equal(await findingVerificationConverged(pool,{taskId:s.tid,findingId:s.findingId,evidenceVersion:0,reviewIntentId:s.review,state:'verified',createdAt:stored.created_at,evidenceRoles:stored.evidence_roles,evidenceReceipts:stored.evidence_receipts}),false);
  assert.equal(await reconcileFindingVerifications(pool,s.tid),1);
  const row=(await pool.query('SELECT state FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0];
  assert.equal(row.state,'needs_evidence');
  assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[s.findingId])).rows[0].verification_status,'needs_evidence');
  const finding=(await pool.query('SELECT report_status FROM findings WHERE id=$1',[s.findingId])).rows[0];
  assert.equal(finding.report_status,'awaiting_verification');
  assert.equal((await pool.query('SELECT state FROM finding_report_jobs WHERE finding_id=$1',[s.findingId])).rows[0].state,'awaiting_verification');
  assert.equal((await pendingFindingValidations(pool,s.tid)).length,1);
 });
 await t.test('superseding one proof fact revokes confirmation',async()=>{
  const s=await setup(),roles=await s.threeRoles();
  await s.submit('verified',{proof_ids:Object.values(roles),...roles});
  await pool.query("UPDATE exploration_nodes SET assessment_state='superseded' WHERE id=$1",[roles.proof_id]);
  assert.equal(await reconcileFindingVerifications(pool,s.tid),1);
  assert.equal((await pool.query('SELECT state FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0].state,'needs_evidence');
 });
 await t.test('new attempt on the review intent revokes confirmation',async()=>{
  const s=await setup(),roles=await s.threeRoles();
  await s.submit('verified',{proof_ids:Object.values(roles),...roles});
  await pool.query("UPDATE exploration_nodes SET attempts=attempts+1,claimed_at=clock_timestamp() WHERE id=$1",[s.review]);
  assert.equal((await pendingFindingValidations(pool,s.tid)).length,1);
  assert.equal((await pool.query('SELECT state FROM finding_verifications WHERE id=$1',[s.job.id])).rows[0].state,'needs_evidence');
 });
 await t.test('SQL publication gate requires three receipt snapshots and distinct roles',async()=>{
  const s=await setup(),roles=await s.threeRoles();
  await s.submit('verified',{proof_ids:Object.values(roles),...roles});
  assert.equal((await pool.query('SELECT finding_report_verification_passed($1,$2) AS ok',[s.findingId,0])).rows[0].ok,true);
  await pool.query("UPDATE finding_verifications SET evidence_receipts='[]'::jsonb WHERE id=$1",[s.job.id]);
  assert.equal((await pool.query('SELECT finding_report_verification_passed($1,$2) AS ok',[s.findingId,0])).rows[0].ok,false);
  await pool.query('UPDATE findings SET report_status=\'completed\',report_evidence_version=evidence_version WHERE id=$1',[s.findingId]);
  const blocked=(await pool.query('SELECT report_status,report_quality FROM findings WHERE id=$1',[s.findingId])).rows[0];
  assert.equal(blocked.report_status,'awaiting_verification');
  assert.equal(blocked.report_quality.publication_gate.passed,false);
  await pool.query("UPDATE finding_verifications SET evidence_receipts=$2::jsonb,evidence_roles='{\"baseline_id\":1,\"proof_id\":1,\"control_id\":2}'::jsonb WHERE id=$1",[s.job.id,JSON.stringify([{id:1},{id:2},{id:3}])]);
  assert.equal((await pool.query('SELECT finding_report_verification_passed($1,$2) AS ok',[s.findingId,0])).rows[0].ok,false);
  assert.equal(await reconcileFindingVerifications(pool,s.tid),1);
  assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[s.findingId])).rows[0].verification_status,'needs_evidence');
 });
});

test('legacy unconverged verified rows are downgraded and confirm_completion_review rejects them',async()=>{
 const tid=Number((await pool.query("INSERT INTO tasks(name,goal,status) VALUES('legacy verification fixture','local authorized fixture','created') RETURNING id")).rows[0].id);
 await graph.ensure(tid);
 const goal=await graph.addGoal(tid,{text:'controlled legacy result',objective_type:'coverage'});
 const intent=await graph.addIntent(tid,{summary:'controlled source'});
 await graph.recordFact(tid,{summary:'source observation',confidence:'observed',evidence:'source marker',intent_id:intent});
 await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[intent]);
 const found=await findings.record({task_id:tid,intent_id:intent,name:'legacy unconverged finding',vulnclass:'fixture',severity:'info',summary:'legacy',evidence:'source marker'});
 const findingId=Number(found.finding_id);
 await pool.query("UPDATE tasks SET status='running',paused=false,queued=false WHERE id=$1",[tid]);
 await pool.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state,summary) VALUES($1,$2,0,'verified','legacy verified without receipts')",[findingId,tid]);
 await pool.query("UPDATE findings SET verification_status='verified' WHERE id=$1",[findingId]);
 await pool.query("UPDATE finding_report_jobs SET state='completed' WHERE finding_id=$1",[findingId]);
 await pool.query("UPDATE findings SET report_status='completed',report_evidence_version=0 WHERE id=$1",[findingId]);
 const blocked=(await pool.query('SELECT report_status FROM findings WHERE id=$1',[findingId])).rows[0];
 assert.equal(blocked.report_status,'awaiting_verification','SQL gate blocks a verified row without receipts');
 const pending=await pendingFindingValidations(pool,tid);
 assert.equal(pending.length,1);
 assert.equal(pending[0].verification_state,'needs_evidence');
 assert.equal(pending[0].verification_status,'needs_evidence');
 assert.equal((await pool.query('SELECT state FROM finding_verifications WHERE finding_id=$1',[findingId])).rows[0].state,'needs_evidence');
 const proof=await graph.recordFact(tid,{summary:'completion evidence observation',confidence:'observed',evidence:'controlled completion marker'});
 await graph.proveGoal(tid,goal,proof);
 const review=await getCompletionReview(pool,tid);
 assert.equal(review.pending_finding_validations.length,1);
 const confirmation={token:review.token,reason:'The original controlled request and current validation work were reviewed',evidence_ids:[proof],goal_reviews:review.goals.map((row:Record<string,any>)=>({goal_id:Number(row.id),request_quote:review.request_sources[0]!.text as string,acceptance:'The current controlled observation establishes this requested test conclusion',evidence_ids:[proof],unresolved_items:[]}))};
 await assert.rejects(confirmCompletionReview(pool,tid,confirmation),/发现未通过|核心报告缺口/);
});
