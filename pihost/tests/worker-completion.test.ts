import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {workerCompletion,submitWorkerResult,readWorkerResult,completeWorkerIntent,markWorkerIncomplete,markWorkerBudgetBlocked,type WorkerResult} from '../src/domains/tasks/worker-completion.ts';

const stopped={stopReason:'stop',content:[{type:'text'}]},receipt:WorkerResult={outcome:'complete',summary:'local fixture checked',acceptance:'required local assertion observed',evidence_ids:[1],next_step:'',blockers:'',attempt:1,submitted_at:'2026-12-04T00:00:00.000Z',stop_condition:'fixture assertion observed'};
test('worker transport completion never substitutes for an explicit result or a budget continuation',()=>{
 assert.equal(workerCompletion(stopped),'partial');
 assert.equal(workerCompletion(stopped,undefined,receipt),'complete');
 for(const settled of [false,true])for(const reason of ['max_turns','timeout'] as const)
  assert.equal(workerCompletion(stopped,{reason,settled,mainTurns:1,settlementTurns:1},receipt),'budget_limited');
 assert.equal(workerCompletion(stopped,undefined,{...receipt,outcome:'partial',next_step:'finish local assertion'}),'partial');
 assert.equal(workerCompletion(stopped,undefined,{...receipt,outcome:'blocked',blockers:'fixture unavailable'}),'blocked');
 assert.equal(workerCompletion(stopped,undefined,{...receipt,next_step:'check another uncompleted item'}),'partial');
 assert.equal(workerCompletion(stopped,undefined,{...receipt,blockers:'fixture condition is still missing'}),'partial');
 assert.equal(workerCompletion({stopReason:'stop',content:[{type:'toolCall'}]},undefined,receipt),'incomplete');
});

