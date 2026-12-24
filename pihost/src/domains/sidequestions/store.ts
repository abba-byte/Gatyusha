/**
 * F02 旁路提问存储层。
 * 语义要点：
 * - SaveSideSnapshot 锁父行（会话/任务/意图存在且未删未归档）后条件 upsert（仅更新的 run/version）。
 * - StartSideRequest 事务内：锁父 → 读 generation FOR UPDATE → 同 (key,generation,client) 幂等
 *   （同题返回旧行，异题 409 文案）→ 运行中占用检查（ErrSideBusy）→ 插入 running 行。
 * - UpdateSideRequest 条件更新（仅 running、sequence 单调、generation 仍匹配）——迟到回调和
 *   删除/清空后不能复活。
 * - ClearSideHistory：generation+1、memory 重置、删请求。
 * - InterruptSideRequests：启动恢复 running → interrupted。
 */
import type { Pool, PoolClient } from "pg";
import { randomUUID } from "node:crypto";

export interface SideParent {
  conversationId?: number;
  taskId?: number;
  explorationId?: number;
  intentId?: number;
}
export interface SideModel {
  profile_id: number;
  name: string;
  format: string;
  model: string;
  identity: string;
  streaming: boolean;
  window_tokens: number;
}
/** 快照：主会话最近一次模型调用的完整上下文（Pi Context 的 JSON 投影 + 工具清单）。 */
export interface SideSnapshot {
  parent: SideParent;
  run_id: number;
  version: number;
  captured_at: string;
  model: SideModel;
  request: { systemPrompt?: string; messages: unknown[]; tools?: unknown[] };
}
export interface SideUsage {
  input_tokens: number; output_tokens: number; cache_read_tokens: number; cache_write_tokens: number;
}
export interface SideContextInfo {
  phase?: string;
  recent_exchanges: number;
  history_summarized: boolean;
  snapshot_summarized: boolean;
  estimated_input_tokens?: number;
  input_budget?: number;
  output_tokens?: number;
  overflow_retried?: boolean;
}
export interface SideMemory {
  history?: string;
  through?: number;
  snapshot_key?: string;
  snapshot_summary?: string;
  tail_start?: number;
}
export interface SideExchange {
  id: string;
  client_request_id: string;
  question: string;
  answer: string;
  status: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  error?: string;
  model: SideModel;
  snapshot_at: string;
  created_at: string;
  sequence: number;
  usage: SideUsage;
  ordinal: number;
  context: SideContextInfo;
  sessionKey: string;
  generation: number;
}

export const ERR_SIDE_BUSY = "当前会话已有旁路问题正在回答";
export const ERR_SIDE_PARENT_GONE = "旁路父会话已删除或归档";

export function parentKey(p: SideParent): string {
  if (p.conversationId) return `conv-${p.conversationId}`;
  if (p.intentId) return `task-${p.taskId}-exp-${p.explorationId}-worker-i${p.intentId}`;
  return `task-${p.taskId}-exp-${p.explorationId}-main`;
}

const COLS = "id,ordinal,session_key,generation,client_id,question,answer,status,error,model,snapshot_at,created_at,sequence,usage,context_info";
type Row = Record<string, unknown>;
function dto(r: Row): SideExchange {
  return {
    id: String(r.id),
    ordinal: Number(r.ordinal),
    sessionKey: String(r.session_key),
    generation: Number(r.generation),
    client_request_id: String(r.client_id),
    question: String(r.question),
    answer: String(r.answer),
    status: r.status as SideExchange["status"],
    ...(r.error ? { error: String(r.error) } : {}),
    model: r.model as SideModel,
    snapshot_at: r.snapshot_at instanceof Date ? r.snapshot_at.toISOString() : String(r.snapshot_at),
    created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
    sequence: Number(r.sequence),
    usage: {
      input_tokens: Number((r.usage as Row)?.input_tokens ?? 0),
      output_tokens: Number((r.usage as Row)?.output_tokens ?? 0),
      cache_read_tokens: Number((r.usage as Row)?.cache_read_tokens ?? 0),
      cache_write_tokens: Number((r.usage as Row)?.cache_write_tokens ?? 0),
    },
    context: (r.context_info ?? {}) as SideContextInfo,
  };
}
const client = async (pool: Pool, fn: () => Promise<unknown>) => { /* pg Pool 连接即事务边界由调用方 BEGIN/COMMIT */ };

