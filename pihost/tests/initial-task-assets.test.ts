import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Pool} from 'pg';
import {loadConfig} from '../src/config.ts';
import {runMigrations} from '../src/db/migrate.ts';
import {registerInitialTaskAssets} from '../src/domains/tasks/initial-assets.ts';
import {AssetContextService} from '../src/domains/assets/context.ts';

const dsn=loadConfig().database.dsn;
test('initial task assets seed real ids and empty-list guidance points to insert_assets',{timeout:60000},async()=>{
 assert.match(new URL(dsn).pathname,/test/i,'requires an isolated test database');
 const schema=`initial_task_assets_${process.pid}_${Date.now()}`,admin=new Pool({connectionString:dsn});let pool:Pool|undefined;
 try{
  await admin.query('CREATE SCHEMA '+schema);
  pool=new Pool({connectionString:dsn,options:'-c search_path='+schema});
  await runMigrations(pool);
  const q=(sql:string,args:unknown[]=[])=>pool!.query(sql,args);
  const exp=Number((await q("INSERT INTO explorations(goal,status) VALUES('fixture','open') RETURNING id")).rows[0].id);
  const targets=['http://172.18.0.1:8081','http://172.18.0.1:8081/vuln'];
  const task=Number((await q("INSERT INTO tasks(name,goal,status,exploration_id,freescope,web_targets) VALUES('fixture','fixture','running',$1,true,$2::jsonb) RETURNING id",[exp,JSON.stringify(targets)])).rows[0].id);
  const ctx=new AssetContextService(pool);
  const before=await ctx.list(task,{dsl:'172.18.0.1'});
  assert.equal(before.count,0);
  assert.match(before.note??'',/insert_assets/);
  assert.match(before.note??'',/asset_ids/);
  assert.doesNotMatch(before.note??'',/执行回执本身即可作为覆盖证据/);

  assert.equal(await registerInitialTaskAssets(pool,task,targets),1,'same origin registered once');
  assert.equal(await registerInitialTaskAssets(pool,task,targets),1,'re-registration is idempotent');
  const after=await ctx.list(task,{dsl:'172.18.0.1'});
  assert.ok(after.count>=1,'task scope finds seeded assets');
  assert.ok(after.assets?.some(a=>a.type==='service'&&a.url==='http://172.18.0.1:8081'),'entry service registered');
  const scope=await q('SELECT kind,net::text net FROM task_scope WHERE task_id=$1',[task]);
  assert.equal(scope.rowCount,1);
  assert.equal(scope.rows[0].kind,'ip');
  assert.equal(scope.rows[0].net,'172.18.0.1/32');
 }finally{
  await pool?.end();
  await admin.query('DROP SCHEMA IF EXISTS '+schema+' CASCADE');
  await admin.end();
 }
});
