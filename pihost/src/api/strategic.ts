import type { IncomingMessage, ServerResponse } from "node:http";
import type { AppContext } from "./server.ts";
import { StrategicPlanning } from "../domains/strategic/service.ts";
export async function routeStrategic(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: AppContext,
  json: (r: ServerResponse, s: number, v: unknown) => void,
) {
  const path = url.pathname,
    task = /^\/api\/tasks\/([1-9][0-9]*)\/strategy(?:\/scores\/([1-9][0-9]*))?$/.exec(path);
  if (!task) return false;
  try {
    const id = Number(task[1]);
    if (!(await ctx.pool.query("SELECT 1 FROM tasks WHERE id=$1 AND deleted_at IS NULL", [id])).rowCount) {
      json(res, 404, { error: "任务不存在" });
      return true;
    }
    if (req.method !== "GET") {
      json(res, 405, { error: "不支持此操作" });
      return true;
    }
    if (task[2]) {
      const node = Number(task[2]);
      if (
        !(await ctx.pool.query("SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND id=$2", [id, node])).rowCount
      ) {
        json(res, 404, { error: "节点不存在" });
        return true;
      }
      json(
        res,
        200,
        (
          await ctx.pool.query(
            "SELECT score,previous_score,revision,details,created_at FROM exploration_score_history WHERE task_id=$1 AND node_id=$2 ORDER BY id DESC LIMIT 20",
            [id, node],
          )
        ).rows,
      );
    } else json(res, 200, await (ctx.taskEngine?.strategy ?? new StrategicPlanning(ctx.pool)).state(id));
  } catch (e) {
    json(res, 400, { error: (e as Error).message });
  }
  return true;
}
