import {networkBinding} from '../network/binding.ts';
/**
 * F21 系统配置读取、指针语义更新与消费方协调。
 * GET：21 字段聚合（密钥只回 *_set 布尔，原文不回显）。
 * PUT：指针语义（null=不改，字符串 ""=清空，密钥 ""=清除）；
 *      每次变更写 business_events 审计（event_type=settings_changed）。
 * 生效时点：本切片先落 KV + 审计；各开关的消费方（engine/agent 装配）随 F03/F11 接入
 * ——由配置消费方在运行时应用。
 */
import type { Pool } from "pg";
import type {EfficiencyOptions} from '../tasks/efficiency.ts';
import {readEfficiencyOptions,validateEfficiencyPatch,EFFICIENCY_KEY} from '../tasks/efficiency-settings.ts';
import {validateGlobalProxy} from '../traffic/network.ts';
import { existsSync } from "node:fs";
import { appendEvent } from "../../events/ledger.ts";
import {DEFAULT_TASK_CONCURRENCY,taskConcurrencyLimit,validTaskConcurrency} from '../tasks/slots.ts';

type Def =
  | { kind: "bool"; key: string; def: boolean }
  | { kind: "str"; key: string; def: string }
  | { kind: "int"; key: string; def: number; min: number };

const K = {
  trafficCapture: "settings.traffic_capture",
  agentTrafficBinding: "settings.agent_traffic_binding",
  llmRecord: "settings.llm_record",
  webSearchEnabled: "settings.web_search_enabled",
  webSearchBackend: "settings.web_search_backend",
  webSearchProxy: "settings.web_search_proxy",
  globalProxy: "settings.global_proxy",
  pythonInterpreter: "settings.python_interpreter",
  workers: "settings.workers",
  browserLoginWait: "settings.browser_login_wait_seconds",
  taskConcEnabled: "settings.task_concurrency_enabled",
  taskConcLimit: "settings.task_concurrency_limit",
  llmPoolEnabled: "settings.llm_pool_enabled",
  llmPoolBindFallback: "settings.llm_pool_bind_fallback",
  constraintsPlanner: "settings.constraints_inject_planner",
  constraintsWorker: "settings.constraints_inject_worker",
  noaCompaction: "settings.noa_compaction",
  notifyEnabled: "settings.notify_enabled",
  notifyBaseURL: "settings.notify_public_base_url",
  notifyDigestMin: "settings.notify_digest_interval_min",
  braveKey: "secret.brave_search_api_key",
  tavilyKey: "secret.tavily_search_api_key",
};

/** GET 字段定义（默认值对照基线空库回显，见 contracts/run/settings-baseline.json） */
const DEFS: Record<string, Def> = {
  network_mode:{kind:'str',key:'settings.network_mode',def:'standard'},
  network_channel_id:{kind:'int',key:'settings.network_channel_id',def:0,min:0},
  traffic_capture: { kind: "bool", key: K.trafficCapture, def: false },
  agent_traffic_binding: { kind: "bool", key: K.agentTrafficBinding, def: false },
  llm_record: { kind: "bool", key: K.llmRecord, def: false },
  web_search_enabled: { kind: "bool", key: K.webSearchEnabled, def: true },
  web_search_backend: { kind: "str", key: K.webSearchBackend, def: "ddgs" },
  web_search_proxy: { kind: "str", key: K.webSearchProxy, def: "" },
  global_proxy: { kind: "str", key: K.globalProxy, def: "" },
  python_interpreter: { kind: "str", key: K.pythonInterpreter, def: "" },
  workers: { kind: "int", key: K.workers, def: 6, min: 1 },
  browser_login_wait_seconds: { kind: "int", key: K.browserLoginWait, def: 300, min: 30 },
  task_concurrency_enabled: { kind: "bool", key: K.taskConcEnabled, def: false },
  task_concurrency_limit: { kind: "int", key: K.taskConcLimit, def: DEFAULT_TASK_CONCURRENCY, min: 1 },
  batch_task_timeout_seconds:{kind:'int',key:'settings.batch_task_timeout_seconds',def:1800,min:60},
  llm_pool_enabled: { kind: "bool", key: K.llmPoolEnabled, def: false },
  llm_pool_bind_fallback: { kind: "bool", key: K.llmPoolBindFallback, def: false },
  constraints_inject_planner: { kind: "bool", key: K.constraintsPlanner, def: true },
  constraints_inject_worker: { kind: "bool", key: K.constraintsWorker, def: true },
  noa_compaction: { kind: "bool", key: K.noaCompaction, def: false },
  notify_enabled: { kind: "bool", key: K.notifyEnabled, def: true },
  notify_public_base_url: { kind: "str", key: K.notifyBaseURL, def: "" },
  notify_digest_interval_min: { kind: "int", key: K.notifyDigestMin, def: 30, min: 1 },
  resource_lock_max_per_host: { kind: "int", key: "settings.resource_lock_max_per_host", def: 32, min: 1 },
  resource_lock_wait_seconds: { kind: "int", key: "settings.resource_lock_wait_seconds", def: 30, min: 0 },
  resource_lock_ttl_seconds: { kind: "int", key: "settings.resource_lock_ttl_seconds", def: 60, min: 1 },
};

