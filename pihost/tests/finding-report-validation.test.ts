import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {handoffReportGaps,hasPendingReportGaps,pendingFindingValidations} from '../src/domains/findings/report-validation.ts';
import {completionRevision,getCompletionReview,confirmCompletionReview,pendingFollowUps,type CompletionReviewContext} from '../src/domains/tasks/completion-review.ts';
import {completeAchievedTask} from '../src/domains/tasks/completion.ts';
import {EfficiencySupervisor} from '../src/domains/tasks/efficiency.ts';
import {requestDiscoveryFinish,finishDiscoveryIfReady} from '../src/domains/tasks/continuous.ts';
import {seedConvergedFindingVerification} from './fixtures/converged-verification.ts';

const dsn=process.env.GATYUSHA_POC_TEST_DSN??loadConfig().database.dsn;
test('report evidence gaps become scoped work and gate sufficient completion',{timeout:60000},async t=>{
 assert.match(new URL(dsn).pathname,/test/i,'requires an isolated test database');
 const schema=`report_validation_${process.pid}_${Date.now()}`,admin=new Pool({connectionString:dsn});
 let pool:Pool|undefined;
 try{
  await admin.query(`CREATE SCHEMA ${schema}`);pool=new Pool({connectionString:dsn,options:`-c search_path=${schema}`});await runMigrations(pool);
  const graph=new ExplorationService(pool),findings=new FindingsService(pool,''),supervisor=new EfficiencySupervisor(pool);
  async function fixture(){
   const taskId=Number((await pool!.query("INSERT INTO tasks(name,goal,status) VALUES('local report fixture','controlled report validation','created') RETURNING id")).rows[0].id);
   await graph.ensure(taskId);
   const goal=await graph.addGoal(taskId,{text:'controlled result',objective_type:'coverage'});
   const intent=await graph.addIntent(taskId,{summary:'controlled source'});
   const original=await graph.recordFact(taskId,{summary:'source observation',confidence:'observed',evidence:'local original fixture marker',intent_id:intent});
   await pool!.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[intent]);
   const f=await findings.record({task_id:taskId,intent_id:intent,vulnclass:'fixture',summary:'local fixture finding',evidence:'local source marker',severity:'info'});
   const findingId=Number(f.finding_id),nodeId=Number(f.finding_node_id),jobId=Number((await pool!.query('SELECT id FROM finding_report_jobs WHERE finding_id=$1',[findingId])).rows[0].id);
   await pool!.query("UPDATE tasks SET status='running',paused=false,queued=false WHERE id=$1",[taskId]);
   return {taskId,goal,intent,original,findingId,nodeId,jobId};
  }
  type Fixture=Awaited<ReturnType<typeof fixture>>;
  async function gaps(f:Fixture,questions:string[]){
   const c=await pool!.connect();try{await c.query('BEGIN');const result=await handoffReportGaps(c,{findingId:f.findingId,taskId:f.taskId,nodeId:f.nodeId,evidenceVersion:0,jobId:f.jobId,gaps:questions});await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  async function measured(f:Fixture){return graph.recordFact(f.taskId,{summary:'current condition observation',confidence:'observed',evidence:'local controlled condition marker'});}
  function confirmation(review:CompletionReviewContext,evidence:number){return {token:review.token!,reason:'The original controlled request and current validation work were reviewed',evidence_ids:[evidence],goal_reviews:review.goals.map(goal=>({goal_id:Number(goal.id),request_quote:review.request_sources[0]!.text as string,acceptance:'The current controlled observation establishes this requested test conclusion',evidence_ids:[evidence],unresolved_items:[]}))};}
  async function finishWriting(f:Fixture){await pool!.query("UPDATE finding_report_jobs SET state='failed',finished_at=now() WHERE id=$1",[f.jobId]);await pool!.query("UPDATE findings SET report_status='needs_evidence' WHERE id=$1",[f.findingId]);}

  await t.test('handoff is transaction-owned, normalized and idempotent; inferred questions cannot prove goals',async()=>{
   const f=await fixture(),[first]=await gaps(f,['  missing\n condition  ']);
   assert.deepEqual(await gaps(f,['MISSING condition']),[first]);
   const row=(await pool!.query('SELECT payload FROM exploration_nodes WHERE id=$1',[first])).rows[0];
   assert.equal(row.payload.confidence,'inferred');assert.equal(row.payload.follow_up.state,'pending');
   assert.deepEqual(row.payload.report_gap,{finding_id:f.findingId,evidence_version:0,job_id:f.jobId,key:row.payload.report_gap.key});
   assert.equal((await pendingFollowUps(pool!,f.taskId)).length,1);assert.equal(await hasPendingReportGaps(pool!,f.findingId,0),true);
   await assert.rejects(graph.proveGoal(f.taskId,f.goal,first!),/observed|证据|事实/);
   const c=await pool!.connect();try{await c.query('BEGIN');await handoffReportGaps(c,{findingId:f.findingId,taskId:f.taskId,nodeId:f.nodeId,evidenceVersion:0,jobId:f.jobId,gaps:['rolled back']});await c.query('ROLLBACK');}finally{c.release();}
   assert.equal((await pendingFollowUps(pool!,f.taskId)).length,1);
   assert.equal((await pool!.query('SELECT paused,status FROM tasks WHERE id=$1',[f.taskId])).rows[0].status,'running');
  });
  await t.test('resolved gaps do not reopen; new versions and explicit finding dispositions exclude old questions',async()=>{
   const f=await fixture(),[fact]=await gaps(f,['condition unknown']);
   const proof=await measured(f);await graph.resolveFollowUp(f.taskId,fact!,'The controlled observation answers this specific question',[proof]);
   assert.deepEqual(await gaps(f,['condition unknown']),[fact]);assert.equal(await hasPendingReportGaps(pool!,f.findingId,0),false);
   await gaps(f,['another unknown']);await pool!.query('UPDATE findings SET evidence_version=1 WHERE id=$1',[f.findingId]);
   assert.equal((await pendingFollowUps(pool!,f.taskId)).length,0);
   const c=await pool!.connect();try{await c.query('BEGIN');assert.deepEqual(await handoffReportGaps(c,{findingId:f.findingId,taskId:f.taskId,nodeId:f.nodeId,evidenceVersion:0,jobId:f.jobId,gaps:['stale write']}),[]);await c.query('COMMIT');}finally{c.release();}
   const g=await fixture();await gaps(g,['current question']);await pool!.query("UPDATE findings SET status='false_positive' WHERE id=$1",[g.findingId]);
   assert.deepEqual(await pendingFollowUps(pool!,g.taskId),[]);assert.deepEqual(await pendingFindingValidations(pool!,g.taskId),[]);
  });
  await t.test('core gap resolution rejects finding self-proof, old or inferred facts and accepts new independent observations',async()=>{
   const f=await fixture(),old=await measured(f),[gap]=await gaps(f,['independent observation is missing']);
   for(const evidence of [f.nodeId,f.original,old])await assert.rejects(graph.resolveFollowUp(f.taskId,gap!,'The proposed source does not answer a new question',[evidence]),/原发现|observed|实际观察/);
   const inferred=await graph.recordFact(f.taskId,{summary:'unverified report interpretation',confidence:'inferred',evidence:'Only a report assertion'});
   await assert.rejects(graph.resolveFollowUp(f.taskId,gap!,'The report interpretation is not an observation',[inferred]),/实际观察|observed/);
   await pool!.query("UPDATE exploration_nodes SET created_at='2026-01-01T00:00:00.000001Z' WHERE id=$1",[gap]);
   await pool!.query("UPDATE exploration_nodes SET created_at='2026-01-01T00:00:00.000000Z' WHERE id=$1",[old]);
   await assert.rejects(graph.resolveFollowUp(f.taskId,gap!,'A sub-millisecond older fact must remain insufficient',[old]),/原发现|observed/);
   const fresh=await graph.recordFact(f.taskId,{summary:'independent current result',confidence:'observed',evidence:'Controlled independent result after the question'});
   await graph.resolveFollowUp(f.taskId,gap!,'The new independent observation directly answers this question',[fresh]);
   assert.equal(await hasPendingReportGaps(pool!,f.findingId,0),false);
  });
  await t.test('a current independent Worker can reconfirm an older independent fact after the gap without reusing original-source evidence',async()=>{
   const f=await fixture(),payload={summary:'independent prior fact',confidence:'observed',evidence:'An independently repeatable local marker'};
   const prior=await graph.recordFact(f.taskId,payload),[gap]=await gaps(f,['repeat the independent check']);
   const worker=await graph.addIntent(f.taskId,{summary:'controlled independent follow-up',follow_up_ids:[gap]});
   await pool!.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[worker]);
   await assert.rejects(graph.resolveFollowUp(f.taskId,gap!,'The previous observation has not yet been reconfirmed',[prior],worker),/原发现|observed/);
   assert.equal(await graph.recordFact(f.taskId,{...payload,intent_id:worker}),prior);
   await graph.resolveFollowUp(f.taskId,gap!,'The current independent attempt reconfirmed this observation',[prior],worker);
   assert.equal(await hasPendingReportGaps(pool!,f.findingId,0),false);
  });
  await t.test('unverified findings and running report assessment block natural success and invalidate prior challenges',async()=>{
   const f=await fixture(),proof=await measured(f);await graph.proveGoal(f.taskId,f.goal,proof);
   const before=await getCompletionReview(pool!,f.taskId);assert.equal(before.pending_finding_validations.length,1);
   await assert.rejects(confirmCompletionReview(pool!,f.taskId,confirmation(before,proof)),/发现未通过|核心报告缺口/);
   assert.equal(await completeAchievedTask(pool!,f.taskId),false);
   await pool!.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state) VALUES($1,$2,0,'verified')",[f.findingId,f.taskId]);
   await pool!.query("UPDATE findings SET verification_status='verified' WHERE id=$1",[f.findingId]);
   assert.equal((await pendingFindingValidations(pool!,f.taskId)).length,1,'unconverged legacy verification must not pass completion');
   await seedConvergedFindingVerification(pool!,graph,{taskId:f.taskId,findingId:f.findingId,label:'validation-verified-'+f.findingId});
   assert.notEqual(await completionRevision(pool!,f.taskId),before.revision);
   assert.equal((await pendingFindingValidations(pool!,f.taskId))[0]!.report_job_state,'pending');
   await pool!.query("UPDATE finding_report_jobs SET state='completed' WHERE id=$1",[f.jobId]);
   await pool!.query("UPDATE findings SET report_status='completed' WHERE id=$1",[f.findingId]);
   const fresh=await getCompletionReview(pool!,f.taskId);assert.deepEqual(fresh.pending_finding_validations,[]);
   await confirmCompletionReview(pool!,f.taskId,confirmation(fresh,proof));assert.equal(await completeAchievedTask(pool!,f.taskId),true);
  });
  await t.test('conditions_missing preserves unresolved questions and requires fresh per-finding blocked dispositions',async()=>{
   const f=await fixture(),[gap]=await gaps(f,['current core condition missing']);await finishWriting(f);
   await pool!.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state) VALUES($1,$2,0,'needs_evidence')",[f.findingId,f.taskId]);
   await pool!.query("UPDATE findings SET verification_status='needs_evidence' WHERE id=$1",[f.findingId]);
   const blocked=await measured(f);await graph.resolveGoal(f.taskId,f.goal,blocked,'blocked','A controlled fixture prerequisite is unavailable');
   let review=await getCompletionReview(pool!,f.taskId);let input=confirmation(review,blocked);
   await assert.rejects(confirmCompletionReview(pool!,f.taskId,input),/逐项.*validation_dispositions/);
   const disposition={finding_id:f.findingId,evidence_version:0,reason:'The current controlled fixture prerequisite is missing',evidence_ids:[blocked]};
   await assert.rejects(confirmCompletionReview(pool!,f.taskId,{...input,validation_dispositions:[{...disposition,evidence_ids:[f.original]}]}),/原发现|observed/);
   await assert.rejects(confirmCompletionReview(pool!,f.taskId,{...input,validation_dispositions:[{...disposition,evidence_version:1}]}),/过期/);
   await pool!.query("UPDATE finding_report_jobs SET state='pending' WHERE id=$1",[f.jobId]);review=await getCompletionReview(pool!,f.taskId);input=confirmation(review,blocked);
   await assert.rejects(confirmCompletionReview(pool!,f.taskId,{...input,validation_dispositions:[disposition]}),/报告质检仍待执行/);
   await finishWriting(f);review=await getCompletionReview(pool!,f.taskId);input=confirmation(review,blocked);
   const accepted=await confirmCompletionReview(pool!,f.taskId,{...input,validation_dispositions:[disposition]});assert.equal(accepted.outcome,'conditions_missing');
   assert.equal(await supervisor.finishCovered(f.taskId),true);
   const task=(await pool!.query('SELECT status,paused,completed_at,stopped_reason FROM tasks WHERE id=$1',[f.taskId])).rows[0];
   assert.equal(task.status,'running');assert.equal(task.paused,true);assert.equal(task.completed_at,null);assert.equal(task.stopped_reason,'conditions_missing');
   assert.equal((await pool!.query('SELECT payload FROM exploration_nodes WHERE id=$1',[gap])).rows[0].payload.follow_up.state,'pending');
  });
  await t.test('all-met goals can still suspend on an independently evidenced validation blocker without rewriting goal history',async()=>{
   const f=await fixture(),goalProof=await measured(f);await graph.proveGoal(f.taskId,f.goal,goalProof);
   const [gap]=await gaps(f,['independent prerequisite is missing']);await finishWriting(f);
   await pool!.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state) VALUES($1,$2,0,'needs_evidence')",[f.findingId,f.taskId]);
   await pool!.query("UPDATE findings SET verification_status='needs_evidence' WHERE id=$1",[f.findingId]);
   const blocked=await graph.recordFact(f.taskId,{summary:'independent prerequisite unavailable',confidence:'observed',evidence:'Controlled post-review environment condition marker'});
   const review=await getCompletionReview(pool!,f.taskId),input=confirmation(review,goalProof);
   await assert.rejects(confirmCompletionReview(pool!,f.taskId,input),/不能充分结案/);
   const result=await confirmCompletionReview(pool!,f.taskId,{...input,validation_dispositions:[{finding_id:f.findingId,evidence_version:0,reason:'The independently observed prerequisite is currently unavailable',evidence_ids:[blocked]}]});
   assert.equal(result.outcome,'conditions_missing');assert.equal(await completeAchievedTask(pool!,f.taskId),false);
   assert.equal(await supervisor.finishCovered(f.taskId),true);
   const task=(await pool!.query('SELECT status,paused,completed_at,stopped_reason FROM tasks WHERE id=$1',[f.taskId])).rows[0];
   assert.equal(task.status,'running');assert.equal(task.paused,true);assert.equal(task.completed_at,null);assert.equal(task.stopped_reason,'conditions_missing');
   assert.equal((await pool!.query('SELECT state FROM exploration_nodes WHERE id=$1',[f.goal])).rows[0].state,'met');
   assert.equal((await pool!.query('SELECT payload FROM exploration_nodes WHERE id=$1',[gap])).rows[0].payload.follow_up.state,'pending');
  });
  await t.test('continuous coverage review waits for independent validation and report assessment, and expires on validation changes',async()=>{
   const f=await fixture(),observed=await measured(f),coverage=[{area:'controlled local fixture',outcome:'tested',reason:'The independent local observation accounts for this fixture'}];
   const reason='All executable controlled fixture checks have been reviewed against the recorded observations';
   await pool!.query("UPDATE tasks SET execution_mode='continuous' WHERE id=$1",[f.taskId]);
   await assert.rejects(requestDiscoveryFinish(pool!,f.taskId,reason,[observed],coverage),/独立复核|质检/);
   await pool!.query("INSERT INTO finding_verifications(finding_id,task_id,evidence_version,state) VALUES($1,$2,0,'needs_evidence')",[f.findingId,f.taskId]);
   await pool!.query("UPDATE findings SET verification_status='needs_evidence' WHERE id=$1",[f.findingId]);await finishWriting(f);
   await assert.rejects(requestDiscoveryFinish(pool!,f.taskId,reason,[observed],coverage),/独立复核|质检/);
   await seedConvergedFindingVerification(pool!,graph,{taskId:f.taskId,findingId:f.findingId,label:'continuous-verified-'+f.findingId});
   await pool!.query("UPDATE finding_report_jobs SET state='pending' WHERE id=$1",[f.jobId]);
   await assert.rejects(requestDiscoveryFinish(pool!,f.taskId,reason,[observed],coverage),/独立复核|质检/);
   await pool!.query("UPDATE finding_report_jobs SET state='completed' WHERE id=$1",[f.jobId]);
   await pool!.query("UPDATE findings SET report_status='completed' WHERE id=$1",[f.findingId]);
   await requestDiscoveryFinish(pool!,f.taskId,reason,[observed],coverage);
   let request=(await pool!.query('SELECT discovery_finish_request AS request FROM tasks WHERE id=$1',[f.taskId])).rows[0].request;
   assert.equal(request.validation_revision,await completionRevision(pool!,f.taskId));
   await pool!.query("UPDATE finding_verifications SET summary='A new independent review assessment changed the decision inputs' WHERE finding_id=$1",[f.findingId]);
   assert.equal(await finishDiscoveryIfReady(pool!,f.taskId),false);
   assert.equal((await pool!.query('SELECT discovery_finish_request FROM tasks WHERE id=$1',[f.taskId])).rows[0].discovery_finish_request,null);
   await requestDiscoveryFinish(pool!,f.taskId,reason,[observed],coverage);
   await pool!.query("UPDATE finding_report_jobs SET state='pending' WHERE id=$1",[f.jobId]);
   assert.equal(await finishDiscoveryIfReady(pool!,f.taskId),false,'late report assessment must invalidate a queued coverage decision');
   assert.equal((await pool!.query('SELECT discovery_finish_request FROM tasks WHERE id=$1',[f.taskId])).rows[0].discovery_finish_request,null);
   await pool!.query("UPDATE finding_report_jobs SET state='completed' WHERE id=$1",[f.jobId]);
   await requestDiscoveryFinish(pool!,f.taskId,reason,[observed],coverage);
   assert.equal(await finishDiscoveryIfReady(pool!,f.taskId),true);
   const task=(await pool!.query('SELECT status,stopped_reason FROM tasks WHERE id=$1',[f.taskId])).rows[0];
   assert.equal(task.status,'done');assert.equal(task.stopped_reason,'coverage_reviewed');
  });
 }finally{await pool?.end();try{await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);}finally{await admin.end();}}
});
