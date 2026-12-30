import type {IncomingMessage,ServerResponse} from 'node:http';
import type {AppContext} from './server.ts';
import {ExplorationService,nodeDTO,goalDTO,type GraphNode} from '../domains/exploration/service.ts';
import {directExplorationScope} from '../domains/exploration/scope.ts';
import {reopenExploration} from '../domains/tasks/completion.ts';
import {summarizeGraph} from '../domains/exploration/graph-summary.ts';
import {intentHasOpenObligationsSQL} from '../domains/tasks/obligations.ts';

export async function routeExploration(req:IncomingMessage,res:ServerResponse,url:URL,ctx:AppContext,
  json:(res:ServerResponse,status:number,value:unknown)=>void,readJson:(req:IncomingMessage)=>Promise<Record<string,unknown>|null>):Promise<boolean>{
  const path=url.pathname, method=req.method??'GET';
  const detail=/^\/api\/tasks\/([1-9]\d*)\/graph\/nodes\/([1-9]\d*)$/.exec(path);
  if(detail){
    if(method!=='GET'){json(res,405,{error:'method not allowed'});return true;}
    const taskId=Number(detail[1]),id=Number(detail[2]);
    if(!Number.isSafeInteger(taskId)||!Number.isSafeInteger(id)){json(res,400,{error:'invalid node id'});return true;}
    const graph=new ExplorationService(ctx.pool);
    const record=await graph.node(taskId,id);if(!record){json(res,404,{error:'node not found in this task'});return true;}
    const full=await graph.graph(taskId);
    json(res,200,{node:full.nodes.find(node=>String((node as Record<string,unknown>).id)===String(id))??nodeDTO(record)});return true;
  }
  const match=path.match(/^\/api\/tasks\/(\d+)\/(goals|constraints)(?:\/(\d+))?$/);
  const readGraph=/^\/api\/exploration\/(graph|nodes|intents|frontier)$/.test(path)||/^\/api\/tasks\/\d+\/graph$/.test(path);
  if(!match&&!readGraph)return false;
  const graph=new ExplorationService(ctx.pool,id=>ctx.taskEngine.notify(id));
  let taskId=match?Number(match[1]):/^\/api\/tasks\//.test(path)?Number(path.split('/')[3]):Number(url.searchParams.get('task'));
  if(!taskId&&!url.searchParams.get('task'))taskId=Number((await ctx.pool.query("SELECT id FROM tasks WHERE kind='pentest' AND deleted_at IS NULL AND archived=FALSE ORDER BY id DESC LIMIT 1")).rows[0]?.id??0);
  const task=(await ctx.pool.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];
  if(match&&!task){json(res,404,{error:'task not found'});return true;}
  if(readGraph){
    if(method!=='GET'){json(res,405,{error:'method not allowed'});return true;}
    if(path.endsWith('/graph')){const data=await graph.graph(taskId);json(res,200,url.searchParams.get('view')==='summary'?summarizeGraph(data):data);}
    else if(path.endsWith('/nodes'))json(res,200,await graph.page(taskId,url.searchParams));
    else if(path.endsWith('/frontier')){
      const ns=(await graph.nodes(taskId,'intent')).filter(n=>n.state==='open').sort((a,b)=>b.priority-a.priority||Number(a.id)-Number(b.id));json(res,200,ns.slice(0,100).map(nodeDTO));
    }else{
      const limit=Math.min(500,Math.max(1,Number(url.searchParams.get('limit'))||300)),before=Number(url.searchParams.get('before'))||0;
      const paged=url.searchParams.has('before')||url.searchParams.has('page');
      const ns=(await ctx.pool.query(`WITH ${directExplorationScope} SELECT n.*,s.inherited,CASE WHEN s.inherited THEN s.task_id END AS source_task_id
        FROM exploration_nodes n JOIN scopes s USING(exploration_id) WHERE n.kind='intent'
        AND (n.state<>'blocked' OR (
          COALESCE(n.assessment_state,'active')='active'
          AND (
            COALESCE(n.payload->>'verification_id','') !~ '^[0-9]+$'
            OR EXISTS(
              SELECT 1 FROM finding_verifications v JOIN findings f ON f.id=v.finding_id
              WHERE v.id=(n.payload->>'verification_id')::bigint
                AND v.review_intent_id=n.id
                AND v.state IN('pending','running','needs_evidence')
                AND v.evidence_version=f.evidence_version
            )
          )
          AND (NOT (n.payload ? 'blocked_on') OR ${intentHasOpenObligationsSQL('n')})
        ))
        AND (NOT s.inherited ${paged?"OR n.state IN('done','blocked','exhausted','stopped')":''})
        AND ($2::bigint=0 OR n.id<$2) ORDER BY n.id DESC LIMIT $3`,[taskId,before,limit+1])).rows;
      json(res,200,paged?{items:ns.slice(0,limit).map(nodeDTO),has_more:ns.length>limit}:ns.slice(0,limit).map(nodeDTO));
    }return true;
  }
  const kind=match![2],nodeId=Number(match![3]);
  if(method==='GET'&&!nodeId){
    if(kind==='goals')json(res,200,{goals:(await graph.nodes(taskId,'goal')).map(goalDTO)});
    else{const rows=(await ctx.pool.query("SELECT * FROM task_constraints WHERE task_id=$1 ORDER BY CASE WHEN kind='allow' THEN 0 ELSE 1 END,id",[taskId])).rows;
      json(res,200,{constraints:rows.map(c=>({id:String(c.id),kind:c.kind,text:c.text,...(c.origin?{origin:c.origin}:{}),source:{kind:c.source_kind??'legacy',reference:c.source_reference??'',quote:c.source_quote??''},ts:new Date(c.created_at).toISOString().replace(/\.\d{3}Z$/,'Z')}))});}return true;
  }
  if(ctx.taskEngine.isDeleting(taskId)){json(res,409,{error:`任务正在删除,无法${method==='DELETE'?'删除':method==='POST'?'新增':'修改'}${kind==='goals'?'目标':'约束'}`});return true;}
  const revive=async()=>{await ctx.pool.query("UPDATE tasks SET status='running',paused=FALSE,completed_at=NULL WHERE id=$1 AND deleted_at IS NULL",[taskId]);await reopenExploration(ctx.pool,taskId);ctx.taskEngine.resume(taskId);};
  try{
    const body=method==='DELETE'?{}:await readJson(req);if(!body){json(res,400,{error:'invalid JSON'});return true;}
    if(method==='POST'&&!nodeId){
      if(!String(body.text??'').trim()){json(res,400,{error:kind==='goals'?'目标内容不能为空':'约束内容不能为空'});return true;}
      await graph.ensure(taskId);
      if(kind==='goals'){const id=await graph.addGoal(taskId,body);const n=await graph.node(taskId,id);await revive();json(res,200,goalDTO(n!));}
      else{const id=await graph.addConstraint(taskId,{...body,type:body.kind??body.type});json(res,200,{id:String(id),kind:body.kind??body.type??'deny',text:String(body.text).trim(),origin:'human'});}
    }else if(nodeId&&['PUT','DELETE'].includes(method)){
      if(kind==='goals'){
        const n=await graph.node(taskId,nodeId,false);if(!n||n.kind!=='goal'){json(res,404,{error:'目标不存在'});return true;}
        if(method==='DELETE')await graph.transaction(taskId,async c=>{await c.query('DELETE FROM exploration_nodes WHERE id=$1 AND task_id=$2',[nodeId,taskId]);});
        else{
          const text=String(body.text??'').trim();if(!text){json(res,400,{error:'目标内容不能为空'});return true;}
          await graph.transaction(taskId,async c=>{await c.query("UPDATE exploration_nodes SET title=$2,payload=$3,content_version=content_version+1,updated_at=now() WHERE id=$1",[nodeId,text,JSON.stringify({text,...(body.vulnclass?{vulnclass:String(body.vulnclass).trim()}:{})})]);});
          await revive();
        }
        ctx.taskEngine.notify(taskId);json(res,200,method==='DELETE'?{ok:true}:goalDTO((await graph.node(taskId,nodeId))!));
      }else{
        const current=(await ctx.pool.query('SELECT * FROM task_constraints WHERE id=$1 AND task_id=$2',[nodeId,taskId])).rows[0];if(!current){json(res,404,{error:'约束不存在'});return true;}
        if(method==='DELETE')await graph.transaction(taskId,async c=>{await c.query('DELETE FROM task_constraints WHERE id=$1 AND task_id=$2',[nodeId,taskId]);});
        else{const text=String(body.text??'').trim(),kind=String(body.kind??'deny').trim().toLowerCase();if(!text||!['allow','deny'].includes(kind)){json(res,400,{error:!text?'约束内容不能为空':'kind 必须是 allow 或 deny'});return true;}
          await graph.transaction(taskId,async c=>{await c.query("UPDATE task_constraints SET text=$2,kind=$3,origin='human',source_kind='user',source_reference='manual',source_quote=$2,updated_at=now() WHERE id=$1",[nodeId,text,kind]);});}
        json(res,200,{ok:true});
      }
    }else json(res,405,{error:'method not allowed'});
  }catch(e){json(res,400,{error:e instanceof Error?e.message:String(e)});}
  return true;
}
