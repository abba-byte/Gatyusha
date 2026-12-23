import {connect} from 'node:net';
import {aliasHostsFor,normalizeHostname,replaceUrlHost} from './surface.ts';

/** Reachability preflight for targets whose host is an execution-context
 * alias (loopback / docker gateway / configured host aliases). A task
 * created from the host often records 127.0.0.1 while workers run inside a
 * container where only the gateway alias reaches the target; probing at
 * intake lets us record a reachable equivalent before surfaces are derived. */

export interface ProbeOptions {
  timeoutMs?:number;
  groups?:readonly (readonly string[])[];
}
export interface TcpProbe {reachable:boolean;error?:string}
function targetPort(url:URL):number{return Number(url.port)||(url.protocol==='https:'?443:80);}

export function probeTcp(host:string,port:number,timeoutMs=800):Promise<TcpProbe>{
  return new Promise(resolve=>{
    let settled=false;
    const socket=connect({host:normalizeHostname(host),port});
    const finish=(reachable:boolean,error?:string)=>{
      if(settled)return;settled=true;clearTimeout(timer);socket.removeAllListeners();socket.destroy();resolve({reachable,...(error?{error}:{})});
    };
    const timer=setTimeout(()=>finish(false,'timeout'),Math.max(10,timeoutMs));
    socket.once('connect',()=>finish(true));
    socket.once('error',error=>finish(false,(error as NodeJS.ErrnoException).code||error.message));
  });
}

export interface ReachabilityCandidate {url:string;host:string;reachable:boolean;error?:string}
export interface TargetReachability {
  url:string;host:string;port:number;reachable:boolean;error?:string;
  candidates:ReachabilityCandidate[];recommended?:string;
}
/** Probe the declared URL and, when it is unreachable, its same-host aliases. */
export async function checkTargetReachability(rawUrl:string,options:ProbeOptions={}):Promise<TargetReachability>{
  const timeoutMs=Math.max(10,Math.min(10000,options.timeoutMs??800));
  let url:URL;try{url=new URL(rawUrl);}catch{return {url:rawUrl,host:'',port:0,reachable:false,error:'invalid_url',candidates:[]};}
  const host=normalizeHostname(url.hostname),port=targetPort(url);
  const aliases=aliasHostsFor(host,options.groups);
  const original=await probeTcp(host,port,timeoutMs);
  const result:TargetReachability={url:rawUrl,host,port,reachable:original.reachable,...(original.error?{error:original.error}:{}),candidates:[]};
  if(!original.reachable&&aliases.length){
    result.candidates=await Promise.all(aliases.map(async alias=>{
      const probe=await probeTcp(alias,port,timeoutMs);
      return {url:replaceUrlHost(url.href,alias),host:alias,reachable:probe.reachable,...(probe.error?{error:probe.error}:{})};
    }));
    result.recommended=result.candidates.find(candidate=>candidate.reachable)?.url;
  }
  return result;
}

export interface PreflightAdjustment {from:string;to:string;host:string}
export interface PreflightResult {targets:string[];adjustments:PreflightAdjustment[];unreachable:string[];probes:TargetReachability[]}
/** Only alias-group hosts are probed: those addresses depend on the execution
 * context. Unrelated hosts are returned untouched without any network I/O. */
export async function preflightTargets(targets:readonly string[],options:ProbeOptions={}):Promise<PreflightResult>{
  if(process.env.GATYUSHA_TARGET_PREFLIGHT==='0')return {targets:[...targets],adjustments:[],unreachable:[],probes:[]};
  const timeoutMs=Math.max(10,Math.min(10000,options.timeoutMs??800));
  const unique=[...new Set(targets)];
  const probed=await Promise.all(unique.map(async target=>{
    let url:URL;try{url=new URL(target);}catch{return null;}
    if(!['http:','https:'].includes(url.protocol))return null;
    if(!aliasHostsFor(normalizeHostname(url.hostname),options.groups).length)return null;
    return checkTargetReachability(target,{timeoutMs,groups:options.groups});
  }));
  const rewrite=new Map<string,string>(),unreachable:string[]=[],probes:TargetReachability[]=[];
  for(const probe of probed){
    if(!probe)continue;probes.push(probe);
    if(probe.recommended)rewrite.set(probe.url,probe.recommended);
    else if(!probe.reachable)unreachable.push(probe.url);
  }
  const adjustments:PreflightAdjustment[]=[];
  const adjusted=targets.map(target=>{
    const next=rewrite.get(target)??target;
    if(next!==target){let host='';try{host=normalizeHostname(new URL(next).hostname);}catch{}adjustments.push({from:target,to:next,host});}
    return next;
  });
  return {targets:adjusted,adjustments,unreachable:[...new Set(unreachable)],probes};
}

/** Human-readable hint for a failed request; empty when nothing better exists. */
export function reachabilityMessage(probe:TargetReachability):string{
  if(probe.recommended)return `目标地址 ${probe.url} 从当前执行环境不可达（${probe.error??'连接失败'}）；同一主机的等价地址 ${probe.recommended} 可达，请改用该地址重试（宿主已启用主机别名匹配，回执按可达地址记录即可）`;
  if(!probe.reachable&&probe.candidates.length)return `目标地址 ${probe.url} 从当前执行环境不可达（${probe.error??'连接失败'}），等价别名也不可达：${probe.candidates.map(c=>c.host+'('+(c.error??'不可达')+')').join('、')}`;
  return '';
}

/** For a 5xx/gateway response on an alias-group host: probe the other aliases
 * and report the ones that are actually reachable from this environment. */
export async function aliasReachabilityHint(rawUrl:string,options:ProbeOptions={}):Promise<{message:string;reachable_urls:string[]}|null>{
  const timeoutMs=Math.max(10,Math.min(5000,options.timeoutMs??500));
  let url:URL;try{url=new URL(rawUrl);}catch{return null;}
  const host=normalizeHostname(url.hostname);
  const aliases=aliasHostsFor(host,options.groups);
  if(!aliases.length)return null;
  const port=targetPort(url);
  const probes=await Promise.all(aliases.map(async alias=>{
    const probe=await probeTcp(alias,port,timeoutMs);
    return {url:replaceUrlHost(url.href,alias),host:alias,reachable:probe.reachable};
  }));
  const reachable=probes.filter(probe=>probe.reachable).map(probe=>probe.url);
  if(!reachable.length)return null;
  return {reachable_urls:reachable,message:`请求地址 ${rawUrl} 返回网关/上游错误；同一主机的等价地址可达：${reachable.join('、')}。如持续失败请改用可达地址重试`};
}
