import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { Pool } from "pg";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/config.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { ExplorationService } from "../src/domains/exploration/service.ts";
import { FindingsService } from "../src/domains/findings/service.ts";
import { AdaptiveOrchestration } from "../src/domains/tasks/adaptive.ts";
import {
	ExperienceService,
	compatibleRoots,
} from "../src/domains/tasks/experience.ts";
import { TaskArchives } from "../src/domains/tasks/archives.ts";
import { claimNextIntent } from "../src/domains/tasks/host.ts";
import { recordExecutionReceipt } from "./fixtures/converged-verification.ts";
const base = loadConfig(),
	schema = "experience_" + process.pid + "_" + Date.now(),
	admin = new Pool({ connectionString: base.database.dsn });
await admin.query("CREATE SCHEMA " + schema);
const pool = new Pool({
	connectionString: base.database.dsn,
	options: "-c search_path=" + schema,
});
await runMigrations(pool);
const graph = new ExplorationService(pool),
	adaptive = new AdaptiveOrchestration(pool),
	service = new ExperienceService(pool);
await service.seed();
after(async () => {
	await pool.end();
	await admin.query("DROP SCHEMA " + schema + " CASCADE");
	await admin.end();
});
beforeEach(async () => {
	await pool.query("DELETE FROM experience_entries");
	await pool.query("DELETE FROM experience_jobs");
	await service.configure({ enabled: true, retrieval_limit: 3 });
});
async function task(
	root = "http://fixture.invalid/desk/",
	goal = "api disclosure configuration",
) {
	const tid = Number(
		(
			await pool.query(
				"INSERT INTO tasks(name,goal,status,kind,web_targets) VALUES('experience fixture',$1,'running','pentest',$2) RETURNING id",
				[goal, JSON.stringify([root])],
			)
		).rows[0].id,
	);
	await graph.ensure(tid);
	const intent = await graph.addIntent(tid, { summary: goal });
	await pool.query("UPDATE exploration_nodes SET state='running' WHERE id=$1", [
		intent,
	]);
	return {
		tid,
		intent,
		ctx: {
			taskId: tid,
			intentId: intent,
			agentKey: "worker",
			businessKind: "worker",
			businessId: "experience-" + intent,
		},
	};
}
async function fact(
	t: Awaited<ReturnType<typeof task>>,
	summary = "current fixture observation",
) {
	return graph.recordFact(
		t.tid,
		{
			summary,
			confidence: "observed",
			evidence: "controlled fixture HTTP response",
		},
		"worker",
		t.intent,
	);
}
async function source() {
	const t = await task(),
		f = await new FindingsService(pool, "/tmp/experience-test-dlq").record({
			task_id: t.tid,
			intent_id: t.intent,
			name: "fixture disclosure",
			vulnclass: "disclosure",
			severity: "medium",
			summary: "controlled observation",
			evidence: "fixture response",
		});
	const v = (
		await pool.query(
			"SELECT * FROM finding_verifications WHERE finding_id=$1",
			[f.finding_id],
		)
	).rows[0];
	const reviewer = {
		...t,
		intent: Number(v.review_intent_id),
		ctx: { ...t.ctx, intentId: Number(v.review_intent_id) },
	};
	await pool.query(
		"UPDATE exploration_nodes SET state='running',attempts=1,claimed_at=clock_timestamp() WHERE id=$1",
		[reviewer.intent],
	);
	const refs = [];
	for (const role of ["baseline", "proof", "control"]) {
		await recordExecutionReceipt(pool, t.tid, reviewer.intent, {
			label: "experience-" + role + "-" + reviewer.intent,
		});
		refs.push(await fact(reviewer, "independent " + role));
	}
	await adaptive.submitVerification(reviewer.ctx, {
		verdict: "verified",
		summary: "independent fixture disclosure with controls",
		proof_ids: refs,
		baseline_id: refs[0],
		proof_id: refs[1],
		control_id: refs[2],
	});
	const proposal = {
		title: "核对同一应用的响应归属",
		tags: ["api", "disclosure"],
		prerequisites: "已获得业务响应，能够核对内容归属。",
		steps: ["建立正常访问基线。", "核对内容归属并以负对照排除公开信息。"],
		success_condition: "独立对照支持真实披露。",
		failure_condition: "占位内容不能证明披露。",
		auth_context: "any",
		evidence_ids: refs,
		finding_id: f.finding_id,
	};
	const proposed = await service.propose(reviewer.ctx, proposal);
	return {
		...t,
		finding: Number(f.finding_id),
		refs,
		reviewer,
		proposed,
		proposal,
	};
}
async function finish(t: { tid: number }, status = "done") {
	await pool.query(
		"UPDATE exploration_nodes SET state='done' WHERE task_id=$1 AND kind='intent' AND state='running'",
		[t.tid],
	);
	await pool.query("UPDATE tasks SET status=$2 WHERE id=$1", [t.tid, status]);
	while (await service.runOne()) {}
	return (
		await pool.query(
			"SELECT * FROM experience_entries WHERE source_task_id=$1 ORDER BY id",
			[t.tid],
		)
	).rows;
}
test("terminal consolidation promotes only independently proved methods, is idempotent and does not copy source secrets", async () => {
	const s = await source();
	assert.equal((await service.deliver(s.tid, s.intent)).items.length, 0);
	const entries = await finish(s);
	assert.equal(entries.length, 2);
	assert.ok(
		entries.every((e) => e.state === "ready"),
		JSON.stringify({
			entries,
			verifications: (
				await pool.query(
					"SELECT * FROM finding_verifications WHERE task_id=$1",
					[s.tid],
				)
			).rows,
		}),
	);
	assert.ok(
		entries.some((e) => e.scope === "general") &&
			entries.some((e) => e.scope === "application"),
	);
	for (const e of entries) {
		assert.equal(e.source_snapshot.proof.length, 3);
		assert.ok(!JSON.stringify(e.steps).includes("fixture.invalid"));
	}
	assert.equal(await service.runOne(), false);
	assert.equal(
		(
			await pool.query(
				"SELECT count(*)::int n FROM experience_entries WHERE source_task_id=$1",
				[s.tid],
			)
		).rows[0].n,
		2,
	);
});
test("retrieval isolates application roots and company while allowing sanitized general methods", async () => {
	const s = await source(),
		entries = await finish(s),
		app = Number(entries.find((e) => e.scope === "application").id),
		general = Number(entries.find((e) => e.scope === "general").id);
	const same = await task(),
		other = await task("http://other.invalid/desk/"),
		sibling = await task("http://fixture.invalid/shop/");
	assert.ok(
		(await service.deliver(same.tid, same.intent)).items.some(
			(e) => e.id === app,
		),
	);
	assert.ok(
		!(await service.deliver(other.tid, other.intent)).items.some(
			(e) => e.id === app,
		),
	);
	assert.ok(
		!(await service.deliver(sibling.tid, sibling.intent)).items.some(
			(e) => e.id === app,
		),
	);
	assert.ok(
		(await service.deliver(other.tid, other.intent)).items.some(
			(e) => e.id === general,
		),
	);
	assert.equal(
		compatibleRoots(
			["http://fixture.invalid/desk/"],
			["http://fixture.invalid/desks/"],
		),
		false,
	);
	await pool.query("UPDATE tasks SET company_id=1000 WHERE id=$1", [same.tid]);
	assert.ok(
		!(await service.deliver(same.tid, same.intent)).items.some(
			(e) => e.id === app,
		),
	);
	await assert.rejects(service.deliver(same.tid, s.intent), /不属于/);
});
test("adoption and feedback are task-owned, version-pinned and require fresh role-specific evidence", async () => {
	const s = await source(),
		entries = await finish(s),
		entry = Number(entries.find((e) => e.scope === "application").id),
		t = await task();
	const applicability = await fact(t, "current response and business context");
	await assert.rejects(
		service.adopt(t.ctx, {
			experience_id: entry,
			applicability_fact_id: applicability,
			plan: "核对当前接口归属。",
		}),
		/先检索/,
	);
	await service.deliver(t.tid, t.intent);
	const adopted = await service.adopt(t.ctx, {
		experience_id: entry,
		applicability_fact_id: applicability,
		plan: "核对当前接口归属。",
	});
	const duplicate = await service.adopt(t.ctx, {
		experience_id: entry,
		applicability_fact_id: applicability,
		plan: "重复采用",
	});
	assert.equal(duplicate.use_id, adopted.use_id);
	await assert.rejects(
		service.feedback(t.ctx, {
			use_id: adopted.use_id,
			outcome: "helpful",
			evidence_ids: [applicability],
			reason: "too little",
		}),
		/三个/,
	);
	const refs = [];
	for (const role of ["baseline", "proof", "control"])
		refs.push(await fact(t, "new " + role));
	await assert.rejects(
		service.feedback(t.ctx, {
			use_id: adopted.use_id,
			outcome: "helpful",
			evidence_ids: refs,
			reason: "missing roles",
		}),
		/baseline_id/,
	);
	const foreign = await task();
	await assert.rejects(
		service.feedback(foreign.ctx, {
			use_id: adopted.use_id,
			outcome: "helpful",
			evidence_ids: refs,
			reason: "foreign",
		}),
		/不属于/,
	);
	await service.feedback(t.ctx, {
		use_id: adopted.use_id,
		outcome: "helpful",
		evidence_ids: refs,
		baseline_id: refs[0],
		proof_id: refs[1],
		control_id: refs[2],
		reason: "新对照验证支持方法适用。",
	});
	assert.equal((await service.taskState(t.tid)).summary.helpful, 1);
	assert.equal((await service.taskState(t.tid)).summary.adopted, 1);
	await assert.rejects(
		service.feedback(t.ctx, {
			use_id: adopted.use_id,
			outcome: "inconclusive",
			evidence_ids: refs,
			reason: "duplicate",
		}),
		/已提交/,
	);
});
test("source correction revokes methods and stale feedback cannot inflate useful counts", async () => {
	const s = await source(),
		entries = await finish(s),
		entry = Number(entries.find((e) => e.scope === "application").id),
		t = await task();
	await service.deliver(t.tid, t.intent);
	const adopted = await service.adopt(t.ctx, {
		experience_id: entry,
		applicability_fact_id: await fact(t),
		plan: "当前接口归属对照。",
	});
	await pool.query(
		"UPDATE exploration_nodes SET assessment_state='superseded' WHERE id=$1",
		[s.refs[0]],
	);
	assert.ok((await service.revoked(t.tid, t.intent)).includes(entry));
	assert.ok(
		!(await service.deliver(t.tid, t.intent)).items.some((e) => e.id === entry),
	);
	await assert.rejects(
		service.feedback(t.ctx, {
			use_id: adopted.use_id,
			outcome: "inconclusive",
			evidence_ids: [await fact(t, "new observation after source revoked")],
			reason: "来源待复查。",
		}),
		/已撤回/,
	);
	assert.equal((await service.taskState(t.tid)).summary.helpful, 0);
});
test("paused tasks cannot mutate experience and missing independent evidence stays candidate", async () => {
	const t = await task(),
		ref = await fact(t);
	const p = {
		title: "候选接口检查方法",
		tags: ["api"],
		prerequisites: "存在真实接口。",
		steps: ["读取接口基线。", "检查负对照。"],
		success_condition: "有独立证据。",
		failure_condition: "条件不足。",
		auth_context: "any",
		evidence_ids: [ref],
	};
	const proposed = await service.propose(t.ctx, p);
	const entries = await finish(t, "timeout");
	assert.equal(
		entries.find((e) => Number(e.id) === proposed.entry_id).state,
		"candidate",
	);
	await assert.rejects(
		service.setEnabled(proposed.entry_id!, true),
		/尚未独立/,
	);
	const running = await task();
	await pool.query("UPDATE tasks SET paused=true WHERE id=$1", [running.tid]);
	await assert.rejects(service.propose(running.ctx, p), /暂停/);
});
test("disable and expiry prevent replay, feedback cannot change the source finding, consolidation has no worker tasks", async () => {
	const s = await source(),
		entries = await finish(s),
		entry = Number(entries.find((e) => e.scope === "application").id),
		t = await task();
	await service.deliver(t.tid, t.intent);
	await service.setEnabled(entry, false);
	await assert.rejects(
		service.adopt(t.ctx, {
			experience_id: entry,
			applicability_fact_id: await fact(t),
			plan: "current check",
		}),
		/失效/,
	);
	await service.setEnabled(entry, true);
	assert.ok(
		(await service.deliver(t.tid, t.intent)).items.some((e) => e.id === entry),
	);
	await pool.query(
		"UPDATE experience_entries SET expires_at=now()-interval '1 second' WHERE id=$1",
		[entry],
	);
	assert.ok(
		!(await service.deliver(t.tid, t.intent)).items.some((e) => e.id === entry),
	);
	assert.equal(
		(
			await pool.query("SELECT verification_status FROM findings WHERE id=$1", [
				s.finding,
			])
		).rows[0].verification_status,
		"verified",
	);
	assert.equal(
		(
			await pool.query(
				"SELECT count(*)::int n FROM tasks WHERE kind='modeling'",
			)
		).rows[0].n,
		0,
	);
});
test("settings off bypasses retrieval; proposals reject credentials, target literals and cross-task facts", async () => {
	const s = await source();
	await finish(s);
	const t = await task();
	await service.configure({ enabled: false, retrieval_limit: 2 });
	assert.deepEqual(await service.deliver(t.tid, t.intent), {
		enabled: false,
		items: [],
	});
	await service.configure({ enabled: true, retrieval_limit: 3 });
	for (const title of [
		"Cookie: secret-value",
		"http://fixture.invalid/private",
		"password=secret123",
		'"password": "secret123"',
	])
		await assert.rejects(
			service.propose(t.ctx, {
				...s.proposal,
				title,
				evidence_ids: [await fact(t)],
			}),
			/占位符/,
		);
	await assert.rejects(
		service.propose(t.ctx, { ...s.proposal, evidence_ids: s.refs }),
		/属于当前任务/,
	);
});
test("memory provenance and use history survive source archive and restore", async () => {
	const s = await source(),
		entries = await finish(s),
		entry = Number(entries.find((e) => e.scope === "application").id),
		t = await task(),
		dir = await mkdtemp(path.join(tmpdir(), "gatyusha-experience-archive-"));
	try {
		const archives = new TaskArchives(pool, dir),
			job = await archives.queue(s.tid);
		await archives.runOne();
		assert.equal(
			(
				await pool.query("SELECT state,error FROM task_archives WHERE id=$1", [
					job.id,
				])
			).rows[0].state,
			"ready",
		);
		assert.ok(
			(await service.deliver(t.tid, t.intent)).items.some(
				(e) => e.id === entry,
			),
			"archive proof snapshot remains usable",
		);
		await archives.queueRestore(Number(job.id));
		await archives.runOne();
		assert.ok(
			(await service.deliver(t.tid, t.intent)).items.some(
				(e) => e.id === entry,
			),
			"restored live evidence matches its hash",
		);
		await pool.query("UPDATE tasks SET deleted_at=now() WHERE id=$1", [s.tid]);
		assert.ok(
			!(await service.deliver(t.tid, t.intent)).items.some(
				(e) => e.id === entry,
			),
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("bounded information gain favors a cheap discriminating experiment and preserves evidence dependencies", async () => {
	const t = await task(),
		basis = await fact(t, "observed API role uncertainty");
	const decision = {
		question: "当前身份是否能够读取对象？",
		expected_signal: "受保护资源返回身份及对象归属。",
		information_gain: 3,
		estimated_seconds: 1200,
		basis_fact_ids: [basis],
	};
	const slow = await graph.addIntent(t.tid, {
		summary: "costly broad followup",
		priority: 5,
		decision,
	});
	const fast = await graph.addIntent(t.tid, {
		summary: "cheap discriminating probe",
		priority: 5,
		decision: { ...decision, estimated_seconds: 15 },
	});
	assert.equal(
		(await claimNextIntent(pool, t.tid, "information-worker")).intentId,
		fast,
	);
	await assert.rejects(
		graph.addIntent(t.tid, {
			summary: "bad score",
			decision: { ...decision, information_gain: 999 },
		}),
		/无效/,
	);
	await pool.query(
		"UPDATE exploration_nodes SET assessment_state='superseded' WHERE id=$1",
		[basis],
	);
	// Source dependency is represented in the shared graph for correction propagation.
	assert.ok(
		(
			await pool.query(
				"SELECT 1 FROM exploration_edges WHERE src_id=$1 AND dst_id=$2 AND rel='derived_from'",
				[basis, slow],
			)
		).rowCount,
	);
	assert.equal(
		(await claimNextIntent(pool, t.tid, "stale-basis-worker")).claimed,
		false,
	);
});
test("archive consolidates terminal evidence before removing hot source rows", async () => {
	const s = await source(),
		dir = await mkdtemp(path.join(tmpdir(), "gatyusha-experience-archive-race-"));
	try {
		await pool.query("UPDATE tasks SET status='done' WHERE id=$1", [s.tid]);
		const archives = new TaskArchives(pool, dir),
			job = await archives.queue(s.tid);
		await archives.runOne();
		assert.equal(
			(
				await pool.query("SELECT state FROM task_archives WHERE id=$1", [
					job.id,
				])
			).rows[0].state,
			"ready",
		);
		assert.equal((await service.taskState(s.tid)).summary.learned, 2);
		const t = await task();
		assert.ok(
			(await service.deliver(t.tid, t.intent)).items.some(
				(e) => e.id === s.proposed.entry_id,
			),
		);
		await service.runOne();
		assert.equal((await service.taskState(s.tid)).summary.learned, 2);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
test("background failures are retriable without changing source task status or worker occupancy", async () => {
	const t = await task();
	await pool.query("UPDATE tasks SET status='failed' WHERE id=$1", [t.tid]);
	const failing = new ExperienceService(pool);
	Object.defineProperty(failing, "consolidate", {
		value: async () => {
			throw Error("fixture consolidation unavailable");
		},
	});
	await assert.rejects(failing.runOne(), /unavailable/);
	const job = (
		await pool.query("SELECT * FROM experience_jobs WHERE task_id=$1", [t.tid])
	).rows[0];
	assert.equal(job.state, "queued");
	assert.equal(job.attempts, 1);
	assert.equal(
		(await pool.query("SELECT status FROM tasks WHERE id=$1", [t.tid])).rows[0]
			.status,
		"failed",
	);
	await service.retry(t.tid);
	assert.equal(await service.runOne(), true);
	assert.equal(
		(
			await pool.query("SELECT state FROM experience_jobs WHERE task_id=$1", [
				t.tid,
			])
		).rows[0].state,
		"done",
	);
});

test("archiving cannot promote an unverified candidate through the enable switch", async () => {
	const t = await task(),
		ref = await fact(t),
		dir = await mkdtemp(
			path.join(tmpdir(), "gatyusha-experience-candidate-archive-"),
		);
	try {
		const proposed = await service.propose(t.ctx, {
			title: "未核验的接口方法",
			tags: ["api"],
			prerequisites: "当前接口可达。",
			steps: ["读取基线。", "核对对照。"],
			success_condition: "具备独立证据。",
			failure_condition: "条件不足。",
			auth_context: "any",
			evidence_ids: [ref],
		});
		await finish(t);
		const archives = new TaskArchives(pool, dir);
		await archives.queue(t.tid);
		await archives.runOne();
		await service.setEnabled(proposed.entry_id!, false);
		await assert.rejects(
			service.setEnabled(proposed.entry_id!, true),
			/尚未独立/,
		);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("source invalidation still reaches a Worker that already submitted helpful feedback", async () => {
	const s = await source(),
		entries = await finish(s),
		entry = Number(entries.find((e) => e.scope === "application").id),
		t = await task();
	await service.deliver(t.tid, t.intent);
	const use = await service.adopt(t.ctx, {
		experience_id: entry,
		applicability_fact_id: await fact(t, "current context for revocation"),
		plan: "验证当前接口归属。",
	});
	const refs = [];
	for (const role of ["baseline", "proof", "control"])
		refs.push(await fact(t, "fresh completed " + role));
	await service.feedback(t.ctx, {
		use_id: use.use_id,
		outcome: "helpful",
		evidence_ids: refs,
		baseline_id: refs[0],
		proof_id: refs[1],
		control_id: refs[2],
		reason: "当前对照支持方法。",
	});
	await pool.query(
		"UPDATE exploration_nodes SET assessment_state='superseded' WHERE id=$1",
		[s.refs[0]],
	);
	assert.ok((await service.revoked(t.tid, t.intent)).includes(entry));
});
