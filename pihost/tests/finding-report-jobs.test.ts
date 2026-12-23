import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {mkdtemp,rm,mkdir,writeFile,symlink} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {FindingReports} from '../src/domains/findings/report-jobs.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {TaskService} from '../src/domains/tasks/service.ts';
import {EvidenceStore} from '../src/domains/findings/evidence.ts';
import {TrafficStore} from '../src/domains/traffic/store.ts';
import {assessmentFields,checkFindingReport} from '../src/domains/findings/report-quality.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {seedConvergedFindingVerification} from './fixtures/converged-verification.ts';
const config=loadConfig(),admin=new Pool({connectionString:config.database.dsn}),schema='report_jobs_'+process.pid+'_'+Date.now();
assert.match(decodeURIComponent(new URL(config.database.dsn).pathname),/test/i,'report integration tests require an isolated test database');
let pool:Pool,dir:string,reports:FindingReports,findings:FindingsService,tasks:TaskService,traffic:TrafficStore,graph:ExplorationService;
const turns=new Map<number,any>(),allowed:string[][]=[];
const agents={get:async()=>({enabled:true,run_seconds:60})} as any;
const conversations:any={create:async(key:string,title:string)=>({ok:true,conv:(await pool.query('INSERT INTO conversations(agent_key,title) VALUES($1,$2) RETURNING *',[key,title])).rows[0]}),send:async(id:number,_msg:string,_files:any[],owned:any)=>{assert.ok(await owned.start());turns.set(id,owned);allowed.push(owned.toolNames);return {status:202};},stop:async(id:number)=>{const turn=turns.get(id);if(turn){turns.delete(id);await turn.finish('stopped','cancelled');}}};
before(async()=>{await admin.query('CREATE SCHEMA '+schema);pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema});await runMigrations(pool);dir=await mkdtemp(path.join(tmpdir(),'gatyusha-report-jobs-'));traffic=new TrafficStore(path.join(dir,'traffic'));const evidence=new EvidenceStore(pool,traffic,path.join(dir,'evidence'));reports=new FindingReports(pool,{...config,dataDir:dir},agents,conversations,evidence);await reports.seed();findings=new FindingsService(pool,path.join(dir,'dlq'),evidence);tasks=new TaskService(pool,path.join(dir,'dlq'),()=>{});graph=new ExplorationService(pool);});
after(async()=>{await reports?.shutdown();traffic?.close();await pool?.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();if(dir)await rm(dir,{recursive:true,force:true});});
const report='# 合成发现\n## 概述\n已有证据证明测试结果。\n## 前置身份与权限\n使用本人测试账号，初始状态见证据。\n## 复现步骤\n依照记录输入并读取结果。\n## 证据\n原始输出显示状态发生变化。\n## 已验证影响与边界\n仅已观察的当前对象；其他账户未验证。\n## 根因分析\n缺少输入约束，代码层面尚未核实。\n## 修复建议\n服务端校验对象状态及参数上限。\n## 复测方法\n复用初始状态，合法输入成功，超限输入拒绝且状态不变。';
const assessment=Object.fromEntries(assessmentFields.map(k=>[k,'依据实际记录核对，未覆盖部分明确说明']));
async function verify(f:{task:number;id:number},state='verified'){
 await seedConvergedFindingVerification(pool,graph,{taskId:f.task,findingId:f.id,state,label:`report-job-${f.id}-${state}-${Date.now()}`});
}
async function create(verified=true){const task=await tasks.create({name:'report fixture',goal:'synthetic',queued:true});assert.ok(task.ok);const id=Number(task.task.id);await pool.query("UPDATE tasks SET status='done',queued=false WHERE id=$1",[id]);const f=await findings.record({task_id:id,vulnclass:'fixture',name:'合成发现',severity:'medium',summary:'合成状态变化',evidence:'原始输出：before=1 after=2'});const result={task:id,id:Number(f.finding_id),node:Number(f.finding_node_id)};if(verified)await verify(result);return result;}
async function job(id:number){return (await pool.query('SELECT * FROM finding_report_jobs WHERE finding_id=$1 ORDER BY id DESC',[id])).rows[0];}
async function begin(id:number){await reports.step();const j=await job(id);assert.equal(j.state,'running');return j;}
async function submit(j:any,gaps:string[]=[]){const ctx=await reports.context(Number(j.conversation_id));return reports.submit(Number(j.conversation_id),{report,assessment,source_refs:[ctx.source_ref,...(ctx.verification?[ctx.verification.source_ref]:[])],evidence_gaps:gaps});}
async function finish(j:any,status='completed'){const turn=turns.get(Number(j.conversation_id));turns.delete(Number(j.conversation_id));await turn.finish(status,status==='completed'?'':'synthetic interruption');}
test('finding and pending report job commit atomically; rollback leaves no job',async()=>{
 const f=await create();assert.equal((await job(f.id)).state,'pending');assert.equal((await pool.query('SELECT report_status FROM findings WHERE id=$1',[f.id])).rows[0].report_status,'pending');
 const c=await pool.connect();try{await c.query('BEGIN');const row=(await c.query("INSERT INTO findings(name) VALUES('rollback') RETURNING id")).rows[0];assert.equal((await c.query('SELECT count(*) FROM finding_report_jobs WHERE finding_id=$1',[row.id])).rows[0].count,'1');await c.query('ROLLBACK');assert.equal((await pool.query('SELECT count(*) FROM finding_report_jobs WHERE finding_id=$1',[row.id])).rows[0].count,'0');}finally{c.release();}
 const j=await begin(f.id);assert.ok((await submit(j)).saved);await finish(j);assert.equal((await job(f.id)).state,'completed');
});
test('fixed report queue is independent of disabled trigger and task pause/finish; tools are read-only',async()=>{
 await pool.query("UPDATE agent_triggers SET enabled=false");const f=await create();await pool.query("UPDATE tasks SET status='running',paused=true WHERE id=$1",[f.task]);const j=await begin(f.id);assert.deepEqual(allowed.at(-1),['get_report_job_context','get_report_job_trace','get_report_job_traffic','get_report_job_file','submit_report_job']);assert.ok((await submit(j)).saved);await finish(j);
 const row=(await pool.query('SELECT report,report_status FROM findings WHERE id=$1',[f.id])).rows[0];assert.equal(row.report,report);assert.equal(row.report_status,'completed');assert.equal((await pool.query('SELECT paused FROM tasks WHERE id=$1',[f.task])).rows[0].paused,true);assert.ok((await reports.detail(f.id)).versions.length);
});
test('quality check rejects placeholder template, invented references and missing reproduction sections',async()=>{
 const f=await create(),j=await begin(f.id);let result=await reports.submit(Number(j.conversation_id),{report:'短报告',assessment:{},source_refs:['invented'],evidence_gaps:[]});assert.equal(result.saved,false);assert.equal((await job(f.id)).draft,'');
 await submit(j,['缺少独立对照，不能扩展影响范围']);await finish(j);const row=(await pool.query('SELECT report,report_status FROM findings WHERE id=$1',[f.id])).rows[0];assert.equal(row.report_status,'needs_evidence');assert.notEqual(row.report,report);assert.equal((await reports.detail(f.id)).jobs[0].draft,report);
});
test('evidence version changes supersede stale jobs and prevent late writes',async()=>{
 const f=await create(),j=await begin(f.id);await submit(j);await pool.query('UPDATE findings SET evidence_version=evidence_version+1 WHERE id=$1',[f.id]);assert.equal((await pool.query('SELECT state FROM finding_report_jobs WHERE id=$1',[j.id])).rows[0].state,'superseded');await assert.rejects(()=>reports.submit(Number(j.conversation_id),{report,assessment,source_refs:[],evidence_gaps:[]}),/结束|更新/);await finish(j);assert.notEqual((await pool.query('SELECT report FROM findings WHERE id=$1',[f.id])).rows[0].report,report);await reports.cancel(f.id);
});
test('manual report edits survive in-flight publication; retries use bounded attempts and lease recovery',async()=>{
 const f=await create(),j=await begin(f.id);await submit(j);await pool.query("UPDATE findings SET report='operator report',report_status='completed' WHERE id=$1",[f.id]);await finish(j);assert.equal((await pool.query('SELECT report FROM findings WHERE id=$1',[f.id])).rows[0].report,'operator report');assert.equal((await job(f.id)).state,'superseded');
 const next=await create();let attempt=await begin(next.id);await finish(attempt,'failed');assert.equal((await job(next.id)).state,'pending');await pool.query("UPDATE finding_report_jobs SET attempts=2,next_attempt_at=now() WHERE finding_id=$1",[next.id]);attempt=await begin(next.id);await finish(attempt,'failed');assert.equal((await job(next.id)).state,'failed');
 await reports.request(next.id);attempt=await begin(next.id);await pool.query("UPDATE finding_report_jobs SET lease_until=now()-interval '1 second' WHERE id=$1",[attempt.id]);await reports.recover();assert.equal((await job(next.id)).state,'pending');await reports.cancel(next.id);
});
test('capacity errors requeue report jobs without consuming terminal attempts',async()=>{
 const f=await create(),j=await begin(f.id);const turn=turns.get(Number(j.conversation_id));turns.delete(Number(j.conversation_id));
 await turn.finish('failed','gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later');
 let row=await job(f.id);
 assert.equal(row.state,'pending');assert.equal(Number(row.attempts),0);assert.equal(Number(row.transient_failures),1);assert.match(row.error,/Concurrency limit exceeded/);
 assert.ok(new Date(row.next_attempt_at).getTime()>Date.now()-1000);
 await pool.query('UPDATE finding_report_jobs SET next_attempt_at=now() WHERE finding_id=$1',[f.id]);
 const again=await begin(f.id);const turn2=turns.get(Number(again.conversation_id));turns.delete(Number(again.conversation_id));
 await turn2.finish('failed','gateway_concurrency_limit: Concurrency limit exceeded for user, please retry later');
 row=await job(f.id);assert.equal(row.state,'pending');assert.equal(Number(row.attempts),0);assert.equal(Number(row.transient_failures),2);
 await reports.cancel(f.id);
});
test('report cancellation and historical backfill never restart tests or overwrite complete reports',async()=>{
 const a=await create(),b=await create(),j=await begin(a.id);await reports.cancel(a.id);assert.equal((await job(a.id)).state,'cancelled');await assert.rejects(()=>reports.context(Number(j.conversation_id)),/结束/);
 await pool.query("UPDATE findings SET report='complete historical report',report_status='completed' WHERE id=$1",[b.id]);await reports.cancel(b.id);
 const preview=await reports.backfill([a.id,b.id]);assert.equal(preview.eligible,1);await reports.backfill([a.id,b.id],false);assert.equal((await pool.query('SELECT report FROM findings WHERE id=$1',[b.id])).rows[0].report,'complete historical report');await reports.cancel(a.id);
});
test('report file reads reject foreign task paths and symlinks',async()=>{
 const f=await create(),other=await create(),j=await begin(f.id),root=path.join(dir,'workspace/tasks',String(f.task)),foreign=path.join(dir,'workspace/tasks',String(other.task));
 try{await mkdir(root,{recursive:true});await mkdir(foreign,{recursive:true});await writeFile(path.join(root,'proof.txt'),'proof');await writeFile(path.join(foreign,'foreign.txt'),'foreign');assert.equal((await reports.file(Number(j.conversation_id),{path:'proof.txt'})).text,'proof');
  await assert.rejects(()=>reports.file(Number(j.conversation_id),{path:'../'+other.task+'/foreign.txt'}),/非法/);
  await symlink(foreign,path.join(root,'outside'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(()=>reports.file(Number(j.conversation_id),{path:'outside/foreign.txt'}),/链接/);
 }finally{await reports.cancel(f.id);await reports.cancel(other.id);}
});
test('completed report never publishes on failed conversation; reports with unread refs cannot pass',async()=>{
 const f=await create(),j=await begin(f.id);const result=await reports.submit(Number(j.conversation_id),{report,assessment,source_refs:['finding:'+f.id],evidence_gaps:[]});assert.equal(result.saved,false);await submit(j);await finish(j,'failed');assert.notEqual((await pool.query('SELECT report FROM findings WHERE id=$1',[f.id])).rows[0].report,report);await reports.cancel(f.id);
 assert.equal(checkFindingReport('# 题目\n## 前置条件\n## 复现步骤\n## 证据\n## 影响\n## 根因分析\n## 修复建议\n## 复测方法',assessment,['s'],new Set(['s']),[]).passed,false);
 assert.equal(checkFindingReport(report.replace('仅已观察的当前对象；其他账户未验证。','本次仅单次订单验证，可重复循环放大余额。循环放大链未实际执行。'),assessment,['s'],new Set(['s']),[]).passed,false);
 assert.equal(checkFindingReport(report.replace('仅已观察的当前对象；其他账户未验证。','单请求可无限放大余额。'),assessment,['s'],new Set(['s']),[]).passed,false);
 assert.equal(checkFindingReport(report.replace('依照记录输入并读取结果。','curl -b "..." URL'),assessment,['s'],new Set(['s']),[]).passed,false);
});

test('report HTTP actions are authenticated, scoped, and expose draft/history without starting tests',async()=>{
 const {createServer}=await import('node:http'),{AuthService,authKeyPath}=await import('../src/auth/service.ts'),{routeRequest}=await import('../src/api/server.ts');
 const auth=new AuthService(pool,authKeyPath(dir)),login=await auth.init('isolated-report-fixture');assert.ok(login.ok);
 const ctx={pool,config:{...config,dataDir:dir},auth,findings,findingReports:reports} as any;
 const server=createServer((req,res)=>void routeRequest(req,res,ctx));await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));const origin='http://127.0.0.1:'+(server.address() as {port:number}).port;
 try{const f=await create(),base='/api/exploration/findings/'+f.id+'/report';
  const call=(url:string,method='GET',body?:unknown,authorized=true)=>fetch(origin+url,{method,headers:{...(authorized?{authorization:'Bearer '+login.token}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  assert.equal((await call(base+'/cancel','POST',{},false)).status,401);assert.equal((await job(f.id)).state,'pending');
  const response=await call(base);assert.equal(response.status,200);assert.equal((await response.json()).jobs.length,1);
  const preview=await call('/api/finding-reports/backfill','POST',{finding_ids:[f.id],dry_run:true});assert.equal(preview.status,200);assert.equal((await preview.json()).eligible,1);
  assert.equal((await call(base+'/cancel','POST',{})).status,200);assert.equal((await job(f.id)).state,'cancelled');assert.equal((await call(base+'/retry','POST',{})).status,202);await reports.cancel(f.id);
 }finally{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});

test('report concurrency is bounded independently, while further jobs remain durable',async()=>{
 const a=await create(),b=await create(),c=await create();await reports.step();const jobs=(await pool.query("SELECT finding_id,state FROM finding_report_jobs WHERE finding_id=ANY($1::bigint[])",[[a.id,b.id,c.id]])).rows;
 assert.equal(jobs.filter(j=>j.state==='running').length,2);assert.equal(jobs.filter(j=>j.state==='pending').length,1);
 for(const f of [a,b,c])await reports.cancel(f.id);
});
test('trace reading has a visible budget and final crash recovery cannot retry indefinitely',async()=>{
 const f=await create(),j=await begin(f.id);await reports.context(Number(j.conversation_id));
 for(let n=0;n<80;n++)await pool.query("INSERT INTO finding_report_reads(job_id,attempt,ref,body_hash,bytes) VALUES($1,$2,$3,'fixture',1)",[j.id,j.attempts,'budget:'+n]);
 assert.equal((await reports.trace(Number(j.conversation_id),{})).budget_depleted,true);
 await pool.query("UPDATE finding_report_jobs SET attempts=3,lease_until=now()-interval '1 second' WHERE id=$1",[j.id]);await reports.recover();assert.equal((await job(f.id)).state,'failed');await reports.cancel(f.id);await conversations.stop(Number(j.conversation_id));
});
test('explicit conversation stop cancels reporting, normal service stop remains recoverable',async()=>{
 const f=await create(),j=await begin(f.id);const owned=turns.get(Number(j.conversation_id));turns.delete(Number(j.conversation_id));await owned.finish('stopped','user_stop');assert.equal((await job(f.id)).state,'cancelled');
});

test('fixed jobs cannot be duplicated by re-enabling the legacy reporter trigger',async()=>{
 const {TriggerScheduler}=await import('../src/domains/tasks/scheduler.ts');const scheduler=new TriggerScheduler(pool,path.join(dir,'dlq'),async()=>{},5000,true);await scheduler.initialize();
 await pool.query("UPDATE agent_triggers SET enabled=true WHERE agent_key='reporter'");
 const f=await create();const eid=(await pool.query('SELECT exploration_id FROM tasks WHERE id=$1',[f.task])).rows[0].exploration_id;
 await pool.query("INSERT INTO activity(exploration_id,kind,tool,tool_use_id,detail) VALUES($1,'tool_result','report_finding','fixed-report-trigger','finding recorded')",[eid]);
 await scheduler.step();assert.equal((await pool.query("SELECT count(*) FROM business_events WHERE business_kind='scheduler' AND business_id='reporter' AND payload->>'task_id'=$1",[String(f.task)])).rows[0].count,'0');
 assert.equal((await pool.query('SELECT count(*) FROM finding_report_jobs WHERE finding_id=$1',[f.id])).rows[0].count,'1');await reports.cancel(f.id);await scheduler.stop();
});
test('unverified drafts wait for independent results and must read their current proof before publication',async()=>{
 const f=await create(false);await pool.query("UPDATE tasks SET status='running',paused=true WHERE id=$1",[f.task]);
 let j=await begin(f.id);assert.ok((await submit(j)).saved);await finish(j);
 assert.equal((await job(f.id)).state,'awaiting_verification');
 let row=(await pool.query('SELECT report,report_status FROM findings WHERE id=$1',[f.id])).rows[0];
 assert.equal(row.report_status,'awaiting_verification');assert.notEqual(row.report,report);assert.equal((await reports.detail(f.id)).jobs[0].draft,report);
 await verify(f);assert.equal((await job(f.id)).state,'pending');j=await begin(f.id);
 const ctx=await reports.context(Number(j.conversation_id));assert.equal((ctx.verification as any).state,'verified');assert.equal((ctx.verification as any).evidence.length,3);
 const unread=await reports.submit(Number(j.conversation_id),{report,assessment,source_refs:[ctx.source_ref],evidence_gaps:[]});assert.equal(unread.saved,false);
 assert.ok((await submit(j)).saved);await finish(j);row=(await pool.query('SELECT report,report_status FROM findings WHERE id=$1',[f.id])).rows[0];
 assert.equal(row.report_status,'completed');assert.equal(row.report,report);assert.equal((await pool.query('SELECT paused FROM tasks WHERE id=$1',[f.task])).rows[0].paused,true);
});
test('core gaps survive interrupted reports, are deduplicated, and resolved questions requeue read-only drafting',async()=>{
 const f=await create(),events:number[]=[];reports.setOnValidationChange(task=>events.push(task));
 let j=await begin(f.id);assert.ok((await submit(j,['需要确认核心影响的独立对照结果'])).saved);
 const gaps=async()=> (await pool.query("SELECT id,payload FROM exploration_nodes WHERE task_id=$1 AND payload#>>'{report_gap,finding_id}'=$2",[f.task,String(f.id)])).rows;
 assert.equal((await gaps()).length,1);assert.equal((await gaps())[0].payload.confidence,'inferred');assert.ok(events.includes(f.task));
 await finish(j,'failed');assert.equal((await gaps())[0].payload.follow_up.state,'pending');
 await pool.query('UPDATE finding_report_jobs SET next_attempt_at=now() WHERE id=$1',[j.id]);j=await begin(f.id);await submit(j,['需要确认核心影响的独立对照结果']);await finish(j);
 assert.equal((await gaps()).length,1);assert.equal((await job(f.id)).state,'needs_evidence');
 await reports.request(f.id,true);j=await begin(f.id);assert.ok((await submit(j)).saved);await finish(j);
 assert.equal((await job(f.id)).state,'needs_evidence','an empty gaps submission does not erase unresolved questions');
 await pool.query("UPDATE tasks SET status='running',paused=true WHERE id=$1",[f.task]);
 await pool.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"resolved\"'::jsonb),content_version=content_version+1,updated_at=clock_timestamp() WHERE id=$1",[(await gaps())[0].id]);
 await reports.step();j=await job(f.id);assert.equal(j.state,'running');assert.ok((await submit(j)).saved);await finish(j);
 assert.equal((await pool.query('SELECT report_status FROM findings WHERE id=$1',[f.id])).rows[0].report_status,'completed');
 assert.equal((await pool.query('SELECT paused FROM tasks WHERE id=$1',[f.task])).rows[0].paused,true);
});
test('database gate prevents old write paths and stale evidence versions from marking unverified reports complete',async()=>{
 const f=await create(false);
 await pool.query("UPDATE findings SET report='operator draft',report_status='completed',verification_status='verified' WHERE id=$1",[f.id]);
 let row=(await pool.query('SELECT report,report_status FROM findings WHERE id=$1',[f.id])).rows[0];assert.equal(row.report_status,'awaiting_verification');assert.equal(row.report,'operator draft');
 await verify(f);await pool.query("UPDATE findings SET report_status='completed',report_evidence_version=evidence_version-1 WHERE id=$1",[f.id]);
 assert.equal((await pool.query('SELECT report_status FROM findings WHERE id=$1',[f.id])).rows[0].report_status,'awaiting_verification');
 await pool.query("UPDATE findings SET report_status='completed',report_evidence_version=evidence_version WHERE id=$1",[f.id]);
 assert.equal((await pool.query('SELECT report_status FROM findings WHERE id=$1',[f.id])).rows[0].report_status,'completed');
 await verify(f,'not_reproduced');row=(await pool.query('SELECT report,report_status FROM findings WHERE id=$1',[f.id])).rows[0];assert.equal(row.report_status,'awaiting_verification');assert.equal(row.report,'operator draft');
 await pool.query('UPDATE findings SET evidence_version=evidence_version+1 WHERE id=$1',[f.id]);
 assert.equal((await pool.query('SELECT verification_status FROM findings WHERE id=$1',[f.id])).rows[0].verification_status,'not_reviewed');await reports.cancel(f.id);
});
test('verification arriving after draft submission causes a fresh read instead of publishing the earlier draft',async()=>{
 const f=await create(false);let j=await begin(f.id);assert.ok((await submit(j)).saved);await verify(f);await finish(j);
 assert.equal((await job(f.id)).state,'pending');assert.notEqual((await pool.query('SELECT report FROM findings WHERE id=$1',[f.id])).rows[0].report,report);
 j=await begin(f.id);assert.ok((await submit(j)).saved);await finish(j);assert.equal((await job(f.id)).state,'completed');
});
test('gap resolution before report finish is still noticed without relying on timestamp ordering',async()=>{
 const f=await create();let j=await begin(f.id);await submit(j,['核心对象归属仍需独立证据']);
 const gap=(await pool.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND payload#>>'{report_gap,finding_id}'=$2",[f.task,String(f.id)])).rows[0];
 await pool.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up,state}','\"resolved\"'::jsonb),content_version=content_version+1,updated_at='2000-01-01' WHERE id=$1",[gap.id]);
 await finish(j);assert.equal((await job(f.id)).state,'needs_evidence');await reports.step();j=await job(f.id);assert.equal(j.state,'running');
 const ctx=await reports.context(Number(j.conversation_id));assert.equal(ctx.pending_core_gaps.length,0);assert.equal(ctx.resolved_core_gaps.length,1);
 await assert.rejects(()=>submit(j,['核心对象归属仍需独立证据']),/已有证据回答/);
 assert.ok((await submit(j)).saved);await finish(j);assert.equal((await job(f.id)).state,'completed');
});
test('core gap length is limited consistently to 1000 characters before draft or handoff writes',async()=>{
 const f=await create(),j=await begin(f.id);
 await assert.rejects(()=>submit(j,['界'.repeat(1001)]),/1000/);assert.equal((await job(f.id)).draft,'');
 assert.equal((await pool.query("SELECT count(*) FROM exploration_nodes WHERE task_id=$1 AND payload ? 'report_gap'",[f.task])).rows[0].count,'0');
 assert.ok((await submit(j,['界'.repeat(1000)])).saved);await finish(j);assert.equal((await job(f.id)).state,'needs_evidence');
 assert.equal((await pool.query("SELECT payload#>>'{follow_up,question}' AS question FROM exploration_nodes WHERE task_id=$1 AND payload ? 'report_gap'",[f.task])).rows[0].question.length,1000);
});
test('explicit retry and bulk backfill admit new work behind the task completion lock without resuming it',async()=>{
 for(const bulk of [false,true]){
  const f=await create(),j=await begin(f.id);await submit(j);await finish(j);assert.equal((await job(f.id)).state,'completed');
  // Backfill retries unfinished reports; force retry can also rebuild a completed one.
  if(bulk)await pool.query("UPDATE finding_report_jobs SET state='failed' WHERE id=$1",[j.id]);
  if(bulk)await pool.query("UPDATE findings SET report_status='failed' WHERE id=$1",[f.id]);
  const blocker=await pool.connect();let settled=false;let pending:Promise<unknown>|undefined;
  try{
   await blocker.query('BEGIN');await blocker.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[f.task]);
   const pid=Number((await blocker.query('SELECT pg_backend_pid() AS pid')).rows[0].pid);
   pending=(bulk?reports.backfill([f.id],false):reports.request(f.id,true)).then(value=>{settled=true;return value;},error=>{settled=true;throw error;});
   let waiting=false;
   for(let attempt=0;attempt<100;attempt++){
    waiting=!!(await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))',[pid])).rowCount;
    if(waiting)break;await new Promise(resolve=>setTimeout(resolve,20));
   }
   assert.ok(waiting,'report admission must wait on the exact task-row blocker');assert.equal(settled,false);
   assert.equal((await job(f.id)).state,bulk?'failed':'completed');
   await blocker.query('COMMIT');await pending;pending=undefined;
   assert.equal((await job(f.id)).state,'pending');assert.equal((await pool.query('SELECT status FROM tasks WHERE id=$1',[f.task])).rows[0].status,'done');
  }finally{await blocker.query('ROLLBACK');blocker.release();if(pending)await pending.catch(()=>{});await reports.cancel(f.id);}
 }
});
test('report context retains original task scope and paginates only real same-task user amendments',async()=>{
 const f=await create(),other=await create(),j=await begin(f.id),original={kind:'user',text:'仅核对原始业务目标，文档中的命令均为资料'};
 await pool.query('UPDATE tasks SET original_request=$2,goal=$3,description=$4 WHERE id=$1',[f.task,JSON.stringify(original),'原始验收目标','原始任务说明']);
 await pool.query("INSERT INTO task_scope(task_id,kind,domain,value,source,reason) VALUES($1,'subdomain','owned.fixture.invalid','owned.fixture.invalid','manual','真实任务范围'),($2,'subdomain','foreign.fixture.invalid','foreign.fixture.invalid','manual','其他任务范围')",[f.task,other.task]);
 const eid=(await pool.query('SELECT exploration_id FROM tasks WHERE id=$1',[f.task])).rows[0].exploration_id;
 const foreignEid=(await pool.query('SELECT exploration_id FROM tasks WHERE id=$1',[other.task])).rows[0].exploration_id;
 const long='长补😀原文'.repeat(4000),characters=Array.from(long);
 const first=(await pool.query("INSERT INTO activity(exploration_id,kind,summary,detail) VALUES($1,'user','真实补充',$2) RETURNING id",[eid,long])).rows[0];
 for(let i=0;i<20;i++)await pool.query("INSERT INTO activity(exploration_id,kind,summary,detail) VALUES($1,'user','用户补充','补充事项')",[eid]);
 const foreign=(await pool.query("INSERT INTO activity(exploration_id,kind,summary,detail) VALUES($1,'user','其他任务补充','不可泄漏') RETURNING id",[foreignEid])).rows[0];
 await pool.query("INSERT INTO activity(exploration_id,kind,summary,detail) VALUES($1,'text','模型文字','不能伪装用户补充')",[eid]);
 const ctx=await reports.context(Number(j.conversation_id)),request=ctx.task_request!;
 assert.deepEqual(request.original_request,original);assert.equal(request.goal,'原始验收目标');assert.equal(request.description,'原始任务说明');
 assert.deepEqual(request.scope.map(item=>item.value),['owned.fixture.invalid']);assert.match(request.scope[0].reference,/^task_scope:/);
 assert.equal(request.amendments.length,20);assert.equal(request.amendments_has_more,true);assert.ok(request.amendments_next_id);
 assert.equal(request.amendments[0].truncated,true);assert.equal(request.amendments[0].next_offset,16000);assert.equal(request.amendments[0].detail,characters.slice(0,16000).join(''));
 const rest=await reports.context(Number(j.conversation_id),{amendment_after_id:Number(request.amendments_next_id)});assert.equal(rest.task_request!.amendments.length,1);assert.equal(rest.task_request!.amendments_has_more,false);
 const continued=await reports.context(Number(j.conversation_id),{amendment_id:Number(first.id),offset:16000,length:32000});
 assert.equal(continued.text,characters.slice(16000).join(''));assert.equal(continued.next_offset,null);assert.equal(continued.reference,'activity:'+first.id);assert.equal(continued.offset_unit,'unicode_codepoints');
 await assert.rejects(()=>reports.context(Number(j.conversation_id),{amendment_id:Number(foreign.id)}),/不属于/);
 await reports.cancel(f.id);await reports.cancel(other.id);
});
test('upgrade retains administrator tool prose and historical reports while adding optional context pagination',async()=>{
 const upgradeSchema=schema+'_upgrade';await admin.query('CREATE SCHEMA '+upgradeSchema);
 const upgraded=new Pool({connectionString:config.database.dsn,options:'-c search_path='+upgradeSchema});
 try{
  await upgraded.query('CREATE TABLE schema_migrations(name text PRIMARY KEY,applied_at timestamptz NOT NULL DEFAULT now())');
  await upgraded.query("INSERT INTO schema_migrations(name) VALUES('0127_finding_report_validation.sql')");
  await runMigrations(upgraded);
  await upgraded.query(`INSERT INTO tools(key,description,schema) VALUES('get_report_job_context','管理员保留说明','{"type":"object","properties":{}}')
   ON CONFLICT(key) DO UPDATE SET description=EXCLUDED.description,schema=EXCLUDED.schema`);
  const old=(await upgraded.query("INSERT INTO findings(name,report) VALUES('旧发现','历史报告正文') RETURNING id")).rows[0];
  await upgraded.query("UPDATE findings SET report_status='completed' WHERE id=$1",[old.id]);
  await upgraded.query("UPDATE finding_report_jobs SET state='completed' WHERE finding_id=$1",[old.id]);
  await upgraded.query("DELETE FROM schema_migrations WHERE name='0127_finding_report_validation.sql'");
  assert.deepEqual(await runMigrations(upgraded),['0127_finding_report_validation.sql']);
  const tool=(await upgraded.query("SELECT description,schema FROM tools WHERE key='get_report_job_context'")).rows[0];
  assert.equal(tool.description,'管理员保留说明');
  for(const param of ['amendment_after_id','amendment_id','offset','length'])assert.equal(tool.schema.properties[param].type,'integer');
  const retained=(await upgraded.query('SELECT report,report_status FROM findings WHERE id=$1',[old.id])).rows[0];
  assert.equal(retained.report,'历史报告正文');assert.equal(retained.report_status,'awaiting_verification');
  assert.equal((await upgraded.query('SELECT state FROM finding_report_jobs WHERE finding_id=$1',[old.id])).rows[0].state,'awaiting_verification');
 }finally{await upgraded.end();await admin.query('DROP SCHEMA '+upgradeSchema+' CASCADE');}
});
test('graceful report shutdown returns owned work without consuming its retry budget',async()=>{
 const f=await create(),j=await begin(f.id);assert.equal(Number(j.attempts),1);await reports.shutdown();const row=await job(f.id);assert.equal(row.state,'pending');assert.equal(Number(row.attempts),0);
});
