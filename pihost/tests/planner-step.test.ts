import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parsePlannerDecision,boundPlannerValue,plannerClip} from '../src/domains/tasks/planner-step.ts';
import {plannerWaitDelay,plannerRetryDelay} from '../src/domains/tasks/planner-recovery.ts';

test('single-step planner parses fenced JSON decision and keeps bounded actions',()=>{
  const decision=parsePlannerDecision('```json\n{"summary":"resolve gap","memory":"next inspect /admin","actions":[{"tool":"resolve_follow_up","params":{"fact_id":12,"reason":"verified by 34","evidence_ids":[34]}},{"tool":"add_intent","params":{"intents":[{"summary":"probe A","test_key":"probe-a"},{"summary":"probe B","test_key":"probe-b"}]}}]}\n```');
  assert.equal(decision.summary,'resolve gap');
  assert.equal(decision.memory,'next inspect /admin');
  assert.deepEqual(decision.actions.map(action=>action.tool),['resolve_follow_up','add_intent']);
  assert.equal((decision.actions[1]!.params.intents as unknown[]).length,2);
});

test('single-step planner rejects non-whitelisted tools, malformed output and excess work',()=>{
  assert.throws(()=>parsePlannerDecision('not json'),/JSON/);
  assert.throws(()=>parsePlannerDecision('{"actions":[{"tool":"Bash","params":{"command":"id"}}]}'),/不允许/);
  assert.throws(()=>parsePlannerDecision(JSON.stringify({actions:Array.from({length:9},()=>({tool:'prove_goal',params:{}}))})),/动作过多/);
  assert.throws(()=>parsePlannerDecision(JSON.stringify({actions:[{tool:'add_intent',params:{intents:[{summary:'1'},{summary:'2'},{summary:'3'}]}}]})),/最多提交/);
  assert.throws(()=>parsePlannerDecision('{"actions":[{"tool":"resolve_follow_up","params":[]}]}'),/params/);
});

test('bounded snapshots clip wide strings and lists deterministically',()=>{
  assert.equal(plannerClip('abcdef',4),'abcd…');
  const bounded=boundPlannerValue({items:Array.from({length:20},(_,index)=>({id:index,text:'x'.repeat(500)})),huge:'y'.repeat(5000)},1200,120,5) as any;
  assert.ok(bounded.items.length<=6);
  assert.ok(JSON.stringify(bounded).length<2200);
});

test('planner waiting backoff grows exponentially and is capped at ten minutes',()=>{
  assert.deepEqual([0,1,2,3,10].map(plannerWaitDelay),[60000,120000,240000,480000,600000]);
  assert.equal(plannerRetryDelay(999),300000);
});
