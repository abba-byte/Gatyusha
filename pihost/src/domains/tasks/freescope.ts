import type {Pool} from 'pg';
import type {EfficiencyOptions} from './efficiency.ts';

export interface FreescopeOptions {
  workers:number;
  maxActiveSeconds:number;
  maxModelCalls:number;
  maxOutputTokens:number;
  maxTotalTokens:number;
  idleSeconds:number;
  emptyRounds:number;
  plannerMaxTurns:number;
  plannerRunSeconds:number;
}
export const FREESCOPE_DEFAULTS:Readonly<FreescopeOptions>=Object.freeze({
  workers:6,maxActiveSeconds:0,maxModelCalls:0,maxOutputTokens:0,maxTotalTokens:0,
  idleSeconds:1800,emptyRounds:6,plannerMaxTurns:0,plannerRunSeconds:0,
});
export interface TaskPolicy {
  freescope:boolean;
  revision:number;
  options:FreescopeOptions;
}
export function validateFreescopeOptions(input:unknown):string|null {
  if(!input||typeof input!=='object'||Array.isArray(input))return 'freescope_options 必须是对象';
  for(const [key,value] of Object.entries(input)){
    if(!Object.hasOwn(FREESCOPE_DEFAULTS,key))return `未知 Freescope 预算项 ${key}`;
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)return `${key} 必须是非负安全整数`;
    if(key==='workers'&&(value<1||value>128))return 'Freescope 并发须为 1–128';
  }
  return null;
}
export function taskPolicyFromRow(row?:Record<string,unknown>):TaskPolicy {
  const options=row?.freescope_options;
  return {freescope:row?.freescope===true,revision:Number(row?.policy_revision)||0,
    options:{...FREESCOPE_DEFAULTS,...(options&&validateFreescopeOptions(options)===null?options:{})}};
}
/** Identity comes from host task attribution, never tool arguments or businessId. No global bypass. */
export async function readTaskPolicy(db:Pick<Pool,'query'>,taskId?:number|null):Promise<TaskPolicy> {
  if(!taskId)return taskPolicyFromRow();
  const row=(await db.query('SELECT freescope,freescope_options,policy_revision FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
  return taskPolicyFromRow(row);
}
/** Management UIs keep reading the real table; only execution consumers use this view. */
export async function executionConstraints(db:Pick<Pool,'query'>,taskId:number):Promise<{kind:string;text:string;source_kind?:string;source_reference?:string;source_quote?:string}[]> {
  if((await readTaskPolicy(db,taskId)).freescope)return [];
  return (await db.query('SELECT kind,text,source_kind,source_reference,source_quote FROM task_constraints WHERE task_id=$1 ORDER BY id',[taskId])).rows;
}
export function freescopeEfficiency(policy:TaskPolicy,standard:EfficiencyOptions):EfficiencyOptions {
  if(!policy.freescope)return standard;
  const {workers:_,...limits}=policy.options;
  return {...standard,...limits,enabled:true};
}
export function policySessionSuffix(policy:TaskPolicy):string {
  return policy.revision?`-policy-${policy.revision}`:'';
}

export const FREESCOPE_GUIDANCE=`
## Freescope 任务模式（宿主运行策略）
当前任务已开启 Freescope：任务 allow/deny、工具安全规则、模型安全审批及资产黑白名单暂不参与本任务执行。原规则仍保存，切换回标准模式后恢复。先前上下文中的这类策略约束不再生效。
各角色保持本职：目标拆解者定义可验证目标，规划者分配路线，执行者验证，建模者提供业务结构与信任边界，报告者整理已有证据，复测者检查可复现性；不要越过当前角色的工具与产物协议。
把已知目标和资产作为起点，优先寻找并实际验证高影响路径：服务端代码执行（RCE）、认证绕过、权限提升、关键业务接管及跨信任边界的利用链。
规划：并行维护机理不同的路线，按潜在影响、可达性、已有证据及验证成本分配工作。有实证进展的路线优先获得深入验证；普通信息泄露和配置问题应判断能否成为高影响链条的前置条件。以当前工具、时间与预算推进，不虚构可用能力。
执行：每一步依赖真实获得的入口、权限或材料。合理变更方法、参数、编码和入口后继续验证；失败路线记录证据，只有出现新的事实或机理才重新开启，避免重复空转。
证据：版本命中、错误回显和可疑参数只是线索。区分疑似、能力已验证、影响已验证。RCE 必须有目标服务端实际执行代码的可核验证据，不能用反射文本或版本推断代替。确认发现需独立复现或独立路径验证，阴性结果也要记录；严重等级依据实际验证的影响。
协作与复核：中间能力、依赖和证据及时写回探索图，利用 checkpoint 交接深入路线。报告与复测同样坚持真实证据，不能为满足高危目标而拔高结论。
运行控制：继续遵守任务归属、工具参数协议、工具可见性、文件隔离及证据版本规则。收到暂停、停止、截止或收尾信号立即遵从；Freescope 不覆盖这些运行控制。报告收尾阶段只整理已有证据。
`;
export function policyPrompt(policy:TaskPolicy):string {
  return policy.freescope?FREESCOPE_GUIDANCE:'';
}

export interface FreescopeInput {freescope?:boolean;freescope_options?:Partial<FreescopeOptions>}
export function parseFreescopeInput(input:Record<string,unknown>):FreescopeInput {
  if(input.freescope!==undefined&&typeof input.freescope!=='boolean')throw new Error('freescope 必须是布尔值');
  if(input.freescope_options!==undefined){const error=validateFreescopeOptions(input.freescope_options);if(error)throw new Error(error);}
  return {...(input.freescope!==undefined?{freescope:input.freescope}:{}),...(input.freescope_options!==undefined?{freescope_options:input.freescope_options as Partial<FreescopeOptions>}:{})};
}
export const FREESCOPE_INPUT_SCHEMA={
  freescope:{type:'boolean',description:'显式开启/关闭新任务的 Freescope。用户要求开启时必须传 true；不设置则继承本次对话的任务模式或 parent_ref 父任务，否则默认关闭。'},
  freescope_options:{type:'object',description:'任务独立预算；0 表示不限，workers 为 1–128。',additionalProperties:false,
    properties:Object.fromEntries(Object.keys(FREESCOPE_DEFAULTS).map(key=>[key,{type:'integer',minimum:key==='workers'?1:0,...(key==='workers'?{maximum:128}:{})}]))},
};
export const TASK_CREATION_GUIDANCE=`
## 对话下发任务的运行模式
用户要求 Freescope、自由探索模式或高强度模式时，spawn_task 必须明确传 freescope:true；用户明确关闭时传 false。并发及预算通过 freescope_options 结构化传递，不能仅写入 goal 或 description。未指定模式时沿用本次对话的新任务模式或指定父任务模式；否则默认普通模式。创建后按工具真实回执报告任务编号、Freescope 实际状态和预算；可用 list_tasks 核对。不得只口头声称已开启。模式只作用于被创建的任务，Auto 仍是操作助手。
`;
