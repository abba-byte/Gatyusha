import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import {createServer,type AddressInfo} from 'node:net';
import {aliasReachabilityHint,checkTargetReachability,preflightTargets,probeTcp,reachabilityMessage} from '../src/domains/tasks/target-preflight.ts';

const server=createServer(socket=>socket.end());
await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
const port=(server.address() as AddressInfo).port;
after(()=>new Promise<void>(resolve=>server.close(()=>resolve())));

async function withAliases<T>(value:string,fn:()=>Promise<T>):Promise<T>{
  const previous=process.env.GATYUSHA_HOST_ALIASES;
  process.env.GATYUSHA_HOST_ALIASES=value;
  try{return await fn();}finally{if(previous===undefined)delete process.env.GATYUSHA_HOST_ALIASES;else process.env.GATYUSHA_HOST_ALIASES=previous;}
}

test('probeTcp distinguishes a listening port from a closed one',async()=>{
  assert.equal((await probeTcp('127.0.0.1',port,600)).reachable,true);
  const closed=await probeTcp('127.0.0.1',1,300);
  assert.equal(closed.reachable,false);
});

test('unreachable alias target is rewritten to the reachable equivalent host',async()=>{
  await withAliases('unreachable.invalid,127.0.0.1',async()=>{
    const probe=await checkTargetReachability(`http://unreachable.invalid:${port}/health`,{timeoutMs:400});
    assert.equal(probe.reachable,false);
    assert.equal(probe.recommended,`http://127.0.0.1:${port}/health`);
    assert.ok(reachabilityMessage(probe).includes(`http://127.0.0.1:${port}/health`));
    const result=await preflightTargets([
      `http://unreachable.invalid:${port}/health`,
      `http://unreachable.invalid:${port}/api/echo`,
      'https://example.test/outside',
    ],{timeoutMs:400});
    assert.deepEqual(result.targets,[`http://127.0.0.1:${port}/health`,`http://127.0.0.1:${port}/api/echo`,'https://example.test/outside']);
    assert.equal(result.adjustments.length,2);
    assert.deepEqual(result.adjustments[0],{from:`http://unreachable.invalid:${port}/health`,to:`http://127.0.0.1:${port}/health`,host:'127.0.0.1'});
    assert.equal(result.probes.length,2,'unrelated hosts are never probed');
  });
});

test('aliasReachabilityHint reports reachable aliases for gateway-style failures only on alias hosts',async()=>{
  await withAliases('unreachable.invalid,127.0.0.1',async()=>{
    const hint=await aliasReachabilityHint(`http://unreachable.invalid:${port}/login?next=1`,{timeoutMs:400});
    assert.ok(hint);
    assert.deepEqual(hint!.reachable_urls,[`http://127.0.0.1:${port}/login?next=1`]);
    assert.equal(await aliasReachabilityHint(`http://unrelated.invalid:${port}/login`,{timeoutMs:400}),null);
  });
});

test('preflight can be disabled and leaves targets untouched',async()=>{
  await withAliases('unreachable.invalid,127.0.0.1',async()=>{
    const previous=process.env.GATYUSHA_TARGET_PREFLIGHT;
    process.env.GATYUSHA_TARGET_PREFLIGHT='0';
    try{
      const result=await preflightTargets([`http://unreachable.invalid:${port}/health`],{timeoutMs:200});
      assert.deepEqual(result.targets,[`http://unreachable.invalid:${port}/health`]);
      assert.equal(result.adjustments.length,0);
      assert.equal(result.probes.length,0);
    }finally{if(previous===undefined)delete process.env.GATYUSHA_TARGET_PREFLIGHT;else process.env.GATYUSHA_TARGET_PREFLIGHT=previous;}
  });
});
