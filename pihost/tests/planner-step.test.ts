import {test} from 'node:test';
import assert from 'node:assert/strict';
import {parsePlannerDecision,boundPlannerValue,plannerClip,PlannerStepValidationError} from '../src/domains/tasks/planner-step.ts';
import {preflightPlannerDecision,preflightPlannerActions,parsePlannerRef,typedPlannerRef} from '../src/domains/tasks/planner-refs.ts';
import {plannerWaitDelay,plannerRetryDelay,plannerInvalidActionDelay,plannerGate} from '../src/domains/tasks/planner-recovery.ts';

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


test('planner typed refs normalize evidence ids and reject cross-kind references', async()=>{
  assert.equal(typedPlannerRef('fact',2445),'fact:2445');
  assert.deepEqual(parsePlannerRef('fact:2445',['fact','finding'],'new_evidence_ids[0]'),{id:2445,declared:'fact'});
  assert.throws(()=>parsePlannerRef('intent:2451',['fact','finding'],'new_evidence_ids[0]'),/2451.*intent.*fact\/finding/);
  const kinds=new Map<number,string>([[2445,'fact'],[53,'finding'],[2451,'intent']]);
  const fakePool={query:async(sql:string,params:any[])=>({rows:sql.includes('task_hypotheses')?[]:[...kinds].filter(([id])=>params[1].includes(id)).map(([id,kind])=>({id,kind}))})} as any;
  const normalized=await preflightPlannerDecision(fakePool,26,{summary:'s',memory:'m',actions:[{tool:'add_intent',params:{summary:'x',new_evidence_ids:['fact:2445','finding:53']}}]});
  assert.deepEqual(normalized.actions[0]!.params.new_evidence_ids,[2445,53]);
  await assert.rejects(()=>preflightPlannerDecision(fakePool,26,{summary:'s',memory:'m',actions:[{tool:'add_intent',params:{summary:'x',new_evidence_ids:[2445,2451]}}]}),(error:any)=>error instanceof PlannerStepValidationError&&/2451 实际是 intent/.test(error.message));
});

test('planner action preflight isolates invalid actions and rejects state-mismatched stops', async()=>{
 const fakePool={query:async(sql:string,params:any[])=>{
  if(sql.includes('SELECT id,kind FROM exploration_nodes'))return {rows:(params[1]??[]).map((id:number)=>({id,kind:'intent'}))};
  if(sql.includes('state,claimed_by'))return {rows:[{id:params[1],state:'running',claimed_by:'worker-1'}]};
  return {rows:[]};
 }} as any;
 const checked=await preflightPlannerActions(fakePool,28,{summary:'s',memory:'m',actions:[
  {tool:'add_intent',params:{summary:'bad recheck',recheck:{kind:'validation_gap'}}},
  {tool:'add_intent',params:{summary:'valid independent check',test_key:'ok'}},
 ]});
 assert.equal(checked.failures.length,1);
 assert.equal(checked.failures[0]!.index,0);
 assert.equal(checked.failures[0]!.field,'recheck');
 assert.match(checked.failures[0]!.message,/reason/);
 assert.equal(checked.actions.length,1);
 assert.equal(checked.actions[0]!.index,1);
 await assert.rejects(()=>preflightPlannerDecision(fakePool,28,{summary:'s',memory:'m',actions:[
  {tool:'stop_queued_intent',params:{intent_id:'intent:123',reason:'done'}},
 ]}),(error:any)=>error instanceof PlannerStepValidationError&&/state=running/.test(error.message)&&/不要重复调用/.test(error.message));
});

test('invalid action retries short and then falls back to normal error backoff',()=>{
  assert.deepEqual([1,2,3].map(streak=>plannerInvalidActionDelay(streak,1)),[15000,30000,60000]);
  assert.equal(plannerInvalidActionDelay(4,3),plannerRetryDelay(3));
});


test('planner gate parks all-blocked work as waiting_condition until the trigger changes', async()=>{
  const fakePool={query:async()=>({rows:[{running:0,open:0,blocked:3,pending_reviews:0,last_step:'2026-12-30T08:00:00Z'}]})} as any;
  const parked=await plannerGate(fakePool,26);
  assert.equal(parked.needed,false);
  assert.equal(parked.reason,'waiting_condition');
  assert.equal(parked.blocked,3);
  const triggered=await plannerGate(fakePool,26,{triggerChanged:true});
  assert.equal(triggered.needed,true);
  assert.equal(triggered.reason,'condition_trigger_changed');
});
