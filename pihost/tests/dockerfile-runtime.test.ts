import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';

test('Dockerfile runtime-base pins playwright-core to the app dependency version', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {dependencies?: Record<string, string>};
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  const match = dockerfile.match(/^ARG PLAYWRIGHT_CORE_VERSION=(\S+)$/m);
  assert.ok(match, 'Dockerfile must declare PLAYWRIGHT_CORE_VERSION');
  assert.equal(match[1], pkg.dependencies?.['playwright-core']);
  const script = dockerfile.match(/^RUN .*PLAYWRIGHT_CORE_VERSION.*$/m);
  assert.ok(script, 'runtime-base must verify the installed playwright-core version');
});
