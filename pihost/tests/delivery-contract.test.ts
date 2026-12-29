import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {claimNextIntent,addIntent} from '../src/domains/tasks/host.ts';
import {deliveryContract,deliveryGuidance,ensureSubmissionIntent,submissionEvidence,submissionResponseSucceeded,findingRegistrationGap} from '../src/domains/tasks/delivery.ts';
import {getCompletionReview,confirmCompletionReview,completionRevision} from '../src/domains/tasks/completion-review.ts';

test('deliveryContract extracts the submission endpoint and range_code from the user request',()=>{
  const goal='验证后前往 http://127.0.0.1:8081/vuln 提交并核对，range_code=shop_java，提交成功才算得分。';
  const contract=deliveryContract({goal,web_targets:['http://127.0.0.1:8081']});
  assert.equal(contract.required,true);
  assert.equal(contract.submit_url,'http://127.0.0.1:8081/vuln');
  assert.equal(contract.path,'/vuln');
  assert.equal(contract.method,'POST');
  assert.equal(contract.range_code,'shop_java');
  assert.match(contract.note,/POST/);
  assert.match(deliveryGuidance(contract),/POST/);

  const relative=deliveryContract({goal:'对目标完成测试并提交漏洞到 /vuln，靶场标识：shop_java',web_targets:['http://10.0.0.5:8080/']});
  assert.equal(relative.required,true);
  assert.equal(relative.submit_url,'http://10.0.0.5:8080/vuln');
  assert.equal(relative.range_code,'shop_java');

  const plain=deliveryContract({goal:'检查 /api/users 的越权问题并输出报告'});
  assert.equal(plain.required,false);
  assert.equal(deliveryGuidance(plain),'');
});

test('only an accepted POST response counts as a successful submission',()=>{
  assert.equal(submissionResponseSucceeded({status:200,body:'{"success":true,"score":340}'}),true);
  assert.equal(submissionResponseSucceeded({status:200,body:'{"success":false,"message":"靶场标识不匹配"}'}),false);
  assert.equal(submissionResponseSucceeded({status:200,body:'{"success":false,"message":"漏洞审核失败"}'}),false);
  assert.equal(submissionResponseSucceeded({status:500,body:'{"success":true}'}),false);
  assert.equal(submissionResponseSucceeded({status:200,body:'操作失败'}),false);
});

const config=loadConfig();
const dsn=config.database.dsn;
const schema='delivery_'+process.pid+'_'+Date.now();
const admin=new Pool({connectionString:dsn});
let pool:Pool|undefined;
after(async()=>{if(pool)await pool.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();});

async function setup(){
  assert.match(new URL(dsn).pathname,/test/i,'delivery regression requires a dedicated test database');
  await admin.query('CREATE SCHEMA '+schema);
  pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
  await runMigrations(pool);
  return pool;
}

