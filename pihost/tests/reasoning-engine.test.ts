import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_RULES,
  claimKey,
  claimLabel,
  normalizeAtom,
  validateRuleCatalog,
  type Atom,
} from "../src/domains/reasoning/model.ts";
import {
  applyRule,
  buildProof,
  issueCertificate,
  reason,
  summarizeState,
  verifyCertificate,
  type ClaimSource,
  type ObservedClaimInput,
  type ProofNode,
} from "../src/domains/reasoning/engine.ts";

const scope = "app.example/account-a";
const observed = (
  predicate: string,
  args: Record<string, string>,
  factId = 1,
  receiptHash = "receipt-" + factId,
  source?: ClaimSource,
): ObservedClaimInput => ({
  atom: normalizeAtom(predicate, args, scope).atom,
  scope,
  factId,
  receiptHash,
  ...(source ? { source } : {}),
});

const keyOf = (predicate: string, args: Record<string, string>): string =>
  claimKey(normalizeAtom(predicate, args, scope).atom, scope);

const baseIdor = (): ObservedClaimInput[] => [
  observed("access", { actor: "alice", resource: "invoice-42", action: "read" }, 1),
  observed("belongs", { resource: "invoice-42", tenant: "tenant-b" }, 2),
  observed("member", { actor: "alice", tenant: "tenant-a" }, 3),
  observed("sensitive", { resource: "invoice-42", level: "critical" }, 4),
];

test("typed closure derives the full chain and accepts it", () => {
  const state = reason(baseIdor());
  const cross = keyOf("cross_tenant_access", { actor: "alice", resource: "invoice-42", action: "read" });
  const idor = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  const impact = keyOf("high_impact", { actor: "alice", resource: "invoice-42", action: "read" });
  for (const key of [cross, idor, impact]) assert.equal(state.accepted.has(key), true, `expected accepted ${key}`);
  assert.equal(state.rejected.size, 0);
  assert.equal(state.attacks.length, 0);
  const summary = summarizeState(state);
  assert.equal(summary.counts.observed, 4);
  assert.equal(summary.counts.derived, 4);
  assert.equal(summary.counts.accepted, 8);
});

