import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hostAliasGroups,hostsEquivalent,matchesSurface,matchesSurfaceOrOrigin,normalizeHostname,surfaceTargets} from '../src/domains/tasks/surface.ts';

test('surface matching treats loopback, docker host alias and configured gateway as the same target host',()=>{
  const groups=[['127.0.0.1','localhost','::1','host.docker.internal','172.18.0.1']];
  assert.equal(matchesSurface({url:'http://172.18.0.1:8081/login'},'http://127.0.0.1:8081/login',groups),true);
  assert.equal(matchesSurface({url:'http://127.0.0.1:8081/api/users'},'http://127.0.0.1:8081/api',groups),true);
  assert.equal(matchesSurface({url:'http://127.0.0.1:8081/apix'},'http://127.0.0.1:8081/api',groups),false,'path prefix requires a segment boundary');
  assert.equal(matchesSurface({url:'http://127.0.0.1:8082/login'},'http://127.0.0.1:8081/login',groups),false,'different ports are different surfaces');
  assert.equal(matchesSurface({url:'https://127.0.0.1:8081/login'},'http://127.0.0.1:8081/login',groups),false);
  assert.equal(matchesSurface({url:'http://10.0.0.9:8081/login'},'http://127.0.0.1:8081/login',groups),false,'unrelated hosts never alias');
});

test('hypothesis surface accepts same-origin supporting receipts but rejects other hosts',()=>{
  const groups=[['127.0.0.1','localhost','::1','host.docker.internal','172.18.0.1']];
  const surface='http://172.18.0.1:8081/vuln';
  assert.equal(matchesSurface({url:'http://172.18.0.1:8081/assets/VulnView-abc.js'},surface,groups),false,'strict asset surface still requires the path prefix');
  assert.equal(matchesSurfaceOrOrigin({url:'http://172.18.0.1:8081/assets/VulnView-abc.js'},surface,groups),true,'same-origin support asset is accepted for hypotheses');
  assert.equal(matchesSurfaceOrOrigin({url:'http://127.0.0.1:8081/api/vulns/validate'},surface,groups),true,'host aliases still apply');
  assert.equal(matchesSurfaceOrOrigin({url:'http://172.18.0.1:8082/assets/app.js'},surface,groups),false,'other ports are rejected');
  assert.equal(matchesSurfaceOrOrigin({url:'http://evil.example:8081/assets/app.js'},surface,groups),false,'other hosts are rejected');
  assert.equal(matchesSurfaceOrOrigin({url:'https://172.18.0.1:8081/assets/app.js'},surface,groups),false,'scheme must match');
});

test('multi-URL surfaces are parsed as independent targets',()=>{
  const surface='https://examcoo.com/passport/getuid ; https://examcoo.com/passport/getpwd ; https://examcoo.com/admin/passport/login/';
  assert.deepEqual(surfaceTargets(surface),[
    'https://examcoo.com/passport/getuid',
    'https://examcoo.com/passport/getpwd',
    'https://examcoo.com/admin/passport/login/',
  ]);
  assert.equal(matchesSurface({url:'https://examcoo.com/passport/getpwd'},surface),true);
  assert.equal(matchesSurface({url:'https://examcoo.com/passport/other'},surface),false);
  assert.equal(matchesSurfaceOrOrigin({url:'https://examcoo.com/assets/app.js'},surface),true);
  assert.equal(matchesSurfaceOrOrigin({url:'https://evil.example/passport/getpwd'},surface),false);
  assert.equal(matchesSurface({url:'https://examcoo.com/passport/getpwd?x=1,2'},'https://examcoo.com/passport/getpwd?x=1,2'),true,'single URL query punctuation is preserved');
});

test('default alias groups include loopback aliases and honour GATYUSHA_HOST_ALIASES',()=>{
  assert.equal(hostsEquivalent('127.0.0.1','localhost'),true);
  assert.equal(hostsEquivalent('localhost','host.docker.internal'),true);
  assert.equal(hostsEquivalent('10.1.2.3','10.1.2.4'),false);
  const previous=process.env.GATYUSHA_HOST_ALIASES;
  try{
    process.env.GATYUSHA_HOST_ALIASES='10.1.2.3,10.1.2.4;target.internal,192.168.50.7';
    assert.equal(hostsEquivalent('10.1.2.3','10.1.2.4'),true);
    assert.equal(hostsEquivalent('10.1.2.3','192.168.50.7'),false,'separate groups are not transitive');
    assert.ok(hostAliasGroups().length>=3);
  }finally{if(previous===undefined)delete process.env.GATYUSHA_HOST_ALIASES;else process.env.GATYUSHA_HOST_ALIASES=previous;}
  assert.equal(normalizeHostname('[::1]'),'::1');
});
