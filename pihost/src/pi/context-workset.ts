import {createHash} from 'node:crypto';

type Message=Record<string,any>;
export interface HistoryIndex {
  store(input:{sourceKey:string;sourceKind:string;text:string;metadata?:Record<string,unknown>}):Promise<{ref:string;version?:string;characters?:number}>;
}
export interface HistoryCheckpoint {state?:Record<string,any>;host?:{messageWatermark?:number;coveredMessages?:number;messageFingerprint?:string};[key:string]:any}
export const messageFingerprint=(messages:readonly unknown[])=>createHash('sha256').update(JSON.stringify(messages)).digest('hex');
export const CONTEXT_WORKSET_GUIDANCE='\n【上下文与证据索引】旧阶段的长正文可能以read_context引用提供，原始转录、工具执行回执和证据仍完整保留。需要依赖其内容判断时读取原文，按next_offset继续；检索命中、摘要、已读或检查点均不代表实际执行/验收。阶段切换前用save_context_checkpoint保存stage、全部next_steps、unknown_actions、executed_receipts、hypothesis_versions和evidence_refs，只保存可核对状态，不保存隐含思维链、不结束意图、不增加attempt。要固定某次工具结果时，从该结果的回执首行【tool_call_id: …】原样取出编号写成tool:编号；不要自行编号或猜测。无法确认编号时不要写tool:条目，只引用已读取的context:引用或省略该条。结果未知动作先核对原回执，不能盲目重放。原始任务、当前约束和未验收事项优先，材料或权限变化后重新读取。';
export function checkpointHost(messages:readonly unknown[]){
  // The currently executing assistant call stays in the live tail with its result.
  let covered=messages.length;
  while(covered>0&&(messages[covered-1] as Message)?.role==='toolResult')covered--;
  if(covered>0&&(messages[covered-1] as Message)?.role==='assistant')covered--;
  return {messageWatermark:covered,coveredMessages:covered,messageFingerprint:messageFingerprint(messages.slice(0,covered))};
}
const protectedTools=/^(?:read_context_checkpoint|save_context_checkpoint|record_|report_|save_|prove_|resolve_|finish_|confirm_|submit_|dispatch_|resume_|pause_|stop_|set_|update_|delete_|create_)/i;
const byteSize=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
function textBlocks(row:Message):boolean{return Array.isArray(row.content)&&row.content.length>0&&row.content.every((block:any)=>block?.type==='text'&&typeof block.text==='string');}
function recentBoundary(messages:readonly unknown[],keep:number){
  let start=Math.max(0,messages.length-keep);
  while(start>0&&(messages[start] as Message)?.role==='toolResult')start--;
  return start;
}
function safeCheckpointBoundary(messages:readonly unknown[],checkpoint?:HistoryCheckpoint){
  if(!checkpoint||checkpoint.status&&checkpoint.status!=='current')return 0;
  const host=checkpoint.host??checkpoint,covered=Number(host.coveredMessages??host.messageWatermark??0);
  if(!Number.isSafeInteger(covered)||covered<=0||covered>messages.length||host.messageFingerprint!==messageFingerprint(messages.slice(0,covered)))return 0;
  const retainedIds=new Set<string>();
  for(const value of messages.slice(covered)){const row=value as Message;if(row?.role==='toolResult')retainedIds.add(String(row.toolCallId));}
  for(const value of messages.slice(0,covered)){const row=value as Message;if(row?.role==='assistant'&&Array.isArray(row.content)&&row.content.some((b:any)=>b?.type==='toolCall'&&retainedIds.has(String(b.id))))return 0;}
  return covered;
}
export interface HistoryProjectionStats {originalBytes:number;projectedBytes:number;indexedCharacters:number;externalizedResults:number;checkpointMessages:number}
/** Request-only projection. Native messages, tool receipts, signatures and recorded events are never mutated. */
export async function projectWorksetHistory<T>(messages:readonly T[],index:HistoryIndex,options:{checkpoint?:HistoryCheckpoint;keepRecent?:number;inlineCharacters?:number}={}){
  const stats:HistoryProjectionStats={originalBytes:byteSize(messages),projectedBytes:0,indexedCharacters:0,externalizedResults:0,checkpointMessages:0};
  const recent=recentBoundary(messages,options.keepRecent??8);
  let covered=Math.min(recent,safeCheckpointBoundary(messages,options.checkpoint));
  const forceFull=new Set<string>();
  if(options.checkpoint?.status==='current'){
    const state=options.checkpoint.state;
    for(const ref of [...state?.evidence_refs??[],...state?.executed_receipts??[]]){
      if(typeof ref==='string'&&!ref.startsWith('context:'))forceFull.add(ref.replace(/^tool:/,''));
    }
  }
  for(const value of messages){const row=value as Message;if(row?.role==='assistant'&&Array.isArray(row.content))for(const block of row.content){if(block?.type==='toolCall'&&(block.arguments?.force_full===true||Array.isArray(block.arguments?.nodes)&&block.arguments.nodes.some((node:any)=>node?.force_full===true)))forceFull.add(String(block.id));}}
  const projected:T[]=[];
  // Keep explicitly pinned reads and their complete assistant/tool group.
  const pinned=messages.slice(0,covered).findIndex(value=>{
    const row=value as Message;
    return row?.role==='toolResult'&&forceFull.has(String(row.toolCallId));
  });
  if(pinned>=0)covered=recentBoundary(messages,messages.length-pinned);
  if(covered){
    const historical=messages.slice(0,covered),fingerprint=messageFingerprint(historical);
    // Private reasoning/signatures belong to the native transcript only.
    const body=JSON.stringify(historical.map(value=>{
      const row=value as Message;
      if(row.role!=='assistant'||!Array.isArray(row.content))return value;
      return {role:row.role,timestamp:row.timestamp,content:row.content.flatMap<Message>((block:any)=>
        block.type==='text'?[{type:'text',text:block.text}]:block.type==='toolCall'?[{type:'toolCall',id:block.id,name:block.name,arguments:block.arguments}]:[])};
    }));
    const reference=await index.store({sourceKey:'stage:'+fingerprint,sourceKind:'stage_history',text:body,metadata:{messages:historical.length}});
    // Pi persists authority and dynamic prompt/tool deltas as system messages.
    // Replay all of them in order; a history checkpoint cannot replace host state.
    projected.push(...historical.filter(value=>['user','system'].includes((value as Message)?.role)));
    projected.push({role:'user',content:`【阶段历史索引】先前阶段的公开消息和工具记录可用 read_context(ref=${reference.ref}) 分段读取。检查点只保存继续工作的状态，不代表证据已读、执行已完成或验收通过；结果未知动作先核对原始回执。`,timestamp:0} as T);
    stats.indexedCharacters+=body.length;stats.checkpointMessages=historical.filter(value=>!['user','system'].includes((value as Message)?.role)).length;
  }
  for(let i=covered;i<messages.length;i++){
    const value=messages[i]!,row=value as Message;
    if(i>=recent||row?.role!=='toolResult'||row.isError===true||forceFull.has(String(row.toolCallId))||protectedTools.test(String(row.toolName))||!textBlocks(row)){projected.push(value);continue;}
    const body=JSON.stringify(row.content);
    if(body.length<(options.inlineCharacters??5000)){projected.push(value);continue;}
    const reference=await index.store({sourceKey:'tool:'+String(row.toolCallId)+':'+messageFingerprint(row.content),sourceKind:'tool_result',text:body,metadata:{tool_call_id:row.toolCallId,tool_name:row.toolName}});
    const plain=row.content.map((block:any)=>block.text).join('\n');
    const preview=plain.slice(0,1000),tail=plain.length>1400?plain.slice(-300):'';
    projected.push({...row,content:[{type:'text',text:JSON.stringify({context_reference:reference.ref,version:reference.version,tool_call_id:row.toolCallId,tool_name:row.toolName,
      characters:plain.length,excerpt:preview,tail,body_in_current_context:false,
      notice:'这是历史结果的导航节选，完整原文仍在持久索引和执行回执中。依赖其内容作判断时用read_context读取所需原文；引用或摘要不是执行、独立验证或验收凭据。'})}]} as T);
    stats.indexedCharacters+=body.length;stats.externalizedResults++;
  }
  stats.projectedBytes=byteSize(projected);
  return {messages:projected,stats};
}

