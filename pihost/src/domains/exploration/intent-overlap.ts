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
    "string request response server client app web src index url uri path host port " +
    "spring boot actuator java vue heasec mall range dsus admin maijia shanghu"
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

/** Top-level directories or single-segment pages such as `/api`, `/assets`,
 * `/vuln`, `/actuator` appear in almost every task goal and seed intent. They
 * are useful warnings, but never sufficient to hard-block a concrete plan. */
function isConcretePath(token: string): boolean {
  if (!token.startsWith("/")) return false;
  if (STRONG_FILE.test(token)) return true;
  const segments = token.slice(1).split("/").filter(Boolean);
  return segments.length >= 2;
}

const GLOB_DIR = /\/([a-z0-9_\-.]+)\/\*\.[a-z0-9]+/gi;
const CONCRETE_FILE = /\/[a-z0-9_\-./]*[a-z0-9_\-]\.[a-z0-9]{1,8}(?![a-z0-9_])/gi;
const matches = (text: string, re: RegExp): string[] =>
  [...text.matchAll(re)].map((m) => (m[1] ? "/" + m[1] : m[0]).toLowerCase());

/** `/assets/*.js` and `/assets/index-BgcBZbIS.js` target the same file set;
 * collapse both sides to their directory so duplicate extraction is caught. */
function duplicateResourceExtraction(a: string, b: string): boolean {
  const globsA = matches(a, GLOB_DIR);
  const globsB = matches(b, GLOB_DIR);
  const filesA = matches(a, CONCRETE_FILE);
  const filesB = matches(b, CONCRETE_FILE);
  return (
    globsA.some((dir) => filesB.some((file) => file.startsWith(dir + "/"))) ||
    globsB.some((dir) => filesA.some((file) => file.startsWith(dir + "/")))
  );
}

/** Only concrete shared endpoints/files or an identical test_key hard-block.
 * Sharing one concrete file means duplicate resource extraction; sharing one
 * endpoint is only a warning because different verification methods may target
 * the same endpoint. Chinese bigrams are too ambiguous to block. */
function isHardOverlap(strong: string[]): boolean {
  // 英文词/字段名（finding、params、vuln_type 等）属于说明性上下文，
  // 不参与硬拦截；只有真实目标路径或文件重复抽取才阻止新意图。
  return strong.length >= 2 || strong.some((token) => STRONG_FILE.test(token));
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
  options: { contextText?: string; history?: Array<{ summary?: string | null; activity?: string | null }> } = {},
): OverlapResult {
  const candidateText = [candidate.summary ?? "", candidate.test_key ?? "", candidate.branch_key ?? ""].join("\n");
  const candidateTokens = overlapTokens(candidateText);
  const candidateKey = (candidate.test_key ?? "").trim().toLowerCase();
  const activeTexts = active.map((intent) =>
    [intent.summary ?? "", intent.test_key ?? "", intent.branch_key ?? "", intent.activity ?? ""].join("\n"),
  );
  const activeTokenSets = activeTexts.map((text) => overlapTokens(text));
  // 任务级公共路径/字段名（在多个活跃意图或任务目标中反复出现）不是重复方向证据。
  const contextTokens = new Set<string>(overlapTokens(options.contextText ?? ""));
  const documentCounts = new Map<string, number>();
  const addDocument = (tokens: Set<string>) => {
    for (const token of tokens) documentCounts.set(token, (documentCounts.get(token) ?? 0) + 1);
  };
  for (const tokens of activeTokenSets) addDocument(tokens);
  for (const item of options.history ?? []) {
    addDocument(overlapTokens([item.summary ?? "", item.activity ?? ""].join("\n")));
  }
  const activeCount = active.length;
  if (activeCount >= 3) {
    const threshold = Math.max(2, Math.ceil(activeCount * 0.4));
    for (const [token, count] of documentCounts) {
      if (count >= threshold) contextTokens.add(token);
    }
  }
  let hard: OverlapHit | undefined;
  const warnings: OverlapHit[] = [];
  for (let index = 0; index < active.length; index++) {
    const intent = active[index]!;
    const intentText = activeTexts[index]!;
    const activeTokens = activeTokenSets[index]!;
    const shared = [...candidateTokens].filter((token) => activeTokens.has(token));
    const activeKey = (intent.test_key ?? "").trim().toLowerCase();
    const sameKey = candidateKey.length >= 3 && candidateKey === activeKey;
    if (!shared.length && !sameKey) continue;
    const strong = shared.filter((token) => isConcretePath(token) || STRONG_FILE.test(token));
    const distinctiveStrong = strong.filter((token) => !contextTokens.has(token));
    const latin = shared.filter((token) => !token.startsWith("/") && !CN_BIGRAM.test(token));
    const cn = shared.filter((token) => CN_BIGRAM.test(token));
    const hit = buildHit(intent, shared);
    if (sameKey) hit.same_test_key = candidateKey;
    // A running seed/generic intent is the entire task goal; its wording
    // inevitably overlaps every concrete decomposition, so only an exact
    // test_key match can hard-block it. Overlap still surfaces as a warning.
    const blocking =
      !hard &&
      intent.state !== "paused" &&
      (sameKey ||
        (!hit.generic &&
          (isHardOverlap(distinctiveStrong) || duplicateResourceExtraction(candidateText, intentText))));
    if (blocking) {
      hard = hit;
      continue;
    }
    if (hit.generic || strong.length >= 1 || latin.length >= 2 || cn.length >= 3) warnings.push(hit);
  }
  return { hard, warnings };
}

export function formatOverlapSubject(hit: OverlapHit): string {
  const kind = hit.generic ? "泛化任务意图" : "活跃意图";
  const summary = hit.summary.length > 140 ? hit.summary.slice(0, 140) + "…" : hit.summary;
  return `${kind} #${hit.id}（state=${hit.state}${hit.same_test_key ? `，test_key=${hit.same_test_key}` : ""}，摘要：${summary}）`;
}
