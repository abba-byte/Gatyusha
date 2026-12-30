import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {PoolClient} from 'pg';
import {constraintSource} from '../src/domains/exploration/constraint-provenance.ts';
import {recordAssetTestEvidence,receiptTargetsAsset,receiptExecutionComplete,validationReceiptIds} from '../src/domains/assets/test-evidence.ts';

test('agent cannot convert an inference or rewritten restriction into a user constraint',async()=>{
 const db={query:async()=>({rows:[{goal:'Keep this task read only. Only use the supplied workspace.',description:''}]})} as unknown as Pick<PoolClient,'query'>;
 await assert.rejects(constraintSource(db,1,'Do not inspect source code.','goals',undefined),/source/);
 await assert.rejects(constraintSource(db,1,'Do not inspect source code.','goals',{kind:'user',reference:'task.goal',quote:'Keep this task read only.'}),/原文/);
 await assert.rejects(constraintSource(db,1,'Never read source.','goals',{kind:'user',reference:'task.goal',quote:'Never read source.'}),/未出现/);
 await assert.rejects(constraintSource(db,1,'Never read source.','goals',{kind:'system',reference:'host_policy',quote:'Never read source.'}),/不能自行声明system/);
 assert.deepEqual(await constraintSource(db,1,'Keep this task read only.','goals',{kind:'user',reference:'task.goal',quote:'Keep this task read only.'}),{kind:'user',reference:'task.goal',quote:'Keep this task read only.'});
});

test('human and host rules preserve authority; agent user-message source is task scoped',async()=>{
 let query='';let args:unknown[]=[];
 const db={query:async(sql:string,values:unknown[])=>{query=sql;args=values;return {rows:[]};}} as unknown as Pick<PoolClient,'query'>;
 assert.equal((await constraintSource(db,4,'Manual limit','human',undefined)).kind,'user');
 assert.equal((await constraintSource(db,4,'Host limit','system',undefined)).kind,'system');
 await assert.rejects(constraintSource(db,4,'Manual limit','mainagent',{kind:'user',reference:'activity:55',quote:'Manual limit'}),/未出现/);
 assert.match(query,/t.id=\$1.*a.id=\$2.*a.kind='user'/);
 assert.deepEqual(args,[4,55]);
});

test('Auto goal cannot masquerade as human input; original request and summary-only user activities are usable',async()=>{
 const db={query:async(sql:string)=>({rows:[sql.includes('FROM tasks')?{goal:'Do not inspect source.',description:'rewritten',original_request:{kind:'conversation',text:'Only inspect the supplied workspace.'}}:{summary:'Do not delete files.',detail:''}]})} as unknown as Pick<PoolClient,'query'>;
 await assert.rejects(constraintSource(db,1,'Do not inspect source.','goals',{kind:'user',reference:'task.goal',quote:'Do not inspect source.'}),/Auto重写/);
 assert.equal((await constraintSource(db,1,'Only inspect the supplied workspace.','goals',{kind:'user',reference:'task.original_request',quote:'Only inspect the supplied workspace.'})).reference,'task.original_request');
 assert.equal((await constraintSource(db,1,'Do not delete files.','mainagent',{kind:'user',reference:'activity:4',quote:'Do not delete files.'})).reference,'activity:4');
});

test('URL syntax is matched literally and asynchronous acceptance is not a completed execution',()=>{
 const url='https://sample.test/a[1]?x=1&list[]=2';
 assert.equal(receiptTargetsAsset({url},{url}),true);
 assert.equal(receiptTargetsAsset({url:'https://sample.test/a1?x=1&list=2'},{url}),false);
 assert.equal(receiptExecutionComplete({content:[{type:'text',text:'Command running in background with ID: task_1\nOutput file: /tmp/log'}]}),false);
 assert.equal(receiptExecutionComplete({content:[{type:'text',text:'output'}]},{run_in_background:true}),false);
 assert.equal(receiptExecutionComplete({state:'running',session_id:'sh_1'}),false);
 assert.equal(receiptExecutionComplete({content:[{type:'text',text:'completed output'}]}),true);
});

test('agent-authored tasks cannot launder their goal into a user constraint',async()=>{
 const db={query:async()=>({rows:[{goal:'Do not inspect files.',original_request:{kind:'agent',text:'Do not inspect files.'}}]})} as unknown as Pick<PoolClient,'query'>;
 for(const reference of ['task.original_request','task.goal'])await assert.rejects(constraintSource(db,1,'Do not inspect files.','goals',{kind:'user',reference,quote:'Do not inspect files.'}),/不是用户原话/);
});

