import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canonicalAssetURL} from '../src/domains/assets/source-writes.ts';
import {compileAssetDSL} from '../src/domains/assets/dsl.ts';
import {canonicalHost,hostsEquivalent} from '../src/domains/assets/host-aliases.ts';

test('canonical asset identity keeps real target hosts instead of folding gateway IPs into loopback',()=>{
  assert.equal(canonicalAssetURL('http://localhost:8081/'),'http://127.0.0.1:8081');
  assert.equal(canonicalAssetURL('http://172.18.0.1:8081/'),'http://172.18.0.1:8081');
  assert.equal(canonicalAssetURL('http://172.18.0.1:8081/api/login'),'http://172.18.0.1:8081/api/login');
  assert.equal(canonicalHost('172.18.0.1'),'172.18.0.1');
  assert.equal(canonicalHost('localhost'),'127.0.0.1');
  assert.equal(hostsEquivalent('172.18.0.1','127.0.0.1',[['172.18.0.1','127.0.0.1']]),true);
});

test('asset DSL expands configured host aliases for domain/ip/url filters',()=>{
  const previous=process.env.GATYUSHA_HOST_ALIASES;
  process.env.GATYUSHA_HOST_ALIASES='172.18.0.1,127.0.0.1';
  try{
    const byDomain=compileAssetDSL('domain=172.18.0.1');
    assert.match(byDomain.sql,/domain ILIKE/);
    assert.match(byDomain.sql,/OR/);
    assert.ok(byDomain.args.includes('%172.18.0.1%'));
    assert.ok(byDomain.args.includes('%127.0.0.1%'));

    const byUrl=compileAssetDSL('url==http://172.18.0.1:8081/api/login');
    assert.ok(byUrl.args.includes('http://172.18.0.1:8081/api/login'));
    assert.ok(byUrl.args.includes('http://127.0.0.1:8081/api/login'));

    const byIp=compileAssetDSL('ip=172.18.0.1');
    assert.ok(byIp.args.includes('%172.18.0.1%'));
    assert.ok(byIp.args.includes('%127.0.0.1%'));
  }finally{
    if(previous===undefined)delete process.env.GATYUSHA_HOST_ALIASES;
    else process.env.GATYUSHA_HOST_ALIASES=previous;
  }
});
