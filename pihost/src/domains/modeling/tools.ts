import {registerTool,type ToolContext} from '../tools/gate.ts';
import {ModelingService} from './service.ts';
export const MODELING_READ_TOOLS=['list_business_models','api_model_read'];
export const MODELING_REQUEST_TOOLS=['request_business_model',...MODELING_READ_TOOLS];
export const MODELER_TOOLS=['api_model_submit','api_model_done'];
export const MODELING_GUIDANCE='\n业务建模是并行信息补充，不是测试前置条件。发现新的独立系统时可 request_business_model；返回后继续当前测试，不等待、不结束或阻塞当前意图。模型未就绪或失败时，基于目标真实响应、指纹和已有证据推进检查。后台结果更新后会通知调度器，可通过 list_business_models 和 api_model_read 按需读取；business_system_id 只关联上下文，不建立等待依赖。';
export const CHAT_MODELING_GUIDANCE='\n任务派遣与业务建模均异步执行。创建测试任务后，立即告知任务编号、当前状态和任务入口，简洁说明已开始或在排队；不要通过 sleep 或反复查询等待任务完成。进度由任务模块持续展示。只有用户明确要求等待或查询时才检查状态。业务建模在后台补充信息，不影响主任务测试；尚未完成时不能声称模型就绪。用户明确要求业务建模、接口或实体梳理时可发起独立建模，当前任务对话固定关联当前任务。';
export function registerModelingTools(service:ModelingService){
  const string={type:'string'},integer={type:'integer',minimum:1};
  const task=(ctx:ToolContext)=>{if(!ctx.taskId)throw new Error('此读取工具需要任务上下文');return ctx.taskId;};
  const selectedTask=(p:Record<string,unknown>,ctx:ToolContext)=>{
    const requested=p.task_id===undefined?undefined:Number(p.task_id);
    if(ctx.taskId&&requested&&requested!==ctx.taskId)throw new Error('任务对话只能操作当前任务的业务模型');
    if(!ctx.taskId&&requested&&!['auto','mainagent','pentest'].includes(ctx.agentKey))throw new Error('当前角色不能指定其他任务');
    return ctx.taskId??requested;
  };
  const taskField={...integer,description:'可选，独立对话中关联用户明确指定的已有测试任务；任务对话固定使用当前任务'};
  registerTool({key:'request_business_model',description:'为目标系统创建或加入一个业务建模任务。测试中发现新系统时使用。返回后继续测试，后台结果会通知调度器。独立对话也可发起。',params:{},required:[],
    schema:{type:'object',properties:{target:string,name:string,reason:string,environment:string,auth_context:{type:'string',description:'身份标签，不得填入凭据'},asset_id:integer,task_id:taskField},required:['target','reason']},
    execute:async(p,ctx)=>{
      if(ctx.agentKey==='modeler')throw new Error('建模 Agent 不得递归创建建模任务');
      const taskId=selectedTask(p,ctx);
      const result=await service.request({target:String(p.target),name:p.name as string|undefined,reason:String(p.reason),environment:p.environment as string|undefined,auth_context:p.auth_context as string|undefined,
        asset_id:p.asset_id as number|undefined,task_id:taskId,intent_id:ctx.intentId,conversation_id:ctx.conversationId,trigger:ctx.intentId?'discovery':'manual'});
      return {...result,message:result.ready?'已有可用模型，使用 api_model_read 读取后继续':'后台建模已登记，当前测试继续执行；结果就绪后会自动通知'};
    }});
  registerTool({key:'list_business_models',description:'查询当前任务关联的业务模型，或当前独立对话发起的建模任务与进度。独立 Auto 对话可传 task_id 查询指定测试任务。',params:{},required:[],schema:{type:'object',properties:{task_id:taskField}},
    execute:(p,ctx)=>{const id=selectedTask(p,ctx);if(id)return service.catalog(id);if(ctx.conversationId)return service.conversationCatalog(ctx.conversationId);throw new Error('需要任务或对话上下文');}});
  registerTool({key:'api_model_read',description:'读取当前测试任务已关联的业务模型。先传 system_id 获取接口目录，再传 path 按需读取详细参数和响应。',params:{},required:[],
    schema:{type:'object',properties:{system_id:integer,path:string,task_id:taskField},required:['system_id']},execute:(p,ctx)=>{const id=selectedTask(p,ctx);if(id)return service.readForTask(id,Number(p.system_id),p.path as string|undefined);if(ctx.conversationId)return service.readForConversation(ctx.conversationId,Number(p.system_id),p.path as string|undefined);throw new Error('需要任务或对话上下文');}});
  // Models sometimes send paths/openapi/components as a JSON string; let those
  // reach the service so it can parse or explain the shape instead of failing with a raw schema dump.
  const objectOrJsonString={anyOf:[{type:'object',additionalProperties:true},{type:'string'}]};
  registerTool({key:'api_model_submit',description:'分批保存当前建模任务的 OpenAPI 3.0 草稿及业务实体。支持 openapi 文档/元数据或 paths/components 分片，均增量合并到已有草稿（不传 paths 不会清空已有接口）；paths 是对象，键必须是 / 开头的路径（如 "/admin/login"），同路径按 HTTP 方法合并。',params:{},required:[],
    schema:{type:'object',properties:{openapi:objectOrJsonString,paths:objectOrJsonString,components:objectOrJsonString,entities:{type:'array',items:{type:'object',additionalProperties:true}},note:string}},
    execute:(p,ctx)=>{if(ctx.agentKey!=='modeler')throw new Error('仅建模任务可写入模型');return service.submit(task(ctx),p);}});
  registerTool({key:'api_model_done',description:'提交本次建模交付，必须先保存接口。summary 说明已覆盖模块、未覆盖内容及推断部分。当前运行成功结束后发布版本。',params:{},required:[],stopAfterTool:true,
    schema:{type:'object',properties:{summary:string},required:['summary']},execute:(p,ctx)=>{if(ctx.agentKey!=='modeler')throw new Error('仅建模任务可声明完成');return service.requestFinish(task(ctx),String(p.summary));}});
}