test('Bash base-url variables expand to actual request URLs for evidence matching',()=>{
 const asset='http://172.21.0.1:8081/api/user/balance-records';
 assert.equal(receiptTargetsAsset({command:'H=http://172.21.0.1:8081\ncurl -s "$H/api/user/balance-records"'},{url:asset}),true);
 assert.equal(receiptTargetsAsset({command:"BASE=http://127.0.0.1:8081; curl -s ${BASE}/actuator/env"},{url:'http://127.0.0.1:8081/actuator/env'}),true);
 assert.equal(receiptTargetsAsset({command:'H=http://172.21.0.1:8081\ncurl -s $H/api/user/orders'},{url:asset}),false);
 assert.equal(receiptTargetsAsset({command:'H=http://172.21.0.1:8081\ncurl -s $H/api/user/balance-records'},{url:asset,domain:'172.21.0.0'}),true);
});

test('asset locator failures report cited receipt targets and correction options',async()=>{
 const db={query:async(sql:string)=>{
  if(sql.includes('FROM tool_calls'))return {rows:[{id:31,tool_key:'http_request',params:{url:'https://sample.test/other',method:'GET'},result:'ok',is_error:false,finished_at:'2026-12-04T00:00:00Z',business_id:'task-1-intent-4'}]};
  if(sql.includes('FROM assets'))return {rows:[{id:3,url:'https://sample.test/item'}]};
  throw new Error('Unexpected query');
 }} as unknown as Pick<PoolClient,'query'>;
 await assert.rejects(recordAssetTestEvidence(db,1,10,{confidence:'observed',evidence:'200 ok',validation:{tool_call_ids:[31]}},[3]),error=>{
  const message=String((error as Error).message);
  assert.match(message,/资产定位符/);
  assert.match(message,/实际可见目标/);
  assert.match(message,/sample\.test\/other/);
  assert.match(message,/计分\/提交回执/);
  return true;
 });
});

test('omitted asset_ids auto-match task assets from receipt URLs and anchor the fact',async()=>{
 const writes:unknown[][]=[],anchors:unknown[][]=[];
 const db={query:async(sql:string,args:unknown[])=>{
  if(sql.includes('FROM tool_calls'))return {rows:[{id:41,tool_key:'http_request',params:{url:'https://sample.test/item',method:'GET'},result:'ok',is_error:false,finished_at:'2026-12-04T00:00:00Z',business_id:'task-1-intent-4'}]};
  if(sql.includes('JOIN target t'))return {rows:[{id:3,url:'https://sample.test/item',domain:'sample.test'},{id:4,url:'https://sample.test/other',domain:'sample.test'}]};
  if(sql.includes('FOR KEY SHARE'))return {rows:[{id:3},{id:4}]};
  if(sql.startsWith('INSERT INTO asset_test_evidence')){writes.push(args);return {rows:[]};}
  if(sql.startsWith('INSERT INTO exploration_anchors')){anchors.push(args);return {rows:[]};}
  throw new Error('Unexpected query: '+sql.slice(0,60));
 }} as unknown as Pick<PoolClient,'query'>;
 const fact={confidence:'observed',evidence:'GET /item 200 ok',validation:{tool_call_ids:[41]}};
 await recordAssetTestEvidence(db,1,10,fact,[]);
 assert.equal(writes.length,1);assert.deepEqual(writes[0]?.slice(0,4),[1,3,10,41]);
 assert.equal(anchors.length,1);assert.deepEqual(anchors[0],[10,3]);
 const noMatch={query:async(sql:string)=>{
  if(sql.includes('FROM tool_calls'))return {rows:[{id:41,tool_key:'http_request',params:{url:'https://sample.test/unmatched'},result:'ok',is_error:false,finished_at:'2026-12-04T00:00:00Z',business_id:'task-1-intent-4'}]};
  if(sql.includes('JOIN target t'))return {rows:[{id:3,url:'https://sample.test/item',domain:'sample.test'}]};
  throw new Error('should not write');
 }} as unknown as Pick<PoolClient,'query'>;
 await recordAssetTestEvidence(noMatch,1,10,fact,[]);
});

