import {specialistAdmission,validationContract} from '../strategic/admission.ts';
import {isSpecialist} from '../strategic/settings.ts';
import {ExplorationValues} from '../strategic/scoring.ts';
import {validatePocReferences,pocEvent} from '../pocs/lifecycle.ts';
import {markFindingPaths} from './paths.ts';
/** Durable finding snapshots. All writes belong to the host's
 * task context; related task nodes are a live, read-only view, never claimable. */
import type { Pool, PoolClient } from 'pg';
import {PlannerOverview} from './planner-overview.ts';
import {detectIntentOverlap,formatOverlapSubject} from './intent-overlap.ts';
import {constraintSource} from './constraint-provenance.ts';
import {normalizeRefs} from '../findings/evidence.ts';
import {parseClaim,recordClaim} from '../findings/claim-graph.ts';
import {ingestLegacyClaim} from '../reasoning/store.ts';
import {swarmDepositForFact} from '../swarm/service.ts';
import {goTrim} from '../assets/asset-match.ts';
import {AssetsService} from '../assets/service.ts';
import {directExplorationScope} from './scope.ts';
import {finishAchievedTask} from '../tasks/completion.ts';
import {recordAssetTestEvidence} from '../assets/test-evidence.ts';
import {attachIntentHypothesis,adoptRecheckHypothesis,pendingHypotheses,type HypothesisInput,type HypothesisRecord} from '../tasks/hypotheses.ts';
import {settleBlockedIntentIfResolved} from '../tasks/obligations.ts';
import {createHash} from 'node:crypto';
const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical=(value:unknown)=>String(value??'').normalize('NFKC').trim().replace(/\s+/g,' ');

export interface GraphNode {
  id: string; task_id: string; exploration_id: string; kind: string;
  payload: Record<string, unknown>; priority: number; state: string; origin: string | null;
  delete_reason: string | null; blocked_reason?: string | null; created_at: Date; attempts?:number; assessment_state?:string; source_task_id?: string; inherited?: boolean;
}
export type GraphPayload = Record<string, unknown>;
export interface IntentSubmission {id:number;outcome:'created'|'reused';state:string;resume_required:boolean;hypothesis_id?:number;hypothesis_revision?:number;next_action?:string;overlap_warnings?:string[]}
const ids = (v: unknown): number[] => Array.isArray(v) ? [...new Set(v.map(Number).filter(n => Number.isSafeInteger(n) && n>0))] : [];
export const nodeDTO = (n: GraphNode) => ({ id:String(n.id), type:n.kind, payload:JSON.stringify(n.payload), priority:n.priority,attempts:n.attempts??0,
  state:n.state,assessment_state:n.assessment_state??'active', origin:n.origin ?? '', ts:new Date(n.created_at).toISOString().replace(/\.\d{3}Z$/, 'Z'),
  ...(n.blocked_reason ? {blocked_reason:n.blocked_reason}:{}), ...(n.delete_reason ? {delete_reason:n.delete_reason}:{}), ...(n.inherited ? {source_task_id:String(n.source_task_id), inherited:true}:{}) });
export const goalDTO = (n: GraphNode) => ({id:String(n.id), text:String(n.payload.text ?? ''), state:n.state,
  ...(n.payload.resolution?{resolution:n.payload.resolution}:{}),...(n.payload.objective_type?{objective_type:n.payload.objective_type}:{}),
  ...(n.payload.vulnclass ? {vulnclass:n.payload.vulnclass}:{}), ...(n.origin ? {origin:n.origin}:{}), ts:nodeDTO(n).ts});
const edgeDTO = (e: {src_id:unknown; dst_id:unknown; rel:string}) => ({src:String(e.src_id), dst:String(e.dst_id), rel:e.rel});

