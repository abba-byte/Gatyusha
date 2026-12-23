/**
 * Error taxonomy shared by intent retries, report jobs and the LLM endpoint gate.
 * Infrastructure capacity failures are retryable; they must not be consumed as
 * terminal task failures (and must not exhaust top-level intents).
 */
const CONCURRENCY = /concurrency limit|concurrency_limit|too many (?:concurrent|requests)|rate[ _-]?limit|resource_exhausted|overloaded|status 429\b|\b429\b/i;
const TRANSIENT = /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|socket hang up|fetch failed|network error|timed? ?out|timeout|deadline exceeded|temporarily unavailable|service unavailable|bad gateway|gateway timeout|connection reset|broken pipe|LLM 轮询：所有配置均不可用/i;

export function isConcurrencyError(message: unknown): boolean {
  return CONCURRENCY.test(String(message ?? ''));
}

export function isTransientModelError(message: unknown): boolean {
  const text = String(message ?? '');
  return isConcurrencyError(text) || TRANSIENT.test(text) || /\b(?:408|500|502|503|504|529)\b/.test(text);
}

/** Exponential backoff with a hard ceiling (seconds). */
export function transientBackoffSeconds(failures: number, base = 15, cap = 600): number {
  const n = Math.max(0, Math.min(6, Math.floor(Number(failures) || 0)));
  return Math.max(1, Math.min(cap, base * 2 ** n));
}
