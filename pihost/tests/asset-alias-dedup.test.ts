import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {SourceAssetWrites,canonicalAssetURL} from '../src/domains/assets/source-writes.ts';
import {AssetContextService} from '../src/domains/assets/context.ts';
import {recordAssetTestEvidence,receiptTargetsAsset} from '../src/domains/assets/test-evidence.ts';

test('loopback alias URLs canonicalize to one asset identity and receipts match across aliases',()=>{
  assert.equal(canonicalAssetURL('http://localhost:8081/'),'http://127.0.0.1:8081');
  assert.equal(canonicalAssetURL('http://127.0.0.1:8081/login'),'http://127.0.0.1:8081/login');
  assert.equal(canonicalAssetURL('http://10.0.0.5:8081/'),'http://10.0.0.5:8081');
  const asset={url:'http://127.0.0.1:8081'};
  assert.equal(receiptTargetsAsset({url:'http://localhost:8081/login'},asset),true);
  assert.equal(receiptTargetsAsset({url:'http://172.18.0.1:8081/login'},asset),false,'unconfigured hosts stay distinct');
  assert.equal(receiptTargetsAsset({url:'http://127.0.0.1:8082/login'},asset),false,'different ports stay distinct');
  assert.equal(receiptTargetsAsset({url:'http://127.0.0.1:8081/apix'},{url:'http://127.0.0.1:8081/api'}),false,'path prefix needs a segment boundary');
});

const config=loadConfig();
const dsn=config.database.dsn;
const schema='asset_alias_'+process.pid+'_'+Date.now();
const admin=new Pool({connectionString:dsn});
let pool:Pool|undefined;
after(async()=>{if(pool)await pool.end();await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');await admin.end();});

test('alias hosts register one asset and an alias receipt counts toward coverage',{timeout:60000},async()=>{
  assert.match(new URL(dsn).pathname,/test/i,'asset alias regression requires a dedicated test database');
  await admin.query('CREATE SCHEMA '+schema);
  pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
  await runMigrations(pool);
  const writes=new SourceAssetWrites(pool);
  const first=await writes.upsert({type:'service',url:'http://127.0.0.1:8081',task_id:null,source:'manual'});
  const second=await writes.upsert({type:'service',url:'http://localhost:8081/',task_id:null,source:'manual'});
  assert.equal(Number(second.asset.id),Number(first.asset.id),'localhost and 127.0.0.1 must be the same service asset');
  assert.equal(second.insertedNew,false);
  assert.equal(String(second.asset.url),'http://127.0.0.1:8081');

  // Fixture: task + fact node anchored to the service asset + a receipt using the alias host.
  const explorationId=Number((await pool.query("INSERT INTO explorations(goal) VALUES('alias coverage') RETURNING id")).rows[0].id);
  const taskId=Number((await pool.query("INSERT INTO tasks(name,goal,status,exploration_id) VALUES('alias coverage','alias coverage','running',$1) RETURNING id",[explorationId])).rows[0].id);
  const factId=Number((await pool.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,title,payload)
    VALUES($1,$2,'fact','confirmed','system','observed service','{"summary":"observed","confidence":"observed","evidence":"200 ok"}'::jsonb) RETURNING id`,[taskId,explorationId])).rows[0].id);
  await pool.query('INSERT INTO exploration_anchors(node_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[factId,first.asset.id]);
  const callId=Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,finished_at,execution_ms)
    VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,now(),12) RETURNING id`,
    [`task-${taskId}-intent-1`,JSON.stringify({url:'http://localhost:8081/login',method:'GET'}),JSON.stringify({status:200,body:'ok'})])).rows[0].id);
  const client=await pool.connect();
  try{
    await recordAssetTestEvidence(client,taskId,factId,{confidence:'observed',evidence:'200 ok',validation:{tool_call_ids:[callId]}},[Number(first.asset.id)]);
  }finally{client.release();}
  const context=new AssetContextService(pool);
  const coverage=await context.coverage(taskId);
  assert.equal(coverage.denominator,1);
  assert.equal(coverage.tested,1,'receipt from the alias host must count as tested for the canonical asset');
  assert.equal(coverage.pct,1);
});
