import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {getCompletionReview,pendingFollowUps} from '../src/domains/tasks/completion-review.ts';
import {requestDiscoveryFinish,finishDiscoveryIfReady} from '../src/domains/tasks/continuous.ts';
import {WorkerHandoffs} from '../src/domains/tasks/handoff.ts';
import {tmpdir} from 'node:os';
import {TaskHypotheses} from '../src/domains/tasks/hypotheses.ts';

test('pending and dispatched questions remain unresolved until evidenced answers, including reassignment and continuous completion',async()=>{
 const config=loadConfig();assert.match(config.database.dsn,/test/i);
 const schema='follow_up_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const result=await new TaskService(pool,'',()=>{}).create({name:'local fixture',goal:'Account for the fixture results'});assert.ok(result.ok);
  const task=Number(result.task.id),graph=new ExplorationService(pool);await graph.ensure(task);await pool.query("UPDATE tasks SET status='running' WHERE id=$1",[task]);
  const goal=await graph.addGoal(task,{text:'Fixture observation saved'}),old=await graph.addIntent(task,{summary:'Read fixture A',test_key:'fixture-A'});
  await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[old]);
  const question=await graph.recordFact(task,{summary:'Fixture A mentions an unaccounted page',confidence:'inferred',follow_up:{question:'Has page B been accounted for?',next_step:'Check the saved page B observation'}});
  assert.equal(await graph.recordFact(task,{summary:'Fixture A mentions an unaccounted page',confidence:'inferred',follow_up:{question:'Has page B been accounted for?',next_step:'Check the saved page B observation'}}),question,'the same question is idempotent');
  const otherQuestion=await graph.recordFact(task,{summary:'Fixture A mentions an unaccounted page',confidence:'inferred',follow_up:{question:'Does the same observation imply a separate question?',next_step:'Check the independent fixture observation'}});
  assert.notEqual(otherQuestion,question,'a new question on the same observation must not be silently deduplicated');
  const duplicate=await graph.submitIntent(task,{summary:'Read fixture A',test_key:'fixture-A',follow_up_ids:[question]});
  assert.equal(duplicate.outcome,'reused');assert.equal(duplicate.state,'done');assert.equal((await pendingFollowUps(pool,task)).length,2,'a reused accepted result cannot consume either question');
  const observed=await graph.recordFact(task,{summary:'Fixture A observation saved',confidence:'observed',evidence:'Deterministic fixture observation'});
  await graph.resolveFollowUp(task,otherQuestion,'The independent observed fixture result addresses this separate question',[observed]);
  assert.equal((await graph.proveGoal(task,goal,observed)).completed,false,'all-met cannot erase a pending question');
  const review=await getCompletionReview(pool,task);assert.equal(review.required,true);assert.equal(review.pending_follow_ups.length,1);
  const successor=await graph.submitIntent(task,{summary:'Account for fixture page B',test_key:'fixture-B',follow_up_ids:[question]});
  assert.equal(successor.outcome,'created');assert.equal((await pendingFollowUps(pool,task)).length,1,'dispatch is an assignment, not an answer');
  const packet=await new WorkerHandoffs(pool,tmpdir()).packet(task,successor.id);
  assert.equal(packet.task.original_request.kind,'direct');
  assert.match(packet.task.original_request.text,/Account for the fixture results/);
  assert.deepEqual(packet.follow_up_questions.map((q:any)=>Number(q.fact_id)),[question],'the accepting worker receives the actual question, not only its fact summary');
  assert.equal(packet.follow_up_questions[0]?.kind,'question');
  assert.equal(packet.follow_up_questions[0]?.required_tool,'resolve_follow_up');
  assert.equal((await pool.query("SELECT count(*)::int AS n FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='derived_from'",[question,successor.id])).rows[0].n,1);
  await assert.rejects(graph.submitIntent(task,{summary:'Competing page B owner',test_key:'competing-B',follow_up_ids:[question]}),/活跃意图/,'assignment cannot race an existing active owner');
  await graph.stopQueuedIntent(task,successor.id,'Page B requires an unavailable local fixture dependency');
  assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[successor.id])).rows[0].state,'stopped');
  assert.equal((await pendingFollowUps(pool,task)).length,1,'stopping an owner cannot erase its unanswered question');
  const replacement=await graph.submitIntent(task,{summary:'Answer the saved page B question with the available fixture',test_key:'fixture-B-replacement',follow_up_ids:[question]});
  assert.equal(replacement.outcome,'created','a terminal owner permits explicit reassignment');
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=now() WHERE id=$1",[replacement.id]);
  await assert.rejects(graph.resolveFollowUp(task,question,'The old worker attempts to answer another work item',[observed],old),/当前运行意图/);
  await assert.rejects(graph.resolveFollowUp(task,question,'The accepting worker cites an unrelated earlier observation',[observed],replacement.id),/当前attempt/);
  const pageB=await graph.recordFact(task,{summary:'Page B is accounted for',confidence:'observed',evidence:'The controlled page B fixture contains the expected entry'},'worker',replacement.id);
  await graph.resolveFollowUp(task,question,'The current page B observation directly answers the assigned question',[pageB],replacement.id);
  assert.equal((await pendingFollowUps(pool,task)).length,0);
  const repeated=await graph.resolveFollowUp(task,question,'Retry after lost response',[pageB],replacement.id);
  assert.equal(repeated.already_resolved,true,'resolving an already-resolved question is idempotent');
  const packetAfterAnswer=await new WorkerHandoffs(pool,tmpdir()).packet(task,replacement.id);
  assert.equal(packetAfterAnswer.follow_up_questions.some((q:any)=>Number(q.fact_id)===question),false);
  await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[replacement.id]);
  assert.equal(await graph.recordFact(task,{summary:'Fixture A mentions an unaccounted page',confidence:'inferred',follow_up:{question:'Has page B been accounted for?',next_step:'Check the saved page B observation'}}),question,'repeating the same source observation does not reopen an answered question');
  const second=await graph.recordFact(task,{summary:'Fixture C has an unresolved question',follow_up:{question:'Does fixture C need another action?',next_step:'Review the current evidence'}});
  await assert.rejects(graph.resolveFollowUp(task,second,'No more action is needed',[question]),/实际观察/);
  await graph.resolveFollowUp(task,second,'The current observed result addresses this question',[observed]);
  assert.equal((await pendingFollowUps(pool,task)).length,0);
  const third=await graph.recordFact(task,{summary:'Another pending fixture note',follow_up:{question:'Is the note explained?',next_step:'Read the observed result'}});
  await pool.query("UPDATE tasks SET execution_mode='continuous' WHERE id=$1",[task]);
  const coverage=[{area:'fixture',outcome:'tested',reason:'Observed fixture output was saved'}];
  await assert.rejects(requestDiscoveryFinish(pool,task,'All currently executable fixture checks have been accounted for',[observed],coverage),/待跟进/);
  await graph.resolveFollowUp(task,third,'The observed fixture output explains the note',[observed]);
  const disposition={intent_id:successor.id,action:'abandon' as const,reason:'The local dependency is unavailable and no executable successor remains'};
  await requestDiscoveryFinish(pool,task,'All currently executable fixture checks have been accounted for',[observed],coverage,[disposition]);
  assert.equal(await finishDiscoveryIfReady(pool,task),true);
 }finally{await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});

