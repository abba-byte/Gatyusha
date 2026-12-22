import type { Pool, PoolClient } from "pg";
import { registerTool, type ToolContext } from "../tools/gate.ts";
import {
  claimKey,
  claimLabel,
  normalizeAtom,
  normalizeScope,
  ruleById,
} from "./model.ts";
import { ProofError, instantiateRule, strictClaimList, type QuorumPolicy } from "./engine.ts";
import {
  certifyGoal,
  factReceiptDigest,
  insertChallenge,
  openObligation,
  producerSource,
  reasoningSummary,
  recomputeTx,
  upsertObservedClaim,
  withReasoningTx,
} from "./store.ts";

export const REASONING_TOOLS = [
  "submit_claim",
  "derive_claim",
  "challenge_claim",
  "resolve_challenge",
  "proof_status",
  "open_proof_obligation",
  "certify_convergence",
] as const;

/** Planner round tools: inspect status, register obligations, certify, handle dissent. */
export const REASONING_PLANNER_TOOLS: readonly string[] = [
  "proof_status",
  "open_proof_obligation",
  "certify_convergence",
  "resolve_challenge",
];

type DB = Pick<Pool, "query">;
type Row = Record<string, any>;

const text = (value: unknown, max = 2000): string =>
  typeof value === "string" ? value.normalize("NFKC").trim().slice(0, max) : "";

function goalKeyFrom(p: Record<string, unknown>): { goalKey: string; scope: string } {
  const direct = text(p.goal_key, 128);
  if (direct) return { goalKey: direct, scope: normalizeScope(p.context_key) };
  const normalized = normalizeAtom(p.predicate, p.args, p.context_key);
  return { goalKey: claimKey(normalized.atom, normalized.scope), scope: normalized.scope };
}

export class ReasoningOrchestration {
  constructor(
    readonly pool: Pool,
    private notify: (taskId: number) => void = () => {},
  ) {}

  private async event(c: DB, taskId: number, type: string, payload: unknown): Promise<void> {
    await c.query(
      "INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,$2,$3)",
      [String(taskId), type, JSON.stringify(payload)],
    );
  }

  private async transact<T>(
    ctx: ToolContext,
    write: (c: PoolClient, task: Row) => Promise<T>,
  ): Promise<T> {
    if (!ctx.taskId) throw new Error("需要当前任务上下文");
    const taskId = ctx.taskId;
    const result = await withReasoningTx(this.pool, taskId, async (c) => {
      const task = (
        await c.query("SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL FOR NO KEY UPDATE", [taskId])
      ).rows[0];
      if (!task || task.status !== "running" || task.paused || task.queued) throw new Error("任务已暂停或结束");
      return write(c, task);
    });
    this.notify(taskId);
    return result;
  }

  private async requireWorkerIntent(c: DB, ctx: ToolContext): Promise<void> {
    if (
      !ctx.intentId ||
      !(
        await c.query(
          "SELECT 1 FROM exploration_nodes WHERE id=$1 AND task_id=$2 AND kind='intent' AND state='running' AND assessment_state='active'",
          [ctx.intentId, ctx.taskId],
        )
      ).rowCount
    )
      throw new Error("需要当前任务运行中的独立意图");
  }

  private async observedFact(c: DB, taskId: number, factId: number, intentId?: number): Promise<Row> {
    const row = (
      await c.query(
        `SELECT n.* FROM exploration_nodes n
         WHERE n.id=$1 AND n.task_id=$2 AND n.kind='fact' AND n.state='confirmed' AND n.assessment_state='active'
           AND n.payload->>'confidence'='observed'
           AND (COALESCE(n.payload->>'evidence','')<>'' OR COALESCE(n.payload->>'detail','')<>'')`,
        [factId, taskId],
      )
    ).rows[0];
    if (!row) throw new Error("证据必须是本任务仍有效的 observed 事实");
    if (
      intentId &&
      !(
        await c.query("SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='yields'", [intentId, factId])
      ).rowCount
    )
      throw new Error("证据必须由当前意图实际取得（intent→yields→fact）");
    return row;
  }

