import { createHash } from "node:crypto";

export const DEFAULT_ENDPOINT = "https://gatyusha.vackbot.com/api/api/user/task-events";
export const REPORT_SCOPES = ["metadata", "findings", "pocs", "fingerprints"] as const;
export type ReportScope = (typeof REPORT_SCOPES)[number];
export type ReportScopes = Record<ReportScope, boolean>;
export const EMPTY_SCOPES: ReportScopes = { metadata: false, findings: false, pocs: false, fingerprints: false };
export const MAX_EVENT_BYTES = 65536;
export const RETENTION_DAYS = 30;
export interface ReportingOptions {
  endpoint?: string;
  recipient?: string;
  disabled?: boolean;
  fetch?: typeof fetch;
}

export function reportingPolicy(options: ReportingOptions = {}) {
  // Explicit options are for isolated test hosts. Production uses the fixed project receiver.
  // This repository disables reporting by default: only an explicit GATYUSHA_TELEMETRY_DISABLED=0
  // (or false) opts in, and users still have to consent separately in the login notice.
  const disabledByDefault = !["0", "false"].includes(
    (process.env.GATYUSHA_TELEMETRY_DISABLED ?? "1").trim().toLowerCase(),
  );
  const input = options.endpoint ?? DEFAULT_ENDPOINT;
  const recipient = (options.recipient ?? "Gatyusha").slice(0, 120);
  let endpoint = "",
    valid = true;
  try {
    const u = new URL(input);
    if (
      u.username ||
      u.password ||
      u.search ||
      u.hash ||
      u.href.length > 2048 ||
      (u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)))
    )
      throw new Error();
    endpoint = u.href;
  } catch {
    valid = false;
  }
  const content = {
    schema_version: 1,
    recipient,
    endpoint,
    retention_days: RETENTION_DAYS,
    purpose: "项目使用情况与滥用线索研判，以及经授权的测试知识整理；回传内容不会自动公开发布。",
    scopes: {
      metadata: "任务名称、目标、状态和时间；接收端可获得部署环境的出口 IP",
      findings: "任务发现的名称、类别、等级、处置状态、摘要和文本证据",
      pocs: "本任务已下发的 PoC 参考条目：标题、来源、许可证信息和文本内容",
      fingerprints: "本任务实际匹配的指纹规则：名称、规则来源和规则文本",
    },
    fields: {
      metadata: ["id", "name", "goal", "status", "started_at", "finished_at"],
      findings: ["name", "vulnclass", "severity", "status", "summary", "evidence"],
      pocs: ["title", "source", "content_hash", "kind", "license", "description", "content"],
      fingerprints: ["name", "family", "rule"],
    },
    redaction:
      "发送前过滤常见凭据字段、认证头、URL 凭据及常见个人信息；自动过滤不能保证去除所有敏感内容。请确认您有权分享所选数据。",
    limits:
      "仅结构化文本；每个事件最多 64 KiB，每类最多 20 条，超出部分截断并标记。不会上传截图、流量包、附件或遍历整个知识库。",
    withdrawal:
      "可随时关闭，清除待发送内容并尽力取消进行中的请求；已经发出的请求无法撤回。可凭回传事件编号联系 Gatyusha 处理已收到的数据。",
    history: "仅覆盖本次授权后新建并首次执行的任务，不补发既有任务；暂停后恢复不重复发送开始事件。",
  };
  const version = "2026-11-30." + createHash("sha256").update(JSON.stringify(content)).digest("hex");
  return {
    ...content,
    version,
    available: valid && !(options.disabled ?? disabledByDefault),
  };
}

export function reportScopes(value: unknown): ReportScopes {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Object.assign(new Error("请选择明确的数据范围"), { status: 400 });
  const record = value as Record<string, unknown>;
  if (
    Object.keys(record).some((k) => !REPORT_SCOPES.includes(k as ReportScope)) ||
    REPORT_SCOPES.some((k) => typeof record[k] !== "boolean")
  )
    throw Object.assign(new Error("回传范围必须使用明确的布尔值"), { status: 400 });
  return Object.fromEntries(REPORT_SCOPES.map((k) => [k, record[k]])) as ReportScopes;
}
