import {teamInbox} from '../studio/messages.ts';
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { registerTool, type ToolContext, type ToolSchema } from "../tools/gate.ts";
import {
  specialistRoles,
  isSpecialist,
  strategicSettings,
  strategicDefaults,
  strategicWrapupGraceMs,
  strategicRevision,
  type SpecialistRole,
} from "./settings.ts";
import { specialistAdmission } from "./admission.ts";
import { ExplorationValues } from "./scoring.ts";
import { STRATEGY_PROMPTS } from "./prompts.ts";
type Row = Record<string, any>;
export interface StrategyRound {
  role: SpecialistRole;
  token: string;
  revision: string;
  seconds: number;
}
export const STRATEGY_TOOLS = [
  "strategy_context",
  "record_strategy_review",
  "save_logic_scenario",
  "add_intent",
  "search_experience",
];
const text = (v: unknown, max = 4000) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const refs = (v: unknown) =>
  Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))].slice(0, 20) : [];
const object = (properties: Row, required: string[] = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const str = { type: "string", maxLength: 4000 },
  arr = { type: "array", maxItems: 20, items: str },
  ids = { type: "array", maxItems: 20, items: { type: "integer", minimum: 1 } };
export class StrategicPlanning {
  readonly values: ExplorationValues;
  constructor(readonly pool: Pool) {
    this.values = new ExplorationValues(pool);
    this.register();
  }
  async seed() {
    await this.pool.query("INSERT INTO strategic_settings(id,config) VALUES(true,$1) ON CONFLICT DO NOTHING", [
      JSON.stringify(strategicDefaults),
    ]);
    for (const role of specialistRoles) {
      await this.pool.query(
        "INSERT INTO agent_prompts(agent_key,version,prompt,note,updated_by) SELECT $1,1,$2,'专项规划默认提示词','system' WHERE NOT EXISTS(SELECT 1 FROM agent_prompts WHERE agent_key=$1)",
        [role, STRATEGY_PROMPTS[role]],
      );
      await this.pool.query(
        "UPDATE agents SET current_prompt_id=(SELECT id FROM agent_prompts WHERE agent_key=$1 ORDER BY version DESC LIMIT 1) WHERE key=$1 AND current_prompt_id IS NULL",
        [role],
      );
    }
    for (const spec of this.specs())
      await this.pool.query(
        "INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,$3,$4,true,'builtin') ON CONFLICT(key) DO NOTHING",
        [
          spec.key,
          spec.description,
          JSON.stringify(spec.schema),
          JSON.stringify(spec.key === "save_logic_scenario" ? ["business_logic"] : specialistRoles),
        ],
      );
  }
  async initialize(taskId: number) {
    if (!(await strategicSettings(this.pool)).enabled) return;
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const t = (
        await db.query(
          "SELECT 1 FROM tasks WHERE id=$1 AND status='running' AND NOT paused AND NOT queued AND kind<>'modeling' AND deleted_at IS NULL FOR NO KEY UPDATE",
          [taskId],
        )
      ).rows[0];
      if (t) {
        await db.query("INSERT INTO task_strategy_state(task_id) VALUES($1) ON CONFLICT DO NOTHING", [taskId]);
        for (const role of specialistRoles)
          await db.query("INSERT INTO task_planning_roles(task_id,role) VALUES($1,$2) ON CONFLICT DO NOTHING", [
            taskId,
            role,
          ]);
      }
      await db.query("COMMIT");
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  async recover() {
    await this.pool.query(
      "UPDATE task_planning_roles SET state='waiting',token=NULL,lease_until=NULL WHERE state='running'",
    );
    await this.pool.query(
      "UPDATE strategy_dispatch d SET charged_seconds=charged_seconds+GREATEST(0,EXTRACT(EPOCH FROM(LEAST(now(),COALESCE(n.heartbeat_at,d.claimed_at))-d.claimed_at))),finished_at=now() FROM exploration_nodes n WHERE n.id=d.node_id AND d.finished_at IS NULL",
    );
  }
  async reserve(taskId: number, role: SpecialistRole): Promise<StrategyRound | null> {
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      const task = (await db.query("SELECT * FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [taskId])).rows[0];
      const cfg = await strategicSettings(db);
      if (
        !cfg.enabled ||
        !task ||
        task.status !== "running" ||
        task.paused ||
        task.queued ||
        task.deleted_at ||
        (task.deadline_at &&
          new Date(task.deadline_at).getTime() - Date.now() < Math.max(15000, cfg.round_seconds * 1000 + strategicWrapupGraceMs + 15000))
      ) {
        await db.query("ROLLBACK");
        return null;
      }
      const row = (
        await db.query(
          "SELECT p.*,a.enabled agent_enabled,s.enabled FROM task_planning_roles p JOIN agents a ON a.key=p.role JOIN task_strategy_state s ON s.task_id=p.task_id WHERE p.task_id=$1 AND p.role=$2 FOR UPDATE OF p",
          [taskId, role],
        )
      ).rows[0];
      if (
        !row?.enabled ||
        !row.agent_enabled ||
        row.rounds >= cfg.max_rounds ||
        (row.state === "running" && new Date(row.lease_until).getTime() > Date.now())
      ) {
        await db.query("ROLLBACK");
        return null;
      }
      const goals = (
        await db.query(
          "SELECT count(*)::int n,count(*) FILTER(WHERE state<>'met')::int open FROM exploration_nodes WHERE task_id=$1 AND kind='goal'",
          [taskId],
        )
      ).rows[0];
      if (task.execution_mode !== "continuous" && goals.n > 0 && !goals.open) {
        await db.query("ROLLBACK");
        return null;
      }
      const revision = await strategicRevision(db, taskId, role);
      const pending = (
        await db.query(
          "SELECT count(*)::int n FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND payload->>'authored_by'=$2 AND state IN('open','running','paused')",
          [taskId, role],
        )
      ).rows[0].n;
      const busy = !!(
        await db.query(
          "SELECT 1 FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state IN('open','running') LIMIT 1",
          [taskId],
        )
      ).rowCount;
      if (
        row.revision === revision ||
        pending >= cfg.pending_per_role ||
        (busy && new Date(row.next_at).getTime() > Date.now() && !(await db.query('SELECT 1 FROM team_messages WHERE task_id=$1 AND recipient=$2 AND id>$3',[taskId,role,row.message_cursor])).rowCount)
      ) {
        await db.query("ROLLBACK");
        return null;
      }
      const token = randomUUID();
      await db.query(
        "UPDATE task_planning_roles SET state='running',token=$3,lease_until=now()+make_interval(secs=>$4),rounds=rounds+1,message_cursor=(SELECT COALESCE(max(id),0) FROM team_messages WHERE task_id=$1 AND recipient=$2),last_error='',updated_at=now() WHERE task_id=$1 AND role=$2",
        [taskId, role, token, cfg.round_seconds + Math.ceil(strategicWrapupGraceMs / 1000) + 30],
      );
      await db.query("COMMIT");
      return { role, token, revision, seconds: cfg.round_seconds };
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  async finish(taskId: number, round: StrategyRound, error = "", cancelled = false) {
    const cfg = await strategicSettings(this.pool);
    if (
      !error &&
      !cancelled &&
      !(
        await this.pool.query(
          "SELECT 1 FROM strategy_reviews WHERE task_id=$1 AND role=$2 AND round_token=$3 AND phase='final'",
          [taskId, round.role, round.token],
        )
      ).rowCount
    )
      error = "本轮未提交完整复盘，等待新证据后再研判";
    await this.pool.query(
      "UPDATE task_planning_roles SET state=$4,revision=CASE WHEN $5 THEN revision ELSE $6 END,token=NULL,lease_until=NULL,last_error=$7,next_at=now()+make_interval(secs=>$8),updated_at=now() WHERE task_id=$1 AND role=$2 AND token=$3",
      [
        taskId,
        round.role,
        round.token,
        cancelled ? "waiting" : error ? "degraded" : "reviewed",
        cancelled,
        round.revision,
        error.slice(0, 600),
        cfg.cooldown_seconds,
      ],
    );
    if (error && !cancelled)
      await this.pool.query(
        "INSERT INTO activity(exploration_id,worker,kind,summary,detail) SELECT exploration_id,$2,'text','专项研判暂缓，现有检查继续。',$3 FROM tasks WHERE id=$1",
        [taskId, round.role, error],
      );
  }
  private async owned<T>(ctx: ToolContext, fn: (db: PoolClient) => Promise<T>) {
    if (!ctx.taskId || !isSpecialist(ctx.agentKey)) throw Error("需要专项规划上下文");
    const db = await this.pool.connect();
    try {
      await db.query("BEGIN");
      await db.query("SELECT 1 FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [ctx.taskId]);
      await specialistAdmission(db, ctx.taskId, ctx.agentKey, ctx.planningToken);
      const result = await fn(db);
      await db.query("COMMIT");
      return result;
    } catch (e) {
      await db.query("ROLLBACK");
      throw e;
    } finally {
      db.release();
    }
  }
  private async evidence(db: PoolClient, taskId: number, value: unknown, observed = false) {
    const evidence = refs(value);
    if (evidence.length) {
      const rows = (
        await db.query(
          "SELECT id,kind,state,assessment_state,delete_reason,COALESCE(payload->>'confidence','') AS confidence FROM exploration_nodes WHERE task_id=$1 AND id=ANY($2::bigint[])",
          [taskId, evidence],
        )
      ).rows;
      const byId = new Map(rows.map((row: Row) => [Number(row.id), row]));
      const reasons = evidence.flatMap((id) => {
        const row = byId.get(id);
        if (!row) return [`#${id} 不存在或不属于当前任务`];
        if (row.delete_reason) return [`#${id} 已删除/失效`];
        if (row.assessment_state !== "active") return [`#${id} assessment_state=${row.assessment_state}（需为 active）`];
        if (!["fact", "finding"].includes(row.kind)) return [`#${id} 是 ${row.kind} 节点（只允许 fact/finding）`];
        if (observed && (row.kind !== "fact" || row.state !== "confirmed" || row.confidence !== "observed"))
          return [
            `#${id} 不是 confirmed 的 observed 事实（kind=${row.kind},state=${row.state},confidence=${row.confidence || "空"}）`,
          ];
        return [];
      });
      if (reasons.length) {
        const available = (
          await db.query(
            "SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind IN('fact','finding') AND assessment_state='active' AND delete_reason IS NULL" +
              (observed ? " AND kind='fact' AND state='confirmed' AND payload->>'confidence'='observed'" : "") +
              " ORDER BY id DESC LIMIT 10",
            [taskId],
          )
        ).rows.map((row: Row) => Number(row.id));
        throw Error(
          `证据引用无效：${reasons.join("；")}。` +
            (observed
              ? "此处证据必须是本任务 assessment_state=active 且 state=confirmed、payload.confidence=observed 的事实 id（不能填 finding、goal、hint、意图或推断事实）。"
              : "此处证据必须是本任务 assessment_state=active 的有效 fact/finding id（不能填 goal、hint、意图或已失效记录）。") +
            `可引用 id：${available.length ? available.join("、") : "暂无（当前任务还没有符合条件的记录）"}`,
        );
      }
    }
    return evidence;
  }
  async context(ctx: ToolContext, compareMain = false) {
    return this.owned(ctx, async (db) => {
      const id = ctx.taskId!;
      if (
        ctx.agentKey === "counter_planner" &&
        compareMain &&
        !(
          await db.query(
            "SELECT 1 FROM strategy_reviews WHERE task_id=$1 AND role=$2 AND round_token=$3 AND phase='independent'",
            [id, ctx.agentKey, ctx.planningToken],
          )
        ).rowCount
      )
        throw Error("先提交独立假设，再对照主方向");
      const [task, facts, models, scenarios, scores, prior] = await Promise.all([
        db.query("SELECT id,goal,description,deadline_at,execution_mode FROM tasks WHERE id=$1", [id]),
        db.query(
          "SELECT id,kind,left(title,500) title,jsonb_build_object('summary',left(payload->>'summary',500),'text',left(payload->>'text',500),'detail',left(payload->>'detail',1200),'evidence',left(payload->>'evidence',1200),'confidence',payload->'confidence','severity',payload->'severity','truncated',length(payload::text)>3000) payload,state,assessment_state FROM exploration_nodes WHERE task_id=$1 AND kind IN('fact','finding','goal','hint') ORDER BY id DESC LIMIT 60",
          [id],
        ),
        db.query(
          "SELECT l.system_id,l.version_id,mt.status model_state,left(COALESCE(v.document,r.document)::text,9000) draft_document,left(COALESCE(v.entities,r.entities)::text,9000) draft_entities FROM task_business_models l LEFT JOIN business_model_runs r ON r.task_id=l.modeling_task_id LEFT JOIN tasks mt ON mt.id=l.modeling_task_id LEFT JOIN business_model_versions v ON v.id=l.version_id WHERE l.task_id=$1 ORDER BY l.system_id LIMIT 4",
          [id],
        ),
        db.query("SELECT * FROM business_logic_scenarios WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 20", [id]),
        db.query(
          "SELECT node_id,score,delta,details FROM exploration_scores WHERE task_id=$1 ORDER BY score DESC LIMIT 40",
          [id],
        ),
        db.query(
          "SELECT role,phase,body,created_at FROM strategy_reviews WHERE task_id=$1 AND role=$2 ORDER BY id DESC LIMIT 4",
          [id, ctx.agentKey],
        ),
      ]);
      const own = (
        await db.query(
          "SELECT id,title,state,payload FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND payload->>'authored_by'=$2 ORDER BY id DESC LIMIT 40",
          [id, ctx.agentKey],
        )
      ).rows;
      const primary =
        ctx.agentKey === "business_logic" || compareMain
          ? (
              await db.query(
                "SELECT id,title,state,payload FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND COALESCE(payload->>'authored_by','planner') NOT IN('business_logic','counter_planner') ORDER BY id DESC LIMIT 60",
                [id],
              )
            ).rows
          : undefined;
      return {
        task: task.rows[0],
        team_messages:await teamInbox(this.pool,id,ctx.agentKey),
        facts: facts.rows,
        business_models: models.rows.map((r) => ({ ...r, source: "task_linked_model", draft: !r.version_id })),
        scenarios: scenarios.rows,
        exploration_values: scores.rows,
        previous_reviews: prior.rows,
        own_intents: own,
        ...(primary ? { primary_directions: primary } : {}),
        limits: await strategicSettings(db),
        instruction: "模型草稿和探索价值分均不代表漏洞证实；事实须核对证据。",
      };
    });
  }
  async review(ctx: ToolContext, p: Row) {
    return this.owned(ctx, async (db) => {
      const phase = p.phase === "independent" ? "independent" : "final";
      if (!text(p.summary)) throw Error("需要简短研判结论");
      if (
        ctx.agentKey === "counter_planner" &&
        phase === "final" &&
        !(
          await db.query(
            "SELECT 1 FROM strategy_reviews WHERE task_id=$1 AND role=$2 AND round_token=$3 AND phase='independent'",
            [ctx.taskId, ctx.agentKey, ctx.planningToken],
          )
        ).rowCount
      )
        throw Error("缺少本轮独立假设");
      const body = {
        summary: text(p.summary, 1200),
        hypotheses: (Array.isArray(p.hypotheses) ? p.hypotheses : []).slice(0, 12).map((v: unknown) => text(v, 600)),
        refutation_signals: (Array.isArray(p.refutation_signals) ? p.refutation_signals : [])
          .slice(0, 12)
          .map((v: unknown) => text(v, 600)),
        revisit_conditions: (Array.isArray(p.revisit_conditions) ? p.revisit_conditions : [])
          .slice(0, 12)
          .map((v: unknown) => text(v, 600)),
        basis_ids: await this.evidence(db, ctx.taskId!, p.basis_ids),
      };
      await db.query("INSERT INTO strategy_reviews(task_id,role,round_token,phase,body) VALUES($1,$2,$3,$4,$5)", [
        ctx.taskId,
        ctx.agentKey,
        ctx.planningToken,
        phase,
        JSON.stringify(body),
      ]);
      await db.query("UPDATE task_planning_roles SET review=$3,updated_at=now() WHERE task_id=$1 AND role=$2", [
        ctx.taskId,
        ctx.agentKey,
        JSON.stringify(body),
      ]);
      await db.query(
        "INSERT INTO activity(exploration_id,worker,kind,summary,detail) SELECT exploration_id,$2,'text',$3,$4 FROM tasks WHERE id=$1",
        [ctx.taskId, ctx.agentKey, "研判：" + body.summary, JSON.stringify(body)],
      );
      return { saved: true, phase, ...body };
    });
  }
  async scenario(ctx: ToolContext, p: Row) {
    return this.owned(ctx, async (db) => {
      if (ctx.agentKey !== "business_logic") throw Error("仅业务逻辑研究员可维护场景");
      if (
        !(
          await db.query("SELECT 1 FROM task_business_models WHERE task_id=$1 AND system_id=$2", [
            ctx.taskId,
            p.system_id,
          ])
        ).rowCount
      )
        throw Error("业务系统未关联当前任务");
      for (const key of ["scenario_key", "title", "hypothesis", "invariant"])
        if (!text(p[key], 500)) throw Error("缺少场景字段 " + key);
      if (!Array.isArray(p.steps) || !p.steps.length || !Array.isArray(p.actors) || !p.actors.length)
        throw Error("需要业务角色与验证步骤");
      const state = ["hypothesis", "needs_evidence", "supported", "refuted"].includes(p.state) ? p.state : "hypothesis";
      const evidence = await this.evidence(db, ctx.taskId!, p.basis_fact_ids, true);
      if (["supported", "refuted"].includes(state) && !evidence.length)
        throw Error("判断支持或否定场景须引用 observed 事实");
      return (
        await db.query(
          `INSERT INTO business_logic_scenarios(task_id,system_id,scenario_key,title,hypothesis,invariant,actors,steps,preconditions,basis_fact_ids,state,review) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT(task_id,system_id,scenario_key) DO UPDATE SET title=EXCLUDED.title,hypothesis=EXCLUDED.hypothesis,invariant=EXCLUDED.invariant,actors=EXCLUDED.actors,steps=EXCLUDED.steps,preconditions=EXCLUDED.preconditions,basis_fact_ids=EXCLUDED.basis_fact_ids,state=EXCLUDED.state,review=EXCLUDED.review,updated_at=now() RETURNING *`,
          [
            ctx.taskId,
            p.system_id,
            text(p.scenario_key, 120),
            text(p.title, 500),
            text(p.hypothesis),
            text(p.invariant),
            JSON.stringify(p.actors.slice(0, 12).map((v: unknown) => text(v, 500))),
            JSON.stringify(p.steps.slice(0, 20).map((v: unknown) => text(v, 1200))),
            JSON.stringify(
              (Array.isArray(p.preconditions) ? p.preconditions : []).slice(0, 20).map((v: unknown) => text(v, 500)),
            ),
            evidence,
            state,
            text(p.review),
          ],
        )
      ).rows[0];
    });
  }
  async state(taskId: number) {
    const [roles, reviews, scenarios] = await Promise.all([
      this.pool.query(
        "SELECT role,state,rounds,next_at,last_error,review,updated_at FROM task_planning_roles WHERE task_id=$1 ORDER BY role",
        [taskId],
      ),
      this.pool.query(
        "SELECT id,role,phase,body,created_at FROM strategy_reviews WHERE task_id=$1 ORDER BY id DESC LIMIT 30",
        [taskId],
      ),
      this.pool.query("SELECT * FROM business_logic_scenarios WHERE task_id=$1 ORDER BY updated_at DESC LIMIT 50", [
        taskId,
      ]),
    ]);
    return {
      roles: roles.rows,
      reviews: reviews.rows,
      scenarios: scenarios.rows,
      settings: await strategicSettings(this.pool),
    };
  }
  private specs(): ToolSchema[] {
    return [
      {
        key: "strategy_context",
        description: "读取当前任务证据与关联业务模型；反向规划须先独立研判才能对照主方向。",
        schema: object({ compare_main: { type: "boolean" } }),
        params: {},
        required: [],
        execute: (p, c) => this.context(c, p.compare_main === true),
      },
      {
        key: "record_strategy_review",
        description: "提交面向团队的证据研判与回访条件，不含隐含思维链。",
        schema: object(
          {
            phase: { type: "string", enum: ["independent", "final"] },
            summary: str,
            hypotheses: arr,
            refutation_signals: arr,
            revisit_conditions: arr,
            basis_ids: ids,
          },
          ["phase", "summary"],
        ),
        params: {},
        required: [],
        execute: (p, c) => this.review(c, p),
      },
      {
        key: "save_logic_scenario",
        description: "保存长链路业务假设与阶段计划，不代表漏洞确认。每次只保存一个场景，字段精炼（steps 建议不超过 8 步）避免输出截断；basis_fact_ids 仅填当前任务有效的 observed 事实 id，可省略。",
        schema: object(
          {
            system_id: { type: "integer", minimum: 1 },
            scenario_key: str,
            title: str,
            hypothesis: str,
            invariant: str,
            actors: arr,
            steps: arr,
            preconditions: arr,
            basis_fact_ids: ids,
            state: { type: "string", enum: ["hypothesis", "needs_evidence", "supported", "refuted"] },
            review: str,
          },
          ["system_id", "scenario_key", "title", "hypothesis", "invariant", "actors", "steps"],
        ),
        params: {},
        required: [],
        execute: (p, c) => this.scenario(c, p),
      },
    ];
  }
  private register() {
    for (const tool of this.specs()) registerTool(tool);
  }
}
