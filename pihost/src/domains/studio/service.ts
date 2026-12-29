import {employeePersonas} from '../agents/employee-dialogue.ts';
import type {Pool} from 'pg';
import {studioLiveActors,type StudioLiveActor} from './runtime.ts';
export type StudioState='working'|'waiting'|'idle'|'blocked'|'paused'|'done'|'stopped';
interface Row { [key:string]:any }
const clean=(v:unknown,max=180)=>String(v??'').replace(/\s+/g,' ').trim().slice(0,max);
export function studioIdentity(owner:number,worker:string,nodeId?:number):string {
 const slot=worker.match(/^(?:work#|worker-task\d+-)(\d+)$/);
 return owner+':'+(slot?'worker:'+slot[1]:worker==='mainagent'?'main':worker==='planner'?'planner':worker||'intent:'+nodeId);
}
function role(worker:string,kind=''):string {
 if(worker==='business_logic')return '业务逻辑研究员';
 if(worker==='counter_planner')return '反向探索规划师';
 if(worker==='mainagent')return '测试负责人';
 if(worker==='planner'||kind==='planner')return '测试规划师';
 if(/report/.test(worker+' '+kind))return '报告研究员';
 if(/model/.test(worker+' '+kind))return '业务建模研究员';
 if(worker==='goals'||kind==='goals')return '目标分析员';
 if(/^(work#|worker-task)/.test(worker)||kind==='worker')return '安全测试工程师';
 return '专项研究员';
}
function capability(text:string):string{
 if(/逆向|签名|加密|脚本|javascript|\.js\b/i.test(text))return '代码与逆向分析';
 if(/越权|权限|账号|订单|业务|身份/.test(text))return '业务安全验证';
 if(/指纹|入口|侦察|资产|爬虫/.test(text))return '资产与入口侦察';
 if(/poc|cve|组件|漏洞情报/i.test(text))return '漏洞资料核对';
 return '安全检查';
}
export class StudioService {
 constructor(private pool:Pool,private live:(ids:readonly number[])=>StudioLiveActor[]=studioLiveActors){}
 async read(taskId:number){
  const db=await this.pool.connect();
  try{
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const task=(await db.query("SELECT id,name,goal,status,paused,queued,kind,exploration_id,updated_at FROM tasks WHERE id=$1 AND deleted_at IS NULL",[taskId])).rows[0];
  if(!task||task.kind==='modeling'){await db.query('COMMIT');return null;}
  // Only directly attached modeling runs are included, never related/inherited test tasks.
  const children=(await db.query("SELECT DISTINCT t.id,t.status,t.paused,t.stopped_reason FROM task_business_models m JOIN tasks t ON t.id=m.modeling_task_id WHERE m.task_id=$1 AND t.deleted_at IS NULL ORDER BY t.id",[taskId])).rows;
  const specialists=new Map((await db.query("SELECT role,state,last_error,rounds FROM task_planning_roles WHERE task_id=$1",[taskId])).rows.map(r=>[String(r.role),r]));
  const specialistDegraded=(worker:string)=>specialists.get(worker)?.state==='degraded';
  const strategyCfg=(await db.query("SELECT COALESCE((config->>'enabled')::boolean,true) enabled,COALESCE((config->>'max_rounds')::int,24) max_rounds FROM strategic_settings WHERE id=true")).rows[0];
  const specialistsOn=strategyCfg?.enabled!==false,maxRounds=Number(strategyCfg?.max_rounds)||24;
  const specialistOff=(worker:string)=>!specialistsOn&&['business_logic','counter_planner'].includes(worker);
  const specialistExhausted=(worker:string)=>{const st=specialists.get(worker);return !!st&&Number(st.rounds)>=maxRounds;};
  const owners=[taskId,...children.map(r=>Number(r.id))];
  const ownerStates=new Map(children.map(r=>[Number(r.id),r]));
  const latest=await db.query("SELECT DISTINCT ON(a.exploration_id,a.worker) a.id,a.node_id,a.worker,a.kind,a.tool,a.is_error,left(a.summary,220) summary,a.created_at,t.id owner FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=ANY($1::bigint[]) AND a.worker IS NOT NULL AND a.worker<>'' AND a.worker NOT IN('system','user','human','fingerprint-bootstrap') AND a.kind NOT IN('thinking','usage') ORDER BY a.exploration_id,a.worker,a.id DESC LIMIT 160",[owners]);
  const tail=await db.query("SELECT a.id,a.node_id,a.worker,a.kind,a.tool,a.is_error,left(a.summary,220) summary,a.created_at,t.id owner FROM activity a JOIN tasks t ON t.exploration_id=a.exploration_id WHERE t.id=ANY($1::bigint[]) AND a.kind NOT IN('thinking','usage') ORDER BY a.id DESC LIMIT 80",[owners]);
  const nodes=await db.query("SELECT id,task_id,title,state,claimed_by,claimed_at,payload->>'authored_by' authored_by,updated_at FROM exploration_nodes WHERE task_id=ANY($1::bigint[]) AND kind='intent' ORDER BY (state='running') DESC,id DESC LIMIT 500",[owners]);
  const reviews=await db.query("SELECT ip.id,ip.agent_name,ip.tool_name,ip.reason,tc.business_id FROM intercept_pending ip LEFT JOIN tool_calls tc ON tc.id=ip.tool_call_id WHERE ip.task_id=ANY($1::text[]) AND ip.status='pending' ORDER BY ip.id DESC LIMIT 50",[owners.map(String)]);
  const links=await db.query("SELECT DISTINCT src.id source_intent,f.id fact_id,dst.id target_intent,dst.created_at,left(f.title,160) summary FROM exploration_nodes f JOIN exploration_edges e1 ON e1.dst_id=f.id JOIN exploration_nodes src ON src.id=e1.src_id AND src.kind='intent' AND src.task_id=$1 JOIN exploration_edges e2 ON e2.src_id=f.id AND e2.rel='derived_from' JOIN exploration_nodes dst ON dst.id=e2.dst_id AND dst.kind='intent' AND dst.task_id=$1 WHERE f.task_id=$1 AND f.kind IN('fact','finding') ORDER BY dst.id DESC LIMIT 30",[taskId]);
  const counts=await db.query("SELECT (SELECT count(*)::int FROM findings WHERE task_id=$1) findings,(SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='open') waiting,(SELECT count(*)::int FROM exploration_nodes WHERE task_id=$1 AND kind='intent' AND state='running') running",[taskId]);
  const live=this.live(owners),nodeMap=new Map(nodes.rows.map(n=>[Number(n.id),n])),actors=new Map<string,Row>();
  const ended=['done','failed','timeout'].includes(task.status),paused=task.paused||task.status==='paused';
  const add=(owner:number,worker:string,kind='',nodeId?:number)=>{
   const id=studioIdentity(owner,worker,nodeId);if(actors.has(id))return actors.get(id)!;
   const r=role(worker,kind),slot=worker.match(/(?:work#|worker-task\d+-)(\d+)$/)?.[1];
   const profile=employeePersonas.roles[worker]||employeePersonas.roles[kind];const name=slot?employeePersonas.roles.worker!.role+' · '+Number(slot):profile?.role||clean(worker,24);
   const ownerState=ownerStates.get(owner),ownerFailed=!!ownerState&&['failed','timeout'].includes(String(ownerState.status));
   const a:Row={id,owner_task_id:owner,source_worker:worker,kind,role:r,name,state:ended?(task.status==='done'?'done':'stopped'):ownerFailed?'stopped':paused||ownerState?.paused?'paused':'idle',current_work:ended?'本轮工作已结束':ownerFailed?(ownerState.status==='timeout'?'执行超时：':'执行异常：')+clean(ownerState.stopped_reason,140):'等待工作',intent_id:null,last_activity_at:null,live:false,sessions:[],activity:[],capability:'',preferred_seat:worker==='mainagent'?0:worker==='planner'?1:slot?Number(slot)+1:null,phase:null};
   actors.set(id,a);return a;
  };
  for(const employee of (await db.query("SELECT key FROM agents WHERE key IN('business_logic','counter_planner') AND enabled ORDER BY key")).rows){
   const actor=add(taskId,employee.key,'planner'),st=specialists.get(String(employee.key));
   if(!specialistsOn&&!ended&&!paused){
    actor.state='paused';actor.current_work='专项研判已停用';
   }else if(st&&specialistExhausted(String(employee.key))&&!ended&&!paused){
    actor.state='stopped';actor.current_work='专项研判轮次已用完（'+Number(st.rounds)+'/'+maxRounds+'）';
   }else if(st?.state==='degraded'&&!ended&&!paused){
    actor.state='stopped';
    actor.current_work='执行异常：'+clean(String(st.last_error||'本轮研判未提交完整结论').replace(/^Error:\s*/,''),140);
   }else actor.current_work=ended?'本轮工作已结束':paused?'任务已暂停':employee.key==='business_logic'?'等待业务模型与证据':'等待独立研判线索';
  }
  for(const row of latest.rows){
   const a=add(Number(row.owner),row.worker,'',row.node_id?Number(row.node_id):undefined),node=nodeMap.get(Number(row.node_id));
   if(a.last_activity_at&&new Date(a.last_activity_at)>=new Date(row.created_at))continue;
   a.last_activity_at=row.created_at;a.last_summary=clean(row.summary);a.last_tool=row.tool||'';
   a.intent_id=node?String(node.id):null;
   const failedOwner=ownerStates.get(Number(row.owner));if((!failedOwner||!['failed','timeout'].includes(String(failedOwner.status)))&&!specialistDegraded(String(row.worker))&&!specialistOff(String(row.worker))&&!specialistExhausted(String(row.worker)))a.current_work=node?clean(node.title):row.is_error?'上轮执行已结束':a.last_summary||a.current_work;
   if(ownerStates.get(Number(row.owner))?.paused&&!ended)a.state='paused';
   a.capability=capability(a.current_work);
  }
  const ranked=[...live].sort((a,b)=>Number(a.streaming)-Number(b.streaming)||
   Number(a.businessId.endsWith('-final'))-Number(b.businessId.endsWith('-final'))||
   Number(reviews.rows.some(r=>r.business_id===a.businessId))-Number(reviews.rows.some(r=>r.business_id===b.businessId)));
  for(const item of ranked){
   const a=add(item.taskId,item.worker,item.kind,item.nodeId);
   a.kind=item.kind;a.role=role(item.worker,item.kind);a.live=true;
   a.sessions.push({session_id:item.sessionId,business_id:item.businessId,conversation_id:item.conversationId??null,intent_id:item.nodeId?String(item.nodeId):null,streaming:item.streaming});
   const node=nodeMap.get(item.nodeId??0),keepDegraded=(specialistDegraded(item.worker)||specialistExhausted(item.worker)||specialistOff(item.worker))&&!item.streaming;
   if(node&&!keepDegraded){a.intent_id=String(node.id);a.current_work=clean(node.title);a.capability=capability(a.current_work);}
   if(!keepDegraded&&((!ended&&!paused&&!task.queued&&!ownerStates.get(item.taskId)?.paused)||(item.worker==='mainagent'||item.kind==='mainagent'&&['business_logic','counter_planner'].includes(item.worker)))){
    a.state=item.streaming?'working':'waiting';
    if(!node){
     const phase=item.worker==='planner'
      ? item.businessId==='task-'+item.taskId+'-goals'?'拆解任务目标'
       :item.businessId==='task-'+item.taskId+'-final'?'整理报告与证据':'规划下一轮工作'
      :a.role==='业务建模研究员'?'梳理业务结构'
       :a.role==='报告研究员'?'整理报告与证据'
        :a.role==='测试负责人'?'处理任务对话':null;
     a.phase=phase;
     a.current_work=phase??'处理当前任务';
    }
    const approval=reviews.rows.find(r=>r.business_id===item.businessId);
    if(approval){a.state='blocked';a.current_work='等待操作审批';a.blocked_reason=clean(approval.reason)||'需要人工确认 '+approval.tool_name;}
   }
  }
  // Durable claims with no live hosted session must not be advertised as working.
  for(const node of nodes.rows.filter(n=>n.state==='running'&&n.claimed_by)){
   const a=add(Number(node.task_id),String(node.claimed_by),'worker',Number(node.id));
   if(!a.live){a.intent_id=String(node.id);a.current_work=clean(node.title);if(!ended&&!paused&&!ownerStates.get(Number(node.task_id))?.paused){a.state='waiting';a.blocked_reason='等待执行会话恢复';}}
  }
  for(const row of tail.rows){const id=studioIdentity(Number(row.owner),row.worker,row.node_id?Number(row.node_id):undefined),a=actors.get(id);if(a&&a.activity.length<8)a.activity.push({id:String(row.id),kind:row.kind,tool:row.tool||'',summary:clean(row.summary),is_error:row.is_error,intent_id:row.node_id?String(row.node_id):null,ts:row.created_at});}
  const ordered=[...actors.values()].sort((a,b)=>(a.preferred_seat??100)-(b.preferred_seat??100)||a.id.localeCompare(b.id));
  const ownerForIntent=(id:unknown)=>{
   const liveActor=ordered.find(a=>a.sessions.some((s:Row)=>s.intent_id===String(id)));
   if(liveActor)return liveActor.id;
   const n=nodeMap.get(Number(id));if(n?.claimed_by)return studioIdentity(Number(n.task_id),n.claimed_by,Number(id));
   const event=tail.rows.find(a=>String(a.node_id)===String(id)&&/^(work#|worker-task)/.test(String(a.worker)));
   return event?studioIdentity(Number(event.owner),event.worker,Number(id)):null;
  };
  const handoffs=links.rows.map(l=>({id:String(l.fact_id)+':'+l.target_intent,source_actor:ownerForIntent(l.source_intent),target_actor:ownerForIntent(l.target_intent),source_intent:String(l.source_intent),target_intent:String(l.target_intent),fact_id:String(l.fact_id),summary:clean(l.summary),at:nodeMap.get(Number(l.target_intent))?.claimed_at??l.created_at}));
  const planner=actors.get(studioIdentity(taskId,'planner'));
  const briefings=planner?nodes.rows.filter(n=>Number(n.task_id)===taskId&&n.authored_by==='planner'&&
   n.claimed_by&&n.claimed_at&&['running','done','failed'].includes(n.state)).slice(0,16).map(n=>({
    id:String(n.id)+':'+new Date(n.claimed_at).toISOString(),
    source_actor:planner.id,
    target_actor:studioIdentity(taskId,n.claimed_by,Number(n.id)),
    intent_id:String(n.id),summary:clean(n.title,90),claimed_at:new Date(n.claimed_at).toISOString(),
   })).filter(b=>actors.has(b.target_actor)):[];
  const board=nodes.rows.filter(n=>Number(n.task_id)===taskId&&n.authored_by==='planner'&&n.state==='open')
   .sort((a,b)=>Number(b.id)-Number(a.id)).slice(0,3).map(n=>({intent_id:String(n.id),summary:clean(n.title,90)}));
  const result={task:{id:String(task.id),name:clean(task.name||task.goal),status:task.status,paused,queued:task.queued},actors:ordered,handoffs,briefings,board,stats:{...counts.rows[0],working:ordered.filter(a=>a.state==='working').length,pending_approvals:reviews.rowCount??0},cursor:tail.rows[0]?String(tail.rows[0].id):'0',observed_at:new Date().toISOString(),capacity:12};
  await db.query('COMMIT');return result;
  }catch(error){await db.query('ROLLBACK').catch(()=>{});throw error;}finally{db.release();}
 }
}
