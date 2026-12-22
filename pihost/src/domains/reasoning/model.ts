import { createHash } from "node:crypto";

/**
 * Typed proposition layer for chained reasoning.
 *
 * The model is deliberately closed: predicates and rule patterns are owned by
 * the host. A worker may only submit an observed atom bound to a real fact or
 * instantiate a catalogued rule; the host computes every conclusion itself.
 */

export type AtomArgs = Record<string, string>;

export interface Atom {
  predicate: string;
  args: AtomArgs;
}

export interface PredicateSpec {
  fields: readonly string[];
  description: string;
}

/** Host-owned predicate dictionary. Field order defines canonical form. */
export const PREDICATES: Record<string, PredicateSpec> = {
  access: { fields: ["actor", "resource", "action"], description: "observed response: actor reached resource with action" },
  belongs: { fields: ["resource", "tenant"], description: "observed ownership: resource belongs to tenant" },
  member: { fields: ["actor", "tenant"], description: "observed identity context: actor is member of tenant" },
  role_grant: { fields: ["actor", "role"], description: "observed authorization: actor holds role" },
  role_allows: { fields: ["role", "action"], description: "observed policy: role permits action" },
  cross_tenant_access: { fields: ["actor", "resource", "action"], description: "derived: access crosses a tenant boundary" },
  authorized_access: { fields: ["actor", "resource", "action"], description: "derived/observed: access is covered by a role grant" },
  idor: { fields: ["actor", "resource", "action"], description: "derived: object-level authorization failure" },
  sensitive: { fields: ["resource", "level"], description: "observed classification of the resource" },
  high_impact: { fields: ["actor", "resource", "action"], description: "derived: cross-tenant access to a sensitive resource" },
  public_resource: { fields: ["resource"], description: "observed: resource is intentionally public" },
  unauthorized_access: { fields: ["actor", "resource", "action"], description: "derived (defeasible default): access with no authorized_access or public_resource covering it" },
  value: { fields: ["entity", "attribute", "value"], description: "generic observed attribute value for conflict checks" },
};

export const SENSITIVE_LEVELS = ["normal", "sensitive", "critical"] as const;

/** Pattern value: \"?name\" binds a variable, everything else is a literal. */
export interface Pattern {
  predicate: string;
  args: Record<string, string>;
}

export interface InferenceRule {
  id: string;
  version: number;
  kind: "strict" | "defeasible";
  premises: readonly Pattern[];
  conclusion: Pattern;
  /**
   * Default negation (only valid on `defeasible` rules): the rule fires only
   * when no claim in the strict closure (same scope) matches any pattern here
   * under the premise binding.
   */
  absent?: readonly Pattern[];
  /** Structural guard over bound variables; evaluated by the host only. */
  guard?: (binding: Readonly<Record<string, string>>) => boolean;
  description: string;
}

export interface ConflictSpec {
  a: Pattern;
  b: Pattern;
  /** "a-to-b": a attacks b; "both": mutual attack. Defaults to both. */
  direction?: "a-to-b" | "both";
  reason: string;
  guard?: (binding: Readonly<Record<string, string>>) => boolean;
}