export class SettingsService {
  constructor(
    private readonly pool: Pool,
    private readonly dlqPath: string,
    private readonly efficiencyFallback?: Partial<EfficiencyOptions>,
  ) {}

  private async rawGet(key: string): Promise<string | null> {
    const r = await this.pool.query("SELECT value FROM app_settings WHERE key=$1", [key]);
    return r.rows[0] ? String(r.rows[0].value) : null;
  }

  private async rawSet(key: string, value: string): Promise<void> {
    await this.pool.query(
      "INSERT INTO app_settings (key, value, updated_at) VALUES ($1,$2,now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()",
      [key, value],
    );
  }

  async payload(): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [field, def] of Object.entries(DEFS)) {
      const v = await this.rawGet(def.key);
      if (def.kind === "bool") out[field] = v === null ? def.def : v === "true";
      else if (def.kind === "str") out[field] = v ?? def.def;
      else out[field] = v === null ? def.def : Math.max(def.min, Number(v) || def.def);
    }
    out.task_concurrency_limit=taskConcurrencyLimit(await this.rawGet(K.taskConcLimit));
    out.brave_key_set = ((await this.rawGet(K.braveKey)) ?? "").trim() !== "";
    out.tavily_key_set = ((await this.rawGet(K.tavilyKey)) ?? "").trim() !== "";
    // python_interpreter：未设置时回显运行时自动检测值（对照基线 custom-tool 自动检测）
    const pyStored = await this.rawGet(K.pythonInterpreter);
    out.python_interpreter = pyStored ?? (existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "");
    out.task_efficiency = await readEfficiencyOptions(this.pool,this.efficiencyFallback);
    return out;
  }

  /** 应用变更；返回 {applied} 或 {status,error}。changed 只含实际变化的字段（同值 PUT 不写不发事件）。 */
  async apply(patch: Record<string, unknown>): Promise<{ ok: true; changed: string[] } | { ok: false; status: number; error: string }> {
    // Validate before any writes, including a simultaneous custom-limit toggle.
    if(patch.task_concurrency_limit!=null&&!validTaskConcurrency(patch.task_concurrency_limit))
      return {ok:false,status:400,error:'同时运行任务数必须是正整数'};
    const hasNetworkPatch=patch.network_mode!=null||patch.network_channel_id!=null;
    if(patch.network_channel_id!=null&&(!Number.isSafeInteger(patch.network_channel_id)||Number(patch.network_channel_id)<0))return {ok:false,status:400,error:'通道编号无效'};
    if(patch.task_efficiency!=null){const error=validateEfficiencyPatch(patch.task_efficiency);if(error)return {ok:false,status:400,error};}
    if(patch.global_proxy!=null){if(typeof patch.global_proxy!=='string')return{ok:false,status:400,error:'invalid body'};
      const error=validateGlobalProxy(patch.global_proxy);if(error)return{ok:false,status:400,error};}
    const changed: string[] = [];
    if(hasNetworkPatch){
      const c=await this.pool.connect();
      try{
        await c.query('BEGIN');await c.query("SELECT pg_advisory_xact_lock(hashtext('gatyusha-network-defaults'))");
        const rows=(await c.query("SELECT key,value FROM app_settings WHERE key IN ('settings.network_mode','settings.network_channel_id')")).rows;
        const before=Object.fromEntries(rows.map(r=>[r.key,r.value]));
        const mode=patch.network_mode??before['settings.network_mode']??'standard';
        const channel=patch.network_channel_id??Number(before['settings.network_channel_id']??0);
        await networkBinding(c,{network_mode:mode,network_channel_id:channel});
        for(const [field,value]of [['network_mode',String(mode)],['network_channel_id',String(channel)]]){
          const key='settings.'+field;
          if((before[key]??(field==='network_mode'?'standard':'0'))!==value){
            await c.query('INSERT INTO app_settings(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()',[key,value]);changed.push(field!);
          }
        }
        await c.query('COMMIT');
      }catch(e){await c.query('ROLLBACK');return {ok:false,status:400,error:(e as Error).message};}
      finally{c.release();}
    }
    const set = async (field: string, key: string, value: string) => {
      const cur = await this.rawGet(key);
      // 生效值不变则不写（未落库 + PUT 默认值 视为不变）
      const def = DEFS[field];
      const defStr =
        def === undefined
          ? undefined
          : def.kind === "bool"
            ? def.def
              ? "true"
              : "false"
            : def.kind === "int"
              ? String(def.def)
              : def.def;
      const effective = cur ?? defStr;
      if (effective === value) return; // 同值幂等：不写库、不发审计
      await this.rawSet(key, value);
      changed.push(field);
    };
    for (const [field, v] of Object.entries(patch)) {
      if (v === null || v === undefined || field==='network_mode' || field==='network_channel_id') continue;
      switch (field) {
        case "task_efficiency": {
          const current=await readEfficiencyOptions(this.pool,this.efficiencyFallback);
          const next={...current,...v as Partial<EfficiencyOptions>};
          if(JSON.stringify(current)!==JSON.stringify(next))await set(field,EFFICIENCY_KEY,JSON.stringify(next));
          break;
        }
        case "brave_search_api_key":
        case "tavily_search_api_key": {
          const key = field === "brave_search_api_key" ? K.braveKey : K.tavilyKey;
          await set(field, key, String(v).trim());
          break;
        }
        case "notify_public_base_url": {
          const base = String(v).trim().replace(/\/+$/, "");
          if (base !== "" && !/^https?:\/\//.test(base)) {
            return { ok: false, status: 400, error: "回链地址需以 http:// 或 https:// 开头" };
          }
          await set(field, K.notifyBaseURL, base);
          break;
        }
        case "network_mode":
        case "web_search_proxy":
        case "global_proxy":
        case "python_interpreter":
          await set(field, DEFS[field]!.key, String(v).trim());
          break;
        case "web_search_backend": {
          const raw = String(v).trim();
          // 旧版设置页的 deepseek 选项未实现，保存时归一为内置免费搜索。
          await set(field, DEFS[field]!.key, raw.toLowerCase() === "deepseek" ? "ddgs" : raw);
          break;
        }
        case "network_channel_id":
        case "workers":
        case "browser_login_wait_seconds":
        case "batch_task_timeout_seconds":
        case "task_concurrency_limit":
        case "notify_digest_interval_min":
        case "resource_lock_max_per_host":
        case "resource_lock_wait_seconds":
        case "resource_lock_ttl_seconds": {
          const def = DEFS[field] as { kind: "int"; key: string; min: number };
          const n = Number(v);
          if(field==='batch_task_timeout_seconds'&&n>86400)return {ok:false,status:400,error:'批量任务超时最多 1440 分钟'};
          if(field==='browser_login_wait_seconds'&&n>1800)return {ok:false,status:400,error:'人工接管等待时长最多 1800 秒'};
          if(field==='resource_lock_max_per_host'&&n>128)return {ok:false,status:400,error:'每 host 并发上限最多 128'};
          if((field==='resource_lock_wait_seconds'||field==='resource_lock_ttl_seconds')&&n>3600)return {ok:false,status:400,error:'资源锁时间设置最多 3600 秒'};
          if (!Number.isInteger(n) || n < def.min) {
            return { ok: false, status: 400, error: `${field} 需为 >= ${def.min} 的整数` };
          }
          await set(field, def.key, String(n));
          break;
        }
        default: {
          const def = DEFS[field];
          if (!def || def.kind !== "bool") return { ok: false, status: 400, error: `未知设置项 ${field}` };
          if (typeof v !== "boolean") return { ok: false, status: 400, error: `${field} 应为布尔值` };
          await set(field, def.key, v ? "true" : "false");
        }
      }
    }
    if (changed.length > 0) {
      await appendEvent(this.pool, this.dlqPath, {
        business_kind: "settings",
        business_id: "global",
        event_type: "settings_changed",
        payload: { changed_fields: changed },
      });
    }
    return { ok: true, changed };
  }
}
