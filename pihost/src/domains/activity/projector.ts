/** coalesced steps and final-result de-duplication.
 * Each input is a durable Pi event. Projection + state + receipt commit together.
 * Ordinals hold a run at a missing DLQ event, without blocking unrelated runs.
 */
import { deferRun, metrics, reconcileActivity } from "./queue.ts";
import type { Pool, PoolClient } from "pg";
import { backgroundPool } from "../../db/pool.ts";
export interface ActivityContext {
  taskId?: number;
  conversationId?: number;
  nodeId?: number;
  worker: string;
  mainSeg?: number;
  userRecorded?: boolean;
}
export const capturedEvents = new Set([
  "agent_start",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
  "agent_end",
]);
export function firstLine(value: unknown, max: number): string {
  const s = String(value ?? "")
    .trim()
    .split("\n")[0]!;
  return Array.from(s).length > max ? Array.from(s).slice(0, max).join("") + "…" : s;
}
const text = (content: any) =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((b) => b.type === "text")
          .map((b) => b.text ?? "")
          .join("\n")
      : "";
interface Capture {
  pending?: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  error?: string;
  finishCall?: { toolCallId?: string; outcome?: string; summary?: string };
  finishIntent?: { outcome?: string; summary?: string; message?: string };
}
function objectValue(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value !== "string") return undefined;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}
/** Recover the accepted finish_intent result when Pi stops immediately after the tool call. */
export function parseFinishIntent(args: unknown, result: unknown) {
  const clean = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
  const a = objectValue(args) ?? {};
  const r = objectValue(text((result as any)?.content ?? result)) ?? objectValue(result) ?? {};
  return {
    outcome: clean(a.outcome) ?? clean(r.outcome),
    summary: clean(a.summary),
    message: clean(r.message),
  };
}
export function finishIntentResultText(finish: { outcome?: string; summary?: string; message?: string }) {
  return `意图已结束${finish.outcome ? `（${finish.outcome}）` : ""}${finish.summary ? `：${finish.summary}` : finish.message ? `：${finish.message}` : ""}`;
}
export interface ProjectionOptions {
  runId?: string;
  maxEvents?: number;
  lane?: "live" | "history";
}
async function emitEvent(c: PoolClient, row: any, state: Capture) {
  const ev = row.payload,
    ctx = ev._activity as ActivityContext & { runId: string; ordinal: number };
  if (!capturedEvents.has(ev.type)) throw new Error("Unknown activity event");
  for (const key of [ctx.taskId && "task:" + ctx.taskId, ctx.conversationId && "chat:" + ctx.conversationId]) {
    if (key) await c.query("SELECT pg_advisory_xact_lock(hashtextextended('activity:'||$1::text,0))", [key]);
  }
  const task = ctx.taskId
    ? (await c.query("SELECT exploration_id FROM tasks WHERE id=$1 AND deleted_at IS NULL", [ctx.taskId])).rows[0]
    : undefined;
  const conversation = ctx.conversationId
    ? (await c.query("SELECT id FROM conversations WHERE id=$1", [ctx.conversationId])).rows[0]
    : undefined;
  // Deleted tasks cannot be resurrected by projection. Receipts still advance.
  const emit = async (kind: string, detail = "", opts: Record<string, unknown> = {}) => {
    if (conversation) {
      await c.query(
        `INSERT INTO conversation_activities(conversation_id,seq,worker,kind,tool,tool_use_id,is_error,summary,detail,
        input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,created_at)
        VALUES($1,COALESCE((SELECT MAX(seq)+1 FROM conversation_activities WHERE conversation_id=$1),1),$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
        [
          conversation.id,
          ctx.worker,
          kind,
          opts.tool ?? null,
          opts.tool_use_id ?? null,
          opts.is_error ?? false,
          opts.summary ?? firstLine(detail, kind === "result" ? 400 : 200),
          detail,
          opts.input_tokens ?? null,
          opts.output_tokens ?? null,
          opts.cache_read_tokens ?? null,
          opts.cache_write_tokens ?? null,
          row.ts,
        ],
      );
      // A pentest chat also has an owning task; project into both read models.
      if (!task?.exploration_id) return;
    }
    if (!task?.exploration_id) return;
    await c.query(
      `INSERT INTO activity(exploration_id,node_id,worker,kind,tool,tool_use_id,is_error,summary,detail,metadata,
       input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,created_at,main_seg)
       VALUES($1,(SELECT id FROM exploration_nodes WHERE id=$2 AND exploration_id=$1),$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
      [
        task.exploration_id,
        ctx.nodeId ?? null,
        conversation ? "mainagent" : ctx.worker,
        kind,
        opts.tool ?? null,
        opts.tool_use_id ?? null,
        opts.is_error ?? false,
        opts.summary ?? firstLine(detail, kind === "result" ? 400 : 200),
        detail,
        JSON.stringify({
          ...(opts.metadata as Record<string, unknown>),
          ...(conversation ? { source_agent: ctx.worker, source_conversation_id: conversation.id } : {}),
        }),
        opts.input_tokens ?? null,
        opts.output_tokens ?? null,
        opts.cache_read_tokens ?? null,
        opts.cache_write_tokens ?? null,
        row.ts,
        conversation ? 0 : (ctx.mainSeg ?? null),
      ],
    );
  };
  const usage = () => ({
    input_tokens: state.input,
    output_tokens: state.output,
    cache_read_tokens: state.cacheRead,
    cache_write_tokens: state.cacheWrite,
  });
  const flush = async () => {
    if (state.pending) await emit("text", state.pending);
    delete state.pending;
  };
  switch (ev.type) {
    case "agent_start":
      await flush();
      state = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, finishCall: undefined, finishIntent: undefined };
      break;
    case "message_end": {
      const m = ev.message;
      if (m?.role === "user") {
        if ((ctx.worker === "mainagent" || ctx.conversationId) && !ctx.userRecorded)
          await emit("user", text(m.content));
        break;
      }
      if (m?.role !== "assistant") break;
      await flush();
      for (const block of m.content ?? [])
        if (block.type === "thinking" && String(block.thinking ?? "").trim())
          await emit("thinking", block.thinking.trim());
      state.pending = text(m.content).trim() || undefined;
      const u = m.usage ?? {};
      state.input += Number(u.input) || 0;
      state.output += Number(u.output) || 0;
      state.cacheRead += Number(u.cacheRead) || 0;
      state.cacheWrite += Number(u.cacheWrite) || 0;
      if (m.errorMessage) state.error = String(m.errorMessage);
      else delete state.error;
      await emit("usage", "", usage());
      break;
    }
    case "tool_execution_start":
      await flush();
      {
        const detail = JSON.stringify(ev.args ?? {});
        await emit("tool_use", detail, {
          tool: ev.toolName,
          tool_use_id: ev.toolCallId,
          summary: ev.toolName + " " + firstLine(detail, 200),
        });
        if (ev.toolName === "finish_intent") {
          const args = objectValue(ev.args) ?? {};
          state.finishCall = {
            toolCallId: typeof ev.toolCallId === "string" ? ev.toolCallId : undefined,
            outcome: typeof args.outcome === "string" ? args.outcome.trim() : undefined,
            summary: typeof args.summary === "string" ? args.summary.trim() : undefined,
          };
        } else state.finishCall = undefined;
      }
      break;
    case "tool_execution_end": {
      await flush();
      const toolDetail = text(ev.result?.content ?? ev.result);
      await emit("tool_result", toolDetail, {
        tool: ev.toolName,
        tool_use_id: ev.toolCallId,
        is_error: !!ev.isError,
      });
      if (ev.toolName !== "finish_intent") {
        state.finishCall = undefined;
        if (!ev.isError) state.finishIntent = undefined;
      } else {
        const call = state.finishCall;
        if (ev.isError) {
          state.finishIntent = undefined;
        } else {
          const parsed = parseFinishIntent(call, ev.result);
          state.finishIntent = parsed.outcome || parsed.summary || parsed.message ? parsed : undefined;
        }
        state.finishCall = undefined;
      }
      break;
    }
    case "agent_end": {
      const last = (ev.messages ?? []).filter((m: any) => m.role === "assistant").at(-1);
      const final = text(last?.content).trim();
      if (state.pending === final) delete state.pending;
      await flush();
      const error = last?.errorMessage ?? state.error,
        aborted = last?.stopReason === "aborted";
      const finish = !final && !error && !aborted ? state.finishIntent : undefined;
      const fallback = finish ? finishIntentResultText(finish) : "（无文本输出）";
      await emit("result", final || (error ? String(error) : aborted ? "执行已中止" : fallback), {
        ...usage(),
        is_error: !!error && !aborted,
        ...(finish ? { metadata: { from_finish_intent: true, outcome: finish.outcome } } : {}),
      });
      break;
    }
  }

  return state;
}

async function drainRun(pool: Pool, run: string, limit: number, deadline: number) {
  const c = await pool.connect(),
    m = metrics(pool);
  let count = 0,
    problem = "",
    latency = 0,
    headWasMissing = false;
  try {
    await c.query("BEGIN");
    await c.query("SET LOCAL statement_timeout='5s';SET LOCAL lock_timeout='250ms'");
    const lock = await c.query(
      "SELECT pg_try_advisory_xact_lock(hashtextextended('activity:run:'||$1::text,0)) AS ok",
      [run],
    );
    if (!lock.rows[0].ok) {
      await c.query("ROLLBACK");
      return 0;
    }
    const saved = (await c.query("SELECT next_ordinal,state FROM pi_activity_capture WHERE run_id=$1", [run])).rows[0];
    let next = saved?.next_ordinal ?? 0;
    let state: Capture = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...saved?.state };
    for (let attempts = 0; attempts < limit && (attempts === 0 || Date.now() < deadline); attempts++) {
      // Fetch one indexed head. Large JSON never participates in scheduling.
      // Prefer the exact expected ordinal. An older duplicate without a
      // receipt stays visible for investigation but cannot block later work.
      const head =
        (
          await c.query(
            "SELECT event_seq,ordinal FROM activity_queue WHERE run_id=$1 AND ordinal=$2 ORDER BY event_seq LIMIT 1",
            [run, next],
          )
        ).rows[0] ??
        (
          await c.query(
            "SELECT event_seq,ordinal FROM activity_queue WHERE run_id=$1 ORDER BY ordinal,event_seq LIMIT 1",
            [run],
          )
        ).rows[0];
      if (!head) break;
      headWasMissing = head.ordinal !== next;
      if (head.ordinal === null) {
        problem = "invalid_metadata";
        break;
      }
      if (head.ordinal > next) {
        problem = "gap";
        break;
      }
      const row = (
        await c.query(
          `SELECT e.seq,e.ts,e.payload,e.activity_projected,
        EXISTS(SELECT 1 FROM pi_activity_projected WHERE event_seq=e.seq) AS receipt
        FROM business_events e WHERE e.seq=$1 FOR UPDATE`,
          [head.event_seq],
        )
      ).rows[0];
      if (!row) continue;
      if (row.receipt) {
        if (!row.activity_projected)
          await c.query("UPDATE business_events SET activity_projected=true WHERE seq=$1", [row.seq]);
        await c.query("DELETE FROM activity_queue WHERE event_seq=$1", [row.seq]);
        continue;
      }
      if (row.activity_projected || head.ordinal < next) {
        problem = "receipt_mismatch";
        break;
      }
      if (row.payload?._activity?.runId !== run || row.payload._activity.ordinal !== next) {
        problem = "invalid_metadata";
        break;
      }
      await c.query("SAVEPOINT one_event");
      try {
        state = await emitEvent(c, row, state);
        await c.query(
          `INSERT INTO pi_activity_capture(run_id,next_ordinal,state) VALUES($1,$2,$3)
          ON CONFLICT(run_id) DO UPDATE SET next_ordinal=excluded.next_ordinal,state=excluded.state`,
          [run, next + 1, JSON.stringify(state)],
        );
        await c.query("INSERT INTO pi_activity_projected(event_seq) VALUES($1)", [row.seq]);
        await c.query("UPDATE business_events SET activity_projected=true WHERE seq=$1", [row.seq]);
        await c.query("DELETE FROM activity_queue WHERE event_seq=$1", [row.seq]);
        await c.query("RELEASE SAVEPOINT one_event");
        next++;
        count++;
        latency = Math.max(0, Date.now() - new Date(row.ts).getTime());
      } catch (error) {
        await c.query("ROLLBACK TO SAVEPOINT one_event");
        problem = (error as any).code === "57014" ? "timeout" : "event_error";
        if (problem === "timeout") m.timeouts++;
        console.warn("[activity] isolated event", row.seq, problem, (error as any).code ?? "invalid");
        break;
      }
    }
    // Serialize only the short scheduling update with enqueues. An insert
    // racing the final empty check either remains visible or recreates the run.
    await c.query("SELECT run_id FROM activity_runs WHERE run_id=$1 FOR UPDATE", [run]);
    const remaining = (
      await c.query(
        "SELECT EXISTS(SELECT 1 FROM activity_queue WHERE run_id=$1 AND ordinal=$2) AS ready FROM activity_queue WHERE run_id=$1 LIMIT 1",
        [run, next],
      )
    ).rows[0];
    if (!remaining) await c.query("DELETE FROM activity_runs WHERE run_id=$1", [run]);
    else if (problem && !(remaining.ready && headWasMissing)) {
      await deferRun(c, run, problem);
      m.retries++;
    } else
      await c.query(
        "UPDATE activity_runs SET turn=clock_timestamp(),retry_at='-infinity',failures=0,problem=NULL WHERE run_id=$1",
        [run],
      );
    await c.query("COMMIT");
    if (count) {
      m.processed += count;
      m.last = new Date().toISOString();
      m.latencyMs = latency;
    }
    return count;
  } catch (error) {
    await c.query("ROLLBACK");
    m.retries++;
    if ((error as any).code === "57014") m.timeouts++;
    await deferRun(c, run, "transaction_error");
    console.warn("[activity] run deferred", (error as any).code ?? "transaction_error");
    return 0;
  } finally {
    c.release();
  }
}

