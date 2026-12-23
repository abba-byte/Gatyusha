import {readFileSync} from 'node:fs';

/** Hosts that denote "this machine" from the perspective of different
 * execution contexts (host, pihost container, docker gateway, agent shell).
 * Loopback inside a container is NOT the host target, so receipts often use a
 * gateway/host alias while the planner recorded 127.0.0.1. */
/** Local-only loopback names collapsed for asset identity. The docker
 * gateway and caller-configured aliases are reachable addresses in their own
 * right and must stay visible as the declared target host. */
const LOCAL_LOOPBACK_HOSTS=new Set(['127.0.0.1','localhost','::1','0.0.0.0','host.docker.internal']);
const LOOPBACK_HOSTS=['127.0.0.1','localhost','::1','0.0.0.0','host.docker.internal'];
let gatewayCache:string|null|undefined;
function linuxDefaultGateway():string|null{
  if(process.platform!=='linux')return null;
  if(gatewayCache!==undefined)return gatewayCache;
  let host:string|null=null;
  try{
    for(const line of readFileSync('/proc/net/route','utf8').split('\n').slice(1)){
      const parts=line.trim().split(/\s+/);if(parts.length<4||parts[1]!=='00000000')continue;
      const hex=parts[2]!;if(!/^[0-9A-Fa-f]{8}$/.test(hex)||hex==='00000000')continue;
      host=[hex.slice(6,8),hex.slice(4,6),hex.slice(2,4),hex.slice(0,2)].map(part=>parseInt(part,16)).join('.');
      break;
    }
  }catch{/* non-Linux or restricted procfs: fall back to configured aliases */}
  gatewayCache=host;return host;
}
export function normalizeHostname(host:string):string{
  let value=String(host??'').trim().toLowerCase();
  if(value.startsWith('[')&&value.endsWith(']'))value=value.slice(1,-1);
  return value;
}
/** Alias groups: default loopback/gateway group plus GATYUSHA_HOST_ALIASES
 * ("hostA,hostB;hostC,hostD") and optional caller-supplied groups. */
export function hostAliasGroups(extra?:readonly (readonly string[])[]):string[][]{
  const groups:string[][]=[];
  const loopback=new Set(LOOPBACK_HOSTS.map(normalizeHostname));
  const gateway=linuxDefaultGateway();if(gateway)loopback.add(normalizeHostname(gateway));
  groups.push([...loopback]);
  const configured=(process.env.GATYUSHA_HOST_ALIASES??'').trim();
  if(configured)for(const group of configured.split(';')){
    const hosts=[...new Set(group.split(',').map(normalizeHostname).filter(Boolean))];
    if(hosts.length>1)groups.push(hosts);
  }
  for(const group of extra??[]){
    const hosts=[...new Set(group.map(normalizeHostname).filter(Boolean))];
    if(hosts.length>1)groups.push(hosts);
  }
  return groups;
}
export function hostsEquivalent(a:string,b:string,groups?:readonly (readonly string[])[]):boolean{
  const left=normalizeHostname(a),right=normalizeHostname(b);
  if(!left||!right)return false;
  if(left===right)return true;
  return (groups??hostAliasGroups()).some(group=>group.includes(left)&&group.includes(right));
}
/** Other hosts that address the same machine as `host` (excluding itself). */
export function aliasHostsFor(host:string,groups?:readonly (readonly string[])[]):string[]{
  const normalized=normalizeHostname(host),out:string[]=[];
  if(!normalized)return out;
  for(const group of groups??hostAliasGroups()){
    if(!group.includes(normalized))continue;
    for(const candidate of group)if(candidate!==normalized&&!out.includes(candidate))out.push(candidate);
  }
  return out;
}
/** Canonical representative used for asset identity: local loopback names
 * collapse to 127.0.0.1 so `localhost` and `127.0.0.1` refer to one asset.
 * Gateway/host IPs and configured aliases are preserved so the asset keeps
 * the address the task actually targets; equivalence is handled at match
 * time via hostsEquivalent/aliasHostsFor instead of rewriting stored URLs. */
export function canonicalHost(host:string,_groups?:readonly (readonly string[])[]):string{
  const normalized=normalizeHostname(host);
  if(!normalized)return normalized;
  if(LOCAL_LOOPBACK_HOSTS.has(normalized))return '127.0.0.1';
  return normalized;
}
/** Replace the host of an absolute URL while keeping scheme, port, path and query. */
export function replaceUrlHost(rawUrl:string,host:string):string{
  const url=new URL(rawUrl),next=normalizeHostname(host);
  url.hostname=next.includes(':')?`[${next}]`:next;
  url.pathname=url.pathname.replace(/\/{2,}/g,'/').replace(/\/+$/,'')||'/';
  return url.href.replace(/\/$/,'');
}
