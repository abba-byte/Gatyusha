import {registerTaskResource} from '../workspace/resource-paths.ts';
import {getSetCookies,Headers as CookieHeaders} from "undici";
import {getDomain} from "tldts";
import {taskWebTargets} from "../tasks/targets.ts";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isIP } from "node:net";
import { access, chown, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Pool } from "pg";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import type { AssetsService } from "../assets/service.ts";
import type { TrafficRuntime } from "../traffic/runtime.ts";
import type { TrafficProxy } from "../traffic/proxy.ts";
import type { ToolContext } from "../tools/gate.ts";
import { ToolError } from "../tools/errors.ts";

const LOGIN_WAIT_KEY="settings.browser_login_wait_seconds",DEFAULT_LOGIN_WAIT_SECONDS=300,MIN_LOGIN_WAIT_SECONDS=30,MAX_LOGIN_WAIT_SECONDS=1800;

export class BrowserTargetError extends Error {
  readonly code="BROWSER_TARGET_NOT_REGISTERED";
  readonly retryable=false;
}

type StorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;
type Identity = { origin: string; path: string; state: StorageState; expires: number };
type Tab = {id:string;page:Page;title:string;loading:boolean;human:boolean;worker?:string;loginRequested?:boolean};
type Session = {
  name:string;shared:boolean;authLocked:boolean;tabs:Map<string,Tab>;headers:Map<string,{authorization:string;cookieHash:string}>;
  id: string;
  taskId: number;
  worker: string;
  origin: string;
  proxy: TrafficProxy;
  directories: string[];
  context: BrowserContext;
  page: Page;
  busy: boolean;
  human: boolean;
  loginRequested?: boolean;
  crawl: boolean;
  idle?: NodeJS.Timeout;
  basePath: string;
};

function webUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("浏览器地址格式无效，请提供完整的 http(s) URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("浏览器目标必须是 HTTP 或 HTTPS 地址");
  return url;
}

function insidePath(url: URL, base: string) {
  if (/%(?:2f|5c|25)/i.test(url.pathname)) return false;
  return url.pathname === base || url.pathname.startsWith(base.endsWith("/") ? base : base + "/");
}

function siteRoot(host:string){
  const h=host.replace(/^\[|\]$/g,"").toLowerCase();
  if(isIP(h)||h==="localhost"||h.endsWith(".localhost"))return "";
  return getDomain(h,{allowPrivateDomains:true})??h;
}
/** Top-level navigation must stay on a declared target origin; same-site
 * subresources (static CDN, captcha, fonts) are allowed for rendering. */
export function browserOriginAllowed(targets:string[],origin:string,sameSite=false):boolean{
  const url=origin.startsWith("http")?new URL(origin):new URL("https://"+origin);
  for(const target of targets){
    let t:URL;try{t=new URL(target);}catch{continue;}
    if(t.origin===url.origin)return true;
    if(!sameSite)continue;
    const root=siteRoot(url.hostname),base=siteRoot(t.hostname);
    if(root&&base&&root===base)return true;
  }
  return false;
}
export class TaskBrowsers {
  private sessions = new Map<string, Session>();
  private workers = new Map<string,{environment:string;tab:string}>();
  private identities = new Map<number, Map<string, Identity>>();
  private starting = new Map<string, Promise<Session>>();
  private closing = new Map<number, Promise<void>>();
  private shutdownRequested = false;

  constructor(
    private readonly pool: Pool,
    private readonly traffic: TrafficRuntime,
    private readonly assets: AssetsService,
    private readonly notify: (taskId: number, message?:string) => void|Promise<void>,
  ) {}

