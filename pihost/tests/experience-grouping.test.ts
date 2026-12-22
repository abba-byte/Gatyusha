import assert from 'node:assert/strict';
import {test,after,beforeEach} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {ExplorationService} from '../src/domains/exploration/service.ts';
import {FindingsService} from '../src/domains/findings/service.ts';
import {AdaptiveOrchestration} from '../src/domains/tasks/adaptive.ts';
import {ExperienceService} from '../src/domains/tasks/experience.ts';
import {recordExecutionReceipt} from './fixtures/converged-verification.ts';

const config=loadConfig();
assert.match(new URL(config.database.dsn).pathname,/test/i,'experience grouping requires an isolated test database');
const schema='experience_grouping_'+process.pid+'_'+Date.now();
const admin=new Pool({connectionString:config.database.dsn});
await admin.query('CREATE SCHEMA '+schema);
const pool=new Pool({connectionString:config.database.dsn,options:'-c search_path='+schema});
await runMigrations(pool);
const graph=new ExplorationService(pool),adaptive=new AdaptiveOrchestration(pool),service=new ExperienceService(pool);
await service.seed();
after(async()=>{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();});
beforeEach(async()=>{
 await pool.query('DELETE FROM experience_entries');await pool.query('DELETE FROM experience_jobs');
 await service.configure({enabled:true,retrieval_limit:3});
});

type Row=Record<string,any>;
let sequence=0;
async function task(roots=['http://fixture.invalid/desk/']){
 const tid=Number((await pool.query("INSERT INTO tasks(name,goal,status,kind,web_targets) VALUES('experience grouping fixture','api disclosure configuration','running','pentest',$1) RETURNING id",[JSON.stringify(roots)])).rows[0].id);
 await graph.ensure(tid);const intent=await graph.addIntent(tid,{summary:'api disclosure configuration'});
 await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1",[intent]);
 return {tid,intent,ctx:{taskId:tid,intentId:intent,agentKey:'worker',businessKind:'worker',businessId:'experience-grouping-'+intent}};
}
async function fact(t:Awaited<ReturnType<typeof task>>,summary:string){
 return graph.recordFact(t.tid,{summary,confidence:'observed',evidence:'Deterministic local fixture observation'},'worker',t.intent);
}
async function source(roots=['http://fixture.invalid/desk/']){
 const t=await task(roots);
 const finding=await new FindingsService(pool,'').record({task_id:t.tid,intent_id:t.intent,name:'local fixture response',vulnclass:'disclosure',severity:'medium',summary:'controlled fixture observation',evidence:'local deterministic fixture response'});
 const verification=(await pool.query('SELECT * FROM finding_verifications WHERE finding_id=$1',[finding.finding_id])).rows[0];
 const reviewer={...t,intent:Number(verification.review_intent_id),ctx:{...t.ctx,intentId:Number(verification.review_intent_id)}};
 await pool.query("UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",[reviewer.intent]);
 const evidence=[];for(const role of ['baseline','proof','control']){await recordExecutionReceipt(pool,t.tid,reviewer.intent,{label:'experience-grouping-'+role+'-'+reviewer.intent});evidence.push(await fact(reviewer,'independent '+role+' fixture observation'));}
 await adaptive.submitVerification(reviewer.ctx,{verdict:'verified',summary:'Local fixture independently verified using three controls',proof_ids:evidence,baseline_id:evidence[0],proof_id:evidence[1],control_id:evidence[2]});
 const proposal=await service.propose(reviewer.ctx,{title:'Response ownership method',tags:['api','disclosure'],prerequisites:'A real response and an established object ownership baseline are available.',steps:['Record the normal response baseline.','Compare ownership and a negative control.'],success_condition:'Independent controls support the reported response boundary.',failure_condition:'An empty response or a placeholder does not demonstrate disclosure.',auth_context:'any',evidence_ids:evidence,finding_id:finding.finding_id});
 await pool.query("UPDATE exploration_nodes SET state='done' WHERE task_id=$1 AND kind='intent' AND state='running'",[t.tid]);
 await pool.query("UPDATE tasks SET status='done' WHERE id=$1",[t.tid]);
 while(await service.runOne()){}
 const entry=(await pool.query('SELECT * FROM experience_entries WHERE id=$1',[proposal.entry_id])).rows[0];
 assert.equal(entry.state,'ready','grouping fixture must have current independent proof, not just a ready flag');
 assert.equal(entry.source_snapshot.proof.length,3);
 return {...t,entry,evidence,finding:Number(finding.finding_id)};
}
async function removeAutomaticTemplates(){await pool.query("DELETE FROM experience_entries WHERE source_kind='verification'");}
const columns=['source_task_id','source_intent_id','source_finding_id','source_version','source_kind','method_key','revision','scope','company_id','application_roots','title','tags','prerequisites','steps','success_condition','failure_condition','auth_context','evidence_ids','source_snapshot','state','validation_note','expires_at','created_at','updated_at'];
const jsonColumns=new Set(['steps','evidence_ids','source_snapshot']);
async function clone(entry:Row,changes:Row={}){
 const row={...entry,method_key:'grouping-fixture-'+(++sequence),created_at:new Date(),updated_at:new Date(),...changes};
 return (await pool.query('INSERT INTO experience_entries('+columns.join(',')+') VALUES('+columns.map((_,i)=>'$'+(i+1)).join(',')+') RETURNING *',columns.map(column=>jsonColumns.has(column)?JSON.stringify(row[column]):row[column]))).rows[0];
}
async function storageSnapshot(){return (await pool.query('SELECT id,source_task_id,source_finding_id,source_version,method_key,revision,state,source_snapshot FROM experience_entries ORDER BY id')).rows;}

