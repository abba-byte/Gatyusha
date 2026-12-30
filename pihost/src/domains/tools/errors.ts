export interface ToolFailureInfo { errorCode: string; retryable: boolean }
export class ToolError extends Error {
  readonly errorCode: string;
  readonly retryable: boolean;
  constructor(message: string, options: { errorCode?: string; retryable?: boolean } = {}) {
    super(message);
    this.name = 'ToolError';
    this.errorCode = options.errorCode ?? 'tool_error';
    this.retryable = options.retryable ?? false;
  }
}
export function classifyToolFailure(error: unknown, aborted = false): ToolFailureInfo {
  if (aborted) return { errorCode: 'aborted', retryable: true };
  if (error instanceof ToolError) return { errorCode: error.errorCode, retryable: error.retryable };
  if (error && typeof error === 'object') {
    const row = error as { errorCode?: unknown; code?: unknown; retryable?: unknown; name?: unknown };
    if (row.name === 'AbortError') return { errorCode: 'aborted', retryable: true };
    if (typeof row.retryable === 'boolean') {
      return { errorCode: typeof row.errorCode === 'string' ? row.errorCode : typeof row.code === 'string' ? row.code : 'tool_error', retryable: row.retryable };
    }
  }
  return { errorCode: 'tool_error', retryable: false };
}
export interface ToolOutcome { status: string; error?: string; errorCode?: string; retryable?: boolean }
const TRANSIENT_PATTERN = /aborted|cancel|取消|超时|timeout|resource[-_ ]?busy|resource busy|busy|并发已满|正在执行操作|请稍后重试|请关闭空闲环境|deadline|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENOTFOUND|502|503|504|审批|denied|not-visible|复验失败/i;
export function isDeterministicToolFailure(outcome: ToolOutcome): boolean {
  if (!outcome.error || !outcome.error.trim()) return false;
  if (outcome.retryable === true) return false;
  if (['denied', 'approval-timeout', 'resource-busy', 'not-visible'].includes(outcome.status)) return false;
  if (outcome.errorCode && ['aborted', 'cancelled', 'resource_busy', 'approval_timeout', 'denied', 'not_visible'].includes(outcome.errorCode)) return false;
  return !TRANSIENT_PATTERN.test(outcome.error);
}
