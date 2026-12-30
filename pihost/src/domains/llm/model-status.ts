import type {Pool} from 'pg';

export type TaskModelIssueState='retrying'|'waiting';
export interface TaskModelIssue {
  state:TaskModelIssueState;
  attempt:number;
  maxAttempts:number;
  message:string;
  lastError?:string;
  nextRetryAt?:number;
}

type IssueEntry={token:object;issue:TaskModelIssue;at:number};
const active=new Map<number,Map<object,IssueEntry>>();
const writes=new Map<number,Promise<void>>();

function latest(taskId:number){
  const entries=active.get(taskId);
  if(!entries||entries.size===0)return undefined;
  let chosen:IssueEntry|undefined;
  for(const entry of entries.values())if(!chosen||entry.at>=chosen.at)chosen=entry;
  return chosen;
}

function enqueue(pool:Pool,taskId:number,run:()=>Promise<unknown>){
  const previous=writes.get(taskId)??Promise.resolve();
  const next=previous.then(run).then(()=>undefined).catch(()=>undefined);
  writes.set(taskId,next);
  void next.finally(()=>{if(writes.get(taskId)===next)writes.delete(taskId);});
}

function persistLatest(pool:Pool,taskId:number){
  const chosen=latest(taskId);
  if(!chosen){
    enqueue(pool,taskId,()=>pool.query('DELETE FROM task_model_scheduler_status WHERE task_id=$1',[taskId]));
    return;
  }
  const {issue}=chosen;
  enqueue(pool,taskId,()=>pool.query(
    `INSERT INTO task_model_scheduler_status(task_id,state,attempt,max_attempts,message,last_error,next_retry_at,updated_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT(task_id) DO UPDATE SET state=EXCLUDED.state,attempt=EXCLUDED.attempt,max_attempts=EXCLUDED.max_attempts,
       message=EXCLUDED.message,last_error=EXCLUDED.last_error,next_retry_at=EXCLUDED.next_retry_at,updated_at=now()`,
    [taskId,issue.state,issue.attempt,issue.maxAttempts,issue.message,issue.lastError??'',issue.nextRetryAt?new Date(issue.nextRetryAt):null],
  ));
}

/** Publish the scheduler issue of one in-flight model call for its task's progress bar. */
export function reportTaskModelIssue(pool:Pool|undefined,taskId:number|undefined,token:object,issue:TaskModelIssue){
  if(!pool||!taskId)return;
  let entries=active.get(taskId);
  if(!entries){entries=new Map();active.set(taskId,entries);}
  entries.set(token,{token,issue,at:Date.now()});
  persistLatest(pool,taskId);
}

/** Remove this call's issue; clear DB only after every in-flight affected call settles. */
export function clearTaskModelIssue(pool:Pool|undefined,taskId:number|undefined,token:object){
  if(!pool||!taskId)return;
  const entries=active.get(taskId);
  if(!entries)return;
  entries.delete(token);
  if(entries.size===0)active.delete(taskId);
  persistLatest(pool,taskId);
}
