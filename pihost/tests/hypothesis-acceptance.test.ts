import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { ExplorationService } from "../src/domains/exploration/service.ts";
import { TaskHypotheses, assertIntentHypothesesResolved, type HypothesisInput } from "../src/domains/tasks/hypotheses.ts";

const dsn = process.env.GATYUSHA_POC_TEST_DSN ?? loadConfig().database.dsn;

test("hypothesis acceptance allows one receipt backing same-origin evidence and reports invalid receipt reasons", { timeout: 60000 }, async (t) => {
  assert.match(new URL(dsn).pathname, /test/i, "requires an isolated test database");
  const schema = `hypotheses_relaxed_${process.pid}_${Date.now()}`, admin = new Pool({ connectionString: dsn });
  let pool: Pool | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: dsn, options: `-c search_path=${schema}` });
    await runMigrations(pool);
    const graph = new ExplorationService(pool), hypotheses = new TaskHypotheses(pool);
    const input: HypothesisInput = {
      statement: "The /vuln page is driven by a same-origin bundle that exposes its API",
      context_key: "anonymous visitor",
      surface: "http://172.18.0.1:8081/vuln",
      validation_plan: "Fetch the page bundle from the same origin, compare baseline, proof and control observations",
      acceptance_criteria: "The same-origin bundle exposes the endpoint that matches the observed response",
      rejection_criteria: "The bundle or responses show no difference in the inspected context",
      request_quote: "check the /vuln page implementation",
    };
    const taskId = Number((await pool.query("INSERT INTO tasks(name,goal,status,original_request) VALUES('hypothesis relaxed','check the /vuln page implementation','created','{\"kind\":\"user\",\"text\":\"check the /vuln page implementation\"}') RETURNING id")).rows[0].id);
    await graph.ensure(taskId);
    await pool.query("UPDATE tasks SET status='running',queued=false WHERE id=$1", [taskId]);
    const worker = (intentId: number) => ({ taskId, intentId, agentKey: "worker" });
    const h = await hypotheses.record(taskId, input, { taskId, agentKey: "planner" });
    const intentId = h.assigned_intent_id;
    await pool.query("UPDATE exploration_nodes SET state='running',attempts=attempts+1,claimed_at=clock_timestamp() WHERE task_id=$1 AND id=$2", [taskId, intentId]);
    const receipt = async (params: Record<string, unknown>, kind = "http_request", result: Record<string, unknown> = { status: 200, marker: "complete" }, failed = false) =>
      Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at)
        VALUES('worker',$1,$2,$3::jsonb,$4::jsonb,$5,12,0,clock_timestamp(),clock_timestamp()) RETURNING id`,
        [`task-${taskId}-intent-${intentId}`, kind, JSON.stringify(params), JSON.stringify(result), failed])).rows[0].id);
    let seq = 0;
    const fact = (label: string) => graph.recordFact(taskId, { summary: `${label}-${++seq}`, confidence: "observed", evidence: `controlled observation ${label}`, intent_id: intentId });

    await t.test("a single execution receipt supports three observed facts from a same-origin supporting path", async () => {
      const bundle = await receipt({ url: "http://172.18.0.1:8081/assets/VulnView-abc.js" });
      const baseline = await fact("baseline"), proof = await fact("proof"), control = await fact("control");
      const result = await hypotheses.submit(taskId, {
        hypothesis_id: h.id, revision: h.revision, verdict: "confirmed", summary: "The same-origin bundle exposes the API behind the /vuln behavior",
        baseline_id: baseline, proof_id: proof, control_id: control, execution_ids: [bundle],
      }, worker(intentId));
      assert.equal(result.state, "resolved");
      assert.equal(result.accepted, true);
      await assertIntentHypothesesResolved(pool!, taskId, intentId);
      const accepted = (await hypotheses.list(taskId)).items[0]!;
      assert.equal(accepted.assignment_state, "accepted");
      assert.equal(accepted.execution_count, 1);
    });

    await t.test("a rejected submission names each invalid execution id and reason", async () => {
      const h2 = await hypotheses.record(taskId, { ...input, context_key: "second context", statement: "Second bounded hypothesis for diagnostics" }, { taskId, agentKey: "planner" });
      const intent2 = h2.assigned_intent_id;
      await pool.query("UPDATE exploration_nodes SET state='running',attempts=attempts+1,claimed_at=clock_timestamp() WHERE task_id=$1 AND id=$2", [taskId, intent2]);
      const bookkeeping = Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at)
        VALUES('worker',$1,'record_fact','{}'::jsonb,'{}'::jsonb,false,1,0,clock_timestamp(),clock_timestamp()) RETURNING id`, [`task-${taskId}-intent-${intent2}`])).rows[0].id);
      const background = Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at)
        VALUES('worker',$1,'http_request','{"url":"http://172.18.0.1:8081/vuln"}'::jsonb,'{"state":"pending"}'::jsonb,false,5,0,clock_timestamp(),clock_timestamp()) RETURNING id`, [`task-${taskId}-intent-${intent2}`])).rows[0].id);
      const foreignIntent = await graph.addIntent(taskId, { summary: "foreign diagnostic intent" });
      const foreign = Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at)
        VALUES('worker',$1,'http_request','{"url":"http://172.18.0.1:8081/vuln"}'::jsonb,'{"status":200}'::jsonb,false,5,0,clock_timestamp(),clock_timestamp()) RETURNING id`, [`task-${taskId}-intent-${foreignIntent}`])).rows[0].id);
      await assert.rejects(hypotheses.submit(taskId, {
        hypothesis_id: h2.id, revision: h2.revision, verdict: "confirmed", summary: "Should be rejected with diagnostics",
        execution_ids: [bookkeeping, background, foreign, 999999],
      }, { taskId, intentId: intent2, agentKey: "worker" }), (error: Error) => {
        assert.match(error.message, new RegExp(`#${bookkeeping} 的工具 record_fact 不是执行证据类`));
        assert.match(error.message, new RegExp(`#${background} 结果未完整返回或仅后台受理`));
        assert.match(error.message, new RegExp(`#${foreign} 不属于当前意图`));
        assert.match(error.message, /#999999 不存在/);
        return true;
      });
    });

    await t.test("a rejected submission names facts recorded before the cited execution receipt", async () => {
      const h3 = await hypotheses.record(taskId, { ...input, context_key: "timing context", statement: "Third bounded hypothesis for fact timing diagnostics" }, { taskId, agentKey: "planner" });
      const intent3 = h3.assigned_intent_id;
      await pool.query("UPDATE exploration_nodes SET state='running',attempts=attempts+1,claimed_at=clock_timestamp()-interval '5 minutes' WHERE task_id=$1 AND id=$2", [taskId, intent3]);
      await pool.query("UPDATE task_hypotheses SET assigned_at=clock_timestamp()-interval '5 minutes' WHERE id=$1", [h3.id]);
      const receiptAt = new Date(Date.now() - 60_000).toISOString();
      const exec = Number((await pool.query(`INSERT INTO tool_calls(business_kind,business_id,tool_key,params,result,is_error,execution_ms,preflight_ms,ts,finished_at)
        VALUES('worker',$1,'http_request',$2::jsonb,$3::jsonb,false,8,0,$4::timestamptz,$4::timestamptz) RETURNING id`,
        [`task-${taskId}-intent-${intent3}`, JSON.stringify({ url: "http://172.18.0.1:8081/api/timing" }), JSON.stringify({ status: 200, marker: "complete" }), receiptAt])).rows[0].id);
      const baseline = Number((await pool.query(
        "INSERT INTO exploration_nodes(task_id,exploration_id,kind,state,assessment_state,origin,priority,title,payload,created_at) SELECT $1,exploration_id,'fact','confirmed','active','worker',5,'old baseline','{\"confidence\":\"observed\",\"detail\":\"controlled baseline observation\"}',clock_timestamp()-interval '2 minutes' FROM tasks WHERE id=$1 RETURNING id", [taskId])).rows[0].id);
      await pool.query("INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id) SELECT exploration_id,$1,'yields',$2 FROM tasks WHERE id=$3", [intent3, baseline, taskId]);
      const proof = await fact("timing proof"), control = await fact("timing control");
      await assert.rejects(hypotheses.submit(taskId, {
        hypothesis_id: h3.id, revision: h3.revision, verdict: "not_reproduced", summary: "Fact timing diagnostics",
        baseline_id: baseline, proof_id: proof, control_id: control, execution_ids: [exec],
      }, { taskId, intentId: intent3, agentKey: "worker" }), (error: Error) => {
        assert.match(error.message, new RegExp(`无效事实：#${baseline} 取得时间早于引用的执行回执完成时间`));
        assert.match(error.message, /先完成 execution_ids 对应请求，再 record_fact/);
        return true;
      });
    });
  } finally {
    await pool?.end();
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  }
});
