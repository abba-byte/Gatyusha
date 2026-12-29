import { readFileSync } from "node:fs";
import type {EfficiencyOptions} from './domains/tasks/efficiency.ts';
import {storagePolicy,type StoragePolicy} from './storage/policy.ts';
import type {CodeIntelOptions} from './domains/codeintel/service.ts';
import type {HuntingOptions} from './domains/hunting/service.ts';
import type {AndroidOptions} from './domains/android/service.ts';

export interface PiRuntimeConfig {
  /** Pi models.json 路径（独立于旧 Gatyusha 的 ~/.pi/agent） */
  modelsPath: string;
  /** Pi agentDir（skills/extensions 等资源根；不读旧 Gatyusha 环境） */
  agentDir: string;
  provider: string;
  modelId: string;
}

export interface PihostConfig {
  context?:import('./domains/llm/call-policy.ts').ContextRuntimePolicy;
  storage?:Partial<StoragePolicy>;
  efficiency?:Partial<EfficiencyOptions>;
  /** 业务建模运行参数；timeoutSeconds 决定新建建模任务的墙钟上限（默认 1800 秒）。 */
  modeling?: { timeoutSeconds?: number; autoRetryMax?: number };
  /** 目标代码索引与静态审计（白盒产品）接入参数 */
  codeIntel?:Partial<CodeIntelOptions>;
  hunting?:Partial<HuntingOptions>;
  /** 安卓动态测试（默认关闭；开启只代表允许执行，不代表运行节点已就绪） */
  android?:Partial<AndroidOptions>;
  listen: { host: string; port: number };
  database: { dsn: string };
  dataDir: string;
  pi: PiRuntimeConfig;
}

/**
 * 配置装载。优先级：环境变量 GATYUSHA_CONFIG 指定的 JSON 文件，
 * 其次本目录 config.local.json，最后内置默认值。数据库凭据只放在
 * 不入库的运行时配置文件中（见 /var/lib/gatyusha/config.json）。
 */
export function loadConfig(): PihostConfig {
  const defaults: PihostConfig = {
    listen: { host: "127.0.0.1", port: 18887 },
    database: { dsn: "" },
    dataDir: "./data",
    pi: { modelsPath: "", agentDir: "", provider: "glm", modelId: "glm-5.3-flash" },
  };
  const path = process.env.GATYUSHA_CONFIG ?? "config.local.json";
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    if (process.env.GATYUSHA_CONFIG) {
      throw new Error(`[config] 无法读取 GATYUSHA_CONFIG=${path}: ${err}`);
    }
    return defaults;
  }
  const obj = (raw ?? {}) as Record<string, unknown>;
  const modelingRaw = obj.modeling && typeof obj.modeling === 'object' && !Array.isArray(obj.modeling) ? obj.modeling as Record<string, unknown> : undefined;
  const modeling = modelingRaw ? {
    ...(typeof modelingRaw.timeoutSeconds === 'number' && Number.isFinite(modelingRaw.timeoutSeconds) ? { timeoutSeconds: Number(modelingRaw.timeoutSeconds) } : {}),
    ...(typeof modelingRaw.autoRetryMax === 'number' && Number.isFinite(modelingRaw.autoRetryMax) ? { autoRetryMax: Number(modelingRaw.autoRetryMax) } : {}),
  } : undefined;
  const listen = (obj.listen ?? {}) as Record<string, unknown>;
  const database = (obj.database ?? {}) as Record<string, unknown>;
  const pi = (obj.pi ?? {}) as Record<string, unknown>;
  return {
    ...(obj.context&&typeof obj.context==='object'&&!Array.isArray(obj.context)?{context:obj.context as import('./domains/llm/call-policy.ts').ContextRuntimePolicy}:{}),
    storage:storagePolicy((obj.storage??{}) as Partial<StoragePolicy>),
    ...(obj.codeIntel&&typeof obj.codeIntel==='object'?{codeIntel:obj.codeIntel as Partial<CodeIntelOptions>}:{}),
    ...(obj.hunting&&typeof obj.hunting==='object'?{hunting:obj.hunting as Partial<HuntingOptions>}:{}),
    ...(obj.android&&typeof obj.android==='object'?{android:obj.android as Partial<AndroidOptions>}:{}),
    efficiency:typeof obj.efficiency==='object'&&obj.efficiency!==null?obj.efficiency as Partial<EfficiencyOptions>:undefined,
    ...(modeling && Object.keys(modeling).length ? { modeling } : {}),
    listen: {
      host: typeof listen.host === "string" ? listen.host : defaults.listen.host,
      port: typeof listen.port === "number" ? listen.port : defaults.listen.port,
    },
    database: {
      dsn: typeof database.dsn === "string" ? database.dsn : defaults.database.dsn,
    },
    dataDir: typeof obj.dataDir === "string" ? (obj.dataDir as string) : defaults.dataDir,
    pi: {
      modelsPath: typeof pi.modelsPath === "string" ? pi.modelsPath : defaults.pi.modelsPath,
      agentDir: typeof pi.agentDir === "string" ? pi.agentDir : defaults.pi.agentDir,
      provider: typeof pi.provider === "string" ? pi.provider : defaults.pi.provider,
      modelId: typeof pi.modelId === "string" ? pi.modelId : defaults.pi.modelId,
    },
  };
}
