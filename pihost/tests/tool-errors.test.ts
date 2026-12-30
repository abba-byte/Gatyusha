import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ToolError, classifyToolFailure, isDeterministicToolFailure} from '../src/domains/tools/errors.ts';

test('ToolError carries structured retryability and wins over text fallback', () => {
 const busy = new ToolError('浏览器环境正在执行操作', { errorCode: 'resource_busy', retryable: true });
 assert.deepEqual(classifyToolFailure(busy), { errorCode: 'resource_busy', retryable: true });
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: busy.message, ...classifyToolFailure(busy) }), false);
 const deterministic = new ToolError('summary 不能为空', { errorCode: 'validation_error' });
 assert.deepEqual(classifyToolFailure(deterministic), { errorCode: 'validation_error', retryable: false });
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: deterministic.message, ...classifyToolFailure(deterministic) }), true);
});

test('transient statuses and compatibility patterns never feed the repeated-failure breaker', () => {
 assert.equal(isDeterministicToolFailure({ status: 'resource-busy', error: 'busy' }), false);
 assert.equal(isDeterministicToolFailure({ status: 'denied', error: 'no' }), false);
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: '浏览器环境并发已满，请关闭空闲环境后重试' }), false);
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: 'Command aborted' }), false);
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: 'Error: 浏览器环境正在执行操作' }), false);
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: 'Error: 资产定位符校验失败' }), true);
 assert.equal(isDeterministicToolFailure({ status: 'blocked', error: '' }), false);
});
