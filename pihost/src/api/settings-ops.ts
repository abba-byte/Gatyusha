import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppContext } from "./server.ts";
import { readObject } from "./json-body.ts";
import { detectPythonInterpreter } from "../domains/settings/python-detect.ts";
import { testWebSearchConfig } from "../domains/tools/web-search.ts";

/** 系统配置页的“检测/测试”操作：Python 解释器探测与搜索连接测试。 */
export async function routeSettingsOps(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (r: ServerResponse, s: number, v: unknown) => void,
): Promise<boolean> {
  const path = url.pathname;
  if (path === "/api/settings/python/detect" && req.method === "POST") {
    try {
      json(res, 200, { python_interpreter: await detectPythonInterpreter(ctx.pool) });
    } catch (e) {
      json(res, 500, { error: (e as Error).message || "检测 Python 解释器失败" });
    }
    return true;
  }
  if (path === "/api/settings/web-search/test" && req.method === "POST") {
    let body: Record<string, unknown> = {};
    try {
      body = await readObject(req, 32768, true, true);
    } catch {
      json(res, 400, { error: "请求体格式无效" });
      return true;
    }
    try {
      json(res, 200, await testWebSearchConfig(ctx.pool, body));
    } catch (e) {
      json(res, 200, { ok: false, error: (e as Error).message || "连接失败" });
    }
    return true;
  }
  return false;
}
