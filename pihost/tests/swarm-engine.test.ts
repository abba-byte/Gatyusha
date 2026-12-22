import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SWARM_DEFAULTS,
  allocateScouts,
  deposit,
  evaporate,
  rankCandidates,
  recordVisit,
  ucbScore,
  type LineageState,
  type SwarmOptions,
} from "../src/domains/swarm/pheromone.ts";
import { PopulationManager, rosterFromPlan } from "../src/domains/swarm/population.ts";
import { ScoutPool } from "../src/domains/swarm/scout-pool.ts";

const options: SwarmOptions = { ...SWARM_DEFAULTS, evaporationSeconds: 600, totalScouts: 6, maxScouts: 8 };
const lineage = (id: string, patch: Partial<LineageState> = {}): LineageState => ({
  lineageId: id,
  viewpoint: "general",
  pheromone: 0,
  visits: 0,
  yields: 0,
  scouts: 1,
  lastActiveAt: 0,
  ...patch,
});

test("pheromone evaporates by half-life and deposit clamps", () => {
  const state = lineage("a", { pheromone: 8, lastActiveAt: 0 });
  const half = evaporate(state, 600 * 1000, options);
  assert.ok(Math.abs(half.pheromone - 4) < 1e-6);
  const full = evaporate(state, 1200 * 1000, options);
  assert.ok(Math.abs(full.pheromone - 2) < 1e-6);
  assert.equal(evaporate(state, -5000, options).pheromone, 8);

  let hot = lineage("hot");
  for (let i = 0; i < 50; i++) hot = deposit(hot, 1000, options);
  assert.equal(hot.pheromone, options.maxPheromone);
  assert.equal(deposit(hot, NaN, options).pheromone, options.maxPheromone);
  assert.equal(recordVisit(hot, 10).visits, 1);
});

test("ucb prefers unvisited and high-pheromone lineages", () => {
  const fresh = lineage("fresh", { pheromone: 0, visits: 0 });
  const stale = lineage("stale", { pheromone: 0, visits: 20 });
  assert.ok(ucbScore(fresh, 20, options) > ucbScore(stale, 20, options));

  const hot = lineage("hot", { pheromone: 5, visits: 10 });
  const cold = lineage("cold", { pheromone: 1, visits: 10 });
  assert.ok(ucbScore(hot, 20, options) > ucbScore(cold, 20, options));
});

test("allocateScouts respects capacity, floors and max cap deterministically", () => {
  const lineages = [
    lineage("hot", { pheromone: 12, visits: 4, scouts: 1 }),
    lineage("warm", { pheromone: 3, visits: 4, scouts: 1 }),
    lineage("cold", { pheromone: 0, visits: 2, scouts: 1 }),
  ];
  const plan = allocateScouts(lineages, 9, options);
  const values = Object.values(plan.allocation);
  assert.equal(values.reduce((a, b) => a + b, 0), 9);
  for (const value of values) {
    assert.ok(value >= options.minScouts && value <= options.maxScouts);
  }
  assert.ok(plan.allocation.hot! > plan.allocation.cold!);
  assert.deepEqual(allocateScouts(lineages, 9, options), plan);

  // Capacity below lineage count keeps only the top lineages staffed.
  const squeezed = allocateScouts(lineages, 2, options);
  assert.equal(Object.values(squeezed.allocation).reduce((a, b) => a + b, 0), 2);
  assert.equal(squeezed.allocation.hot, 1);
  assert.equal(squeezed.allocation.warm, 1);
  assert.equal(squeezed.allocation.cold, 0);

  // maxScouts is a hard cap.
  const capped = allocateScouts([lineage("only", { pheromone: 100 })], 32, { ...options, maxScouts: 8 });
  assert.equal(capped.allocation.only, 8);
});

test("PopulationManager evaporates, rewards, and plans spawn/retire", () => {
  const manager = new PopulationManager(options, () => 0);
  manager.ensure("alpha", "identity", 0);
  manager.ensure("beta", "logic", 0);
  for (let i = 0; i < 5; i++) manager.visit("alpha", 0);
  for (let i = 0; i < 5; i++) manager.visit("beta", 0);
  manager.reward("alpha", 4, 0);

  const first = manager.plan(6, 0);
  assert.equal(first.totalScouts, 6);
  assert.ok(first.allocation.alpha! > first.allocation.beta!);
  assert.deepEqual(first.spawn.map((s) => s.lineageId), ["alpha"]);
  assert.equal(first.retire.length, 0);

  // After enough time alpha's trail decays; the plan can reverse.
  const later = manager.plan(2, 600 * 1000 * 3);
  assert.equal(Object.values(later.allocation).reduce((a, b) => a + b, 0), 2);
  assert.ok(later.evaporated.find((s) => s.lineageId === "alpha")!.pheromone < 1);
});

