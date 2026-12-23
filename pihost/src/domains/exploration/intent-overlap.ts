/** Detect obviously duplicated active intents before spawning another worker.
 * Token overlap is deliberately conservative: it only hard-blocks when the
 * same endpoints/files or a broad set of distinctive terms are shared, so
 * different verification methods on the same surface still remain possible. */

export interface OverlapIntent {
  id: number;
  state: string;
  origin?: string | null;
  summary: string;
  test_key?: string | null;
  branch_key?: string | null;
  activity?: string | null;
}

export interface OverlapHit {
  id: number;
  state: string;
  summary: string;
  shared: string[];
  generic: boolean;
  same_test_key?: string;
}

export interface OverlapResult {
  hard?: OverlapHit;
  warnings: OverlapHit[];
}

const CN_STOP = new Set(
  (
    "检查 测试 验证 分析 确认 尝试 探索 任务 目标 完成 当前 使用 进行 接口 页面 获取 提取 枚举 " +
    "实现 方向 工作 继续 记录 核对 已有 需要 可以 通过 相关 具体 主要 能够 确保 注意 重点 优先 " +
    "不要 不得 必须 支持 提供 查看 访问 处理 输出 结果 问题 内容 信息 配置 环境 系统 功能 数据 " +
    "模块 应用 平台 服务 漏洞 挖掘 发现 请求 响应 地址 路径 端点 下面 以下 以及 或者 如果 然后 " +
    "同时 已经 可能 应该 根据 针对 一个 这个 那个 我们 你们 他们 所有 部分 全部 其他 不同 相同 " +
    "一样 是否 没有 存在 出现 带来 造成 导致 影响 利用 防护 安全 能力 操作 方式 方法 步骤 过程 " +
    "阶段 情况 条件 规则 要求 建议 说明 备注"
  ).split(/\s+/),
);

const EN_STOP = new Set(
  (
    "the and for with from this that these those http https www com cn net org api json html htm js " +
    "css mjs map get post put delete patch head option true false null undefined task test check main " +
    "data text name type body code file files list info page user login register token auth form query " +
    "string request response server client app web src index url uri path host port"
  ).split(/\s+/),
);

function addPathToken(out: Set<string>, raw: string): void {
  let value = raw.replace(/[?#].*$/, "").replace(/[.,;:)\]}'"]+$/g, "");
  if (!value || value.length < 2) return;
  const glob = /[*{]/.test(value);
  const clean = value.replace(/[*{}]/g, "").replace(/\/+$/g, "");
  const parts = clean.split("/").filter(Boolean);
  if (!parts.length) return;
  const last = parts[parts.length - 1]!;
  if (glob) {
    if (/\.[a-z0-9]{1,8}$/i.test(last)) parts.pop();
    if (parts.length) out.add("/" + parts.join("/"));
    return;
  }
  out.add("/" + parts.join("/"));
  // Keep the parent directory for concrete files so `/assets/app.js`
  // overlaps with a wildcard intent such as `/assets/*.js`.
  if (/\.[a-z0-9]{1,8}$/i.test(last) && parts.length > 1) out.add("/" + parts.slice(0, -1).join("/"));
}

export function overlapTokens(text: string): Set<string> {
  const out = new Set<string>();
  if (!text) return out;
  // Hosts and ports (http://172.18.0.1:8081/...) are a shared origin, not a
  // distinctive path; strip them so only the path portion is compared.
  const src = text
    .toLowerCase()
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/?#]+/g, " ")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}:\d+\b/g, " ");
  for (const match of src.matchAll(/\/[a-z0-9][a-z0-9_\-./*{}:]*/g)) addPathToken(out, match[0]);
  // Latin words are extracted outside path spans to avoid double-counting the
  // same endpoint as both `/vuln` and `vuln`.
  const residue = src.replace(/\/[a-z0-9][a-z0-9_\-./*{}:]*/g, (value) => " ".repeat(value.length));
  for (const match of residue.matchAll(/[a-z][a-z0-9_-]{3,}/g)) {
    const token = match[0];
    if (!EN_STOP.has(token)) out.add(token);
  }
  for (const match of src.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0];
    for (let i = 0; i + 1 < run.length; i++) {
      const bigram = run.slice(i, i + 2);
      if (!CN_STOP.has(bigram)) out.add(bigram);
    }
  }
  return out;
}

const STRONG_FILE = /\.(?:js|mjs|json|php|aspx?|jsp|do|action)$/i;
const CN_BIGRAM = /^[\u4e00-\u9fff]{2}$/;

/** Only concrete shared endpoints/files or an identical test_key hard-block.
 * Chinese bigrams are too ambiguous to block (many unrelated directions share
 * words like 越权/会话/字段), so they only produce warnings. */
function isHardOverlap(strong: string[], latin: string[]): boolean {
  return strong.length >= 2 || (strong.length >= 1 && latin.length >= 4);
}

function buildHit(
  active: OverlapIntent,
  shared: string[],
): OverlapHit {
  const generic =
    active.origin === "seed" || /^完成任务目标[：:]/.test((active.summary ?? "").trim());
  const ordered = [...shared].sort((a, b) => {
    const sp = Number(b.startsWith("/")) - Number(a.startsWith("/"));
    return sp || b.length - a.length || a.localeCompare(b);
  });
  return {
    id: Number(active.id),
    state: String(active.state),
    summary: String(active.summary ?? ""),
    shared: ordered.slice(0, 8),
    generic,
  };
}

export function detectIntentOverlap(
  candidate: { summary: string; test_key?: string | null; branch_key?: string | null },
  active: OverlapIntent[],
): OverlapResult {
  const candidateTokens = overlapTokens(
    [candidate.summary ?? "", candidate.test_key ?? "", candidate.branch_key ?? ""].join("\n"),
  );
  const candidateKey = (candidate.test_key ?? "").trim().toLowerCase();
  let hard: OverlapHit | undefined;
  const warnings: OverlapHit[] = [];
  for (const intent of active) {
    const activeTokens = overlapTokens(
      [intent.summary ?? "", intent.test_key ?? "", intent.branch_key ?? "", intent.activity ?? ""].join("\n"),
    );
    const shared = [...candidateTokens].filter((token) => activeTokens.has(token));
    const activeKey = (intent.test_key ?? "").trim().toLowerCase();
    const sameKey = candidateKey.length >= 3 && candidateKey === activeKey;
    if (!shared.length && !sameKey) continue;
    const strong = shared.filter((token) => token.startsWith("/") || STRONG_FILE.test(token));
    const latin = shared.filter((token) => !token.startsWith("/") && !CN_BIGRAM.test(token));
    const cn = shared.filter((token) => CN_BIGRAM.test(token));
    const hit = buildHit(intent, shared);
    if (sameKey) hit.same_test_key = candidateKey;
    const blocking = !hard && intent.state !== "paused" && (sameKey || isHardOverlap(strong, latin));
    if (blocking) {
      hard = hit;
      continue;
    }
    if (strong.length >= 1 || latin.length >= 2 || cn.length >= 3) warnings.push(hit);
  }
  return { hard, warnings };
}

export function formatOverlapSubject(hit: OverlapHit): string {
  const kind = hit.generic ? "泛化任务意图" : "活跃意图";
  const summary = hit.summary.length > 140 ? hit.summary.slice(0, 140) + "…" : hit.summary;
  return `${kind} #${hit.id}（state=${hit.state}${hit.same_test_key ? `，test_key=${hit.same_test_key}` : ""}，摘要：${summary}）`;
}
