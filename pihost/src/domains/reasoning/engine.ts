import {
  DEFAULT_CONFLICTS,
  DEFAULT_RULES,
  PREDICATES,
  canonicalAtom,
  canonicalJson,
  claimKey,
  normalizeAtom,
  normalizeScope,
  ruleById,
  sha256,
  type Atom,
  type ConflictSpec,
  type InferenceRule,
  type Pattern,
} from "./model.ts";

/* ------------------------------------------------------------------ */
/* Closure                                                             */
/* ------------------------------------------------------------------ */

export interface ClaimSource {
  model: string;
  agent: string;
  lineage: string;
  attempt?: number | null;
  intentId?: number | null;
}

export interface ObservedClaimInput {
  atom: Atom;
  scope?: string;
  factId: number | null;
  receiptHash: string;
  intentId?: number | null;
  /** Producer provenance: which model / worker session / lineage observed the fact. */
  source?: ClaimSource | null;
}

export interface Derivation {
  ruleId: string;
  ruleVersion: number;
  premises: string[];
}

export interface ClaimRecord {
  key: string;
  atom: Atom;
  scope: string;
  origin: "observed" | "derived";
  factId: number | null;
  receiptHash: string | null;
  intentId: number | null;
  source: ClaimSource | null;
  derivations: Derivation[];
  status: "accepted" | "rejected" | "undecided";
}

export interface AttackEdge {
  attacker: string;
  target: string;
  reason: string;
}

export interface ReasoningState {
  claims: Map<string, ClaimRecord>;
  attacks: AttackEdge[];
  accepted: Set<string>;
  rejected: Set<string>;
  order: string[];
  /** Keys produced by observed input and strict (non-default-negation) rules. */
  strictKeys: Set<string>;
}

export interface ReasonOptions {
  rules?: readonly InferenceRule[];
  conflicts?: readonly ConflictSpec[];
  maxRounds?: number;
  maxDerivationsPerClaim?: number;
  maxInstancesPerRule?: number;
}

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const byKey = (a: { key: string }, b: { key: string }): number => cmp(a.key, b.key);

/** Unify a pattern against a concrete atom, extending an existing binding. */
export function matchPattern(
  pattern: Pattern,
  atom: Atom,
  binding: Readonly<Record<string, string>>,
): Record<string, string> | null {
  if (pattern.predicate !== atom.predicate) return null;
  let next: Record<string, string> | null = null;
  for (const [field, term] of Object.entries(pattern.args)) {
    const value = atom.args[field];
    if (value === undefined) return null;
    if (term.startsWith("?") && term.length > 1) {
      const name = term.slice(1);
      const bound = (next ?? binding)[name];
      if (bound !== undefined) {
        if (bound !== value) return null;
      } else {
        if (!next) next = { ...binding };
        next[name] = value;
      }
    } else if (term !== value) {
      return null;
    }
  }
  return next ?? binding;
}

function substitutePattern(pattern: Pattern, binding: Readonly<Record<string, string>>): Atom | null {
  const spec = PREDICATES[pattern.predicate];
  if (!spec) return null;
  const args: Record<string, string> = {};
  for (const field of spec.fields) {
    const term = pattern.args[field];
    if (term === undefined) return null;
    if (term.startsWith("?") && term.length > 1) {
      const value = binding[term.slice(1)];
      if (value === undefined) return null;
      args[field] = value;
    } else {
      args[field] = term;
    }
  }
  if (pattern.predicate === "sensitive" && !["normal", "sensitive", "critical"].includes(args.level ?? "")) return null;
  return { predicate: pattern.predicate, args };
}

export interface RuleInstance {
  ruleId: string;
  ruleVersion: number;
  scope: string;
  conclusion: Atom;
  premiseKeys: string[];
}