test("rankCandidates combines lineage UCB, intent novelty and coverage penalty", () => {
  const lineages = [
    lineage("hot", { pheromone: 10, visits: 2, yields: 3, scouts: 3 }),
    lineage("cold", { pheromone: 0, visits: 2, scouts: 1 }),
  ];
  const candidates = [
    { key: "c-hot-fresh", lineageId: "hot", attempts: 0, signature: "surface-a" },
    { key: "c-hot-retry", lineageId: "hot", attempts: 5, signature: "surface-a" },
    { key: "c-cold", lineageId: "cold", attempts: 2, signature: "surface-b" },
  ];
  const ranked = rankCandidates(candidates, lineages, options, { "hot:surface-a": 4 });
  assert.equal(ranked[0]!.key, "c-hot-fresh");
  assert.ok(ranked.findIndex((r) => r.key === "c-hot-retry") > 0);
  // Coverage penalty lowers the hot lineage's repeated cell relative to cold.
  const covered = rankCandidates(
    [
      { key: "hot-cell", lineageId: "hot", attempts: 5, signature: "s" },
      { key: "cold-cell", lineageId: "cold", attempts: 5, signature: "s" },
    ],
    lineages,
    options,
    { "hot:s": 100, "cold:s": 0 },
  );
  assert.equal(covered[0]!.key, "cold-cell");
});


test("rosterFromPlan expands lineage allocation deterministically with free slots", () => {
  assert.deepEqual(rosterFromPlan(5, { beta: 1, alpha: 3 }), ["alpha", "alpha", "alpha", "beta", null]);
  assert.deepEqual(rosterFromPlan(2, { alpha: 5, beta: 5 }), ["alpha", "alpha"]);
  assert.deepEqual(rosterFromPlan(3, {}), [null, null, null]);
  assert.deepEqual(rosterFromPlan(0, { alpha: 3 }), []);
});

test("ScoutPool spawns and retires loops dynamically while preserving running slots", async () => {
  const started: number[] = [];
  const hints = new Map<number, () => string | null>();
  const retired: number[] = [];
  const releases: (() => void)[] = [];
  const pool = new ScoutPool((id, retire, hint) => {
    started.push(id);
    hints.set(id, hint);
    retire.addEventListener("abort", () => retired.push(id), { once: true });
    return new Promise<void>((resolve) => releases.push(resolve));
  });

  assert.deepEqual(pool.reconcile(["alpha", "alpha", "beta"]), { spawned: 3, retired: 0, active: 3 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(pool.roster().map((slot) => slot.hint), ["alpha", "alpha", "beta"]);
  assert.equal(hints.get(1)!(), "alpha");
  assert.deepEqual(started, [1, 2, 3]);

  // Identical roster keeps the same slots.
  assert.deepEqual(pool.reconcile(["alpha", "alpha", "beta"]), { spawned: 0, retired: 0, active: 3 });
  assert.deepEqual(started, [1, 2, 3]);

  // Shrinking retires the tail; remaining slots are re-hinted in place, never restarted.
  assert.deepEqual(pool.reconcile(["beta", "alpha"]), { spawned: 0, retired: 1, active: 2 });
  assert.deepEqual(retired, [3]);
  assert.deepEqual(pool.roster().map((slot) => slot.hint), ["beta", "alpha"]);
  assert.equal(hints.get(1)!(), "beta");
  assert.deepEqual(started, [1, 2, 3]);

  // Growing spawns fresh ids without touching live slots.
  assert.deepEqual(pool.reconcile(["beta", "alpha", "alpha", "alpha"]), { spawned: 2, retired: 0, active: 4 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3, 4, 5]);

  const stopping = pool.stopAll();
  for (const release of releases) release();
  await stopping;
  assert.deepEqual([...retired].sort((a, b) => a - b), [1, 2, 3, 4, 5]);
  assert.equal(pool.active, 0);
});
