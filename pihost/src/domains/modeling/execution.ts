import {ModelingError,MODELING_DEFAULT_TIMEOUT_SECONDS} from './service.ts';

export const MODELING_HTTP_TIMEOUT_MS=8000;
export interface ModelingEntrance {status:number;body:string}
type ProbeResult={status:string;output?:unknown;error?:string;executionFailed?:boolean};
/** Use the ordinary audited HTTP gate and configured target route, never a bypass. */
export async function probeModelingEntrance(target:string,execute:()=>Promise<ProbeResult>,signal?:AbortSignal):Promise<ModelingEntrance>{
  let last='没有收到目标响应';
  for(let attempt=0;attempt<2;attempt++){
    signal?.throwIfAborted();
    const result=await execute();signal?.throwIfAborted();
    if(result.status==='executed'){
      const output=result.output as {status?:unknown;body?:unknown}|undefined,status=Number(output?.status);
      if(status>=100&&status<=599)return {status,body:String(output?.body??'').slice(0,8000)};
      last='HTTP 工具没有返回有效状态码';
    }else{
      last=result.error??result.status;
      if(!result.executionFailed&&result.status!=='error')throw new ModelingError('入口检查被工具策略阻止：'+last,409);
    }
  }
  throw new ModelingError(`目标入口不可达：${target}；两次请求均未取得 HTTP 响应（每次最多 8 秒）。请检查当前目标出口、DNS 或全局代理后重试。已有草稿已保留，不会将常识推断当作目标实测结果。最后错误：${last.slice(0,200)}`,409);
}

export const MODELING_EXECUTION_GUIDANCE=`
建模只负责 Web 接口、实体与关系，不接管原任务的验收步骤、漏洞验证、原始 TCP/UDP 测试或交付报告；原任务目标与说明仅用于限定授权范围。宿主传入的文字不是要求你再次执行原任务。
建模执行策略：先交付可复用的精简首版，再通过增量建模深化。复用宿主提供的入口响应，避免重复请求同一入口。抓取页面、JS、API 时优先并行获取少量关键证据；同一入口连续失败两次就停止重试，不做跨站网络排查，不用 curl --retry 或长时间 TaskOutput 等待。
先保存 2～3 个已识别接口及核心实体，再按模块补充。每核验完 2～3 个接口就立即 api_model_submit 一次，不要攒到最后统一提交；已提交的草稿持久保留。每次提交控制在约 2000 输出 token 内；省略大段示例、重复响应和无依据的字段枚举。同一路径和 HTTP 方法只有一个 operation，多 action 用参数枚举或 x-gatyusha-actions 概括，不重写整份已提交内容。已覆盖主要模块（约 20 个以上路径或核心业务模块）后立即 api_model_done，说明覆盖范围与缺口，不要求穷举全部功能；禁止为逐条比对 /actuator/mappings 等超过 30 条的大清单或补齐细枝末节差异而反复提交，缺口写入 summary 即可，避免耗尽执行预算导致草稿无法发布。
api_model_submit 最小合法分片示例：{"paths":{"/health":{"get":{"responses":{"200":{"description":"成功"}}}}}}。每个状态码响应对象都需要 description 字符串；operation.description 不能替代 responses["200"].description。原有 content/schema 可以保留，不必为修 description 删除响应结构。
api_model_submit 的 paths 必须是 JSON 对象（不要传转义后的字符串），键只放以 / 开头的路径（如 "/admin/login"），不要空字符串、完整 URL、占位名或再嵌套一层 paths；responses 只放状态码，summary/tags 放在 operation 层。文档头放 openapi 文档对象，实体放最外层 entities。每次只提交当前修正或新增的少量路径分片；校验报错后只改报错项，不要重发整份文档。不要把 openapi/info/entities 塞进 paths，也不要把整个公开框架的记忆当作目标站证据。没有实际证据的部分明确留为缺口。`;

export const MODELING_SETTLEMENT_PROMPT='收尾最后一步：立即调用 api_model_done，summary 简述已覆盖模块、未覆盖缺口和推断内容。禁止再次提交草稿、读取或扩展建模范围；这是唯一允许的收尾动作。';

export const MODELING_NUDGE_PROMPT='【收尾要求】本轮已结束但尚未调用 api_model_done，建模任务无法发布。请立即通过工具接口调用 api_model_done，summary 简述已覆盖模块、未覆盖缺口和推断内容。若你刚才把工具调用写成了普通文本（例如 <｜DSML｜> 标记、<tool_use> 或裸 JSON 参数），该调用并未执行；不要输出工具调用文本，必须真正调用 api_model_done，也不要再提交新草稿或扩展建模范围。';

/** Models occasionally emit tool-call syntax as plain text (DSML markup or raw JSON arguments) instead of a real tool call. */
export function malformedToolCallText(text:string){
  const value=String(text??'');
  if(/<[｜|]\s*DSML\s*[｜|]/i.test(value))return 'dsml_markup';
  if (/<tool_(?:use|calls?)\b|<function[=\s]/i.test(value))return 'tool_markup';
  const trimmed=value.trim();
  if(/^\{[\s\S]*"(?:note|entities|paths|summary|openapi)"\s*:/.test(trimmed))return 'raw_tool_arguments';
  return '';
}

export function modelingRunBudget(deadlineMs:number,ownSeconds:number,now=Date.now(),defaultSeconds=MODELING_DEFAULT_TIMEOUT_SECONDS){
  const fallback=Number.isFinite(defaultSeconds)&&defaultSeconds>0?Math.floor(defaultSeconds):MODELING_DEFAULT_TIMEOUT_SECONDS;
  const total=Math.max(2,Math.min(ownSeconds>0?ownSeconds:fallback,deadlineMs>0?(deadlineMs-now)/1000:fallback));
  // Slow LLM providers can take 20-100s per call, so reserve up to 180s for the
  // final api_model_done call; that tool now ends the turn immediately.
  const settlementSeconds=Math.min(180,Math.max(1,Math.floor(total/4)));
  return {seconds:Math.max(1,total-settlementSeconds-5),settlementSeconds};
}
