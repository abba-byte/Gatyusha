import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir,writeFile,access} from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {taskAssetHosts,cleanupTaskRows,cleanupOrphanModelingData,originConversationDirs,purgeDeletedTaskFiles} from '../src/domains/tasks/delete-cleanup.ts';

const dsn=loadConfig().database.dsn;
test('task deletion cleanup removes orphan ledger/usage/session rows and detaches shared assets',{timeout:60000},async()=>{
 assert.match(new URL(dsn).pathname,/test/i,'requires an isolated test database');
 const schema=`task_delete_cleanup_${process.pid}_${Date.now()}`,admin=new Pool({connectionString:dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);
  pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
  await runMigrations(pool);
  const q=(sql:string,args:unknown[]=[])=>pool!.query(sql,args);
  const exp=Number((await q("INSERT INTO explorations(goal,status) VALUES('fixture','open') RETURNING id")).rows[0].id);
  const task=Number((await q("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('victim','fixture','timeout',$1) RETURNING id",[exp])).rows[0].id);
  const other=Number((await q("INSERT INTO tasks(name,goal,status) VALUES('survivor','fixture','running') RETURNING id")).rows[0].id);
  const sid=`task-${task}`, oid=`task-${other}`;
  // Assets: one exclusive, one shared with the surviving task.
  const exclusive=Number((await q("INSERT INTO assets(type,domain,url,task_ids) VALUES('endpoint','victim.test','http://victim.test/api',$1::bigint[]) RETURNING id",[`{${task}}`])).rows[0].id);
  const shared=Number((await q("INSERT INTO assets(type,domain,url,task_ids) VALUES('endpoint','shared.test','http://shared.test/api',$1::bigint[]) RETURNING id",[`{${task},${other}}`])).rows[0].id);
  await q('INSERT INTO task_assets(task_id,asset_id,rel) VALUES($1,$2,\'observed\')',[task,exclusive]);
  // Ledger, usage, tool calls, session map, traffic and llm records.
  await q("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'message_update','{}'::jsonb),('worker',$2,'message_update','{}'::jsonb),('worker',$3,'message_update','{}'::jsonb),('modeling',$1,'modeling_created','{}'::jsonb),('modeling',$4,'modeling_created','{}'::jsonb)",[String(task),sid,oid,String(other)]);
  await q("INSERT INTO llm_usage(business_kind,business_id,task_id) VALUES('task',$1,$2),('task',$3,$4)",[String(task),task,String(other),other]);
  await q("INSERT INTO tool_usage(task_id,tool_key) VALUES($1,'http_request'),($2,'http_request')",[task,other]);
  await q("INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at) VALUES('worker',$1,'http_request','{}'::jsonb,'{}'::jsonb,false,0,0,now(),now()),('worker',$2,'http_request','{}'::jsonb,'{}'::jsonb,false,0,0,now(),now())",[sid,oid]);
  await q("INSERT INTO pi_session_map(pi_session_id,business_kind,business_id) VALUES('victim-session','worker',$1),('survivor-session','worker',$2)",[sid,oid]);
  await q("INSERT INTO traffic_exchanges(host,method,path,status,task_id) VALUES('victim.test','GET','/api',200,$1),('shared.test','GET','/api',200,$1),('shared.test','GET','/api',200,$2)",[task,other]);
  await q("INSERT INTO llm_records(task_id,model,request_text,response_text) VALUES($1,'fixture','victim','victim'),($2,'fixture','survivor','survivor')",[String(task),String(other)]);
  await q('INSERT INTO task_llm_usage_totals(task_id,calls,input_tokens,output_tokens) VALUES($1,1,10,10) ON CONFLICT(task_id) DO UPDATE SET calls=1',[task]);
  await q("INSERT INTO conversations(agent_key,title,task_id) VALUES('reporter','victim report',$1),('reporter','survivor report',$2)",[task,other]);
  const conv=Number((await q('SELECT id FROM conversations WHERE task_id=$1',[task])).rows[0].id);
  await q("INSERT INTO conversation_activities(conversation_id,seq,kind) VALUES($1,1,'message')",[conv]);
  await q("INSERT INTO side_question_sessions(session_key,conversation_id,run_id,version,snapshot,memory) VALUES('victim-sq',$1,901,1,'{}'::jsonb,'{}'::jsonb)",[conv]);
  await q("INSERT INTO pi_activity_capture(run_id,next_ordinal,state) VALUES('901',2,'{}'::jsonb)");
  await q("INSERT INTO activity(exploration_id,worker,kind,summary) VALUES($1,'worker','result','victim')",[exp]);
  await q("INSERT INTO findings(task_id,name,severity,status,detail) VALUES($1,'victim finding','low','open','fixture')",[task]);
  await q("INSERT INTO notification_events(kind,finding_id,snapshot) SELECT 'finding_created',id,'{}'::jsonb FROM findings WHERE task_id=$1",[task]);
  await q("INSERT INTO business_systems(name,target,environment,auth_context) VALUES('victim system','http://victim.test','default','') RETURNING id");
  const system=Number((await q('SELECT id FROM business_systems LIMIT 1')).rows[0].id);
  await q("INSERT INTO business_model_runs(task_id,system_id,scope_key,execution_key,trigger_kind,document) VALUES($1,$2,'fixture','fixture','manual','{}'::jsonb)",[task,system]);
  await q("INSERT INTO business_model_versions(system_id,scope_key,document,entities,summary,path_count,operation_count) VALUES($1,'fixture','{}'::jsonb,'[]'::jsonb,'',0,0)",[system]);
  const child=Number((await q("INSERT INTO tasks(name,goal,status,kind) VALUES('modeling child','fixture','failed','modeling') RETURNING id")).rows[0].id);
  await q('INSERT INTO task_business_models(task_id,system_id,modeling_task_id) VALUES($1,$2,$3)',[task,system,child]);
  await q("INSERT INTO business_model_runs(task_id,system_id,scope_key,execution_key,trigger_kind,document) VALUES($1,$2,'fixture','fixture','initial','{}'::jsonb)",[child,system]);
  await q("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('modeling',$1,'modeling_failed','{}'::jsonb)",[String(child)]);

  const hosts=await taskAssetHosts(pool,task);
  assert.deepEqual(hosts.all.sort(),['shared.test','victim.test']);
  assert.deepEqual(hosts.exclusive,['victim.test'],'shared host traffic must be retained');
  const client=await pool.connect();
  let counts:Awaited<ReturnType<typeof cleanupTaskRows>>;
  try{
   await client.query('BEGIN');
   counts=await cleanupTaskRows(client,task,exp,{delete_assets:true,delete_traffic:true,delete_llm_records:true},hosts.exclusive);
   await client.query('COMMIT');
  }catch(e){await client.query('ROLLBACK');throw e;}
  finally{client.release();}
  assert.equal(counts.assets_deleted,1);
  assert.equal(counts.assets_detached,1);
  assert.equal(counts.traffic_deleted,1,'only traffic of the exclusive host for this task');
  assert.equal(counts.llm_records_deleted,1);
  const n=async(sql:string,args:unknown[]=[])=>Number((await q(sql,args)).rows[0].count);
  assert.equal(await n('SELECT count(*) FROM assets'),1,'shared asset survives');
  assert.deepEqual((await q('SELECT task_ids FROM assets WHERE id=$1',[shared])).rows[0].task_ids.map(Number),[other],'shared asset is detached from the deleted task');
  assert.equal(await n('SELECT count(*) FROM task_assets'),0);
  assert.equal(await n('SELECT count(*) FROM business_events'),3,'survivor events and not-yet-reclaimed child modeling event retained');
  assert.equal(await n('SELECT count(*) FROM llm_usage'),1,'survivor usage retained');
  assert.equal(await n('SELECT count(*) FROM tool_usage'),1,'survivor tool usage retained');
  assert.equal(await n('SELECT count(*) FROM tool_calls'),1,'survivor tool call retained');
  assert.equal(await n('SELECT count(*) FROM pi_session_map'),1,'survivor session map retained');
  assert.equal(await n('SELECT count(*) FROM traffic_exchanges'),2,'survivor traffic and shared-host traffic retained');
  assert.equal(await n('SELECT count(*) FROM llm_records'),1,'survivor llm record retained');
  assert.equal(await n('SELECT count(*) FROM conversations'),1,'survivor conversation retained');
  assert.equal(await n('SELECT count(*) FROM conversation_activities'),0);
  assert.equal(await n('SELECT count(*) FROM side_question_sessions'),0,'cascaded with conversations/explorations');
  assert.equal(await n('SELECT count(*) FROM activity'),0,'cascaded with explorations');
  assert.equal(await n('SELECT count(*) FROM explorations'),0);
  assert.equal(await n('SELECT count(*) FROM task_llm_usage_totals WHERE task_id=$1',[task]),0);
  // Simulate the parent task row removal, then reclaim modeling orphans.
  await q('DELETE FROM tasks WHERE id=$1',[task]);
  await cleanupOrphanModelingData(pool);
  assert.equal(await n('SELECT count(*) FROM business_model_runs'),0);
  assert.equal(await n('SELECT count(*) FROM business_model_versions'),0);
  assert.equal(await n('SELECT count(*) FROM business_systems'),0);
  assert.equal(await n('SELECT count(*) FROM pi_activity_capture'),0);
  assert.equal(await n('SELECT count(*) FROM business_events'),2,'modeling events of deleted and reclaimed tasks are gone');
  assert.equal(await n('SELECT count(*) FROM tasks'),1,'surviving task is untouched');
 }finally{
  if(pool)await pool.end();
  await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
  await admin.end();
 }
});

