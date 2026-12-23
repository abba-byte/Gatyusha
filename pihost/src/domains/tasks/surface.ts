import {readFileSync} from 'node:fs';
import {receiptTargetsAsset} from '../assets/test-evidence.ts';

/** Hosts that denote "this machine" from the perspective of different
 * execution contexts (host, pihost container, docker gateway, agent shell).
 * Loopback inside a container is NOT the host target, so receipts often use a
 * gateway/host alias while the planner recorded 127.0.0.1. */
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
/** A receipt matches a hypothesis/asset surface when scheme, port and path
 * prefix match and the hosts are the same host or belong to one alias group. */
export function matchesSurface(params:unknown,surface:string,aliasGroups?:readonly (readonly string[])[]):boolean{
  if(receiptTargetsAsset(params,{url:surface}))return true;
  let scope:URL;try{scope=new URL(surface);}catch{return false;}
  if(!['http:','https:'].includes(scope.protocol))return false;
  const groups=aliasGroups??hostAliasGroups();
  const values:string[]=[];const walk=(value:unknown,depth=0)=>{if(depth>8)return;if(typeof value==='string')values.push(value);else if(value&&typeof value==='object')for(const item of Object.values(value))walk(item,depth+1);};walk(params);
  return values.some(value=>[...value.matchAll(/https?:\/\/[^\s"'`<>]+/g)].some(match=>{
    let url:URL;try{url=new URL(match[0]);}catch{return false;}
    const prefix=scope.pathname.endsWith('/')?scope.pathname:scope.pathname+'/';
    return url.protocol===scope.protocol&&url.port===scope.port&&hostsEquivalent(url.hostname,scope.hostname,groups)
      &&(url.pathname===scope.pathname||url.pathname.startsWith(prefix))&&(!scope.search||url.search===scope.search);
  }));
}