  private async loginWaitSeconds(){
    const raw=(await this.pool.query("SELECT value FROM app_settings WHERE key=$1",[LOGIN_WAIT_KEY])).rows[0]?.value,n=Number(raw);
    return raw===undefined||raw===null||raw===''||!Number.isFinite(n)?DEFAULT_LOGIN_WAIT_SECONDS:Math.min(MAX_LOGIN_WAIT_SECONDS,Math.max(MIN_LOGIN_WAIT_SECONDS,Math.trunc(n)));
  }
  private async task(taskId:number,human=false) {
    const row=(await this.pool.query("SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL",[taskId])).rows[0];
    if(!row||row.archived||!['created','running'].includes(row.status)||!human&&(row.status!=='running'||row.paused||row.queued||row.deadline_at&&new Date(row.deadline_at).getTime()<=Date.now()))throw new Error("任务当前不可操作浏览器");
    return row;
  }
  private async allowed(taskId:number,origin:string,human=false,sameSite=false){
    const task=await this.task(taskId,human);
    if(!browserOriginAllowed(taskWebTargets(task),origin,sameSite))
      throw new BrowserTargetError(`浏览器目标未在任务中登记，请在任务范围内操作（task=${taskId}，origin=${origin}，same_site=${sameSite}，targets=${JSON.stringify(taskWebTargets(task))}）`);
  }
  private find(taskId:number,id:string){
    const s=this.sessions.get(id);if(!s||s.taskId!==taskId)throw new Error("浏览器环境已结束");return s;
  }
  private async open(ctx:ToolContext,url:URL,identityName?:string,name?:string){
    const taskId=ctx.taskId!,key=taskId+':'+randomUUID();
    if(this.shutdownRequested||this.closing.has(taskId))throw new Error("任务浏览器正在关闭");
    if(this.sessions.size+this.starting.size>=3)throw new ToolError("浏览器环境并发已满，请关闭空闲环境后重试",{errorCode:"resource_busy",retryable:true});
    const starting=this.create(ctx,url,identityName);this.starting.set(key,starting);
    try{
      const s=await starting;
      if(this.shutdownRequested||this.closing.has(taskId)||ctx.signal?.aborted){await this.dispose(s);throw new Error("浏览器启动已取消");}
      s.name=(name??'').trim().slice(0,50)||'环境 '+(this.list(taskId).length+1);
      this.sessions.set(s.id,s);this.refreshIdle(s);return s;
    }finally{this.starting.delete(key);}
  }
  private tab(s:Session,id?:string){
    const t=id?s.tabs.get(id):s.tabs.values().next().value;
    if(!t||t.page.isClosed())throw new Error("标签页已关闭");return t;
  }
  private attach(s:Session,page:Page,human:boolean,worker?:string){
    const existing=[...s.tabs.values()].find(t=>t.page===page);if(existing){existing.human=human;existing.worker=worker;return existing;}
    if(s.tabs.size>=8){void page.close().catch(()=>{});throw new Error("每个环境最多打开 8 个标签页");}
    page.setDefaultTimeout(8000);page.setDefaultNavigationTimeout(15000);
    const tab:Tab={id:randomUUID(),page,title:'',loading:false,human,worker};s.tabs.set(tab.id,tab);
    page.on('close',()=>{
      s.tabs.delete(tab.id);
      if(tab.loginRequested){tab.loginRequested=false;if(![...s.tabs.values()].some(t=>t.loginRequested))s.authLocked=false;}
      for(const [key,ref] of this.workers)if(ref.environment===s.id&&ref.tab===tab.id)this.workers.delete(key);
    });
    const mainNavigation=(request:{isNavigationRequest():boolean;frame():unknown})=>{
      try{return request.isNavigationRequest()&&request.frame()===page.mainFrame();}catch{return false;}
    };
    const refresh=()=>{tab.loading=false;void this.refreshTab(tab);};
    page.on('domcontentloaded',refresh);
    page.on('load',refresh);
    page.on('framenavigated',frame=>{if(frame===page.mainFrame())void this.refreshTab(tab);});
    page.on('requestfailed',request=>{if(mainNavigation(request))tab.loading=false;});
    page.on('request',request=>{
      if(mainNavigation(request))tab.loading=true;
      const authorization=request.headers()['authorization'];
      if(!authorization||!/^https?:/.test(request.url()))return;
      void s.context.cookies(request.url()).then(cookies=>{
        if(this.sessions.has(s.id))s.headers.set(new URL(request.url()).origin,{authorization,cookieHash:this.cookieHash(cookies)});
      }).catch(()=>{});
    });
    return tab;
  }
  private async refreshTab(tab:Tab){
    try{if(!tab.page.isClosed())tab.title=(await tab.page.title()).trim().slice(0,200);}
    catch{/* Navigation can replace the execution context before the title is ready. */}
  }
  private cookieHash(cookies:Awaited<ReturnType<BrowserContext['cookies']>>){
    return createHash('sha256').update(JSON.stringify(cookies.map(c=>[c.name,c.value,c.domain,c.path]).sort())).digest('hex');
  }
  private async create(ctx: ToolContext, url: URL, identityName?: string): Promise<Session> {
    const taskId = ctx.taskId!;
    const origin = url.origin,environmentId=randomUUID();
    await this.allowed(taskId, origin,ctx.businessKind==='browser-human');
    const identity = identityName ? this.identities.get(taskId)?.get(identityName) : undefined;
    if (identityName && (!identity || identity.expires <= Date.now() || identity.origin !== origin || !insidePath(url, identity.path))) {
      throw new Error("任务登录态已过期或与访问范围不匹配");
    }
    let session: Session | undefined;
    const proxy = await this.traffic.browserProxy(
      async (target, method, connect) => {
        if ((identity && (target.origin !== origin || identity.expires <= Date.now())) ||
            (!connect && identity && !insidePath(target, identity.path))) return false;
        if (session?.crawl && !["GET", "HEAD", "CONNECT"].includes(method)) return false;
        await this.allowed(taskId, target.origin,true,true);
        if (connect) return true;
        const host = target.hostname.replace(/^\[|\]$/g, "");
        const decision = await this.assets.evaluateCandidates(
          [["url", target.href], [isIP(host) ? "ip" : "domain", host]], taskId,
        );
        return decision.allowed && decision.reason !== "rule-read-failed(fail-open)";
      },
      { taskId, intentId: ctx.intentId, browserEnvironmentId:environmentId },
      true,
    );
    let context: BrowserContext | undefined;
    const directories: string[] = [];
    try {
      const rootHost = process.getuid?.() === 0;
      const binary = process.env.GATYUSHA_BROWSER_EXECUTABLE ||
        chromium.executablePath();
      await access(binary, constants.X_OK).catch(() => {
        throw new Error("托管浏览器运行时未安装");
      });
      const profile = await mkdtemp(path.join(tmpdir(), "gatyusha-browser-profile-"));
      directories.push(profile);
      await registerTaskResource(this.pool,taskId,'runtime',profile);
      let executablePath = binary;
      if (rootHost) {
        // Playwright supervises the launcher. The browser itself runs with a
        // reduced UID and without supplementary groups from the host service.
        const launcher = await mkdtemp(path.join(tmpdir(), "gatyusha-browser-launch-"));
        directories.push(launcher);
        await registerTaskResource(this.pool,taskId,'runtime',launcher);
        executablePath = path.join(launcher, "launch");
        await writeFile(executablePath,
          '#!/bin/sh\nexec /usr/bin/setpriv --reuid=65534 --regid=65534 --clear-groups --no-new-privs "$GATYUSHA_BROWSER_BIN" "$@"\n',
          { mode: 0o700 },
        );
        await chown(profile, 65534, 65534);
      }
      await proxy.start();
      context = await chromium.launchPersistentContext(profile, {
        headless: true,
        timeout: 15_000,
        executablePath,
        env: { PATH: "/usr/bin:/bin", HOME: profile, LANG: "C.UTF-8", GATYUSHA_BROWSER_BIN: binary },
        proxy: { server: proxy.address(), bypass: "<-loopback>" },
        args: ["--disable-quic", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"],
        ignoreHTTPSErrors: true,
        serviceWorkers: "block",
        acceptDownloads: false,
        viewport: { width: 1100, height: 700 },
      });
      if (identity) {
        await context.addCookies(identity.state.cookies);
        await context.addInitScript((entries) => {
          const frame = globalThis as unknown as {
            location: { origin: string };
            localStorage: { setItem(key: string, value: string): void };
          };
          for (const entry of entries) {
            if (entry.origin === frame.location.origin) {
              for (const item of entry.localStorage) frame.localStorage.setItem(item.name, item.value);
            }
          }
        }, identity.state.origins);
      }
      await context.routeWebSocket("**/*", (socket) => socket.close());
      const page = context.pages()[0] ?? await context.newPage();
      page.setDefaultTimeout(8_000);
      page.setDefaultNavigationTimeout(15_000);
      session = {
        id: environmentId, name:"",shared:ctx.businessKind!=='browser-human',authLocked:ctx.businessKind==='browser-human',tabs:new Map(),headers:new Map(),taskId, worker: ctx.businessId, origin, proxy, directories,
        context, page, busy: false, human: false, crawl: false, basePath: identity?.path ?? "/",
      };
      this.attach(session,page,ctx.businessKind==='browser-human',ctx.businessKind==='browser-human'?undefined:ctx.businessId);
      context.on('page',p=>{void p.opener().then(opener=>{
        const owner=[...session!.tabs.values()].find(t=>t.page===opener);
        if([...session!.tabs.values()].some(t=>t.page===p))return;
        try{this.attach(session!,p,owner?.human??(ctx.businessKind==='browser-human'),owner?.worker);}catch{}
      });});
      await context.route('**/*',async route=>{
        try{
          const request=route.request(),p=request.frame().page();
          const tab=[...session!.tabs.values()].find(t=>t.page===p);
          await this.allowed(taskId,new URL(request.url()).origin,tab?.human===true,request.resourceType()!=="document");
          if(session!.authLocked&&!tab?.human)throw new Error('环境正在人工登录');
          await route.continue();
        }catch{await route.abort('blockedbyclient').catch(()=>{});}
      });
      return session;
    } catch (error) {
      await context?.close().catch(() => {});
      await proxy.stop();
      await Promise.allSettled(directories.map((dir) => rm(dir, { recursive: true, force: true })));
      throw error;
    }
  }

  private refreshIdle(session: Session) {
    clearTimeout(session.idle);
    session.idle = setTimeout(() => {
      if (session.busy) this.refreshIdle(session);
      else void this.remove(session);
    }, 15*60_000).unref();
  }

  private async dispose(session: Session) {
    clearTimeout(session.idle);
    await Promise.allSettled([session.context.close(), session.proxy.stop()]);
    await Promise.allSettled(session.directories.map((dir) => rm(dir, { recursive: true, force: true })));
  }

  private async remove(s:Session){
    try{await this.dispose(s);}finally{
      this.sessions.delete(s.id);
      for(const [key,ref]of this.workers)if(ref.environment===s.id)this.workers.delete(key);
    }
  }
  releaseWorker(taskId:number,businessId:string){
    for(const s of this.sessions.values())if(s.taskId===taskId)for(const t of s.tabs.values())if(t.worker===businessId)t.worker=undefined;
    this.workers.delete(taskId+':'+businessId);
  }
  pauseTask(taskId:number){
    for(const s of this.sessions.values())if(s.taskId===taskId){
      for(const t of s.tabs.values())if(!t.human){
        if(s.busy&&s.page===t.page)void t.page.close().catch(()=>{});
        else{t.human=true;t.worker=undefined;t.loginRequested=false;}
      }
      for(const [key,ref]of this.workers)if(ref.environment===s.id)this.workers.delete(key);
      this.refreshIdle(s);
    }
  }
  stopTask(taskId: number): Promise<void> {
    const previous = this.closing.get(taskId);
    if (previous) return previous;
    const stop = (async () => {
      this.identities.delete(taskId);
      const sessions = [...this.sessions.values()].filter((session) => session.taskId === taskId);
      await Promise.allSettled([
        ...sessions.map((session) => this.remove(session)),
        ...[...this.starting].filter(([key]) => key.startsWith(taskId + ":")).map(([, launch]) =>
          launch.then((session) => this.dispose(session))),
      ]);
    })().finally(() => this.closing.delete(taskId));
    this.closing.set(taskId, stop);
    return stop;
  }

  async shutdown() {
    this.shutdownRequested = true;
    const tasks = new Set([...this.sessions.values()].map((session) => session.taskId));
    for (const key of this.starting.keys()) tasks.add(Number(key.split(":")[0]));
    await Promise.all([...tasks].map((taskId) => this.stopTask(taskId)));
  }

  busy(taskId:number){return this.list(taskId).length>0||[...this.starting.keys()].some(key=>key.startsWith(taskId+':'));}
  list(taskId:number){
    return [...this.sessions.values()].filter(s=>s.taskId===taskId).map(s=>({
      id:s.id,name:s.name,worker:s.worker,url:s.context.pages().find(p=>!p.isClosed())?.url()??'',
      human:[...s.tabs.values()].some(t=>t.human),loginRequested:[...s.tabs.values()].some(t=>t.loginRequested),
      shared:s.shared,authLocked:s.authLocked,
      tabs:[...s.tabs.values()].filter(t=>!t.page.isClosed()).map(t=>({id:t.id,url:t.page.url(),title:t.title,loading:t.loading,human:t.human,worker:t.worker??'',loginRequested:t.loginRequested===true}))
    }));
  }
  async workspace(taskId:number){
    const row=(await this.pool.query("SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL",[taskId])).rows[0];
    if(!row)throw new Error('任务不存在');
    return {sessions:this.list(taskId),targets:taskWebTargets(row),can_open:!row.archived&&['created','running'].includes(row.status),paused:!!row.paused,lifecycle:row.status,idle_minutes:15};
  }
  async humanOpen(taskId:number,params:Record<string,unknown>){
    await this.task(taskId,true);const url=webUrl(String(params.url));
    const s=await this.open({businessKind:'browser-human',businessId:'task-'+taskId+'-human',agentKey:'human',taskId},url,undefined,String(params.name??''));
    const t=this.tab(s);
    try{await this.performTab(s,t,'navigate',{url:url.href});}catch(e){await this.remove(s);throw e;}
    return {environment_id:s.id,tab_id:t.id,sessions:this.list(taskId)};
  }
  /** Login state is shared by every tab in the environment: a hand-back from any human tab ends the pending request and moves the waiting Worker to the page the user just handed back. */
  private completeLoginHandoff(s:Session,t:Tab){
    const requested=[...s.tabs.values()].find(tab=>tab.id!==t.id&&tab.loginRequested&&!tab.page.isClosed());
    for(const tab of s.tabs.values())tab.loginRequested=false;
    s.authLocked=false;
    if(!requested)return;
    const entry=[...this.workers.entries()].find(([,ref])=>ref.environment===s.id&&ref.tab===requested.id);
    if(!entry)return;
    const [key]=entry,businessId=key.slice(String(s.taskId).length+1);
    if(requested.worker===businessId)requested.worker=undefined;
    t.worker=businessId;
    this.workers.set(key,{environment:s.id,tab:t.id});
  }
  private pendingLogin(taskId:number,exceptEnvironment:string){
    for(const s of this.sessions.values()){
      if(s.taskId!==taskId||s.id===exceptEnvironment)continue;
      const tab=[...s.tabs.values()].find(tab=>tab.loginRequested&&!tab.page.isClosed());
      if(tab)return {environment_id:s.id,tab_id:tab.id};
    }
    return undefined;
  }
  private async performTab(s:Session,t:Tab,action:string,params:Record<string,unknown>){
    if(s.busy)throw new ToolError('浏览器环境正在执行操作，请稍后重试',{errorCode:'resource_busy',retryable:true});
    s.page=t.page;return {...await this.perform(s,action,params),environment_id:s.id,tab_id:t.id};
  }
  async humanAction(taskId:number,id:string,action:string,params:Record<string,unknown>){
    await this.task(taskId,true);const s=this.find(taskId,id);
    if(action==='close_environment'){await this.remove(s);return {closed:true};}
    if(action==='rename'){s.name=String(params.name??'').trim().slice(0,50)||s.name;return {name:s.name};}
    if(s.busy)throw new ToolError('浏览器环境正在执行操作，请稍后重试',{errorCode:'resource_busy',retryable:true});
    if(action==='new_tab'){
      if(s.tabs.size>=8)throw new Error('每个环境最多打开 8 个标签页');
      const url=webUrl(String(params.url));await this.allowed(taskId,url.origin,true);
      if(s.busy)throw new ToolError('浏览器环境正在执行操作，请稍后重试',{errorCode:'resource_busy',retryable:true});
      let t:Tab;s.busy=true;
      try{t=this.attach(s,await s.context.newPage(),true);}finally{s.busy=false;}
      const p=t.page;
      try{return await this.performTab(s,t,'navigate',{url:url.href});}catch(e){await p.close();throw e;}
    }
    const t=this.tab(s,params.tab_id?String(params.tab_id):undefined);
    if(action==='take'||action==='release'||action==='login'){
      if(action==='take'||action==='login'){t.human=true;t.worker=undefined;}
      if(action==='login')s.authLocked=true;
      if(action==='release'){t.human=false;t.worker=undefined;this.completeLoginHandoff(s,t);s.shared=true;}
      this.refreshIdle(s);return {human:t.human,authLocked:s.authLocked};
    }
    if(action==='handoff'){
      const url=webUrl(t.page.url());await this.allowed(taskId,url.origin,true);
      const saved=await this.assets.upsertSource({type:'endpoint',url:url.href,method:'GET',task_id:taskId,source:'browser',page_title:(await t.page.title()).slice(0,200)},{viaAgent:false,endpointTool:true});
      if(!saved.ok)throw new Error(saved.error??'页面线索保存失败');
      await this.notify(taskId,'用户交接浏览器环境 '+s.name+' ('+s.id+')，标签页 '+t.id+'，当前页面 '+url.href+'；'+String(params.note??'').slice(0,1000)+'。通过 task_browser 使用该环境/标签页；http_request 可用 browser_environment 引用其 Cookie 和已观察到的认证头。');
      s.shared=true;t.human=false;t.worker=undefined;this.completeLoginHandoff(s,t);
      this.refreshIdle(s);return {shared:true,human:false};
    }
    if(action==='close_tab'){if(!t.human)throw new Error('请先接管标签页');await t.page.close();return {closed:true};}
    if(action!=='screenshot'&&!t.human)throw new Error('请先接管标签页');
    if(!['screenshot','point','type','enter','key','scroll','navigate','back','forward','reload'].includes(action))throw new Error('不支持的操作');
    return this.performTab(s,t,action,params);
  }
  async authHeaders(ctx:ToolContext,id:string,address:string){
    if(!ctx.taskId||ctx.agentKey!=='worker'||ctx.manualInvocation)throw new Error('认证环境仅供当前任务 Worker 使用');
    await this.task(ctx.taskId);ctx.signal?.throwIfAborted();
    const s=this.find(ctx.taskId,id),url=webUrl(address);await this.allowed(ctx.taskId,url.origin);
    if(!s.shared||s.authLocked)throw new Error('浏览器环境尚未交给 Agent，或正在人工登录');
    if(![...s.tabs.values()].some(t=>{try{return new URL(t.page.url()).origin===url.origin;}catch{return false;}}))throw new Error('请先在该环境访问目标站点');
    this.refreshIdle(s);
    const cookies=await s.context.cookies(address),headers:Record<string,string>={};
    if(cookies.length)headers.cookie=cookies.map(c=>c.name+'='+c.value).join('; ');
    const auth=s.headers.get(url.origin),hash=this.cookieHash(cookies);
    if(auth?.cookieHash===hash)headers.authorization=auth.authorization;
    else if(auth)s.headers.delete(url.origin);
    return {headers,receipt:{environment_id:s.id,name:s.name,revision:createHash('sha256').update(hash+'\0'+(headers.authorization??'')).digest('hex').slice(0,12),authorization_observed:!!headers.authorization},
      acceptResponse:async(response:Record<string,unknown>)=>{
        if(!this.sessions.has(s.id))return;
        this.refreshIdle(s);
        await this.task(ctx.taskId!);
        if(this.cookieHash(await s.context.cookies(address))!==hash)return;
        const values=response['set-cookie'];if(!values)return;
        const h=new CookieHeaders();for(const value of Array.isArray(values)?values:[values])h.append('set-cookie',String(value));
        for(const cookie of getSetCookies(h)){
          const domain=(cookie.domain??url.hostname).replace(/^\\./,'');
          if(url.hostname!==domain&&!url.hostname.endsWith('.'+domain))continue;
          const scopePath=cookie.path?.startsWith('/')?cookie.path:url.pathname.slice(0,url.pathname.lastIndexOf('/')+1)||'/';
          await s.context.addCookies([{name:cookie.name,value:cookie.value,domain:cookie.domain??url.hostname,path:scopePath,
            ...(cookie.maxAge!==undefined?{expires:Math.floor(Date.now()/1000)+Math.max(-1,cookie.maxAge)}:cookie.expires?{expires:Math.floor(new Date(cookie.expires).getTime()/1000)}:{}),
            httpOnly:!!cookie.httpOnly,secure:!!cookie.secure,sameSite:cookie.sameSite==='None'?'None':cookie.sameSite==='Strict'?'Strict':'Lax'}]);
        }
      }};

  }
  async execute(ctx:ToolContext,params:Record<string,unknown>){
    if(!ctx.taskId||ctx.agentKey!=='worker'||ctx.manualInvocation)throw new Error('浏览器仅用于当前任务 Worker');
    await this.task(ctx.taskId);ctx.signal?.throwIfAborted();
    let action=String(params.action);const key=ctx.taskId+':'+ctx.businessId;
    if(params.open_mode!==undefined&&(action!=='open'||!['current','new_tab'].includes(String(params.open_mode))))throw new Error('open_mode 仅用于 open，取值 current 或 new_tab');
    const openInNewTab=action==='open'&&params.open_mode==='new_tab';
    if(action==='list')return {environments:this.list(ctx.taskId)};
    const previousRef=this.workers.get(key);
    let ref=previousRef,s=params.environment_id?this.find(ctx.taskId,String(params.environment_id)):ref?this.sessions.get(ref.environment):undefined;
    let createdEnvironment=false,createdTab=false;
    if(action==='new_environment')s=undefined;
    if(s&&params.identity&&action!=='publish_auth')throw new Error('切换已发布身份需要独立的新环境，请先关闭当前 Worker 标签页');
    if(!s&&(action==='open'||action==='crawl'||action==='new_environment')){
      const rawUrl=params.url===undefined||params.url===null?'':String(params.url).trim();
      if(!rawUrl)throw new Error(action==='new_environment'
        ?'new_environment 必须提供 url（例如 https://example.com/login）以创建独立环境；同一环境内所有标签页共享登录态，切换账号必须新建环境，不能复用他人环境'
        :'该操作需要提供 url');
      const url=webUrl(rawUrl);
      if(action==='new_environment'&&!params.identity){
        const waiting=[...this.sessions.values()].find(v=>v.taskId===ctx.taskId&&[...v.tabs.values()].some(tab=>tab.loginRequested&&!tab.page.isClosed()&&tab.page.url().startsWith(url.origin+'/')));
        const waitingTab=waiting?[...waiting.tabs.values()].find(tab=>tab.loginRequested&&!tab.page.isClosed()):undefined;
        if(waiting&&waitingTab)return {status:'waiting_for_user',retryable:false,environment_id:waiting.id,tab_id:waitingTab.id,message:'浏览器正在等待人工登录，请等待交接后复用现有环境，不要新建替代环境'};
      }
      const reserved=[...this.sessions.values()].find(v=>v.taskId===ctx.taskId&&(!v.shared||v.authLocked)&&[...v.tabs.values()].some(t=>t.page.url().startsWith(url.origin+'/')));
      if(reserved&&action!=='new_environment')return {status:'waiting_for_user',retryable:false,environment_id:reserved.id,message:'用户正在准备此站点的环境，请等待交接或继续其他检查'};
      s=!params.identity&&action!=='new_environment'?[...this.sessions.values()].find(v=>v.taskId===ctx.taskId&&v.shared&&!v.authLocked&&[...v.tabs.values()].some(t=>t.page.url().startsWith(url.origin+'/'))):undefined;
      if(!s){s=await this.open(ctx,url,params.identity?String(params.identity):undefined,String(params.name??''));createdEnvironment=true;}
    }
    if(!s)throw new Error('请先 list 选择环境，或 open 打开浏览器');
    if(!s.shared||s.authLocked)return {status:'waiting_for_user',retryable:false,environment_id:s.id,message:'环境正在人工操作或登录，请继续其他独立检查，等待交接通知'};
    if(s.busy)throw new ToolError('浏览器环境正在执行操作',{errorCode:'resource_busy',retryable:true});
    if(openInNewTab&&!createdEnvironment)action='new_tab';
    let t=action==='new_tab'?undefined:params.tab_id?this.tab(s,String(params.tab_id)):ref&&ref.environment===s.id?s.tabs.get(ref.tab):undefined;
    if(action==='new_tab'||!t){
      if(action!=='new_tab')t=[...s.tabs.values()].find(tab=>!tab.human&&(!tab.worker||tab.worker===ctx.businessId)&&!tab.page.isClosed());
      if(!t){
        if(s.tabs.size>=8)throw new Error('每个环境最多打开 8 个标签页');
        s.busy=true;
        try{t=this.attach(s,await s.context.newPage(),false,ctx.businessId);createdTab=true;}finally{s.busy=false;}
      }
    }
    if(t.human||t.worker&&t.worker!==ctx.businessId)return {status:'waiting_for_user',retryable:false,environment_id:s.id,tab_id:t.id,message:'标签页由用户或其他 Worker 操作，请选择空闲标签页'};
    if(s.busy)throw new ToolError('浏览器环境正在执行操作',{errorCode:'resource_busy',retryable:true});
    t.worker=ctx.businessId;this.workers.set(key,{environment:s.id,tab:t.id});
    if(action==='close'||action==='close_tab'){await t.page.close();this.workers.delete(key);return {closed:true};}
    if(action==='request_login'){
      const local=[...s.tabs.values()].find(tab=>tab.id!==t.id&&tab.loginRequested&&!tab.page.isClosed());
      if(local)return {status:'waiting_for_user',retryable:false,environment_id:s.id,tab_id:local.id,message:'另一个标签页正在等待人工接管，请等待交接或继续其他检查'};
      const other=this.pendingLogin(ctx.taskId,s.id);
      if(other)return {status:'waiting_for_user',retryable:false,...other,message:'另一个浏览器环境正在等待人工接管，请等待交接或继续其他检查'};
      t.loginRequested=true;s.authLocked=true;const deadline=Date.now()+(await this.loginWaitSeconds())*1000;
      try{
        while(t.loginRequested&&!t.page.isClosed()&&this.sessions.has(s.id)&&Date.now()<deadline)await delay(250,undefined,{signal:ctx.signal});
        const bound=this.workers.get(key);
        return {login_handoff:t.loginRequested?'timed_out':'returned',environment_id:s.id,tab_id:bound&&bound.environment===s.id?bound.tab:t.id};
      }finally{
        t.loginRequested=false;
        if(![...s.tabs.values()].some(tab=>tab.loginRequested))s.authLocked=false;
      }
    }
    s.page=t.page;
    const cancel=()=>{if(!t!.human)void t!.page.close().catch(()=>{});};ctx.signal?.addEventListener('abort',cancel,{once:true});
    try{
      ctx.signal?.throwIfAborted();
      if(action==='crawl'){s.busy=true;s.crawl=true;try{return {...await this.crawl(s,ctx,String(params.url),Number(params.limit??5)),environment_id:s.id,tab_id:t.id};}finally{s.busy=false;s.crawl=false;this.refreshIdle(s);}}
      if(action==='publish_auth'){s.busy=true;try{return await this.publish(s,String(params.identity??''),String(params.path??'/'));}finally{s.busy=false;this.refreshIdle(s);}}
      return await this.performTab(s,t,action==='new_tab'||action==='new_environment'?'navigate':action,params);
    }catch(error){
      if(createdEnvironment)await this.remove(s);
      else if(createdTab)await t.page.close().catch(()=>{});
      if((createdEnvironment||createdTab)&&previousRef){
        const previous=this.sessions.get(previousRef.environment)?.tabs.get(previousRef.tab);
        if(previous&&!previous.human&&previous.worker===ctx.businessId&&!previous.page.isClosed())this.workers.set(key,previousRef);
      }
      throw error;
    }finally{ctx.signal?.removeEventListener('abort',cancel);}
  }

  private async perform(session: Session, action: string, params: Record<string, unknown>) {
    session.busy = true;
    this.refreshIdle(session);
    const page = session.page;
    try {
      if (action === "open" || action === "navigate") {
        const url = webUrl(String(params.url));
        await this.allowed(session.taskId,url.origin,[...session.tabs.values()].find(t=>t.page===page)?.human===true);
        if(!insidePath(url,session.basePath))throw new Error("目标不在环境路径范围");
        await page.goto(url.href, { waitUntil: "domcontentloaded" });
      } else if(action==='back')await page.goBack({waitUntil:'domcontentloaded'});
      else if(action==='forward')await page.goForward({waitUntil:'domcontentloaded'});
      else if(action==='reload')await page.reload({waitUntil:'domcontentloaded'});
      else if(action==='scroll')await page.mouse.wheel(Math.max(-1500,Math.min(1500,Number(params.x)||0)),Math.max(-1500,Math.min(1500,Number(params.y)||0)));
      else if(action==='key'){
        const key=String(params.key);if(!['Tab','Shift+Tab','Enter','Backspace','Delete','Escape','ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown','ControlOrMeta+A'].includes(key))throw new Error('不支持的按键');
        await page.keyboard.press(key);
      } else if (action === "click") await page.locator(String(params.selector)).click();
      else if (action === "fill") await page.locator(String(params.selector)).fill(String(params.text ?? "").slice(0, 4096));
      else if (action === "point") {
        const x = Number(params.x), y = Number(params.y);
        if (!(x >= 0 && x < 1100 && y >= 0 && y < 700)) throw new Error("坐标超出浏览器视口");
        await page.mouse.click(x, y);
      } else if (action === "type") await page.keyboard.insertText(String(params.text ?? "").slice(0, 4096));
      else if (action === "enter") await page.keyboard.press("Enter");
      else if (action === "screenshot") {
        const jpeg = await page.screenshot({ type: "jpeg", quality: 70, timeout: 8_000 });
        return { url: page.url(), image: jpeg.toString("base64"), width: 1100, height: 700 };
      } else if (action !== "snapshot") throw new Error("不支持的浏览器操作");
      return { url: page.url(), snapshot: (await page.locator("body").ariaSnapshot()).slice(0, 12_000) };
    } finally {
      const tab=[...session.tabs.values()].find(t=>t.page===page);
      if(tab){tab.loading=false;await this.refreshTab(tab);}
      session.busy = false;
    }
  }

  private async publish(session: Session, name: string, path: string) {
    if (!/^[\p{L}\p{N}_-]{1,50}$/u.test(name) || !path.startsWith("/") || path.includes("?") || path.includes("#") || path.includes("\\")) {
      throw new Error("请输入账号标识与应用路径");
    }
    const url = webUrl(session.page.url());
    if (url.origin !== session.origin || !insidePath(url, path) || !insidePath(url, session.basePath) ||
        !insidePath(new URL(session.origin + path), session.basePath)) {
      throw new Error("登录态路径必须覆盖当前页面且在当前会话范围内");
    }
    const state = await session.context.storageState();
    const host = url.hostname;
    state.cookies = state.cookies.filter((cookie) => cookie.domain.replace(/^\./, "") === host);
    state.origins = state.origins.filter((entry) => entry.origin === session.origin);
    if (!state.cookies.length && !state.origins.some((entry) => entry.localStorage.length)) throw new Error("当前页面尚未获得登录态");
    if (Buffer.byteLength(JSON.stringify(state)) > 256 * 1024) throw new Error("登录态超出保存上限");
    let accounts = this.identities.get(session.taskId);
    if (!accounts) this.identities.set(session.taskId, accounts = new Map());
    if (accounts.size >= 8 && !accounts.has(name)) throw new Error("任务登录态数量已达上限");
    accounts.set(name, { origin: session.origin, path, state, expires: Date.now() + 30 * 60_000 });
    return { identity: name, origin: session.origin, path };
  }

  private async crawl(session: Session, ctx: ToolContext, initial: string, requested: number) {
    const limit = Number.isSafeInteger(requested) ? Math.max(1, Math.min(10, requested)) : 5;
    const first = webUrl(initial);
    if (first.origin !== session.origin || !insidePath(first, session.basePath)) throw new Error("侦察入口不在当前会话范围");
    const queue = [first.href], visited = new Set<string>();
    const results: { url: string; asset_id: number; status: number }[] = [];
    while (queue.length && visited.size < limit) {
      ctx.signal?.throwIfAborted();
      if (ctx.canExecute && !await ctx.canExecute()) throw new Error("任务执行已停止");
      const url = queue.shift()!;
      if (visited.has(url)) continue;
      visited.add(url);
      const response = await session.page.goto(url, { waitUntil: "domcontentloaded" });
      if (!response || response.status() >= 400) continue;
      const endpoint = webUrl(session.page.url());
      if (endpoint.origin !== session.origin || !insidePath(endpoint, session.basePath)) continue;
      const names = [...new Set(endpoint.searchParams.keys())];
      endpoint.search = ""; endpoint.hash = "";
      const saved = await this.assets.upsertSource({
        type: "endpoint", url: endpoint.href, method: "GET", source: "agent",
        task_id: session.taskId, owner_node_id: ctx.intentId, status_code: response.status(),
        params: names.map((name) => ({ name, in: "query" })),
      }, { viaAgent: true, endpointTool: true });
      if (saved.ok && saved.asset) {
        results.push({ url: endpoint.href, asset_id: Number(saved.asset.id), status: response.status() });
        this.notify(session.taskId);
      }
      const links = await session.page.locator("a[href]").evaluateAll((items) =>
        items.slice(0, 50).map((item) => (item as unknown as { href: string }).href),
      );
      for (const href of links) {
        try {
          const link = webUrl(href);
          link.search = ""; link.hash = "";
          if (link.origin === session.origin && insidePath(link, session.basePath) &&
              !/(?:logout|signout|delete|remove|reset)/i.test(link.pathname) &&
              !visited.has(link.href) && !queue.includes(link.href) && queue.length < 50) queue.push(link.href);
        } catch { /* Ignore non-web links. */ }
      }
    }
    return { visited: visited.size, endpoints: results };
  }
}