test('more than eighty repeated sources do not consume other method candidate slots or mutate stored entries',async()=>{
 const s=await source();await removeAutomaticTemplates();
 const alternative=await clone(s.entry,{title:'Alternative response method',updated_at:new Date(Date.now()-86400000)});
 for(let i=0;i<90;i++)await clone(s.entry);
 const before=await storageSnapshot(),consumer=await task();
 await service.configure({enabled:true,retrieval_limit:2});
 const delivered=await service.deliver(consumer.tid,consumer.intent);
 assert.equal(delivered.items.length,2);
 assert.deepEqual(new Set(delivered.items.map(e=>e.title)),new Set([s.entry.title,alternative.title]),'the old raw LIMIT 80 would return only one repeated method');
 assert.deepEqual(await storageSnapshot(),before,'grouping is a read-side projection; all source records and versions remain intact');
 const grouped=await service.listGrouped();
 assert.equal(grouped.total,2);assert.equal(grouped.source_total,92);
 const repeated=grouped.items.find(e=>e.title===s.entry.title)!;
 assert.equal(repeated.source_count,91);assert.equal(repeated.source_task_count,1);
});

test('exact grouping includes success, failure, prerequisites, ordered steps, identity and application boundaries',async()=>{
 const roots=['http://fixture.invalid/desk/one/','http://fixture.invalid/desk/two/'];
 const s=await source(roots);await removeAutomaticTemplates();
 await clone(s.entry,{application_roots:[...roots].reverse()});
 const variations:Row[]=[
  {success_condition:s.entry.success_condition+' A different successful effect is required.'},
  {failure_condition:s.entry.failure_condition+' A different limiting condition applies.'},
  {prerequisites:s.entry.prerequisites+' A separate precondition is required.'},
  {steps:[...s.entry.steps].reverse()},
  {auth_context:'authenticated'},
  {scope:'general'},
  {company_id:1001},
  {application_roots:['http://other.invalid/desk/']},
  {title:'Response ownership method variant'},
 ];
 for(const variant of variations)await clone(s.entry,variant);
 const grouped=await service.listGrouped();
 assert.equal(grouped.total,variations.length+1,'a shared title or category cannot collapse different applicability or outcome boundaries');
 assert.equal(grouped.source_total,variations.length+2);
 const original=grouped.items.find(e=>e.id===Number(s.entry.id)||e.source_count===2)!;
 assert.equal(original.source_count,2,'application root ordering does not create an artificial method variant');
 assert.equal((await service.groupSources(Number(s.entry.id),0)).total,2);
});

test('an invalid newest representative falls back through duplicate source pages to a valid original entry',async()=>{
 const s=await source();await removeAutomaticTemplates();
 const invalid=structuredClone(s.entry.source_snapshot);
 invalid.proof=invalid.proof.map((p:Row)=>({...p,hash:'0'.repeat(64)}));
 for(let i=0;i<85;i++)await clone(s.entry,{source_snapshot:invalid});
 const consumer=await task(),before=await storageSnapshot();
 const delivered=await service.deliver(consumer.tid,consumer.intent);
 assert.equal(delivered.items.length,1);
 assert.equal(delivered.items[0].id,Number(s.entry.id),'a display representative is not automatically a valid adoption source');
 const applicability=await fact(consumer,'Current local fixture meets the method applicability conditions');
 const adoption=await service.adopt(consumer.ctx,{experience_id:delivered.items[0].id,applicability_fact_id:applicability,plan:'Compare the current response with a local negative control.'});
 const use=(await pool.query('SELECT entry_id,entry_revision FROM experience_uses WHERE id=$1',[adoption.use_id])).rows[0];
 assert.equal(Number(use.entry_id),Number(s.entry.id));assert.equal(Number(use.entry_revision),s.entry.revision);
 assert.deepEqual(await storageSnapshot(),before,'invalid proof is neither repaired nor silently promoted by grouping');
});

