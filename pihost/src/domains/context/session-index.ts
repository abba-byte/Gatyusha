import type {Pool} from 'pg';
import {relatedDocuments} from './related.ts';
import {contextAuthorization} from './authorization.ts';
import {contextHash,contextScopeKey,type ContextScope,type ContextDocumentInput,type ContextReference,type ContextCheckpointState,type ContextCheckpointHost} from './types.ts';

export function validateCheckpoint(state:ContextCheckpointState,host:ContextCheckpointHost){
  const fields=Object.keys(state);
  if(fields.some(key=>!['stage','next_steps','unknown_actions','evidence_refs','executed_receipts','hypothesis_versions','analyzed_refs'].includes(key))||typeof state.stage!=='string'||!state.stage.trim())throw new Error('Checkpoint may describe a stage, never change task/attempt/completion state');
  for(const key of ['next_steps','unknown_actions','evidence_refs','executed_receipts','hypothesis_versions','analyzed_refs'] as const){
    const values=state[key];
    if(values===undefined&&(key==='executed_receipts'||key==='hypothesis_versions'||key==='analyzed_refs'))continue;
    if(!Array.isArray(values)||values.length>128||values.some(value=>typeof value!=='string'||!value.trim()||value.length>8000))throw new Error('Checkpoint arrays require at most 128 nonempty entries; preserve longer plans in referenced documents');
  }
  if(state.analyzed_refs?.some(ref=>!state.evidence_refs.includes(ref)))throw new Error('Analyzed references must also be listed as evidence; this declaration never grants acceptance');
  if(!Number.isSafeInteger(host.messageWatermark)||host.messageWatermark<0||!host.messageFingerprint)throw new Error('Checkpoint requires host message ownership and fingerprint');
  if(host.coveredMessages!==undefined&&(!Number.isSafeInteger(host.coveredMessages)||host.coveredMessages<0||host.coveredMessages>host.messageWatermark))throw new Error('Invalid covered message watermark');
}

/** Durable, exact-text index scoped to already-authorized messages from one
 * host business identity. It never offers arbitrary task IDs or source IDs. */
