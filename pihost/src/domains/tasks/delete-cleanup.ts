import path from 'node:path';
import {lstat,readdir,unlink,rmdir} from 'node:fs/promises';
import type { Pool, PoolClient } from 'pg';
import { taskEventScope } from '../../storage/task-events.ts';
import {safeWorkspacePath,type WorkspaceMaintenance} from '../workspace/maintenance.ts';
import {managedResourceRoot} from '../workspace/resource-paths.ts';
import {objectFile} from '../../storage/artifacts.ts';

/** Flags from the task delete dialog. Files/traffic store cleanup is done by the
 * HTTP host; this module owns the PostgreSQL side of the cleanup. */
export interface TaskDeleteCleanupOptions {
  delete_assets?: boolean;
  delete_traffic?: boolean;
  delete_files?: boolean;
  delete_findings?: boolean;
  delete_llm_records?: boolean;
}
export interface TaskDeleteCleanupCounts {
  assets_deleted: number;
  assets_detached: number;
  traffic_deleted: number;
  llm_records_deleted: number;
}
const rows = (r: { rowCount: number | null }): number => Number(r.rowCount ?? 0);
const bare = (sql: string): string => sql.replace(/\be\./g, '');

/** Auto assistant sessions created by `spawn_task` are not rows in `conversations`;
 * the originating conversation ID is stored in `tasks.original_request`. */
export async function taskOriginConversationId(db: Pool | PoolClient, taskId: number): Promise<string | null> {
  const r = await db.query('SELECT original_request FROM tasks WHERE id=$1', [taskId]);
  const raw = r.rows[0]?.original_request;
  const conv = raw && typeof raw === 'object' ? (raw as Record<string, unknown>).conversation_id : null;
  const id = Number(conv);
  return Number.isSafeInteger(id) && id > 0 ? String(id) : null;
}
async function originConversationShared(db: Pool | PoolClient, taskId: number, convId: string): Promise<boolean> {
  const r = await db.query(
    "SELECT 1 FROM tasks WHERE id<>$1 AND deleted_at IS NULL AND original_request->>'conversation_id'=$2 LIMIT 1",
    [taskId, convId],
  );
  return Boolean(r.rowCount);
}
/** Removes the Auto assistant session's usage ledger and event history when
 * deleting the task spawned from it, unless another live task shares that session. */
async function cleanupOriginConversation(client: PoolClient, taskId: number): Promise<void> {
  const convId = await taskOriginConversationId(client, taskId);
  if (!convId || await originConversationShared(client, taskId, convId)) return;
  const cid = `conv-${convId}`, convEvent = `conversation:${convId}`, btwLike = `btw-${convId}-%`;
  await client.query(
    "DELETE FROM business_events WHERE business_id=$1 OR business_id=$2 OR (business_kind='conversation' AND business_id=$3)",
    [cid, convEvent, convId],
  );
  await client.query("DELETE FROM llm_usage WHERE business_kind='chat' AND business_id=$1 AND COALESCE(task_id,'')=''", [cid]);
  await client.query("DELETE FROM llm_records WHERE business_kind='chat' AND business_id=$1 AND COALESCE(task_id,'')=''", [cid]);
  await client.query("DELETE FROM skill_usage WHERE business_kind='chat' AND business_id=$1", [cid]);
  await client.query("DELETE FROM tool_usage WHERE task_id IS NULL AND (session_id=$1 OR session_id=$2)", [convId, cid]);
  await client.query(
    "DELETE FROM pi_session_map WHERE (business_kind='chat' AND business_id=$1) OR (business_kind='btw' AND business_id LIKE $2)",
    [cid, btwLike],
  );
}
/** PI session directories of the originating Auto conversation, for file purge. */
export async function originConversationDirs(pool: Pool, taskId: number): Promise<string[]> {
  const convId = await taskOriginConversationId(pool, taskId);
  if (!convId || await originConversationShared(pool, taskId, convId)) return [];
  const r = await pool.query(
    "SELECT work_dir FROM pi_session_map WHERE (business_kind='chat' AND business_id=$1) OR (business_kind='btw' AND business_id LIKE $2)",
    [`conv-${convId}`, `btw-${convId}-%`],
  );
  return r.rows.map((x: { work_dir: unknown }) => String(x.work_dir ?? '')).filter(Boolean);
}

