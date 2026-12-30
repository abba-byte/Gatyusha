import {toolAvailable} from '../extensions/availability.ts';
import {readTaskPolicy} from '../tasks/freescope.ts';
import {transientDatabaseError} from '../../db/recovery.ts';
import {postgresText,prepareDatabaseJson} from '../../db/json.ts';
import {inTaskNetwork} from '../network/context.ts';
import {taskActions} from '../tasks/action-pause.ts';
import {classifyToolFailure} from './errors.ts';
/**
 * B06 工具/审批门 —— 单一注册与最终执行包装器。
 * 顺序铁律：可见性 → 参数校验 → 拦截策略 → 人工审批 → 执行 → 审计。
 * 即使上层（Pi hook）修改了参数，最终执行前仍在 executor 内再次校验+授权。
 */
import type { Pool } from "pg";
import { Value } from "typebox/value";
import type { TSchema } from "typebox";
import {beginReview,finishReview} from '../intercept/reviews.ts';
import {acquireResourceLock,resolveToolResourceKey,ResourceLockAbortedError,ResourceLockBusyError,type ResourceLease,type ResourceLockSettings} from './resource-locks.ts';

const receiptJournals=new WeakMap<Pool,(record:Record<string,unknown>)=>Promise<void>>();
export function bindToolReceiptJournal(pool:Pool,write:(record:Record<string,unknown>)=>Promise<void>){receiptJournals.set(pool,write);}
export interface ToolSchema {
  key: string;
  description: string;
  /** 简式 JSON Schema：只支持 required 字段存在性 + 类型断言（够阶段 A 核心语义） */
  params: Record<string, "string" | "number" | "boolean">;
  required: string[];
  /** Complete schema for arrays, objects, enums and combinations. */
  schema?: Record<string, unknown>;
  /** Successful execution tells the agent loop to stop after the current tool batch. */
  stopAfterTool?: boolean;
  execute(params: Record<string, unknown>, ctx: ToolContext): Promise<unknown>;
}

export interface ToolContext {
  businessKind: string;
  businessId: string;
  runId?: string;
  deviceHostGeneration?: string;
  agentKey: string;
  /** G04：结构化归属——由宿主在装配会话时确定，绝不取自模型工具参数。
   * worker 会话：taskId/intentId；对话会话：conversationId。
   * 全局注册表中的 handler 只允许从这里解析任务归属，禁止闭包捕获任务态。 */
  taskId?: number;
  /** Host-owned specialist round lease, never model supplied. */
  planningToken?:string;
  /** Host-owned challenge supplied in this planner round, never refreshed by a tool. */
  completionReviewToken?:string;
  /** Session-owned read presence, synchronized against the final provider context. */
  plannerReads?:import('../exploration/planner-reads.ts').PlannerReadContext;
  webSearchSession?:(p:Record<string,unknown>,signal?:AbortSignal)=>Promise<unknown>;
  taskCreationPolicy?:import("../tasks/freescope.ts").FreescopeInput;
  /** Host-owned source policy for report/retest sessions without task execution ownership. */
  policyTaskId?:number;
  intentId?: number;
  /** Original worker attribution label, supplied only by the task host. */
  workerName?:string;
  conversationId?: number;
  signal?: AbortSignal;
  nativeToolCallId?: string;
  /** Explicit authenticated manual tool-test endpoint is outside agent binding. */
  manualInvocation?: boolean;
  cwd?:string;
  interactiveShellSession?:{execute(name:string,params:Record<string,unknown>,signal?:AbortSignal):Promise<unknown>};
  customSession?:{execute(key:string,params:Record<string,unknown>,nativeId?:string,signal?:AbortSignal):Promise<unknown>};
  /** Explicit current human input only; generated worker/planner prompts never qualify. */
  reviewBackground?:{source:string;text:string;truncated?:boolean};
  reviewRunId?:string;
  reviewEntries?(currentToolId?:string): {kind:string;tool?:string;tool_use_id?:string;text:string;is_error?:boolean;truncated?:boolean}[];
  generalSession?:{execute(name:string,params:Record<string,unknown>,nativeId?:string,signal?:AbortSignal):Promise<unknown>};
  /** Session-owned augmentations; never read from model parameters. */
  mcpSession?: {
    call(serverId:number,name:string,params:Record<string,unknown>,signal?:AbortSignal):Promise<unknown>;
    invokeSkill(name:string,args?:string):Promise<unknown>;
    search(query:string):Promise<unknown>;
    execute(name:string,params:Record<string,unknown>,nativeId?:string,signal?:AbortSignal):Promise<unknown>;
  };
  persistExecutedResult?(record:Record<string,unknown>):Promise<void>;
  canExecute?(toolKey?:string): Promise<boolean>;
  /** Per-work steering hook, evaluated at the final side-effect boundary. */
  beforeExecute?(toolKey?:string,params?:Record<string,unknown>):Promise<void>;
  /** Per-work outcome hook used for deterministic repeated-call breaking. */
  onToolOutcome?(toolKey:string,params:Record<string,unknown>,outcome:import('./errors.ts').ToolOutcome):Promise<void>|void;
}

