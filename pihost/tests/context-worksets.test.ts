import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {runMigrations} from '../src/db/migrate.ts';
import {contextScopeKey,SessionContextIndex,ContextWorksets,createContextTools,validateCheckpoint,type ContextScope} from '../src/domains/context/index.ts';

const scope:ContextScope={taskId:1,role:'worker',businessId:'task-1-intent-7',sessionId:'session-a',intentId:7,attempt:1,sourcePolicy:'task'};
test('context identity survives native session renewal but isolates roles and source policies',()=>{
  assert.equal(contextScopeKey(scope),contextScopeKey({...scope,sessionId:'session-b'}));
  assert.notEqual(contextScopeKey(scope),contextScopeKey({...scope,role:'reporter'}));
  assert.notEqual(contextScopeKey(scope),contextScopeKey({...scope,sourcePolicy:'owned'}));
  assert.notEqual(contextScopeKey(scope),contextScopeKey({...scope,intentId:8}));
});
test('checkpoint describes unresolved work, never edits completion or covered-message ownership',()=>{
  const state={stage:'check response',next_steps:['read current evidence'],unknown_actions:['request outcome is unknown'],evidence_refs:[]};
  const host={messageWatermark:8,messageFingerprint:'host-only',coveredMessages:6};
  validateCheckpoint(state,host);
  assert.throws(()=>validateCheckpoint({...state,completed:true} as any,host),/never change/);
  assert.throws(()=>validateCheckpoint(state,{...host,coveredMessages:9}),/watermark/);
  assert.throws(()=>validateCheckpoint(state,{...host,messageFingerprint:''}),/host message/);
});
test('context tools do not grant task facts without existing host-authorized fact reads',async()=>{
  const index=new SessionContextIndex({} as Pool,scope),worksets=new ContextWorksets({} as Pool);
  assert.ok(!createContextTools(index,worksets).some(tool=>tool.name==='context_catalogue'));
  assert.ok(createContextTools(index,worksets,{canReadFacts:true}).some(tool=>tool.name==='context_catalogue'));
  const owned=new SessionContextIndex({} as Pool,{...scope,role:'reporter',sourcePolicy:'owned'});
  assert.ok(!createContextTools(owned,worksets,{canReadFacts:true}).some(tool=>tool.name==='context_catalogue'));
  const reader=createContextTools(index)[0]!;
  await assert.rejects(()=>reader.execute('fixture',{ref:'context:'+'a'.repeat(64),taskId:99},new AbortController().signal,()=>{},{} as any),/ownership is fixed/);
});