export const DEFAULT_RULES: readonly InferenceRule[] = [
  {
    id: "R-CROSS-TENANT",
    version: 1,
    kind: "strict",
    premises: [
      { predicate: "access", args: { actor: "?a", resource: "?r", action: "?x" } },
      { predicate: "belongs", args: { resource: "?r", tenant: "?owner" } },
      { predicate: "member", args: { actor: "?a", tenant: "?actorTenant" } },
    ],
    conclusion: { predicate: "cross_tenant_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    guard: (b) => b.owner !== b.actorTenant,
    description: "access + ownership + membership where owner tenant differs from actor tenant",
  },
  {
    id: "R-IDOR",
    version: 1,
    kind: "strict",
    premises: [{ predicate: "cross_tenant_access", args: { actor: "?a", resource: "?r", action: "?x" } }],
    conclusion: { predicate: "idor", args: { actor: "?a", resource: "?r", action: "?x" } },
    description: "cross-tenant access is an object-level authorization failure",
  },
  {
    id: "R-AUTHORIZED",
    version: 1,
    kind: "strict",
    premises: [
      { predicate: "access", args: { actor: "?a", resource: "?r", action: "?x" } },
      { predicate: "role_grant", args: { actor: "?a", role: "?role" } },
      { predicate: "role_allows", args: { role: "?role", action: "?x" } },
    ],
    conclusion: { predicate: "authorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    description: "role grant covers the observed action, defeating the boundary failure",
  },
  {
    id: "R-HIGH-IMPACT",
    version: 1,
    kind: "strict",
    premises: [
      { predicate: "idor", args: { actor: "?a", resource: "?r", action: "?x" } },
      { predicate: "sensitive", args: { resource: "?r", level: "?level" } },
    ],
    conclusion: { predicate: "high_impact", args: { actor: "?a", resource: "?r", action: "?x" } },
    guard: (b) => b.level === "sensitive" || b.level === "critical",
    description: "cross-tenant object access to a sensitive or critical resource",
  },
  {
    id: "R-DEFAULT-UNAUTHORIZED",
    version: 1,
    kind: "defeasible",
    premises: [{ predicate: "access", args: { actor: "?a", resource: "?r", action: "?x" } }],
    absent: [
      { predicate: "authorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
      { predicate: "public_resource", args: { resource: "?r" } },
    ],
    conclusion: { predicate: "unauthorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    description: "defeasible default: observed access with no derivable authorization and no public status is presumed unauthorized",
  },
];

export const DEFAULT_CONFLICTS: readonly ConflictSpec[] = [
  {
    a: { predicate: "authorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    b: { predicate: "cross_tenant_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    direction: "a-to-b",
    reason: "authorized_access_defeats_boundary_failure",
  },
  {
    a: { predicate: "authorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    b: { predicate: "idor", args: { actor: "?a", resource: "?r", action: "?x" } },
    direction: "a-to-b",
    reason: "authorized_access_defeats_idor",
  },
  {
    a: { predicate: "public_resource", args: { resource: "?r" } },
    b: { predicate: "idor", args: { actor: "?a", resource: "?r", action: "?x" } },
    direction: "a-to-b",
    reason: "public_resource_defeats_idor",
  },
  {
    a: { predicate: "authorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    b: { predicate: "unauthorized_access", args: { actor: "?a", resource: "?r", action: "?x" } },
    direction: "a-to-b",
    reason: "authorized_access_defeats_unauthorized_default",
  },
  {
    a: { predicate: "value", args: { entity: "?e", attribute: "?k", value: "?v1" } },
    b: { predicate: "value", args: { entity: "?e", attribute: "?k", value: "?v2" } },
    reason: "same_attribute_conflicting_values",
    guard: (b) => b.v1 !== b.v2,
  },
];

export class ReasoningInputError extends Error {
  readonly code: string;
  constructor(message: string, code = "invalid_claim") {
    super(message);
    this.name = "ReasoningInputError";
    this.code = code;
  }
}

const clean = (value: unknown, max = 200): string =>
  typeof value === "string" ? value.normalize("NFKC").trim().replace(/\s+/g, " ").slice(0, max) : "";

export function normalizeScope(scope: unknown): string {
  const value = clean(scope, 300);
  return value || "default";
}

export function normalizeAtom(predicate: unknown, args: unknown, scope?: unknown): { atom: Atom; scope: string } {
  const name = typeof predicate === "string" ? predicate.trim().toLowerCase() : "";
  const spec = PREDICATES[name];
  if (!spec) throw new ReasoningInputError(`未知谓词 ${String(predicate)}；可用谓词：${Object.keys(PREDICATES).join(", ")}`);
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new ReasoningInputError("args 必须是对象");
  const raw = args as Record<string, unknown>;
  const normalized: AtomArgs = {};
  for (const field of spec.fields) {
    const value = raw[field];
    if (typeof value !== "string" || !value.trim()) throw new ReasoningInputError(`谓词 ${name} 需要非空字符串字段 ${field}`);
    const text = clean(value, 300);
    if (!text) throw new ReasoningInputError(`谓词 ${name} 的字段 ${field} 不能为空`);
    normalized[field] = text;
  }
  const allowed = new Set(spec.fields);
  for (const key of Object.keys(raw)) if (!allowed.has(key)) throw new ReasoningInputError(`谓词 ${name} 不支持字段 ${key}`);
  if (name === "sensitive" && !(SENSITIVE_LEVELS as readonly string[]).includes(normalized.level!))
    throw new ReasoningInputError(`sensitive.level 必须是 ${SENSITIVE_LEVELS.join("/")}`);
  return { atom: { predicate: name, args: normalized }, scope: normalizeScope(scope) };
}

export function canonicalAtom(atom: Atom): Atom {
  const spec = PREDICATES[atom.predicate];
  if (!spec) throw new ReasoningInputError(`未知谓词 ${atom.predicate}`);
  const args: AtomArgs = {};
  for (const field of spec.fields) args[field] = atom.args[field] ?? "";
  return { predicate: atom.predicate, args };
}

/** Stable canonical JSON: object keys are emitted in sorted order at every depth. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(",")}}`;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function claimKey(atom: Atom, scope: string): string {
  const canonical = canonicalAtom(atom);
  return sha256(canonicalJson({ scope: normalizeScope(scope), predicate: canonical.predicate, args: canonical.args }));
}

export function claimLabel(atom: Atom, scope?: string): string {
  const canonical = canonicalAtom(atom);
  const fields = canonical.args;
  const inner = Object.keys(fields)
    .map((key) => `${key}=${fields[key]}`)
    .join(", ");
  return `${canonical.predicate}(${inner})${scope ? ` @ ${normalizeScope(scope)}` : ""}`;
}

export function isVariable(term: string): boolean {
  return term.startsWith("?") && term.length > 1;
}

export function ruleById(id: string, rules: readonly InferenceRule[] = DEFAULT_RULES): InferenceRule | undefined {
  return rules.find((rule) => rule.id === id);
}

/** Validate a pattern is coherent against the predicate dictionary. */
export function validatePattern(pattern: Pattern): void {
  const spec = PREDICATES[pattern.predicate];
  if (!spec) throw new ReasoningInputError(`规则模式引用了未知谓词 ${pattern.predicate}`);
  const keys = Object.keys(pattern.args);
  if (keys.length !== spec.fields.length || spec.fields.some((field) => !(field in pattern.args)))
    throw new ReasoningInputError(`规则模式 ${pattern.predicate} 字段不匹配`);
}

export function ruleCatalog(): readonly InferenceRule[] {
  return DEFAULT_RULES;
}

/** Static catalog invariants: patterns fit the dictionary and only defeasible rules use `absent`. */
export function validateRuleCatalog(rules: readonly InferenceRule[] = DEFAULT_RULES): void {
  for (const rule of rules) {
    if (rule.absent?.length && rule.kind !== "defeasible")
      throw new ReasoningInputError(`规则 ${rule.id} 使用缺省否定前件但 kind 不是 defeasible`);
    validatePattern(rule.conclusion);
    for (const premise of rule.premises) validatePattern(premise);
    for (const absent of rule.absent ?? []) validatePattern(absent);
  }
}