export interface InterceptRule {
  id?:number;
  name?:string;
  configDigest?:string;
  toolPattern: Pick<RegExp, 'test'>;
  paramPattern?: Pick<RegExp, 'test'>;
  action: "allow" | "block" | "ask";
  reason?: string;
  /** G06：ask 规则自带审批超时（timeout_enabled 时生效） */
  timeoutSeconds?: number;
  timeoutEnabled?: boolean;
  /** G06：超时后的动作（对照基线 timeout_action） */
  timeoutAction?: "deny" | "allow";
}

export interface GateDecision {
  action: "allow" | "block" | "ask";
  rule?: InterceptRule;
  /** G06：judge 兜底裁决的说明（规则命中时为空） */
  reason?: string;
  timeoutSeconds?:number;
  timeoutAction?:'allow'|'deny';
  reviewed?:boolean;
  modelFallback?:boolean;
  modelInput?:unknown;
  profileId?:number;
}

export type ApprovalDecision = "approved" | "denied";

const registery = new Map<string, ToolSchema>();

/** Extra model-supplied fields are ignored instead of rejecting the whole call.
 * Runtime handlers only read declared fields; nested constraints such as
 * additionalProperties:{type:'string'} (headers) are preserved. */
function relaxAdditionalProperties(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(relaxAdditionalProperties);
  if (!schema || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema as Record<string, unknown>)) {
    if (key === 'additionalProperties' && value === false) { out[key] = true; continue; }
    out[key] = relaxAdditionalProperties(value);
  }
  return out;
}

export function registerTool(tool: ToolSchema): void {
  if (tool.schema) tool = { ...tool, schema: relaxAdditionalProperties(tool.schema) as Record<string, unknown> };
  registery.set(tool.key, tool);
}

export function getTool(key: string): ToolSchema | undefined {
  return registery.get(key);
}

/** Agent 可见性：阶段 A 以白名单 map（agentKey → 可用 tool keys）；空数组=全部可见 */
const visibility = new Map<string, string[]>();

export function setVisibility(agentKey: string, toolKeys: string[]): void {
  visibility.set(agentKey, toolKeys);
}

export function isVisible(agentKey: string, toolKey: string): boolean {
  const list = visibility.get(agentKey);
  return !list || list.includes(toolKey);
}

export function validateParams(tool: ToolSchema, params: Record<string, unknown>): string | null {
  if (tool.schema) {
    try {
      if (!Value.Check(tool.schema as TSchema, params)) {
        const errors = [...Value.Errors(tool.schema as TSchema, params)];
        return `参数校验失败: ${errors.map(e => `${e.instancePath}: ${e.message}`).join('; ')}`;
      }
    } catch (e) { return `工具 schema 无效: ${String(e)}`; }
    return null;
  }
  for (const key of tool.required) {
    if (params[key] === undefined) return `缺少必填参数 ${key}`;
  }
  for (const [key, kind] of Object.entries(tool.params)) {
    const v = params[key];
    if (v === undefined) continue;
    const t = typeof v;
    if (kind === "number" && t !== "number") return `参数 ${key} 应为 number`;
    if (kind !== "number" && t !== kind) return `参数 ${key} 应为 ${kind}`;
  }
  return null;
}