/** 锁父行（FOR SHARE），覆盖软删除/归档/意图停止；不存在 → ERR_SIDE_PARENT_Gone。 */
type Querier = Pool | PoolClient;
async function lockParent(pool: Querier, p: SideParent): Promise<void> {
  if (p.conversationId) {
    const r = await pool.query("SELECT id FROM conversations WHERE id=$1 FOR SHARE", [p.conversationId]);
    if ((r.rowCount ?? 0) === 0) throw new Error(ERR_SIDE_PARENT_GONE);
    return;
  }
  const t = await pool.query("SELECT id FROM tasks WHERE id=$1 AND exploration_id=$2 AND deleted_at IS NULL AND archived_at IS NULL FOR SHARE", [p.taskId, p.explorationId]);
  if ((t.rowCount ?? 0) === 0) throw new Error(ERR_SIDE_PARENT_GONE);
  if (p.intentId) {
    const n = await pool.query("SELECT id FROM exploration_nodes WHERE id=$1 AND exploration_id=$2 AND kind='intent' AND state<>'stopped' FOR SHARE", [p.intentId, p.explorationId]);
    if ((n.rowCount ?? 0) === 0) throw new Error(ERR_SIDE_PARENT_GONE);
  }
}
const nullable = (v?: number) => (v ? v : null);
/** PostgreSQL jsonb rejects NUL (\u0000) and lone surrogates; drop them before
 * persisting instead of discarding the whole checkpoint snapshot. */
export const cleanJsonbText = (value: string) =>
  value.replace(/\u0000/g, "").replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
/** `toJSON` runs before a replacer and can inject its own escapes, so encode the
 * escaped text too: any remaining `\u0000` / lone-surrogate escape becomes `�`. */
const jsonSafe = (value: string) => cleanJsonbText(value).replace(/\\(?:u0000|u[dD][89a-fA-F][0-9a-fA-F]{2})/g, "\\ufffd");
export const stringifySnapshot = (s: SideSnapshot) =>
  jsonSafe(JSON.stringify(s, (_key, value) => (typeof value === "string" ? cleanJsonbText(value) : value)));

export class SideStore {
  constructor(readonly pool: Pool) {}

