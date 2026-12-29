import {windowsReportSection} from '../windows/summary.ts';
import {androidReportSection} from '../android/summary.ts';
import type {Pool,PoolClient} from 'pg';
import {reportTime,reportStatusLabel} from '../findings/report.ts';
import {baselineFindingReport,evidenceBlock,evidenceText} from '../findings/report-baseline.ts';
type DB=Pick<Pool,'query'>|PoolClient;
type Phase='draft'|'final';
export function reportLeadSeconds(timeout:number):number{return Math.min(60,Math.max(5,Math.floor(timeout/10)));}

async function findings(db:DB,taskId:number){
 const rows=(await db.query(`SELECT f.id,f.node_id,f.name,f.vulnclass,f.severity,f.summary,f.evidence,f.report,f.status,f.report_status,f.verification_status,f.evidence_version,f.report_evidence_version,n.payload
  FROM findings f LEFT JOIN exploration_nodes n ON n.id=f.node_id WHERE f.task_id=$1 ORDER BY f.id`,[taskId])).rows;
 const legacy=(await db.query("SELECT id AS node_id,payload FROM exploration_nodes n WHERE task_id=$1 AND kind='finding' AND NOT EXISTS(SELECT 1 FROM findings f WHERE f.node_id=n.id) ORDER BY id",[taskId])).rows;
 return [...rows,...legacy].map(r=>({...r,name:r.name||r.payload?.name,vulnclass:r.vulnclass||r.payload?.vulnclass,severity:r.severity||r.payload?.severity||'info',summary:r.summary||r.payload?.summary,evidence:evidenceText(r.evidence||r.payload?.evidence)}));
}
/** Live rendering includes Reporter updates and works for historical tasks too. */
export async function taskMarkdown(db:DB,taskId:number,now=new Date(),context?:{phase:Phase;reason:string}):Promise<string|null>{
 const t=(await db.query('SELECT * FROM tasks WHERE id=$1 AND deleted_at IS NULL',[taskId])).rows[0];if(!t)return null;
 if(t.archived){const saved=(await db.query('SELECT markdown FROM task_reports WHERE task_id=$1',[taskId])).rows[0];if(saved)return saved.markdown;}
 const rows=await findings(db,taskId),rank:Record<string,number>={critical:0,high:1,medium:2,low:3,info:4};rows.sort((a,b)=>(rank[a.severity]??4)-(rank[b.severity]??4));
 const counts=(await db.query('SELECT a.type,count(*)::int n FROM assets a JOIN task_asset_links l ON l.asset_id=a.id WHERE l.task_id=$1 GROUP BY a.type ORDER BY a.type',[taskId])).rows;
 const scopes=(await db.query('SELECT kind,domain,net::text,value FROM task_scope WHERE task_id=$1 ORDER BY id',[taskId])).rows;
 const states=(await db.query("SELECT id,kind,title,state,payload FROM exploration_nodes WHERE task_id=$1 AND ((kind='goal' AND payload ? 'resolution') OR (kind='intent' AND state IN('open','running','paused','blocked','stopped','exhausted'))) ORDER BY id",[taskId])).rows;
 const phase=context?.phase??(['done','failed','timeout'].includes(t.status)?'final':'draft');
 let out=`# 渗透测试报告 — ${t.name?.trim()||t.description?.trim()||'未命名任务'}\n\n- **测试目标**：${t.target_input||t.goal?.trim()||'（未指定）'}\n- **生成时间**：${reportTime(now)}\n- **报告阶段**：${phase==='final'?'任务收尾':'执行中草稿'}\n${context?.reason?'- **收尾原因**：'+context.reason+'\n':''}\n## 摘要\n\n- 已登记发现：**${rows.length}** 个\n- 本任务资产：${counts.length?counts.map(r=>r.type+' '+r.n).join('、'):'暂无已关联资产'}\n- 报告仅整理已有记录，不将未验证线索或缺失条件视为已确认结论。\n\n## 测试范围\n\n${scopes.length?scopes.map(s=>'- '+(s.domain||s.net||s.value||s.kind)).join('\n'):'以任务声明的目标和约束为准。'}\n\n## 发现\n\n`;
 if(!rows.length)out+='本次未登记漏洞；这不代表目标不存在安全问题。\n\n';
 for(const [i,f] of rows.entries()){
  out+=`### ${i+1}. [${String(f.severity).toUpperCase()}] ${f.name||f.vulnclass||'未分类'}\n\n${f.summary||''}\n\n`;
  const unfinishedReport=phase==='final'&&['pending','running','awaiting_verification','needs_evidence'].includes(String(f.report_status??''));
  const reportLabel=unfinishedReport
   ?(String(f.verification_status)==='verified'?'待更新（已独立验证，报告未完成整理）':'未完成整理（任务已收尾，待补证）')
   :reportStatusLabel(f.report_status);
  out+='- 报告整理：'+reportLabel+'\n';
  out+='- 独立复核：'+({verified:'已独立验证',pending:'待复核',running:'复核中',not_reproduced:'本轮未复现（不等同已修复）',needs_evidence:'待补证',not_reviewed:'未独立复核'}[String(f.verification_status??'not_reviewed')]??'未独立复核')+'\n';
  if(f.node_id)out+='- 发现路径节点：#'+f.node_id+'\n';
  if(f.id)out+='- [查看发现及链路](/function/findings/detail?id='+f.id+')\n';
  if(/\bAPK\b|安卓|Android/i.test(t.goal??'')&&f.node_id){const intent=(await db.query("SELECT e.src_id FROM exploration_edges e JOIN exploration_nodes n ON n.id=e.src_id WHERE e.dst_id=$1 AND e.rel='yields' AND n.kind='intent' LIMIT 1",[f.node_id])).rows[0];const runtime=intent&&(await db.query("SELECT 1 FROM android_operations o JOIN android_sessions s ON s.id=o.session_id WHERE s.task_id=$1 AND s.intent_id=$2 AND o.state='succeeded' AND o.kind NOT IN ('session_start','session_stop','apk_install','apk_launch') LIMIT 1",[taskId,intent.src_id])).rowCount;out+='- 安卓运行期证据：'+(runtime?'该意图有设备执行记录；仍需逐项核对是否支持本发现':'该发现意图没有受管运行期验证记录；静态代码与影响推断不等同运行期实证')+'\n';}
  out+='\n**原始证据：**\n\n'+evidenceBlock(f.evidence)+'\n\n**详细报告：**\n\n'+(f.report?.trim()||baselineFindingReport(f))+'\n\n';
  if(f.report&&Number(f.evidence_version)!==Number(f.report_evidence_version))out+='> 流量证据已更新或尚未复核，以上报告保留文字证据，流量正文需进一步核对。\n\n';
 }
 out+='## 检查结果与未完成方向\n\n';
 if(!states.length)out+='暂无已记录的阴性结论或未完成方向；不据此宣称已完成全面覆盖。\n';
 for(const n of states){const r=n.payload?.resolution;out+=`- #${n.id} ${n.title||n.payload?.text||n.payload?.summary||n.kind}：${r?.outcome||n.state}${r?.reason?'；'+r.reason:''}${r?.evidence_id?'（依据 #'+r.evidence_id+'）':''}\n`;}
 out+=await androidReportSection(db,taskId);
 out+=await windowsReportSection(db,taskId);
 return out;
}
/** Caller holds the task row lock. Snapshot and terminal transition commit together. */
export async function saveTaskReport(db:DB,taskId:number,phase:Phase,reason:string):Promise<boolean>{
 const t=(await db.query('SELECT kind,status,paused,archived,deleted_at FROM tasks WHERE id=$1',[taskId])).rows[0];
 if(!t||t.kind==='modeling'||t.deleted_at||t.archived||phase==='draft'&&['done','failed','timeout'].includes(t.status))return false;
 const rows=await findings(db,taskId);
 for(const f of rows)if(f.id&&!f.report?.trim())await db.query("UPDATE findings SET report=$2,report_evidence_version=CASE WHEN evidence_version=0 THEN 0 ELSE -1 END WHERE id=$1 AND btrim(report)=''",[f.id,baselineFindingReport(f)]);
 const markdown=await taskMarkdown(db,taskId,new Date(),{phase,reason});if(!markdown?.trim())throw new Error('任务报告未生成，不能结束任务');
 await db.query(`INSERT INTO task_reports(task_id,phase,reason,markdown,finding_count) VALUES($1,$2,$3,$4,$5) ON CONFLICT(task_id) DO UPDATE SET phase=EXCLUDED.phase,reason=EXCLUDED.reason,markdown=EXCLUDED.markdown,finding_count=EXCLUDED.finding_count,generated_at=now()`,[taskId,phase,reason,markdown,rows.length]);
 return true;
}
export async function withTaskReport<T>(pool:Pool,taskId:number,reason:string,finish:(c:PoolClient)=>Promise<T>):Promise<T>{
 const c=await pool.connect();try{await c.query('BEGIN');await c.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);const result=await finish(c);const t=(await c.query('SELECT status FROM tasks WHERE id=$1',[taskId])).rows[0];if(t&&['done','failed','timeout'].includes(t.status))await saveTaskReport(c,taskId,'final',reason);await c.query('COMMIT');return result;}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
export async function checkpointTaskReport(pool:Pool,taskId:number):Promise<void>{
 const c=await pool.connect();try{await c.query('BEGIN');await c.query('SELECT id FROM tasks WHERE id=$1 FOR UPDATE',[taskId]);const saved=await saveTaskReport(c,taskId,'draft','临近截止，整理已有发现与未完成方向');if(saved)await c.query("INSERT INTO business_events(business_kind,business_id,event_type,payload) VALUES('task',$1,'task_report_checkpoint','{}')",[String(taskId)]);await c.query('COMMIT');}catch(e){await c.query('ROLLBACK');throw e;}finally{c.release();}
}