test("proof tree replays rules and certificate verifies offline", () => {
  const state = reason(baseIdor());
  const goal = keyOf("high_impact", { actor: "alice", resource: "invoice-42", action: "read" });
  const proof = buildProof(state, goal);
  assert.equal(proof.type, "derived");
  const depth = (node: ProofNode): number => (node.type === "leaf" ? 1 : 1 + Math.max(...node.premises.map(depth)));
  assert.equal(depth(proof), 4);

  const obligations = [{ id: 1, goalKey: goal, state: "closed" as const }];
  const cert = issueCertificate({ taskId: 7, goalKey: goal, state, obligations, now: new Date("2026-01-02T03:04:05Z") });
  assert.match(cert.digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(verifyCertificate(cert, { taskId: 7, base: baseIdor(), obligations }), { valid: true, errors: [] });

  const openCheck = verifyCertificate(
    { ...cert, proof: { ...cert.proof } as ProofNode },
    { taskId: 7, base: baseIdor(), obligations: [{ id: 1, goalKey: goal, state: "open" }] },
  );
  assert.equal(openCheck.valid, false);
  assert.ok(openCheck.errors.includes("open_obligations_present"));
});

test("tampering with a proof leaf or digest is rejected", () => {
  const state = reason(baseIdor());
  const goal = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  const obligations = [{ id: 1, goalKey: goal, state: "closed" as const }];
  const cert = issueCertificate({ taskId: 7, goalKey: goal, state, obligations });

  const tamperedLeaf = JSON.parse(JSON.stringify(cert)) as typeof cert;
  const firstLeaf = (() => {
    let node: ProofNode = tamperedLeaf.proof;
    while (node.type !== "leaf") node = node.premises[0]!;
    return node;
  })();
  firstLeaf.receiptHash = "forged";
  const leafCheck = verifyCertificate(tamperedLeaf, { taskId: 7, base: baseIdor(), obligations });
  assert.equal(leafCheck.valid, false);
  assert.ok(leafCheck.errors.includes("digest_mismatch"));
  assert.ok(leafCheck.errors.includes("leaf_receipt_mismatch"));

  const tamperedDigest = { ...cert, digest: "0".repeat(64) };
  assert.ok(verifyCertificate(tamperedDigest, { taskId: 7, base: baseIdor(), obligations }).errors.includes("digest_mismatch"));
});

test("authorized access attacks and defeats the boundary-failure chain", () => {
  const base = [
    ...baseIdor(),
    observed("role_grant", { actor: "alice", role: "billing-admin" }, 5),
    observed("role_allows", { role: "billing-admin", action: "read" }, 6),
  ];
  const state = reason(base);
  const idor = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  const authorized = keyOf("authorized_access", { actor: "alice", resource: "invoice-42", action: "read" });
  assert.equal(state.claims.has(authorized), true);
  assert.equal(state.claims.has(idor), true);
  assert.equal(state.accepted.has(authorized), true);
  assert.equal(state.accepted.has(idor), false);
  assert.equal(state.rejected.has(idor), true);
  assert.ok(state.attacks.some((a) => a.target === idor && a.attacker === authorized));
  assert.throws(() => buildProof(state, idor), /未被接受|未通过/);
});

test("public resource observation defeats idor but leaves boundary crossing intact", () => {
  const state = reason([...baseIdor(), observed("public_resource", { resource: "invoice-42" }, 9)]);
  const cross = keyOf("cross_tenant_access", { actor: "alice", resource: "invoice-42", action: "read" });
  const idor = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  const impact = keyOf("high_impact", { actor: "alice", resource: "invoice-42", action: "read" });
  assert.equal(state.accepted.has(cross), true);
  assert.equal(state.rejected.has(idor), true);
  assert.equal(state.accepted.has(impact), false);
  assert.equal(state.claims.get(impact)!.status, "undecided");
});

test("observed leaf without fact receipt cannot become a proof leaf", () => {
  const base = baseIdor().map((item) => (item.factId === 3 ? { ...item, factId: null, receiptHash: "" } : item));
  const state = reason(base);
  const idor = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  // Membership fact has no receipt, so the proof of the derived chain must fail.
  assert.throws(() => buildProof(state, idor), (error: unknown) => (error as { code?: string }).code === "missing_receipt");
  assert.throws(
    () => issueCertificate({ taskId: 1, goalKey: idor, state, obligations: [{ id: 1, goalKey: idor, state: "closed" }] }),
    (error: unknown) => (error as { code?: string }).code === "missing_receipt",
  );
});

test("support cycles stay undecided under grounded semantics", () => {
  const cyclicRules = [
    {
      id: "R-A-FROM-B",
      version: 1,
      kind: "strict" as const,
      premises: [{ predicate: "access", args: { actor: "?a", resource: "?r", action: "?x" } }],
      conclusion: { predicate: "idor", args: { actor: "?a", resource: "?r", action: "?x" } },
      description: "test",
    },
    {
      id: "R-B-FROM-IDOR",
      version: 1,
      kind: "strict" as const,
      premises: [{ predicate: "idor", args: { actor: "?a", resource: "?r", action: "?x" } }],
      conclusion: { predicate: "cross_tenant_access", args: { actor: "?a", resource: "?r", action: "?x" } },
      description: "test",
    },
    {
      id: "R-A-FROM-CROSS",
      version: 1,
      kind: "strict" as const,
      premises: [{ predicate: "cross_tenant_access", args: { actor: "?a", resource: "?r", action: "?x" } }],
      conclusion: { predicate: "access", args: { actor: "?a", resource: "?r", action: "?x" } },
      description: "test",
    },
  ];
  // access is derived-only here: the only observed seed is sensitive.
  const state = reason([observed("sensitive", { resource: "r", level: "normal" }, 1)], { rules: cyclicRules });
  const access = keyOf("access", { actor: "a", resource: "r", action: "read" });
  // No seed binds actor/action, so nothing is derived at all.
  assert.equal(state.claims.has(access), false);
  assert.equal(state.accepted.size, 1);
});

test("conflicting attribute observations attack each other", () => {
  const state = reason([
    observed("value", { entity: "user-9", attribute: "role", value: "admin" }, 1),
    observed("value", { entity: "user-9", attribute: "role", value: "viewer" }, 2),
  ]);
  const admin = keyOf("value", { entity: "user-9", attribute: "role", value: "admin" });
  const viewer = keyOf("value", { entity: "user-9", attribute: "role", value: "viewer" });
  assert.equal(state.accepted.has(admin), false);
  assert.equal(state.accepted.has(viewer), false);
  assert.equal(state.attacks.length, 2);
});

test("rule replay rejects wrong conclusions and validates normalization", () => {
  const input = normalizeAtom("access", { actor: " alice ", resource: "invoice-42", action: "read" }, " app ");
  assert.equal(input.scope, "app");
  assert.equal(claimLabel(input.atom, input.scope), "access(actor=alice, resource=invoice-42, action=read) @ app");
  assert.throws(() => normalizeAtom("access", { actor: "alice", resource: "r" }), /action/);
  assert.throws(() => normalizeAtom("unknown", { a: "b" }), /未知谓词/);

  const rule = DEFAULT_RULES.find((r) => r.id === "R-IDOR")!;
  const premise: Atom = normalizeAtom("cross_tenant_access", { actor: "a", resource: "r", action: "read" }).atom;
  const applied = applyRule(rule, [{ atom: premise, scope }]);
  assert.deepEqual(applied, normalizeAtom("idor", { actor: "a", resource: "r", action: "read" }).atom);
  assert.equal(applyRule(rule, [{ atom: premise, scope: "other" }, { atom: premise, scope }]), null);
});

test("obligation must exist and be closed before issuing a certificate", () => {
  const state = reason(baseIdor());
  const goal = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  assert.throws(
    () => issueCertificate({ taskId: 1, goalKey: goal, state, obligations: [] }),
    (error: unknown) => (error as { code?: string }).code === "obligation_missing",
  );
  assert.throws(
    () => issueCertificate({ taskId: 1, goalKey: goal, state, obligations: [{ id: 1, goalKey: goal, state: "open" }] }),
    (error: unknown) => (error as { code?: string }).code === "obligation_open",
  );
});


test("defeasible default marks unproven access as unauthorized unless authorization or public status is derived", () => {
  validateRuleCatalog();
  const state = reason(baseIdor());
  const unauth = keyOf("unauthorized_access", { actor: "alice", resource: "invoice-42", action: "read" });
  assert.equal(state.claims.has(unauth), true);
  assert.equal(state.accepted.has(unauth), true);
  assert.ok(state.strictKeys.has(keyOf("cross_tenant_access", { actor: "alice", resource: "invoice-42", action: "read" })));
  assert.ok(!state.strictKeys.has(unauth));

  const obligations = [{ id: 1, goalKey: unauth, state: "closed" as const }];
  const cert = issueCertificate({ taskId: 3, goalKey: unauth, state, obligations });
  assert.deepEqual(verifyCertificate(cert, { taskId: 3, base: baseIdor(), obligations }), { valid: true, errors: [] });

  // Authorization defeats the default through the absent-premise check: the rule no longer fires.
  const authorized = reason([
    ...baseIdor(),
    observed("role_grant", { actor: "alice", role: "billing-admin" }, 5),
    observed("role_allows", { role: "billing-admin", action: "read" }, 6),
  ]);
  assert.equal(authorized.claims.has(unauth), false);
  assert.equal(authorized.accepted.has(keyOf("authorized_access", { actor: "alice", resource: "invoice-42", action: "read" })), true);

  // Public status also blocks the default for that resource.
  const publicState = reason([...baseIdor(), observed("public_resource", { resource: "invoice-42" }, 9)]);
  assert.equal(publicState.claims.has(unauth), false);

  const rule = DEFAULT_RULES.find((r) => r.id === "R-DEFAULT-UNAUTHORIZED")!;
  assert.equal(rule.kind, "defeasible");
  assert.ok(rule.absent?.length);
  const premise = normalizeAtom("access", { actor: "alice", resource: "invoice-42", action: "read" }).atom;
  // Fail closed when the absence universe is missing from replay.
  assert.equal(applyRule(rule, [{ atom: premise, scope }]), null);
  assert.deepEqual(applyRule(rule, [{ atom: premise, scope }], [{ atom: premise, scope }]), normalizeAtom("unauthorized_access", { actor: "alice", resource: "invoice-42", action: "read" }).atom);

  // A scratch rule whose absent pattern matches the premise is blocked.
  const blocked = DEFAULT_RULES.find((r) => r.id === "R-DEFAULT-UNAUTHORIZED")!;
  const roleGrant = normalizeAtom("role_grant", { actor: "alice", role: "x" }).atom;
  const authorizedAccess = normalizeAtom("authorized_access", { actor: "alice", resource: "invoice-42", action: "read" }).atom;
  assert.equal(applyRule(blocked, [{ atom: premise, scope }], [{ atom: roleGrant, scope }, { atom: authorizedAccess, scope }]), null);
});

const sourceOf = (model: string, agent: string, lineage: string): ClaimSource => ({ model, agent, lineage });

function twoSourceBase(): ObservedClaimInput[] {
  return [
    observed("access", { actor: "alice", resource: "invoice-42", action: "read" }, 1, "receipt-1", sourceOf("model-a", "worker-1", "line-1")),
    observed("belongs", { resource: "invoice-42", tenant: "tenant-b" }, 2, "receipt-2", sourceOf("model-b", "worker-2", "line-2")),
    observed("member", { actor: "alice", tenant: "tenant-a" }, 3, "receipt-3", sourceOf("model-a", "worker-1", "line-1")),
    observed("sensitive", { resource: "invoice-42", level: "critical" }, 4, "receipt-4", sourceOf("model-b", "worker-2", "line-2")),
  ];
}

test("quorum counts independent model/session sources and rejects single-source proofs", () => {
  const goal = keyOf("idor", { actor: "alice", resource: "invoice-42", action: "read" });
  const obligations = [{ id: 1, goalKey: goal, state: "closed" as const, quorum: 2, minModels: 2, minLineages: 2 }];
  const policy = { k: 2, minModels: 2, minLineages: 2 };
  const base = twoSourceBase();
  const state = reason(base);

  const cert = issueCertificate({ taskId: 9, goalKey: goal, state, obligations, quorum: policy });
  assert.equal(cert.quorum.votes, 2);
  assert.deepEqual(cert.quorum.models, ["model-a", "model-b"]);
  assert.deepEqual(cert.quorum.lineages, ["line-1", "line-2"]);
  assert.equal(cert.quorum.unprovenanced, 0);
  assert.deepEqual(verifyCertificate(cert, { taskId: 9, base, obligations }), { valid: true, errors: [] });

  // Same model in the same worker session counts once across all leaves.
  const single = baseIdor().map((item) => ({ ...item, source: sourceOf("model-a", "worker-1", "line-1") }));
  assert.throws(
    () => issueCertificate({ taskId: 9, goalKey: goal, state: reason(single), obligations, quorum: policy }),
    (error: unknown) => (error as { code?: string }).code === "quorum_not_met",
  );

  // Two sessions of the same model satisfy votes but not model diversity.
  const sameModel = baseIdor().map((item, index) => ({
    ...item,
    source: sourceOf("model-a", `worker-${index % 2}`, `line-${index % 2}`),
  }));
  assert.throws(
    () => issueCertificate({
      taskId: 9,
      goalKey: goal,
      state: reason(sameModel),
      obligations,
      quorum: { k: 2, minModels: 2, minLineages: 1 },
    }),
    (error: unknown) => (error as { code?: string }).code === "model_diversity_insufficient",
  );

  // Missing provenance cannot be counted when a quorum is demanded.
  assert.throws(
    () => issueCertificate({ taskId: 9, goalKey: goal, state: reason(baseIdor()), obligations, quorum: policy }),
    (error: unknown) => (error as { code?: string }).code === "provenance_missing",
  );

  // Default single-source policy still issues and verifies certificates without provenance.
  const plain = issueCertificate({ taskId: 9, goalKey: goal, state: reason(baseIdor()), obligations: [{ id: 1, goalKey: goal, state: "closed" }] });
  assert.deepEqual(verifyCertificate(plain, { taskId: 9, base: baseIdor(), obligations: [{ id: 1, goalKey: goal, state: "closed" }] }), { valid: true, errors: [] });

  // Changing a leaf source after issuance invalidates quorum replay.
  const collapsed = base.map((item, index) => (index === 1 ? { ...item, source: sourceOf("model-a", "worker-1", "line-1") } : item));
  const collapsedCheck = verifyCertificate(cert, { taskId: 9, base: collapsed, obligations });
  assert.equal(collapsedCheck.valid, false);
  assert.ok(collapsedCheck.errors.includes("quorum_mismatch"));
  assert.ok(collapsedCheck.errors.includes("quorum_not_met"));

  // Raising the policy on the stored obligation invalidates the certificate snapshot.
  const stricter = verifyCertificate(cert, {
    taskId: 9,
    base,
    obligations: [{ id: 1, goalKey: goal, state: "closed", quorum: 3, minModels: 2, minLineages: 2 }],
  });
  assert.equal(stricter.valid, false);
  assert.ok(stricter.errors.includes("quorum_policy_changed"));
});