/** 拦截判定：规则顺序即优先级，首个命中生效；无命中默认 allow */
export function evaluateRules(rules: InterceptRule[], toolKey: string, params: Record<string, unknown>): GateDecision {
  for (const rule of rules) {
    if (!rule.toolPattern.test(toolKey)) continue;
    if (rule.paramPattern) {
      const hay = JSON.stringify(params);
      if (!rule.paramPattern.test(hay)) continue;
    }
    return { action: rule.action, rule };
  }
  return { action: "allow" };
}

export interface GateResult {
  status: "executed" | "blocked" | "denied" | "not-visible" | "invalid-params" | "approval-timeout" | "resource-busy";
  output?: unknown;
  error?: string;
  toolCallId?: number;
  approvalId?: number;
  /** True when the failure is transient and must not count as a deterministic repeated failure. */
  retryable?: boolean;
  errorCode?: string;
}

export interface GateOptions {
  /** Runtime assemblies honor the original selected-tool scope; explicit unit gates may opt out. */
  enforceInterceptScope?: boolean;
  rules?: InterceptRule[];
  /** Live rule view; editing a policy must affect the next call in an existing session. */
  getRules?():Promise<InterceptRule[]>;
  /** ask 动作时的审批回调；缺省=自动拒绝（无人工通道时不放行）。
   * timeoutMs 为本次生效的审批超时（规则 timeout_enabled 或 judge ask_timeout_seconds）；
   * timeoutAction 为超时动作（allow=放行 / deny=拒绝）；返回 "timeout-allow" 表示超时放行。 */
  requestApproval?(toolCallId: number, reason?: string, timeoutMs?: number, timeoutAction?: "deny" | "allow", signal?: AbortSignal): Promise<ApprovalDecision | "timeout" | "timeout-allow">;
  /** G06：规则未命中时的 LLM 裁决兜底（对照 guard.applyIntercept → Judge）。
   * 返回 null = 未启用/未接线 → 维持放行。 */
  judge?(toolKey: string, params: Record<string, unknown>,context:ToolContext): Promise<{ action: "allow" | "deny" | "ask"; comment: string; modelFallback: boolean;timeoutSeconds?:number;timeoutAction?:'allow'|'deny' } | null>;
  /** Optional overrides for resource semaphore settings (defaults come from app_settings). */
  resourceLocks?:Partial<ResourceLockSettings>;
}

