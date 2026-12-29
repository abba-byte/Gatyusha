/** Swarm stigmergy primitives: shared pheromone board, evaporation and UCB allocation. */

export interface SwarmOptions {
  totalScouts: number;
  maxScouts: number;
  minScouts: number;
  /** Pheromone half-life in seconds; trails decay toward zero over time. */
  evaporationSeconds: number;
  ucbExploration: number;
  maxPheromone: number;
}

export const SWARM_DEFAULTS: SwarmOptions = {
  totalScouts: 6,
  maxScouts: 128,
  minScouts: 1,
  evaporationSeconds: 900,
  ucbExploration: 1.2,
  maxPheromone: 10000,
};

export interface LineageState {
  lineageId: string;
  viewpoint: string;
  pheromone: number;
  visits: number;
  yields: number;
  scouts: number;
  lastActiveAt: number;
}

export function emptyLineage(lineageId: string, viewpoint = "general", now = 0): LineageState {
  return { lineageId, viewpoint, pheromone: 0, visits: 0, yields: 0, scouts: 1, lastActiveAt: now };
}

/** Exponential decay expressed as half-life. */
export function evaporate(state: LineageState, now: number, options: SwarmOptions = SWARM_DEFAULTS): LineageState {
  const elapsed = Math.max(0, now - state.lastActiveAt);
  const halfLife = Math.max(1, options.evaporationSeconds) * 1000;
  const factor = Math.pow(0.5, elapsed / halfLife);
  const pheromone = Math.max(0, Math.min(options.maxPheromone, state.pheromone * factor));
  return { ...state, pheromone: Number(pheromone.toFixed(6)), lastActiveAt: now };
}

export function deposit(state: LineageState, gain: number, options: SwarmOptions = SWARM_DEFAULTS): LineageState {
  const delta = Number.isFinite(gain) ? Math.max(0, gain) : 0;
  const pheromone = Math.min(options.maxPheromone, Math.max(0, state.pheromone) + delta);
  return { ...state, pheromone, yields: state.yields + (delta > 0 ? 1 : 0) };
}

export function recordVisit(state: LineageState, now: number): LineageState {
  return { ...state, visits: state.visits + 1, lastActiveAt: now };
}

export const totalVisits = (lineages: readonly LineageState[]): number =>
  lineages.reduce((sum, item) => sum + Math.max(0, item.visits), 0);

/** Upper confidence bound: exploit pheromone + explore under-visited lineages. */
export function ucbScore(state: LineageState, total: number, options: SwarmOptions = SWARM_DEFAULTS): number {
  const visits = Math.max(0, Math.floor(state.visits));
  const pool = Math.max(1, Math.floor(total));
  const explore = options.ucbExploration * Math.sqrt(Math.log(Math.max(2, pool + 1)) / (visits + 1));
  return Math.max(0, state.pheromone) + explore;
}

export function rankLineages(
  lineages: readonly LineageState[],
  options: SwarmOptions = SWARM_DEFAULTS,
): { lineageId: string; score: number }[] {
  const total = totalVisits(lineages);
  return lineages
    .map((lineage) => ({ lineageId: lineage.lineageId, score: ucbScore(lineage, total, options) }))
    .sort((a, b) => b.score - a.score || (a.lineageId < b.lineageId ? -1 : a.lineageId > b.lineageId ? 1 : 0));
}

export interface AllocationResult {
  allocation: Record<string, number>;
  ranked: string[];
}

/**
 * Deterministic largest-remainder allocation. Hot lineages receive extra
 * scouts up to maxScouts; when capacity is below the number of lineages only
 * the top-scoring lineages stay staffed.
 */