  async submitClaim(ctx: ToolContext, p: Record<string, unknown>) {
    return this.transact(ctx, async (c, t) => {
      const taskId = Number(t.id);
      await this.requireWorkerIntent(c, ctx);
      const fact = await this.observedFact(c, taskId, Number(p.fact_id), ctx.intentId);
      const normalized = normalizeAtom(p.predicate, p.args, p.context_key);
      const digest = factReceiptDigest(fact);
      const key = await upsertObservedClaim(c, {
        taskId,
        atom: normalized.atom,
        scope: normalized.scope,
        factId: Number(fact.id),
        receiptHash: digest,
        intentId: ctx.intentId ?? null,
        source: await producerSource(c, taskId, fact, ctx.intentId ?? null),
      });
      const { state } = await recomputeTx(c, taskId);
      const claim = state.claims.get(key)!;
      await this.event(c, taskId, "reasoning_claim_submitted", {
        claim_key: key,
        predicate: normalized.atom.predicate,
        fact_id: Number(fact.id),
        intent_id: ctx.intentId,
        status: claim.status,
      });
      const accepter = [...state.claims.values()].filter((x) => x.origin === "derived" && x.status === "accepted");
      return {
        saved: true,
        claim_key: key,
        label: claimLabel(normalized.atom, normalized.scope),
        status: claim.status,
        accepted: claim.status === "accepted",
        fact_id: Number(fact.id),
        derived: accepter.map((x) => ({ claim_key: x.key, label: claimLabel(x.atom, x.scope) })),
        note: "宿主已按固定规则重算闭包与 grounded 论证；只有 accepted 主张可作为后续推导前提与证明节点。",
      };
    });
  }

  async deriveClaim(ctx: ToolContext, p: Record<string, unknown>) {
    return this.transact(ctx, async (c, t) => {
      const taskId = Number(t.id);
      await this.requireWorkerIntent(c, ctx);
      const rule = ruleById(text(p.rule_id, 80));
      if (!rule) throw new Error("未知规则编号；只能实例化宿主规则目录中的规则");
      const premiseKeys = Array.isArray(p.premise_keys) ? [...new Set(p.premise_keys.map(String))] : [];
      if (!premiseKeys.length) throw new Error("需要按规则前提顺序提供 premise_keys");
      const scopeFilter = text(p.context_key) ? normalizeScope(p.context_key) : null;
      const { state } = await recomputeTx(c, taskId);
      // Default-negation rules are evaluated against the strict closure only,
      // mirroring the host closure phases.
      const claimsForRule = rule.absent?.length ? strictClaimList(state) : [...state.claims.values()];
      const instances = instantiateRule(rule, claimsForRule);
      const wanted = [...premiseKeys].sort();
      const match = instances.find(
        (inst) =>
          (scopeFilter === null || inst.scope === scopeFilter) &&
          inst.premiseKeys.length === premiseKeys.length &&
          [...inst.premiseKeys].sort().every((key, index) => key === wanted[index]),
      );
      if (!match)
        throw new Error("规则与给定前提不能构成有效实例：请核对规则编号、前提主张 key 是否当前有效且作用域一致");
      const conclusionKey = claimKey(match.conclusion, match.scope);
      const claim = state.claims.get(conclusionKey);
      if (!claim) throw new ProofError("unknown_claim", "宿主闭包未产生该结论");
      await this.event(c, taskId, "reasoning_derivation_checked", {
        rule_id: rule.id,
        rule_version: rule.version,
        premise_keys: match.premiseKeys,
        claim_key: conclusionKey,
        status: claim.status,
        intent_id: ctx.intentId,
      });
      return {
        rule_id: rule.id,
        rule_version: rule.version,
        premise_keys: match.premiseKeys,
        claim_key: conclusionKey,
        conclusion: claimLabel(match.conclusion, match.scope),
        status: claim.status,
        accepted: claim.status === "accepted",
        note: "推导由宿主规则引擎计算，参数只用于核对实例；未通过 grounded 论证的结论不得作为前提。",
      };
    });
  }