test('auto-matched assets removed before anchor write are skipped without failing the fact',async()=>{
 const writes:unknown[][]=[],anchors:unknown[][]=[];
 const db={query:async(sql:string,args:unknown[])=>{
  if(sql.includes('FROM tool_calls'))return {rows:[{id:41,tool_key:'http_request',params:{url:'https://sample.test/item'},result:'ok',is_error:false,finished_at:'2026-12-04T00:00:00Z',business_id:'task-1-intent-4'}]};
  if(sql.includes('JOIN target t'))return {rows:[{id:3,url:'https://sample.test/item',domain:'sample.test'},{id:4,url:'https://sample.test/item',domain:'sample.test'}]};
  if(sql.includes('FOR KEY SHARE'))return {rows:[{id:3}]};
  if(sql.startsWith('INSERT INTO asset_test_evidence')){writes.push(args);return {rows:[]};}
  if(sql.startsWith('INSERT INTO exploration_anchors')){anchors.push(args);return {rows:[]};}
  throw new Error('Unexpected query: '+sql.slice(0,60));
 }} as unknown as Pick<PoolClient,'query'>;
 await recordAssetTestEvidence(db,1,10,{confidence:'observed',evidence:'GET /item 200 ok',validation:{tool_call_ids:[41]}},[]);
 assert.equal(writes.length,1);assert.equal(Number(writes[0]?.[1]),3);
 assert.equal(anchors.length,1);assert.equal(Number(anchors[0]?.[1]),3);
});

test('inventory and inferred facts never produce tested receipts',async()=>{
 let queries=0;
 const db={query:async()=>{queries++;return {rows:[]};}} as unknown as Pick<PoolClient,'query'>;
 await recordAssetTestEvidence(db,1,10,{summary:'Inventory includes sample.test'},[3]);
 assert.equal(queries,0);
 await assert.rejects(recordAssetTestEvidence(db,1,10,{confidence:'inferred',evidence:'a guess',validation:{tool_call_ids:[2]}},[3]),/observed/);
 assert.equal(queries,0);
 assert.throws(()=>validationReceiptIds({tool_call_ids:[-1]}),/真实工具回执/);
});

test('an observed non-HTTP execution can support only the asset present in its completed receipt',async()=>{
 const writes:unknown[][]=[];let successful=true,tool='Bash',locator='sample.test';
 const db={query:async(sql:string,args:unknown[])=>{
  if(sql.includes('FROM tool_calls'))return {rows:successful?[{id:21,tool_key:tool,params:{command:'inspect '+locator},result:'observed local fixture',is_error:false,finished_at:'2026-12-04T00:00:00Z',business_id:'task-1-intent-4'}]:[]};
  if(sql.startsWith('INSERT')){writes.push(args);return {rows:[]};}
  if(sql.includes('FROM assets'))return {rows:[{id:3,url:'https://sample.test/item'}]};
  throw new Error('Unexpected query');
 }} as unknown as Pick<PoolClient,'query'>;
 const fact={confidence:'observed',evidence:'inspect command and output',validation:{tool_call_ids:[21]}};
 await assert.rejects(recordAssetTestEvidence(db,1,10,fact,[3]),/资产定位符/);
 locator='https://sample.test/item';await recordAssetTestEvidence(db,1,10,fact,[3]);
 assert.equal(writes.length,1);assert.deepEqual(writes[0]?.slice(0,4),[1,3,10,21]);
 const snapshot=JSON.parse(String(writes[0]?.[4]));assert.equal(snapshot.tool,'Bash');assert.match(snapshot.params_sha256,/^[a-f0-9]{64}$/);assert.equal(snapshot.params,undefined);
 successful=false;await assert.rejects(recordAssetTestEvidence(db,1,10,fact,[3]),/成功的执行工具/);
 successful=true;tool='list_assets';await assert.rejects(recordAssetTestEvidence(db,1,10,fact,[3]),/清单/);
 tool='insert_assets';await assert.rejects(recordAssetTestEvidence(db,1,10,fact,[3]),/清单/);
 tool='publish_capability';await assert.rejects(recordAssetTestEvidence(db,1,10,fact,[3]),/清单/);
 assert.equal(receiptTargetsAsset({command:'read https://different.test'}, {url:'https://sample.test/item'}),false);
 assert.equal(receiptTargetsAsset({url:'https://sample.test/other'}, {url:'https://sample.test/item',domain:'sample.test'}),false);
 assert.equal(receiptTargetsAsset({url:'http://10.0.0.11'}, {ip:'10.0.0.1'}),false);
 assert.equal(receiptTargetsAsset({url:'https://sample.test/item?query=1'}, {url:'https://sample.test/item'}),true);
});
