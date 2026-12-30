import {executionConstraints} from './freescope.ts';
import {windowsTaskContext} from '../windows/summary.ts';
import {androidTaskContext} from '../android/summary.ts';
import type {Pool} from 'pg';
import {registerTool} from '../tools/gate.ts';
import {ArtifactStore} from '../../storage/artifacts.ts';

export const HANDOFF_TOOLS=['save_worker_checkpoint','read_worker_handoff','read_worker_artifact'];
export class WorkerHandoffs {
  constructor(readonly pool:Pool,readonly dataDir:string,private fingerprints?:import('../fingerprints/service.ts').FingerprintService,private pocs?:import('../pocs/service.ts').PocService){}
  async save(taskId:number,intentId:number,state:unknown){
    const raw=JSON.stringify(state);if(Buffer.byteLength(raw)>8192)throw new Error('checkpoint exceeds 8192 bytes; keep evidence as references');
    if(!(await this.pool.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[intentId,taskId])).rowCount)throw new Error('intent does not belong to this task');
    return (await this.pool.query(`INSERT INTO worker_handoffs(intent_id,task_id,checkpoint) VALUES($1,$2,$3)
      ON CONFLICT(intent_id) DO UPDATE SET checkpoint=EXCLUDED.checkpoint,revision=worker_handoffs.revision+1,updated_at=now()
      WHERE worker_handoffs.task_id=EXCLUDED.task_id RETURNING revision`,[intentId,taskId,raw])).rows[0];
  }
  async packet(taskId:number,intentId:number){
    const c=await this.pool.connect();
    try{
    await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    const task=(await c.query('SELECT id,name,goal,original_request,status,paused,exploration_id,updated_at FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
    const intent=(await c.query("SELECT id,title,payload,state,attempts,last_error,content_version,updated_at FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent'",[intentId,taskId])).rows[0];
    if(!task||!intent)throw new Error('handoff task or intent is unavailable');
    const checkpoint=(await c.query('SELECT revision,checkpoint,updated_at FROM worker_handoffs WHERE intent_id=$1 AND task_id=$2',[intentId,taskId])).rows[0]??null;
    const assignedQuestions=(await c.query(`SELECT f.id AS fact_id,f.payload#>>'{follow_up,question}' AS question,f.payload#>>'{follow_up,next_step}' AS next_step,f.payload#>>'{follow_up,state}' AS state,
        CASE WHEN f.payload ? 'hypothesis' OR EXISTS(SELECT 1 FROM task_hypotheses h WHERE h.task_id=f.task_id AND h.fact_id=f.id) THEN 'hypothesis'
             WHEN f.payload ? 'report_gap' THEN 'report_gap' ELSE 'question' END AS kind,
        CASE WHEN f.payload ? 'hypothesis' OR EXISTS(SELECT 1 FROM task_hypotheses h WHERE h.task_id=f.task_id AND h.fact_id=f.id) THEN 'submit_hypothesis_result' ELSE 'resolve_follow_up' END AS required_tool
      FROM exploration_nodes f
      WHERE f.task_id=$1 AND f.kind='fact' AND f.assessment_state='active' AND f.payload ? 'follow_up'
        AND ((f.payload#>>'{follow_up,state}'='dispatched' AND f.payload#>>'{follow_up,intent_id}'=$2::text)
          OR (f.payload#>>'{follow_up,state}'='pending' AND EXISTS(SELECT 1 FROM exploration_edges e WHERE e.src_id=$2::bigint AND e.dst_id=f.id AND e.rel='yields')))
      ORDER BY f.id`,[taskId,intentId])).rows;
    const constraints=await executionConstraints(c,taskId);
    const references=(value:unknown)=>Array.isArray(value)?value.filter(id=>Number.isSafeInteger(id)&&Number(id)>0).slice(0,32):[];
    const checkpointIds=references(checkpoint?.checkpoint?.evidence_ids),freshIds=references(intent.payload?.new_evidence_ids);
    // Explicit recovery references and this direction's outputs outrank unrelated
    // recent facts. No semantic guesses or cross-task search authorize new work.
    const facts=(await c.query(`WITH candidates AS (
        SELECT unnest($3::bigint[]) AS id,0 AS rank,'checkpoint' AS reason
        UNION ALL SELECT unnest($4::bigint[]),1,'new_evidence'
        UNION ALL SELECT e.src_id,1,'dependency' FROM exploration_edges e WHERE e.dst_id=$2 AND e.rel='derived_from'
        UNION ALL SELECT e.dst_id,2,'intent_output' FROM exploration_edges e WHERE e.src_id=$2 AND e.rel='yields'
        UNION ALL (SELECT n.id,3,'active_hint' FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind='hint' AND n.state='active' AND n.delete_reason IS NULL ORDER BY n.id DESC LIMIT 8)
        UNION ALL (SELECT n.id,4,'recent' FROM exploration_nodes n WHERE n.task_id=$1 AND n.kind IN('fact','finding','hint') AND n.delete_reason IS NULL ORDER BY n.id DESC LIMIT 16)
      ), selected AS (SELECT id,min(rank) AS rank,array_agg(DISTINCT reason ORDER BY reason) AS reasons FROM candidates GROUP BY id)
      SELECT n.id,n.kind,n.state,n.assessment_state,left(COALESCE(n.payload->>'summary',n.payload->>'text',n.title),600) AS summary,
        n.payload->'conclusion' AS conclusion,n.payload->'traffic_refs' AS traffic_refs,n.created_at,s.reasons AS selection_reasons
      FROM selected s JOIN exploration_nodes n ON n.id=s.id
      WHERE n.task_id=$1 AND n.kind IN('fact','finding','hint') AND n.delete_reason IS NULL AND n.assessment_state='active'
      ORDER BY s.rank,n.priority DESC,n.id DESC LIMIT 64`,[taskId,intentId,checkpointIds,freshIds])).rows;
    const related=(await c.query(`SELECT n.id,n.kind,n.task_id AS source_task_id,(n.task_id<>$1) AS inherited,
        left(COALESCE(n.payload->>'summary',n.title),600) AS summary,e.rel AS relationship FROM exploration_edges e
      JOIN exploration_nodes n ON n.id=e.src_id WHERE e.dst_id=$2 AND e.rel='derived_from' AND n.delete_reason IS NULL AND n.assessment_state='active' AND (n.task_id=$1 OR n.task_id IN
        (SELECT r.source_task_id FROM task_relations r JOIN tasks t ON t.id=r.source_task_id AND t.deleted_at IS NULL WHERE r.task_id=$1)) ORDER BY n.priority DESC,n.id DESC LIMIT 32`,[taskId,intentId])).rows;
    const questions=(await c.query(`SELECT id,state,left(COALESCE(payload->>'text',title),600) AS text,payload->'resolution' AS resolution
      FROM exploration_nodes WHERE task_id=$1 AND kind='goal' AND state='open' AND delete_reason IS NULL ORDER BY priority DESC,id LIMIT 8`,[taskId])).rows;
    const artifacts=(await c.query('SELECT hash,raw_bytes FROM storage_artifacts WHERE task_id=$1 AND intent_id=$2 ORDER BY created_at DESC LIMIT 8',[taskId,intentId])).rows;
    const calls=(await c.query(`SELECT id,tool_key,is_error,left(error_text,200) AS error,native_tool_call_id,left(result::text,1200) AS result FROM tool_calls
      WHERE business_id=$1 ORDER BY id DESC LIMIT 6`,[`task-${taskId}-intent-${intentId}`])).rows;
    const text=(value:unknown,bytes:number)=>{
      const raw=JSON.stringify(value);if(Buffer.byteLength(raw)<=bytes)return value;
      return {preview:raw.slice(0,Math.floor(bytes/4)),truncated:true,read:'read_worker_handoff(section=goal|intent|request,offset=0) or node_detail; original remains in database'};
    };
    const packet={version:2,task:{...task,name:String(task.name??'').slice(0,200),goal:text(task.goal,4000),original_request:text(task.original_request??null,8000)},intent:{...intent,title:String(intent.title??'').slice(0,400),last_error:String(intent.last_error??'').slice(0,400),payload:text(intent.payload,4000)},
      constraints,checkpoint,follow_up_questions:assignedQuestions,android:await androidTaskContext(c,taskId),windows:await windowsTaskContext(c,taskId),poc_knowledge:await this.pocs?.summary(taskId,intentId),fingerprints:await this.fingerprints?.summary(taskId,intentId),anchors:related,recentEvidence:facts.map(row=>({...row,traffic_refs:text(row.traffic_refs,800)})),artifacts,recentToolCalls:calls,
      openQuestions:questions,selection:{order:['checkpoint','dependency/new_evidence','intent_output','active_hint','recent'],
        checkpointReferences:checkpointIds.map(String),unavailableCheckpointReferences:checkpointIds.map(String).filter(id=>!facts.some(row=>String(row.id)===id))},
      omittedEvidenceIds:[] as string[],omittedAnchorIds:[] as string[],omittedQuestionIds:[] as string[],authorityOverBudget:false,
      instructions:'当前任务状态与操作约束优先；摘要仅作导航，不是执行授权。续作仍属同一意图：先核对 checkpoint 的下一步和既有正/负证据，保留已完成动作，避免重复副作用；旧attempt的worker_result不是本次验收结果。follow_up_questions是本意图明确接手或自己产生的问题，带kind与required_tool：kind=hypothesis必须用submit_hypothesis_result，其余用resolve_follow_up；派发不代表解决，逐项引用当前attempt实际证据回答或说明无需继续，其他意图的问题不要回答。未完成就提交partial并明确next_step，不用原意图的旧总结代替问题验收。original_request保留真实来源，模型改写goal不能新增用户限制；后续明确人工指令按时间和范围生效。omittedEvidenceIds/omittedAnchorIds 中与下一步相关的依据用 node_detail 核对，省略不代表不存在。允许围绕当前问题在用户授权内完成合理必要的连续子步骤。结果仍用 record_fact/report_finding 写回。大结果按 hash 分页读取。开始长动作前或阶段结束时用 save_worker_checkpoint 保存进度、下一步、阻塞与证据 ID。结束前用finish_intent显式提交complete/partial/blocked，complete需验收说明和当前attempt有效证据，且不得有next_step、blockers或本意图未解决问题；partial需next_step，blocked需blockers；保存检查点或正常输出总结不等于意图完成。工具调用回执不能独自证明外部操作未发生。'};
    const over=()=>Buffer.byteLength(JSON.stringify(packet))>32768;
    while(over()&&packet.poc_knowledge?.candidates.length){packet.poc_knowledge.candidates.pop();packet.poc_knowledge.omitted++;}
    // Drop fallback navigation before explicitly referenced recovery evidence.
    while(over()){
      const index=packet.recentEvidence.findLastIndex(row=>row.selection_reasons.every((reason:string)=>reason==='recent'||reason==='active_hint'));
      if(index<0)break;packet.omittedEvidenceIds.push(String(packet.recentEvidence.splice(index,1)[0]!.id));
    }
    while(over()&&packet.recentToolCalls.length>1)packet.recentToolCalls.pop();
    while(over()&&packet.artifacts.length>1)packet.artifacts.pop();
    while(over()&&packet.openQuestions.length)packet.omittedQuestionIds.push(String(packet.openQuestions.pop()!.id));
    while(over()&&packet.recentEvidence.length)packet.omittedEvidenceIds.push(String(packet.recentEvidence.pop()!.id));
    while(over()&&packet.anchors.length)packet.omittedAnchorIds.push(String(packet.anchors.pop()!.id));
    // User constraints are authoritative and never shortened just to meet a budget.
    if(over())packet.authorityOverBudget=true;
    await c.query('COMMIT');return packet;
    }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
  }
  async observe(taskId:number,intentId:number,state:{outcome:string;summary:string}){
    // Runtime observations augment rather than replace the model's explicit next step.
    await this.pool.query(`INSERT INTO worker_handoffs(intent_id,task_id,checkpoint) VALUES($1,$2,jsonb_build_object('runtime',$3::jsonb))
      ON CONFLICT(intent_id) DO UPDATE SET checkpoint=jsonb_set(worker_handoffs.checkpoint,'{runtime}',$3::jsonb),
      revision=worker_handoffs.revision+1,updated_at=now() WHERE worker_handoffs.task_id=EXCLUDED.task_id`,[intentId,taskId,JSON.stringify({...state,summary:state.summary.slice(0,1800)})]);
  }
  async section(taskId:number,intentId:number,section:string,offset:number){
    if(!Number.isSafeInteger(offset)||offset<0)throw new Error('invalid handoff offset');
    const row=(await this.pool.query(`SELECT t.goal,t.original_request,n.payload FROM tasks t JOIN exploration_nodes n ON n.task_id=t.id
      WHERE t.id=$1 AND n.id=$2 AND t.deleted_at IS NULL`,[taskId,intentId])).rows[0];
    if(!row)throw new Error('handoff not found');const raw=JSON.stringify(section==='goal'?row.goal:section==='request'?row.original_request??null:row.payload),end=Math.min(raw.length,offset+8000);
    return {section,text:raw.slice(offset,end),nextOffset:end,done:end===raw.length};
  }
  register(){
    const owner=(ctx:{taskId?:number;intentId?:number})=>{if(!ctx.taskId||!ctx.intentId)throw new Error('worker handoff requires an owned intent');return [ctx.taskId,ctx.intentId] as const;};
    registerTool({key:'save_worker_checkpoint',description:'保存本 Worker 的简短结构化交接状态。引用证据 ID 和产物 hash，不复制大正文；任务归属由宿主决定。',params:{},required:[],schema:{type:'object',additionalProperties:false,properties:{progress:{type:'string',maxLength:2000},next_step:{type:'string',maxLength:2000},blockers:{type:'string',maxLength:1000},evidence_ids:{type:'array',maxItems:32,items:{type:'integer',minimum:1}}},required:['progress','next_step']},execute:async(p,ctx)=>{const [task,intent]=owner(ctx);if(Array.isArray(p.evidence_ids)&&p.evidence_ids.length){const rows=await this.pool.query('SELECT id FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[])',[task,p.evidence_ids]);if(rows.rowCount!==new Set(p.evidence_ids).size)throw new Error('evidence IDs must belong to this task');}return this.save(task,intent,p);}});
    registerTool({key:'read_worker_handoff',description:'读取本 Worker 的最新权威任务状态、约束、交接摘要和证据引用。大 goal/intent/request 原始输入可用 section 和 offset 分页。',params:{},required:[],schema:{type:'object',properties:{section:{type:'string',enum:['overview','goal','intent','request']},offset:{type:'integer',minimum:0}},additionalProperties:false},execute:async(p,ctx)=>{const [task,intent]=owner(ctx);return p.section&&p.section!=='overview'?this.section(task,intent,String(p.section),Number(p.offset??0)):this.packet(task,intent);}});
    registerTool({key:'read_worker_artifact',description:'按字符范围读取本任务无损保存的工具结果。继续读取 nextOffset，避免全量加载大产物。',params:{},required:[],schema:{type:'object',additionalProperties:false,properties:{hash:{type:'string',pattern:'^[a-f0-9]{64}$'},offset:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:16000}},required:['hash']},execute:async(p,ctx)=>{if(!ctx.taskId)throw new Error('task context required');return new ArtifactStore(this.pool,this.dataDir).read(ctx.taskId,String(p.hash),Number(p.offset??0),Number(p.limit??8000));}});
  }
}