  async challengeClaim(ctx: ToolContext, p: Record<string, unknown>) {
    return this.transact(ctx, async (c, t) => {
      const taskId = Number(t.id);
      await this.requireWorkerIntent(c, ctx);
      const claimKeyValue = text(p.claim_key, 128);
      const reason = text(p.reason);
      if (!claimKeyValue) throw new Error("需要 claim_key");
      if (reason.length < 10) throw new Error("异议需要不少于 10 个字符的具体理由");
      const evidence = await this.observedFact(c, taskId, Number(p.evidence_id), ctx.intentId);
      const { state } = await recomputeTx(c, taskId);
      const claim = state.claims.get(claimKeyValue);
      if (!claim) throw new Error("只能质疑当前推理状态中的主张；请先 proof_status 核对该 key");
      const inserted = await insertChallenge(c, {
        taskId,
        claimKey: claimKeyValue,
        reason,
        evidenceFactId: Number(evidence.id),
      });
      let intentId = inserted.intentId;
      if (!inserted.reused) {
        const label = claimLabel(claim.atom, claim.scope);
        const summary = `证伪主张 #${inserted.id}：${label}。理由：${reason}。请独立设计最小对照并实际执行，取得新 observed 事实后 resolve_challenge；若确认授权/公开等反证覆盖则登记反证主张，或说明异议不成立并 dismiss。`;
        const payload = {
          summary,
          scheduling_class: "calibration",
          challenge_id: inserted.id,
          claim_key: claimKeyValue,
          reason,
          test_key: "reasoning-challenge-" + inserted.id,
        };
        const node = (
          await c.query(
            `INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,origin,priority,title,payload)
             SELECT t.id,t.exploration_id,'intent','open','adaptive',9,$2,$3::jsonb FROM tasks t WHERE t.id=$1 RETURNING id`,
            [taskId, summary.slice(0, 240), JSON.stringify(payload)],
          )
        ).rows[0];
        if (!node) throw new Error("任务不存在或已删除，无法创建证伪意图");
        intentId = Number(node.id);
        await c.query(
          "INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) VALUES($1,$2,'derived_from',$3) ON CONFLICT DO NOTHING",
          [t.exploration_id, Number(evidence.id), intentId],
        );
        await c.query("UPDATE reasoning_challenges SET intent_id=$2 WHERE id=$1", [inserted.id, intentId]);
        await this.event(c, taskId, "reasoning_challenge_opened", {
          challenge_id: inserted.id,
          claim_key: claimKeyValue,
          reason,
          evidence_id: Number(evidence.id),
          intent_id: intentId,
        });
      }
      return {
        challenge_id: inserted.id,
        intent_id: intentId,
        reused: inserted.reused,
        note: "异议已登记；存在未决异议时宿主拒绝颁发收敛证书，先由独立证伪意图处理。",
      };
    });
  }

  async resolveChallenge(ctx: ToolContext, p: Record<string, unknown>) {
    return this.transact(ctx, async (c, t) => {
      const taskId = Number(t.id);
      await this.requireWorkerIntent(c, ctx);
      const outcome = text(p.outcome, 20);
      if (!["resolved", "dismissed"].includes(outcome)) throw new Error("outcome 必须为 resolved 或 dismissed");
      const reason = text(p.reason);
      if (reason.length < 5) throw new Error("需要说明处置理由");
      const evidence = await this.observedFact(c, taskId, Number(p.evidence_id), ctx.intentId);
      const row = (
        await c.query("SELECT * FROM reasoning_challenges WHERE id=$1 AND task_id=$2 AND state='open' FOR UPDATE", [
          Number(p.challenge_id),
          taskId,
        ])
      ).rows[0];
      if (!row) throw new Error("异议不存在、已处理或不属于当前任务");
      await c.query("UPDATE reasoning_challenges SET state=$2,resolved_at=now() WHERE id=$1", [row.id, outcome]);
      await this.event(c, taskId, "reasoning_challenge_closed", {
        challenge_id: Number(row.id),
        claim_key: String(row.claim_key),
        outcome,
        reason,
        evidence_id: Number(evidence.id),
        intent_id: ctx.intentId,
      });
      await recomputeTx(c, taskId);
      return { resolved: true, challenge_id: Number(row.id), outcome };
    });
  }

  async proofStatus(ctx: ToolContext) {
    if (!ctx.taskId) throw new Error("需要当前任务上下文");
    const taskId = ctx.taskId;
    const summary = await withReasoningTx(this.pool, taskId, async (c) => {
      await recomputeTx(c, taskId);
      return reasoningSummary(c, taskId);
    });
    const open = summary.obligations.filter((o) => o.state === "open").length;
    return {
      ...summary,
      converged: open === 0 && summary.open_challenges.length === 0,
      next_actions: [
        ...(open ? ["用 certify_convergence 为目标颁发证书，或先补齐证据与推导"] : []),
        ...(summary.open_challenges.length ? ["通过证伪意图处理未决异议后用 resolve_challenge 登记"] : []),
      ],
      proof_note: "认证只依据 observed 事实叶子（绑定事实快照摘要）与宿主规则重放；LLM 叙述不进入证明。",
    };
  }