function instantiateWithBinding(
  rule: InferenceRule,
  claims: readonly ClaimRecord[],
  maxInstances: number,
  universe: readonly ClaimRecord[],
): { instance: RuleInstance; binding: Record<string, string> }[] {
  const results: { instance: RuleInstance; binding: Record<string, string> }[] = [];
  const byScope = new Map<string, ClaimRecord[]>();
  for (const claim of claims) {
    const group = byScope.get(claim.scope);
    if (group) group.push(claim);
    else byScope.set(claim.scope, [claim]);
  }
  const universeByScope = new Map<string, ClaimRecord[]>();
  for (const claim of universe) {
    const group = universeByScope.get(claim.scope);
    if (group) group.push(claim);
    else universeByScope.set(claim.scope, [claim]);
  }
  for (const scope of [...byScope.keys()].sort(cmp)) {
    const group = byScope.get(scope)!.slice().sort(byKey);
    const scopeUniverse = universeByScope.get(scope) ?? [];
    const byPredicate = new Map<string, ClaimRecord[]>();
    for (const claim of group) {
      const list = byPredicate.get(claim.atom.predicate);
      if (list) list.push(claim);
      else byPredicate.set(claim.atom.predicate, [claim]);
    }
    interface Partial {
      binding: Record<string, string>;
      premises: string[];
      used: Set<string>;
    }
    let frontier: Partial[] = [{ binding: {}, premises: [], used: new Set() }];
    for (const premise of rule.premises) {
      const candidates = byPredicate.get(premise.predicate) ?? [];
      const next: Partial[] = [];
      for (const state of frontier) {
        for (const claim of candidates) {
          if (state.used.has(claim.key)) continue;
          const binding = matchPattern(premise, claim.atom, state.binding);
          if (!binding) continue;
          const used = new Set(state.used);
          used.add(claim.key);
          next.push({ binding, premises: [...state.premises, claim.key], used });
          if (next.length >= maxInstances) break;
        }
        if (next.length >= maxInstances) break;
      }
      frontier = next;
      if (!frontier.length) break;
    }
    for (const state of frontier) {
      if (rule.guard && !rule.guard(state.binding)) continue;
      if (rule.absent?.length) {
        let blocked = false;
        for (const pattern of rule.absent) {
          if (scopeUniverse.some((other) => matchPattern(pattern, other.atom, state.binding) !== null)) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;
      }
      const conclusion = substitutePattern(rule.conclusion, state.binding);
      if (!conclusion) continue;
      results.push({
        instance: {
          ruleId: rule.id,
          ruleVersion: rule.version,
          scope,
          conclusion,
          premiseKeys: state.premises,
        },
        binding: state.binding,
      });
      if (results.length >= maxInstances) return results;
    }
  }
  return results;
}

/**
 * Instantiate one rule over the current claim set, per scope, deterministically.
 * Rules carrying `absent` patterns are skipped when the premise binding matches
 * any claim in the absence universe (defaults to the same claim set).
 */
export function instantiateRule(
  rule: InferenceRule,
  claims: readonly ClaimRecord[],
  maxInstances = 512,
  absentUniverse?: readonly ClaimRecord[],
): RuleInstance[] {
  return instantiateWithBinding(rule, claims, maxInstances, absentUniverse ?? claims).map((item) => item.instance);
}

const derivationKey = (d: Derivation): string => `${d.ruleId}@${d.ruleVersion}:${d.premises.join("|")}`;

const cleanSourceText = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.normalize("NFKC").trim().slice(0, max) : "";

export function normalizeClaimSource(source: ClaimSource | null | undefined): ClaimSource | null {
  if (!source || typeof source !== "object") return null;
  const model = cleanSourceText(source.model);
  const agent = cleanSourceText(source.agent);
  if (!model && !agent) return null;
  const lineage = cleanSourceText(source.lineage, 120) || "main";
  const attemptRaw = Number(source.attempt);
  const intentRaw = Number(source.intentId);
  return {
    model,
    agent,
    lineage,
    attempt: Number.isSafeInteger(attemptRaw) && attemptRaw >= 0 ? attemptRaw : null,
    intentId: Number.isSafeInteger(intentRaw) && intentRaw > 0 ? intentRaw : null,
  };
}

function normalizeObserved(item: ObservedClaimInput): { key: string; atom: Atom; scope: string; factId: number | null; receiptHash: string; intentId: number | null; source: ClaimSource | null } {
  const normalized = normalizeAtom(item.atom.predicate, item.atom.args, item.scope);
  const factId = Number(item.factId);
  return {
    key: claimKey(normalized.atom, normalized.scope),
    atom: canonicalAtom(normalized.atom),
    scope: normalized.scope,
    factId: Number.isSafeInteger(factId) && factId > 0 ? factId : null,
    receiptHash: typeof item.receiptHash === "string" ? item.receiptHash : "",
    intentId: Number.isSafeInteger(Number(item.intentId)) && Number(item.intentId) > 0 ? Number(item.intentId) : null,
    source: normalizeClaimSource(item.source),
  };
}

/**
 * Deterministic forward-chaining closure plus grounded acceptance over the
 * attack graph. A derived claim is accepted only when one derivation has all
 * premises accepted, and all of its attackers have been rejected.
 */
export function reason(base: readonly ObservedClaimInput[], options: ReasonOptions = {}): ReasoningState {
  const rules = options.rules ?? DEFAULT_RULES;
  const conflicts = options.conflicts ?? DEFAULT_CONFLICTS;
  const maxRounds = options.maxRounds ?? 64;
  const maxDerivations = options.maxDerivationsPerClaim ?? 8;
  const maxInstances = options.maxInstancesPerRule ?? 512;

  const claims = new Map<string, ClaimRecord>();
  const observed = base.map(normalizeObserved).sort(byKey);
  for (const item of observed) {
    const existing = claims.get(item.key);
    if (existing) {
      // First receipt wins; duplicates from another fact are not merged.
      continue;
    }
    claims.set(item.key, {
      key: item.key,
      atom: item.atom,
      scope: item.scope,
      origin: "observed",
      factId: item.factId,
      receiptHash: item.receiptHash || null,
      intentId: item.intentId,
      source: item.source,
      derivations: [],
      status: "undecided",
    });
  }

  const addDerived = (instance: RuleInstance): boolean => {
    const key = claimKey(instance.conclusion, instance.scope);
    const derivation: Derivation = {
      ruleId: instance.ruleId,
      ruleVersion: instance.ruleVersion,
      premises: instance.premiseKeys,
    };
    const existing = claims.get(key);
    if (existing) {
      if (existing.origin !== "derived") return false;
      if (existing.derivations.some((d) => derivationKey(d) === derivationKey(derivation))) return false;
      if (existing.derivations.length >= maxDerivations) return false;
      existing.derivations.push(derivation);
      return true;
    }
    claims.set(key, {
      key,
      atom: canonicalAtom(instance.conclusion),
      scope: instance.scope,
      origin: "derived",
      factId: null,
      receiptHash: null,
      intentId: null,
      source: null,
      derivations: [derivation],
      status: "undecided",
    });
    return true;
  };

  const strictRules = rules.filter((rule) => !(rule.absent?.length));
  const defaultRules = rules.filter((rule) => !!rule.absent?.length);

  // Phase A: monotone closure over strict rules (and defeasible rules without absence).
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    const snapshot = [...claims.values()].sort(byKey);
    for (const rule of strictRules) {
      for (const instance of instantiateRule(rule, snapshot, maxInstances)) {
        if (addDerived(instance)) changed = true;
      }
    }
    for (const claim of claims.values()) claim.derivations.sort((a, b) => cmp(derivationKey(a), derivationKey(b)));
    if (!changed) break;
  }
  const strictKeys = new Set(claims.keys());

  // Phase B: default negation. Absence is checked against the strict closure only,
  // so these conclusions can never feed back into their own absence conditions.
  for (const rule of defaultRules) {
    const strictSnapshot = [...claims.values()].filter((claim) => strictKeys.has(claim.key)).sort(byKey);
    if (!strictSnapshot.length) continue;
    for (const item of instantiateWithBinding(rule, strictSnapshot, maxInstances, strictSnapshot)) {
      addDerived(item.instance);
    }
  }
  for (const claim of claims.values()) claim.derivations.sort((a, b) => cmp(derivationKey(a), derivationKey(b)));

  // Attacks: per scope, every conflict pattern pair produces mutual attacks.
  const attackSet = new Map<string, AttackEdge>();
  const scopes = new Map<string, ClaimRecord[]>();
  for (const claim of claims.values()) {
    const group = scopes.get(claim.scope);
    if (group) group.push(claim);
    else scopes.set(claim.scope, [claim]);
  }
  const addAttack = (attacker: string, target: string, reason: string): void => {
    if (attacker === target) return;
    const key = `${attacker}>${target}:${reason}`;
    if (!attackSet.has(key)) attackSet.set(key, { attacker, target, reason });
  };
  for (const group of scopes.values()) {
    const sorted = group.slice().sort(byKey);
    for (const spec of conflicts) {
      const left = sorted.filter((c) => c.atom.predicate === spec.a.predicate);
      const right = sorted.filter((c) => c.atom.predicate === spec.b.predicate);
      for (const ca of left) {
        const bindA = matchPattern(spec.a, ca.atom, {});
        if (!bindA) continue;
        for (const cb of right) {
          if (ca.key === cb.key) continue;
          const binding = matchPattern(spec.b, cb.atom, bindA);
          if (!binding) continue;
          if (spec.guard && !spec.guard(binding)) continue;
          addAttack(ca.key, cb.key, spec.reason);
          if (spec.direction !== "a-to-b") addAttack(cb.key, ca.key, spec.reason);
        }
      }
    }
  }
  const attacks = [...attackSet.values()].sort(
    (a, b) => cmp(a.attacker, b.attacker) || cmp(a.target, b.target) || cmp(a.reason, b.reason),
  );
  const attackersOf = new Map<string, string[]>();
  for (const edge of attacks) {
    const list = attackersOf.get(edge.target);
    if (list) list.push(edge.attacker);
    else attackersOf.set(edge.target, [edge.attacker]);
  }

  const keys = [...claims.keys()].sort(cmp);
  const accepted = new Set<string>();
  const rejected = new Set<string>();
  const order: string[] = [];
  for (let round = 0; round < keys.length + 2; round++) {
    let changed = false;
    for (const key of keys) {
      if (!rejected.has(key) && (attackersOf.get(key) ?? []).some((a) => accepted.has(a))) {
        rejected.add(key);
        changed = true;
      }
    }
    for (const key of keys) {
      if (accepted.has(key) || rejected.has(key)) continue;
      const claim = claims.get(key)!;
      const supported =
        claim.origin === "observed" || claim.derivations.some((d) => d.premises.every((p) => accepted.has(p)));
      if (!supported) continue;
      const attackers = attackersOf.get(key) ?? [];
      if (!attackers.every((a) => rejected.has(a))) continue;
      accepted.add(key);
      order.push(key);
      changed = true;
    }
    if (!changed) break;
  }
  for (const key of keys) {
    const claim = claims.get(key)!;
    claim.status = accepted.has(key) ? "accepted" : rejected.has(key) ? "rejected" : "undecided";
  }
  return { claims, attacks, accepted, rejected, order, strictKeys };
}