/** Exact hosts of assets linked to a task, split into hosts only this task uses
 * and hosts also referenced by other tasks' assets. Traffic of shared hosts must
 * survive the deletion (matches the delete dialog wording). */
export async function taskAssetHosts(pool: Pool, taskId: number): Promise<{ all: string[]; exclusive: string[] }> {
  const hostExpr = `(SELECT array_agg(DISTINCT h) FROM (VALUES (domain),(root_domain),(ip),(substring(url from '^https?://([^/:?#]+)')),(substring(url from '^//([^/:?#]+)')),(substring(url from '^([^/:?#]+)'))) v(h) WHERE coalesce(h,'')<>'' AND h NOT IN ('http','https'))`;
  const linked = await pool.query(`SELECT DISTINCT unnest(${hostExpr}) AS host FROM assets WHERE $1 = ANY(task_ids)`, [taskId]);
  const others = await pool.query(`SELECT DISTINCT unnest(${hostExpr}) AS host FROM assets WHERE cardinality(task_ids)<>1 OR NOT ($1 = ANY(task_ids))`, [taskId]);
  const all = linked.rows.map((r: { host: string }) => String(r.host)).filter(Boolean);
  const shared = new Set(others.rows.map((r: { host: string }) => String(r.host)).filter(Boolean));
  return { all, exclusive: [...new Set(all.filter((h) => !shared.has(h)))] };
}

/** Runs inside the delete barrier, before `DELETE FROM tasks`: removes rows that
 * have no FK cascade (event ledger, usage stats, session caches, conversations,
 * exploration chain) and the optional associated-data sets. */
export async function cleanupTaskRows(
  client: PoolClient,
  taskId: number,
  explorationId: number | null,
  options: TaskDeleteCleanupOptions,
  exclusiveHosts: string[],
): Promise<TaskDeleteCleanupCounts> {
  const out: TaskDeleteCleanupCounts = { assets_deleted: 0, assets_detached: 0, traffic_deleted: 0, llm_records_deleted: 0 };
  const sid = String(taskId), eid = explorationId === null ? '' : String(explorationId);
  // Scope must be computed before the bound conversations are deleted.
  const scope = await taskEventScope(client, sid), where = bare(scope.sql), v = scope.values;
  await client.query(`DELETE FROM business_events e WHERE ${scope.sql}`, v);
  // Modeling child tasks write their ledger under business_kind='modeling', outside taskEventScope.
  await client.query("DELETE FROM business_events WHERE business_kind='modeling' AND business_id=$1", [sid]);
  for (const table of ['llm_usage', 'tool_calls', 'skill_usage', 'pi_session_map'])
    await client.query(`DELETE FROM ${table} WHERE ${where}`, v);
  await client.query('DELETE FROM llm_usage WHERE task_id::text=$1 OR exploration_id::text=$2', [sid, eid]);
  await client.query('DELETE FROM tool_usage WHERE task_id::text=$1 OR exploration_id::text=$2', [sid, eid]);
  await client.query('DELETE FROM task_llm_usage_totals WHERE task_id=$1', [taskId]);
  await client.query('DELETE FROM task_assets WHERE task_id=$1', [taskId]);
  await client.query('DELETE FROM task_reports WHERE task_id::text=$1', [sid]);
  await client.query('DELETE FROM notification_events WHERE finding_id IN (SELECT id FROM findings WHERE task_id::text=$1)', [sid]);
  const conversations = (await client.query('SELECT id FROM conversations WHERE task_id::text=$1', [sid])).rows;
  const convIds = conversations.map((r: { id: number | string }) => Number(r.id));
  if (convIds.length) {
    await client.query('DELETE FROM pi_activity_capture WHERE run_id IN (SELECT run_id::text FROM side_question_sessions WHERE conversation_id=ANY($1::bigint[]))', [convIds]);
    await client.query('DELETE FROM conversations WHERE id=ANY($1::bigint[])', [convIds]);
  }
  await cleanupOriginConversation(client, taskId);
  // Cascades activity, main_sessions, side_question_sessions and exploration_edges.
  if (explorationId !== null)
    await client.query('DELETE FROM explorations WHERE id=$1 AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id<>$2 AND t.exploration_id=explorations.id)', [explorationId, taskId]);
  if (options.delete_llm_records === true)
    out.llm_records_deleted = rows(await client.query('DELETE FROM llm_records WHERE task_id::text=$1', [sid]));
  if (options.delete_traffic === true && exclusiveHosts.length)
    out.traffic_deleted = rows(await client.query('DELETE FROM traffic_exchanges WHERE host=ANY($1::text[]) AND task_id::text=$2', [exclusiveHosts, sid]));
  if (options.delete_assets === true) {
    const linked = (await client.query('SELECT id, cardinality(task_ids) AS n FROM assets WHERE $1 = ANY(task_ids)', [taskId])).rows;
    const exclusive = linked.filter((r: { n: number }) => Number(r.n) === 1).map((r: { id: number }) => Number(r.id));
    const shared = linked.filter((r: { n: number }) => Number(r.n) > 1).map((r: { id: number }) => Number(r.id));
    if (exclusive.length)
      out.assets_deleted = rows(await client.query('DELETE FROM assets WHERE id=ANY($1::bigint[]) AND cardinality(task_ids)=1', [exclusive]));
    if (shared.length)
      out.assets_detached = rows(await client.query('UPDATE assets SET task_ids=array_remove(task_ids,$2::bigint),updated_at=now() WHERE id=ANY($1::bigint[]) AND cardinality(task_ids)>1', [shared, taskId]));
  }
  return out;
}

