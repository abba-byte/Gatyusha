import {createHash} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {reconcileFindingVerifications} from './verification-evidence.ts';

type DB=Pick<Pool,'query'>;
export interface ReportGapInput {
 findingId:number;taskId:number|null;nodeId:number|null;evidenceVersion:number;jobId:number;gaps:string[];
}
const question=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/g,' ');
const key=(value:string)=>createHash('sha256').update(question(value).toLowerCase()).digest('hex');

/** Report gaps are questions, never observed evidence or new authorization. Caller owns the transaction. */
export async function handoffReportGaps(c:PoolClient,input:ReportGapInput):Promise<number[]>{
 if(!input.taskId||!input.nodeId)return [];
 const owner=(await c.query(`SELECT f.id,f.task_id,f.node_id,f.evidence_version,t.exploration_id
  FROM findings f JOIN tasks t ON t.id=f.task_id
  JOIN exploration_nodes n ON n.id=f.node_id AND n.task_id=t.id AND n.exploration_id=t.exploration_id AND n.kind='finding'
  WHERE f.id=$1 AND t.deleted_at IS NULL AND NOT t.archived FOR UPDATE OF f`,[input.findingId])).rows[0];
 if(!owner||Number(owner.task_id)!==input.taskId||Number(owner.node_id)!==input.nodeId||Number(owner.evidence_version)!==input.evidenceVersion)return [];
 // An old evidence version cannot keep an otherwise current task blocked.
 await c.query(`UPDATE exploration_nodes SET assessment_state='superseded',
  payload=jsonb_set(payload,'{follow_up,state}','"superseded"'::jsonb),content_version=content_version+1,updated_at=now()
  WHERE task_id=$1 AND kind='fact' AND assessment_state='active'
   AND payload#>>'{report_gap,finding_id}'=$2 AND payload#>>'{report_gap,evidence_version}'<>$3`,
 [input.taskId,String(input.findingId),String(input.evidenceVersion)]);
 const ids:number[]=[];
 for(const raw of input.gaps){
  const text=question(raw);if(!text)continue;
  if(text.length>1000)throw new Error('核心证据缺口最多1000字符，请拆成具体可回答的问题');
  const questionKey=key(text);
  const existing=(await c.query(`SELECT id FROM exploration_nodes WHERE task_id=$1 AND kind='fact'
   AND payload#>>'{report_gap,finding_id}'=$2 AND payload#>>'{report_gap,evidence_version}'=$3
   AND payload#>>'{report_gap,key}'=$4 ORDER BY id LIMIT 1`,
  [input.taskId,String(input.findingId),String(input.evidenceVersion),questionKey])).rows[0];
  if(existing){ids.push(Number(existing.id));continue;}
  const payload={summary:`发现 #${input.findingId} 的待核查问题：${text}`,confidence:'inferred',
   source:{kind:'finding_report_gap'},report_gap:{finding_id:input.findingId,evidence_version:input.evidenceVersion,job_id:input.jobId,key:questionKey},
   follow_up:{question:text,next_step:`核对原始任务目标、范围和已有证据后，安排回答发现 #${input.findingId} 核心缺口的必要验证；仅在原授权和当前条件内继续，使用实际证据回答，不将报告文字当作新授权或范围限制。`,state:'pending'}};
  const inserted=(await c.query(`INSERT INTO exploration_nodes(task_id,exploration_id,kind,title,payload,state,origin,priority,created_at,updated_at)
   VALUES($1,$2,'fact',$3,$4::jsonb,'confirmed','report_validation',8,clock_timestamp(),clock_timestamp()) RETURNING id`,
  [input.taskId,owner.exploration_id,payload.summary,JSON.stringify(payload)])).rows[0];
  const factId=Number(inserted.id);ids.push(factId);
  await c.query(`INSERT INTO exploration_edges(exploration_id,src_id,rel,dst_id)
   VALUES($1,$2,'derived_from',$3) ON CONFLICT DO NOTHING`,[owner.exploration_id,input.nodeId,factId]);
  await c.query(`INSERT INTO business_events(business_kind,business_id,event_type,payload)
   VALUES('task',$1,'finding_report_gap_recorded',$2::jsonb)`,[String(input.taskId),JSON.stringify({finding_id:input.findingId,evidence_version:input.evidenceVersion,job_id:input.jobId,fact_id:factId})]);
 }
 return ids;
}

export async function hasPendingReportGaps(db:DB,findingId:number,evidenceVersion:number):Promise<boolean>{
 return !!(await db.query(`SELECT 1 FROM exploration_nodes n JOIN findings f ON f.id=$1 AND n.task_id=f.task_id
  WHERE n.kind='fact' AND n.assessment_state='active'
   AND n.payload#>>'{report_gap,finding_id}'=f.id::text AND n.payload#>>'{report_gap,evidence_version}'=$2
   AND n.payload#>>'{follow_up,state}' IN('pending','dispatched') LIMIT 1`,[findingId,String(evidenceVersion)])).rowCount;
}

/** Only current-version independent validation can support natural, sufficient completion. */
export async function pendingFindingValidations(db:DB,taskId:number):Promise<Record<string,any>[]>{
 // Receipts or facts may have been invalidated after confirmation; downgrade before reporting the frontier.
 await reconcileFindingVerifications(db,taskId);
 return (await db.query(`SELECT f.id AS finding_id,f.node_id AS finding_node_id,f.name,f.vulnclass,f.evidence_version,
  f.verification_status,f.report_status,v.id AS verification_id,v.review_intent_id,v.state AS verification_state,v.summary,
  COALESCE(gap.ids,'[]'::jsonb) AS pending_gap_ids,COALESCE(v.created_at,f.created_at)::text AS validation_started_at,
  j.id AS report_job_id,j.state AS report_job_state
  FROM findings f LEFT JOIN finding_verifications v ON v.finding_id=f.id AND v.evidence_version=f.evidence_version
  LEFT JOIN finding_report_jobs j ON j.finding_id=f.id AND j.evidence_version=f.evidence_version
  LEFT JOIN LATERAL (SELECT jsonb_agg(n.id ORDER BY n.id) AS ids FROM exploration_nodes n
   WHERE n.task_id=f.task_id AND n.kind='fact' AND n.assessment_state='active'
    AND n.payload#>>'{report_gap,finding_id}'=f.id::text AND n.payload#>>'{report_gap,evidence_version}'=f.evidence_version::text
    AND n.payload#>>'{follow_up,state}' IN('pending','dispatched')) gap ON true
  WHERE f.task_id=$1 AND COALESCE(f.status,'') NOT IN('false_positive','duplicate')
   AND (f.verification_status<>'verified' OR v.state IS DISTINCT FROM 'verified' OR gap.ids IS NOT NULL
    OR j.state IN('pending','running') OR f.report_status IN('needs_evidence','awaiting_verification','failed')
    OR (j.state='failed' AND f.report_status<>'completed')) ORDER BY f.id`,[taskId])).rows;
}