test('recheck intents adopt referenced pending or orphaned follow-up questions for their worker',async()=>{
 const config=loadConfig();assert.match(config.database.dsn,/test/i);
 const schema='recheck_follow_up_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const result=await new TaskService(pool,'',()=>{}).create({name:'recheck fixture',goal:'Account for the fixture results'});assert.ok(result.ok);
  const task=Number(result.task.id),graph=new ExplorationService(pool);await graph.ensure(task);await pool.query("UPDATE tasks SET status='running' WHERE id=$1",[task]);
  const pending=await graph.recordFact(task,{summary:'Fixture report gap needs a fresh probe',confidence:'inferred',follow_up:{question:'Does the fresh probe confirm the fixture gap?',next_step:'Run one fresh fixture probe'}});
  const probe=await graph.submitIntent(task,{summary:'Fresh probe to answer a pending report gap',test_key:'recheck-pending-gap',recheck:{kind:'validation_gap',reason:'The pending gap requires fresh observed evidence after it was raised',next_step:'Run one fresh fixture probe and resolve the referenced question',evidence_ids:[pending]}});
  assert.equal(probe.outcome,'created');
  let row=(await pool.query('SELECT payload->\'follow_up\' AS follow_up FROM exploration_nodes WHERE id=$1',[pending])).rows[0];
  assert.equal(row.follow_up.state,'dispatched','a pending question cited by recheck is handed to the new intent');
  assert.equal(Number(row.follow_up.intent_id),probe.id);
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=now() WHERE id=$1",[probe.id]);
  const fresh=await graph.recordFact(task,{summary:'Fresh fixture probe observation',confidence:'observed',evidence:'Fresh probe output confirms the fixture behavior'},'worker',probe.id);
  await graph.resolveFollowUp(task,pending,'The fresh probe observation answers the referenced question',[fresh],probe.id);
  assert.equal((await pool.query("SELECT payload#>>'{follow_up,state}' AS state FROM exploration_nodes WHERE id=$1",[pending])).rows[0].state,'resolved');
  await pool.query("UPDATE exploration_nodes SET state='done' WHERE id=$1",[probe.id]);

  const orphan=await graph.recordFact(task,{summary:'Second fixture question lost its owner',confidence:'inferred',follow_up:{question:'Who can answer the orphaned fixture question?',next_step:'Reassign to a new probe'}});
  const stale=await graph.submitIntent(task,{summary:'Old fixture owner',test_key:'recheck-orphan-owner',follow_up_ids:[orphan]});
  await graph.stopQueuedIntent(task,stale.id,'The fixture dependency is unavailable');
  assert.equal((await pool.query("SELECT payload#>>'{follow_up,state}' AS state FROM exploration_nodes WHERE id=$1",[orphan])).rows[0].state,'dispatched');
  const takeover=await graph.submitIntent(task,{summary:'Fresh probe taking over the orphaned fixture question',test_key:'recheck-orphan-gap',recheck:{kind:'validation_gap',reason:'The previous owner stopped and the question still lacks fresh evidence',next_step:'Run one fresh fixture probe and answer the orphaned question',evidence_ids:[orphan]}});
  assert.equal(takeover.outcome,'created');
  row=(await pool.query('SELECT payload->\'follow_up\' AS follow_up FROM exploration_nodes WHERE id=$1',[orphan])).rows[0];
  assert.equal(row.follow_up.state,'dispatched');
  assert.equal(Number(row.follow_up.intent_id),takeover.id,'an orphaned question is reassigned to the recheck intent');
  assert.equal((((row.follow_up.assignment_history??[]) as unknown[]).length),2);
 }finally{await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});