export class SessionContextIndex {
  readonly scopeKey:string;
  constructor(readonly pool:Pool,readonly scope:ContextScope){this.scopeKey=contextScopeKey(scope);}
  authorization(){return contextAuthorization(this.pool,this.scope);}
  /** Persist a completed tool result as it arrives so a checkpoint can still
   * pin it after native compaction removed it from the live message window. */
  async rememberToolResult(toolCallId:string,toolName:string,content:unknown,isError=false){
    if(!toolCallId||!Array.isArray(content))return undefined;
    return (await this.store({sourceKey:'tool:'+toolCallId,sourceKind:'tool_result',text:JSON.stringify(content),
      metadata:{tool_call_id:toolCallId,tool_name:toolName,is_error:!!isError}})).ref;
  }
  private async storedToolResult(key:string):Promise<string|undefined>{
    const authority=await this.authorization();
    const rows=(await this.pool.query(`SELECT ref,body_hash,body FROM context_documents
      WHERE scope_key=$1 AND authority_hash=$2 AND source_kind='tool_result' AND (source_key=$3 OR source_key LIKE $4)
      ORDER BY (source_key=$3) DESC,ref LIMIT 2`,[this.scopeKey,authority,key,key+':%'])).rows;
    if(!rows.length)return undefined;
    if(rows.some(row=>contextHash(row.body)!==row.body_hash))throw new Error('Context document checksum mismatch');
    return String(rows[0].ref);
  }
  /** Pin the tool results a checkpoint cites. A citation that resolves to no
   * stored result is dropped rather than failing the whole checkpoint: the
   * stage/steps it records stay useful, and losing one ref must not cost a
   * model turn to retry. Every dropped key is reported back to the caller. */
  async pinTools(state:ContextCheckpointState,messages:readonly unknown[]){
    const ids=[...new Set([...state.evidence_refs,...state.executed_receipts??[]].filter(ref=>ref.startsWith('tool:')))];
    const pinnedTools:Record<string,string>={};
    const dropped:string[]=[];
    const previous=ids.length?await this.checkpoint():null;
    for(const key of ids){
      const id=key.slice(5);
      const matches=messages.filter((m:any)=>m?.role==='toolResult'&&String(m.toolCallId)===id) as Record<string,any>[];
      const unique=matches.length?matches.filter((m,i)=>matches.findIndex(o=>JSON.stringify(o.content)===JSON.stringify(m.content))===i):[];
      if(unique.length===1){
        const result=unique[0]!;
        pinnedTools[key]=(await this.store({sourceKey:key,sourceKind:'tool_result',text:JSON.stringify(result.content),
          metadata:{tool_call_id:result.toolCallId,tool_name:result.toolName,is_error:!!result.isError}})).ref;
        continue;
      }
      if(previous?.status==='current'&&previous.host?.pinnedTools?.[key]){
        pinnedTools[key]=previous.host.pinnedTools[key];continue;
      }
      const stored=await this.storedToolResult(key);
      if(stored){pinnedTools[key]=stored;continue;}
      dropped.push(key);
    }
    return {pinnedTools,dropped};
  }
  async pinnedDocuments(checkpoint:any){
    if(checkpoint?.status!=='current')return [];
    const refs=[...new Set<string>([...checkpoint.state.evidence_refs,...checkpoint.state.executed_receipts??[],...Object.values(checkpoint.host?.pinnedTools??{})]
      .filter((ref:string)=>ref.startsWith('context:')))];
    if(!refs.length)return [];
    const authority=await this.authorization();
    const rows=(await this.pool.query(`SELECT ref,body_hash,body,source_kind,metadata FROM context_documents
      WHERE scope_key=$1 AND authority_hash=$2 AND ref=ANY($3::text[]) ORDER BY ref`,[this.scopeKey,authority,refs])).rows;
    if(rows.length!==refs.length||rows.some(row=>contextHash(row.body)!==row.body_hash))
      throw new Error('当前检查点的关键证据缺失、权限变化或校验失败，请重新核对原始记录');
    return rows;
  }
  /** Recheck ownership once per projection. Reusing a durable reference must
   * not resend every old response body to PostgreSQL on every model turn. */
  requestWriter(){
    let snapshot:Promise<{authority:string;refs:Set<string>}>|undefined;
    const load=async()=>{
      const authority=await this.authorization();
      const rows=await this.pool.query('SELECT ref FROM context_documents WHERE scope_key=$1 AND authority_hash=$2',[this.scopeKey,authority]);
      return {authority,refs:new Set<string>(rows.rows.map(row=>row.ref))};
    };
    return {store:async(input:ContextDocumentInput)=>{
      const {authority,refs}=await (snapshot??=load());
      const version=contextHash(input.text),ref=contextHash([this.scopeKey,input.sourceKey,input.sourceKind,version,authority]);
      if(refs.has('context:'+ref))return {ref:'context:'+ref,version,characters:input.text.length,source_key:input.sourceKey,source_kind:input.sourceKind};
      const saved=await this.store(input);
      refs.add(saved.ref);
      return saved;
    }};
  }
  async store(input:ContextDocumentInput):Promise<ContextReference>{
    if(!input.sourceKey||!input.sourceKind||typeof input.text!=='string')throw new Error('Invalid context document');
    const authority=await this.authorization(),bodyHash=contextHash(input.text);
    const ref='context:'+contextHash([this.scopeKey,input.sourceKey,input.sourceKind,bodyHash,authority]);
    await this.pool.query(`INSERT INTO context_documents(scope_key,ref,task_id,conversation_id,intent_id,role,business_id,session_id,source_key,source_kind,source_policy,authority_hash,body_hash,body,metadata)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb) ON CONFLICT(scope_key,ref) DO NOTHING`,
      [this.scopeKey,ref,this.scope.taskId??null,this.scope.conversationId??null,this.scope.intentId??null,this.scope.role,this.scope.businessId,this.scope.sessionId,input.sourceKey,input.sourceKind,this.scope.sourcePolicy,authority,bodyHash,input.text,JSON.stringify(input.metadata??{})]);
    return {ref,version:bodyHash,characters:input.text.length,source_key:input.sourceKey,source_kind:input.sourceKind};
  }
  async read(input:{ref:string;offset?:number;length?:number;known_version?:string;force_full?:boolean}){
    if(typeof input.ref!=='string'||!/^context:[a-f0-9]{64}$/.test(input.ref))throw new Error('Invalid context reference');
    const authority=await this.authorization();
    const row=(await this.pool.query(`SELECT ref,body_hash,body,source_key,source_kind,task_id,conversation_id,intent_id,role,business_id,session_id,source_policy,metadata,authority_hash FROM context_documents WHERE scope_key=$1 AND ref=$2`,[this.scopeKey,input.ref])).rows[0];
    if(!row)return {status:'not_found',ref:input.ref,reason:'Reference is not in this host-owned context scope'};
    if(row.authority_hash!==authority)return {status:'stale_authorization',ref:input.ref,reason:'Source relation, scope or policy changed; use current authorized source tools. Historical transcript is retained.'};
    if(contextHash(row.body)!==row.body_hash)throw new Error('Context document checksum mismatch');
    const offset=Math.max(0,Number(input.offset)||0),length=Math.min(32000,Math.max(1,Number(input.length)||8000));
    if(!Number.isSafeInteger(offset)||!Number.isSafeInteger(length))throw new Error('Invalid context read window');
    // Never return unchanged merely because a caller supplied a previous hash.
    // This index cannot prove that a full copy is in the current provider request.
    const body=String(row.body),text=body.slice(offset,offset+length);
    return {status:'full',ref:row.ref,version:row.body_hash,source_key:row.source_key,source_kind:row.source_kind,
      source_session:row.session_id,metadata:row.metadata,historical_transcript:true,not_execution_or_acceptance:true,
      source:{task_id:row.task_id,conversation_id:row.conversation_id,intent_id:row.intent_id,role:row.role,business_id:row.business_id,session_id:row.session_id,source_policy:row.source_policy},
      text,offset,total_characters:body.length,next_offset:offset+text.length<body.length?offset+text.length:null,authority_revision:authority};
  }
  async search(input:{q?:string;alternatives?:string[];related?:boolean;ref?:string;after?:string;limit?:number}={}){
    const authority=await this.authorization(),query=String(input.q??'').trim(),limit=Math.min(50,Math.max(1,Number(input.limit)||12));
    if(query.length>1000||!Number.isSafeInteger(limit))throw new Error('Invalid context search');
    if(input.ref)return this.read({ref:input.ref});
    const alternatives=input.alternatives??[];
    if(!Array.isArray(alternatives)||alternatives.length>8||alternatives.some(q=>typeof q!=='string'||!q.trim()||q.length>256))throw new Error('Invalid alternative search terms');
    const terms=[query,...alternatives.map(q=>q.trim())].filter(Boolean);
    const after=String(input.after??'');
    if(input.related){
      if(!terms.length)throw new Error('Related search needs a query');
      // Bound memory and keep this optional ranking off the normal request path.
      const rows=(await this.pool.query(`SELECT ref,body_hash AS version,source_key,source_kind,left(body,8192) AS sample
        FROM context_documents WHERE scope_key=$1 AND authority_hash=$2 AND ref>$3 ORDER BY ref LIMIT 129`,
        [this.scopeKey,authority,after])).rows;
      const page=rows.slice(0,128);
      const ranked=relatedDocuments(page as {ref:string;sample:string}[],terms.join(' '));
      return {items:ranked.slice(0,limit),authority_revision:authority,has_more:rows.length>128,
        next_after:rows.length>128?page.at(-1)?.ref:null,lower_ranked_omitted:ranked.length>limit,
        coverage:'Local term co-occurrence, first 8192 characters per document, ranked within this page only. Use exact search or enumerate for full coverage.',
        empty_is_not_no_evidence:true,not_execution_or_acceptance:true};
    }
    const rows=(await this.pool.query(`SELECT ref,body_hash AS version,source_key,source_kind,task_id,conversation_id,intent_id,role,business_id,session_id,source_policy,
      length(body) AS characters,left(body,240) AS preview,metadata FROM context_documents
      WHERE scope_key=$1 AND authority_hash=$2 AND ref>$3 AND (cardinality($4::text[])=0 OR EXISTS
        (SELECT 1 FROM unnest($4::text[]) AS term WHERE strpos(lower(body),lower(term))>0 OR strpos(lower(source_key),lower(term))>0))
      ORDER BY ref LIMIT $5`,[this.scopeKey,authority,after,terms,limit+1])).rows;
    const items=rows.slice(0,limit);
    return {items,has_more:rows.length>limit,next_after:rows.length>limit?items.at(-1)?.ref:null,authority_revision:authority,
      coverage:'already_indexed_authorized_session_documents',empty_is_not_no_evidence:true,
      notice:'Index search is not exhaustive evidence discovery. Task facts and unindexed evidence remain available through authorized source tools.'};
  }
  async saveCheckpoint(state:ContextCheckpointState,host:ContextCheckpointHost){
    if(this.scope.sourcePolicy==='snapshot'||this.scope.sourcePolicy==='none')throw new Error('This context scope cannot write checkpoints');
    const str=(v:unknown)=>typeof v==='string'?v.trim():typeof v==='number'||typeof v==='boolean'?String(v):'';
    const arr=(v:unknown):string[]|undefined=>{if(v===undefined)return undefined;const values=Array.isArray(v)?v:v===null?[]:[v];return values.map(str).filter(Boolean).slice(0,128).map(value=>value.length>8000?value.slice(0,8000):value);};
    let normalized:ContextCheckpointState={...state,stage:str(state.stage),next_steps:arr(state.next_steps)??[],unknown_actions:arr(state.unknown_actions)??[],evidence_refs:arr(state.evidence_refs)??[],analyzed_refs:arr(state.analyzed_refs),executed_receipts:arr(state.executed_receipts),hypothesis_versions:arr(state.hypothesis_versions)};
    if(normalized.analyzed_refs?.length)normalized={...normalized,evidence_refs:[...new Set([...normalized.evidence_refs,...normalized.analyzed_refs])]};
    validateCheckpoint(normalized,host);
    const authority=await this.authorization();
    if(host.authorityFingerprint&&host.authorityFingerprint!==authority)throw new Error('Checkpoint authorization changed before save');
    const contextRefs=[...new Set([...normalized.evidence_refs,...normalized.analyzed_refs??[],...normalized.executed_receipts??[],...Object.values(host.pinnedTools??{})].filter(ref=>ref.startsWith('context:')))];
    let droppedContext:string[]=[];
    if(contextRefs.length){
      const visible=new Set((await this.pool.query('SELECT ref FROM context_documents WHERE scope_key=$1 AND authority_hash=$2 AND ref=ANY($3::text[])',[this.scopeKey,authority,contextRefs])).rows.map((row:{ref:string})=>row.ref));
      droppedContext=contextRefs.filter(ref=>!visible.has(ref));
      if(droppedContext.length){
        const drop=new Set(droppedContext);
        normalized={...normalized,evidence_refs:normalized.evidence_refs.filter(ref=>!drop.has(ref)),
          analyzed_refs:normalized.analyzed_refs?.filter(ref=>!drop.has(ref)),executed_receipts:normalized.executed_receipts?.filter(ref=>!drop.has(ref))};
        if(host.pinnedTools)host={...host,pinnedTools:Object.fromEntries(Object.entries(host.pinnedTools).filter(([,ref])=>!drop.has(ref)))};
      }
    }
    const dropped=host.droppedTools??[];
    const storedHost={...host,authorityFingerprint:authority,intentAttempt:this.scope.attempt??host.intentAttempt};
    delete storedHost.droppedTools;
    const row=(await this.pool.query(`INSERT INTO context_checkpoints(scope_key,task_id,conversation_id,intent_id,role,business_id,session_id,source_policy,authority_hash,state,host)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb) RETURNING revision,created_at`,[this.scopeKey,this.scope.taskId??null,this.scope.conversationId??null,this.scope.intentId??null,this.scope.role,this.scope.businessId,this.scope.sessionId,this.scope.sourcePolicy,authority,JSON.stringify(normalized),JSON.stringify(storedHost)])).rows[0];
    const warnings:string[]=[];
    if(dropped.length)warnings.push(`${dropped.length} 个 tool: 引用不存在，已从本次检查点中丢弃；checkpoint 已保存。后续请只引用确实出现过的工具调用编号，或改用 context: 引用。`);
    if(droppedContext.length)warnings.push(`${droppedContext.length} 个 context: 引用不可用（无法照抄 read_context 返回的 ref），已从本次检查点中丢弃；checkpoint 已保存，请改用真实引用或直接引用事实/执行回执。`);
    return {revision:Number(row.revision),created_at:row.created_at,state:normalized,host:{...storedHost},delivery_only:true,not_completed:true,
      ...(dropped.length?{dropped_tool_refs:dropped}:{}),...(droppedContext.length?{dropped_context_refs:droppedContext}:{}),...(warnings.length?{warning:warnings.join(' ')}:{})};
  }
  async checkpoint(){
    const authority=await this.authorization();
    const row=(await this.pool.query('SELECT revision,state,host,authority_hash,session_id,created_at FROM context_checkpoints WHERE scope_key=$1 ORDER BY revision DESC LIMIT 1',[this.scopeKey])).rows[0];
    if(!row)return null;
    if(row.authority_hash!==authority)return {revision:Number(row.revision),status:'stale_authorization',requires_current_state:true};
    if(this.scope.attempt!==undefined&&row.host?.intentAttempt!==undefined&&Number(row.host.intentAttempt)!==this.scope.attempt)return {revision:Number(row.revision),status:'stale_attempt',requires_current_state:true};
    if(row.host?.restoredFromArchive)return {...row,revision:Number(row.revision),status:'restored',requires_current_state:true,delivery_only:true,not_completed:true};
    return {...row,revision:Number(row.revision),status:'current',delivery_only:true,not_completed:true};
  }
}