/** Explicit identity: chat is a transport kind, not the report/retest role. */
export function contextRole(input:{role?:string;kind:string;agentKey?:string;worker?:string}){
  return input.role||input.agentKey||input.worker||input.kind;
}

/** Compare the actual candidate with the native input before dispatch. Match
 * ordered occurrences, including duplicate user corrections and system deltas. */
export function checkProtectedMessages(native:readonly unknown[],candidate:readonly unknown[],required:string[]){
  const authority=(rows:readonly unknown[])=>rows.filter(value=>['user','system'].includes((value as Message)?.role));
  const originals=authority(native),sent=authority(candidate);
  let cursor=0;
  for(const row of sent)if(cursor<originals.length&&JSON.stringify(row)===JSON.stringify(originals[cursor]))cursor++;
  const texts=sent.flatMap(value=>{
    const content=(value as Message).content;
    return typeof content==='string'?[content]:Array.isArray(content)?content.filter(b=>b.type==='text').map(b=>String(b.text)):[];
  });
  const missing=required.filter(text=>text&&!texts.some(s=>s.includes(text))).length;
  return {ok:cursor===originals.length&&!missing,originalMessages:originals.length,retainedMessages:cursor,missingBlocks:missing};
}
export function defaultContextStage(role:string){
  if(['reporter','report'].includes(role))return 'reporting';
  if(['retester','verification'].includes(role))return 'verification';
  if(role==='worker')return 'execution';
  if(role==='modeler')return 'modeling';
  if(['planner','business_logic','counter_planner','goals'].includes(role))return 'planning';
  if(role==='btw')return 'question';
  return 'coordination';
}