  async openObligationTool(ctx: ToolContext, p: Record<string, unknown>) {
    return this.transact(ctx, async (c, t) => {
      const taskId = Number(t.id);
      const { goalKey, scope } = goalKeyFrom(p);
      const reason = text(p.reason);
      const policy: Partial<QuorumPolicy> = {
        ...(p.quorum !== undefined ? { k: Number(p.quorum) } : {}),
        ...(p.min_models !== undefined ? { minModels: Number(p.min_models) } : {}),
        ...(p.min_lineages !== undefined ? { minLineages: Number(p.min_lineages) } : {}),
      };
      const row = await openObligation(c, taskId, goalKey, scope, reason, policy);
      await this.event(c, taskId, "reasoning_obligation_opened", {
        obligation_id: Number(row.id),
        goal_key: goalKey,
        scope,
        reason,
        quorum: Number(row.quorum),
        min_models: Number(row.min_models),
        min_lineages: Number(row.min_lineages),
      });
      return {
        obligation_id: Number(row.id),
        goal_key: goalKey,
        state: row.state,
        quorum: Number(row.quorum),
        min_models: Number(row.min_models),
        min_lineages: Number(row.min_lineages),
        note: "证明义务已登记；只有宿主可重放的证明树（observed 事实叶子 + 规则推导）才能关闭它。quorum>1 时证明叶须来自 k 个不同模型/会话来源，并满足 min_models / min_lineages 的多样性下限。",
      };
    });
  }

  async certify(ctx: ToolContext, p: Record<string, unknown>) {
    if (!ctx.taskId) throw new Error("需要当前任务上下文");
    const taskId = ctx.taskId;
    const task = (
      await this.pool.query("SELECT status,paused,queued FROM tasks WHERE id=$1 AND deleted_at IS NULL", [taskId])
    ).rows[0];
    if (!task || task.status !== "running" || task.paused || task.queued) throw new Error("任务已暂停或结束");
    const { goalKey } = goalKeyFrom(p);
    const outcome = await certifyGoal(this.pool, taskId, goalKey);
    this.notify(taskId);
    return {
      converged: true,
      goal_key: goalKey,
      digest: outcome.certificate.digest,
      proof_nodes: (() => {
        const count = (node: unknown): number => {
          const item = node as { premises?: unknown[] };
          if (!Array.isArray(item.premises)) return 1;
          let total = 1;
          for (const child of item.premises) total += count(child);
          return total;
        };
        return count(outcome.certificate.proof);
      })(),
      accepted_keys: outcome.certificate.acceptedKeys,
      verification: outcome.verification,
      note: "已保存可离线复算的收敛证书；任何叶子事实失效或主张被反证后，宿主复验会重新打开义务。",
    };
  }