/** Re-run a single rule on concrete premise atoms; used by derivation checks and proof replay. */
export function applyRule(
  rule: InferenceRule,
  premises: readonly { atom: Atom; scope: string }[],
  universe: readonly { atom: Atom; scope: string }[] = [],
): Atom | null {
  if (premises.length !== rule.premises.length) return null;
  if (!premises.length) return null;
  const scope = normalizeScope(premises[0]!.scope);
  let binding: Record<string, string> = {};
  for (let i = 0; i < rule.premises.length; i++) {
    const premise = premises[i]!;
    if (normalizeScope(premise.scope) !== scope) return null;
    const next = matchPattern(rule.premises[i]!, premise.atom, binding);
    if (!next) return null;
    binding = next;
  }
  if (rule.guard && !rule.guard(binding)) return null;
  if (rule.absent?.length) {
    // Fail closed when no absence universe is supplied: an unverifiable default cannot be replayed.
    if (!universe.length) return null;
    for (const pattern of rule.absent) {
      for (const other of universe) {
        if (normalizeScope(other.scope) !== scope) continue;
        if (matchPattern(pattern, other.atom, binding) !== null) return null;
      }
    }
  }
  const conclusion = substitutePattern(rule.conclusion, binding);
  return conclusion ? canonicalAtom(conclusion) : null;
}

