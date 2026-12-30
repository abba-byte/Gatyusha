import {requestDiscoveryFinish} from '../tasks/continuous.ts';
import {FindingReads} from '../findings/reads.ts';
import {completeAchievedTask} from '../tasks/completion.ts';
import {confirmCompletionReview} from '../tasks/completion-review.ts';
import {TaskHypotheses,type HypothesisInput,type HypothesisResultInput} from '../tasks/hypotheses.ts';
import type {Pool} from 'pg';
import {registerTool,type ToolContext,type ToolSchema} from '../tools/gate.ts';
import {ExplorationService,type GraphPayload} from './service.ts';
import {PlannerReads} from './planner-reads.ts';
const str={type:'string'},integer={type:'integer'},id={anyOf:[{type:'integer'},{type:'string',pattern:'^[0-9]+$'}]},idArray={type:'array',items:integer};
const obj=(properties:Record<string,unknown>,required:string[]=[])=>({type:'object',properties,...(required.length?{required}:{})});
export const GRAPH_TOOLS={
  planner:['graph_overview','list_facts','node_detail','read_nodes','list_goals','record_hypothesis','list_hypotheses','dispatch_hypothesis','add_intent','resume_intent','stop_queued_intent','resolve_follow_up','confirm_completion_review','prove_goal','resolve_goal','goal_met','finish_discovery','expand_digest'],
  worker:['record_fact','node_detail','record_hypothesis','list_hypotheses','submit_hypothesis_result','resolve_follow_up'],
  mainagent:['graph_overview','list_facts','node_detail','add_hint','record_hypothesis','list_hypotheses','dispatch_hypothesis','add_intent','resume_intent','stop_queued_intent','resolve_follow_up','set_goals','set_constraints','record_fact','resolve_goal','expand_digest'],
  goals:['set_goals','set_constraints'],
};
export function registerGraphTools(pool:Pool,graph:ExplorationService,notify:(taskId:number)=>void,revive?:(taskId:number)=>Promise<void>,completed?:(taskId:number)=>void):void{
  const hypotheses=new TaskHypotheses(pool,notify);
  const plannerReads=new PlannerReads(pool);
  const task=(ctx:ToolContext)=>{if(!ctx.taskId)throw new Error('需要任务上下文');return ctx.taskId;};
  const specs:ToolSchema[]=[];
  const add=(key:string,description:string,schema:Record<string,unknown>,execute:ToolSchema['execute'])=>specs.push({key,description,schema,params:{},required:[],execute});
  const hypothesisFields={statement:str,context_key:str,surface:{type:'string',description:'可选的绝对HTTP(S)应用或接口URL，用于核对执行回执；相对路径、文件或业务对象放在context_key/validation_plan，省略surface。'},validation_plan:str,acceptance_criteria:str,rejection_criteria:str,basis_evidence_ids:idArray,request_quote:str,assignment:{type:'string',enum:['current','queued']}};
  add('record_hypothesis','将执行中有依据的待验证假设登记并实际分配：Worker默认在当前运行意图继续，或用queued进入正常队列；Planner/Main进入队列。需真实线索或原始请求引用、验证计划及成立/未复现标准。登记和派发都不等于已执行或验收。',obj(hypothesisFields,['statement','context_key','validation_plan','acceptance_criteria','rejection_criteria']),async(p,ctx)=>hypotheses.record(task(ctx),p as unknown as HypothesisInput,ctx));
  add('list_hypotheses','列出本任务假设的真实入队、执行回执、验收及受阻状态；当前Worker可按intent_id读取所接手的验证要求，可用hypothesis_ids展开指定假设。筛选仅影响本次读取，不改变任务的完整待验证集合。',obj({intent_id:integer,hypothesis_ids:idArray}),async(p,ctx)=>{
    const result=await hypotheses.list(task(ctx),p.intent_id?Number(p.intent_id):undefined);
    if(!Array.isArray(p.hypothesis_ids))return result;
    const selected=new Set(p.hypothesis_ids.map(Number));return {...result,items:result.items.filter(row=>selected.has(Number(row.id)))};
  });
  add('dispatch_hypothesis','原验证意图结束且假设未验收时，显式重派给新意图或已有可执行意图；绑定新revision防止旧会话提交，不重复派发仍在运行或排队的验证。',obj({hypothesis_id:integer,revision:integer,intent_id:integer},['hypothesis_id','revision']),async(p,ctx)=>hypotheses.dispatch(task(ctx),p as unknown as {hypothesis_id:number;revision:number;intent_id?:number},ctx));
  add('submit_hypothesis_result','当前验证Worker提交假设结果。必填字段：hypothesis_id、revision、verdict、summary、execution_ids；verdict 必须填在 verdict 字段（confirmed/not_reproduced/blocked），不要只写在 summary 里。confirmed/not_reproduced需1–16条本次实际发起目标请求的执行回执（http_request/浏览器/带URL的curl；本地grep/python等不含请求地址的分析回执不计入surface匹配，surface是具体文件时直接引用读取该文件的请求回执即可，不要凑额外请求），以及新的observed基线/验证/负对照三个不同事实（同一执行回执可支撑多个事实；surface 允许同源支撑请求，如为/vuln抓取/assets/*.js）；blocked需实际检查缺失条件的回执和新事实，保留未解决。三个事实必须在所引用执行回执完成之后 record_fact 取得；失败时按报错列出的无效回执/无效事实原因修正，不要盲试id。不得用原假设、旧事实或管理工具自证。',obj({hypothesis_id:integer,revision:integer,verdict:{type:'string',enum:['confirmed','not_reproduced','blocked']},summary:str,baseline_id:integer,proof_id:integer,control_id:integer,execution_ids:{...idArray,maxItems:16},blocker_evidence_ids:idArray},['hypothesis_id','revision','verdict','summary','execution_ids']),async(p,ctx)=>hypotheses.submit(task(ctx),p as unknown as HypothesisResultInput,ctx));
  const intentFields={validation_hypothesis:obj(hypothesisFields,['statement','context_key','validation_plan','acceptance_criteria','rejection_criteria']),validation_contract:obj({surface:str,action:str,invariant:str,identity_context:str},['surface','action','invariant','identity_context']),scenario_id:{...integer,description:'business_logic 派单必填：save_logic_scenario 保存的场景 id，必须与 business_system_id 成对提供。'},branch_key:str,summary:str,asset_ids:idArray,parent_ids:idArray,follow_up_ids:idArray,priority:integer,test_key:str,hypothesis:str,stop_condition:str,new_evidence_ids:idArray,recheck:obj({kind:{type:'string',enum:['validation_gap','method_change','context_change']},reason:str,next_step:str,evidence_ids:idArray},['kind','reason','next_step']),fingerprint_observation_ids:{...idArray,maxItems:20},poc_candidate_ids:{...idArray,maxItems:20},business_system_id:{...integer,description:'business_logic 派单必填：业务场景所属系统 id（与 scenario_id 成对使用，取 strategy_context 的 scenarios 或 save_logic_scenario 返回值）。'},depends_on:idArray,requires_capabilities:idArray,
    decision:{type:'object',description:'可选调度增强，不是必填项。仅当本任务已有 kind=fact、state=confirmed、assessment_state=active 且 payload.confidence=observed 的真实事实可引用时才填写；任务尚无 observed 事实时请省略整个 decision 字段，不要传空 basis_fact_ids，也不要用 origin 任务起点、假设、intent、goal 或 inferred 节点 id 充数。',additionalProperties:false,properties:{question:{type:'string',maxLength:500},expected_signal:{type:'string',maxLength:600},information_gain:{type:'integer',minimum:0,maximum:3},estimated_seconds:{type:'integer',minimum:1,maximum:3600},basis_fact_ids:{...idArray,minItems:1,maxItems:8,description:'仅填本任务仍有效的 observed 事实节点 id（kind=fact, confidence=observed, state=confirmed）；没有真实依据时不要填写 decision。'}},required:['question','expected_signal','information_gain','estimated_seconds','basis_fact_ids']}};
  const factFields={validation_hypothesis:obj(hypothesisFields,['statement','context_key','validation_plan','acceptance_criteria','rejection_criteria']),summary:str,detail:str,evidence:str,confidence:str,intent_id:id,
    asset_ids:{...idArray,description:'可选。提供 validation.tool_call_ids 时建议省略 asset_ids，由宿主按回执实际请求 URL 自动匹配本任务资产并计入覆盖；显式传入 asset_ids 时才会逐一严格校验，且只能列出引用回执实际请求并命中的资产（取 list_assets 返回项 id，不是探索节点 id、url、域名或 finding id）。计分/提交、records/清单查询、负对照或随机路径回执不代表目标业务资产已实测；只做资料查阅、图谱读写或未命中目标的请求不要填 asset_ids 或 validation。'},
    claim:obj({context_key:str,subject:str,predicate:str,value:{}},['context_key','subject','predicate','value']),follow_up:obj({question:str,next_step:str},['question','next_step']),
    validation:{...obj({tool_call_ids:{...idArray,minItems:1,maxItems:16,description:'实际对目标发起请求的执行工具回执编号，取该回执末行「执行回执 tool_call_id=N」中的 N。只收真实执行工具的回执；list_/read_/record_ 等导航与记账工具、后台运行中或已失败的调用都不算。'}},['tool_call_ids']),description:'仅当本事实要计入实测覆盖时提供。可只传 validation.tool_call_ids 而省略 asset_ids，由宿主按回执实际请求 URL 自动匹配任务资产并计入覆盖；显式传 asset_ids 时两者必须匹配。不带 validation 的事实只作为观察记录。'},
    poc_candidate_ids:{...idArray,maxItems:20},hunt_source_ids:{type:'array',maxItems:20,items:{type:'string',pattern:'^[0-9a-fA-F-]{36}$'}}};
  const batch=(key:string,fields:Record<string,unknown>,required:string[],fn:(taskId:number,p:GraphPayload,ctx:ToolContext)=>Promise<number>,message:(id:number)=>string,describe?:(id:number,item:GraphPayload)=>Record<string,unknown>)=>
    async(p:GraphPayload,ctx:ToolContext)=>{
      const taskId=task(ctx),items=Array.isArray(p[key])&&p[key].length?p[key] as GraphPayload[]:[p];
      const isBatch=Array.isArray(p[key])&&(p[key] as unknown[]).length>0,ids:number[]=[],errors:Record<string,string>={};
      for(let i=0;i<items.length;i++){if(ctx.signal?.aborted)throw new Error('运行已取消');try{ids.push(await fn(taskId,{...(p.intent_id?{intent_id:p.intent_id}:{}),...items[i]!},ctx));}catch(e){ids.push(0);errors[String(i)]=e instanceof Error?e.message:String(e);}}
      if(!isBatch){if(errors['0'])throw new Error(errors['0']);return describe?{message:message(ids[0]!),...describe(ids[0]!,items[0]!)}:message(ids[0]!);}
      return {ids,...(describe?{items:items.map((item,i)=>({id:ids[i]!,...(ids[i]?describe(ids[i]!,item):{})}))}:{}),...(Object.keys(errors).length?{errors}:{})};
    };
  const batched=(field:string,fields:Record<string,unknown>,required:string[])=>obj({...fields,[field]:{type:'array',items:obj(fields,required)}});
  add('add_intent','生成探索方向并连入 frontier。parent_ids 仅允许本任务或直接关联任务的 fact/finding；留空连接 origin fact。已验收方向有具体验证缺口、方法或上下文变化时可提交recheck，不要求先产生结束后新证据；相同复核幂等去重。decision 为可选字段：仅当本任务已有 observed 事实可引用时才填写，basis_fact_ids 只能填这些事实 id；尚无 observed 事实或事实仍为 inferred 时请省略 decision（不要传空数组或用 origin/假设/id 占位）。提交前先查看 open/running 意图（含泛化任务意图）的摘要与进展，已有意图覆盖同一接口/资产/身份时不要重复派发；若返回 overlap_warnings 或重复方向错误，请合并、收窄或复用现有意图。recheck.evidence_ids 引用且仍待解决、或原接手意图已停止的待跟进问题会随新意图创建自动交接，由该意图 Worker 在取得新证据后 resolve_follow_up。',batched('intents',intentFields,['summary']),async(p,ctx)=>{
    const items=Array.isArray(p.intents)&&p.intents.length?p.intents as GraphPayload[]:[p];
    const results:unknown[]=[],errors:Record<string,string>={};
    for(let i=0;i<items.length;i++){if(ctx.signal?.aborted)throw new Error('运行已取消');try{results.push(await graph.submitIntent(task(ctx),items[i]!,{viaAgent:true,allowCompleted:ctx.agentKey==='mainagent',author:ctx.agentKey,planningToken:ctx.planningToken}));}catch(error){results.push(null);errors[String(i)]=error instanceof Error?error.message:String(error);}}
    if(!Array.isArray(p.intents)&&errors['0'])throw new Error(errors['0']);
    const result=Array.isArray(p.intents)?{ids:results.map(r=>r?(r as {id:number}).id:0),results,...(Object.keys(errors).length?{errors}:{})}:results[0];
    if(ctx.agentKey==='mainagent'){await revive?.(task(ctx));notify(task(ctx));}return result;
  });
  add('resume_intent','接续本任务未完成意图，保留检查点；不要求结束后新增证据。只在任务仍运行时生效，不自动恢复人工暂停或终态任务。',obj({intent_id:integer,reason:str,next_step:str,evidence_ids:idArray,follow_up_ids:idArray},['intent_id','reason','next_step']),async(p,ctx)=>{
    if(!['planner','mainagent'].includes(ctx.agentKey))throw new Error('仅任务规划者或主Agent能决定续作');
    const result=await graph.resumeIntent(task(ctx),Number(p.intent_id),{reason:String(p.reason??''),next_step:String(p.next_step??''),evidence_ids:p.evidence_ids as number[]|undefined,follow_up_ids:p.follow_up_ids as number[]|undefined},ctx.agentKey);notify(task(ctx));return result;
  });
  add('stop_queued_intent','明确停止尚未认领的 open 排队工作并记录理由，例如依赖已无法满足；仅适用于 open 且未认领的意图，running/paused 意图不能由此工具停止，应等待正常收口，不要重复调用。停止后仍进入未完成复审，不等于验收完成。',obj({intent_id:integer,reason:str},['intent_id','reason']),async(p,ctx)=>{
    if(!['planner','mainagent'].includes(ctx.agentKey))throw new Error('仅规划者或主Agent能处置排队工作');
    return graph.stopQueuedIntent(task(ctx),Number(p.intent_id),String(p.reason??''));
  });
  add('resolve_follow_up','以实际证据回答或说明无需继续的待跟进问题，pending与dispatched均须解决。Worker只能回答当前意图接手、产生或 recheck.evidence_ids 引用的待跟进问题；派发、工作停止或验收不会自动关闭问题。',obj({fact_id:integer,reason:str,evidence_ids:idArray},['fact_id','reason','evidence_ids']),async(p,ctx)=>{
    if(!['planner','mainagent','worker'].includes(ctx.agentKey))throw new Error('仅规划者、主Agent或当前Worker能解决待跟进问题');
    if(ctx.agentKey==='worker'&&!ctx.intentId)throw new Error('Worker缺少当前意图归属');
    return graph.resolveFollowUp(task(ctx),Number(p.fact_id),String(p.reason??''),p.evidence_ids as number[],ctx.agentKey==='worker'?ctx.intentId:undefined);
  });
  add('confirm_completion_review','确认本轮宿主提供的结案复审。逐目标提交goal_reviews，对照用户原话、验收依据和未解决事项；能继续时应派发或resume_intent。条件不足会暂停，不会伪装为目标达成。',obj({token:str,reason:str,evidence_ids:idArray,goal_reviews:{type:'array',items:obj({goal_id:integer,request_quote:str,acceptance:str,evidence_ids:idArray,unresolved_items:{type:'array',items:str}},['goal_id','request_quote','acceptance','evidence_ids','unresolved_items'])},validation_dispositions:{type:'array',items:obj({finding_id:integer,evidence_version:integer,reason:str,evidence_ids:idArray},['finding_id','evidence_version','reason','evidence_ids'])},dispositions:{type:'array',items:obj({intent_id:integer,action:{type:'string',enum:['abandon']},reason:str},['intent_id','action','reason'])}},['token','reason','evidence_ids','goal_reviews']),async(p,ctx)=>{
    if(ctx.agentKey!=='planner'||!ctx.completionReviewToken||p.token!==ctx.completionReviewToken)throw new Error('只能确认宿主在当前规划轮提供的结案复审，不得自行刷新或借用其他轮次token');
    const result=await confirmCompletionReview(pool,task(ctx),p as unknown as Parameters<typeof confirmCompletionReview>[2]);notify(task(ctx));return result;
  });
  add('record_fact','记录真实探索结论、证据和置信度，intent → yields → fact。要让事实计入资产实测覆盖，提供 validation.tool_call_ids（实际请求目标的执行回执编号）即可，建议省略 asset_ids：宿主会按回执实际请求 URL 自动匹配本任务资产并计入覆盖；只有需要显式指定资产时才传 asset_ids，此时严格校验每个资产必须被某条引用回执命中。计分/提交回执、records/清单查询回执、负对照或随机路径回执不会自动匹配目标业务资产，如无其他真实请求请省略 validation 作为观察记录。',batched('facts',factFields,['summary']),batch('facts',factFields,['summary'],(t,p,ctx)=>{if(ctx.agentKey==='worker'&&p.intent_id&&Number(p.intent_id)!==ctx.intentId)throw Error('Worker只能向当前意图记录事实');return graph.recordFact(t,p,ctx.agentKey,Number(p.intent_id)||ctx.intentId||0);},n=>`fact recorded: ${n}`,(id,item)=>{
    const hasAsset=Array.isArray(item.asset_ids)&&item.asset_ids.some((v:unknown)=>Number.isSafeInteger(Number(v))&&Number(v)>0),hasValidation=item.validation!==undefined;
    if(hasAsset&&hasValidation)return {fact_id:id,coverage:'counted'};
    if(!hasAsset&&hasValidation)return {fact_id:id,coverage:'auto_matched',note:'未提供 asset_ids：宿主已按 validation.tool_call_ids 的实际请求目标自动匹配本任务资产；未命中任何任务资产时仅作为观察记录。'};
    if(!hasAsset&&!hasValidation)return {fact_id:id,coverage:'observation',note:'该事实已记录为观察，未计入实测覆盖（未提供 validation）。要计入覆盖请引用实际请求目标的执行回执编号。'};
    return {fact_id:id,coverage:'not_counted',note:'已提供 asset_ids 但缺少 validation.tool_call_ids，未计入实测覆盖：请引用实际请求该资产的执行回执编号，或只保留 validation 让宿主自动匹配。'};
  }));
  const goalFields={text:str,vulnclass:str,objective_type:{type:'string',enum:['coverage','finding']}};
  add('set_goals','新增最终可核验目标。目标不是攻击步骤，调用 prove_goal 以事实/发现证明达成。',batched('goals',goalFields,['text']),async(p,ctx)=>{
    const result=await batch('goals',goalFields,['text'],(t,v,c)=>graph.addGoal(t,v,c.agentKey==='mainagent'?'human':c.agentKey),n=>`goal created: ${n}`)(p,ctx);
    if(ctx.agentKey==='mainagent')await revive?.(task(ctx));return result;
  });
  const constraints={text:str,type:{type:'string',enum:['allow','deny']},source:obj({kind:{type:'string',enum:['user']},reference:str,quote:str},['kind','reference','quote'])};
  add('set_constraints','只登记用户明确规定的 allow/deny 操作约束。',batched('constraints',constraints,['text']),batch('constraints',constraints,['text'],(t,v,c)=>graph.addConstraint(t,v,c.agentKey),n=>`constraint created: ${n}`));
  const hintFields={text:str,asset_ids:idArray,traffic_refs:{type:'array',items:obj({traffic_id:str,role:{type:'string',enum:['baseline','proof','verification','supporting']},note:str},['traffic_id'])}};
  add('add_hint','把人类战略提示挂到探索图并唤醒规划者。',batched('hints',hintFields,['text']),async(p,c)=>graph.addHints(task(c),p,c.signal));
  add('prove_goal','用有效observed事实/发现证明一个目标并置met；普通任务全部met后仍需宿主逐目标结案复审，持续挖掘任务继续其他方向。',obj({goal_id:id,evidence_id:id,reason:str},['goal_id','evidence_id']),async(p,ctx)=>{
    const t=task(ctx),r=await graph.proveGoal(t,Number(p.goal_id),Number(p.evidence_id));
    if(r.completed)completed?.(t);
    return `goal ${p.goal_id} marked met${r.completed?`；本任务所有 ${r.goals} 个目标已通过验收与复审，任务完成`:r.allMet?'；阶段目标已标记；持续挖掘任务继续覆盖，普通任务仍需逐目标结案复审及在途验证、受管清理和知识审阅':''}`;
  });
  add('resolve_goal','记录测试阴性或条件不足，必须引用实际事实；不标记漏洞已证实。',obj({goal_id:integer,evidence_id:integer,outcome:{type:'string',enum:['tested_negative','blocked']},reason:str},['goal_id','evidence_id','outcome','reason']),async(p,ctx)=>{
    await graph.resolveGoal(task(ctx),Number(p.goal_id),Number(p.evidence_id),String(p.outcome),String(p.reason));
    return {goal_id:p.goal_id,outcome:p.outcome,achieved:false};
  });
  add('goal_met','请求结束整个任务；必须所有目标真正达成、逐目标结案复审已确认且无未完成工作。不用于结束本轮规划。',obj({reason:str},['reason']),async(p,ctx)=>{
    if((await pool.query('SELECT execution_mode FROM tasks WHERE id=$1',[task(ctx)])).rows[0]?.execution_mode==='continuous')throw new Error('持续挖掘任务不能用 goal_met 结束；继续覆盖或用 finish_discovery 提交证据化覆盖审查');
    const done=await completeAchievedTask(pool,task(ctx));if(done)completed?.(task(ctx));notify(task(ctx));return done?'acknowledged: goal marked met':'completion deferred: goals are not all met, or unfinished work / pending verification / completion review remains';
  });
  add('finish_discovery','持续挖掘任务确无可执行新方向时提交覆盖审查；未完成意图须逐项在dispositions说明放弃理由，pending和dispatched问题必须先以证据解决。',obj({reason:str,evidence_ids:idArray,dispositions:{type:'array',items:obj({intent_id:integer,action:{type:'string',enum:['abandon']},reason:str},['intent_id','action','reason'])},coverage:{type:'array',items:obj({area:str,outcome:{type:'string',enum:['tested','blocked','not_applicable']},reason:str},['area','outcome','reason'])}},['reason','evidence_ids','coverage']),async(p,ctx)=>{await requestDiscoveryFinish(pool,task(ctx),String(p.reason??''),p.evidence_ids as number[],p.coverage,p.dispositions as import('../tasks/completion-review.ts').CompletionDisposition[]|undefined);notify(task(ctx));return '覆盖审查已提交；宿主将在本轮成功完成并核对知识审阅后判定结束。';});
  add('graph_overview','任务目标、提示、开放/执行中意图、结论和血缘概览。',obj({}),async(_p,c)=>graph.overview(task(c)));
  add('list_goals','列本任务目标节点与 open/met 状态。',obj({}),async(_p,c)=>graph.nodes(task(c),'goal'));
  const conditionalRead={known_version:{type:'string',description:'上次返回的read_version或read_nodes单项version；仅正文仍在当前模型上下文且实际数据、来源和关系未变化时可省略重复正文。'},force_full:{type:'boolean',description:'始终返回完整正文，不使用条件省略。'}};
  add('list_facts','分页列本任务及直接关联任务事实，返回 facts/total/has_more/next_before。Planner可用known_version条件读取；unchanged=true仅省略当前上下文已有的本页正文，分页和未读内容仍需核对。',obj({limit:integer,before:integer,q:str,...conditionalRead}),async(p,c)=>c.agentKey==='planner'&&c.plannerReads?plannerReads.facts(task(c),p,c.plannerReads):graph.facts(task(c),p));
  add('node_detail','按探索节点 id 读取完整内容，直接关联任务只读。Planner可用known_version条件读取；force_full始终重读完整正文。',obj({id,...conditionalRead},['id']),async(p,c)=>{
    if(Number(p.id)<=0)throw new Error('id 必填');
    const n=c.agentKey==='planner'&&c.plannerReads?await plannerReads.node(task(c),Number(p.id),c.plannerReads,p):await new FindingReads(pool).node(task(c),Number(p.id));if(!n)throw new Error(`未找到探索节点 ${p.id}。若你想查的是资产，请用 list_assets / asset_neighbors（资产与探索节点是不同的 id 空间，资产 id 不能传给 node_detail）。`);return n;
  });
  add('read_nodes','Planner一次读取1至32个探索节点及可见关系。返回nodes逐项列出id/version/status：full含node与relations，unchanged表示相同版本正文仍在当前模型上下文，not_found/error不影响其他项。不是事实分页或完成验收；force_full始终重读完整正文。',obj({nodes:{type:'array',minItems:1,maxItems:32,items:obj({id,...conditionalRead},['id'])},force_full:{type:'boolean'}},['nodes']),async(p,c)=>{
    if(c.agentKey!=='planner')throw new Error('read_nodes仅供探索规划师使用');
    const requests=(p.nodes as Record<string,unknown>[]).map(n=>({id:Number(n.id),known_version:typeof n.known_version==='string'?n.known_version:undefined,force_full:n.force_full===true}));
    return plannerReads.nodes(task(c),requests,c.plannerReads,p.force_full===true);
  });
  add('expand_digest','展开冷区 digest 的成员及完整节点。',obj({id},['id']),async(p,c)=>graph.expandDigest(task(c),Number(p.id)));
  const completionSchema=specs.find(s=>s.key==='confirm_completion_review')!.schema!;
  (completionSchema.properties as Record<string,unknown>).hypothesis_dispositions={type:'array',items:obj({hypothesis_id:integer,revision:integer,reason:str,evidence_ids:idArray},['hypothesis_id','revision','reason','evidence_ids'])};
  for(const s of specs)registerTool(s);
}
