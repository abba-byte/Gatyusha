import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { Pool } from "pg";
import { registerTool, type ToolContext, type GateOptions } from "./gate.ts";
import { assembleTools } from "./assembly.ts";
import { proxyAgent, validateGlobalProxy } from "../traffic/network.ts";
const exec = promisify(execFile);
// 免费搜索脚本：按网络可达性依次尝试 360 搜索、Bing RSS 与 ddgs；
// 容器内 DuckDuckGo/Startpage 等站点经常不可达，但 360 与 Bing 可直连。
const script = `
import gzip, json, re, sys, urllib.parse, urllib.request
import xml.etree.ElementTree as ET
from lxml import html

payload = json.loads(sys.argv[1])
query = payload["query"]
limit = max(1, int(payload.get("limit") or 5))
proxy = (payload.get("proxy") or "").strip()
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0 Safari/537.36"

def clean(value):
    return re.sub(r"\\s+", " ", value or "").strip()

def fetch(url, timeout=8):
    req = urllib.request.Request(url, headers={"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8"})
    if proxy.startswith(("http://", "https://")):
        opener = urllib.request.build_opener(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
        resp = opener.open(req, timeout=timeout)
    else:
        resp = urllib.request.urlopen(req, timeout=timeout)
    with resp:
        data = resp.read()
        if resp.headers.get("Content-Encoding") == "gzip":
            data = gzip.decompress(data)
        return data.decode("utf-8", "ignore")

def search_so360():
    doc = html.fromstring(fetch("https://www.so.com/s?q=" + urllib.parse.quote(query)))
    rows = []
    for li in doc.xpath("//li[contains(@class,'res-list')]"):
        a = li.xpath(".//h3//a")
        if not a:
            continue
        href = (a[0].get("data-mdurl") or a[0].get("href") or "").strip()
        title = clean("".join(a[0].itertext()))
        if not href.startswith("http") or not title:
            continue
        body = clean("".join(li.xpath(".//p//text()") or li.xpath(".//div[contains(@class,'res-desc')]//text()")))
        rows.append({"title": title, "href": href, "body": body})
    return rows

def search_bing():
    root = ET.fromstring(fetch("https://cn.bing.com/search?format=rss&count=10&q=" + urllib.parse.quote(query)))
    rows = []
    for item in root.findall(".//item"):
        href = (item.findtext("link") or "").strip()
        title = clean(item.findtext("title"))
        if not href.startswith("http") or not title:
            continue
        rows.append({"title": title, "href": href, "body": clean(item.findtext("description"))})
    return rows

def search_ddgs(backends):
    from ddgs import DDGS
    found = DDGS(proxy=proxy or None, timeout=8).text(query, max_results=limit, backend=backends)
    rows = []
    for item in found or []:
        href = str(item.get("href") or item.get("url") or "").strip()
        title = clean(str(item.get("title") or ""))
        if not href.startswith("http") or not title:
            continue
        rows.append({"title": title, "href": href, "body": clean(str(item.get("body") or item.get("description") or ""))})
    return rows

def try_search(fn):
    try:
        return fn() or []
    except Exception:
        return []

rows = []
if proxy:
    rows = try_search(lambda: search_ddgs("duckduckgo,brave"))
if not rows:
    rows = try_search(search_so360) or try_search(search_bing)
if not rows:
    rows = try_search(lambda: search_ddgs("duckduckgo"))
print(json.dumps(rows[:max(limit, 8)], ensure_ascii=False))
`;
const SEARCH_KEYS = [
  "settings.web_search_enabled",
  "settings.web_search_backend",
  "settings.web_search_proxy",
  "settings.python_interpreter",
  "secret.brave_search_api_key",
  "secret.tavily_search_api_key",
];
const SUPPORTED_BACKENDS = ["ddgs", "brave", "tavily"];
interface SearchOptions {
  backend: string;
  proxy: string;
  braveKey: string;
  tavilyKey: string;
  interpreter: string;
}
export function normalizeSearchBackend(value: unknown): string {
  const raw = String(value ?? "").trim().toLowerCase();
  if (raw === "brave-free" || raw === "brave") return "brave";
  // 旧版本设置页曾提供未实现的 deepseek 选项，统一回退到内置免费搜索。
  if (raw === "deepseek") return "ddgs";
  return raw || "ddgs";
}
async function savedSearchSettings(pool: Pool): Promise<Record<string, string>> {
  const rows = (
    await pool.query("SELECT key,value FROM app_settings WHERE key = ANY($1)", [SEARCH_KEYS])
  ).rows;
  return Object.fromEntries(rows.map((r) => [String(r.key), String(r.value ?? "")]));
}
/** 执行一次真实搜索；调用方负责权限/开关判定与错误提示。 */
async function performSearch(
  options: SearchOptions,
  query: string,
  limit: number,
  signal?: AbortSignal,
): Promise<Record<string, any>[]> {
  const { backend, proxy, braveKey, tavilyKey } = options;
  if (!SUPPORTED_BACKENDS.includes(backend))
    throw Error("搜索后端暂不支持：" + backend + "；请选择 DDGS、Brave 或 Tavily");
  if (proxy) {
    const invalid = validateGlobalProxy(proxy);
    if (invalid) throw Error(invalid);
  }
  if (backend === "ddgs") {
    try {
      const timeout = AbortSignal.timeout(35000);
      const result = await exec(
        options.interpreter || process.env.GATYUSHA_SEARCH_PYTHON || "python3",
        ["-c", script, JSON.stringify({ query, limit, proxy })],
        { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, timeout: 35000, maxBuffer: 1024 * 1024 },
      );
      const rows = JSON.parse(result.stdout);
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      if (signal?.aborted) throw Error("联网搜索已取消");
      throw Error("联网搜索暂不可用：请检查配置的 Python 是否安装 ddgs，以及搜索网络连接。");
    }
  }
  const key = backend === "brave" ? braveKey : tavilyKey;
  if (!key) throw Error("所选搜索后端尚未配置密钥");
  const url =
    backend === "brave"
      ? "https://api.search.brave.com/res/v1/web/search?" + new URLSearchParams({ q: query, count: String(limit) })
      : "https://api.tavily.com/search";
  const body =
    backend === "tavily"
      ? JSON.stringify({ query, max_results: limit, include_answer: false, include_raw_content: false })
      : undefined;
  const data = await new Promise<any>((resolve, reject) => {
    const uri = new URL(url),
      timeout = AbortSignal.timeout(20000),
      requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout,
      req = (uri.protocol === "https:" ? httpsRequest : httpRequest)(
        uri,
        {
          method: body ? "POST" : "GET",
          signal: requestSignal,
          agent: proxy ? proxyAgent(proxy, true) : false,
          headers:
            backend === "brave"
              ? { "X-Subscription-Token": key }
              : { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 1024 * 1024) {
              req.destroy(Error("搜索响应过大"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            if ((res.statusCode ?? 500) >= 400) {
              reject(Error("搜索后端 HTTP " + res.statusCode));
              return;
            }
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(Error("搜索后端响应格式无效"));
            }
          });
        },
      );
    req.on("error", () => reject(Error("搜索后端连接失败或已取消")));
    req.end(body);
  });
  const rows = backend === "brave" ? (data.web?.results ?? []) : (data.results ?? []);
  return Array.isArray(rows) ? rows : [];
}
export class WebSearch {
  constructor(readonly pool: Pool) {}
  async run(ctx: ToolContext, p: Record<string, unknown>) {
    const query = typeof p.query === "string" ? p.query.trim() : "";
    if (!query || query.length > 500) throw Error("搜索关键词须为1至500字");
    const settings = await savedSearchSettings(this.pool);
    if (
      settings["settings.web_search_enabled"] === "false" ||
      !(await this.pool.query("SELECT 1 FROM agents WHERE key=$1 AND web_search AND enabled", [ctx.agentKey])).rowCount
    )
      throw Error("当前岗位联网搜索已关闭");
    const limit = Math.min(8, Math.max(1, Number(p.limit) || 5)),
      backend = normalizeSearchBackend(settings["settings.web_search_backend"]),
      rows = await performSearch(
        {
          backend,
          proxy: String(settings["settings.web_search_proxy"] || ""),
          braveKey: String(settings["secret.brave_search_api_key"] || ""),
          tavilyKey: String(settings["secret.tavily_search_api_key"] || ""),
          interpreter: String(settings["settings.python_interpreter"] || ""),
        },
        query,
        limit,
        ctx.signal,
      );
    return {
      backend,
      query,
      results: rows.slice(0, limit).map((r) => ({
        title: String(r.title ?? "").slice(0, 300),
        url: String(r.href ?? r.url ?? "").slice(0, 2000),
        summary: String(r.body ?? r.description ?? r.content ?? "").slice(0, 1800),
      })),
      notice: "搜索结果属于公开资料线索，需核对来源与当前目标证据；不代表已验证漏洞。",
    };
  }
}
/** 设置页“测试当前配置”：优先使用表单里尚未保存的值，留空项回退到已保存配置。 */
export async function testWebSearchConfig(
  pool: Pool,
  patch: Record<string, unknown> = {},
): Promise<{ ok: boolean; backend?: string; count?: number; error?: string }> {
  const saved = await savedSearchSettings(pool);
  const pickString = (value: unknown, fallback: string) =>
    typeof value === "string" && value.trim() ? value.trim() : fallback;
  const backend = normalizeSearchBackend(
    typeof patch.web_search_backend === "string" && patch.web_search_backend.trim()
      ? patch.web_search_backend
      : saved["settings.web_search_backend"],
  );
  const proxy =
    typeof patch.web_search_proxy === "string"
      ? patch.web_search_proxy.trim()
      : String(saved["settings.web_search_proxy"] ?? "").trim();
  const options: SearchOptions = {
    backend,
    proxy,
    braveKey: pickString(patch.brave_search_api_key, String(saved["secret.brave_search_api_key"] ?? "").trim()),
    tavilyKey: pickString(patch.tavily_search_api_key, String(saved["secret.tavily_search_api_key"] ?? "").trim()),
    interpreter: String(saved["settings.python_interpreter"] ?? "").trim(),
  };
  if (!SUPPORTED_BACKENDS.includes(backend))
    return { ok: false, backend, error: "搜索后端暂不支持：" + backend + "；请选择 DDGS、Brave 或 Tavily" };
  if (backend === "brave" && !options.braveKey)
    return { ok: false, backend, error: "所选搜索后端尚未配置密钥" };
  if (backend === "tavily" && !options.tavilyKey)
    return { ok: false, backend, error: "所选搜索后端尚未配置密钥" };
  try {
    const rows = await performSearch(options, "OpenAI", 3);
    return { ok: true, backend, count: rows.length };
  } catch (e) {
    return { ok: false, backend, error: (e as Error).message || "连接失败" };
  }
}
registerTool({
  key: "web_search",
  description:
    "联网检索公开资料，返回标题、来源链接和摘要；仅用于资料研究，不能代替目标验证。禁止把凭据、令牌和私密证据放进关键词。",
  params: {},
  required: [],
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      query: { type: "string", minLength: 1, maxLength: 500 },
      limit: { type: "integer", minimum: 1, maximum: 8 },
    },
    required: ["query"],
  },
  execute: (p, c) => {
    if (!c.webSearchSession) throw Error("联网搜索会话未装配");
    return c.webSearchSession(p, c.signal);
  },
});
export async function webSearchTools(pool: Pool, ctx: ToolContext, gate: GateOptions) {
  const enabled = (
    await pool.query(
      "SELECT 1 FROM agents WHERE key=$1 AND enabled AND web_search AND NOT EXISTS(SELECT 1 FROM app_settings WHERE key='settings.web_search_enabled' AND value='false')",
      [ctx.agentKey],
    )
  ).rowCount;
  if (!enabled) return [];
  ctx.webSearchSession = (p, signal) => new WebSearch(pool).run({ ...ctx, signal: signal ?? ctx.signal }, p);
  return assembleTools(pool, ["web_search"], ctx, gate);
}
export async function seedWebSearch(pool: Pool) {
  await pool.query(
    "INSERT INTO tools(key,description,agents,system,kind) VALUES('web_search','联网搜索公开资料',(SELECT jsonb_agg(key) FROM agents),true,'builtin') ON CONFLICT(key) DO NOTHING",
  );
}