/** Strict-closure atoms (observed + strict derivations), used as the absence universe on replay. */
export function strictUniverse(state: ReasoningState): { atom: Atom; scope: string }[] {
  const atoms: { atom: Atom; scope: string }[] = [];
  for (const key of [...state.strictKeys].sort(cmp)) {
    const claim = state.claims.get(key);
    if (claim) atoms.push({ atom: claim.atom, scope: claim.scope });
  }
  return atoms;
}

export function strictClaimList(state: ReasoningState): ClaimRecord[] {
  const list: ClaimRecord[] = [];
  for (const key of [...state.strictKeys].sort(cmp)) {
    const claim = state.claims.get(key);
    if (claim) list.push(claim);
  }
  return list;
}

/* ------------------------------------------------------------------ */
/* Proof obligations, trees and certificates                           */
/* ------------------------------------------------------------------ */

export class ProofError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProofError";
    this.code = code;
  }
}

export interface ProofLeaf {
  type: "leaf";
  claimKey: string;
  predicate: string;
  args: Record<string, string>;
  scope: string;
  factId: number;
  receiptHash: string;
}

export interface ProofDerived {
  type: "derived";
  claimKey: string;
  predicate: string;
  args: Record<string, string>;
  scope: string;
  ruleId: string;
  ruleVersion: number;
  premises: ProofNode[];
}

