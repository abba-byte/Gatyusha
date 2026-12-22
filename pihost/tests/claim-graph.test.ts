import {test,after} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';

const base=loadConfig(),schema='claim_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:base.database.dsn});
await admin.query('CREATE SCHEMA '+schema);
const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema});
await runMigrations(pool);
const graph=new ExplorationService(pool);
after(async()=>{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();});

const claimKey={context_key:'fixture|alpha|snapshot1',subject:'archive.code',predicate:'is_password'};
const claim=(value:unknown)=>({...claimKey,value});

async function setup(){
  const tid=Number((await pool.query("INSERT INTO tasks(name,goal,status,kind) VALUES('claim fixture','local authorized fixture','running','pentest') RETURNING id")).rows[0].id);
  await graph.ensure(tid);
  const source=await graph.addIntent(tid,{summary:'source '+tid});
  await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[source]);
  return {tid,source};
}

test('record_fact with a structured claim records one assertion and keeps the claim on the fact',async()=>{
  const {tid,source}=await setup();
  const fact=await graph.recordFact(tid,{summary:'CSV header shows code column',confidence:'observed',claim:claim(true)},'worker',source);
  const assertions=(await pool.query('SELECT * FROM task_assertions WHERE task_id=$1',[tid])).rows;
  assert.equal(assertions.length,1);
  assert.equal(Number(assertions[0].fact_id),fact);
  assert.equal(Number(assertions[0].intent_id),source);
  assert.equal(assertions[0].subject,'archive.code');
  assert.equal(assertions[0].value,true);
  const payload=(await pool.query('SELECT payload FROM exploration_nodes WHERE id=$1',[fact])).rows[0].payload;
  assert.deepEqual(payload.claim,claim(true));
  // Repeating the same observation is idempotent: one fact, one assertion, no conflict.
  const again=await graph.recordFact(tid,{summary:'CSV header shows code column',confidence:'observed',claim:claim(true)},'worker',source);
  assert.equal(again,fact);
  assert.equal(Number((await pool.query('SELECT count(*) FROM task_assertions WHERE task_id=$1',[tid])).rows[0].count),1);
  assert.equal(Number((await pool.query('SELECT count(*) FROM task_conflicts WHERE task_id=$1',[tid])).rows[0].count),0);
});

test('a contradicting claim opens exactly one independent calibration intent and stays idempotent',async()=>{
  const {tid,source}=await setup();
  const first=await graph.recordFact(tid,{summary:'archive code treated as password',confidence:'observed',claim:claim(true)},'worker',source);
  const other=await graph.addIntent(tid,{summary:'independent observation'});
  await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[other]);
  const second=await graph.recordFact(tid,{summary:'CSV header proves code is not password',confidence:'observed',claim:claim(false)},'worker',other);
  const conflicts=(await pool.query('SELECT * FROM task_conflicts WHERE task_id=$1',[tid])).rows;
  assert.equal(conflicts.length,1);
  assert.deepEqual([Number(conflicts[0].fact_a),Number(conflicts[0].fact_b)].sort((a,b)=>a-b),[first,second].sort((a,b)=>a-b));
  const review=Number(conflicts[0].review_intent_id);
  assert.ok(review);
  const intent=(await pool.query('SELECT * FROM exploration_nodes WHERE id=$1',[review])).rows[0];
  assert.equal(intent.kind,'intent');
  assert.equal(intent.state,'open');
  assert.equal(intent.origin,'adaptive');
  assert.equal(Number(intent.priority),9);
  assert.equal(intent.payload.scheduling_class,'calibration');
  assert.equal(intent.payload.test_key,'conflict-'+Number(conflicts[0].id));
  assert.deepEqual(intent.payload.source_fact_ids,[first,second].sort((a,b)=>a-b));
  const edge=(await pool.query("SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='derived_from'",[second,review])).rows;
  assert.equal(edge.length,1);
  assert.equal(Number((await pool.query("SELECT count(*) FROM business_events WHERE business_kind='task' AND business_id=$1 AND event_type='calibration_conflict'",[String(tid)])).rows[0].count),1);
  // Repeating the same contradicting observation must not duplicate conflict or calibration work.
  const repeat=await graph.recordFact(tid,{summary:'CSV header proves code is not password',confidence:'observed',claim:claim(false)},'worker',other);
  assert.equal(repeat,second);
  assert.equal(Number((await pool.query('SELECT count(*) FROM task_conflicts WHERE task_id=$1',[tid])).rows[0].count),1);
  assert.equal(Number((await pool.query("SELECT count(*) FROM exploration_nodes WHERE task_id=$1 AND payload->>'scheduling_class'='calibration'",[tid])).rows[0].count),1);
});

test('malformed claims are rejected before any fact is written',async()=>{
  const {tid,source}=await setup();
  await assert.rejects(graph.recordFact(tid,{summary:'bad claim type',claim:'archive.code'},'worker',source),/claim 必须是对象/);
  await assert.rejects(graph.recordFact(tid,{summary:'missing predicate',claim:{context_key:'ctx',subject:'archive.code',value:true}},'worker',source),/claim 需要/);
  await assert.rejects(graph.recordFact(tid,{summary:'missing value',claim:{...claimKey}},'worker',source),/claim 需要 value/);
  assert.equal(Number((await pool.query("SELECT count(*) FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND state<>'origin'",[tid])).rows[0].count),0);
  assert.equal(Number((await pool.query('SELECT count(*) FROM task_assertions WHERE task_id=$1',[tid])).rows[0].count),0);
});

test('facts without an owning intent can still record claims',async()=>{
  const {tid}=await setup();
  const fact=await graph.recordFact(tid,{summary:'main agent observation without intent',confidence:'observed',claim:claim(true)},'mainagent',0);
  const assertion=(await pool.query('SELECT * FROM task_assertions WHERE task_id=$1',[tid])).rows[0];
  assert.equal(Number(assertion.fact_id),fact);
  assert.equal(assertion.intent_id,null);
});

test('claims are isolated per task',async()=>{
  const a=await setup();
  const b=await setup();
  await graph.recordFact(a.tid,{summary:'task a says true',confidence:'observed',claim:claim(true)},'worker',a.source);
  await graph.recordFact(b.tid,{summary:'task b says false',confidence:'observed',claim:claim(false)},'worker',b.source);
  assert.equal(Number((await pool.query('SELECT count(*) FROM task_conflicts WHERE task_id=ANY($1::bigint[])',[[a.tid,b.tid]])).rows[0].count),0);
  assert.equal(Number((await pool.query("SELECT count(*) FROM exploration_nodes WHERE task_id=ANY($1::bigint[]) AND payload->>'scheduling_class'='calibration'",[[a.tid,b.tid]])).rows[0].count),0);
});