  async saveSnapshot(s: SideSnapshot): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await lockParent(c, s.parent);
      await c.query(
        `INSERT INTO side_question_sessions(session_key,conversation_id,task_id,exploration_id,intent_id,run_id,version,snapshot)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(session_key) DO UPDATE SET run_id=EXCLUDED.run_id,version=EXCLUDED.version,snapshot=EXCLUDED.snapshot
         WHERE (side_question_sessions.run_id,side_question_sessions.version)<(EXCLUDED.run_id,EXCLUDED.version)`,
        [parentKey(s.parent), nullable(s.parent.conversationId), nullable(s.parent.taskId), nullable(s.parent.explorationId), nullable(s.parent.intentId), s.run_id, s.version, stringifySnapshot(s)],
      );
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  }

  async snapshot(key: string): Promise<SideSnapshot | null> {
    const r = await this.pool.query("SELECT snapshot FROM side_question_sessions WHERE session_key=$1", [key]);
    return r.rows[0] ? (r.rows[0].snapshot as SideSnapshot) : null;
  }

  async existingRequest(key: string, clientId: string): Promise<SideExchange | null> {
    const r = await this.pool.query(
      `SELECT ${COLS} FROM side_question_requests WHERE session_key=$1 AND client_id=$2 AND generation=(SELECT generation FROM side_question_sessions WHERE session_key=$1)`,
      [key, clientId],
    );
    return r.rows[0] ? dto(r.rows[0]) : null;
  }

  async request(id: string): Promise<SideExchange | null> {
    const r = await this.pool.query(`SELECT ${COLS} FROM side_question_requests WHERE id=$1`, [id]);
    return r.rows[0] ? dto(r.rows[0]) : null;
  }

  async currentRequest(key: string): Promise<SideExchange | null> {
    const r = await this.pool.query(`SELECT ${COLS} FROM side_question_requests WHERE session_key=$1 AND status='running'`, [key]);
    return r.rows[0] ? dto(r.rows[0]) : null;
  }

  async history(key: string, before: number, limit: number): Promise<SideExchange[]> {
    const r = await this.pool.query(
      `SELECT ${COLS} FROM side_question_requests WHERE session_key=$1 AND ($2::bigint=0 OR ordinal<$2) ORDER BY ordinal DESC LIMIT $3`,
      [key, before, limit],
    );
    return r.rows.map(dto);
  }

  /** 事务：锁父 → generation FOR UPDATE → 幂等/占线检查 → 插入 running；返回 (行, 是否新建)。 */
  async startRequest(s: SideSnapshot, clientId: string, question: string): Promise<{ e: SideExchange; created: boolean }> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await lockParent(c, s.parent);
      const key = parentKey(s.parent);
      const g = await c.query("SELECT generation FROM side_question_sessions WHERE session_key=$1 FOR UPDATE", [key]);
      const generation = Number(g.rows[0].generation);
      const prior = await c.query(`SELECT ${COLS} FROM side_question_requests WHERE session_key=$1 AND generation=$2 AND client_id=$3`, [key, generation, clientId]);
      if (prior.rows[0]) {
        const e = dto(prior.rows[0]);
        if (e.question !== question) throw new Error("同一请求 ID 不能用于不同问题");
        await c.query("COMMIT");
        return { e, created: false };
      }
      const busy = await c.query("SELECT EXISTS(SELECT 1 FROM side_question_requests WHERE session_key=$1 AND status='running') AS b", [key]);
      if (busy.rows[0].b) throw new Error(ERR_SIDE_BUSY);
      const ins = await c.query(
        `INSERT INTO side_question_requests(id,session_key,generation,client_id,question,status,model,snapshot_at) VALUES ($1,$2,$3,$4,$5,'running',$6,$7) RETURNING ${COLS}`,
        [randomUUID(), key, generation, clientId, question, jsonSafe(JSON.stringify(s.model)), s.captured_at],
      );
      const e = dto(ins.rows[0]);
      await c.query("COMMIT");
      return { e, created: true };
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  }

  /** 条件更新：仅 running、sequence 严格递增、generation 匹配。 */
  async updateRequest(e: SideExchange): Promise<boolean> {
    const r = await this.pool.query(
      `UPDATE side_question_requests r SET answer=$2,status=$3,error=$4,sequence=$5,usage=$6,context_info=$7
       WHERE r.id=$1 AND r.status='running' AND r.sequence<$5
         AND EXISTS(SELECT 1 FROM side_question_sessions s WHERE s.session_key=r.session_key AND s.generation=r.generation)`,
      [e.id, jsonSafe(e.answer), e.status, jsonSafe(e.error ?? ""), e.sequence, jsonSafe(JSON.stringify(e.usage)), jsonSafe(JSON.stringify(e.context))],
    );
    return (r.rowCount ?? 0) === 1;
  }

  async clearHistory(key: string): Promise<void> {
    const c = await this.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("UPDATE side_question_sessions SET generation=generation+1,memory='{}' WHERE session_key=$1", [key]);
      await c.query("DELETE FROM side_question_requests WHERE session_key=$1", [key]);
      await c.query("COMMIT");
    } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
  }

  async memory(e: SideExchange): Promise<SideMemory> {
    const r = await this.pool.query(
      `SELECT s.memory FROM side_question_sessions s JOIN side_question_requests r ON r.session_key=s.session_key
       WHERE r.id=$1 AND r.generation=s.generation AND s.generation=$2 AND r.status='running'`,
      [e.id, e.generation],
    );
    return (r.rows[0]?.memory ?? {}) as SideMemory;
  }

  /** 未摘要成功交换的分页游标（在本次请求 ordinal 之前，升序 20 行/页）。 */
  async replayPage(e: SideExchange, after: number): Promise<SideExchange[]> {
    const r = await this.pool.query(
      `SELECT ${COLS} FROM side_question_requests WHERE session_key=$1 AND generation=$2
       AND status='completed' AND ordinal>$3 AND ordinal<$4 ORDER BY ordinal LIMIT 20`,
      [e.sessionKey, e.generation, after, e.ordinal],
    );
    return r.rows.map(dto);
  }

  async saveMemory(e: SideExchange, memory: SideMemory): Promise<void> {
    const r = await this.pool.query(
      `UPDATE side_question_sessions s SET memory=$3 WHERE s.session_key=$1 AND s.generation=$2
       AND EXISTS(SELECT 1 FROM side_question_requests r WHERE r.id=$4 AND r.session_key=s.session_key AND r.generation=s.generation AND r.status='running')`,
      [e.sessionKey, e.generation, jsonSafe(JSON.stringify(memory)), e.id],
    );
    if ((r.rowCount ?? 0) === 0) throw new Error(ERR_SIDE_PARENT_GONE);
  }

  async interruptRunning(): Promise<void> {
    await this.pool.query("UPDATE side_question_requests SET status='interrupted',error='服务重启，回答已中断',sequence=sequence+1 WHERE status='running'");
  }
}