export type ProofNode = ProofLeaf | ProofDerived;

const proofAtom = (node: ProofNode): { atom: Atom; scope: string } => ({
  atom: { predicate: node.predicate, args: node.args },
  scope: node.scope,
});

function sameAtom(a: Atom, b: Atom): boolean {
  return a.predicate === b.predicate && canonicalJson(canonicalAtom(a)) === canonicalJson(canonicalAtom(b));
}

export interface BuildProofOptions {
  rules?: readonly InferenceRule[];
}

/** Build the smallest deterministic proof tree for an accepted claim. */
export function buildProof(state: ReasoningState, goalKey: string, options: BuildProofOptions = {}): ProofNode {
  const rules = options.rules ?? DEFAULT_RULES;
  if (!state.claims.has(goalKey)) throw new ProofError("unknown_claim", `主张 ${goalKey} 不在当前推理状态中`);
  if (!state.accepted.has(goalKey))
    throw new ProofError(
      state.rejected.has(goalKey) ? "goal_rejected" : "goal_not_accepted",
      `主张 ${goalKey} 未通过 grounded 论证：${state.claims.get(goalKey)!.status}`,
    );
  const universe = strictUniverse(state);
  const visiting = new Set<string>();
  const walk = (key: string): ProofNode => {
    if (visiting.has(key)) throw new ProofError("cyclic_support", `检测到循环依赖：${key}`);
    const claim = state.claims.get(key);
    if (!claim) throw new ProofError("unknown_claim", `主张 ${key} 不存在`);
    if (!state.accepted.has(key)) throw new ProofError("premise_not_accepted", `前提 ${key} 未被接受`);
    visiting.add(key);
    try {
      if (claim.origin === "observed") {
        if (!claim.factId || !claim.receiptHash)
          throw new ProofError("missing_receipt", `观察主张 ${key} 缺少事实回执绑定，不能作为证明叶子`);
        return {
          type: "leaf",
          claimKey: key,
          predicate: claim.atom.predicate,
          args: { ...claim.atom.args },
          scope: claim.scope,
          factId: claim.factId,
          receiptHash: claim.receiptHash,
        };
      }
      let lastError: ProofError | null = null;
      for (const derivation of claim.derivations) {
        if (!derivation.premises.every((p) => state.accepted.has(p))) continue;
        const rule = rules.find((r) => r.id === derivation.ruleId && r.version === derivation.ruleVersion);
        if (!rule) continue;
        try {
          const premises = derivation.premises.map(walk);
          const applied = applyRule(rule, premises.map(proofAtom), universe);
          if (!applied || !sameAtom(applied, claim.atom)) continue;
          return {
            type: "derived",
            claimKey: key,
            predicate: claim.atom.predicate,
            args: { ...claim.atom.args },
            scope: claim.scope,
            ruleId: derivation.ruleId,
            ruleVersion: derivation.ruleVersion,
            premises,
          };
        } catch (error) {
          if (error instanceof ProofError) {
            lastError = error;
            continue;
          }
          throw error;
        }
      }
      throw lastError ?? new ProofError("unsupported_claim", `派生主张 ${key} 没有可重放的推导`);
    } finally {
      visiting.delete(key);
    }
  };
  return walk(goalKey);
}

/* ------------------------------------------------------------------ */
/* Independent-source quorum                                           */
/* ------------------------------------------------------------------ */

export interface QuorumPolicy {
  k: number;
  minModels: number;
  minLineages: number;
}

export const DEFAULT_QUORUM: QuorumPolicy = { k: 1, minModels: 1, minLineages: 1 };

export interface QuorumSnapshot extends QuorumPolicy {
  /** Distinct (model, worker session) pairs among proof leaves. */
  votes: number;
  models: string[];
  lineages: string[];
  unprovenanced: number;
}

/** Unique claim keys of all observed leaves in a proof tree, sorted deterministically. */
export function collectLeafKeys(proof: ProofNode): string[] {
  const keys = new Set<string>();
  const visit = (node: ProofNode): void => {
    if (!node || typeof node !== "object") return;
    if (node.type === "leaf") {
      if (typeof node.claimKey === "string" && node.claimKey) keys.add(node.claimKey);
      return;
    }
    for (const premise of node.premises ?? []) visit(premise);
  };
  visit(proof);
  return [...keys].sort(cmp);
}