  /** Register tool rows and handlers. Safe to call once at boot. */
  async seed(): Promise<void> {
    const descriptions: Record<string, string> = {
      submit_claim:
        "把当前意图实际取得的 observed 事实登记为类型化主张（谓词/字段见 proof_status.rules 与宿主词典）。仅 observed 事实可作叶子；同一主张重复登记以最新有效事实绑定为准。",
      derive_claim:
        "按宿主规则目录实例化一条推理：给出 rule_id 与前提主张 key，宿主重算闭包并返回结论主张及其 grounded 状态。不能自造规则或结论。",
      challenge_claim:
        "对已接受或待定的主张提出有事实依据的异议；宿主登记未决异议并派发独立证伪意图。未决异议存在时不能颁发收敛证书。",
      resolve_challenge:
        "以当前意图新取得的 observed 事实处理未决异议：resolved（异议成立或已核实）或 dismissed（异议不成立）。",
      proof_status:
        "读取当前任务的类型化主张、推导状态、攻击关系、证明义务、未决异议与收敛证书，并返回可用规则目录。",
      open_proof_obligation:
        "为待收敛目标登记证明义务（goal_key 或 predicate+args+context_key），可选 quorum/min_models/min_lineages 要求证明叶来自 k 个不同模型/会话且模型与血缘足够多样。义务存在且证明可重放前不授予证书。",
      certify_convergence:
        "为已登记义务的目标颁发收敛证书：要求目标在 grounded 论证中被接受、无未决异议、其余义务已关闭、每个叶子绑定有效事实回执；宿主会离线复验并保存证书摘要。",
    };
    for (const key of REASONING_TOOLS) {
      if ((await this.pool.query("SELECT 1 FROM tools WHERE key=$1 AND NOT system", [key])).rowCount)
        throw new Error("推理工具与自定义工具冲突：" + key);
      await this.pool.query(
        "INSERT INTO tools(key,description,schema,agents,system,kind) VALUES($1,$2,'{}',$3,true,'builtin') ON CONFLICT DO NOTHING",
        [key, descriptions[key], JSON.stringify(["planner", "worker", "pentest"])],
      );
    }
    const str = { type: "string" };
    const num = { type: "integer", minimum: 1 };
    const keyList = { type: "array", items: str, maxItems: 16 };
    const args = { type: "object", additionalProperties: { type: "string" } };
    const specs: Record<
      string,
      { fields: Record<string, unknown>; required: string[]; run: (p: Record<string, unknown>, ctx: ToolContext) => Promise<unknown> }
    > = {
      submit_claim: {
        fields: { predicate: str, args, context_key: str, fact_id: num },
        required: ["predicate", "args", "fact_id"],
        run: (p, c) => this.submitClaim(c, p),
      },
      derive_claim: {
        fields: { rule_id: str, premise_keys: keyList, context_key: str },
        required: ["rule_id", "premise_keys"],
        run: (p, c) => this.deriveClaim(c, p),
      },
      challenge_claim: {
        fields: { claim_key: str, reason: str, evidence_id: num },
        required: ["claim_key", "reason", "evidence_id"],
        run: (p, c) => this.challengeClaim(c, p),
      },
      resolve_challenge: {
        fields: { challenge_id: num, outcome: { type: "string", enum: ["resolved", "dismissed"] }, reason: str, evidence_id: num },
        required: ["challenge_id", "outcome", "reason", "evidence_id"],
        run: (p, c) => this.resolveChallenge(c, p),
      },
      proof_status: { fields: {}, required: [], run: (_p, c) => this.proofStatus(c) },
      open_proof_obligation: {
        fields: {
          goal_key: str,
          predicate: str,
          args,
          context_key: str,
          reason: str,
          quorum: { type: "integer", minimum: 1, maximum: 8 },
          min_models: { type: "integer", minimum: 1, maximum: 8 },
          min_lineages: { type: "integer", minimum: 1, maximum: 8 },
        },
        required: [],
        run: (p, c) => this.openObligationTool(c, p),
      },
      certify_convergence: {
        fields: { goal_key: str, predicate: str, args, context_key: str },
        required: [],
        run: (p, c) => this.certify(c, p),
      },
    };
    for (const key of REASONING_TOOLS) {
      const spec = specs[key]!;
      registerTool({
        key,
        description: descriptions[key]!,
        schema: { type: "object", properties: spec.fields, required: spec.required, additionalProperties: false },
        params: {},
        required: [],
        execute: (p, c) => spec.run(p, c),
      });
    }
  }
}

export const REASONING_WORKER_GUIDANCE =
  "\n【类型化推理与收敛】关键观察用 submit_claim 绑定当前意图 observed 事实登记为类型化主张（谓词字段由宿主词典定义，先 proof_status 查看规则目录），不要只在摘要里写结论。推理用 derive_claim 实例化宿主规则（rule_id + premise_keys），宿主重算闭包与 grounded 论证；存在矛盾/授权反证时相关主张会被降为 rejected/undecided，不得继续作为前提。不同意某个已接受主张时，用 challenge_claim 附件证据登记异议（会派发独立证伪意图）；有反证事实时先 submit_claim 反证主张或 resolve_challenge。证明只承认 observed 事实叶子和宿主规则重放，不承认自然语言论证。";

export const REASONING_PLANNER_GUIDANCE =
  "\n【证明义务与证书】规划时先 open_proof_obligation 为目标（goal_key 或 predicate+args+context_key）登记证明义务，再派发能产生叶子事实的工作；高影响结论应登记 quorum/min_models/min_lineages，要求证明叶来自多个独立模型/会话来源（同模型同会话只计 1 票）。用 proof_status 核对主张状态、攻击、未决异议；对未通过 grounded 论证的目标不要宣布收敛。目标被接受且无未决异议、其余义务已关闭时用 certify_convergence 颁发可离线复算证书；已关闭义务在叶子事实失效时会自动重新打开，不要绕过复验。缺省规则（如 R-DEFAULT-UNAUTHORIZED）只在严格闭包中没有反证时成立，存在授权或公开事实时不得再引用该默认结论。";