test('task deletion cleans the originating Auto assistant conversation ledger and session files',{timeout:60000},async()=>{
 const dsn=loadConfig().database.dsn;
 assert.match(new URL(dsn).pathname,/test/i,'requires an isolated test database');
 const schema=`task_delete_conv_${process.pid}_${Date.now()}`,admin=new Pool({connectionString:dsn});let pool:Pool|undefined;
 const dataDir=path.join(os.tmpdir(),`gatyusha-del-${process.pid}-${Date.now()}`);
 await mkdir(dataDir,{recursive:true});
 try{
  await admin.query('CREATE SCHEMA '+schema);
  pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
  await runMigrations(pool);
  const q=(sql:string,args:unknown[]=[])=>pool!.query(sql,args);
  const n=async(sql:string,args:unknown[]=[])=>Number((await q(sql,args)).rows[0].count);
  const chatDir=path.join(dataDir,'pi-sessions','chat-conv-21'),btwDir=path.join(dataDir,'pi-sessions','btw-btw-21-99');
  await mkdir(path.join(chatDir),{recursive:true});
  await mkdir(path.join(btwDir,'.playwright'),{recursive:true});
  await writeFile(path.join(chatDir,'turn.jsonl'),'{"type":"message"}');
  await writeFile(path.join(btwDir,'.playwright','cli.config.json'),'{}');
  const seed=async(name:string,conv:number,withSessionMap=true)=>{
   const task=Number((await q("INSERT INTO tasks(name,goal,status,original_request) VALUES($1,'fixture','timeout',$2::jsonb) RETURNING id",[name,JSON.stringify({kind:'conversation',conversation_id:conv,activity_id:1,text:'create'})])).rows[0].id);
   const cid=`conv-${conv}`;
   await q("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('chat',$1,'message_end','{}'::jsonb),('conversation',$2,'turn_finished','{}'::jsonb)",[cid,String(conv)]);
   await q("INSERT INTO llm_usage(business_kind,business_id,model) VALUES('chat',$1,'fixture')",[cid]);
   await q("INSERT INTO llm_records(business_kind,business_id,model,request_text,response_text) VALUES('chat',$1,'fixture','q','a')",[cid]);
   await q("INSERT INTO skill_usage(skill,agent_key,business_kind,business_id) VALUES('gatyusha-task-intake','auto','chat',$1)",[cid]);
   await q("INSERT INTO tool_usage(tool_key,session_id) VALUES('spawn_task',$1),('spawn_task',$2)",[String(conv),cid]);
   if(withSessionMap)await q("INSERT INTO pi_session_map(pi_session_id,business_kind,business_id,work_dir) VALUES($4,'chat',$1,$2),($5,'btw',$3,$6)",[cid,chatDir,`btw-${conv}-99`,`s-chat-${task}`,`s-btw-${task}`,btwDir]);
   return task;
  };
  const first=await seed('first',21);
  assert.deepEqual((await originConversationDirs(pool,first)).sort(),[btwDir,chatDir].sort());
  const second=await seed('second',21,false);
  // Shared origin conversation: deleting one task must keep the assistant ledger.
  const c1=await pool.connect();
  try{await c1.query('BEGIN');await cleanupTaskRows(c1,first,null,{},[]);await c1.query('COMMIT');}catch(e){await c1.query('ROLLBACK');throw e;}finally{c1.release();}
  assert.equal(await n('SELECT count(*) FROM llm_usage'),2,'shared assistant conversation usage retained');
  assert.equal(await n('SELECT count(*) FROM business_events'),4,'shared assistant conversation events retained');
  assert.equal(await n('SELECT count(*) FROM pi_session_map'),2,'shared session map retained');
  await q('DELETE FROM tasks WHERE id=$1',[first]);
  // Once the last task from this conversation is deleted, all assistant residue is reclaimed.
  const removed=await purgeDeletedTaskFiles(pool,second,{maintenance:{resourceFiles:async()=>[]} as never,workspaceRoot:dataDir,dataDir});
  assert.ok(removed>=2,'originating assistant session files deleted');
  await access(chatDir).then(()=>assert.fail('chat session dir should be removed'),(e:NodeJS.ErrnoException)=>assert.equal(e.code,'ENOENT'));
  await access(btwDir).then(()=>assert.fail('btw session dir should be removed'),(e:NodeJS.ErrnoException)=>assert.equal(e.code,'ENOENT'));
  const c2=await pool.connect();
  try{await c2.query('BEGIN');await cleanupTaskRows(c2,second,null,{},[]);await c2.query('COMMIT');}catch(e){await c2.query('ROLLBACK');throw e;}finally{c2.release();}
  assert.equal(await n('SELECT count(*) FROM llm_usage'),0);
  assert.equal(await n('SELECT count(*) FROM llm_records'),0);
  assert.equal(await n('SELECT count(*) FROM skill_usage'),0);
  assert.equal(await n('SELECT count(*) FROM tool_usage'),0);
  assert.equal(await n('SELECT count(*) FROM business_events'),0);
  assert.equal(await n('SELECT count(*) FROM pi_session_map'),0);
 }finally{
  if(pool)await pool.end();
  await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
  await admin.end();
 }
});