export class ExplorationService {
  constructor(private readonly pool: Pool, private readonly notify: (taskId:number)=>void = ()=>{},private readonly notifyHint?:(taskId:number,texts:string[])=>void) {}
  private async reusedIntent(c:PoolClient,taskId:number,intent:{id:unknown;state:string}):Promise<IntentSubmission>{
    const result:IntentSubmission={id:Number(intent.id),outcome:'reused',state:intent.state,resume_required:['blocked','exhausted','stopped'].includes(intent.state)};
    if((await c.query('SELECT 1 FROM task_hypotheses WHERE task_id=$1 AND assigned_intent_id=$2',[taskId,intent.id])).rowCount){
      const hypothesis=(await pendingHypotheses(c,taskId)).find(row=>Number(row.assigned_intent_id)===Number(intent.id));
      if(hypothesis){result.hypothesis_id=Number(hypothesis.id);result.hypothesis_revision=Number(hypothesis.revision);result.next_action=hypothesis.state==='needs_revalidation'?'dispatch_hypothesis':'continue_assigned_intent';if(hypothesis.state==='needs_revalidation')result.resume_required=true;}
    }
    return result;
  }
  /** Capture structured hypotheses at their creation point, before a Worker can finish. */
  private async captureHypothesis(c:PoolClient,taskId:number,intentId:number,p:GraphPayload,author:string,basis:number[]=[]):Promise<HypothesisRecord|undefined>{
    const explicit=p.validation_hypothesis as HypothesisInput|undefined;
    if(!explicit&&!canonical(p.hypothesis))return;
    const task=(await c.query('SELECT status,paused,queued,goal,original_request FROM tasks WHERE id=$1',[taskId])).rows[0];
    // Explicitly reopened legacy work is captured when it is actually claimed.
    if(task?.status!=='running'||task.paused||task.queued)return;
    let surface='';try{const url=new URL(String((p.validation_contract as Record<string,unknown>|undefined)?.surface??''));if(['http:','https:'].includes(url.protocol))surface=url.href;}catch{/* Semantic or relative surfaces remain in the validation context. */}
    const input=explicit?{...explicit}:{
      statement:String(p.hypothesis),context_key:String(p.test_key||(p.validation_contract as Record<string,unknown>|undefined)?.surface||p.summary),
      surface,validation_plan:String(p.summary),
      acceptance_criteria:`实际观察支持该命题；${String(p.stop_condition||'按当前上下文取得基线、验证和对照结果')}`,
      rejection_criteria:`在所测上下文及对照条件下未复现该命题；${String(p.stop_condition||'记录实际检查范围与结果')}`,
    };
    if(!input.basis_evidence_ids?.length&&!input.request_quote){
      const found=basis.length?(await c.query(`SELECT n.id FROM exploration_nodes n WHERE n.task_id=$1 AND n.id=ANY($2::bigint[]) AND n.assessment_state='active' AND n.state='confirmed'
        AND ((n.kind='fact' AND n.payload->>'confidence'='observed' AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>''))
          OR (n.kind='finding' AND EXISTS(SELECT 1 FROM findings f WHERE f.node_id=n.id AND btrim(f.evidence)<>'')))`,[taskId,basis])).rows:[];
      if(found.length)input.basis_evidence_ids=found.map(row=>Number(row.id));
      else input.request_quote=String(task.original_request?.text||task.goal).slice(0,4000);
    }
    return attachIntentHypothesis(c,taskId,intentId,input,{taskId,agentKey:author,intentId:author==='worker'?intentId:undefined});
  }
  async captureClaimedHypothesis(taskId:number,intentId:number):Promise<void>{
    await this.transaction(taskId,async c=>{
      const intent=(await c.query("SELECT title,payload FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running'",[intentId,taskId])).rows[0];
      if(!intent||intent.payload?.source_hypothesis_id||(await c.query('SELECT 1 FROM task_hypotheses WHERE task_id=$1 AND assigned_intent_id=$2',[taskId,intentId])).rowCount)return;
      const basis=(await c.query("SELECT n.id FROM exploration_edges e JOIN exploration_nodes n ON n.id=e.src_id WHERE e.dst_id=$1 AND n.task_id=$2 AND n.kind IN('fact','finding')",[intentId,taskId])).rows.map(row=>Number(row.id));
      await this.captureHypothesis(c,taskId,intentId,{...intent.payload,summary:intent.payload?.summary||intent.title},'worker',basis);
    });
  }
  async transaction<T>(taskId:number, fn:(c:PoolClient, explorationId:number)=>Promise<T>,client?:PoolClient):Promise<T> {
    const c=client??await this.pool.connect();
    try {
      if(!client)await c.query('BEGIN');
      const r=await c.query('SELECT exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE',[taskId]);
      if (!r.rowCount) throw new Error('task not found');
      const eid=Number(r.rows[0].exploration_id);
      if (!eid) throw new Error('任务探索图未初始化');
      const result=await fn(c,eid);if(!client)await c.query('COMMIT');return result;
    } catch(e) {if(!client)await c.query('ROLLBACK');throw e;} finally {if(!client)c.release();}
  }
  async ensure(taskId:number):Promise<void> {
    const c=await this.pool.connect();
    try {
      await c.query('BEGIN');
      const r=await c.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE',[taskId]);
      if (!r.rowCount) throw new Error('task not found');
      const t=r.rows[0];let eid=Number(t.exploration_id);
      if (!eid) {
        eid=Number((await c.query('INSERT INTO explorations(goal,description) VALUES($1,$2) RETURNING id',[t.goal,t.description])).rows[0].id);
        await c.query('UPDATE tasks SET exploration_id=$2 WHERE id=$1',[taskId,eid]);
      }
      await c.query('UPDATE exploration_nodes SET exploration_id=$2 WHERE task_id=$1 AND exploration_id IS NULL',[taskId,eid]);
      if (!(await c.query("SELECT 1 FROM exploration_nodes WHERE exploration_id=$1 AND kind='fact' AND state='origin'",[eid])).rowCount)
        await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state,origin)
          VALUES($1,$2,'fact',$3,$4,'origin','system')`,[taskId,eid,t.goal,JSON.stringify({summary:t.goal,description:t.description ?? ''})]);
      await c.query('COMMIT');
    } catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  private async scopedNode(c:PoolClient,taskId:number,id:number,inherited=false):Promise<GraphNode|null> {
    const r=await c.query(`WITH ${directExplorationScope} SELECT n.*,s.task_id FROM exploration_nodes n
      JOIN scopes s ON s.exploration_id=n.exploration_id WHERE n.id=$2
      ${inherited?"AND (NOT s.inherited OR n.kind<>'intent' OR n.state IN('done','blocked','exhausted','stopped'))":"AND NOT s.inherited"}`,[taskId,id]);
    const n=r.rows[0] as GraphNode|undefined;
    return n ? {...n,...(Number(n.task_id)!==taskId?{inherited:true,source_task_id:n.task_id}:{})}:null;
  }
  private async add(c:PoolClient,taskId:number,eid:number,kind:string,payload:GraphPayload,state:string,origin:string,priority=0,anchors:number[]=[]):Promise<number> {
    const title=String(payload.summary ?? payload.text ?? '');
    const r=await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state,origin,priority)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,[taskId,eid,kind,title,JSON.stringify(payload),state,origin,priority]);
    const id=Number(r.rows[0].id);
    for(const asset of anchors) await c.query('INSERT INTO exploration_anchors(node_id,asset_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[id,asset]);
    await c.query(`INSERT INTO business_events(business_kind,business_id,event_type,payload)
      VALUES('task',$1,'exploration_node_created',$2)`,[String(taskId),JSON.stringify({id,kind,state})]);
    return id;
  }
  private async link(c:PoolClient,eid:number,from:number,rel:string,to:number):Promise<void> {
    await c.query('INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[eid,from,rel,to]);
  }
  private async origin(c:PoolClient,eid:number):Promise<number> {
    return Number((await c.query("SELECT id FROM exploration_nodes WHERE exploration_id=$1 AND kind='fact' AND state='origin' ORDER BY id LIMIT 1",[eid])).rows[0]?.id ?? 0);
  }
  private async dispatchFollowUps(c:PoolClient,taskId:number,references:number[],intentId:number):Promise<void>{
    for(const factId of references){
      const fact=(await c.query("SELECT payload->'follow_up' AS follow_up FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='fact' AND assessment_state='active'",[factId,taskId])).rows[0];
      if(!fact?.follow_up||!['pending','dispatched'].includes(fact.follow_up.state))throw new Error('follow_up_ids必须引用本任务尚未解决的问题事实');
      if(fact.follow_up.state==='dispatched'){
        if(Number(fact.follow_up.intent_id)===intentId)continue;
        const owner=(await c.query("SELECT state FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[Number(fact.follow_up.intent_id),taskId])).rows[0];
        if(owner&&['open','running','paused'].includes(owner.state))throw new Error('该问题已有活跃意图接手，请续作现有意图或先明确处置');
      }
      const target=(await c.query("SELECT state FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' FOR UPDATE",[intentId,taskId])).rows[0];
      if(target?.state!=='open')throw new Error('待跟进问题只能交给即将领取的工作；已运行的意图需先明确交接，不能仅凭复用ID认定接手');
      await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up}',(payload->'follow_up')||jsonb_build_object('state','dispatched','intent_id',$2::bigint,'assignment_history',COALESCE(payload#>'{follow_up,assignment_history}','[]'::jsonb)||jsonb_build_array(jsonb_build_object('intent_id',$2::bigint,'assigned_at',now())))),content_version=content_version+1,updated_at=now() WHERE id=$1",[factId,intentId]);
    }
  }
  async addIntent(taskId:number,p:GraphPayload,options:{viaAgent?:boolean;allowCompleted?:boolean;author?:string;planningToken?:string}={}):Promise<number> {
    return (await this.submitIntent(taskId,p,options)).id;
  }
  async submitIntent(taskId:number,p:GraphPayload,options:{viaAgent?:boolean;allowCompleted?:boolean;author?:string;planningToken?:string}={}):Promise<IntentSubmission> {
    if(!String(p.summary ?? '').trim()) throw new Error('summary 不能为空');
    return this.transaction(taskId,async(c,eid)=>{
      if(options.viaAgent&&!options.allowCompleted){const t=(await c.query("SELECT status,paused,(SELECT status FROM explorations WHERE id=$2) AS exploration_status FROM tasks WHERE id=$1",[taskId,eid])).rows[0];if(!['created','running'].includes(t.status)||t.paused||t.exploration_status==='achieved')throw new Error('任务已暂停或结束，不能继续委派意图');}
      const author=options.author||'planner';
      await specialistAdmission(c,taskId,author,options.planningToken);
      const contract=validationContract(p.validation_contract);
      if(isSpecialist(author)&&(!contract||!canonical(p.hypothesis)||!canonical(p.stop_condition)))throw Error('专项派单需要验证契约、假设及停止条件');
      if(author==='business_logic'){
        const scenarios=(await c.query('SELECT id,system_id FROM business_logic_scenarios WHERE task_id=$1 ORDER BY id',[taskId])).rows;
        const available=scenarios.length?scenarios.map(r=>`scenario_id=${r.id}→business_system_id=${r.system_id}`).join('、'):'无（请先用 save_logic_scenario 保存业务场景）';
        if(!p.scenario_id||!p.business_system_id)throw Error(`business_logic 派单必须同时提供 scenario_id 和 business_system_id（同一场景及其所属系统）。当前任务可用业务场景：${available}。请按 save_logic_scenario 返回的场景 id 与 system_id 成对填写。`);
        const chosen=scenarios.find(r=>Number(r.id)===Number(p.scenario_id));
        if(!chosen)throw Error(`scenario_id=${p.scenario_id} 不属于当前任务。当前任务可用业务场景：${available}`);
        if(Number(chosen.system_id)!==Number(p.business_system_id))throw Error(`business_system_id=${p.business_system_id} 与场景 #${p.scenario_id} 所属 system_id=${chosen.system_id} 不一致。当前任务可用业务场景：${available}`);
      }
      if(author==='counter_planner'&&!canonical(p.branch_key))throw Error('需要独立假设分支标识');
      if(author==='counter_planner'&&!(await c.query("SELECT 1 FROM strategy_reviews WHERE task_id=$1 AND role=$2 AND round_token=$3 AND phase='independent'",[taskId,author,options.planningToken])).rowCount)throw Error('先记录独立假设，再派单');
      const decision=p.decision as Record<string,unknown>|undefined;
      if(decision){
        if(!Number.isInteger(decision.information_gain)||Number(decision.information_gain)<0||Number(decision.information_gain)>3||!Number.isInteger(decision.estimated_seconds)||Number(decision.estimated_seconds)<1||Number(decision.estimated_seconds)>3600||!String(decision.question??'').trim()||String(decision.question).length>500||!String(decision.expected_signal??'').trim()||String(decision.expected_signal).length>600||!ids(decision.basis_fact_ids).length||ids(decision.basis_fact_ids).length>8)throw Error('决策依据、信息增益或成本估计无效；若当前任务尚无 observed 事实，请省略整个 decision 字段（不要传空 basis_fact_ids）');
        const basis=ids(decision.basis_fact_ids),valid=(await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[]) AND kind='fact' AND state='confirmed' AND assessment_state='active' AND payload->>'confidence'='observed'",[taskId,basis])).rows.length;
        if(valid!==basis.length){
          const available=(await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND state='confirmed' AND assessment_state='active' AND payload->>'confidence'='observed' ORDER BY id DESC LIMIT 8",[taskId])).rows.map((row:{id:unknown})=>Number(row.id));
          throw Error(available.length
            ?`决策依据必须是本任务仍有效的observed事实；当前可引用的 observed 事实 id：${available.join('、')}（origin 任务起点、假设/inferred 事实、意图、目标或 hint 都不能作为 basis_fact_ids）`
            :'决策依据必须是本任务仍有效的observed事实；当前任务还没有任何 observed 事实，请省略整个 decision 字段后重新提交（不要用 origin 任务起点、假设/inferred 事实或其它节点 id 充数）');
        }
      }
      const followUps=ids(p.follow_up_ids),parents=[...new Set([...ids(p.parent_ids),...ids(decision?.basis_fact_ids),...followUps])], anchors=ids(p.asset_ids);
      for(const parent of parents){const n=await this.scopedNode(c,taskId,parent,true);
        if(!n)throw new Error(`parent_id ${parent} 不存在于本任务或直接关联任务：parent_ids 必须是已存在的【事实(fact)/发现(finding)】节点 id；顶层全新方向请留空 parent_ids`);
        if((n as any).assessment_state&& (n as any).assessment_state!=='active')throw Error('依据已失效或待复核，请引用新的有效事实');
        if(!['fact','finding'].includes(n.kind))throw new Error(`parent_id ${parent} 是 "${n.kind}" 节点，不能作为意图锚点：意图只能锚在已确认的【事实(fact)/发现(finding)】上，不能挂在意图/目标/提示上；顶层全新方向请留空 parent_ids`);
      }
      if(p.business_system_id&&!(await c.query('SELECT 1 FROM task_business_models WHERE task_id=$1 AND system_id=$2',[taskId,Number(p.business_system_id)])).rowCount)throw new Error('business_system_id 必须是本任务已关联的系统');
      if(options.viaAgent&&anchors.length){
        let hits;try{hits=await new AssetsService(this.pool,'').checkAssetIds(taskId,anchors);}catch(error){throw new Error('资产拦截校验失败：'+(error as Error).message);}
        if(hits.length)throw new Error('意图「'+p.summary+'」绑定的资产未通过测试范围校验，请停止对相关资产进行测试：'+hits.map(h=>'\n - '+h.description).join(''));
      }
      const incomingHypothesis=!!p.validation_hypothesis||!!canonical(p.hypothesis);
      const identity=contract?[contract,[...anchors].sort((a,b)=>a-b)]:[canonical(p.test_key||p.summary),[...anchors].sort((a,b)=>a-b)];
      // A new verification question must not disappear behind an older done plan.
      const structured=p.validation_hypothesis as HypothesisInput|undefined;
      const key=fingerprint(incomingHypothesis?[identity,structured?[structured.statement,structured.context_key,structured.surface??'',structured.validation_plan,structured.acceptance_criteria,structured.rejection_criteria].map(canonical):canonical(p.hypothesis)]:identity);
      const previous=(await c.query("SELECT id,state,created_at,updated_at,payload FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND (payload->>'execution_fingerprint'=$2 OR (NOT payload ? 'execution_fingerprint' AND title=$3 AND NOT $4::boolean)) ORDER BY id DESC LIMIT 1",[taskId,key,String(p.summary),incomingHypothesis])).rows[0];
      const pocRefs=await validatePocReferences(c,taskId,p.poc_candidate_ids,true);
      const evidence=ids(p.new_evidence_ids),fingerprintRefs=ids(p.fingerprint_observation_ids);if(fingerprintRefs.length>20)throw new Error('指纹引用最多 20 条');if(fingerprintRefs.length){const refs=await c.query('SELECT o.id FROM fingerprint_observations o JOIN fingerprint_jobs j ON j.id=o.job_id JOIN fingerprint_materials m ON m.id=j.material_id WHERE m.task_id=$1 AND o.id=ANY($2::bigint[])',[taskId,fingerprintRefs]);if(refs.rowCount!==fingerprintRefs.length)throw new Error('指纹引用必须属于当前任务');}
      let recheck:Record<string,unknown>|undefined,recheckKey:string|undefined;
      if(p.recheck!==undefined){
        const review=p.recheck as Record<string,unknown>,reason=canonical(review?.reason),nextStep=canonical(review?.next_step),basis=ids(review?.evidence_ids);
        if(!['validation_gap','method_change','context_change'].includes(String(review?.kind))||reason.length<10||reason.length>2000||nextStep.length<10||nextStep.length>2000)throw new Error('复核需要明确kind、具体证据缺口/变化reason及不同的next_step（各10至2000字符）');
        if(basis.length){const found=await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[]) AND kind IN('fact','finding') AND assessment_state='active'",[taskId,basis]);if(found.rowCount!==basis.length)throw new Error('复核依据必须是本任务仍有效的事实/发现');}
        recheck={kind:review.kind,reason,next_step:nextStep,evidence_ids:basis};
        recheckKey=fingerprint([key,recheck]);
      }
      if(previous){
        if(['open','running','paused'].includes(previous.state)){
          if(previous.state!=='paused'){
            await this.captureHypothesis(c,taskId,Number(previous.id),p,author,parents);
            await this.dispatchFollowUps(c,taskId,followUps,Number(previous.id));
            for(const factId of followUps)await this.link(c,eid,factId,'derived_from',Number(previous.id));
          }
          return this.reusedIntent(c,taskId,previous);
        }
        if(recheck&&previous.state==='done'){
          const repeated=(await c.query("SELECT id,state FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND payload->>'recheck_fingerprint'=$2 ORDER BY id DESC LIMIT 1",[taskId,recheckKey])).rows[0];
          if(repeated)return this.reusedIntent(c,taskId,repeated);
          recheck.previous_intent_id=Number(previous.id);
        }else{
          if(!evidence.length)return this.reusedIntent(c,taskId,previous);
          const fresh=(await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[]) AND kind IN('fact','finding') AND assessment_state='active' AND created_at>$3 AND id<>ALL($4::bigint[])",[taskId,evidence,previous.updated_at,ids(previous.payload?.new_evidence_ids)])).rows;
          if(fresh.length!==evidence.length)throw new Error('重复探索需要新增的有效事实/发现，或明确提交验证缺口、方法变化、上下文变化的recheck；旧证据不能反复解锁同一重试');
        }
      }
      let overlapWarnings:string[]=[];
      if(options.viaAgent&&['planner','business_logic','counter_planner'].includes(author)){
        const activeRows=(await c.query(`SELECT n.id,n.state,n.origin,COALESCE(n.payload->>'summary',n.title,'') AS summary,
          COALESCE(n.payload->>'test_key','') AS test_key,COALESCE(n.payload->>'branch_key','') AS branch_key,
          COALESCE((SELECT string_agg(concat_ws(' ',sub.summary,left(COALESCE(sub.detail,''),240)),' ' ORDER BY sub.id DESC)
            FROM (SELECT id,summary,detail FROM activity WHERE node_id=n.id ORDER BY id DESC LIMIT 10) sub),'') AS activity
          FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind='intent' AND n.state IN('open','running','paused')`,[taskId])).rows;
        const taskContext=(await c.query("SELECT name,goal,COALESCE(original_request::text,'') AS original_request FROM tasks WHERE id=$1",[taskId])).rows[0];
        const historyRows=(await c.query(`SELECT COALESCE(payload->>'summary',title,'') AS summary,
          COALESCE((SELECT string_agg(concat_ws(' ',sub.summary,left(COALESCE(sub.detail,''),160)),' ' ORDER BY sub.id DESC)
            FROM (SELECT id,summary,detail FROM activity WHERE node_id=n.id ORDER BY id DESC LIMIT 2) sub),'') AS activity
          FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind='intent'
          ORDER BY updated_at DESC,id DESC LIMIT 30`,[taskId])).rows;
        const contextText=[taskContext?.name,taskContext?.goal,taskContext?.original_request].filter(Boolean).join('\n');
        const overlap=detectIntentOverlap({summary:String(p.summary??''),test_key:p.test_key==null?'':String(p.test_key),branch_key:p.branch_key==null?'':String(p.branch_key)},activeRows as Array<{id:number;state:string;origin?:string|null;summary:string;test_key?:string|null;branch_key?:string|null;activity?:string|null}>,{contextText,history:historyRows as Array<{summary?:string|null;activity?:string|null}>});
        if(overlap.hard)throw Error(`与${formatOverlapSubject(overlap.hard)}存在重复方向（共享关键词：${overlap.hard.shared.join('、')}）。请先查看该意图的进展或最近活动，复用其工作或等待其产出；若确属不同方向，请改为不重叠的对象、接口或验证方法后重新提交，不要在同一批接口/页面/身份上并行派发重复工作。`);
        overlapWarnings=overlap.warnings.map(hit=>`与${formatOverlapSubject(hit)}关键词重叠（${hit.shared.join('、')}），请确认不是重复方向；同一方向请复用现有意图。`);
      }
      await specialistAdmission(c,taskId,author,options.planningToken,true);
      const payload:GraphPayload={summary:p.summary,...(contract?{validation_contract:contract}:{}),...(isSpecialist(author)?{planning_token:options.planningToken}:{}),...(p.scenario_id?{scenario_id:Number(p.scenario_id)}:{}),...(p.branch_key?{branch_key:canonical(p.branch_key).slice(0,160)}:{}),...(p.business_system_id?{business_system_id:Number(p.business_system_id)}:{}),execution_fingerprint:key,...(options.author?{authored_by:options.author}:{}),...(anchors.length?{asset_ids:anchors}:{})};
      if(decision){payload.decision={question:String(decision.question),expected_signal:String(decision.expected_signal),information_gain:Number(decision.information_gain),estimated_seconds:Number(decision.estimated_seconds),basis_fact_ids:ids(decision.basis_fact_ids)};payload.decision_bonus=Math.min(2,Number(decision.information_gain)/Math.max(1,Number(decision.estimated_seconds)/60));}
      if(recheck){payload.recheck=recheck;payload.recheck_fingerprint=recheckKey;}
      if(pocRefs.length)payload.poc_candidate_ids=pocRefs;
      if(fingerprintRefs.length)payload.fingerprint_observation_ids=fingerprintRefs;
      for(const field of ['test_key','hypothesis','stop_condition'])if(canonical(p[field]))payload[field]=String(p[field]);
      if(p.validation_hypothesis)payload.validation_hypothesis=p.validation_hypothesis;
      if(evidence.length){
        for(const id of evidence){const ev=await this.scopedNode(c,taskId,id);if(!ev||!['fact','finding'].includes(ev.kind))throw new Error(`new_evidence_ids 必须是本任务的事实/发现：${id} ${ev?`实际为 ${ev.kind}`:'不存在或不属于本任务'}`);}
        payload.new_evidence_ids=evidence;
      }
      await c.query('SAVEPOINT capture_intent_hypothesis');
      const id=await this.add(c,taskId,eid,'intent',payload,'open','planner',Number(p.priority)||5,anchors);
      const hypothesis=await this.captureHypothesis(c,taskId,id,p,author,parents);
      if(hypothesis?.outcome==='reused'&&hypothesis.assigned_intent_id!==id){
        await c.query('ROLLBACK TO SAVEPOINT capture_intent_hypothesis');await c.query('RELEASE SAVEPOINT capture_intent_hypothesis');
        const owner=(await c.query('SELECT state FROM exploration_nodes WHERE id=$1 AND task_id=$2',[hypothesis.assigned_intent_id,taskId])).rows[0];
        if(!owner)throw new Error('已登记假设缺少执行负责人，请用dispatch_hypothesis重新分配');
        return {id:hypothesis.assigned_intent_id,outcome:'reused',state:owner.state,resume_required:hypothesis.assignment_state==='needs_revalidation'||['blocked','exhausted','stopped'].includes(owner.state),hypothesis_id:hypothesis.hypothesis_id,hypothesis_revision:hypothesis.revision,next_action:hypothesis.assignment_state==='needs_revalidation'?'dispatch_hypothesis':hypothesis.state==='resolved'?'already_accepted':'continue_assigned_intent'};
      }
      await c.query('RELEASE SAVEPOINT capture_intent_hypothesis');
      if(recheck){
        for(const factId of ids(recheck.evidence_ids)){
          const hypothesis=await adoptRecheckHypothesis(c,taskId,factId,id);
          if(hypothesis.outcome==='active')continue;
          const fact=(await c.query("SELECT payload->'follow_up' AS follow_up FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='fact' AND assessment_state='active' FOR UPDATE",[factId,taskId])).rows[0];
          let adopt=!!fact?.follow_up&&['pending','dispatched'].includes(fact.follow_up.state);
          if(adopt&&fact.follow_up.state==='dispatched'&&Number(fact.follow_up.intent_id)!==id){
            const owner=(await c.query("SELECT state FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[Number(fact.follow_up.intent_id),taskId])).rows[0];
            if(owner&&['open','running','paused'].includes(owner.state))adopt=false;
          }
          if(!adopt&&hypothesis.outcome!=='transferred')continue;
          await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up}',(payload->'follow_up')||jsonb_build_object('state','dispatched','intent_id',$2::bigint,'assignment_history',COALESCE(payload#>'{follow_up,assignment_history}','[]'::jsonb)||jsonb_build_array(jsonb_build_object('intent_id',$2::bigint,'assigned_at',now())))),content_version=content_version+1,updated_at=now() WHERE id=$1",[factId,id]);
        }
      }
      for(const prerequisite of ids(p.depends_on)){
        if(!(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[prerequisite,taskId])).rowCount)throw Error('depends_on必须为本任务意图');
        await c.query('INSERT INTO intent_dependencies(task_id,intent_id,prerequisite_intent_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[taskId,id,prerequisite]);
      }
      for(const capability of ids(p.requires_capabilities)){
        if(!(await c.query('SELECT 1 FROM task_capabilities WHERE id=$1 AND task_id=$2',[capability,taskId])).rowCount)throw Error('requires_capabilities必须为本任务能力');
        await c.query('INSERT INTO intent_dependencies(task_id,intent_id,capability_id,capability_revision) SELECT $1,$2,id,revision FROM task_capabilities WHERE id=$3 ON CONFLICT DO NOTHING',[taskId,id,capability]);
      }

      if(pocRefs.length)await pocEvent(c,taskId,'poc_intent_linked',{intent_id:id,candidate_ids:pocRefs,hypothesis:p.hypothesis,stop_condition:p.stop_condition});
      if(fingerprintRefs.length)await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'fingerprint_intent_linked',$2)",[String(taskId),JSON.stringify({intent_id:id,observation_ids:fingerprintRefs,hypothesis:p.hypothesis,stop_condition:p.stop_condition})]);
      if(p.business_system_id)await c.query('INSERT INTO intent_business_models(intent_id,task_id,system_id) VALUES($1,$2,$3)',[id,taskId,Number(p.business_system_id)]);
      if(!parents.length){const origin=await this.origin(c,eid);if(origin)parents.push(origin);}
      for(const parent of parents)await this.link(c,eid,parent,'derived_from',id);
      await this.dispatchFollowUps(c,taskId,followUps,id);
      return {id,outcome:'created',state:'open',resume_required:false,...(overlapWarnings.length?{overlap_warnings:overlapWarnings}:{})};
    });
  }
  /** Continue an unfinished execution. This is deliberately separate from
   * repeating an accepted result, so existing progress is a valid basis. */
  async resumeIntent(taskId:number,intentId:number,input:{reason:string;next_step:string;evidence_ids?:number[];follow_up_ids?:number[]},author='planner'):Promise<{id:number;outcome:'resumed'|'already_active';state:string}> {
    const reason=canonical(input.reason),nextStep=canonical(input.next_step);
    if(!reason||reason.length>2000||!nextStep||nextStep.length>2000)throw new Error('续作需要明确理由和下一步（各最多2000字符）');
    const result=await this.transaction(taskId,async(c)=>{
      const task=(await c.query('SELECT status,paused,queued FROM tasks WHERE id=$1',[taskId])).rows[0];
      if(task.status!=='running'||task.paused||task.queued)throw new Error('仅能在正在执行的任务内续作；不能自动恢复人工暂停或终态任务');
      const node=(await c.query("SELECT * FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' FOR UPDATE",[intentId,taskId])).rows[0];
      if(!node||(node.assessment_state??'active')!=='active')throw new Error('续作意图不存在或依据已失效');
      if(/^[0-9]+$/.test(String(node.payload?.verification_id??''))){
        const reviewable=(await c.query("SELECT 1 FROM finding_verifications v JOIN findings f ON f.id=v.finding_id WHERE v.id=$1 AND v.review_intent_id=$2 AND v.state IN('pending','running','needs_evidence') AND v.evidence_version=f.evidence_version",[Number(node.payload.verification_id),intentId])).rows[0];
        if(!reviewable)throw new Error('该复核意图对应的复核作业已完成、作废或已被新证据版本替代，无需续作；请直接核对最新发现与复核状态');
      }
      if(['open','running'].includes(node.state)){await this.dispatchFollowUps(c,taskId,ids(input.follow_up_ids),intentId);return {id:intentId,outcome:'already_active' as const,state:node.state};}
      const partial=node.state==='done'&&['partial','blocked','budget_limited','incomplete'].includes(node.payload?.worker_result?.outcome??node.payload?.worker_completion?.outcome);
      if(!['blocked','exhausted','stopped'].includes(node.state)&&!partial)throw new Error('仅能续作未完成意图；已验收完成的方向重新执行应使用add_intent并提供新增依据或明确recheck');
      const evidence=ids(input.evidence_ids);
      if(evidence.length){const found=await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[]) AND kind IN('fact','finding') AND assessment_state='active'",[taskId,evidence]);if(found.rowCount!==evidence.length)throw new Error('续作证据必须是本任务仍有效的事实/发现');}
      const continuation={reason,next_step:nextStep,evidence_ids:evidence,requested_by:author,previous_state:node.state,previous_attempt:Number(node.attempts),requested_at:new Date().toISOString()};
      await c.query(`UPDATE exploration_nodes SET state='open',blocked_reason=NULL,last_error=NULL,claimed_by=NULL,claimed_at=NULL,heartbeat_at=NULL,completed_at=NULL,
        payload=(payload-'completion_disposition'-'worker_result'-'worker_completion')||jsonb_build_object('continuation',$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1`,[intentId,JSON.stringify(continuation)]);
      await c.query('DELETE FROM task_completion_reviews WHERE task_id=$1',[taskId]);
      await this.dispatchFollowUps(c,taskId,ids(input.follow_up_ids),intentId);
      await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'intent_resumed',$2)",[String(taskId),JSON.stringify({intent_id:intentId,...continuation})]);
      return {id:intentId,outcome:'resumed' as const,state:'open'};
    });
    this.notify(taskId);return result;
  }
  async stopQueuedIntent(taskId:number,intentId:number,reason:string):Promise<{id:number;state:'stopped'}>{
    if(!canonical(reason)||reason.length>2000)throw new Error('停止排队工作需要明确理由（最多2000字符）');
    const result=await this.transaction(taskId,async(c)=>{
      const row=await c.query(`UPDATE exploration_nodes n SET state='stopped',blocked_reason='planner_deferred',last_error=$3,completed_at=now(),updated_at=now(),content_version=content_version+1
        FROM tasks t WHERE n.id=$1 AND n.task_id=$2 AND n.kind='intent' AND n.state='open' AND n.claimed_by IS NULL
        AND t.id=n.task_id AND t.status='running' AND NOT t.paused AND NOT t.queued AND t.deleted_at IS NULL RETURNING n.id`,[intentId,taskId,reason.trim()]);
      if(!row.rowCount){
        const target=(await c.query("SELECT state,claimed_by FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[intentId,taskId])).rows[0];
        if(!target)throw new Error(`意图 #${intentId} 不存在于本任务`);
        throw new Error(`stop_queued_intent 仅能停止尚未认领的 open 排队意图；意图 #${intentId} 当前 state=${target.state}${target.claimed_by?`，claimed_by=${target.claimed_by}`:''}。运行中意图不能由本工具停止，请等待其正常收口，不要重复调用 stop_queued_intent（Planner 无 kill_work 动作）`);
      }
      await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'intent_deferred',$2)",[String(taskId),JSON.stringify({intent_id:intentId,reason:reason.trim()})]);
      return {id:intentId,state:'stopped' as const};
    });this.notify(taskId);return result;
  }
  async resolveFollowUp(taskId:number,factId:number,reason:string,evidenceIds:number[],workerIntentId?:number):Promise<{id:number;state:'resolved';already_resolved?:boolean}>{
    const evidence=ids(evidenceIds);if(!canonical(reason)||reason.length>2000||!evidence.length)throw new Error('解决待跟进问题需要明确理由和有效证据');
    const result=await this.transaction(taskId,async(c)=>{
      const task=(await c.query('SELECT status,paused FROM tasks WHERE id=$1',[taskId])).rows[0];
      if(task.status!=='running'||task.paused)throw new Error('仅能在执行中的任务里解决待跟进问题');
      const fact=(await c.query("SELECT payload->'follow_up' AS follow_up,payload->'report_gap' AS report_gap,payload->'hypothesis' AS hypothesis,created_at::text AS created_at FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='fact' AND assessment_state='active' FOR UPDATE",[factId,taskId])).rows[0];
      const priorOwner=Number(fact?.follow_up?.intent_id)||0;
      if(!fact?.follow_up)throw new Error('问题不存在或尚未登记');
      if(fact.follow_up.state==='resolved')return {id:factId,state:'resolved' as const,already_resolved:true};
      if(!['pending','dispatched'].includes(fact.follow_up.state))throw new Error('问题不存在或已关闭');
      if(fact.hypothesis||(await c.query('SELECT 1 FROM task_hypotheses WHERE task_id=$1 AND fact_id=$2',[taskId,factId])).rowCount)throw new Error(`待验证假设#${factId}必须用submit_hypothesis_result提交实际执行与对照证据，不能用resolve_follow_up代替验收`);
      if(workerIntentId){
        const own=(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running' AND assessment_state='active'",[workerIntentId,taskId])).rowCount;
        const assigned=fact.follow_up.state==='dispatched'&&Number(fact.follow_up.intent_id)===workerIntentId;
        const produced=fact.follow_up.state==='pending'&&(await c.query("SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='yields'",[workerIntentId,factId])).rowCount;
        const recheck=(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running' AND assessment_state='active' AND payload->'recheck'->'evidence_ids' @> to_jsonb($3::bigint)",[workerIntentId,taskId,factId])).rowCount;
        if(!own||!assigned&&!produced&&!recheck){
          if(!own)throw new Error(`Worker只能回答当前运行意图接手或产生的问题：意图 #${workerIntentId} 当前不在运行或已收口`);
          throw new Error(`Worker只能回答当前运行意图接手或产生的问题：问题 #${factId} 当前归属意图 #${priorOwner||'未分配'}（state=${fact.follow_up.state}），当前意图 #${workerIntentId} 未接手该问题，不要跨意图回答`);
        }
      }
      const found=await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[]) AND assessment_state='active' AND (kind='finding' OR (kind='fact' AND state='confirmed' AND payload->>'confidence'='observed' AND (COALESCE(payload->>'evidence','')<>'' OR COALESCE(payload->>'detail','')<>'')))",[taskId,evidence]);
      if(found.rowCount!==evidence.length)throw new Error('解决问题必须引用本任务仍有效的实际观察/发现');
      if(fact.report_gap){
        const findingId=Number(fact.report_gap.finding_id),version=Number(fact.report_gap.evidence_version);
        if(!Number.isSafeInteger(findingId)||findingId<=0||!Number.isSafeInteger(version)||version<0)throw new Error('报告缺口来源无效');
        const finding=(await c.query('SELECT node_id FROM findings WHERE id=$1 AND task_id=$2 AND evidence_version=$3::integer',[findingId,taskId,version])).rows[0];
        if(!finding)throw new Error('报告核心缺口的证据版本已变化，须核对当前问题');
        const independent=await c.query(`SELECT n.id FROM exploration_nodes n
          WHERE n.task_id=$1 AND n.id=ANY($2::bigint[]) AND n.kind='fact' AND n.state='confirmed'
           AND n.assessment_state='active' AND n.payload->>'confidence'='observed'
           AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>'')
           AND (n.created_at>=$3::timestamptz OR EXISTS(
            SELECT 1 FROM exploration_edges e JOIN exploration_nodes owner ON owner.id=e.src_id
            WHERE e.dst_id=n.id AND e.rel='yields' AND owner.task_id=$1 AND owner.kind='intent' AND owner.assessment_state='active'
             AND n.payload#>>ARRAY['intent_attempts',owner.id::text]=owner.attempts::text
             AND (n.payload#>>ARRAY['intent_confirmed_at',owner.id::text])::timestamptz>=$3::timestamptz))
           AND NOT EXISTS(SELECT 1 FROM exploration_edges source JOIN exploration_edges proof ON proof.src_id=source.src_id AND proof.rel='yields'
            WHERE source.dst_id=$4 AND source.rel='yields' AND proof.dst_id=n.id)`,[taskId,evidence,fact.created_at,finding.node_id]);
        if(independent.rowCount!==evidence.length)throw new Error('报告核心缺口需问题提出后新取得或独立重确认的observed事实，不能用原发现、原执行者旧证据或报告文字自证');
      }
      if(workerIntentId){
        const current=await c.query(`SELECT DISTINCT n.id FROM exploration_nodes n JOIN exploration_edges e ON e.dst_id=n.id AND e.rel='yields'
         JOIN exploration_nodes owner ON owner.id=e.src_id WHERE n.task_id=$1 AND n.id=ANY($2::bigint[]) AND owner.id=$3::bigint
         AND (n.payload#>>ARRAY['intent_attempts',owner.id::text]=owner.attempts::text OR n.created_at>=owner.claimed_at
          OR (owner.attempts<=1 AND owner.claimed_at IS NULL AND n.created_at>=owner.created_at))`,[taskId,evidence,workerIntentId]);
        if(current.rowCount!==evidence.length)throw new Error('Worker回答问题必须引用当前意图当前attempt取得或重新确认的观察证据');
      }
      await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up}',(payload->'follow_up')||$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1",[factId,JSON.stringify({state:'resolved',reason:reason.trim(),evidence_ids:evidence})]);
      await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'follow_up_resolved',$2)",[String(taskId),JSON.stringify({fact_id:factId,reason:reason.trim(),evidence_ids:evidence})]);
      const candidates=new Set<number>();
      if(priorOwner>0)candidates.add(priorOwner);
      for(const r of (await c.query("SELECT DISTINCT src_id AS id FROM exploration_edges WHERE dst_id=$1 AND rel='yields'",[factId])).rows)candidates.add(Number(r.id));
      for(const r of (await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='blocked' AND payload->'blocked_on'->'follow_up_ids' @> to_jsonb($2::bigint)",[taskId,factId])).rows)candidates.add(Number(r.id));
      for(const candidate of candidates)if(candidate>0)await settleBlockedIntentIfResolved(c,taskId,candidate,`follow_up_resolved:${factId}`);
      return {id:factId,state:'resolved' as const};
    });if(!result.already_resolved)this.notify(taskId);return result;
  }
  async recordFact(taskId:number,p:GraphPayload,origin='worker',defaultIntent=0):Promise<number> {
    if(!String(p.summary ?? '').trim())throw new Error('summary 不能为空');
    const claim=parseClaim(p);
    return this.transaction(taskId,async(c,eid)=>{
      const intent=Number(p.intent_id)||defaultIntent;
      let attempt:number|undefined;
      if(intent){const n=await this.scopedNode(c,taskId,intent);if(!n||n.kind!=='intent')throw new Error('intent_id 必须是本任务的意图（关联任务意图只读）');if(n.state==='running'&&Number(n.attempts)>0)attempt=Number(n.attempts);}
      const pocRefs=await validatePocReferences(c,taskId,p.poc_candidate_ids);
      // 漏洞资料引用：可选，只记录"参考了哪条"，不代表已验证
      let huntRefs: string[] = [];
      if (p.hunt_source_ids !== undefined) {
        const raw = p.hunt_source_ids;
        if (!Array.isArray(raw) || raw.length > 20 || raw.some(v => typeof v !== 'string' || !/^[0-9a-fA-F-]{36}$/.test(v))) {
          throw new Error('hunt_source_ids 必须是最多 20 个来源 UUID');
        }
        huntRefs = [...new Set(raw as string[])];
        if (huntRefs.length) {
          const found = await c.query('SELECT id FROM hunt_sources WHERE task_id=$1 AND id=ANY($2::uuid[])', [taskId, huntRefs]);
          if (found.rowCount !== huntRefs.length) throw new Error('hunt_source_ids 必须属于当前任务');
        }
      }
      const payload:GraphPayload={summary:p.summary,...(claim?{claim}:{}),...(pocRefs.length?{poc_candidate_ids:pocRefs}:{}),
        ...(huntRefs.length?{hunt_source_ids:huntRefs}:{})};
      for(const key of ['detail','evidence','confidence'])if(String(p[key] ?? '').trim())payload[key]=p[key];
      if(p.follow_up!==undefined){
        const follow=p.follow_up as Record<string,unknown>,question=canonical(follow?.question),nextStep=canonical(follow?.next_step);
        if(!question||question.length>1000||!nextStep||nextStep.length>2000)throw new Error('follow_up需要明确question与next_step');
        payload.follow_up={question,next_step:nextStep,state:'pending'};
      }
      // Repeated observations deduplicate, but a different unanswered question
      // is new information and must not disappear behind the old fact's ID.
      payload.evidence_fingerprint=fingerprint([canonical(p.summary),String(p.detail??''),String(p.evidence??''),ids(p.asset_ids).sort((a,b)=>a-b),...(payload.follow_up?[payload.follow_up]:[])]);
      const existing=(await c.query("SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='fact' AND payload->>'evidence_fingerprint'=$2 LIMIT 1",[taskId,payload.evidence_fingerprint])).rows[0];
      const id=existing?Number(existing.id):await this.add(c,taskId,eid,'fact',payload,'confirmed',origin,5,ids(p.asset_ids));
      if(intent&&id)await c.query("UPDATE exploration_nodes f SET producer_model=COALESCE(f.producer_model,(SELECT i.producer_model FROM exploration_nodes i WHERE i.id=$2 AND i.task_id=$1)) WHERE f.id=$1 AND f.task_id=$3",[id,intent,taskId]);
      if(existing&&payload.follow_up)await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{follow_up}',$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1 AND NOT payload ? 'follow_up'",[id,JSON.stringify(payload.follow_up)]);
      if(pocRefs.length){await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{poc_candidate_ids}',(SELECT jsonb_agg(DISTINCT v) FROM jsonb_array_elements(COALESCE(payload->'poc_candidate_ids','[]'::jsonb)||$2::jsonb) v)) WHERE id=$1",[id,JSON.stringify(pocRefs)]);await pocEvent(c,taskId,'poc_evidence_linked',{fact_id:id,intent_id:intent,candidate_ids:pocRefs});}
      if(huntRefs.length)await c.query("UPDATE exploration_nodes SET payload=jsonb_set(payload,'{hunt_source_ids}',(SELECT jsonb_agg(DISTINCT v) FROM jsonb_array_elements(COALESCE(payload->'hunt_source_ids','[]'::jsonb)||$2::jsonb) v)) WHERE id=$1",[id,JSON.stringify(huntRefs)]);
      if(intent)await this.link(c,eid,intent,'yields',id);
      await recordAssetTestEvidence(c,taskId,id,p,ids(p.asset_ids));
      if(claim)await recordClaim(c,{taskId,factId:id,intentId:intent||null,claim});
      if(claim)await ingestLegacyClaim(c,{taskId,factId:id,intentId:intent||null,claim});
      if(intent)await swarmDepositForFact(c,taskId,intent,claim?1.5:1);
      if(attempt!==undefined)await c.query("UPDATE exploration_nodes SET payload=jsonb_set(jsonb_set(payload,'{intent_attempts}',COALESCE(payload->'intent_attempts','{}'::jsonb)||jsonb_build_object($2::text,$3::integer)),'{intent_confirmed_at}',COALESCE(payload->'intent_confirmed_at','{}'::jsonb)||jsonb_build_object($2::text,clock_timestamp())),content_version=content_version+1,updated_at=now() WHERE id=$1",[id,String(intent),attempt]);
      if(p.validation_hypothesis){
        const h=p.validation_hypothesis as HypothesisInput;
        const owner=intent||await this.add(c,taskId,eid,'intent',{summary:h.validation_plan,hypothesis:h.statement,stop_condition:h.acceptance_criteria},'open','hypothesis',8,ids(p.asset_ids));
        await this.captureHypothesis(c,taskId,owner,{...p,summary:h.validation_plan},origin,intent?[id]:ids(h.basis_evidence_ids));
      }
      return id;
    });
  }
  async addGoal(taskId:number,p:GraphPayload,origin='human'):Promise<number>{
    const text=String(p.text ?? '').trim();if(!text)throw new Error('text 不能为空');
    const id=await this.transaction(taskId,async(c,eid)=>{
      const id=await this.add(c,taskId,eid,'goal',{text,...(p.vulnclass?{vulnclass:String(p.vulnclass).trim()}:{}),...(p.objective_type?{objective_type:p.objective_type}:{})},'open',origin);
      const of=await this.origin(c,eid);if(of)await this.link(c,eid,of,'spawns',id);return id;
    });this.notify(taskId);return id;
  }
  private async writeHint(taskId:number,p:GraphPayload):Promise<number>{
    if(Array.isArray(p.traffic_refs)&&p.traffic_refs.length){const flag=(await this.pool.query("SELECT value FROM app_settings WHERE key='settings.agent_traffic_binding'")).rows[0];if(flag?.value!=='true')throw new Error('Agent 自动绑定流量已关闭，未保存携带 traffic_refs 的提示；可在系统设置开启，或仅交接文字');}
    const text=typeof p.text==='string'?p.text:'';if(!goTrim(text))throw new Error('text 不能为空');
    const refs=normalizeRefs(p.traffic_refs);
    return this.transaction(taskId,async(c,eid)=>this.add(c,taskId,eid,'hint',{text,...(refs.length?{traffic_refs:refs}:{})},'active','human',0,ids(p.asset_ids)));
  }
  private hintsChanged(taskId:number,texts:string[]):void{if(!texts.length)return;if(this.notifyHint)this.notifyHint(taskId,texts);else this.notify(taskId);}
  async addHint(taskId:number,p:GraphPayload):Promise<number>{const id=await this.writeHint(taskId,p);this.hintsChanged(taskId,[goTrim(String(p.text))]);return id;}
  async addHints(taskId:number,p:GraphPayload,signal?:AbortSignal):Promise<string|{ids:number[];errors?:Record<string,string>}>{
    const batch=Array.isArray(p.hints)&&p.hints.length>0,items=batch?p.hints as GraphPayload[]:[p],out:number[]=[],errors:Record<string,string>={},texts:string[]=[];
    for(let i=0;i<items.length;i++){if(signal?.aborted)throw new Error('运行已取消');try{out.push(await this.writeHint(taskId,items[i]??{}));texts.push(goTrim(String(items[i]?.text??'')));}catch(e){out.push(0);errors[String(i)]=(e as Error).message;}}
    this.hintsChanged(taskId,texts);
    if(!batch){if(errors['0'])throw new Error(errors['0']);return 'hint added: '+out[0];}
    return {ids:out,...(Object.keys(errors).length?{errors}:{})};
  }
  async addConstraint(taskId:number,p:GraphPayload,origin='human'):Promise<number>{
    const text=String(p.text ?? '').trim(),kind=String(p.type ?? 'deny').trim().toLowerCase();
    if(!text)throw new Error('text 不能为空');if(!['allow','deny'].includes(kind))throw new Error('type 必须是 allow 或 deny');
    return this.transaction(taskId,async(c,eid)=>{
      const source=await constraintSource(c,taskId,text,origin,p.source);
      return Number((await c.query('INSERT INTO task_constraints(task_id,exploration_id,kind,text,origin,source_kind,source_reference,source_quote) VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',[taskId,eid,kind,text,origin,source.kind,source.reference,source.quote])).rows[0].id);
    });
  }
  async proveGoal(taskId:number,goalId:number,evidenceId:number):Promise<{allMet:boolean;goals:number;completed:boolean}>{
    const result=await this.transaction(taskId,async(c,eid)=>{
      const goal=await this.scopedNode(c,taskId,goalId);
      if(!goal||goal.kind!=='goal')throw new Error('goal_id 必须是本任务的目标节点（关联任务目标只读）');
      const ev=await this.scopedNode(c,taskId,evidenceId,true);
      if(!ev||!['fact','finding'].includes(ev.kind)||(ev.assessment_state??'active')!=='active')throw new Error('evidence_id 必须是本任务或直接关联任务的事实/漏洞节点');
      if(ev.kind==='fact'&&(ev.state!=='confirmed'||ev.payload.confidence!=='observed'||!canonical(ev.payload.evidence)&&!canonical(ev.payload.detail)))throw new Error('目标达成必须引用有实际内容的observed事实或确认发现，不能以推断代替验收');
      await this.link(c,eid,evidenceId,'proves',goalId);
      await c.query("UPDATE exploration_nodes SET state='met',payload=payload-'resolution',content_version=content_version+1,updated_at=now() WHERE id=$1",[goalId]);
      const counts=(await c.query("SELECT count(*)::int AS n,count(*) FILTER(WHERE state<>'met')::int AS remaining FROM exploration_nodes WHERE task_id=$1 AND kind='goal'",[taskId])).rows[0];
      let completed=false;if(counts.n>0&&counts.remaining===0){completed=await finishAchievedTask(c,taskId);if(completed)await c.query("UPDATE explorations SET status='achieved',updated_at=now() WHERE id=$1",[eid]);}
      await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'goal_proved',$2)",[String(taskId),JSON.stringify({goalId,evidenceId})]);
      return {allMet:counts.n>0&&counts.remaining===0,goals:counts.n,completed};
    });this.notify(taskId);return result;
  }
  async resolveGoal(taskId:number,goalId:number,evidenceId:number,outcome:string,reason:string):Promise<void>{
    if(!['tested_negative','blocked'].includes(outcome)||!reason.trim())throw new Error('需要有效 outcome 与非空 reason');
    await this.transaction(taskId,async(c,eid)=>{
      const task=(await c.query('SELECT status,paused FROM tasks WHERE id=$1',[taskId])).rows[0];
      if(task.status!=='running'||task.paused)throw new Error('任务不在执行中，不能自动收口目标');
      const goal=await this.scopedNode(c,taskId,goalId),ev=await this.scopedNode(c,taskId,evidenceId);
      if(!goal||goal.kind!=='goal'||goal.state==='met')throw new Error('仅能收口本任务尚未达成的目标');
      if(!ev||ev.kind!=='fact'||ev.state!=='confirmed'||(ev.assessment_state??'active')!=='active')throw new Error('收口必须引用本任务真实记录的事实');
      if(outcome==='tested_negative'&&(ev.payload.confidence!=='observed'||!canonical(ev.payload.evidence)&&!canonical(ev.payload.detail)))throw new Error('测试阴性必须是observed并包含实际 evidence 或 detail，只有一句结论不能收口');
      const resolution={outcome,reason,evidence_id:evidenceId,ts:new Date().toISOString()};
      await c.query("UPDATE exploration_nodes SET payload=payload||jsonb_build_object('resolution',$2::jsonb),content_version=content_version+1,updated_at=now() WHERE id=$1",[goalId,JSON.stringify(resolution)]);
      await this.link(c,eid,evidenceId,'resolves',goalId);
      await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'goal_resolved',$2)",[String(taskId),JSON.stringify({goalId,...resolution})]);
    });this.notify(taskId);
  }
  async node(taskId:number,id:number,inherited=true):Promise<GraphNode|null>{const c=await this.pool.connect();try{return await this.scopedNode(c,taskId,id,inherited);}finally{c.release();}}
  async nodes(taskId:number,kind?:string):Promise<GraphNode[]> {
    return (await this.pool.query(`SELECT * FROM exploration_nodes WHERE task_id=$1 ${kind?'AND kind=$2':''} ORDER BY id DESC LIMIT 10000`,kind?[taskId,kind]:[taskId])).rows;
  }
  async graph(taskId:number){
    const nodes=await this.pool.query(`WITH ${directExplorationScope} SELECT n.*,s.task_id,CASE WHEN s.inherited THEN s.task_id END source_task_id,s.inherited FROM exploration_nodes n
      JOIN scopes s ON s.exploration_id=n.exploration_id ORDER BY id LIMIT 2000`,[taskId]);
    const edges=await this.pool.query(`WITH ${directExplorationScope} SELECT e.* FROM exploration_edges e JOIN scopes s USING(exploration_id) ORDER BY src_id,dst_id,rel LIMIT 5000`,[taskId]);
    const visible=nodes.rows.filter(n=>!n.inherited||n.kind!=='intent'||['done','blocked','exhausted','stopped'].includes(n.state));
    const visibleIds=new Set(visible.map(n=>String(n.id)));
    return new ExplorationValues(this.pool).graph(taskId,markFindingPaths(visible.map(nodeDTO),edges.rows.filter(e=>visibleIds.has(String(e.src_id))&&visibleIds.has(String(e.dst_id))).map(edgeDTO)));
  }
  async page(taskId:number,q:URLSearchParams):Promise<Record<string,unknown>>{
    const page=Math.max(1,Number(q.get('page'))||1),size=Math.min(200,Math.max(1,Number(q.get('size'))||20));
    const args:unknown[]=[taskId],where=['task_id=$1'];
    for(const key of ['kind','state']){const v=(q.get(key)??'').split(',').map(s=>s.trim()).filter(Boolean);if(v.length){args.push(v);where.push(`${key}=ANY($${args.length}::text[])`);}}
    const query=q.get('q')?.trim();if(query){args.push(`%${query}%`);let search=`(payload::text ILIKE $${args.length} OR COALESCE(origin,'') ILIKE $${args.length}`;
      if(/^#?\d+$/.test(query)){args.push(Number(query.replace('#','')));search+=` OR id=$${args.length}`;}where.push(search+')');}
    const total=Number((await this.pool.query(`SELECT count(*) AS n FROM exploration_nodes WHERE ${where.join(' AND ')}`,args)).rows[0].n);
    const rows=await this.pool.query(`SELECT * FROM exploration_nodes WHERE ${where.join(' AND ')} ORDER BY id ${q.get('order')==='asc'?'ASC':'DESC'} LIMIT $${args.length+1} OFFSET $${args.length+2}`,[...args,size,(page-1)*size]);
    const nodeIds=rows.rows.map(n=>Number(n.id));
    const edges=(await this.pool.query('SELECT * FROM exploration_edges WHERE exploration_id=(SELECT exploration_id FROM tasks WHERE id=$1) AND (src_id=ANY($2::bigint[]) OR dst_id=ANY($2::bigint[])) ORDER BY src_id,dst_id,rel',[taskId,nodeIds])).rows;
    const neighbors=[...new Set(edges.flatMap(e=>[Number(e.src_id),Number(e.dst_id)]))].filter(id=>!nodeIds.includes(id));
    const refs=(await this.pool.query('SELECT * FROM exploration_nodes WHERE id=ANY($1::bigint[])',[neighbors])).rows;
    const anchored=(await this.pool.query('SELECT a.node_id,b.id,b.type,b.value FROM exploration_anchors a JOIN assets b ON b.id=a.asset_id WHERE a.node_id=ANY($1::bigint[]) ORDER BY b.id',[nodeIds.concat(neighbors)])).rows;
    const assets:Record<string,unknown[]>={};for(const a of anchored)(assets[a.node_id]??=[]).push({id:a.id,type:a.type,value:a.value});
    return {items:rows.rows.map(nodeDTO),total,page,size,edges:edges.map(edgeDTO),refs:Object.fromEntries(refs.map(n=>[n.id,nodeDTO(n)])),assets};
  }
  async facts(taskId:number,p:GraphPayload):Promise<Record<string,unknown>>{
    const limit=Math.min(100,Math.max(1,Number(p.limit)||20));const before=Number(p.before)||0,q=String(p.q??'').trim();
    const base=`kind='fact' AND n.assessment_state='active' AND ($2::text='' OR payload->>'summary' ILIKE '%'||$2||'%')`;
    const total=Number((await this.pool.query(`WITH ${directExplorationScope} SELECT count(*) AS n FROM exploration_nodes n JOIN scopes s USING(exploration_id) WHERE ${base}`,[taskId,q])).rows[0].n);
    const ns=(await this.pool.query(`WITH ${directExplorationScope} SELECT n.*,s.task_id FROM exploration_nodes n JOIN scopes s USING(exploration_id) WHERE ${base} AND ($3::bigint=0 OR id<$3) ORDER BY id DESC LIMIT $4`,[taskId,q,before,limit+1])).rows;
    const hasMore=ns.length>limit,items=ns.slice(0,limit).map(n=>{const summary=String(n.payload.summary??''),tooLong=Array.from(summary).length>160;
      return {id:Number(n.id),kind:n.kind,state:n.state,summary:tooLong?Array.from(summary).slice(0,160).join('')+'…':summary,...(tooLong?{summary_truncated:true}:{}),...(Number(n.task_id)!==taskId?{source_task_id:Number(n.task_id),inherited:true}:{})};});
    return {facts:items,total,has_more:hasMore,...(hasMore&&items.length?{next_before:items.at(-1)!.id}:{})};
  }
  async overview(taskId:number,includeCoverage=true):Promise<Record<string,unknown>>{return new PlannerOverview(this.pool).read(taskId,includeCoverage);}
  async expandDigest(taskId:number,id:number):Promise<Record<string,unknown>>{return new PlannerOverview(this.pool).expand(taskId,id);}
}