export async function projectActivity(pool: Pool, options: ProjectionOptions = {}): Promise<number> {
  pool = backgroundPool(pool);
  const deadline = Date.now() + 250,
    limit = Math.max(1, Math.min(64, options.maxEvents ?? 64));
  const order = options.lane === "live" ? "latest DESC" : "turn,run_id";
  const runs = options.runId
    ? [{ run_id: options.runId }]
    : (await pool.query("SELECT run_id FROM activity_runs WHERE retry_at<=now() ORDER BY " + order + " LIMIT 32")).rows;
  let count = 0;
  for (const { run_id } of runs) {
    count += await drainRun(
      pool,
      run_id,
      Math.min(limit - count, options.runId || runs.length === 1 ? 64 : 8),
      deadline,
    );
    if (count >= limit || Date.now() >= deadline) break;
  }
  return count;
}

export function startActivityProjection(pool: Pool): () => Promise<void> {
  let stopped = false;
  const timers = new Set<NodeJS.Timeout>();
  const active = new Set<Promise<void>>();
  function loop(work: () => Promise<number>, idle: number) {
    let failures = 0;
    const tick = async () => {
      let delay = idle;
      try {
        if (await work()) delay = 10;
        failures = 0;
      } catch (error) {
        delay = Math.min(30000, 500 * 2 ** Math.min(6, failures++));
        console.error("[activity] projection deferred", error);
      }
      if (!stopped) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          launch();
        }, delay);
        timer.unref();
        timers.add(timer);
      }
    };
    function launch() {
      const p = tick();
      active.add(p);
      void p.finally(() => active.delete(p));
    }
    launch();
  }
  loop(() => projectActivity(pool, { lane: "live" }), 150);
  loop(() => projectActivity(pool, { lane: "history" }), 350);
  loop(() => reconcileActivity(pool), 2000);
  return async () => {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
    await Promise.all(active);
  };
}