/** Runs after `DELETE FROM tasks`: reclaims modeling rows that were kept by
 * ON DELETE SET NULL / NO ACTION and the now-unreferenced business systems. */
export async function cleanupOrphanModelingData(pool: Pool): Promise<void> {
  // Child modeling tasks outlive their parent (task_business_models cascades but
  // the child row does not). Reclaim terminal children with no surviving parent.
  const orphans = (await pool.query(`SELECT t.id,t.exploration_id FROM tasks t
    WHERE t.kind='modeling' AND t.status IN ('done','failed','timeout','cancelled','canceled','stopped','error')
      AND NOT EXISTS (SELECT 1 FROM task_business_models l WHERE l.modeling_task_id=t.id)`)).rows;
  for (const row of orphans) {
    const id = Number(row.id), explorationId = row.exploration_id == null ? null : Number(row.exploration_id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cleanupTaskRows(client, id, explorationId, {}, []);
      await client.query('DELETE FROM tasks WHERE id=$1', [id]);
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); console.warn('[task-delete] orphan modeling cleanup:', String(e)); }
    finally { client.release(); }
  }
  await pool.query('DELETE FROM business_model_runs WHERE task_id IS NULL');
  await pool.query(`DELETE FROM business_model_versions v
    WHERE NOT EXISTS (SELECT 1 FROM business_systems s WHERE s.id=v.system_id)
      OR (v.run_task_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.id=v.run_task_id))
      OR (v.run_task_id IS NULL AND NOT EXISTS (SELECT 1 FROM business_model_runs r WHERE r.system_id=v.system_id))`);
  await pool.query(`DELETE FROM business_systems s
    WHERE NOT EXISTS (SELECT 1 FROM business_model_runs r WHERE r.system_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM business_logic_scenarios x WHERE x.system_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM task_business_models x WHERE x.system_id=s.id)
      AND NOT EXISTS (SELECT 1 FROM business_model_versions v WHERE v.system_id=s.id)`);
  await pool.query('DELETE FROM pi_activity_capture p WHERE NOT EXISTS (SELECT 1 FROM side_question_sessions s WHERE s.run_id::text=p.run_id)');
}

