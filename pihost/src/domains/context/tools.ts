import type {ToolDefinition} from '@earendil-works/pi-coding-agent';
import {SessionContextIndex} from './session-index.ts';
import {ContextWorksets} from './worksets.ts';
import type {ContextCheckpointHost,ContextCheckpointState} from './types.ts';

type ToolInput=Record<string,any>;
const integer={type:'integer',minimum:0},string={type:'string'};
/** Host-owned tools: no task/session/role selectors are accepted from a model. */
export function createContextTools(index:SessionContextIndex,worksets?:ContextWorksets,options:{checkpointHost?:(state:ContextCheckpointState)=>ContextCheckpointHost|Promise<ContextCheckpointHost>;canReadFacts?:boolean}={}):ToolDefinition[]{
  const tool=(name:string,description:string,properties:Record<string,unknown>,required:string[],execute:(p:ToolInput)=>Promise<unknown>)=>({
    name,label:name,description,parameters:{type:'object',properties,required,additionalProperties:true},
    execute:async(_callId:string,input:unknown)=>{
      const params=input as ToolInput;
      if(!params||typeof params!=='object'||Array.isArray(params))throw new Error('Context tool accepts only its documented fields; ownership is fixed by host');
      // Narrative extras such as progress/stage_note are ignored; host ownership selectors are still rejected.
      const forbidden=new Set(['taskId','task_id','intentId','intent_id','role','businessId','business_id','sessionId','session_id','conversationId','conversation_id','scope','attempt','sourcePolicy','source_policy','authority']);
      if(Object.keys(params).some(key=>!Object.hasOwn(properties,key)&&forbidden.has(key)))throw new Error('Context tool accepts only its documented fields; ownership is fixed by host');
      const clean=Object.fromEntries(Object.entries(params).filter(([key])=>Object.hasOwn(properties,key)));
      const result=await execute(clean);return {content:[{type:'text',text:JSON.stringify(result)}],details:result};
    },
  } as unknown as ToolDefinition);
  const tools=[
    tool('read_context','Read exact, host-scoped historical text by reference and character window; use next_offset to continue. Historical text is not current execution or acceptance evidence.',{ref:string,offset:integer,length:{type:'integer',minimum:1,maximum:32000},known_version:string,force_full:{type:'boolean'}},['ref'],p=>index.read(p as {ref:string})),
    tool('search_context','Search indexed history. Supply alternative terms (synonyms, translations, entity aliases) together for OR matching. Set related=true for local term co-occurrence ranking on sampled text. Empty exact query enumerates all. A miss does not exclude evidence.',{q:string,related:{type:'boolean'},alternatives:{type:'array',maxItems:8,items:string},ref:string,after:string,limit:{type:'integer',minimum:1,maximum:50}},[],p=>index.search(p)),
    tool('read_context_batch','Read up to 8 historical windows together. Follow each next_offset for more.',{
      windows:{type:'array',minItems:1,maxItems:8,items:{type:'object',additionalProperties:true,required:['ref'],properties:{ref:string,offset:integer,length:{type:'integer',minimum:1,maximum:4000}}}},
      force_full:{type:'boolean'}
    },['windows'],async p=>{
      if(!Array.isArray(p.windows)||!p.windows.length||p.windows.length>8)throw new Error('Expected 1–8 windows');
      const items=[];
      for(const window of p.windows)items.push(await index.read({ref:window.ref,offset:window.offset,length:Math.min(4000,window.length??4000)}));
      return {items};
    }),
    tool('read_context_checkpoint','Read this role/business identity checkpoint, including its host watermark. It never proves execution or completion.',{},[],()=>index.checkpoint()),
  ];
  if(options.checkpointHost&&!['snapshot','none'].includes(index.scope.sourcePolicy)){
    const list={type:'array',items:{type:'string'}};
    tools.push(tool('save_context_checkpoint','Save stage, remaining steps, unknown outcomes, evidence, executed action receipt IDs and hypothesis IDs with revisions. Only stage is required; omitted lists default to empty, unknown extra fields are ignored, and analyzed_refs are merged into evidence_refs. Use context:<ref> in evidence_refs, or tool:<call ID> copied verbatim from the [tool_call_id: ...] line at the top of a tool receipt; never invent an ID, and omit the tool: entry if you cannot confirm it. Unavailable context refs are dropped with a warning. Optional analyzed_refs lists the subset actually considered. Recovery only, never completes or accepts work.',{stage:{type:'string',minLength:1},next_steps:list,unknown_actions:list,evidence_refs:list,analyzed_refs:list,executed_receipts:list,hypothesis_versions:list},['stage'],async p=>{
      const str=(v:unknown)=>typeof v==='string'?v.trim():typeof v==='number'||typeof v==='boolean'?String(v):'';
      const arr=(v:unknown)=>{const values=Array.isArray(v)?v:v===undefined||v===null?[]:[v];return values.map(str).filter(Boolean).slice(0,128).map(value=>value.length>8000?value.slice(0,8000):value);};
      const stage=str(p.stage);
      const state={stage,next_steps:arr(p.next_steps),unknown_actions:arr(p.unknown_actions),evidence_refs:arr(p.evidence_refs),analyzed_refs:arr(p.analyzed_refs),executed_receipts:arr(p.executed_receipts),hypothesis_versions:arr(p.hypothesis_versions)} as ContextCheckpointState;
      return index.saveCheckpoint(state,await options.checkpointHost!(state));
    }));
  }
  if(worksets&&options.canReadFacts===true&&index.scope.sourcePolicy==='task'&&index.scope.taskId){
    tools.push(tool('context_catalogue','Read the complete live authorized fact directory with deterministic pagination, or find exact text/graph neighbors. Includes old/inactive/unlinked facts; follow next_after until has_more=false. Delivery is not verification.',{after:integer,limit:{type:'integer',minimum:1,maximum:100},q:string,related_to:{type:'integer',minimum:1}},[],p=>worksets.catalogue(index.scope,p)));
    tools.push(tool('read_context_fact','Read a current authorized fact and its visible relationships in full; historical summaries never replace its evidence or completion checks.',{id:{type:'integer',minimum:1}},['id'],p=>worksets.fact(index.scope,Number(p.id))));
  }
  return tools;
}