test('verified finding promotes a delivery intent and completion waits for a successful POST',{timeout:60000},async t=>{
  const db=await setup();
  const graph=new ExplorationService(db);
  const tasks=new TaskService(db,'/tmp/gatyusha-delivery-events.jsonl',()=>{});
  const goal='完成任务后前往 http://127.0.0.1:8081/vuln 提交并核对，range_code=shop_java';
  const created=await tasks.create({name:'delivery fixture',goal,queued:true});
  assert.ok(created.ok);
  const taskId=Number(created.task.id);
  await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[taskId]);

  await t.test('no delivery intent exists before a finding is verified',async()=>{
    const taskRow=(await db.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
    const client=await db.connect();
    try{
      await client.query('BEGIN');
      assert.equal(await ensureSubmissionIntent(client,taskRow,deliveryContract(taskRow)),null);
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
  });

  await t.test('verified finding creates one unlock-priority delivery intent and claims it first',async()=>{
    const taskRow=(await db.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0];
    await db.query("INSERT INTO findings(task_id,name,verification_status) VALUES($1,'SSRF via actuator','verified')",[taskId]);
    const normal=await addIntent(db,taskId,'普通检查方向',10);
    const client=await db.connect();let intentId:number|null=null;
    try{
      await client.query('BEGIN');
      intentId=await ensureSubmissionIntent(client,taskRow,deliveryContract(taskRow));
      await client.query('COMMIT');
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
    assert.ok(intentId);
    const intent=(await db.query('SELECT origin,state,priority,payload FROM exploration_nodes WHERE id=$1',[intentId])).rows[0];
    assert.equal(intent.origin,'delivery');
    assert.equal(intent.state,'open');
    assert.equal(Number(intent.priority),9);
    assert.equal(intent.payload.scheduling_class,'unlock');
    assert.equal(intent.payload.delivery_submission.submit_url,'http://127.0.0.1:8081/vuln');
    assert.equal(intent.payload.delivery_submission.range_code,'shop_java');
    // idempotent: a second verified finding does not create another intent
    const client2=await db.connect();
    try{await client2.query('BEGIN');assert.equal(await ensureSubmissionIntent(client2,taskRow,deliveryContract(taskRow)),intentId);await client2.query('COMMIT');}
    catch(error){await client2.query('ROLLBACK');throw error;}finally{client2.release();}
    const claimed=await claimNextIntent(db,taskId,'w-delivery');
    assert.equal(claimed.intentId,intentId,'unlock delivery intent is claimed before a higher-priority normal intent');
    assert.notEqual(claimed.intentId,normal);
    // stop the claimed work (and the unrelated normal intent) so completion review can run
    await db.query("UPDATE exploration_nodes SET state='done',claimed_by=NULL WHERE id=$1",[intentId]);
    await db.query("UPDATE exploration_nodes SET state='done',claimed_by=NULL WHERE id=$1",[normal]);
  });

  await t.test('an existing planner submission intent is promoted instead of duplicated',async()=>{
    const task2=await tasks.create({name:'delivery fixture 2',goal,queued:true});
    assert.ok(task2.ok);
    const id2=Number(task2.task.id);
    await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[id2]);
    const row2=(await db.query('SELECT * FROM tasks WHERE id=$1',[id2])).rows[0];
    const existing=Number((await db.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
      VALUES($1,$2,'intent','open','planner',2,'前往 /vuln 提交并核对','{"summary":"前往 /vuln 提交并核对"}'::jsonb) RETURNING id`,[id2,row2.exploration_id])).rows[0].id);
    await db.query("INSERT INTO findings(task_id,name,verification_status) VALUES($1,'SSRF','verified')",[id2]);
    const client=await db.connect();
    try{
      await client.query('BEGIN');
      const promoted=await ensureSubmissionIntent(client,row2,deliveryContract(row2));
      await client.query('COMMIT');
      assert.equal(promoted,existing);
    }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
    const promotedRow=(await db.query('SELECT priority,payload FROM exploration_nodes WHERE id=$1',[existing])).rows[0];
    assert.equal(promotedRow.payload.scheduling_class,'unlock');
    assert.equal(Number(promotedRow.priority),9);
    assert.equal(Number((await db.query("SELECT count(*)::int n FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND payload->>'test_key'='delivery-submission'",[id2])).rows[0].n),1);
  });

  await t.test('completion is refused until a successful POST submission receipt exists',async()=>{
    await db.query("UPDATE findings SET status='false_positive' WHERE task_id=$1",[taskId]);
    const goalId=await graph.addGoal(taskId,{text:'提交漏洞并核对得分'});
    const fact=await graph.recordFact(taskId,{summary:'提交接口位于 /vuln',confidence:'observed',evidence:'synthetic marker'});
    await graph.proveGoal(taskId,goalId,fact);
    const review=await getCompletionReview(db,taskId);
    assert.equal(review.required,true);
    assert.equal(review.delivery?.contract.required,true);
    assert.equal(review.delivery?.submitted,false);
    const input={token:review.token!,reason:'所有目标均已核对并准备结案',evidence_ids:[fact],goal_reviews:review.goals.map(goal=>({goal_id:Number(goal.id),request_quote:String(review.request_sources[0]?.text??''),acceptance:'The cited observation accounts for this requested delivery',evidence_ids:[fact],unresolved_items:[]}))};
    await assert.rejects(confirmCompletionReview(db,taskId,input),/提交交付物/);
    // GET attempts do not count as submission evidence
    await db.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,finished_at,execution_ms)
      VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,now(),5)`,
      [`task-${taskId}-intent-999`,JSON.stringify({url:'http://127.0.0.1:8081/vuln',method:'GET'}),JSON.stringify({status:200,body:'{"success":true}'})]);
    const afterGet=await getCompletionReview(db,taskId);
    assert.equal(afterGet.delivery?.submitted,false);
    await assert.rejects(confirmCompletionReview(db,taskId,{...input,token:afterGet.token!}),/提交交付物/);
    // a failed POST (wrong range_code) is still not a submission
    await db.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,finished_at,execution_ms)
      VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,now(),5)`,
      [`task-${taskId}-intent-999`,JSON.stringify({url:'http://127.0.0.1:8081/vuln',method:'POST',body:'{"range_code":"wrong"}'}),JSON.stringify({status:200,body:'{"success":false,"message":"靶场标识不匹配"}'})]);
    const failedPost=await getCompletionReview(db,taskId);
    assert.equal(failedPost.delivery?.submitted,false);
    assert.equal(failedPost.delivery?.attempts,1);
    // an alias-host POST with success:true is accepted
    const beforeRevision=await completionRevision(db,taskId);
    const receipt=Number((await db.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,finished_at,execution_ms)
      VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,now(),5) RETURNING id`,
      [`task-${taskId}-intent-999`,JSON.stringify({url:'http://localhost:8081/vuln',method:'POST',body:'{"range_code":"shop_java"}'}),JSON.stringify({status:200,body:'{"success":true,"score":340}'})])).rows[0].id);
    assert.notEqual(await completionRevision(db,taskId),beforeRevision,'a new POST submission invalidates the old completion revision');
    const evidence=await submissionEvidence(db,taskId,deliveryContract((await db.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0]));
    assert.equal(evidence.submitted,true);
    assert.deepEqual(evidence.evidence_ids,[receipt]);
    const accepted=await getCompletionReview(db,taskId);
    assert.equal(accepted.delivery?.submitted,true);
    assert.ok(accepted.finding_registration_gap,'a successful submission without a platform finding is a registration gap');
    await assert.rejects(confirmCompletionReview(db,taskId,{...input,token:accepted.token!}),/report_finding/);
    await db.query("INSERT INTO findings(task_id,name,status) VALUES($1,'Unauthorized admin users read','pending')",[taskId]);
    const registered=await getCompletionReview(db,taskId);
    assert.equal(registered.finding_registration_gap,undefined,'a real finding closes the registration gap');
    // The gap gate is generic: once registered, the platform's ordinary finding-review gate takes over.
    await assert.rejects(confirmCompletionReview(db,taskId,{...input,token:registered.token!}),/独立复核/);
  });
});

