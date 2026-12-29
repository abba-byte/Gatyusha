import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {routeStudio} from '../src/api/studio.ts';
import {claimNextIntent} from '../src/domains/tasks/host.ts';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {StudioService,studioIdentity} from '../src/domains/studio/service.ts';
import {strategicDefaults} from '../src/domains/strategic/settings.ts';
import {observeStudioSession,studioLiveActors,type StudioLiveActor} from '../src/domains/studio/runtime.ts';

test('studio identities preserve worker slot across intents and isolate owners',()=>{
 assert.equal(studioIdentity(7,'work#2'),studioIdentity(7,'worker-task7-2'));
 assert.notEqual(studioIdentity(7,'work#2'),studioIdentity(8,'work#2'));
 const release=observeStudioSession(()=>({taskId:7,worker:'work#2',kind:'worker',businessId:'fixture',sessionId:'fixture',streaming:true,startedAt:new Date().toISOString()}));
 assert.equal(studioLiveActors([8]).length,0);assert.equal(studioLiveActors([7]).length,1);release();release();assert.equal(studioLiveActors([7]).length,0);
});

test('task scene is a read-only projection of owned sessions, durable evidence and actual handoffs',async()=>{
 const config=loadConfig(),schema='studio_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:config.database.dsn});
 await admin.query('CREATE SCHEMA '+schema);const pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema}),release:(()=>void)[]=[];
 try{
  await runMigrations(pool);
  const tasks=new TaskService(pool,'/tmp/studio-test-dlq',()=>{}),graph=new ExplorationService(pool);
  const a=await tasks.create({name:'scene A',goal:'scene A goal',queued:true}),b=await tasks.create({name:'scene B',goal:'scene B goal',queued:true});
  assert.ok(a.ok&&b.ok);const aid=Number(a.task.id),bid=Number(b.task.id);
  const first=await graph.addIntent(aid,{summary:'分析订单接口'}),second=await graph.addIntent(aid,{summary:'核对签名条件'});
  await graph.ensure(bid);
  const put=async(task:number,worker:string,node:number|null,summary:string)=>{
   await pool.query("INSERT INTO activity(exploration_id,node_id,worker,kind,summary) SELECT exploration_id,$2,$3,'text',$4 FROM tasks WHERE id=$1",[task,node,worker,summary]);
  };
  await put(aid,'work#1',first,'A-only evidence');await put(bid,'work#1',null,'B-only evidence');
  const historical=await new StudioService(pool).read(aid);assert.ok(historical);assert.equal(historical.actors.length,3);assert.equal(historical.stats.working,0,'old activity never implies a live employee');
  const facts=await graph.recordFact(aid,{summary:'订单接口已核对',evidence:'owned actual fixture response',intent_id:first},'work#1',first);
  const follow=await graph.addIntent(aid,{summary:'验证订单归属',parent_ids:[facts]});
  const live:StudioLiveActor[]=[
   {taskId:aid,worker:'work#1',kind:'worker',businessId:'owner-A-one',sessionId:'A-one',nodeId:first,streaming:true,startedAt:new Date().toISOString()},
   {taskId:aid,worker:'work#2',kind:'worker',businessId:'owner-A-two',sessionId:'A-two',nodeId:follow,streaming:true,startedAt:new Date().toISOString()},
   {taskId:bid,worker:'work#1',kind:'worker',businessId:'owner-B',sessionId:'B-one',streaming:true,startedAt:new Date().toISOString()},
  ];
  for(const actor of live)release.push(observeStudioSession(()=>actor));
  await pool.query("UPDATE tasks SET status='running',queued=false WHERE id=ANY($1::bigint[])",[[aid,bid]]);
  const counts=async()=>({events:(await pool.query('SELECT count(*)::int n FROM business_events')).rows[0].n,nodes:(await pool.query('SELECT count(*)::int n FROM exploration_nodes')).rows[0].n});
  const before=await counts(),scene=await new StudioService(pool).read(aid);assert.ok(scene);
  assert.equal(scene.stats.working,2);assert.equal(scene.actors.length,4);assert.ok(scene.actors.every(a=>a.owner_task_id===aid));
  assert.ok(!JSON.stringify(scene).includes('B-only'));assert.equal(scene.handoffs.length,1);
  assert.equal(scene.handoffs[0].source_actor,studioIdentity(aid,'work#1'));assert.equal(scene.handoffs[0].target_actor,studioIdentity(aid,'work#2'));
  assert.equal(scene.actors.some(a=>a.role==='报告研究员'),false,'never invent report agents');
  assert.deepEqual(await counts(),before,'opening a scene does not write execution or task records');
  const stable=scene.actors.find(a=>a.source_worker==='work#1')!.id;
  live[0].sessionId='A-one-resumed';live[0].nodeId=second;
  const resumed=await new StudioService(pool).read(aid);assert.equal(resumed!.actors.find(a=>a.source_worker==='work#1')!.id,stable);
  await pool.query('UPDATE tasks SET paused=true WHERE id=$1',[aid]);
  assert.equal((await new StudioService(pool).read(aid))!.stats.working,0);
  for(const employee of ['business_logic','counter_planner']){
   const offConsult=observeStudioSession(()=>({taskId:aid,worker:employee,kind:'mainagent',businessId:'task-'+aid+'-'+employee+'-main',sessionId:employee+'-consult',streaming:true,startedAt:new Date().toISOString()}));
   try{assert.equal((await new StudioService(pool).read(aid))!.actors.find(a=>a.source_worker===employee)!.state,'working','暂停任务中的岗位咨询应显示真实回复状态');}finally{offConsult();}
  }
  await pool.query("UPDATE tasks SET paused=false WHERE id=$1",[aid]);
  await pool.query("INSERT INTO task_planning_roles(task_id,role,state,last_error) VALUES($1,'business_logic','degraded','Error: 专项规划本轮时间已用完') ON CONFLICT(task_id,role) DO UPDATE SET state='degraded',last_error=EXCLUDED.last_error",[aid]);
  const degraded=(await new StudioService(pool).read(aid))!.actors.find(a=>a.source_worker==='business_logic')!;
  assert.equal(degraded.state,'stopped','降级的专项岗位不能显示为待命');
  assert.match(degraded.current_work,/^执行异常：专项规划本轮时间已用完$/);
  await pool.query("UPDATE task_planning_roles SET rounds=24 WHERE task_id=$1 AND role='business_logic'",[aid]);
  const exhausted=(await new StudioService(pool).read(aid))!.actors.find(a=>a.source_worker==='business_logic')!;
  assert.equal(exhausted.state,'stopped');
  assert.equal(exhausted.current_work,'专项研判轮次已用完（24/24）');
  const offConfig={...strategicDefaults,enabled:false};
  await pool.query("INSERT INTO strategic_settings(id,config) VALUES(true,$1::jsonb) ON CONFLICT(id) DO UPDATE SET config=EXCLUDED.config",[JSON.stringify(offConfig)]);
  const offSpecialist=(await new StudioService(pool).read(aid))!.actors.find(a=>a.source_worker==='business_logic')!;
  assert.equal(offSpecialist.state,'paused','专项研判停用时不应显示执行异常');
  assert.equal(offSpecialist.current_work,'专项研判已停用');
  await pool.query("UPDATE strategic_settings SET config=$1::jsonb WHERE id=true",[JSON.stringify(strategicDefaults)]);
  await pool.query("UPDATE tasks SET status='done' WHERE id=$1",[aid]);
  assert.ok((await new StudioService(pool).read(aid))!.actors.every(a=>a.state==='done'));
  assert.equal((await new StudioService(pool).read(bid))!.stats.working,1);
  assert.equal(await new StudioService(pool).read(99999999),null);
  const report:StudioLiveActor={taskId:bid,worker:'reporter',kind:'reporter',businessId:'B-report',sessionId:'B-report',streaming:true,startedAt:new Date().toISOString()};
  const off=observeStudioSession(()=>report);release.push(off);
  assert.ok((await new StudioService(pool).read(bid))!.actors.some(a=>a.role==='报告研究员'&&a.live));
  off();assert.equal((await new StudioService(pool).read(bid))!.actors.some(a=>a.role==='报告研究员'),false);
  release[0]();assert.equal((await new StudioService(pool).read(aid))!.stats.working,0);
  const child=await tasks.create({name:'attached model',goal:'fixture',queued:true});assert.ok(child.ok);const cid=Number(child.task.id);
  await pool.query("UPDATE tasks SET kind='modeling',status='running',queued=false WHERE id=$1",[cid]);
  const system=(await pool.query("INSERT INTO business_systems(name,target) VALUES('studio fixture','http://studio.fixture') RETURNING id")).rows[0].id;
  await pool.query("INSERT INTO task_business_models(task_id,system_id,modeling_task_id) VALUES($1,$2,$3)",[bid,system,cid]);
  const offModel=observeStudioSession(()=>({taskId:cid,worker:'modeler',kind:'worker',businessId:'model',sessionId:'model',streaming:true,startedAt:new Date().toISOString()}));release.push(offModel);
  const withModel=await new StudioService(pool).read(bid);
  assert.ok(withModel!.actors.some(a=>a.role==='业务建模研究员'&&a.owner_task_id===cid));
  assert.ok(!(await new StudioService(pool).read(aid))!.actors.some(a=>a.owner_task_id===cid));
  assert.equal(await new StudioService(pool).read(cid),null,'modeling cannot become a separate task room');
  const planner:StudioLiveActor={taskId:bid,worker:'planner',kind:'planner',businessId:'task-'+bid+'-goals',sessionId:'B-plan',streaming:true,startedAt:new Date().toISOString()};
  release.push(observeStudioSession(()=>planner));
  const authored=await graph.addIntent(bid,{summary:'Planner 新方向',priority:20},{author:'planner'});
  const normal=await graph.addIntent(bid,{summary:'未声明来源的方向',priority:19});
  const main=await graph.addIntent(bid,{summary:'主 Agent 增补',priority:18},{author:'mainagent'});
  const pending=await new StudioService(pool).read(bid);
  assert.deepEqual(pending!.board.map(item=>item.intent_id),[String(authored)]);
  assert.equal(pending!.briefings.length,0);
  assert.ok(pending!.actors.some(a=>a.source_worker==='planner'&&a.phase==='拆解任务目标'));
  for(const [id,worker] of [[authored,'worker-task'+bid+'-1'],[normal,'worker-task'+bid+'-2'],[main,'worker-task'+bid+'-3']] as const){
   assert.equal((await claimNextIntent(pool,bid,worker)).intentId,id);
  }
  const claimed=await new StudioService(pool).read(bid);
  assert.equal(claimed!.board.length,0);
  assert.deepEqual(claimed!.briefings.map(row=>[row.intent_id,row.source_actor,row.target_actor]),
   [[String(authored),studioIdentity(bid,'planner'),studioIdentity(bid,'work#1')]]);
  planner.businessId='task-'+bid+'-final';
  const finishing=await new StudioService(pool).read(bid);
  assert.ok(finishing!.actors.some(a=>a.source_worker==='planner'&&a.phase==='整理报告与证据'));
  assert.equal(finishing!.actors.filter(a=>a.source_worker==='planner').length,1);
  assert.ok(!(await new StudioService(pool).read(aid))!.briefings.length);
  let response:any;
  const send=(_res:unknown,status:number,body:unknown)=>{response={status,body};};
  const ctx={pool} as any,res={} as any;
  await routeStudio({method:'GET'} as any,res,new URL('http://fixture/api/tasks/'+bid+'/studio'),ctx,send);
  assert.equal(response.status,200);assert.equal(response.body.task.id,String(bid));
  await routeStudio({method:'POST'} as any,res,new URL('http://fixture/api/tasks/'+bid+'/studio'),ctx,send);assert.equal(response.status,405);
  await routeStudio({method:'GET'} as any,res,new URL('http://fixture/api/tasks/999999999999999999/studio'),ctx,send);assert.equal(response.status,400);
  await routeStudio({method:'GET'} as any,res,new URL('http://fixture/api/tasks/'+cid+'/studio'),ctx,send);assert.equal(response.status,404);

 }finally{
  for(const off of release)off();await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();
 }
});
