import { MAX_AUTO_WORKERS } from "../tasks/worker-scale.ts";
import {
  SWARM_DEFAULTS,
  allocateScouts,
  deposit,
  emptyLineage,
  evaporate,
  rankCandidates,
  rankLineages,
  recordVisit,
  totalVisits,
  ucbScore,
  type CandidateIntent,
  type LineageState,
  type RankedCandidate,
  type SwarmOptions,
} from "./pheromone.ts";

/**
 * Expand a lineage scout allocation into an ordered roster of scout hints.
 * Slots without an assigned lineage stay null (free scouts). Deterministic:
 * lineages are expanded in sorted id order and padded/truncated to totalScouts.
 */
export function rosterFromPlan(
  totalScouts: number,
  allocation: Readonly<Record<string, number>>,
): (string | null)[] {
  const total = Math.max(0, Math.min(MAX_AUTO_WORKERS, Math.floor(Number(totalScouts) || 0)));
  const roster: (string | null)[] = [];
  for (const lineageId of Object.keys(allocation).sort()) {
    const count = Math.max(0, Math.floor(Number(allocation[lineageId]) || 0));
    for (let i = 0; i < count && roster.length < total; i++) roster.push(lineageId);
  }
  while (roster.length < total) roster.push(null);
  return roster;
}

export interface PopulationPlan {
  now: number;
  totalScouts: number;
  allocation: Record<string, number>;
  spawn: { lineageId: string; from: number; to: number }[];
  retire: { lineageId: string; from: number; to: number }[];
  ranked: string[];
  evaporated: LineageState[];
}

/**
 * Pure swarm population controller. Holds lineage state, evaporates trails,
 * records visits/yields and plans scout redistribution. It has no DB or LLM
 * dependency so the same policy can be replayed in tests.
 */
export class PopulationManager {
  private states = new Map<string, LineageState>();

  constructor(
    readonly options: SwarmOptions = SWARM_DEFAULTS,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  ensure(lineageId: string, viewpoint = "general", now = this.clock()): LineageState {
    const id = lineageId.trim() || "main";
    let state = this.states.get(id);
    if (!state) {
      state = emptyLineage(id, viewpoint, now);
      this.states.set(id, state);
    }
    return state;
  }

  hydrate(states: readonly LineageState[]): void {
    this.states = new Map(states.map((state) => [state.lineageId, { ...state }]));
  }

  has(lineageId: string): boolean {
    return this.states.has(lineageId);
  }

  /** Snapshots with pheromone decayed to `now`; stored state is updated too. */
  tick(now = this.clock()): LineageState[] {
    for (const [id, state] of this.states) this.states.set(id, evaporate(state, now, this.options));
    return this.list();
  }

  list(): LineageState[] {
    return [...this.states.values()].map((state) => ({ ...state })).sort((a, b) => (a.lineageId < b.lineageId ? -1 : 1));
  }

  get(lineageId: string): LineageState | undefined {
    const state = this.states.get(lineageId);
    return state ? { ...state } : undefined;
  }

  visit(lineageId: string, now = this.clock()): LineageState {
    const state = this.ensure(lineageId, "general", now);
    const next = recordVisit(evaporate(state, now, this.options), now);
    this.states.set(next.lineageId, next);
    return { ...next };
  }

  reward(lineageId: string, gain = 1, now = this.clock()): LineageState {
    const state = this.ensure(lineageId, "general", now);
    const next = deposit(evaporate(state, now, this.options), gain, this.options);
    this.states.set(next.lineageId, next);
    return { ...next };
  }

  scores(now = this.clock()): { lineageId: string; score: number; visits: number; pheromone: number }[] {
    const evaporated = this.tick(now);
    const total = totalVisits(evaporated);
    return evaporated
      .map((state) => ({
        lineageId: state.lineageId,
        score: ucbScore(state, total, this.options),
        visits: state.visits,
        pheromone: state.pheromone,
      }))
      .sort((a, b) => b.score - a.score || (a.lineageId < b.lineageId ? -1 : 1));
  }

  /** Compute target scout allocation and spawn/retire deltas against current allocation. */
  plan(totalScouts = this.options.totalScouts, now = this.clock()): PopulationPlan {
    const evaporated = this.tick(now);
    const { allocation, ranked } = allocateScouts(evaporated, totalScouts, this.options);
    const spawn: PopulationPlan["spawn"] = [];
    const retire: PopulationPlan["retire"] = [];
    for (const state of evaporated) {
      const target = allocation[state.lineageId] ?? 0;
      if (target > state.scouts) spawn.push({ lineageId: state.lineageId, from: state.scouts, to: target });
      else if (target < state.scouts) retire.push({ lineageId: state.lineageId, from: state.scouts, to: target });
      this.states.set(state.lineageId, { ...state, scouts: target });
    }
    return { now, totalScouts, allocation, spawn, retire, ranked, evaporated };
  }

  /** Rank candidate intents using lineage UCB, intent novelty and coverage penalty. */
  rank(
    candidates: readonly CandidateIntent[],
    coverage: Readonly<Record<string, number>> = {},
    now = this.clock(),
  ): RankedCandidate[] {
    const evaporated = this.tick(now);
    return rankCandidates(candidates, evaporated, this.options, coverage);
  }

  rankedLineages(now = this.clock()): string[] {
    return rankLineages(this.tick(now), this.options).map((item) => item.lineageId);
  }
}