const dsn=process.env.GATYUSHA_CONTEXT_TEST_DSN;
test('durable indices preserve exact proof and live source authorization; directory and checkpoints cannot manufacture completion',{skip:!dsn},async()=>{
  assert.match(new URL(dsn!).pathname,/test/i,'native context checks require an explicitly isolated test database');
  const schema='context_worksets_'+process.pid+'_'+Date.now(),admin=new Pool({connectionString:dsn});
  let pool:Pool|undefined;
  try{
    await admin.query('CREATE SCHEMA '+schema);
    pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
    await runMigrations(pool);
    await pool.query(`INSERT INTO explorations(id,goal,description) SELECT i,'fixture goal','fixture' FROM generate_series(1,4)i;
      INSERT INTO tasks(id,exploration_id,name,goal,original_request) SELECT i,i,'context test','preserve real observations',jsonb_build_object('kind','user','text','Keep every open requirement') FROM generate_series(1,4)i;
      INSERT INTO task_relations(task_id,source_task_id) VALUES(1,2),(2,3);
      INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload) SELECT 1,1,'fact','confirmed',jsonb_build_object('summary','owner fact '||i,'evidence',repeat('actual response ',400)) FROM generate_series(1,45)i;
      INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload) SELECT 2,2,'fact','confirmed',jsonb_build_object('summary','direct fact '||i) FROM generate_series(1,7)i;
      INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload) VALUES(3,3,'fact','confirmed','{"summary":"transitive secret"}');
      INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload) VALUES(1,1,'goal','open','{"text":"Do not lose this open goal"}');
      UPDATE exploration_nodes SET assessment_state='superseded' WHERE task_id=1 AND id=(SELECT min(id) FROM exploration_nodes WHERE task_id=1);`);
    const owner:ContextScope={taskId:1,role:'planner',businessId:'task-1',sessionId:'first-native-session',sourcePolicy:'task'};
    const index=new SessionContextIndex(pool,owner),text='HEAD\n'+('proof λ and 中文 '.repeat(9000))+'\nTAIL_UNIQUE';
    const stored=await index.store({sourceKey:'tool:77',sourceKind:'tool_result',text,metadata:{tool_call_id:77}});
    const reader=new SessionContextIndex(pool,{...owner,sessionId:'second-native-session'});
    const reused=await reader.requestWriter().store({sourceKey:'tool:77',sourceKind:'tool_result',text});
    assert.equal(reused.ref,stored.ref);
    const synonyms=await reader.search({q:'unmatched',alternatives:['TAIL_UNIQUE']});
    assert.equal((synonyms as any).items.length,1);
    const batch=createContextTools(reader).find(t=>t.name==='read_context_batch')!;
    const result=await batch.execute('batch',{windows:[{ref:stored.ref,length:20},{ref:stored.ref,offset:20,length:20}]},new AbortController().signal,()=>{},{} as any);
    assert.equal((result.details as any).items.map((x:any)=>x.text).join(''),text.slice(0,40));
    const exact=await reader.read({ref:stored.ref,length:32000});
    assert.equal(exact.status,'full');assert.equal(exact.text,text.slice(0,32000));assert.equal(exact.next_offset,32000);
    assert.equal((exact as any).source.role,'planner');assert.equal(Number((exact as any).source.task_id),1);assert.equal((exact as any).source.session_id,'first-native-session');
    const reread=await reader.read({ref:stored.ref,length:20,known_version:stored.version});assert.equal(reread.status,'full');assert.equal(reread.text,text.slice(0,20),'a known hash alone never proves the current provider already has full text');
    const rest=await reader.read({ref:stored.ref,offset:32000,length:32000});assert.equal(rest.text,text.slice(32000,64000));
    const search=await reader.search({q:'TAIL_UNIQUE'});assert.equal((search as any).items.length,1,'search must reach text beyond a preview or first chunk');
    const other=new SessionContextIndex(pool,{...owner,role:'reporter',sourcePolicy:'owned'});
    assert.equal((await other.read({ref:stored.ref})).status,'not_found');
    const worksets=new ContextWorksets(pool),seen:number[]=[];let after=0;
    do{const page=await worksets.catalogue(owner,{after,limit:11});seen.push(...page.items.map(row=>row.id));assert.equal(page.total,52);if(!page.has_more)break;after=page.next_after!;}while(true);
    assert.equal(seen.length,52);assert.equal(new Set(seen).size,52);
    const firstPage=await worksets.catalogue(owner,{limit:1});assert.equal(firstPage.items[0]!.assessment_state,'superseded');
    const historicalId=firstPage.items[0]!.id;
    await pool.query("UPDATE exploration_nodes SET delete_reason='historical source marker' WHERE id=$1",[historicalId]);
    const historicalPage=await worksets.catalogue(owner,{limit:1}),historicalBody=await worksets.fact(owner,historicalId);
    assert.equal(historicalPage.items[0]!.delete_reason,'historical source marker');
    assert.equal(historicalBody.status,'full');assert.equal((historicalBody as any).delete_reason,'historical source marker','directory visibility follows the existing full-node source policy');
    assert.equal((await worksets.catalogue(owner,{q:'transitive secret'})).total_matching,0);
    const first=await worksets.prepare(owner);assert.equal(first.catalogue.total,52);assert.equal(first.obligations.goals.length,1);
    assert.equal(first.catalogue.snapshot_id,(await worksets.catalogue(owner)).snapshot_id,'frame and authoritative directory use the same version watermark');
    assert.ok(!('items' in first.catalogue),'provider frame uses a complete-directory handle, not all catalogue bodies');
    assert.equal(await worksets.acknowledge(first),true);assert.equal(await worksets.acknowledge(first),false);
    const second=await worksets.prepare(owner);assert.equal(second.history_review.changed_ids.length,0);assert.equal(await worksets.acknowledge(second),true);
    const host={messageWatermark:12,messageFingerprint:'host-message-fingerprint',coveredMessages:10};
    await index.saveCheckpoint({stage:'read evidence',next_steps:['read tool 77'],unknown_actions:['request 76 outcome unknown'],evidence_refs:[stored.ref]},host);
    const saved=await reader.checkpoint();assert.equal(saved?.status,'current');assert.deepEqual(saved?.state.unknown_actions,['request 76 outcome unknown']);
    assert.equal((await reader.pinnedDocuments(saved))[0].body,text,'pinned evidence includes the end of a long source');
    const state={stage:'review',next_steps:['check counterexample'],unknown_actions:[],evidence_refs:['tool:old'],analyzed_refs:['tool:old']};
    const pinnedTools=await index.pinTools(state,[{role:'toolResult',toolCallId:'old',toolName:'read_file',content:[{type:'text',text}]}]);
    await index.saveCheckpoint(state,{...host,pinnedTools});
    assert.deepEqual(await reader.pinTools(state,[]),pinnedTools,'the next native session can renew the pin without the original transcript');
    assert.equal(JSON.parse((await reader.pinnedDocuments(await reader.checkpoint()))[0].body)[0].text,text);
    const remembered=await index.rememberToolResult('compacted','read_file',[{type:'text',text:'compacted body'}]);
    const pinnedCompacted=await reader.pinTools({stage:'review',next_steps:[],unknown_actions:[],evidence_refs:['tool:compacted']},[]);
    assert.equal(pinnedCompacted['tool:compacted'],remembered,'a tool result persisted before compaction remains pinnable');
    await assert.rejects(()=>reader.pinTools({...state,evidence_refs:['tool:unknown']},[]),/missing or ambiguous/);
    await assert.rejects(()=>index.saveCheckpoint({stage:'review',next_steps:[],unknown_actions:[],evidence_refs:[],analyzed_refs:['unlisted']},host),/listed as evidence/);
    assert.equal((await pool.query("SELECT state FROM exploration_nodes WHERE kind='goal'")).rows[0].state,'open','saving context cannot complete any goal');
    await assert.rejects(()=>index.saveCheckpoint({stage:'bad ref',next_steps:['keep investigating'],unknown_actions:[],evidence_refs:['context:'+'b'.repeat(64)]},host),/unauthorized historical context/);
    const intentId=Number((await pool.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,attempts,payload)
      VALUES(1,1,'intent','running',1,'{"summary":"current work","validation_contract":{"invariant":"preserve evidence"}}') RETURNING id`)).rows[0].id);
    await pool.query('INSERT INTO worker_handoffs(intent_id,task_id,checkpoint) VALUES($1,1,$2::jsonb)',[intentId,JSON.stringify({remaining_steps:['still needs independent control'],observed_receipts:[77]})]);
    const otherIntent=Number((await pool.query("INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload) VALUES(1,1,'intent','open','{}') RETURNING id")).rows[0].id);
    const followFacts=(await pool.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,payload)
      SELECT 1,1,'fact','confirmed',jsonb_build_object('summary','follow-up '||i,'follow_up',jsonb_build_object('state',CASE WHEN i=2 THEN 'dispatched' ELSE 'pending' END,'question','check proof '||i,'intent_id',CASE WHEN i=2 THEN $1::bigint ELSE $2::bigint END))
      FROM generate_series(1,3)i RETURNING id`,[intentId,otherIntent])).rows.map(row=>Number(row.id));
    await pool.query("INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES(1,$1,'yields',$2)",[intentId,followFacts[0]]);
    await pool.query(`INSERT INTO task_hypotheses(task_id,producer_intent_id,assigned_intent_id,fingerprint,statement,context_key,validation_plan,acceptance_criteria,rejection_criteria)
      VALUES(1,$1,$2,'producer-owns','producer retains unfinished work','producer','read current proof','proof matches','proof differs'),
        (1,$2,$1,'assignee-owns','assignee retains unfinished work','assignee','read current control','control matches','control differs'),
        (1,$2,$2,'other-owns','unrelated work','other','read proof','matches','differs')`,[intentId,otherIntent]);
    const worker={...owner,role:'worker',intentId,attempt:1,businessId:'task-1-intent-'+intentId};
    const workerFrame=await worksets.prepare(worker);
    assert.equal(Number(workerFrame.obligations.intent.attempt),1);
    assert.deepEqual(workerFrame.obligations.intent.unfinished.remaining_steps,['still needs independent control']);
    assert.deepEqual(workerFrame.obligations.hypotheses.map((row:any)=>row.statement),['producer retains unfinished work','assignee retains unfinished work']);
    assert.deepEqual(workerFrame.obligations.follow_ups.map((row:any)=>Number(row.fact_id)),followFacts.slice(0,2),'pending yielded facts and assigned follow-ups both stay with the Worker');
    const workerIndex=new SessionContextIndex(pool,worker);
    await pool.query("UPDATE task_hypotheses SET basis_evidence_ids=$1::jsonb WHERE fingerprint='producer-owns'",[JSON.stringify([seen[1]])]);
    await pool.query("INSERT INTO task_conflicts(task_id,fact_a,fact_b,review_intent_id) VALUES(1,$1,$2,$3)",[seen[1],seen[2],intentId]);
    await pool.query("INSERT INTO team_messages(task_id,sender,recipient,recipient_intent_id,body) VALUES(1,'user','worker',$1,'CURRENT_DIRECTION'),(1,'user','worker',$2,'OTHER_DIRECTION')",[intentId,otherIntent]);
    const limited={...worker,sourcePolicy:'intent' as const};
    const protectedFrame=await worksets.prepare(limited);
    assert.match(protectedFrame.text,/CURRENT_DIRECTION/);
    assert.doesNotMatch(protectedFrame.text,/OTHER_DIRECTION|context_catalogue|transitive secret/);
    assert.deepEqual(protectedFrame.obligations.protectedEvidence.evidence.map((r:any)=>Number(r.id)),seen.slice(1,3));
    assert.equal(protectedFrame.obligations.protectedEvidence.evidence[1].payload.evidence,'actual response '.repeat(400));
    assert.equal(protectedFrame.catalogue.scope,'current_intent_only');
    await assert.rejects(()=>worksets.catalogue(limited),/source-owned/);
    const {text:live}=await worksets.plannerProtection(owner);
    assert.ok(live.includes('actual response '.repeat(400)));
    assert.ok(!live.includes('CURRENT_DIRECTION'));
    await pool.query("INSERT INTO activity(exploration_id,kind,summary,detail) VALUES(1,'user','correction','NEW_REQUIREMENT_AT_END')");
    assert.match((await worksets.plannerProtection(owner)).text,/NEW_REQUIREMENT_AT_END/);
    await workerIndex.saveCheckpoint({stage:'verify',next_steps:['read negative control'],unknown_actions:['side effect unknown'],evidence_refs:[]},host);
    assert.equal((await new SessionContextIndex(pool,{...worker,attempt:2}).checkpoint())?.status,'stale_attempt');
    await assert.rejects(()=>worksets.prepare({...worker,attempt:2}),/attempt has changed/);
    await pool.query('DELETE FROM task_relations WHERE task_id=1 AND source_task_id=2');
    assert.equal((await reader.read({ref:stored.ref})).status,'stale_authorization');
    assert.equal((await reader.checkpoint())?.status,'stale_authorization');
    await assert.rejects(()=>reader.pinnedDocuments(saved),/权限变化/);
    assert.equal((await worksets.catalogue(owner)).total,48,'revoked direct source disappears immediately even if index was populated earlier');
    const ownedFrame=await worksets.prepare({...owner,role:'reporter',sourcePolicy:'owned'});assert.ok(!ownedFrame.authority.task,'owned jobs do not gain full task inputs through the new frame');
    await assert.rejects(()=>worksets.catalogue({...owner,role:'reporter',sourcePolicy:'owned'}),/source-owned/);
    const remaining=await pool.query('SELECT length(body) AS size FROM context_documents WHERE ref=$1',[stored.ref]);assert.equal(remaining.rows[0].size,text.length,'revocation retains historical text without exposing it');
    await pool.query('DROP TABLE task_context_review');
    const legacy=await worksets.prepare(owner);assert.equal(legacy.catalogue.total,48,'missing optional delivery rows never hide live evidence');
    assert.equal(await worksets.acknowledge(legacy),false,'old archives rebuild coverage without manufacturing progress');
  }finally{await pool?.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
});