interface TrafficPurgeStore {
  taskResources(taskId:number):{rows:Record<string,unknown>[];blobs:{hash:string;file:string}[]};
  removeTaskExchanges(taskIds:number[],ids:string[]):unknown;
  blobReferenced(hash:string):boolean;
}
interface PurgeDeps { maintenance:WorkspaceMaintenance; workspaceRoot:string; dataDir:string; traffic?:TrafficPurgeStore; }
async function removeFile(file:string,root:string):Promise<boolean>{
  try{
    const absolute=await safeWorkspacePath(root,path.relative(root,file),true);
    const s=await lstat(absolute).catch((e:NodeJS.ErrnoException)=>{if(e.code==='ENOENT')return null;throw e;});
    if(!s||s.isSymbolicLink()||!s.isFile()||s.nlink>1)return false;
    await unlink(absolute);return true;
  }catch{return false;}
}
async function walkFiles(root:string):Promise<string[]>{
  const out:string[]=[];
  const visit=async(file:string)=>{
    const s=await lstat(file).catch(()=>null);if(!s||s.isSymbolicLink())return;
    if(s.isFile()){out.push(file);return;}
    if(s.isDirectory())for(const name of await readdir(file).catch(()=>[] as string[]))await visit(path.join(file,name));
  };
  await visit(root);return out;
}
async function purgeDirectory(root:string,dir:string):Promise<number>{
  let removed=0;const dirs:string[]=[];
  const visit=async(file:string)=>{
    const s=await lstat(file).catch(()=>null);if(!s||s.isSymbolicLink())return;
    if(s.isFile()){if(await removeFile(file,root))removed++;return;}
    if(s.isDirectory()){dirs.push(file);for(const name of await readdir(file).catch(()=>[] as string[]))await visit(path.join(file,name));}
  };
  await visit(dir);
  for(const d of dirs.sort((a,b)=>b.length-a.length))await rmdir(d).catch(()=>{});
  return removed;
}

/** Direct file/resource purge used by task deletion. The G03 delete barrier has
 * already stopped every writer, so the workspace admission gate is not required;
 * shared files, evidence references and other tasks' artifacts stay untouched. */
export async function purgeDeletedTaskFiles(pool:Pool,taskId:number,deps:PurgeDeps):Promise<number>{
  let removed=0;
  const items=await deps.maintenance.resourceFiles(taskId);
  for(const item of items.filter(x=>!x.protected_reason&&x.kind!=='directory'))
    if(await removeFile(path.join(deps.workspaceRoot,item.path),deps.workspaceRoot))removed++;
  for(const dir of items.filter(x=>x.kind==='directory'&&!x.protected_reason).sort((a,b)=>b.path.length-a.path.length))
    await rmdir(path.join(deps.workspaceRoot,dir.path)).catch(()=>{});
  const registered=(await pool.query('SELECT kind,path FROM task_resource_paths WHERE task_id=$1',[taskId])).rows;
  for(const row of registered){
    try{
      const root=managedResourceRoot(deps.dataDir,String(row.kind),String(row.path));
      for(const file of await walkFiles(String(row.path)))if(await removeFile(file,root))removed++;
    }catch{/* path outside managed roots is never touched */}
  }
  const artifacts=(await pool.query('SELECT hash,codec,layout FROM storage_artifacts WHERE task_id=$1',[taskId])).rows;
  for(const row of artifacts){
    const shared=await pool.query('SELECT 1 FROM storage_artifacts WHERE hash=$1 AND codec=$2 AND layout=$3 AND task_id<>$4 LIMIT 1',[row.hash,row.codec,row.layout,taskId]);
    if(shared.rowCount)continue;
    const file=objectFile(deps.dataDir,String(row.hash),String(row.codec),String(row.layout));
    if(await removeFile(file,path.join(deps.dataDir,'storage','objects')))removed++;
  }
  for(const dir of await originConversationDirs(pool,taskId))
    removed+=await purgeDirectory(path.join(deps.dataDir,'pi-sessions'),dir);
  if(deps.traffic){
    const {rows,blobs}=deps.traffic.taskResources(taskId);
    deps.traffic.removeTaskExchanges([taskId],rows.map(r=>String(r.id)));
    for(const blob of blobs)
      if(blob.file&&!deps.traffic.blobReferenced(blob.hash)&&await removeFile(blob.file,path.join(deps.dataDir,'traffic')))removed++;
  }
  await pool.query(`UPDATE llm_records SET request_text='',response_text='',request_body=NULL,response_body=NULL,
    raw_request=NULL,raw_response=NULL,body_storage=NULL,body_codec=NULL,body_raw_bytes=NULL,body_sha256=NULL,
    workspace_cleaned_at=now() WHERE task_id::text=$1 AND workspace_cleaned_at IS NULL`,[String(taskId)]);
  return removed;
}