export async function runTool(
  pool: Pool,
  toolKey: string,
  params: Record<string, unknown>,
  ctx: ToolContext,
  opts: GateOptions = {},
): Promise<GateResult> {
  if(ctx.signal?.aborted)return {status:'blocked',error:'运行已取消'};
  try{return await taskActions(pool).run(ctx.manualInvocation?undefined:ctx.taskId,'tool:'+toolKey,ctx.signal,()=>runAdmittedTool(pool,toolKey,params,ctx,opts));}
  catch(error){if(ctx.signal?.aborted&&(error===ctx.signal.reason||(error as Error)?.name==='AbortError'))return {status:'blocked',error:'运行已取消'};throw error;}
}
async function runAdmittedTool(pool:Pool,toolKey:string,params:Record<string,unknown>,ctx:ToolContext,opts:GateOptions):Promise<GateResult>{
  const invokedAt=Date.now();let executionAt:number|undefined;
  if (ctx.signal?.aborted || (ctx.canExecute && !(await ctx.canExecute(toolKey)))) return {status: "blocked", error: "运行已取消"};
  const tool = getTool(toolKey);
  if (!tool) return { status: "blocked", error: `未注册工具 ${toolKey}` };
  if(!await toolAvailable(toolKey,ctx.taskId))return {status:"blocked",error:"可选能力未安装、未配置或已禁用"};
  // Re-read editable binding at every invocation, including after approval.
  const binding = async () => {
    const r=await pool.query('SELECT enabled,agents FROM tools WHERE key=$1',[toolKey]);
    return !r.rowCount || (r.rows[0].enabled && (ctx.manualInvocation || (r.rows[0].agents as string[]).includes(ctx.agentKey)));
  };
  if (!(await binding())) return {status:'not-visible',error:`agent ${ctx.agentKey} 不可见工具 ${toolKey}`};
  if (!isVisible(ctx.agentKey, toolKey)) {
    return { status: "not-visible", error: `agent ${ctx.agentKey} 不可见工具 ${toolKey}` };
  }
  const invalid = validateParams(tool, params);
  if (invalid) return { status: "invalid-params", error: invalid };
  // Original server/tool_usage.go: catalog calls are metered best-effort.
  // Explicit unsaved editor probes never create runtime usage.
  if(!ctx.manualInvocation)await pool.query("INSERT INTO tool_usage(tool_key,agent_key,task_id,exploration_id,intent_id,session_id) SELECT key,$2,$3,(SELECT exploration_id FROM tasks WHERE id=$3),$4,$5 FROM tools WHERE key=$1",[toolKey,ctx.agentKey||null,ctx.taskId??null,ctx.intentId??null,ctx.conversationId?String(ctx.conversationId):ctx.businessKind==='chat'?ctx.businessId:null]).catch(error=>console.warn('[toolusage] insert failed',String(error)));
  const admittedInput = JSON.stringify(params);
  const entries=ctx.reviewEntries?.(ctx.nativeToolCallId)??[];
  const reviewContext={...ctx,reviewEntries:()=>entries};

  const policyTaskId=ctx.taskId??ctx.policyTaskId;
  const executionPolicy=await readTaskPolicy(pool,policyTaskId);
  let interceptEnabled=!executionPolicy.freescope;
  if(interceptEnabled&&opts.enforceInterceptScope){
    const saved=(await pool.query("SELECT value FROM app_settings WHERE key='intercept_enabled_tools'")).rows[0];
    let names:unknown=['Bash','WebFetch','web_search','shell_open','shell_send','Write','Edit','MultiEdit'];
    if(saved)try{names=JSON.parse(saved.value);}catch{names=[];}
    interceptEnabled=Array.isArray(names)&&names.every(n=>typeof n==='string')&&names.includes(toolKey);
  }
  const currentRules=interceptEnabled ? await opts.getRules?.() ?? opts.rules ?? [] : [];
  let decision = evaluateRules(currentRules, toolKey, params);
  if(executionPolicy.freescope)decision.reason="Freescope：任务安全策略暂时绕过";
  // G06：规则未命中 → LLM 裁决兜底（对照 guard.applyIntercept：!matched 才 Judge）。
  // 裁决落事件账本（judge_verdict）供审批历史页展示。
  if (interceptEnabled && !decision.rule && opts.judge) {
    const j = await opts.judge(toolKey, params,ctx);
    if (j) {
      decision = j.action === "deny" ? { action: "block", reason: j.comment } : { action: j.action, rule: undefined, reason: j.comment };
      decision.timeoutSeconds=j.timeoutSeconds;decision.timeoutAction=j.timeoutAction;
      decision.reviewed=true;decision.modelFallback=j.modelFallback;
      decision.modelInput=(j as {modelInput?:unknown}).modelInput;decision.profileId=(j as {profileId?:number}).profileId;
      await pool.query(
        `INSERT INTO business_events (business_kind, business_id, event_type, payload) VALUES ('intercept',$1,'judge_verdict',$2)`,
        [ctx.businessId, JSON.stringify({ tool: toolKey, action: j.action, comment: j.comment, model_fallback: j.modelFallback, params: JSON.stringify(params).slice(0, 2000) })],
      ).catch(() => {});
    }
  }
  const call = await pool.query<{ id: number }>(
    `INSERT INTO tool_calls (business_kind, business_id, run_id, tool_key, params,native_tool_call_id,policy_mode,policy_revision)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [ctx.businessKind, ctx.businessId, ctx.runId ?? null, toolKey, JSON.stringify(params),ctx.nativeToolCallId ?? null,executionPolicy.freescope?'freescope':'standard',executionPolicy.revision],
  );
  const toolCallId = call.rows[0]!.id;
  await beginReview(pool,toolCallId,toolKey,params,reviewContext,decision).catch(error=>{
    console.error('[intercept] review persistence failed',String(error));
    if(decision.action==='ask')throw error; // Never wait for/execute an unpersisted approval.
  });

  if (decision.action === "block") {
    await pool.query("UPDATE tool_calls SET is_error=TRUE, error_text=$2 WHERE id=$1", [
      toolCallId,
      `intercept: ${decision.rule?.reason ?? decision.reason ?? "规则阻断"}`,
    ]);
    return { status: "blocked", error: decision.rule?.reason ?? decision.reason ?? "拦截规则阻断", toolCallId };
  }

  let approvalId: number | undefined;
  if (decision.action === "ask") {
    const ap = await pool.query<{ id: number }>(
      "INSERT INTO tool_approvals (tool_call_id) VALUES ($1) RETURNING id",
      [toolCallId],
    );
    approvalId = ap.rows[0]!.id;
    // G06：审批超时来自规则 timeout_enabled（无则默认 300s），超时动作 timeout_action
    const seconds=decision.rule?.timeoutSeconds??decision.timeoutSeconds;
    const timeoutEnabled = decision.rule ? decision.rule.timeoutEnabled ?? (seconds !== undefined) : seconds !== undefined;
    // Rule timeout disabled means indefinite waiting, as HandleAsk; enabled invalid seconds defaults to 60s.
    const ruleTimeoutMs = timeoutEnabled ? (seconds && seconds > 0 ? seconds * 1000 : 60_000) : 0;
    const ruleTimeoutAction = decision.rule?.timeoutAction ?? decision.timeoutAction ?? "deny";
    const verdict = opts.requestApproval
      ? await opts.requestApproval(toolCallId, decision.rule?.reason ?? decision.reason, ruleTimeoutMs, ruleTimeoutAction, ctx.signal)
      : "denied";
    const statusMap: Record<string, string> = { approved: "approved", denied: "denied", timeout: "timeout", "timeout-allow": "timeout" };
    await pool.query(
      "UPDATE tool_approvals SET status=$2, decided_at=now() WHERE id=$1 AND status='pending'",
      [approvalId, statusMap[verdict]],
    );
    if (verdict === "timeout" || verdict === "timeout-allow") {
      if (verdict === "timeout-allow") {
        // G06：timeout_action=allow 的规则超时后放行（审批单已记 timeout，tool_calls 记录放行原因）
        await pool.query("UPDATE tool_calls SET result='审批超时，按规则 timeout_action 放行' WHERE id=$1", [toolCallId]).catch(() => {});
      } else {
        await pool.query("UPDATE tool_calls SET is_error=TRUE, error_text='审批超时' WHERE id=$1", [toolCallId]);
        return { status: "approval-timeout", toolCallId, approvalId };
      }
    }
    if (verdict === "denied") {
      await pool.query("UPDATE tool_calls SET is_error=TRUE, error_text='审批拒绝' WHERE id=$1", [toolCallId]);
      return { status: "denied", toolCallId, approvalId };
    }
  }

  if (ctx.signal?.aborted || (ctx.canExecute && !(await ctx.canExecute(toolKey)))) {
    await pool.query("UPDATE tool_calls SET is_error=TRUE,error_text='运行已取消' WHERE id=$1",[toolCallId]);
    await finishReview(pool,toolCallId,'not_executed','执行前工作已取消');
    return {status: "blocked", error: "运行已取消",toolCallId,approvalId};
  }
  // 最终执行包装层（G06 复验）：审批等待期间可见性可能被收回、参数可能被改写
  if (!isVisible(ctx.agentKey, toolKey) || !(await binding())) {
    await pool.query("UPDATE tool_calls SET is_error=TRUE, error_text=$2 WHERE id=$1", [toolCallId, "复验失败：可见性已收回"]);
    await finishReview(pool,toolCallId,'not_executed','复验失败：可见性已收回');
    return { status: "not-visible", error: `agent ${ctx.agentKey} 已不可见工具 ${toolKey}`, toolCallId };
  }
  const invalid2 = validateParams(tool, params);
  if (invalid2) {
    await pool.query("UPDATE tool_calls SET is_error=TRUE, error_text=$2 WHERE id=$1", [toolCallId, invalid2]);
    await finishReview(pool,toolCallId,'not_executed',invalid2);
    return { status: "invalid-params", error: invalid2, toolCallId };
  }
  let lease: ResourceLease|undefined;
  try {
    await ctx.beforeExecute?.(toolKey, params);
    // beforeExecute can await steering/leases. Recheck at the actual effect
    // boundary, and execute a detached snapshot of the approved input.
    if (ctx.signal?.aborted || (ctx.canExecute && !(await ctx.canExecute(toolKey)))) {
      throw new Error("执行前工作已取消");
    }
    if (JSON.stringify(params) !== admittedInput) {
      throw new Error("复验失败：工具参数已变更，需要重新审批");
    }
    if (!isVisible(ctx.agentKey, toolKey) || !(await binding())) {
      throw new Error("复验失败：可见性已收回");
    }
    if(!await toolAvailable(toolKey,ctx.taskId))throw new Error("可选能力未安装、未配置或已禁用");
    const latestPolicy=await readTaskPolicy(pool,policyTaskId);
    if(latestPolicy.revision!==executionPolicy.revision||latestPolicy.freescope!==executionPolicy.freescope)throw new Error('任务运行模式已变化，请在当前模式下重新执行');
    const resourceKey=ctx.taskId?resolveToolResourceKey(toolKey,params):null;
    if(resourceKey){
      try{
        lease=await acquireResourceLock(pool,{taskId:ctx.taskId!,resourceKey,intentId:ctx.intentId??null,toolKey},{...opts.resourceLocks,signal:ctx.signal});
      }catch(error){
        if(error instanceof ResourceLockBusyError){
          const message=error.message;
          await pool.query("UPDATE tool_calls SET is_error=TRUE,error_text=$2 WHERE id=$1",[toolCallId,message]);
          await finishReview(pool,toolCallId,'not_executed',message);
          return {status:'resource-busy',error:message,toolCallId,approvalId,retryable:true,errorCode:'resource_busy'};
        }
        if(error instanceof ResourceLockAbortedError||ctx.signal?.aborted){
          await pool.query("UPDATE tool_calls SET is_error=TRUE,error_text='运行已取消' WHERE id=$1",[toolCallId]);
          await finishReview(pool,toolCallId,'not_executed','运行已取消');
          return {status:'blocked',error:'运行已取消',toolCallId,approvalId};
        }
        throw error;
      }
      if (ctx.signal?.aborted || (ctx.canExecute && !(await ctx.canExecute(toolKey)))) throw new Error("执行前工作已取消");
    }
    executionAt=Date.now();
    const output = await inTaskNetwork(ctx.taskId,()=>tool.execute(JSON.parse(admittedInput), ctx));
    const businessFailure=(toolKey.startsWith('android_')||toolKey.startsWith('windows_'))&&(output as any)?.ok===false&&!['pending','unknown_outcome'].includes((output as any)?.state);
    const stored=prepareDatabaseJson(output),errorText=businessFailure?postgresText(JSON.stringify(output).slice(0,2000)):null;
    try{
    await pool.query("UPDATE tool_calls SET result=$2,result_encoding=$3,is_error=$4,error_text=$5,preflight_ms=$6,execution_ms=$7,finished_at=now() WHERE id=$1", [toolCallId,stored.json,stored.encoding,businessFailure,errorText,executionAt-invokedAt,Date.now()-executionAt]);
    await finishReview(pool,toolCallId,businessFailure?'failed':'succeeded',output);
    if (approvalId) {
      await pool.query("UPDATE tool_approvals SET status='executed', decided_at=COALESCE(decided_at, now()) WHERE id=$1", [approvalId]);
    }
    }catch(error){
      const persist=ctx.persistExecutedResult??receiptJournals.get(pool);
      if(!transientDatabaseError(error)||!persist)throw error;
      await persist({toolCallId,approvalId,businessKind:ctx.businessKind,businessId:ctx.businessId,result:stored.value,resultEncoding:stored.encoding,isError:businessFailure,errorText,preflightMs:executionAt-invokedAt,executionMs:Date.now()-executionAt});
    }
    return { status: "executed", output, toolCallId, approvalId };
  } catch (err) {
    const failure=classifyToolFailure(err,ctx.signal?.aborted===true);
    await pool.query("UPDATE tool_calls SET is_error=TRUE,error_text=$2,preflight_ms=$3,execution_ms=$4,finished_at=now() WHERE id=$1", [toolCallId,postgresText(String(err)),(executionAt??Date.now())-invokedAt,executionAt===undefined?null:Date.now()-executionAt]);
    await finishReview(pool,toolCallId,'failed',String(err));
    return { status: "blocked", error: String(err), toolCallId, retryable: failure.retryable, errorCode: failure.errorCode };
  } finally {
    if (lease) await lease.release().catch(error=>console.warn('[resource-locks] release failed',String(error)));
  }
}