test('recheck intents take over stale hypothesis assignments so their workers can submit validation results',async()=>{
 const config=loadConfig();assert.match(config.database.dsn,/test/i);
 const schema='recheck_hypothesis_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const result=await new TaskService(pool,'',()=>{}).create({name:'recheck hypothesis fixture',goal:'Account for the fixture results'});assert.ok(result.ok);
  const task=Number(result.task.id),graph=new ExplorationService(pool),hypotheses=new TaskHypotheses(pool);await graph.ensure(task);await pool.query("UPDATE tasks SET status='running' WHERE id=$1",[task]);
  const recorded=await hypotheses.record(task,{statement:'Fixture hypothesis may hold in the controlled context',context_key:'fixture-controlled',surface:'http://fixture.invalid',validation_plan:'Compare baseline, proof and negative control',acceptance_criteria:'Observed proof differs from baseline and control',rejection_criteria:'Proof and control show no difference',request_quote:'Account for the fixture results'},{taskId:task,agentKey:'planner'});
  const oldIntent=recorded.assigned_intent_id;
  await graph.stopQueuedIntent(task,oldIntent,'The fixture owner is no longer available');
  assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[oldIntent])).rows[0].state,'stopped');
  const recheck=await graph.submitIntent(task,{summary:'Fresh validation of the stopped hypothesis question',test_key:'recheck-hypothesis-gap',recheck:{kind:'validation_gap',reason:'The previous owner stopped before executing the validation plan',next_step:'Claim the hypothesis and submit baseline proof and control receipts',evidence_ids:[recorded.fact_id]}});
  assert.equal(recheck.outcome,'created');
  const hyp=(await pool.query('SELECT * FROM task_hypotheses WHERE id=$1',[recorded.id])).rows[0];
  assert.equal(Number(hyp.assigned_intent_id),recheck.id,'the recheck intent takes over the stale hypothesis assignment');
  assert.equal(Number(hyp.revision),Number(recorded.revision)+1);
  assert.equal(hyp.state,'pending');
  const mirror=(await pool.query('SELECT payload FROM exploration_nodes WHERE id=$1',[recorded.fact_id])).rows[0].payload;
  assert.equal(Number(mirror.hypothesis.revision),Number(hyp.revision));
  assert.equal(Number(mirror.hypothesis.id),Number(hyp.id));
  assert.equal(Number(mirror.follow_up.intent_id),recheck.id);
  assert.equal(mirror.follow_up.state,'dispatched');
  assert.equal((((mirror.follow_up.assignment_history??[]) as unknown[]).length),1);
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[recheck.id]);
  const receipts:number[]=[],evidence:number[]=[];
  for(const role of ['baseline','proof','control']){
   receipts.push(Number((await pool.query("INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at) VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,0,0,clock_timestamp(),clock_timestamp()) RETURNING id",[`task-${task}-intent-${recheck.id}`,JSON.stringify({url:'http://fixture.invalid/probe'}),JSON.stringify({status:200,marker:'controlled completed fixture'})])).rows[0].id));
   evidence.push(await graph.recordFact(task,{summary:`Fixture ${role} observation`,confidence:'observed',evidence:`Controlled fixture observation ${role}`},'worker',recheck.id));
  }
  const accepted=await hypotheses.submit(task,{hypothesis_id:Number(hyp.id),revision:Number(hyp.revision),verdict:'confirmed',summary:'The current attempt establishes the fixture hypothesis',execution_ids:receipts,baseline_id:evidence[0]!,proof_id:evidence[1]!,control_id:evidence[2]!},{taskId:task,intentId:recheck.id,agentKey:'worker'});
  assert.equal(accepted.accepted,true);
  assert.equal(accepted.state,'resolved');
 }finally{await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
