/** OpenAPI draft handling, adapted from Full-Chain-Sentinel-System (MIT).
 * Attribution and license: ./THIRD_PARTY_LICENSE.txt. */
export type JsonObject = Record<string, unknown>;
export interface BusinessEntity {
  name: string;
  description?: string;
  fields?: { name: string; type?: string; description?: string }[];
  relations?: { target: string; kind?: string; description?: string }[];
}
export const HTTP_METHODS = ['get','post','put','patch','delete','head','options','trace'] as const;
export function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function normalizeTarget(raw: string): string {
  const url = new URL(raw.includes('://') ? raw.trim() : `https://${raw.trim()}`);
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password) throw new Error('目标须为不含凭据的 HTTP/HTTPS 地址');
  if (!url.hostname) throw new Error('目标主机不能为空');
  // Application paths are significant. Query strings and fragments are not identities.
  url.search = ''; url.hash = '';
  url.pathname = url.pathname.replace(/\/{2,}/g,'/').replace(/\/+$/,'') || '/';
  return url.href.replace(/\/$/,'');
}
export function targetsInText(text: string): string[] {
  const explicit: string[] = [...(text.match(/https?:\/\/[^\s<>"'`，。；、）)\]}]+/gi) ?? [])];
  if (!explicit.length) {
    const hosts = text.match(/(?<![\w@/.-])(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}(?::\d+)?(?:\/[^\s<>"'`，。；、）)\]}]*)?/gi) ?? [];
    explicit.push(...hosts);
  }
  return [...new Set(explicit.flatMap(v=>{try{return [normalizeTarget(v.replace(/[.,;]+$/,''))];}catch{return [];}}))].slice(0,20);
}
export function skeleton(title: string, target: string): JsonObject {
  return {openapi:'3.0.3',info:{title,version:'1.0.0'},servers:[{url:target}],paths:{}};
}
export function mergeDocument(base: JsonObject, patch: JsonObject): JsonObject {
  const next = {...base,...patch};
  // Incremental openapi metadata updates (for example only info.version) must
  // not discard the existing document title or description.
  if (object(base.info) && object(patch.info)) next.info = {...base.info,...patch.info};
  if (object(patch.paths)) {
    const paths: JsonObject = {...(object(base.paths)?base.paths:{})};
    for (const [path,item] of Object.entries(patch.paths)) {
      paths[path] = object(item) ? {...(object(paths[path])?paths[path]:{}),...item} : item;
    }
    next.paths = paths;
  }
  if (object(patch.components)) {
    const components: JsonObject = {...(object(base.components)?base.components:{})};
    for (const [section,entries] of Object.entries(patch.components)) {
      components[section] = object(entries)?{...(object(components[section])?components[section]:{}),...entries}:entries;
    }
    next.components=components;
  }
  return next;
}
/** LLMs occasionally mis-shape `paths` with one obvious intent: a JSON-encoded
 * string, an extra {paths:{…}} wrapper, same-target absolute URLs, or empty /
 * placeholder keys that carry no operations. Recover those before validation so
 * a modeling run does not spend its budget resending the same structural
 * mistake; anything ambiguous is kept as-is for validateDocument to reject. */
export function normalizeSubmissionPaths(raw: unknown, target?: string): { paths: JsonObject; adjustments: string[] } {
  const adjustments: string[] = [];
  let parsed: unknown = raw;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); }
    catch { throw new Error('paths 必须是 JSON 对象（不能是字符串）。示例：{"paths":{"/health":{"get":{"responses":{"200":{"description":"成功"}}}}}}'); }
    if (!object(parsed)) throw new Error('paths 必须是 JSON 对象（不能是字符串、数组或数字）。示例：{"paths":{"/health":{"get":{"responses":{"200":{"description":"成功"}}}}}}');
    adjustments.push('paths 由 JSON 字符串解析为对象');
  }
  if (!object(parsed)) throw new Error('paths 必须是 JSON 对象');
  let map: JsonObject = parsed;
  let targetOrigin = '';
  if (target) { try { targetOrigin = new URL(normalizeTarget(target)).origin; } catch { targetOrigin = ''; } }
  // Unwrap accidental { paths: { … } } nesting (possibly repeated).
  for (let depth = 0; depth < 2; depth++) {
    const keys = Object.keys(map);
    if (keys.length === 1 && keys[0] === 'paths' && object(map.paths)) {
      map = map.paths; adjustments.push('已解包多余的 paths 外层'); continue;
    }
    break;
  }
  const paths: JsonObject = {};
  for (const [rawKey, item] of Object.entries(map)) {
    let key = rawKey.trim();
    const empty = item === null || item === undefined || (object(item) && Object.keys(item).length === 0);
    if (key === '') {
      if (empty) { adjustments.push('已忽略空路径键'); continue; }
      key = '/'; adjustments.push('空路径键已归一为 /');
    } else if (/^https?:\/\//i.test(key)) {
      try {
        const url = new URL(key);
        if (targetOrigin && url.origin === targetOrigin) {
          const pathname = url.pathname || '/';
          adjustments.push(`已将同目标完整 URL 归一为路径：${rawKey} → ${pathname}`);
          key = pathname;
        }
      } catch { /* leave for validation */ }
    }
    if (!key.startsWith('/') && empty) { adjustments.push(`已忽略无内容的占位键：${rawKey}`); continue; }
    if (!(key in paths)) { paths[key] = item; continue; }
    const existing = paths[key];
    if (object(existing) && object(item)) paths[key] = { ...existing, ...item };
    else if (object(item)) paths[key] = item;
  }
  return { paths, adjustments };
}
export function endpointIndex(doc: JsonObject) {
  const result: {method:string;path:string;summary:string}[]=[];
  for(const [path,item] of Object.entries(object(doc.paths)?doc.paths:{})) {
    if(!object(item))continue;
    for(const method of HTTP_METHODS)if(object(item[method]))result.push({method:method.toUpperCase(),path,summary:String(item[method].summary??item[method].operationId??'')});
  }
  return result;
}
export function validateDocument(doc: unknown, final=false): string[] {
  if(!object(doc))return ['openapi 必须是 JSON 对象'];
  const errors:string[]=[];
  if(typeof doc.openapi!=='string'||!/^3\.0\.\d+$/.test(doc.openapi))errors.push('仅接受 OpenAPI 3.0.x');
  if(!object(doc.info)||!String(doc.info.title??'').trim()||!String(doc.info.version??'').trim())errors.push('info.title / info.version 不能为空');
  if(!object(doc.paths))errors.push('paths 必须是对象');
  else {
    if(Object.keys(doc.paths).length>5000)errors.push('路径数不能超过 5000');
    for(const [path,item] of Object.entries(doc.paths)) {
      if(!path.startsWith('/')||!object(item)){errors.push(`无效路径项：${JSON.stringify(path)}（键必须是非空且以 / 开头的路径，如 "/"、"/admin/login"；值必须是对象）`);continue;}
      for(const method of HTTP_METHODS)if(method in item) {
        const operation=item[method];
        if(!object(operation)||!object(operation.responses)||!Object.keys(operation.responses).length)errors.push(`${method.toUpperCase()} ${path} 缺少 responses`);
        else for(const [status,response] of Object.entries(operation.responses)){
          const field=method.toUpperCase()+' '+path+'.responses['+JSON.stringify(status)+']';
          if(!/^(default|[1-5](?:\d{2}|XX))$/.test(status))
            errors.push(field+' 键须为 HTTP 状态码或 default；summary/tags 放在 operation 层');
          else if(!object(response))errors.push(field+' 必须是响应对象');
          else if(!('$ref' in response)&&typeof response.description!=='string')
            errors.push(field+'.description 必须是字符串，例如 {"200":{"description":"成功"}}；content/schema 可保留在该状态码的响应对象内');
        }
        if(object(operation)&&operation.parameters!==undefined&&!Array.isArray(operation.parameters))errors.push(`${method.toUpperCase()} ${path} 的 parameters 必须是数组`);
      }
    }
  }
  if(doc.components!==undefined&&!object(doc.components))errors.push('components 必须是对象');
  if(Buffer.byteLength(JSON.stringify(doc))>512*1024)errors.push('文档超过 512KB');
  if(final) {
    const visit=(value:unknown):void=>{
      if(Array.isArray(value)){for(const v of value)visit(v);return;}
      if(!object(value))return;
      if(typeof value.$ref==='string'&&value.$ref.startsWith('#/')) {
        let ref:unknown=doc;
        for(const part of value.$ref.slice(2).split('/'))ref=object(ref)?ref[part.replace(/~1/g,'/').replace(/~0/g,'~')]:undefined;
        if(ref===undefined)errors.push(`未解析引用：${value.$ref}`);
      }
      for(const v of Object.values(value))visit(v);
    };
    visit(doc);
    if(!endpointIndex(doc).length)errors.push('没有任何接口，不能发布完成版本；请说明阻塞原因并保留草稿');
  }
  return [...new Set(errors)].slice(0,50);
}
export function validateEntities(input: unknown): BusinessEntity[] {
  if(!Array.isArray(input)||input.length>200)throw new Error('entities 须为不超过 200 个实体的数组');
  const names=new Set<string>();
  for(const raw of input) {
    if(!object(raw)||typeof raw.name!=='string'||!raw.name.trim()||names.has(raw.name.trim()))throw new Error('业务实体 name 不能为空或重复');
    names.add(raw.name.trim());
    for(const key of ['fields','relations'])if(raw[key]!==undefined&&(!Array.isArray(raw[key])||raw[key].length>200))throw new Error(`${raw.name}.${key} 必须是不超过 200 项的数组`);
    for(const field of (raw.fields??[]) as unknown[])if(!object(field)||typeof field.name!=='string'||!field.name.trim())throw new Error(`${raw.name} 有无效字段`);
    for(const rel of (raw.relations??[]) as unknown[])if(!object(rel)||typeof rel.target!=='string'||!rel.target.trim())throw new Error(`${raw.name} 有无效关系`);
  }
  return structuredClone(input) as BusinessEntity[];
}
