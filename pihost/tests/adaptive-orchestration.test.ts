import {IdentityAttempts} from '../src/domains/tasks/identity.ts';
import {completeAchievedTask} from '../src/domains/tasks/completion.ts';import {getCompletionReview,confirmCompletionReview} from '../src/domains/tasks/completion-review.ts';
import {TaskArchives} from '../src/domains/tasks/archives.ts';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import path from 'node:path';
import {test,after} from 'node:test';import assert from 'node:assert/strict';
import {Pool} from 'pg';import {loadConfig} from '../src/config.ts';import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';import {AdaptiveOrchestration} from '../src/domains/tasks/adaptive.ts';import {claimNextIntent} from '../src/domains/tasks/host.ts';import {FindingsService} from '../src/domains/findings/service.ts';
const base=loadConfig(),schema='adaptive_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});
await admin.query('CREATE SCHEMA '+schema);
const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});await runMigrations(pool);
const graph=new ExplorationService(pool),adaptive=new AdaptiveOrchestration(pool);await adaptive.seed();
after(async()=>{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();});
async function setup(){
 const tid=Number((await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES('adaptive fixture','local authorized fixture','running','pentest') RETURNING id")).rows[0].id);await graph.ensure(tid);
 const source=await graph.addIntent(tid,{summary:'source '+tid});await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[source]);
 const ctx={taskId:tid,intentId:source,agentKey:'worker',businessKind:'worker',businessId:'fixture-'+tid};
 const fact=await graph.recordFact(tid,{summary:'fixture identity actually established '+tid,detail:'HTTP fixture proof, principal alpha, protected /desk/records',confidence:'observed'},'worker',source);
 return {tid,source,ctx,fact};
}
test('capability handoff is idempotent, outranks queued discovery, preserves independent capacity, and enforces task scope',async()=>{
 const {tid,ctx,fact}=await setup();await graph.addIntent(tid,{summary:'low-value broad discovery',priority:99});
 const p={kind:'identity',scope_url:'http://fixture.invalid/desk/',principal:'alpha',roles:['admin'],description:'identity plus protected resource verified',evidence_id:fact,session_ref:'i'+ctx.intentId+'/tmp/session.json'};
 const results:any[]=await Promise.all([adaptive.publish(ctx,p),adaptive.publish(ctx,p)]);assert.equal(results.filter(x=>x.created).length,1);
 const alternate=await graph.recordFact(tid,{summary:'same capability independently observed again',confidence:'observed'},'worker',ctx.intentId);
 assert.equal((await adaptive.publish(ctx,{...p,evidence_id:alternate}) as any).created,false,'new evidence alone must not fan out duplicate identity work');
 const next=results[0].followup_intent_id;assert.equal((await claimNextIntent(pool,tid,'worker-2')).intentId,next);
 assert.equal(Number((await pool.query("SELECT count(*) FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running'",[tid])).rows[0].count),2);
 await assert.rejects(adaptive.publish(ctx,{...p,evidence_id:999999}),/证据/);
 await assert.rejects(adaptive.publish(ctx,{...p,session_ref:'../secret'}),/session_ref/);
 await assert.rejects(adaptive.publish(ctx,{...p,session_ref:'HEASEC_RANGE_SHOPJAVA_SESSION=abc'}),/Cookie\/token|会话文件路径/);
 await assert.rejects(adaptive.publish(ctx,{...p,session_ref:'i'+(ctx.intentId+1)+'/tmp/session.json'}),/当前意图/);
 const normalized:any=await adaptive.publish(ctx,{...p,principal:'beta',session_ref:'evidence/sessions/beta.cookie.txt'});
 assert.equal((await pool.query('SELECT session_ref FROM task_capabilities WHERE id=$1',[normalized.capability_id])).rows[0].session_ref,'i'+ctx.intentId+'/evidence/sessions/beta.cookie.txt','host normalizes intent-relative session_ref');
 await pool.query('UPDATE tasks SET paused=true WHERE id=$1',[tid]);await assert.rejects(adaptive.publish(ctx,p),/暂停/);
});
test('dependency gate permits only satisfied same-task prerequisites and active capabilities',async()=>{
 const {tid,source,ctx,fact}=await setup();
 const capability:any=await adaptive.publish(ctx,{kind:'identity',scope_url:'http://fixture.invalid/a/',description:'established',evidence_id:fact});
 await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[capability.followup_intent_id]);
 const dependent=await graph.addIntent(tid,{summary:'dependent business operation',depends_on:[source],requires_capabilities:[capability.capability_id],priority:9});
 assert.equal((await claimNextIntent(pool,tid,'worker-2')).claimed,false);
 await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[source]);
 await pool.query("UPDATE task_capabilities SET state='stale' WHERE id=$1",[capability.capability_id]);
 assert.equal((await claimNextIntent(pool,tid,'worker-2')).claimed,false);
 await pool.query("UPDATE task_capabilities SET state='active' WHERE id=$1",[capability.capability_id]);
 assert.equal((await claimNextIntent(pool,tid,'worker-2')).intentId,dependent);
 const foreign=await setup();await assert.rejects(graph.addIntent(tid,{summary:'invalid cross task',depends_on:[foreign.source]}),/本任务/);
});
test('contradiction creates one independent calibration; correction preserves originals and invalidates only descendants',async()=>{
 const {tid,source,ctx,fact}=await setup();
 await adaptive.assertion(ctx,{context_key:'fixture|alpha|snapshot1',subject:'archive.code',predicate:'is_password',value:true,fact_id:fact});
 const other=await graph.addIntent(tid,{summary:'independent observation'});await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[other]);
 const otherCtx={...ctx,intentId:other},newFact=await graph.recordFact(tid,{summary:'CSV header proves code is not password',confidence:'observed',evidence:'system,username,code'},'worker',other);
 const p={context_key:'fixture|alpha|snapshot1',subject:'archive.code',predicate:'is_password',value:false,fact_id:newFact};
 const conflict:any=await adaptive.assertion(otherCtx,p);assert.equal(conflict.conflict_ids.length,1);assert.equal((await adaptive.assertion(otherCtx,p) as any).conflict_ids.length,0);
 const child=await graph.addIntent(tid,{summary:'dependent on wrong fact',parent_ids:[fact]});
 const unrelated=await graph.addIntent(tid,{summary:'independent public surface'});
 const goal=await graph.addGoal(tid,{text:'claim based on wrong fact'});await graph.addGoal(tid,{text:'keep task open'});await graph.proveGoal(tid,goal,fact);
 const reviewer=Number((await pool.query('SELECT review_intent_id FROM task_conflicts WHERE id=$1',[conflict.conflict_ids[0]])).rows[0].review_intent_id);
 await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[reviewer]);
 const reviewCtx={...ctx,intentId:reviewer},proof=await graph.recordFact(tid,{summary:'independent CSV comparison confirms code column semantics',confidence:'observed'},'worker',reviewer);
 const corrected:any=await adaptive.correct(reviewCtx,{fact_id:fact,evidence_id:proof,reason:'code was incorrectly treated as password'});
 assert.ok(corrected.affected_ids.includes(child));assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[goal])).rows[0].state,'open');assert.ok(!corrected.affected_ids.includes(unrelated));
 const old=(await pool.query('SELECT assessment_state,payload FROM exploration_nodes WHERE id=$1',[fact])).rows[0];assert.equal(old.assessment_state,'superseded');assert.ok(old.payload.summary.includes('fixture'));
 assert.equal((await pool.query('SELECT state,assessment_state FROM exploration_nodes WHERE id=$1',[child])).rows[0].state,'blocked');
 const listed=await graph.facts(tid,{});assert.ok(!(listed.facts as any[]).some(x=>x.id===fact));
 assert.equal((await pool.query('SELECT count(*) FROM fact_revisions WHERE fact_id=$1',[fact])).rows[0].count,'1');
 await assert.rejects(adaptive.correct(ctx,{fact_id:fact,evidence_id:fact,reason:'self confirmation'}));
});
test('finding verification requires a different intent and new baseline/proof/control facts; reporting and triage stay independent',async()=>{
 const {tid,source,ctx}=await setup();
 const f=await new FindingsService(pool,'/tmp/gatyusha-adaptive-fixture-dlq').record({task_id:tid,intent_id:source,name:'controlled fixture flaw',vulnclass:'authorization',severity:'medium',summary:'source observation',evidence:'local fixture response'});
 const job=(await pool.query('SELECT * FROM finding_verifications WHERE finding_id=$1',[f.finding_id])).rows[0];assert.ok(job.review_intent_id);assert.notEqual(Number(job.review_intent_id),source);
 await assert.rejects(adaptive.verificationContext(ctx));
 const review=Number(job.review_intent_id);await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[review]);
 const reviewCtx={...ctx,intentId:review};await adaptive.verificationContext(reviewCtx);
 const receipt=async()=>Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,finished_at)
  VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,15,clock_timestamp()) RETURNING id`,[`task-${tid}-intent-${review}`,JSON.stringify({url:'http://fixture.invalid/probe'}),JSON.stringify({ok:true,status:200,body:'fixture'})])).rows[0].id);
 const refs:number[]=[];
 for(const part of ['baseline','proof','negative control']){await receipt();refs.push(await graph.recordFact(tid,{summary:'independent '+part,confidence:'observed',evidence:'controlled '+part+' response'},'worker',review));}
 await assert.rejects(adaptive.submitVerification(reviewCtx,{verdict:'verified',summary:'too few',proof_ids:refs.slice(0,2)}),/三个/);
 const foreignFact=await graph.recordFact(tid,{summary:'source cannot self verify',confidence:'observed',evidence:'source response'},'worker',source);
 await assert.rejects(adaptive.submitVerification(reviewCtx,{verdict:'verified',summary:'wrong ownership',proof_ids:[...refs.slice(0,2),foreignFact],baseline_id:refs[0],proof_id:refs[1],control_id:foreignFact}),/独立/);
 await adaptive.submitVerification(reviewCtx,{verdict:'verified',summary:'independent reproduction with controls',proof_ids:refs,baseline_id:refs[0],proof_id:refs[1],control_id:refs[2]});
 const row=(await pool.query('SELECT verification_status,status,report_status FROM findings WHERE id=$1',[f.finding_id])).rows[0];
 assert.equal(row.verification_status,'verified');assert.equal(row.status,'pending');assert.notEqual(row.report_status,'completed');
 const stored=(await pool.query('SELECT state,jsonb_array_length(evidence_receipts)::int receipts FROM finding_verifications WHERE id=$1',[job.id])).rows[0];
 assert.equal(stored.state,'verified');assert.equal(stored.receipts,3);
 await assert.rejects(adaptive.submitVerification(reviewCtx,{verdict:'verified',summary:'duplicate',proof_ids:refs}),/已结束/);
});

test('identity completion and capability publication commit atomically; invalid handoff rolls back identity claim',async()=>{
 const {tid,ctx,fact}=await setup();
 const identity=new IdentityAttempts(pool,(c,t,context,p,attempt)=>adaptive.publishTx(c,t,context,{kind:'identity',scope_url:p.scope_url,principal:attempt.username,description:'protected fixture verified',evidence_id:p.evidence_id,session_ref:p.session_ref}));
 const claim:any=await identity.run('claim_identity_attempt',{origin:'http://fixture.invalid',username:'alpha',candidate_hash:'a'.repeat(64)},ctx);
 const payload={attempt_id:claim.attempt_id,outcome:'established',evidence_id:fact};
 await assert.rejects(identity.run('complete_identity_attempt',{...payload,scope_url:'invalid'},ctx));
 assert.equal((await pool.query('SELECT outcome FROM identity_attempts WHERE id=$1',[claim.attempt_id])).rows[0].outcome,'reserved');
 assert.equal((await pool.query('SELECT established FROM identity_accounts WHERE task_id=$1',[tid])).rows[0].established,false);
 const result:any=await identity.run('complete_identity_attempt',{...payload,scope_url:'http://fixture.invalid/desk/',session_ref:'evidence/sessions/alpha.cookie.txt'},ctx);
 assert.ok(result.handoff.followup_intent_id);
 assert.equal((await pool.query('SELECT session_ref FROM task_capabilities WHERE id=$1',[result.handoff.capability_id])).rows[0].session_ref,'i'+ctx.intentId+'/evidence/sessions/alpha.cookie.txt','complete_identity_attempt stores normalized session_ref');
 assert.equal((await pool.query('SELECT established FROM identity_accounts WHERE task_id=$1',[tid])).rows[0].established,true);
});
test('expired capabilities block old queued work even after renewal; periodic calibration is snapshot-idempotent',async()=>{
 const {tid,ctx,fact}=await setup();
 const payload={kind:'identity',scope_url:'http://fixture.invalid/desk/',principal:'alpha',description:'fixture identity',evidence_id:fact};
 const cap:any=await adaptive.publish(ctx,payload);
 const dependent=await graph.addIntent(tid,{summary:'old authenticated business check',requires_capabilities:[cap.capability_id]});
 const expired=await graph.recordFact(tid,{summary:'protected resource now rejects session',confidence:'observed',evidence:'HTTP 401'},'worker',ctx.intentId);
 await adaptive.invalidate(ctx,{capability_id:cap.capability_id,evidence_id:expired,reason:'session expired'});
 assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[dependent])).rows[0].state,'blocked');
 const fresh=await graph.recordFact(tid,{summary:'fresh session verified on protected resource',confidence:'observed',evidence:'HTTP 200 identity alpha'},'worker',ctx.intentId);
 const renewed:any=await adaptive.publish(ctx,{...payload,evidence_id:fresh});
 assert.notEqual(renewed.followup_intent_id,cap.followup_intent_id);
 // Even an accidental open state cannot bypass the pinned capability revision.
 await pool.query("UPDATE exploration_nodes SET state='open',assessment_state='active' WHERE id=$1",[dependent]);
 assert.equal((await claimNextIntent(pool,tid,'renewal-worker')).intentId,renewed.followup_intent_id);
 assert.equal((await claimNextIntent(pool,tid,'must-not-use-old-session')).claimed,false);
 const first=await adaptive.checkpoint(tid,'snapshot-a');
 assert.equal(Number(await adaptive.checkpoint(tid,'snapshot-a')),Number(first));
 assert.equal(Number(await adaptive.checkpoint(tid,'snapshot-b')),Number(first));
});
test('inconclusive review preserves source finding and does not auto-complete the task',async()=>{
 const {tid,source,ctx,fact}=await setup();
 const goal=await graph.addGoal(tid,{text:'fixture goal'});
 const f=await new FindingsService(pool,'/tmp/gatyusha-adaptive-fixture-dlq').record({task_id:tid,intent_id:source,name:'fixture needs review',vulnclass:'authorization',severity:'medium',summary:'unconfirmed source',evidence:'fixture only'});
 const job=(await pool.query('SELECT * FROM finding_verifications WHERE finding_id=$1',[f.finding_id])).rows[0];
 assert.equal((await graph.proveGoal(tid,goal,fact)).completed,false);
 assert.equal((await pool.query('SELECT status FROM explorations WHERE id=(SELECT exploration_id FROM tasks WHERE id=$1)',[tid])).rows[0].status,'open');
 const reviewer=Number(job.review_intent_id);await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[reviewer]);
 await adaptive.submitVerification({...ctx,intentId:reviewer},{verdict:'needs_evidence',summary:'fixture prerequisite unavailable; original evidence retained',proof_ids:[]});
 const finding=(await pool.query('SELECT status,verification_status FROM findings WHERE id=$1',[f.finding_id])).rows[0];
 assert.equal(finding.verification_status,'needs_evidence');
 assert.notEqual(finding.status,'confirmed','inconclusive review must preserve the source finding without confirming it');
 assert.equal(await completeAchievedTask(pool,tid),false,'an unverified finding cannot auto-complete the task');
});
test('goal completion requires a confirmed independent completion review',async()=>{
 const {tid,source,fact}=await setup();
 const goal=await graph.addGoal(tid,{text:'fixture goal'});
 const proved=await graph.proveGoal(tid,goal,fact);
 assert.equal(proved.allMet,true);
 assert.equal(proved.completed,false,'goal proof alone must not complete the task before review');
 assert.equal(await completeAchievedTask(pool,tid),false,'completion waits for independent review confirmation');
 await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[source]);
 const review=await getCompletionReview(pool,tid);
 assert.equal(review.required,true);
 assert.ok(review.token);
 const confirmation=await confirmCompletionReview(pool,tid,{token:review.token!,reason:'all fixture goals independently reviewed against observed evidence',evidence_ids:[fact],goal_reviews:[{goal_id:goal,request_quote:'local authorized fixture',acceptance:'fixture goal is proven by an observed fixture fact',evidence_ids:[fact],unresolved_items:[]}]});
 assert.equal(confirmation.outcome,'achieved');
 assert.equal(await completeAchievedTask(pool,tid),true);
});

test('stop settles pending reviews without confirming findings, and adaptive evidence survives archive roundtrip',async()=>{
 const {tid,source,ctx,fact}=await setup();
 const cap:any=await adaptive.publish(ctx,{kind:'identity',scope_url:'http://fixture.invalid/',description:'fixture identity',evidence_id:fact});
 await adaptive.assertion(ctx,{context_key:'fixture',subject:'principal',predicate:'identity',value:'alpha',fact_id:fact});
 await adaptive.checkpoint(tid,'archive-fixture');
 const f=await new FindingsService(pool,'/tmp/gatyusha-adaptive-fixture-dlq').record({task_id:tid,intent_id:source,name:'archive independent proof',vulnclass:'authorization',severity:'medium',summary:'fixture',evidence:'fixture response'});
 await pool.query("UPDATE tasks SET status='failed',stopped_reason='manual' WHERE id=$1",[tid]);
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[f.finding_id])).rows[0].verification_status,'needs_evidence');
 const before=await adaptive.state(tid),dir=await mkdtemp(path.join(tmpdir(),'gatyusha-adaptive-archive-'));
 try{
  const archives=new TaskArchives(pool,dir),job=await archives.queue(tid);await archives.runOne();
  const state=(await pool.query('SELECT state,error FROM task_archives WHERE id=$1',[job.id])).rows[0];assert.equal(state.state,'ready',state.error);
  assert.equal((await adaptive.state(tid)).capabilities.length,0);
  await archives.queueRestore(Number(job.id));await archives.runOne();
  assert.equal((await pool.query('SELECT 1 FROM task_archives WHERE id=$1',[job.id])).rowCount,0,'successful restore consumes archive metadata');
  const after=await adaptive.state(tid);assert.equal(after.capabilities[0].id,before.capabilities[0].id);
  assert.equal(after.dependencies.length,before.dependencies.length);assert.equal(after.verifications[0].state,'needs_evidence');
  assert.equal((await pool.query('SELECT count(*)::int n FROM task_calibration_reviews WHERE task_id=$1',[tid])).rows[0].n,1);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('settled verification review can be revived and submitted on a later attempt of the same intent',async()=>{
 const {tid,source,ctx}=await setup();
 const f=await new FindingsService(pool,'/tmp/gatyusha-adaptive-fixture-dlq').record({task_id:tid,intent_id:source,name:'retry fixture flaw',vulnclass:'authorization',severity:'medium',summary:'source observation',evidence:'local fixture response'});
 const job=(await pool.query('SELECT * FROM finding_verifications WHERE finding_id=$1',[f.finding_id])).rows[0];
 const review=Number(job.review_intent_id);
 await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[review]);
 // 首次尝试被提前收口：触发器把复核结算为 needs_evidence。
 await pool.query("UPDATE exploration_nodes SET state='blocked',blocked_reason='worker_partial',completed_at=now() WHERE id=$1",[review]);
 assert.equal((await pool.query('SELECT state FROM finding_verifications WHERE id=$1',[job.id])).rows[0].state,'needs_evidence');
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[f.finding_id])).rows[0].verification_status,'needs_evidence');
 // 规划者重试同一复核意图（attempt 2），应可恢复复核作业并提交 verified。
 await pool.query("UPDATE exploration_nodes SET state='running',attempts=2,claimed_at=clock_timestamp(),blocked_reason=NULL,completed_at=NULL WHERE id=$1",[review]);
 const reviewCtx={...ctx,intentId:review};
 const revived:any=await adaptive.verificationContext(reviewCtx);
 assert.equal(Number(revived.id),Number(job.id));
 const receipt=async()=>Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,finished_at)
  VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,15,clock_timestamp()) RETURNING id`,[`task-${tid}-intent-${review}`,JSON.stringify({url:'http://fixture.invalid/probe'}),JSON.stringify({ok:true,status:200,body:'fixture'})])).rows[0].id);
 const refs:number[]=[];
 for(const part of ['baseline','proof','negative control']){await receipt();refs.push(await graph.recordFact(tid,{summary:'retry '+part,confidence:'observed',evidence:'controlled '+part},'worker',review));}
 await adaptive.submitVerification(reviewCtx,{verdict:'verified',summary:'retry attempt reproduces finding with controls',proof_ids:refs,baseline_id:refs[0],proof_id:refs[1],control_id:refs[2]});
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[f.finding_id])).rows[0].verification_status,'verified');
 assert.equal((await pool.query('SELECT state FROM finding_verifications WHERE id=$1',[job.id])).rows[0].state,'verified');
});

test('legacy orphan/global finding creation does not enqueue task-bound verification',async()=>{
 const service=new FindingsService(pool,'/tmp/gatyusha-adaptive-fixture-dlq');
 for(const input of [{name:'global legacy record',vulnclass:'fixture',severity:'low'},{task_id:999999,name:'orphan legacy record',vulnclass:'fixture',severity:'low'}]){
  await service.create(input);
 }
 assert.equal((await pool.query("SELECT count(*)::int n FROM finding_verifications v JOIN findings f ON f.id=v.finding_id WHERE f.name IN('global legacy record','orphan legacy record')")).rows[0].n,0);
});
