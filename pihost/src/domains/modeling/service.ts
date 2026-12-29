import {parseFreescopeInput,type FreescopeInput} from '../tasks/freescope.ts';
import {initialModelingTargets,discoveryModelingTarget} from '../tasks/targets.ts';
import {networkBinding} from '../network/binding.ts';
import type {Pool,PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {endpointIndex,mergeDocument,normalizeSubmissionPaths,normalizeTarget,object,skeleton,validateDocument,validateEntities,type JsonObject} from './document.ts';

/** Default wall-clock budget for one modeling run (seconds). */
export const MODELING_DEFAULT_TIMEOUT_SECONDS=1800;
/** Bounded automatic retries after a modeling run fails. */
export const MODELING_DEFAULT_AUTO_RETRY_MAX=3;

export class ModelingError extends Error {
  constructor(message:string,readonly status=400){super(message);}
}
export interface ModelingRequest extends FreescopeInput {
  network_binding?:{mode:string;channelId:number|null;version:number|null};
  target:string;
  name?:string;
  environment?:string;
  auth_context?:string;
  task_id?:number;
  intent_id?:number;
  conversation_id?:number;
  asset_id?:number;
  reason?:string;
  trigger?:'initial'|'discovery'|'manual';
  queued?:boolean;
  /** Host-only: a failed run's preserved draft, never a model tool argument. */
  draft_from?:number;
  /** Host-only automatic retry lineage. */
  retry_of?:number;
  auto_retry_attempt?:number;
}
export interface ModelingSubmission {
  openapi?:unknown;paths?:unknown;components?:unknown;entities?:unknown;note?:string;
}
export class ModelingService {
  private launch:(id:number)=>void=()=>{};
  private wake:(id:number)=>void=()=>{};
  constructor(readonly pool:Pool,readonly options:{timeoutSeconds?:number;autoRetryMax?:number}={}){}
  /** Configurable wall clock; the old hardcoded 900s cut off slow LLM providers. */
  private get timeoutSeconds(){const value=Number(this.options.timeoutSeconds);return Number.isFinite(value)&&value>0?Math.max(60,Math.floor(value)):MODELING_DEFAULT_TIMEOUT_SECONDS;}
  /** Configurable failure retry budget; 0 disables automatic retries. */
  private get autoRetryMax(){const value=Number(this.options.autoRetryMax);return Number.isFinite(value)&&value>=0?Math.floor(value):MODELING_DEFAULT_AUTO_RETRY_MAX;}
  bind(launch:(id:number)=>void,wake:(id:number)=>void){this.launch=launch;this.wake=wake;}
  private async event(c:PoolClient,id:number,type:string,payload:unknown){
    await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('modeling',$1,$2,$3::jsonb)",[String(id),type,JSON.stringify(payload)]);
  }
  async request(input:ModelingRequest){
    const explicitPolicy=parseFreescopeInput({...input});
    let target:string;try{target=normalizeTarget(input.target);}catch{throw new ModelingError('请输入有效的 HTTP/HTTPS 目标地址');}
    const environment=(input.environment??'default').trim()||'default',auth=(input.auth_context??'').trim();
    if(target.length>2048||environment.length>100||auth.length>200)throw new ModelingError('目标或环境、身份标签过长');
    const name=input.name?.trim().slice(0,120)||target;
    const c=await this.pool.connect();let id=0,created=false,systemId=0;
    try{
      await c.query('BEGIN');
      const source=input.task_id?(await c.query("SELECT * FROM tasks WHERE id=$1 AND kind='pentest' AND deleted_at IS NULL FOR UPDATE",[input.task_id])).rows[0]:undefined;
      if(input.task_id&&!source)throw new ModelingError('关联测试任务不存在',404);
      if(source&&input.trigger!=='manual'&&(source.paused||!['created','running'].includes(source.status)))throw new ModelingError('来源测试任务已暂停或结束',409);
      if(input.intent_id&&(!source||!(await c.query("SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state IN ('open','running','blocked')",[input.intent_id,input.task_id])).rowCount))throw new ModelingError('来源意图不属于当前测试任务');
      if(input.conversation_id&&!(await c.query('SELECT 1 FROM conversations WHERE id=$1',[input.conversation_id])).rowCount)throw new ModelingError('来源会话不存在',404);
      if(input.asset_id&&!(await c.query('SELECT 1 FROM assets WHERE id=$1',[input.asset_id])).rowCount)throw new ModelingError('关联资产不存在',404);
      if(source&&input.trigger==='discovery')target=discoveryModelingTarget(source,target);
      const policy={...(source?{freescope:source.freescope===true,freescope_options:source.freescope_options??{}}:{}),...explicitPolicy};
      const constraints=source?(await c.query('SELECT kind,text,origin,source_kind,source_reference,source_quote FROM task_constraints WHERE task_id=$1 ORDER BY kind,text',[input.task_id])).rows:[];
      const scopes=source?(await c.query("SELECT kind,domain,net::text,value FROM task_scope WHERE task_id=$1 AND source<>'auto' ORDER BY kind,domain,net::text,value",[input.task_id])).rows:[];
      const binding=input.network_binding??(source?{mode:source.network_mode,channelId:source.network_channel_id==null?null:Number(source.network_channel_id),version:source.network_version}:await networkBinding(c,{}));
      // Derived goal rows can arrive after startup; executionKey already hashes
      // the original briefing. Human/worker constraints still distinguish runs.
      const scopeKey=createHash('sha256').update(JSON.stringify({constraints:constraints.filter(r=>r.origin!=='goals').map(({kind,text})=>({kind,text})),scopes,...(binding.mode==='jump'?{network:binding}:{}),...(policy.freescope?{freescope:true,options:policy.freescope_options}:{})})).digest('hex');
      // Share active work only when original briefings also match. Historical
      // documents remain reusable references that each new run must revalidate.
      const executionKey=createHash('sha256').update(JSON.stringify({scopeKey,network:binding,briefing:source?`${source.goal}\n${source.description}`:''})).digest('hex');
      // A system row lock serializes creation across all entry points/processes.
      const system=(await c.query(`INSERT INTO business_systems(name,target,environment,auth_context,asset_id) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(target,environment,auth_context) DO UPDATE SET asset_id=COALESCE(business_systems.asset_id,EXCLUDED.asset_id) RETURNING *`,[name,target,environment,auth,input.asset_id??null])).rows[0];
      systemId=Number(system.id);
      if(source&&input.trigger==='discovery'){
        const linked=(await c.query('SELECT m.modeling_task_id,m.version_id FROM task_business_models m JOIN business_model_versions v ON v.id=m.version_id WHERE m.task_id=$1 AND m.system_id=$2 AND v.scope_key=$3',[input.task_id,systemId,scopeKey])).rows[0];
        if(linked?.version_id){
          await c.query('COMMIT');
          return {task_id:Number(linked.modeling_task_id),system_id:systemId,target,created:false,ready:true,version_id:Number(linked.version_id)};
        }
      }
      const current=(await c.query(`SELECT r.task_id FROM business_model_runs r JOIN tasks t ON t.id=r.task_id
        WHERE r.system_id=$1 AND r.scope_key=$2 AND r.execution_key=$3 AND t.status IN ('created','running','paused') AND t.deleted_at IS NULL ORDER BY r.task_id DESC LIMIT 1`,[systemId,scopeKey,executionKey])).rows[0];
      if(current)id=Number(current.task_id);
      else{
        const base=(await c.query('SELECT * FROM business_model_versions WHERE system_id=$1 AND scope_key=$2 ORDER BY id DESC LIMIT 1',[systemId,scopeKey])).rows[0];
        const seed=input.draft_from?(await c.query('SELECT document,entities FROM business_model_runs WHERE task_id=$1 AND system_id=$2 AND scope_key=$3',[input.draft_from,systemId,scopeKey])).rows[0]:undefined;
        const document=seed?mergeDocument(base?.document??skeleton(name,target),seed.document):base?.document??skeleton(name,target);
        const entities=seed?seed.entities:base?.entities??[];
        const exploration=(await c.query('INSERT INTO explorations(goal,description) VALUES($1,$2) RETURNING id',[`业务建模：${target}`,input.reason??''])).rows[0];
        const task=(await c.query(`INSERT INTO tasks(kind,name,goal,description,agent_key,exploration_id,queued,queued_at,queue_mode,timeout_seconds,deadline_at,modeling_initialized,network_mode,network_channel_id,network_version,freescope,freescope_options)
          VALUES('modeling',$1,$2,$3,'modeler',$4,TRUE,now(),'bootstrap',$10,NULL,TRUE,$5,$6,$7,$8,$9::jsonb) RETURNING id`,[`业务建模 · ${name}`,`还原 ${target} 的业务接口、实体与关系`,[input.reason??'',...(source?[`原测试任务目标：${source.goal}`,`原测试任务说明：${source.description}`]:[])].join('\n'),exploration.id,binding.mode,binding.channelId,binding.version,policy.freescope===true,JSON.stringify(policy.freescope_options??{}),this.timeoutSeconds])).rows[0];
        id=Number(task.id);created=true;
        const retryAttempt=Number.isFinite(input.auto_retry_attempt)?Math.max(0,Math.floor(Number(input.auto_retry_attempt))):0;
        await c.query(`INSERT INTO business_model_runs(task_id,system_id,trigger_kind,source_task_id,source_intent_id,source_conversation_id,base_version_id,document,entities,scope_key,execution_key,auto_retry_attempt,retry_of)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13)`,[id,systemId,input.trigger??'manual',input.task_id??null,input.intent_id??null,input.conversation_id??null,base?.id??null,JSON.stringify(document),JSON.stringify(entities),scopeKey,executionKey,retryAttempt,input.retry_of??null]);
        if(source){
          await c.query('INSERT INTO task_llm_profiles(task_id,profile_id,position) SELECT $1,profile_id,position FROM task_llm_profiles WHERE task_id=$2',[id,input.task_id]);
          await c.query('UPDATE tasks SET llm_profile_id=$2,active_llm_profile_id=$2 WHERE id=$1',[id,source.active_llm_profile_id??source.llm_profile_id]);
          await c.query(`INSERT INTO task_constraints(task_id,exploration_id,kind,text,origin,source_kind,source_reference,source_quote)
            SELECT $1,$2,kind,text,origin,source_kind,'inherited-task:'||$3::text||':'||COALESCE(source_reference,'legacy'),source_quote FROM task_constraints WHERE task_id=$3::bigint`,[id,exploration.id,input.task_id]);
          await c.query(`INSERT INTO task_scope(task_id,kind,company_id,domain,net,value,source,reason)
            SELECT $1,kind,company_id,domain,net,value,source,reason FROM task_scope WHERE task_id=$2 ON CONFLICT DO NOTHING`,[id,input.task_id]);
        }
        await this.event(c,id,'modeling_created',{system_id:systemId,target,source_task_id:input.task_id??null,trigger:input.trigger??'manual',base_version_id:base?.id??null,retry_of:input.retry_of??null,auto_retry_attempt:retryAttempt});
      }
      if(source){
        await c.query(`INSERT INTO task_business_models(task_id,system_id,modeling_task_id,initial_gate) VALUES($1,$2,$3,$4)
          ON CONFLICT(task_id,system_id) DO UPDATE SET modeling_task_id=EXCLUDED.modeling_task_id,version_id=NULL,initial_gate=FALSE`,[input.task_id,systemId,id,false]);
        if(input.intent_id){
          await c.query('INSERT INTO intent_business_models(intent_id,task_id,system_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[input.intent_id,input.task_id,systemId]);
          await c.query(`UPDATE exploration_nodes SET payload=payload||jsonb_build_object('business_system_id',$3::bigint),updated_at=now() WHERE id=$1 AND task_id=$2`,[input.intent_id,input.task_id,systemId]);
        }
        await this.event(c,id,'modeling_linked',{task_id:input.task_id,intent_id:input.intent_id??null,system_id:systemId,reason:input.reason??''});
      }
      await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
    if(!input.queued)this.launch(id);
    if(input.task_id)this.wake(input.task_id);
    return {task_id:id,system_id:systemId,target,created};
  }
  async initializeTask(taskId:number){
    const lock=await this.pool.connect();
    try{
      await lock.query("SELECT pg_advisory_lock(hashtext('gatyusha-modeling-initialize'),$1::int)",[taskId]);
      const row=(await this.pool.query("SELECT * FROM tasks WHERE id=$1 AND kind='pentest' AND modeling_initialized=FALSE AND deleted_at IS NULL",[taskId])).rows[0];
      if(!row)return;
      const targets=initialModelingTargets(row);
      for(const target of targets)await this.request({target,task_id:taskId,trigger:'initial',reason:'测试目标的前置业务建模'});
      await this.pool.query('UPDATE tasks SET modeling_initialized=TRUE WHERE id=$1',[taskId]);
    }finally{await lock.query("SELECT pg_advisory_unlock(hashtext('gatyusha-modeling-initialize'),$1::int)",[taskId]);lock.release();}
  }
  /** Compatibility query: supplemental modeling never blocks task admission. */
  async pending(taskId:number,_initialOnly=false):Promise<boolean>{return !!(await this.pool.query("SELECT 1 FROM task_business_models m JOIN tasks t ON t.id=m.modeling_task_id WHERE m.task_id=$1 AND m.version_id IS NULL AND t.status IN('created','running','paused') AND t.deleted_at IS NULL LIMIT 1",[taskId])).rowCount;}
  async fail(id:number,status:'failed'|'timeout',reason:string){
    const c=await this.pool.connect();let parents:number[]=[],changed=false;
    try{await c.query('BEGIN');
      const updated=await c.query("UPDATE tasks SET status=$2,queued=false,paused=false,completed_at=now(),updated_at=now(),stopped_reason=$3 WHERE id=$1 AND kind='modeling' AND status IN('created','running') RETURNING id",[id,status,reason]);
      changed=!!updated.rowCount;
      if(changed){parents=(await c.query('SELECT task_id FROM task_business_models WHERE modeling_task_id=$1',[id])).rows.map(r=>Number(r.task_id));await this.event(c,id,status==='timeout'?'modeling_timeout':'modeling_failed',{reason,draft_preserved:true,task_ids:parents});}
      await c.query('COMMIT');
    }catch(error){await c.query('ROLLBACK');throw error;}finally{c.release();}
    for(const taskId of parents)this.wake(taskId);
    if(changed)await this.autoRetryRun(id,reason).catch(error=>console.warn('[modeling] auto retry',String(error)));
  }
  private async markEvent(id:number,type:string,payload:unknown){
    try{await this.pool.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('modeling',$1,$2,$3::jsonb)",[String(id),type,JSON.stringify(payload)]);}catch(error){console.warn('[modeling] event',type,String(error));}
  }
  /** Retry a failed run from its preserved draft, bounded by autoRetryMax. */
  private async autoRetryRun(id:number,reason:string,opts:{recovered?:boolean}={}):Promise<void>{
    const row=(await this.pool.query(`SELECT r.*,s.name,s.target,s.environment,s.auth_context,t.network_mode,t.network_channel_id,t.network_version,t.status AS run_status
      FROM business_model_runs r JOIN tasks t ON t.id=r.task_id JOIN business_systems s ON s.id=r.system_id WHERE r.task_id=$1`,[id])).rows[0];
    if(!row||!['failed','timeout'].includes(String(row.run_status)))return;
    const max=this.autoRetryMax,current=Number(row.auto_retry_attempt)||0;
    if(current>=max){await this.markEvent(id,'modeling_retry_exhausted',{attempts:current,max_attempts:max,reason});return;}
    if(/Agent 已禁用|HTTP 请求工具已禁用/.test(reason)){await this.markEvent(id,'modeling_retry_skipped',{reason});return;}
    const links=(await this.pool.query(`SELECT m.task_id,m.version_id,t.status,t.paused,t.deleted_at FROM task_business_models m JOIN tasks t ON t.id=m.task_id WHERE m.modeling_task_id=$1 ORDER BY m.task_id`,[id])).rows;
    const pending=links.filter((l:any)=>l.version_id===null&&!l.deleted_at&&['created','running','paused'].includes(String(l.status))&&!l.paused);
    if(links.length&&!pending.length){await this.markEvent(id,'modeling_retry_skipped',{reason:'source_task_inactive'});return;}
    const attempt=current+1;
    const sources:(number|undefined)[]=pending.length?pending.map((l:any)=>Number(l.task_id)):[undefined];
    let scheduled=0;
    for(const source of sources){
      try{
        const result=await this.request({
          network_binding:source?undefined:{mode:String(row.network_mode||'standard'),channelId:row.network_channel_id==null?null:Number(row.network_channel_id),version:row.network_version==null?null:Number(row.network_version)},
          target:String(row.target),name:String(row.name),environment:String(row.environment),auth_context:String(row.auth_context),
          task_id:source,
          intent_id:source!=null&&Number(source)===Number(row.source_task_id)&&row.source_intent_id!=null?Number(row.source_intent_id):undefined,
          conversation_id:row.source_conversation_id==null?undefined:Number(row.source_conversation_id),
          trigger:String(row.trigger_kind) as 'initial'|'discovery'|'manual',
          draft_from:id,retry_of:id,auto_retry_attempt:attempt,
          reason:`自动重试业务建模 #${id}（第 ${attempt} 次）${opts.recovered?'（启动恢复）':''}：${reason}`.slice(0,2000),
        });
        scheduled++;
        await this.markEvent(id,'modeling_retry_scheduled',{retry_task_id:result.task_id,attempt,recovered:!!opts.recovered,source_task_id:source??null});
      }catch(error){
        await this.markEvent(id,'modeling_retry_failed',{attempt,source_task_id:source??null,error:String(error).slice(0,500)});
      }
    }
    if(!scheduled)await this.markEvent(id,'modeling_retry_failed',{attempt,error:'未能创建重试任务'});
  }
  /** Startup recovery: retry the current failed modeling task of an active parent test. */
  async retryFailed():Promise<void>{
    if(this.autoRetryMax<=0)return;
    const rows=(await this.pool.query(`SELECT DISTINCT m.modeling_task_id AS id
      FROM task_business_models m JOIN tasks p ON p.id=m.task_id JOIN tasks mt ON mt.id=m.modeling_task_id JOIN business_model_runs r ON r.task_id=m.modeling_task_id
      WHERE m.version_id IS NULL AND p.deleted_at IS NULL AND p.status IN ('created','running') AND NOT p.paused
        AND mt.deleted_at IS NULL AND mt.status IN ('failed','timeout') AND COALESCE(mt.stopped_reason,'')<>'manual'
        AND r.auto_retry_attempt < $1 ORDER BY m.modeling_task_id`,[this.autoRetryMax])).rows;
    for(const row of rows)await this.autoRetryRun(Number(row.id),'上次建模失败且任务仍需该模型',{recovered:true}).catch(error=>console.warn('[modeling] retry failed recovery run',String(error)));
  }
  async list(taskId?:number){
    const rows=await this.pool.query(`SELECT r.task_id,r.system_id,r.trigger_kind,r.source_task_id,r.source_intent_id,r.base_version_id,r.submissions,r.summary,r.updated_at,r.auto_retry_attempt,r.retry_of,
      s.name,s.target,s.environment,s.auth_context,CASE WHEN t.paused AND t.status NOT IN ('done','failed','timeout') THEN 'paused' ELSE t.status END AS status,t.paused,t.queued,t.stopped_reason,t.created_at,t.completed_at,
      (SELECT count(*)::int FROM business_model_versions v WHERE v.system_id=r.system_id AND v.scope_key=r.scope_key) AS version_count,
      jsonb_array_length(r.entities) AS entity_count,(SELECT count(*)::int FROM jsonb_object_keys(r.document->'paths')) AS path_count,
      (SELECT jsonb_agg(jsonb_build_object('id',p.id,'name',p.name,'version_id',l.version_id)) FROM task_business_models l JOIN tasks p ON p.id=l.task_id WHERE l.modeling_task_id=r.task_id) AS linked_tasks
      FROM business_model_runs r JOIN tasks t ON t.id=r.task_id JOIN business_systems s ON s.id=r.system_id
      WHERE t.deleted_at IS NULL AND ($1::bigint IS NULL OR EXISTS(SELECT 1 FROM task_business_models l WHERE l.task_id=$1 AND l.modeling_task_id=r.task_id))
      ORDER BY r.task_id DESC LIMIT 500`,[taskId??null]);
    return rows.rows;
  }
  async get(id:number){
    const row=(await this.pool.query(`SELECT r.*,s.name,s.target,s.environment,s.auth_context,s.asset_id,CASE WHEN t.paused AND t.status NOT IN ('done','failed','timeout') THEN 'paused' ELSE t.status END AS status,t.paused,t.queued,t.stopped_reason,t.deadline_at
      FROM business_model_runs r JOIN tasks t ON t.id=r.task_id JOIN business_systems s ON s.id=r.system_id WHERE r.task_id=$1 AND t.deleted_at IS NULL`,[id])).rows[0];
    if(!row)throw new ModelingError('建模任务不存在',404);
    const versions=(await this.pool.query('SELECT id,run_task_id,summary,path_count,operation_count,created_at FROM business_model_versions WHERE system_id=$1 AND scope_key=$2 ORDER BY id DESC',[row.system_id,row.scope_key])).rows;
    const events=(await this.pool.query("SELECT seq,event_type,payload,ts AS created_at FROM business_events WHERE business_id=$1 AND (business_kind='modeling' OR (business_kind='task' AND event_type LIKE 'modeling_%')) ORDER BY seq DESC LIMIT 200",[String(id)])).rows;
    const links=(await this.pool.query('SELECT l.*,t.name,t.status FROM task_business_models l JOIN tasks t ON t.id=l.task_id WHERE l.modeling_task_id=$1',[id])).rows;
    return {...row,versions,events,linked_tasks:links,endpoints:endpointIndex(row.document)};
  }
  private async lockRun(c:PoolClient,id:number){
    const task=(await c.query("SELECT * FROM tasks WHERE id=$1 AND kind='modeling' AND status='running' AND paused=FALSE AND queued=FALSE AND deleted_at IS NULL FOR UPDATE",[id])).rows[0];
    if(!task)throw new ModelingError('建模任务已暂停、终止或尚未运行',409);
    const run=(await c.query('SELECT * FROM business_model_runs WHERE task_id=$1 FOR UPDATE',[id])).rows[0];
    if(!run)throw new ModelingError('建模记录不存在',404);
    return run;
  }
  async submit(id:number,input:ModelingSubmission){
    const c=await this.pool.connect();try{
      await c.query('BEGIN');const run=await this.lockRun(c,id);
      if(run.finish_requested)throw new ModelingError('本轮已调用 api_model_done 提交交付，不再接受草稿修改');
      if(input.openapi!==undefined&&!object(input.openapi))throw new ModelingError('openapi 必须是文档对象');
      if(input.components!==undefined&&!object(input.components))throw new ModelingError('components 必须是对象');
      let paths:JsonObject|undefined,adjustments:string[]=[];
      if(input.paths!==undefined){
        const target=(await c.query('SELECT target FROM business_systems WHERE id=$1',[run.system_id])).rows[0]?.target as string|undefined;
        let normalized:{paths:JsonObject;adjustments:string[]};
        try{normalized=normalizeSubmissionPaths(input.paths,target);}catch(e){throw new ModelingError((e as Error).message);}
        paths=normalized.paths;adjustments=normalized.adjustments;
      }
      // openapi can be a full document or only metadata; merge it as a patch so
      // an incremental update never wipes previously submitted paths/components.
      const base=input.openapi===undefined?run.document as JsonObject:mergeDocument(run.document as JsonObject,input.openapi as JsonObject);
      const doc=mergeDocument(base,{...(paths!==undefined?{paths}:{}),...(input.components!==undefined?{components:input.components}:{})});
      const errors=validateDocument(doc);if(errors.length)throw new ModelingError(errors.join('；')+'。提交格式：paths 必须是对象，键只用 / 开头的路径（如 "/admin/login"），不能是字符串、空字符串、完整 URL 或占位名；responses 只放状态码；文档头放 openapi，实体放最外层 entities。只修正本批错误，不必重发全部已保存内容。');
      const entities=input.entities===undefined?run.entities:validateEntities(input.entities);
      await c.query('UPDATE business_model_runs SET document=$2::jsonb,entities=$3::jsonb,submissions=submissions+1,updated_at=now() WHERE task_id=$1',[id,JSON.stringify(doc),JSON.stringify(entities)]);
      const counters={path_count:Object.keys(doc.paths as JsonObject).length,operation_count:endpointIndex(doc).length,entity_count:entities.length,...(adjustments.length?{adjusted_paths:adjustments}:{})};
      await this.event(c,id,'modeling_submitted',{...counters,note:input.note??''});await c.query('COMMIT');return counters;
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  async requestFinish(id:number,summary:string){
    if(!summary.trim())throw new ModelingError('请说明覆盖范围、未覆盖模块和推断内容');
    const c=await this.pool.connect();try{
      await c.query('BEGIN');const run=await this.lockRun(c,id);
      const errors=validateDocument(run.document,true);if(errors.length)throw new ModelingError(errors.join('；'));
      if(!run.submissions)throw new ModelingError('本次尚未提交或核验模型');
      await c.query('UPDATE business_model_runs SET finish_requested=TRUE,summary=$2,updated_at=now() WHERE task_id=$1',[id,summary.slice(0,16000)]);
      await c.query('COMMIT');return {accepted:true,message:'交付已提交，当前运行成功结束后发布结果'};
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
  }
  async publish(id:number){
    const c=await this.pool.connect();let parents:number[]=[];try{
      await c.query('BEGIN');
      // Match request()'s system lock: a newly attached consumer must not miss publication.
      await c.query('SELECT id FROM business_systems WHERE id=(SELECT system_id FROM business_model_runs WHERE task_id=$1) FOR UPDATE',[id]);
      const run=await this.lockRun(c,id);
      if(!run.finish_requested)throw new ModelingError('Agent 未调用 api_model_done，草稿已保留，任务未完成');
      const errors=validateDocument(run.document,true);if(errors.length)throw new ModelingError(errors.join('；'));
      const version=(await c.query(`INSERT INTO business_model_versions(system_id,run_task_id,document,entities,summary,path_count,operation_count,scope_key)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,[run.system_id,id,JSON.stringify(run.document),JSON.stringify(run.entities),run.summary,Object.keys(run.document.paths).length,endpointIndex(run.document).length,run.scope_key])).rows[0];
      parents=(await c.query('UPDATE task_business_models SET version_id=$2 WHERE modeling_task_id=$1 RETURNING task_id',[id,version.id])).rows.map(r=>Number(r.task_id));
      await c.query(`UPDATE exploration_nodes n SET state='open',blocked_reason=NULL,claimed_by=NULL,claimed_at=NULL,updated_at=now()
        FROM tasks t WHERE n.task_id=t.id AND t.status IN ('created','running','paused') AND t.deleted_at IS NULL
        AND n.state='blocked' AND n.blocked_reason='business_modeling' AND n.claimed_by IS NULL
        AND EXISTS(SELECT 1 FROM intent_business_models im WHERE im.intent_id=n.id)
        AND NOT EXISTS(SELECT 1 FROM intent_business_models im JOIN task_business_models m ON m.task_id=im.task_id AND m.system_id=im.system_id WHERE im.intent_id=n.id AND m.version_id IS NULL)`);
      await c.query("UPDATE tasks SET status='done',completed_at=now(),updated_at=now() WHERE id=$1",[id]);
      await this.event(c,id,'modeling_completed',{version_id:Number(version.id),system_id:Number(run.system_id),task_ids:parents});
      for(const taskId of parents)await c.query(`INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'business_model_ready',$2::jsonb)`,[String(taskId),JSON.stringify({modeling_task_id:id,system_id:Number(run.system_id),version_id:Number(version.id)})]);
      await c.query('COMMIT');
    }catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
    for(const taskId of parents)this.wake(taskId);
  }
  async catalog(taskId:number){
    return (await this.pool.query(`SELECT l.system_id,l.modeling_task_id,l.version_id,l.initial_gate,s.name,s.target,t.status,
      v.summary,v.path_count,v.operation_count FROM task_business_models l JOIN business_systems s ON s.id=l.system_id
      LEFT JOIN tasks t ON t.id=l.modeling_task_id LEFT JOIN business_model_versions v ON v.id=l.version_id WHERE l.task_id=$1 ORDER BY l.system_id`,[taskId])).rows;
  }
  async conversationCatalog(conversationId:number){
    return (await this.pool.query(`SELECT r.system_id,r.task_id AS modeling_task_id,r.source_task_id,s.name,s.target,
      CASE WHEN t.paused AND t.status NOT IN ('done','failed','timeout') THEN 'paused' ELSE t.status END AS status,
      v.id AS version_id,v.summary,v.path_count,v.operation_count
      FROM business_model_runs r JOIN tasks t ON t.id=r.task_id JOIN business_systems s ON s.id=r.system_id
      LEFT JOIN business_model_versions v ON v.run_task_id=r.task_id
      WHERE r.source_conversation_id=$1 AND t.deleted_at IS NULL ORDER BY r.task_id DESC LIMIT 500`,[conversationId])).rows;
  }
  async readForConversation(conversationId:number,systemId:number,path?:string){
    const record=(await this.pool.query(`SELECT r.task_id,t.status,t.paused FROM business_model_runs r JOIN tasks t ON t.id=r.task_id
      WHERE r.source_conversation_id=$1 AND r.system_id=$2 AND t.deleted_at IS NULL ORDER BY r.task_id DESC LIMIT 1`,[conversationId,systemId])).rows[0];
    if(!record)throw new ModelingError('当前对话未发起该系统的建模，请先查询建模目录',404);
    return {modeling_task_id:record.task_id,status:record.paused?'paused':record.status,...await this.readForTask(Number(record.task_id),systemId,path)};
  }
  async readForTask(taskId:number,systemId:number,path?:string){
    const draft=(await this.pool.query('SELECT * FROM business_model_runs WHERE task_id=$1 AND system_id=$2',[taskId,systemId])).rows[0];
    if(draft){
      if(path){if(!draft.document.paths?.[path])throw new ModelingError('草稿没有此路径',404);return {document:{...draft.document,paths:{[path]:draft.document.paths[path]}},entities:draft.entities};}
      return {endpoints:endpointIndex(draft.document).slice(0,500),entities:draft.entities,hint:'按 path 读取需要核验的草稿接口'};
    }
    const row=(await this.pool.query(`SELECT v.* FROM task_business_models l JOIN business_model_versions v ON v.id=l.version_id WHERE l.task_id=$1 AND l.system_id=$2`,[taskId,systemId])).rows[0];
    if(!row)throw new ModelingError('当前任务未关联该系统的已发布模型',404);
    const doc=row.document as JsonObject;
    if(path){if(!object(doc.paths)||!doc.paths[path])throw new ModelingError('模型没有此路径',404);return {...row,document:{...doc,paths:{[path]:doc.paths[path]}}};}
    // First read is a bounded index; full operations are read by path.
    return {version_id:row.id,summary:row.summary,entities:row.entities,endpoints:endpointIndex(doc).slice(0,500),hint:'使用 path 读取接口参数与响应；版本由测试任务的关联记录固定'};
  }
  async version(id:number){
    const row=(await this.pool.query('SELECT * FROM business_model_versions WHERE id=$1',[id])).rows[0];
    if(!row)throw new ModelingError('模型版本不存在',404);return row;
  }
  async retry(id:number,taskId?:number){
    const record=await this.get(id);
    if(['created','running','paused'].includes(record.status))throw new ModelingError('当前建模尚未结束，请使用运行或继续',409);
    if(taskId&&!record.linked_tasks.some((t:{task_id:unknown})=>Number(t.task_id)===taskId))throw new ModelingError('此测试任务未关联原建模记录');
    const pending=record.status!=='done'?record.linked_tasks.filter((t:{version_id:unknown})=>t.version_id===null):[];
    const sources:number[]=pending.length?pending.map((t:{task_id:unknown})=>Number(t.task_id)):taskId?[taskId]:[];
    const original=(await this.pool.query('SELECT network_mode,network_channel_id,network_version FROM tasks WHERE id=$1',[id])).rows[0];
    const retained={mode:original.network_mode,channelId:original.network_channel_id,version:original.network_version};
    const inputs=sources.length?sources:[undefined];
    const results=[];
    for(const source of inputs)results.push(await this.request({network_binding:source?undefined:retained,target:record.target,name:record.name,environment:record.environment,auth_context:record.auth_context,task_id:source,draft_from:record.status==='done'?undefined:id,trigger:'manual',reason:`继续建模 #${id}，核验已有结果并补齐缺口`,retry_of:id,auto_retry_attempt:0}));
    return results[0]!;
  }
}
