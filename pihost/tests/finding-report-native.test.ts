import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {mkdtemp,mkdir,rm} from 'node:fs/promises';
import path from 'node:path';import {tmpdir} from 'node:os';
import {loadConfig} from '../src/config.ts';import {runMigrations} from '../src/db/migrate.ts';
import {AgentsService} from '../src/domains/agents/service.ts';import {ConversationsService} from '../src/domains/conversations/service.ts';
import {LlmService} from '../src/domains/llm/service.ts';import {FindingReports} from '../src/domains/findings/report-jobs.ts';
import {FindingsService} from '../src/domains/findings/service.ts';import {TaskService} from '../src/domains/tasks/service.ts';
import {EvidenceStore} from '../src/domains/findings/evidence.ts';import {TrafficStore} from '../src/domains/traffic/store.ts';
import {assembleTools} from '../src/domains/tools/assembly.ts';import {resetPiRuntime} from '../src/pi/session-host.ts';
import {assessmentFields} from '../src/domains/findings/report-quality.ts';import {startMockAnthropic} from './fixtures/mock-anthropic.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {seedConvergedFindingVerification} from './fixtures/converged-verification.ts';
for(const freescope of [false,true])test('actual Pi report loop preserves source mode '+freescope+', publishes durably, and never starts test work',async()=>{
 const base=loadConfig();assert.match(new URL(base.database.dsn).pathname,/test/i);
 const admin=new Pool({connectionString:base.database.dsn}),schema='report_native_'+process.pid;await admin.query('CREATE SCHEMA '+schema);
 const pool=new Pool({connectionString:base.database.dsn,options:'-c search_path='+schema}),dir=await mkdtemp(path.join(tmpdir(),'gatyusha-report-native-'));
 let conversations:ConversationsService|undefined,reports:FindingReports|undefined,traffic:TrafficStore|undefined,mock:Awaited<ReturnType<typeof startMockAnthropic>>|undefined;
 try{
  await runMigrations(pool);const config={...base,context:{mode:freescope?'shadow' as const:'active' as const},dataDir:dir,pi:{...base.pi,modelsPath:path.join(dir,'models.json'),agentDir:path.join(dir,'agent')}};await mkdir(config.pi.agentDir);
  const dlq=path.join(dir,'dlq'),agents=new AgentsService(pool,dlq);
  const text='# 合成状态校验\n## 前置身份与权限\n本人测试身份，初始余额 10。\n## 复现步骤\n使用已记录请求提交，再读取余额。\n## 证据\n记录前后余额 10→20。\n## 已验证影响与边界\n仅限当前对象，其他账户未验证。\n## 根因分析\n服务端缺少金额上限约束，代码未审计。\n## 修复建议\n服务端从订单计算金额并验证上限。\n## 复测方法\n重置状态，合法金额成功，超限金额拒绝且余额不变。';
 let findingId=0,verificationRef='';mock=await startMockAnthropic(0,{tool:body=>{
   assert.equal(JSON.stringify(body.system).includes('Freescope 任务模式'),freescope);const tools=(body.tools??[]) as any[],names=tools.map(t=>t.name);
   assert.deepEqual(names.sort(),['get_report_job_context','get_report_job_trace','get_report_job_traffic','get_report_job_file','submit_report_job','read_context','read_context_batch','search_context','read_context_checkpoint','save_context_checkpoint'].sort());
   for(const forbidden of ['Bash','http_request','spawn_task','context_catalogue','read_context_fact','list_facts','node_detail','read_nodes'])assert.ok(!names.includes(forbidden),'report must not gain execution or task-wide fact access: '+forbidden);
   for(const tool of tools.filter(t=>['read_context','read_context_batch','search_context','read_context_checkpoint','save_context_checkpoint'].includes(t.name)))
    for(const selector of ['task_id','taskId','role','sessionId','conversationId'])assert.ok(!(selector in(tool.input_schema?.properties??{})),'owned context helper cannot select another source');
   assert.equal(JSON.stringify(body.messages).includes("existing_role_owned_inputs"),!freescope,"shadow compares locally without sending the candidate");
   const calls=(body.messages as any[]).flatMap(m=>m.content??[]).filter(c=>c.type==='tool_use').map(c=>c.name);
   if(!calls.includes('get_report_job_context'))return {name:'get_report_job_context',input:{}};
   if(!calls.includes('search_context'))return {name:'search_context',input:{q:'REPORT_TASK_WIDE_ONLY_SENTINEL'}};
   const blocks=(body.messages as any[]).flatMap(m=>m.content??[]),search=blocks.find(c=>c.type==='tool_use'&&c.name==='search_context');
   const reply=blocks.find(c=>c.type==='tool_result'&&c.tool_use_id===search.id);assert.ok(reply&&!reply.is_error);
   const indexed=JSON.parse(typeof reply.content==='string'?reply.content:reply.content.filter((c:any)=>c.type==='text').map((c:any)=>c.text).join(''));
   assert.equal(indexed.coverage,'already_indexed_authorized_session_documents');assert.deepEqual(indexed.items,[],'owned report index must not search unrelated task facts');
   if(!calls.includes('submit_report_job'))return {name:'submit_report_job',input:{report:text,assessment:Object.fromEntries(assessmentFields.map(k=>[k,'依据合成原始记录核对，未知范围明确说明'])),source_refs:['finding:'+findingId,...(verificationRef?[verificationRef]:[])],evidence_gaps:[]}};
  }});
  const port=(mock.server.address() as {port:number}).port,llm=new LlmService(pool,dlq,config.pi.modelsPath),profile=await llm.createProfile({name:'report native fixture',model:'mock-1',format:'anthropic',base_url:'http://127.0.0.1:'+port,api_key:'fixture'});assert.ok(profile.ok);await llm.activate(Number(profile.profile!.id));const runtime=await llm.compileToPiRuntime();assert.ok(!('error'in runtime));config.pi.provider=runtime.provider;config.pi.modelId=runtime.modelId;resetPiRuntime();
  conversations=new ConversationsService(pool,config,agents,dlq,async(key,ctx)=>{const keys=(await pool.query("SELECT key FROM tools WHERE enabled AND agents @> $1::jsonb",[JSON.stringify([key])])).rows.map(t=>t.key);const tools=await assembleTools(pool,keys,ctx,{});for(const name of ['Bash','http_request','spawn_task'])tools.push({name,label:name,description:'must never be exposed',parameters:{type:'object',properties:{}} as any,execute:async()=>{throw new Error('unsafe tool exposed');}});return tools;});
  traffic=new TrafficStore(path.join(dir,'traffic'));const evidence=new EvidenceStore(pool,traffic,path.join(dir,'evidence'));reports=new FindingReports(pool,config,agents,conversations,evidence);await reports.seed();
  const tasks=new TaskService(pool,dlq,()=>{throw new Error('test task must never launch');}),task=await tasks.create({name:'report loop fixture',goal:'synthetic',queued:true,freescope});assert.ok(task.ok);const taskId=Number(task.task.id);await pool.query("UPDATE tasks SET status='done',queued=false WHERE id=$1",[taskId]);
  await pool.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload) SELECT id,exploration_id,'fact','confirmed',$2::jsonb FROM tasks WHERE id=$1",[taskId,JSON.stringify({summary:'REPORT_TASK_WIDE_ONLY_SENTINEL',evidence:'Unrelated task fact, never granted to a report-owned session'})]);
  const findings=new FindingsService(pool,dlq,evidence),f=await findings.record({task_id:taskId,name:'合成状态校验',vulnclass:'fixture',severity:'medium',summary:'合成前后状态',evidence:'原始合成记录：余额 10→20'});findingId=Number(f.finding_id);
  await reports.step();let deadline=Date.now()+25000,row:any;
  do{await new Promise(r=>setTimeout(r,100));row=(await pool.query('SELECT report_status,report FROM findings WHERE id=$1',[findingId])).rows[0];}while(row.report_status!=='awaiting_verification'&&Date.now()<deadline);
  assert.equal(row.report_status,'awaiting_verification');assert.notEqual(row.report,text);
  const saved=(await pool.query('SELECT draft,state FROM finding_report_jobs WHERE finding_id=$1',[findingId])).rows[0];
  assert.equal(saved.draft,text);assert.equal(saved.state,'awaiting_verification');
  // Controlled host verification fixture: three receipts and facts from one review attempt.
  const verification=await seedConvergedFindingVerification(pool,new ExplorationService(pool),{taskId,findingId,label:'report-native-'+freescope+'-'+Date.now()});
  verificationRef=`verification:${verification.id}:verified:0`;
  await reports.step();deadline=Date.now()+25000;
  do{await new Promise(r=>setTimeout(r,100));row=(await pool.query('SELECT report_status,report FROM findings WHERE id=$1',[findingId])).rows[0];}while(row.report_status!=='completed'&&Date.now()<deadline);
  assert.equal(row.report_status,'completed',JSON.stringify((await pool.query('SELECT state,error FROM finding_report_jobs')).rows));assert.equal(row.report,text);assert.ok(mock.state.calls.length>=3);
  assert.equal((await pool.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0].status,'done');assert.equal((await pool.query('SELECT count(*) FROM tasks')).rows[0].count,'1');
 }finally{await reports?.shutdown();await conversations?.shutdown();traffic?.close();if(mock){mock.server.closeAllConnections();await new Promise<void>(r=>mock!.server.close(()=>r()));}resetPiRuntime();await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();await rm(dir,{recursive:true,force:true});}
});
