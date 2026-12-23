import {receiptTargetsAsset} from '../assets/test-evidence.ts';
import {aliasHostsFor,canonicalHost,hostAliasGroups,hostsEquivalent,normalizeHostname,replaceUrlHost} from '../assets/host-aliases.ts';

export {aliasHostsFor,canonicalHost,hostAliasGroups,hostsEquivalent,normalizeHostname,replaceUrlHost};

function paramUrls(params:unknown):string[]{
  const values:string[]=[];
  const walk=(value:unknown,depth=0)=>{if(depth>8)return;if(typeof value==='string')values.push(value);else if(value&&typeof value==='object')for(const item of Object.values(value))walk(item,depth+1);};
  walk(params);
  return values.flatMap(value=>[...value.matchAll(/https?:\/\/[^\s"'`<>]+/g)].map(match=>match[0]));
}

/** A receipt matches a hypothesis/asset surface when scheme, port and path
 * prefix match and the hosts are the same host or belong to one alias group. */
export function matchesSurface(params:unknown,surface:string,aliasGroups?:readonly (readonly string[])[]):boolean{
  if(receiptTargetsAsset(params,{url:surface}))return true;
  let scope:URL;try{scope=new URL(surface);}catch{return false;}
  if(!['http:','https:'].includes(scope.protocol))return false;
  const groups=aliasGroups??hostAliasGroups();
  return paramUrls(params).some(match=>{
    let url:URL;try{url=new URL(match);}catch{return false;}
    const prefix=scope.pathname.endsWith('/')?scope.pathname:scope.pathname+'/';
    return url.protocol===scope.protocol&&url.port===scope.port&&hostsEquivalent(url.hostname,scope.hostname,groups)
      &&(url.pathname===scope.pathname||url.pathname.startsWith(prefix))&&(!scope.search||url.search===scope.search);
  });
}

/** Hypothesis receipts may need supporting requests on the same origin (for
 * example /assets/*.js when proving behavior under /vuln). Accept the normal
 * surface match first, then fall back to the same scheme, port and host. */
export function matchesSurfaceOrOrigin(params:unknown,surface:string,aliasGroups?:readonly (readonly string[])[]):boolean{
  if(matchesSurface(params,surface,aliasGroups))return true;
  let scope:URL;try{scope=new URL(surface);}catch{return false;}
  if(!['http:','https:'].includes(scope.protocol))return false;
  const groups=aliasGroups??hostAliasGroups();
  return paramUrls(params).some(match=>{
    let url:URL;try{url=new URL(match);}catch{return false;}
    return url.protocol===scope.protocol&&url.port===scope.port&&hostsEquivalent(url.hostname,scope.hostname,groups);
  });
}