test('worker receipts bind to the current claim, preserve continuation, and revalidate completion evidence',{timeout:30000},async()=>{
 const admin=new Pool({connectionString:loadConfig().database.dsn}),schema='worker_result_'+process.pid+'_'+Date.now();let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema});await runMigrations(pool);
  const exploration=Number((await pool.query("INSERT INTO explorations(goal) VALUES('isolated result fixture') RETURNING id")).rows[0].id);
  const taskId=Number((await pool.query("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('result fixture','local assertion','running',$1) RETURNING id",[exploration])).rows[0].id);
  const intent=async(title:string)=>Number((await pool!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state,attempts,payload) VALUES($1,$2,'intent',$3,'running',1,'{\"stop_condition\":\"local assertion observed\"}') RETURNING id",[taskId,exploration,title])).rows[0].id);
  const current=await intent('current'),other=await intent('other');
  const fact=async(owner:number,confidence='observed')=>{
   const id=Number((await pool!.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state,payload) VALUES($1,$2,'fact','fixture evidence','confirmed',$3) RETURNING id",[taskId,exploration,JSON.stringify({summary:'fixture assertion',confidence,evidence:'local synthetic output'})])).rows[0].id);
   await pool!.query("INSERT INTO exploration_edges(exploration_id,src_id,dst_id,rel) VALUES($1,$2,$3,'yields')",[exploration,owner,id]);return id;
  };
  const own=await fact(current),foreign=await fact(other),inferred=await fact(current,'inferred');
  async function submit(id:number,p:Record<string,unknown>){const c=await pool!.connect();try{await c.query('BEGIN');await c.query('SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE',[taskId]);const r=await submitWorkerResult(c,taskId,id,p);await c.query('COMMIT');return r;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}}
  const complete={outcome:'complete',summary:'fixture done',acceptance:'local assertion observed',evidence_ids:[own]};
  await assert.rejects(submit(current,{...complete,acceptance:''}),/验收/);
  await assert.rejects(submit(current,{...complete,evidence_ids:[foreign]}),/当前意图/);
  await assert.rejects(submit(current,{...complete,evidence_ids:[inferred]}),/observed/);
  await assert.rejects(submit(current,{...complete,next_step:'The second local assertion remains unchecked'}),/complete不能/);
  await assert.rejects(submit(current,{...complete,blockers:'The fixture dependency is missing'}),/complete不能/);
  await assert.rejects(submit(current,{outcome:'partial',summary:'partial'}),/next_step/);
  await assert.rejects(submit(current,{outcome:'blocked',summary:'waiting'}),/缺少/);
  const partial=await submit(current,{outcome:'partial',summary:'first assertion saved',next_step:'check the remaining local assertion',evidence_ids:[own]});
  assert.equal(partial.attempt,1);assert.equal(workerCompletion(stopped,undefined,partial),'partial');
  const checkpoint=(await pool.query('SELECT checkpoint FROM worker_handoffs WHERE intent_id=$1',[current])).rows[0].checkpoint;
  assert.equal(checkpoint.next_step,'check the remaining local assertion');assert.deepEqual(checkpoint.evidence_ids,[own]);
  assert.equal((await markWorkerIncomplete(pool,taskId,current,partial)).changed,true);
  assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[current])).rows[0].state,'blocked');
  // Resuming the same unfinished work needs no evidence newer than its last end.
  await pool.query("UPDATE exploration_nodes SET state='running',attempts=attempts+1,claimed_at=clock_timestamp() WHERE id=$1",[current]);
  assert.equal(await readWorkerResult(pool,taskId,current),undefined,'the old attempt cannot complete a resumed claim');
  await assert.rejects(submit(current,complete),/当前attempt/,'evidence from the previous claim does not silently satisfy the new attempt');
  const currentEvidence=await fact(current),currentComplete={...complete,evidence_ids:[currentEvidence]};
  const question=await fact(current);
  await pool.query("UPDATE exploration_nodes SET payload=payload||'{\"follow_up\":{\"state\":\"pending\",\"question\":\"Is the remaining assertion explained?\",\"next_step\":\"Check its observed result\"}}' WHERE id=$1",[question]);
  await assert.rejects(submit(current,currentComplete),/未解决问题/);
  await pool.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"resolved\"') WHERE id=$1",[question]);
  const done=await submit(current,currentComplete);assert.equal(done.attempt,2);assert.equal(done.stop_condition,'local assertion observed');
  await pool.query("UPDATE exploration_nodes SET assessment_state='requires_review' WHERE id=$1",[currentEvidence]);
  assert.equal(await completeWorkerIntent(pool,taskId,current,done),false,'evidence invalidated after submission must block done');
  await pool.query("UPDATE exploration_nodes SET assessment_state='active' WHERE id=$1",[currentEvidence]);
  await pool.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up}',jsonb_build_object('state','dispatched','intent_id',$2::bigint,'question','Another fixture assertion','next_step','Read its observed output')) WHERE id=$1",[question,current]);
  assert.equal(await completeWorkerIntent(pool,taskId,current,done),false,'a question created or assigned after result submission must block the final CAS');
  await pool.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"resolved\"') WHERE id=$1",[question]);
  // Graph writers serialize on the task row. The final CAS must wait for that
  // transaction, then evaluate a fresh snapshot containing its new question.
  const writer=await pool.connect(),casPool=new Pool({connectionString:loadConfig().database.dsn,options:'-c search_path='+schema,max:1});
  let writerOpen=false,completion:Promise<boolean>|undefined,concurrentQuestion=0;
  try{
   const session=await casPool.connect(),casPid=Number((await session.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);session.release();
   const writerPid=Number((await writer.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
   await writer.query('BEGIN');writerOpen=true;await writer.query('SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE',[taskId]);
   concurrentQuestion=Number((await writer.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,state,payload) VALUES($1,$2,'fact','Concurrent fixture question','confirmed',$3::jsonb) RETURNING id",[taskId,exploration,JSON.stringify({summary:'A new assertion needs explanation',confidence:'observed',evidence:'Concurrent deterministic marker',follow_up:{state:'pending',question:'Does the concurrent marker require another assertion?',next_step:'Check its observed result'}})])).rows[0].id);
   await writer.query("INSERT INTO exploration_edges(exploration_id,src_id,dst_id,rel) VALUES($1,$2,$3,'yields')",[exploration,current,concurrentQuestion]);
   let settled=false;completion=completeWorkerIntent(casPool,taskId,current,done).finally(()=>{settled=true;});
   let blocked=false;const end=Date.now()+2000;
   while(Date.now()<end&&!settled){
    blocked=(await admin.query('SELECT $1::int=ANY(pg_blocking_pids($2::int)) AS waiting',[writerPid,casPid])).rows[0].waiting;
    if(blocked)break;await new Promise(resolve=>setTimeout(resolve,10));
   }
   assert.equal(blocked,true,'completion must acquire the task lock before inspecting pending questions');
   await writer.query('COMMIT');writerOpen=false;
   assert.equal(await completion,false,'a question committed while completion waits cannot be missed by its final snapshot');
   assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[current])).rows[0].state,'running');
  }finally{
   if(writerOpen)await writer.query('ROLLBACK');writer.release();
   await completion?.catch(()=>{});await casPool.end();
  }
  await pool.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"resolved\"') WHERE id=$1",[concurrentQuestion]);
  assert.equal(await completeWorkerIntent(pool,taskId,current,done),true);
  assert.equal((await pool.query('SELECT state FROM exploration_nodes WHERE id=$1',[current])).rows[0].state,'done');
  assert.equal((await pool.query('SELECT checkpoint FROM worker_handoffs WHERE intent_id=$1',[current])).rows[0].checkpoint.next_step,'','completed work clears an obsolete continuation');
  const legacy=await submit(other,{});assert.equal(legacy.outcome,'partial');assert.ok(legacy.next_step);
  const budget={reason:'max_turns' as const,mainTurns:1,settlementTurns:1,settled:true};
  assert.equal((await markWorkerBudgetBlocked(pool,taskId,other,budget)).changed,true);
  const limited=(await pool.query('SELECT state,attempts,payload FROM exploration_nodes WHERE id=$1',[other])).rows[0];
  assert.equal(limited.state,'blocked');assert.equal(limited.attempts,1);assert.equal(limited.payload.worker_completion.outcome,'budget_limited');assert.equal(limited.payload.worker_completion.settled,true);
  const missing=await intent('no result');
  const missingBlocked=await markWorkerIncomplete(pool,taskId,missing,undefined,undefined,{stopReason:'stop',lastTool:'Bash',nudged:true});
  assert.equal(missingBlocked.reason,'worker_result_missing');assert.match(missingBlocked.message,/stopReason=stop/);
  const missingRow=(await pool.query('SELECT blocked_reason,last_error,payload FROM exploration_nodes WHERE id=$1',[missing])).rows[0];
  assert.equal(missingRow.blocked_reason,'worker_result_missing');assert.equal(missingRow.last_error,missingBlocked.message);
  assert.equal(missingRow.payload.worker_completion.outcome,'partial');assert.equal(missingRow.payload.worker_completion.review_required,true);
  assert.ok(missingRow.payload.worker_completion.next_step,'a result-less block still gives the planner a resume pointer');
  assert.equal(missingRow.payload.worker_completion.diagnostic,'stopReason=stop; last_tool=Bash; after_finish_nudge');
  const late=await intent('late result');await pool.query("UPDATE tasks SET status='failed' WHERE id=$1",[taskId]);
  assert.equal((await markWorkerIncomplete(pool,taskId,late)).changed,false);assert.equal((await markWorkerBudgetBlocked(pool,taskId,late,budget)).changed,false);
 }finally{await pool?.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();}
});