/**
 * Count independent sources over the proof leaves. The same model in the same
 * worker session counts once regardless of how many facts it produced; a
 * different session or a different model adds a vote.
 */
export function quorumSnapshot(
  state: ReasoningState,
  proof: ProofNode,
  policy: QuorumPolicy = DEFAULT_QUORUM,
): QuorumSnapshot {
  const k = Math.max(1, Math.floor(Number(policy.k) || 1));
  const minModels = Math.max(1, Math.floor(Number(policy.minModels) || 1));
  const minLineages = Math.max(1, Math.floor(Number(policy.minLineages) || 1));
  const votes = new Set<string>();
  const models = new Set<string>();
  const lineages = new Set<string>();
  let unprovenanced = 0;
  for (const key of collectLeafKeys(proof)) {
    const claim = state.claims.get(key);
    const source = claim?.origin === "observed" ? claim.source : null;
    if (!source || !source.model || !source.agent) {
      unprovenanced++;
      continue;
    }
    votes.add(`${source.model}\u0000${source.agent}`);
    models.add(source.model);
    if (source.lineage) lineages.add(source.lineage);
  }
  return {
    k,
    minModels,
    minLineages,
    votes: votes.size,
    models: [...models].sort(cmp),
    lineages: [...lineages].sort(cmp),
    unprovenanced,
  };
}

/** Throws a ProofError when the configured independence requirements are not met. */
export function enforceQuorum(snapshot: QuorumSnapshot): void {
  if (snapshot.k <= 1 && snapshot.minModels <= 1 && snapshot.minLineages <= 1) return;
  if (snapshot.unprovenanced > 0)
    throw new ProofError(
      "provenance_missing",
      `有 ${snapshot.unprovenanced} 个证明叶子缺少来源（模型/会话）信息，无法满足独立复核配额`,
    );
  if (snapshot.votes < snapshot.k)
    throw new ProofError(
      "quorum_not_met",
      `独立来源仅 ${snapshot.votes} 票，少于要求的 ${snapshot.k} 票（同模型同会话只计 1 票）`,
    );
  if (snapshot.models.length < snapshot.minModels)
    throw new ProofError(
      "model_diversity_insufficient",
      `仅 ${snapshot.models.length} 个不同模型，少于要求的 ${snapshot.minModels} 个`,
    );
  if (snapshot.lineages.length < snapshot.minLineages)
    throw new ProofError(
      "lineage_diversity_insufficient",
      `仅 ${snapshot.lineages.length} 条不同血缘，少于要求的 ${snapshot.minLineages} 条`,
    );
}

export interface ObligationRecord {
  id: number;
  goalKey: string;
  state: "open" | "closed" | "waived" | string;
  quorum?: number;
  minModels?: number;
  minLineages?: number;
}

export interface CertificateObligation {
  obligationId: number;
  goalKey: string;
  state: "closed" | "waived";
}

export interface ConvergenceCertificate {
  version: 1;
  taskId: number;
  goalKey: string;
  scope: string;
  issuedAt: string;
  verifier: string;
  proof: ProofNode;
  acceptedKeys: string[];
  obligations: CertificateObligation[];
  quorum: QuorumSnapshot;
  digest: string;
}

export const CERTIFICATE_VERIFIER = "gatyusha-reasoning/1";

type CertificateBody = Omit<ConvergenceCertificate, "digest">;

function bodyDigest(body: CertificateBody): string {
  return sha256(canonicalJson(body));
}

export interface IssueCertificateInput {
  taskId: number;
  goalKey: string;
  state: ReasoningState;
  obligations: readonly ObligationRecord[];
  now?: Date;
  rules?: readonly InferenceRule[];
  verifier?: string;
  quorum?: QuorumPolicy;
}

