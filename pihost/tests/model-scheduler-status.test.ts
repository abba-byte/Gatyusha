import test from 'node:test';
import assert from 'node:assert/strict';
import {reportTaskModelIssue,clearTaskModelIssue} from '../src/domains/llm/model-status.ts';

test('task model scheduler issues are persisted and removed only after all calls settle',async()=>{
  const queries:{sql:string;params:unknown[]}[]=[];
  const pool={query:(sql:string,params:unknown[])=>{queries.push({sql,params});return Promise.resolve({rows:[]});}} as any;
  const first={},second={};
  reportTaskModelIssue(pool,28,first,{state:'retrying',attempt:2,maxAttempts:10,message:'retrying 2/10',lastError:'503',nextRetryAt:Date.now()+1000});
  reportTaskModelIssue(pool,28,second,{state:'waiting',attempt:1,maxAttempts:1,message:'waiting for cooldown',lastError:'concurrency'});
  clearTaskModelIssue(pool,28,first);
  clearTaskModelIssue(pool,28,second);
  await new Promise(resolve=>setTimeout(resolve,30));
  const inserts=queries.filter(q=>/INSERT INTO task_model_scheduler_status/.test(q.sql));
  const deletes=queries.filter(q=>/DELETE FROM task_model_scheduler_status/.test(q.sql));
  assert.ok(inserts.length>=2);
  assert.equal(inserts.at(-1)?.params[4],'waiting for cooldown');
  assert.equal(deletes.length,1);
});