export function allocateScouts(
  lineages: readonly LineageState[],
  totalScouts: number,
  options: SwarmOptions = SWARM_DEFAULTS,
): AllocationResult {
  const ranked = rankLineages(lineages, options);
  const allocation: Record<string, number> = {};
  for (const item of lineages) allocation[item.lineageId] = 0;
  const capacity = Math.max(0, Math.min(Math.floor(totalScouts), options.maxScouts * Math.max(1, lineages.length)));
  if (!ranked.length || capacity <= 0) return { allocation, ranked: ranked.map((r) => r.lineageId) };

  if (capacity < ranked.length) {
    for (let i = 0; i < capacity; i++) allocation[ranked[i]!.lineageId] = 1;
    return { allocation, ranked: ranked.map((r) => r.lineageId) };
  }

  const scoreOf = new Map(ranked.map((item) => [item.lineageId, Math.max(0.05, item.score)]));
  let remaining = capacity;
  for (const item of ranked) {
    const give = Math.min(options.minScouts, options.maxScouts, remaining);
    if (give > 0) {
      allocation[item.lineageId] = give;
      remaining -= give;
    }
  }
  let guard = 0;
  while (remaining > 0 && guard++ < 4096) {
    const eligible = ranked.filter((item) => (allocation[item.lineageId] ?? 0) < options.maxScouts);
    if (!eligible.length) break;
    const weight = eligible.reduce((sum, item) => sum + (scoreOf.get(item.lineageId) ?? 0.05), 0) || 1;
    let assigned = 0;
    const fractions: { lineageId: string; frac: number }[] = [];
    for (const item of eligible) {
      const value = scoreOf.get(item.lineageId) ?? 0.05;
      const quota = (remaining * value) / weight;
      const current = allocation[item.lineageId] ?? 0;
      const take = Math.min(Math.floor(quota), options.maxScouts - current, remaining - assigned);
      if (take > 0) {
        allocation[item.lineageId] = current + take;
        assigned += take;
      }
      fractions.push({ lineageId: item.lineageId, frac: quota - Math.floor(quota) });
    }
    if (assigned === 0) {
      fractions.sort((a, b) => b.frac - a.frac || (a.lineageId < b.lineageId ? -1 : 1));
      const pick = fractions.find((item) => (allocation[item.lineageId] ?? 0) < options.maxScouts);
      if (!pick) break;
      allocation[pick.lineageId] = (allocation[pick.lineageId] ?? 0) + 1;
      assigned = 1;
    }
    remaining -= assigned;
  }
  return { allocation, ranked: ranked.map((r) => r.lineageId) };
}

export interface CandidateIntent {
  key: string;
  lineageId: string;
  attempts?: number;
  signature?: string;
}

export interface RankedCandidate extends CandidateIntent {
  score: number;
}

/**
 * Rank open intents for claim: lineage UCB + novelty for lightly attempted
 * intents - coverage penalty for repeatedly visited (lineage, signature) cells.
 */
export function rankCandidates(
  candidates: readonly CandidateIntent[],
  lineages: readonly LineageState[],
  options: SwarmOptions = SWARM_DEFAULTS,
  coverage: Readonly<Record<string, number>> = {},
): RankedCandidate[] {
  const byId = new Map(lineages.map((lineage) => [lineage.lineageId, lineage]));
  const total = totalVisits(lineages);
  const all = lineages.reduce((sum, item) => sum + Math.max(0, item.yields), 0);
  return candidates
    .map((candidate) => {
      const lineage = byId.get(candidate.lineageId);
      const base = lineage ? ucbScore(lineage, total, options) : options.ucbExploration * 0.5;
      const attempts = Math.max(0, Math.floor(candidate.attempts ?? 0));
      const novelty = options.ucbExploration * Math.sqrt(Math.log(total + 2) / (attempts + 1));
      const signature = candidate.signature ? `${candidate.lineageId}:${candidate.signature}` : candidate.lineageId;
      const penalty = 0.2 * Math.max(0, coverage[signature] ?? 0);
      const yieldBonus = all > 0 && (lineage?.yields ?? 0) > 0 ? 0.1 : 0;
      return { ...candidate, score: Number((base + novelty - penalty + yieldBonus).toFixed(9)) };
    })
    .sort((a, b) => b.score - a.score || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}