test('shell curl submissions count as delivery evidence and require a platform finding',async()=>{
  const db=pool!;
  assert.ok(db,'delivery fixture pool is available');
  const created=await new TaskService(db,'/tmp/gatyusha-delivery-events.jsonl',()=>{}).create({
    name:'shell delivery fixture',goal:'完成后前往 http://127.0.0.1:8081/vuln 提交并核对，range_code=shop_java',queued:true});
  assert.ok(created.ok);
  const taskId=Number(created.task.id);
  await db.query("UPDATE tasks SET status='running',queued=false WHERE id=$1",[taskId]);
  const contract=deliveryContract((await db.query('SELECT * FROM tasks WHERE id=$1',[taskId])).rows[0]);
  assert.equal(contract.required,true);
  assert.ok((contract.submit_paths??[]).some(v=>v.includes('vuln')),'contract keeps generic submission path hints');
  const command='cd /tmp && B=http://172.21.0.1:8081\ncurl -sS -m 8 -H \'Content-Type: application/json\' -X POST "$B/api/vulns/validate" -d \'{"vuln_url":"/api/admin/users"}\'';
  const receipt=Number((await db.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,finished_at,execution_ms)
    VALUES('worker',$1,'Bash',$2::jsonb,$3::jsonb,false,now(),5) RETURNING id`,
    [`task-${taskId}-intent-1`,JSON.stringify({command}),
     JSON.stringify({content:[{text:'OK /api/admin/users => {"success":true,"message":"漏洞验证成功","data":{"score":150}}'}]})])).rows[0].id);
  // A read-only call to the same submission family must not count as delivery evidence.
  await db.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,finished_at,execution_ms)
    VALUES('worker',$1,'Bash',$2::jsonb,$3::jsonb,false,now(),5)`,
    [`task-${taskId}-intent-1`,JSON.stringify({command:command.replace('/api/vulns/validate','/api/vulns/records').replace(' -d \'{"vuln_url":"/api/admin/users"}\'','')}),
     JSON.stringify({content:[{text:'{"success":true,"data":{"records":[],"totalScore":0}}'}]})]);
  const evidence=await submissionEvidence(db,taskId,contract);
  assert.equal(evidence.submitted,true);
  assert.deepEqual(evidence.evidence_ids,[receipt]);
  assert.equal(evidence.attempts,1);
  const gap=await findingRegistrationGap(db,taskId,evidence.evidence_ids);
  assert.ok(gap,'an accepted submission without any finding is a registration gap');
  assert.equal(gap.submissions,1);
  assert.match(gap.detail,/report_finding/);
  await db.query("INSERT INTO findings(task_id,name,status) VALUES($1,'IDOR on /api/admin/users','pending')",[taskId]);
  assert.equal(await findingRegistrationGap(db,taskId,evidence.evidence_ids),null,'a real finding closes the gap');
  await db.query("UPDATE findings SET status='false_positive' WHERE task_id=$1",[taskId]);
  assert.ok(await findingRegistrationGap(db,taskId,evidence.evidence_ids),'a false-positive finding does not close the gap');
});