/** Issue a convergence certificate. Every open obligation or missing receipt blocks issuance. */
export function issueCertificate(input: IssueCertificateInput): ConvergenceCertificate {
  const claim = input.state.claims.get(input.goalKey);
  if (!claim) throw new ProofError("unknown_claim", "目标主张不在当前推理状态中");
  if (!input.state.accepted.has(input.goalKey))
    throw new ProofError("goal_not_accepted", `目标主张未通过 grounded 论证：${claim.status}`);
  const openObligations = input.obligations.filter((o) => o.state !== "closed" && o.state !== "waived");
  if (openObligations.length)
    throw new ProofError("obligation_open", `仍有 ${openObligations.length} 项证明义务未关闭`);
  const goalObligation = input.obligations.find((o) => o.goalKey === input.goalKey);
  if (!goalObligation) throw new ProofError("obligation_missing", "收敛前必须先为目标登记证明义务并关闭它");
  const proof = buildProof(input.state, input.goalKey, { rules: input.rules });
  const quorum = quorumSnapshot(input.state, proof, input.quorum ?? DEFAULT_QUORUM);
  enforceQuorum(quorum);
  const body: CertificateBody = {
    version: 1,
    taskId: input.taskId,
    goalKey: input.goalKey,
    scope: claim.scope,
    issuedAt: (input.now ?? new Date()).toISOString(),
    verifier: input.verifier ?? CERTIFICATE_VERIFIER,
    proof,
    quorum,
    acceptedKeys: [...input.state.accepted].sort(cmp),
    obligations: input.obligations
      .map((o) => ({
        obligationId: o.id,
        goalKey: o.goalKey,
        state: (o.state === "waived" ? "waived" : "closed") as "closed" | "waived",
      }))
      .sort((a, b) => a.obligationId - b.obligationId),
  };
  return { ...body, digest: bodyDigest(body) };
}

export interface VerifyCertificateStore {
  taskId: number;
  base: readonly ObservedClaimInput[];
  obligations?: readonly ObligationRecord[];
  rules?: readonly InferenceRule[];
  conflicts?: readonly ConflictSpec[];
}

export interface VerifyResult {
  valid: boolean;
  errors: string[];
}

export function policyOfObligation(item: {
  quorum?: number | null;
  minModels?: number | null;
  minLineages?: number | null;
}): QuorumPolicy {
  const clamp = (value: unknown): number => Math.max(1, Math.min(8, Math.floor(Number(value) || 1)));
  return { k: clamp(item.quorum), minModels: clamp(item.minModels), minLineages: clamp(item.minLineages) };
}

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

/**
 * Independent offline replay. It recomputes closure and grounded acceptance
 * from observed leaves, re-applies every rule, and checks that each leaf is
 * bound to a fact receipt and that no obligation remains open.
 */