test('source pages and state filters preserve individual controls and omit deleted source tasks',async()=>{
 const a=await source(),b=await source();await removeAutomaticTemplates();
 const disabled=await clone(a.entry,{state:'disabled'});
 await clone(a.entry,{state:'candidate'});await clone(a.entry,{state:'needs_review'});
 for(let i=0;i<29;i++)await clone(a.entry);
 let grouped=await service.listGrouped();
 assert.equal(grouped.total,1);assert.equal(grouped.source_total,34);
 assert.equal(grouped.items[0].source_count,34);assert.equal(grouped.items[0].source_task_count,2);
 assert.equal(grouped.items[0].state_counts.disabled,1);assert.equal(grouped.items[0].state_counts.candidate,1);
 const filtered=await service.listGrouped('','disabled',0);
 assert.equal(filtered.total,1);assert.equal(filtered.source_total,1);assert.equal(filtered.items[0].source_count,1);
 const first=await service.groupSources(Number(a.entry.id),0),second=await service.groupSources(Number(a.entry.id),30);
 assert.equal(first.total,34);assert.equal(first.items.length,30);assert.equal(second.items.length,4);
 const ids=[...first.items,...second.items].map(e=>e.id);
 assert.equal(new Set(ids).size,34);assert.ok(ids.includes(Number(disabled.id)));
 await service.setEnabled(Number(disabled.id),true);
 const states=(await pool.query('SELECT id,state,revision FROM experience_entries WHERE id=ANY($1::bigint[]) ORDER BY id',[[disabled.id,a.entry.id,b.entry.id]])).rows;
 assert.equal(states.find(e=>Number(e.id)===Number(disabled.id))!.state,'ready');
 assert.equal(states.find(e=>Number(e.id)===Number(a.entry.id))!.revision,a.entry.revision,'enabling a source must not mutate its group peers');
 await pool.query('UPDATE tasks SET deleted_at=now() WHERE id=$1',[b.tid]);
 grouped=await service.listGrouped();assert.equal(grouped.items[0].source_count,33);assert.equal(grouped.items[0].source_task_count,1);
 const surviving=await service.groupSources(Number(a.entry.id),0);
 assert.equal(surviving.total,33);assert.ok(surviving.items.every(e=>e.source_task_id!==b.tid));
});

test('group retrieval still enforces company, application and authenticated prerequisites before source selection',async()=>{
 const s=await source();await removeAutomaticTemplates();
 await clone(s.entry,{company_id:1001});
 await clone(s.entry,{application_roots:['http://other.invalid/desk/']});
 await clone(s.entry,{auth_context:'authenticated'});
 const consumer=await task(),delivered=await service.deliver(consumer.tid,consumer.intent);
 assert.deepEqual(delivered.items.map(e=>e.id),[Number(s.entry.id)]);
 await service.setEnabled(Number(s.entry.id),false);
 assert.equal((await service.deliver(consumer.tid,consumer.intent)).items.length,0,'neither a group peer nor a label may bypass source applicability');
 assert.equal((await service.listGrouped()).source_total,4,'unusable entries remain available for individual review');
 const legacy=await clone(s.entry,{application_roots:['http://fixture.invalid']});
 assert.equal(legacy.state,'ready','the legacy source retains independently verified proof');
 const prefixedOrigin=await task(['http://fixture.invalid.evil/desk/']);
 assert.equal((await service.deliver(prefixedOrigin.tid,prefixedOrigin.intent)).items.length,0,'a legacy root without a trailing slash must not authorize a different origin that merely shares its text prefix');
 const applicable=await source(['http://fixture.invalid.evil/desk/']);
 await removeAutomaticTemplates();
 await pool.query("UPDATE experience_entries SET updated_at=now()-interval '10 days' WHERE id=$1",[applicable.entry.id]);
 for(let i=0;i<80;i++)await clone(s.entry,{title:'Legacy prefix collision method '+i,application_roots:['http://fixture.invalid']});
 const saturated=await service.deliver(prefixedOrigin.tid,prefixedOrigin.intent);
 assert.deepEqual(saturated.items.map(e=>e.id),[Number(applicable.entry.id)],'eighty text-prefix matches from another origin must not exhaust the distinct-method candidate budget before actual scope validation');
 const canonical=await source(['http://canonical.invalid/desk/']);
 await removeAutomaticTemplates();
 const equivalent=await clone(canonical.entry,{application_roots:['http://CANONICAL.INVALID:80/desk/']});
 await service.setEnabled(Number(canonical.entry.id),false);
 await clone(canonical.entry,{title:'Unparseable legacy application root',application_roots:['not a valid URL']});
 const equivalentConsumer=await task(['http://canonical.invalid/desk/']);
 assert.deepEqual((await service.deliver(equivalentConsumer.tid,equivalentConsumer.intent)).items.map(e=>e.id),[Number(equivalent.id)],'a legacy root with uppercase host and explicit default port remains compatible under URL semantics, while an unparseable sibling cannot break retrieval');
});