export function verifyCertificate(cert: ConvergenceCertificate, store: VerifyCertificateStore): VerifyResult {
  const errors: string[] = [];
  const fail = (code: string): void => {
    errors.push(code);
  };
  if (!cert || typeof cert !== "object") return { valid: false, errors: ["invalid_certificate"] };
  if (cert.version !== 1) fail("unsupported_version");
  if (cert.taskId !== store.taskId) fail("task_mismatch");
  const { digest, ...body } = cert;
  if (typeof digest !== "string" || bodyDigest(body as CertificateBody) !== digest) fail("digest_mismatch");
  if (typeof cert.goalKey !== "string" || !cert.goalKey) {
    fail("missing_goal");
    return { valid: false, errors };
  }

  let state: ReasoningState;
  try {
    state = reason(store.base, { rules: store.rules, conflicts: store.conflicts });
  } catch (error) {
    return { valid: false, errors: [...errors, `reasoning_failed:${String(error)}`] };
  }
  if (!state.accepted.has(cert.goalKey)) fail(state.rejected.has(cert.goalKey) ? "goal_rejected" : "goal_not_accepted");
  if (!Array.isArray(cert.acceptedKeys) || !sameStringList(cert.acceptedKeys, [...state.accepted].sort(cmp)))
    fail("accepted_set_mismatch");

  const universe = strictUniverse(state);
  const seen = new Set<string>();
  const walk = (node: ProofNode, path: Set<string>): void => {
    if (!node || typeof node !== "object" || typeof node.claimKey !== "string") {
      fail("malformed_node");
      return;
    }
    if (path.has(node.claimKey)) {
      fail("cyclic_proof");
      return;
    }
    if (seen.has(node.claimKey)) {
      // A DAG may reuse a premise; the shared node still has to be valid, and
      // it was checked on first visit. Stop here to keep replay polynomial.
      return;
    }
    seen.add(node.claimKey);
    path.add(node.claimKey);
    try {
      const atom: Atom = { predicate: node.predicate, args: node.args };
      if (!PREDICATES[node.predicate]) {
        fail("unknown_predicate");
        return;
      }
      let computedKey: string;
      try {
        computedKey = claimKey(atom, node.scope);
      } catch {
        fail("invalid_atom");
        return;
      }
      if (computedKey !== node.claimKey) fail("claim_key_mismatch");
      const claim = state.claims.get(node.claimKey);
      if (!claim) {
        fail("unknown_claim");
        return;
      }
      if (!state.accepted.has(node.claimKey)) fail("node_not_accepted");
      if (node.type === "leaf") {
        if (claim.origin !== "observed") fail("leaf_not_observed");
        if (!Number.isSafeInteger(node.factId) || node.factId <= 0 || !node.receiptHash) fail("leaf_missing_receipt");
        if (claim.factId !== node.factId || claim.receiptHash !== node.receiptHash) fail("leaf_receipt_mismatch");
        return;
      }
      if (claim.origin !== "derived") fail("derived_claim_is_observed");
      if (!Array.isArray(node.premises) || !node.premises.length) {
        fail("empty_premises");
        return;
      }
      for (const premise of node.premises) walk(premise, path);
      const rule = (store.rules ?? DEFAULT_RULES).find((r) => r.id === node.ruleId && r.version === node.ruleVersion);
      if (!rule) {
        fail("unknown_rule");
        return;
      }
      const applied = applyRule(rule, node.premises.map(proofAtom), universe);
      if (!applied || !sameAtom(applied, atom)) fail("rule_replay_mismatch");
      const recorded = claim.derivations.find(
        (d) =>
          d.ruleId === node.ruleId &&
          d.ruleVersion === node.ruleVersion &&
          sameStringList(d.premises, node.premises.map((p) => p.claimKey)),
      );
      if (!recorded) fail("derivation_not_recorded");
    } finally {
      path.delete(node.claimKey);
    }
  };
  walk(cert.proof, new Set());

  if (!cert.quorum || typeof cert.quorum !== "object") {
    fail("missing_quorum");
  } else {
    try {
      const recomputed = quorumSnapshot(state, cert.proof, {
        k: Number(cert.quorum.k),
        minModels: Number(cert.quorum.minModels),
        minLineages: Number(cert.quorum.minLineages),
      });
      if (canonicalJson(recomputed) !== canonicalJson(cert.quorum)) fail("quorum_mismatch");
      enforceQuorum(recomputed);
    } catch (error) {
      fail(error instanceof ProofError ? error.code : "quorum_invalid");
    }
  }

  if (!Array.isArray(cert.obligations)) {
    fail("missing_obligations");
  } else {
    for (const obligation of cert.obligations) {
      if (obligation.state !== "closed" && obligation.state !== "waived") fail("obligation_not_closed");
    }
    if (store.obligations) {
      const open = store.obligations.filter((o) => o.state !== "closed" && o.state !== "waived");
      if (open.length) fail("open_obligations_present");
      for (const current of store.obligations) {
        const snapshot = cert.obligations.find((o) => o.obligationId === current.id);
        if (!snapshot) fail("obligation_not_snapshotted");
        else if (snapshot.state !== current.state) fail("obligation_state_changed");
        else if (snapshot.goalKey !== current.goalKey) fail("obligation_goal_mismatch");
        else if (cert.quorum && typeof cert.quorum === "object" && current.goalKey === cert.goalKey) {
          const policy = policyOfObligation(current);
          if (cert.quorum.k !== policy.k || cert.quorum.minModels !== policy.minModels || cert.quorum.minLineages !== policy.minLineages)
            fail("quorum_policy_changed");
        }
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

/** Compact status projection used by tools and gates. */
export function summarizeState(state: ReasoningState): {
  counts: { total: number; observed: number; derived: number; accepted: number; rejected: number; undecided: number };
  accepted: { key: string; predicate: string; args: Record<string, string>; scope: string; origin: string }[];
} {
  const counts = { total: state.claims.size, observed: 0, derived: 0, accepted: 0, rejected: 0, undecided: 0 };
  const accepted: { key: string; predicate: string; args: Record<string, string>; scope: string; origin: string }[] = [];
  for (const claim of state.claims.values()) {
    if (claim.origin === "observed") counts.observed++;
    else counts.derived++;
    if (claim.status === "accepted") {
      counts.accepted++;
      accepted.push({ key: claim.key, predicate: claim.atom.predicate, args: claim.atom.args, scope: claim.scope, origin: claim.origin });
    } else if (claim.status === "rejected") counts.rejected++;
    else counts.undecided++;
  }
  accepted.sort((a, b) => cmp(a.key, b.key));
  return { counts, accepted };
}
