"use client";
import { getUILocale } from "@/lib/i18n/core";

import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { TaskOrchestrationStatus } from "@/components/task-orchestration-status";
import { TaskExperienceStatus } from "@/components/task-experience-status";
import { TaskProgressOverview } from "@/components/task-progress-overview";
import { TaskPanelBoundary } from "@/components/team-workspace/task-panel-boundary";
import { useTaskSectionActive } from "@/components/team-workspace/task-section";

import * as React from "react";
import Link from "next/link";

import {
  AlertTriangleIcon,
  BugIcon,
  CheckIcon,
  CoinsIcon,
  ListChecksIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TargetIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import { ReportStatusBadge, TaskReportBackfillButton } from "@/components/finding-report-panel";
import { StatusBadge } from "@/components/status-badge";
import { Button } from "@/components/ui/button";
import "./task-brief.css";
import {
  RecordSurface,
  SurfaceBody,
  SurfaceDescription,
  SurfaceHeader,
  SurfaceTitle,
} from "@/components/workbench-layout";
import { Input } from "@/components/ui/input";
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select";
import { Progress } from "@/components/ui/progress";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { summarizeTokenUsage } from "@/lib/token-usage";
import type {
  AssetInterceptKind,
  AssetInterceptRule,
  Finding,
  ModelTokenStat,
  Task,
  TaskConstraint,
  TaskGoal,
  TaskNode,
  TaskScopeRow,
} from "@/lib/types";

// 紧凑格式化 token 数（12345 → 12.3k，2000000 → 2M）。
function fmtTokens(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1) + "M";
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k";
  return String(n);
}

function cacheHitRate(cacheRead: number, input: number, cacheWrite: number): string {
  const usage = summarizeTokenUsage({ input, cacheRead, cacheWrite, output: 0 });
  return usage.totalInput > 0 ? usage.cacheHitPercent + "%" : "—";
}

// 测试范围一条的显示值：域名 / 网段 / 公司。
function scopeValue(row: TaskScopeRow): string {
  if (row.value) return row.value;
  if (row.domain) return row.domain;
  if (row.net) return row.net;
  if (row.company_id) return row.company_name?.trim() ? row.company_name : `企业 #${row.company_id}`;
  return "—";
}

const SCOPE_KIND_LABELS: Record<TaskScopeRow["kind"], string> = {
  get company() {
    return tr("公司");
  },
  get root_domain() {
    return tr("根域名");
  },
  get subdomain() {
    return tr("子域名");
  },
  ip: "IP",
  get cidr() {
    return tr("网段");
  },
  get icp() {
    return "ICP";
  },
  get keyword() {
    return tr("关键词");
  },
};

const SCOPE_SOURCE_LABELS: Record<TaskScopeRow["source"], string> = {
  get auto() {
    return tr("自动");
  },
  get agent() {
    return tr("Agent");
  },
  get manual() {
    return tr("手动");
  },
};

function intentSummary(node: TaskNode): string {
  try {
    const data = JSON.parse(node.payload || "{}");
    return (
      [data.summary, data.description, data.goal, data.name].find(
        (value) => typeof value === "string" && value.trim(),
      ) || tr("执行意图 #{{v0}}", { v0: node.id })
    );
  } catch {
    return node.payload || tr("执行意图 #{{v0}}", { v0: node.id });
  }
}

function isConditionsMissing(node: TaskNode): boolean {
  try {
    const payload = JSON.parse(node.payload || "{}");
    const result = payload.worker_completion ?? payload.worker_result;
    return result?.outcome === "blocked";
  } catch {
    return false;
  }
}

function pendingWork(node: TaskNode): { label: string; description: string } {
  try {
    const payload = JSON.parse(node.payload || "{}");
    const result = payload.worker_completion ?? payload.worker_result;
    const description = [result?.summary, result?.blockers, result?.next_step]
      .filter((value): value is string => typeof value === "string" && !!value.trim())
      .filter((value, index, values) => values.indexOf(value) === index)
      .join("\n");
    if (result?.outcome === "budget_limited") return { label: tr("预算已用尽"), description };
    if (result?.outcome === "partial") return { label: tr("部分完成"), description };
    if (result?.outcome === "blocked") return { label: tr("条件不足"), description };
    return { label: tr("待确认原因"), description };
  } catch {
    return { label: tr("待确认原因"), description: "" };
  }
}

function constraintSourceLabel(constraint: TaskConstraint): string {
  if (constraint.source?.kind === "user") return tr("人工要求");
  if (constraint.source?.kind === "system") return tr("系统策略");
  return tr("历史记录");
}

export function OverviewTab({ taskId }: { taskId: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const active = useTaskSectionActive();
  const readGeneration = React.useRef(0);
  const activeTask = React.useRef<string | null>(null);
  const [task, setTask] = React.useState<Task | null>(null);
  const [intents, setIntents] = React.useState<TaskNode[]>([]);
  const [findings, setFindings] = React.useState<Finding[]>([]);
  const [coverage, setCoverage] = React.useState<{
    enabled: boolean;
    scope_rows: number;
    denominator: number;
    tested: number;
    pct: number | null;
    by_type: { type: string; total: number; tested: number }[];
  } | null>(null);
  // 正在重跑的意图 id（含 "__all__" 表示批量），用于禁用按钮 + 转圈。
  const [rerunning, setRerunning] = React.useState<Set<string>>(new Set());
  // 测试范围列表 + 新增表单状态。
  const [scope, setScope] = React.useState<TaskScopeRow[]>([]);
  const [scopeKind, setScopeKind] = React.useState<TaskScopeRow["kind"]>("root_domain");
  const [scopeValueInput, setScopeValueInput] = React.useState("");
  const [scopeBusy, setScopeBusy] = React.useState(false);
  const [scopeErr, setScopeErr] = React.useState("");
  // 按模型的 token 用量（来自常开的 llm_usage 计量账本，逐次精确）。
  const [modelTokens, setModelTokens] = React.useState<ModelTokenStat[]>([]);
  // 目标管理：目标列表 + 新增表单 + 行内编辑状态。
  const [goals, setGoals] = React.useState<TaskGoal[]>([]);
  const [goalText, setGoalText] = React.useState("");
  const [goalVuln, setGoalVuln] = React.useState("");
  const [goalBusy, setGoalBusy] = React.useState(false);
  const [goalErr, setGoalErr] = React.useState("");
  const [editingGoalId, setEditingGoalId] = React.useState<string | null>(null);
  const [editText, setEditText] = React.useState("");
  const [editVuln, setEditVuln] = React.useState("");
  // 约束管理：约束列表 + 新增表单 + 行内编辑状态。
  const [constraints, setConstraints] = React.useState<TaskConstraint[]>([]);
  const [conText, setConText] = React.useState("");
  const [conKind, setConKind] = React.useState<TaskConstraint["kind"]>("deny");
  const [conBusy, setConBusy] = React.useState(false);
  const [conErr, setConErr] = React.useState("");
  const [editingConId, setEditingConId] = React.useState<string | null>(null);
  const [editConText, setEditConText] = React.useState("");
  const [editConKind, setEditConKind] = React.useState<TaskConstraint["kind"]>("deny");

  const loadTokens = React.useCallback(async () => {
    if (!active || activeTask.current !== taskId || document.visibilityState === "hidden") return;
    const generation = readGeneration.current;
    try {
      const resp = await api.tokensByModel(taskId);
      if (generation === readGeneration.current) setModelTokens(resp.models);
    } catch {
      // 忽略：无 PG 时接口报错，卡片自然为空
    }
  }, [taskId, active]);

  const loadScope = React.useCallback(async () => {
    if (!active || activeTask.current !== taskId || document.visibilityState === "hidden") return;
    const generation = readGeneration.current;
    try {
      const resp = await api.taskScope(taskId);
      if (generation === readGeneration.current) setScope(resp.scope);
    } catch {
      // 忽略：无 asset store 时接口 503，范围卡片自然为空
    }
  }, [taskId, active]);

  const loadGoals = React.useCallback(async () => {
    if (!active || activeTask.current !== taskId || document.visibilityState === "hidden") return;
    const generation = readGeneration.current;
    try {
      const resp = await api.taskGoals(taskId);
      if (generation === readGeneration.current) setGoals(resp.goals);
    } catch {
      // 忽略：瞬时错误，下次轮询重试
    }
  }, [taskId, active]);

  const addGoal = async () => {
    const text = goalText.trim();
    if (!text) return;
    setGoalBusy(true);
    setGoalErr("");
    try {
      await api.addGoal(taskId, text, goalVuln.trim() || undefined);
      setGoalText("");
      setGoalVuln("");
      await loadGoals();
    } catch (e) {
      setGoalErr(e instanceof Error ? e.message : "添加失败");
    } finally {
      setGoalBusy(false);
    }
  };

  const startEditGoal = (g: TaskGoal) => {
    setEditingGoalId(g.id);
    setEditText(g.text);
    setEditVuln(g.vulnclass ?? "");
  };

  const cancelEditGoal = () => {
    setEditingGoalId(null);
    setEditText("");
    setEditVuln("");
  };

  const saveEditGoal = async (g: TaskGoal) => {
    const text = editText.trim();
    if (!text) return;
    setGoalBusy(true);
    setGoalErr("");
    try {
      await api.updateGoal(taskId, g.id, text, editVuln.trim() || undefined);
      cancelEditGoal();
      await loadGoals();
    } catch (e) {
      setGoalErr(e instanceof Error ? e.message : "保存失败");
    } finally {
      setGoalBusy(false);
    }
  };

  const removeGoal = async (g: TaskGoal) => {
    setGoals((prev) => prev.filter((x) => x.id !== g.id));
    try {
      await api.deleteGoal(taskId, g.id);
    } catch {
      await loadGoals(); // 删除失败：重新拉取还原
    }
  };

  const loadConstraints = React.useCallback(async () => {
    if (!active || activeTask.current !== taskId || document.visibilityState === "hidden") return;
    const generation = readGeneration.current;
    try {
      const resp = await api.taskConstraints(taskId);
      if (generation === readGeneration.current) setConstraints(resp.constraints);
    } catch {
      // 忽略：瞬时错误，下次轮询重试
    }
  }, [taskId, active]);

  const addConstraint = async () => {
    const text = conText.trim();
    if (!text) return;
    setConBusy(true);
    setConErr("");
    try {
      await api.addConstraint(taskId, text, conKind);
      setConText("");
      await loadConstraints();
    } catch (e) {
      setConErr(e instanceof Error ? e.message : "添加失败");
    } finally {
      setConBusy(false);
    }
  };

  const startEditConstraint = (c: TaskConstraint) => {
    setEditingConId(c.id);
    setEditConText(c.text);
    setEditConKind(c.kind);
  };

  const cancelEditConstraint = () => {
    setEditingConId(null);
    setEditConText("");
    setEditConKind("deny");
  };

  const saveEditConstraint = async (c: TaskConstraint) => {
    const text = editConText.trim();
    if (!text) return;
    setConBusy(true);
    setConErr("");
    try {
      await api.updateConstraint(taskId, c.id, text, editConKind);
      cancelEditConstraint();
      await loadConstraints();
    } catch (e) {
      setConErr(e instanceof Error ? e.message : "保存失败");
    } finally {
      setConBusy(false);
    }
  };

  const removeConstraint = async (c: TaskConstraint) => {
    setConstraints((prev) => prev.filter((x) => x.id !== c.id));
    try {
      await api.deleteConstraint(taskId, c.id);
    } catch {
      await loadConstraints(); // 删除失败：重新拉取还原
    }
  };

  const addScope = async () => {
    const value = scopeValueInput.trim();
    if (!value) return;
    setScopeBusy(true);
    setScopeErr("");
    try {
      await api.addTaskScope(taskId, scopeKind, value);
      setScopeValueInput("");
      await loadScope();
    } catch (e) {
      setScopeErr(e instanceof Error ? e.message : "添加失败");
    } finally {
      setScopeBusy(false);
    }
  };

  const removeScope = async (row: TaskScopeRow) => {
    setScope((prev) => prev.filter((s) => s.id !== row.id));
    try {
      await api.deleteTaskScope(taskId, row.id);
    } catch {
      await loadScope(); // 删除失败：重新拉取还原
    }
  };

  const markRerun = (key: string, on: boolean) =>
    setRerunning((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });

  // 重跑单条：置回 open（乐观更新本地 state，3s 轮询兜底），worker 会重新认领、从头再跑。
  const rerunOne = async (id: string) => {
    markRerun(id, true);
    try {
      await api.rerunIntent(taskId, id);
      setIntents((prev) => prev.map((i) => (i.id === id ? { ...i, state: "open" } : i)));
    } catch {
      // 失败忽略：下次轮询仍显示 blocked，用户可再点
    } finally {
      markRerun(id, false);
    }
  };

  // 批量重跑本任务全部可执行的 blocked（已失效/被取代的复核意图由服务端排除）。
  const rerunAll = async () => {
    if (
      intents.some(isConditionsMissing) &&
      !window.confirm(tr("其中包含因缺少必要条件阻塞的任务，请确认条件已恢复后再全部重跑。"))
    )
      return;
    markRerun("__all__", true);
    try {
      await api.rerunBlocked(taskId);
      const refreshed = await api.intents(taskId);
      setIntents(refreshed);
    } catch {
      // ignore
    } finally {
      markRerun("__all__", false);
    }
  };

  React.useEffect(() => {
    readGeneration.current += 1;
    activeTask.current = active ? taskId : null;
    if (!active) return;
    let cancelled = false;
    let loading = false;

    const load = async () => {
      if (loading || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const [taskResp, statsResp, intentsResp, findingsResp] = await Promise.all([
          api.task(taskId),
          api.stats(taskId),
          api.intents(taskId),
          api.findings(taskId),
        ]);
        if (cancelled) return;
        const activeTask = statsResp.active_task;
        setTask(
          activeTask
            ? {
                ...taskResp,
                in_flight: activeTask.in_flight,
                goals_total: activeTask.goals_total,
                goals_met: activeTask.goals_met,
                engine_mode: statsResp.engine_mode ?? activeTask.engine_mode,
                paused: activeTask.paused,
              }
            : taskResp,
        );
        setIntents(intentsResp);
        setFindings(findingsResp);
        // coverage is independent + may 503 when no asset store — fetch separately so
        // its failure never blocks the others.
        api
          .taskCoverage(taskId)
          .then((c) => {
            if (!cancelled) setCoverage(c);
          })
          .catch(() => {
            // A transient coverage failure is retried by the next poll.
          });
      } catch {
        // transient errors are ignored; the next poll will retry
      } finally {
        loading = false;
      }
    };

    void load();
    void loadScope();
    void loadTokens();
    void loadGoals();
    void loadConstraints();
    const timer = setInterval(() => {
      void load();
      void loadTokens();
      void loadGoals();
      void loadConstraints();
    }, 3000);
    return () => {
      cancelled = true;
      readGeneration.current += 1;
      activeTask.current = null;
      clearInterval(timer);
    };
  }, [taskId, active, loadScope, loadTokens, loadGoals, loadConstraints]);

  const [goalAdd, setGoalAdd] = React.useState(false),
    [scopeAdd, setScopeAdd] = React.useState(false),
    [conAdd, setConAdd] = React.useState(false),
    [rulesOpen, setRulesOpen] = React.useState(false),
    [tokensOpen, setTokensOpen] = React.useState(false),
    [briefOpen, setBriefOpen] = React.useState(false);
  const running = intents.filter((i) => i.state === "running");
  const blocked = intents.filter(
    (i) => i.state === "blocked" && (i.assessment_state ?? "active") === "active",
  );
  const taskFindings = findings.filter((f) => f.task_id === taskId);
  // token 合计（跨全部模型），用于卡片头部总览。
  const tokenTotals = modelTokens.reduce(
    (acc, m) => {
      acc.input += m.input_tokens;
      acc.output += m.output_tokens;
      acc.cacheRead += m.cache_read_tokens;
      acc.cacheWrite += m.cache_write_tokens;
      acc.calls += m.calls;
      return acc;
    },
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, calls: 0 },
  );

  return (
    <div className="task-brief">
      <TaskPanelBoundary key={taskId} message={tr("任务进展加载失败")}>
        <TaskProgressOverview taskId={taskId} metadata={<div className="brief-task-state">
          <StatusBadge
            domain="task"
            value={task?.paused ? "paused" : task?.queued ? "queued" : (task?.status ?? "created")}
            dot
          />
          <span>
            {tr("目标状态")} <bdi dir="ltr">{task ? (task.goals_met ?? 0) + " / " + (task.goals_total ?? 0) : "—"}</bdi>{" "}
            {tr("已满足 / 已登记目标")}
          </span>
          <span>
            {tr("运行时长")}{" "}
            {task?.first_run_at
              ? Math.max(
                  0,
                  Math.round(
                    ((task.completed_unix ? task.completed_unix * 1000 : Date.now()) -
                      new Date(task.first_run_at).getTime()) /
                      60000,
                  ),
                ) + tr(" 分钟")
              : "—"}
          </span>
          <span>
            {tr("最近活动 {{v0}}", {
              v0: task?.last_activity ? new Date(task.last_activity).toLocaleTimeString(getUILocale()) : "—",
            })}
          </span>
        </div>} />
      </TaskPanelBoundary>
      <div className="brief-management-heading">
        <h3>{tr("任务定义与管理")}</h3>
        <p>{tr("验收清单、测试对象与操作约定")}</p>
      </div>
      <div className="brief-columns">
        <div className="brief-main">
          <RecordSurface className="brief-section brief-goals">
            <SurfaceHeader>
              <SurfaceTitle className="flex items-center gap-2 text-base">
                <ListChecksIcon className="size-4 text-primary" /> {tr("验收清单")}
                <span className="text-muted-foreground text-xs font-normal">
                  {tr("{{v0}} 项目标", { v0: goals.length })}
                </span>
              </SurfaceTitle>
              <SurfaceDescription>
                {tr("目标状态与任务结案分别判断；修改目标不会自动恢复暂停或结束的任务。")}
              </SurfaceDescription>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-3">
              <div className="brief-add">
                <Button size="sm" variant="outline" onClick={() => setGoalAdd((v) => !v)}>
                  <PlusIcon className="size-3.5" />
                  {goalAdd ? tr("取消") : tr("添加目标")}
                </Button>
                {goalAdd && (
                  <div className="pt-3">
                    {/* 新增表单 */}
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        className="h-7 min-w-56 flex-1 text-sm"
                        placeholder={tr("新增目标，如『拿到管理员账号的越权访问』")}
                        value={goalText}
                        onChange={(e) => setGoalText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void addGoal();
                        }}
                        disabled={goalBusy}
                      />
                      <Input
                        className="h-7 w-32 text-sm"
                        placeholder={tr("漏洞类(可选)")}
                        value={goalVuln}
                        onChange={(e) => setGoalVuln(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void addGoal();
                        }}
                        disabled={goalBusy}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={goalBusy || !goalText.trim()}
                        onClick={() => void addGoal()}
                      >
                        <PlusIcon className="size-3.5" /> {tr("添加")}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              {/* 目标列表 */}
              {goals.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {goals.map((g) =>
                    editingGoalId === g.id ? (
                      <div key={g.id} className="flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5">
                        <Input
                          className="h-7 min-w-56 flex-1 text-sm"
                          value={editText}
                          aria-label={tr("目标")}
                          onChange={(e) => setEditText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void saveEditGoal(g);
                            if (e.key === "Escape") cancelEditGoal();
                          }}
                          disabled={goalBusy}
                          autoFocus
                        />
                        <Input
                          className="h-7 w-32 text-sm"
                          placeholder={tr("漏洞类(可选)")}
                          value={editVuln}
                          onChange={(e) => setEditVuln(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void saveEditGoal(g);
                            if (e.key === "Escape") cancelEditGoal();
                          }}
                          disabled={goalBusy}
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 shrink-0 px-1.5"
                          disabled={goalBusy || !editText.trim()}
                          onClick={() => void saveEditGoal(g)}
                          aria-label={tr("保存")}
                        >
                          <CheckIcon className="size-3.5 text-emerald-500" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 shrink-0 px-1.5"
                          disabled={goalBusy}
                          onClick={cancelEditGoal}
                          aria-label={tr("取消")}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </div>
                    ) : (
                      <article key={g.id} className="brief-goal-row">
                        <div className="brief-goal-state">
                          {g.resolution ? (
                            <span title={g.resolution.reason}>
                              {g.resolution.outcome === "blocked" ? tr("条件不足") : tr("已测未发现")}
                            </span>
                          ) : (
                            <StatusBadge domain="goal" value={g.state} />
                          )}
                          <span>#{g.id}</span>
                        </div>
                        <div className="brief-goal-content">
                          <p>{g.text}</p>
                          {g.vulnclass && <span className="brief-goal-category">{g.vulnclass}</span>}
                          {g.resolution && (
                            <div className="brief-goal-evidence">
                              <p>{g.resolution.reason}</p>
                              <Link
                                href={
                                  "/function/tasks/detail/?id=" + taskId + "&tab=graph&node=" + g.resolution.evidence_id
                                }
                              >
                                {tr("查看依据")}
                              </Link>
                            </div>
                          )}
                        </div>
                        <div className="brief-row-actions">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 shrink-0 px-1.5"
                            disabled={goalBusy}
                            onClick={() => startEditGoal(g)}
                            aria-label={tr("编辑目标")}
                          >
                            <PencilIcon className="size-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 shrink-0 px-1.5"
                            disabled={goalBusy}
                            onClick={() => void removeGoal(g)}
                            aria-label={tr("删除目标")}
                          >
                            <Trash2Icon className="size-3.5 text-red-500" />
                          </Button>
                        </div>
                      </article>
                    ),
                  )}
                </div>
              ) : (
                <p className="text-muted-foreground text-sm">{tr("暂无目标")}</p>
              )}
              {goalErr && (
                <p role="alert" className="text-sm text-destructive">
                  {goalErr}
                </p>
              )}
            </SurfaceBody>
          </RecordSurface>
          <RecordSurface className="brief-section brief-brief">
            <SurfaceHeader className="flex-row items-center justify-between">
              <Button size="sm" variant="ghost" onClick={() => setBriefOpen((v) => !v)}>
                {briefOpen ? tr("收起全文") : tr("查看全文")}
              </Button>
              <SurfaceTitle className="flex items-center gap-2 text-base">
                <TargetIcon className="size-4 text-primary" /> {tr("任务说明")}
              </SurfaceTitle>
            </SurfaceHeader>
            <SurfaceBody className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-medium text-muted-foreground">{tr("描述")}</div>
                <p className={"text-sm whitespace-pre-wrap break-words " + (briefOpen ? "" : "line-clamp-3")}>
                  {task?.description?.trim() || "—"}
                </p>
              </div>
              <div className="flex flex-col gap-1.5">
                <div className="text-xs font-medium text-muted-foreground">{tr("目标")}</div>
                <p className={"text-sm whitespace-pre-wrap break-words " + (briefOpen ? "" : "line-clamp-3")}>
                  {task?.goal?.trim() || "—"}
                </p>
              </div>
            </SurfaceBody>
          </RecordSurface>
        </div>
        <section className="brief-boundaries">
          <RecordSurface className="brief-section brief-scope">
            <SurfaceHeader>
              <SurfaceTitle className="flex items-center gap-2 text-base">
                <ShieldCheckIcon className="size-4 text-emerald-500" /> {tr("测试对象")}
                <span className="text-muted-foreground text-xs font-normal">
                  {tr("{{v0}} 条范围记录", { v0: scope.length })}
                </span>
              </SurfaceTitle>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-3">
              <div className="brief-add">
                <Button size="sm" variant="outline" onClick={() => setScopeAdd((v) => !v)}>
                  <PlusIcon className="size-3.5" />
                  {scopeAdd ? tr("取消") : tr("添加范围")}
                </Button>
                {scopeAdd && (
                  <div className="pt-3">
                    {/* 新增表单 */}
                    <div className="flex flex-wrap items-center gap-2">
                      <NativeSelect
                        size="sm"
                        value={scopeKind}
                        onChange={(e) => setScopeKind(e.target.value as TaskScopeRow["kind"])}
                      >
                        <NativeSelectOption value="root_domain">{tr("根域名")}</NativeSelectOption>
                        <NativeSelectOption value="subdomain">{tr("子域名")}</NativeSelectOption>
                        <NativeSelectOption value="ip">IP</NativeSelectOption>
                        <NativeSelectOption value="cidr">{tr("网段")}</NativeSelectOption>
                        <NativeSelectOption value="icp">{"ICP"}</NativeSelectOption>
                        <NativeSelectOption value="keyword">{tr("关键词")}</NativeSelectOption>
                        <NativeSelectOption value="company">{tr("公司")}</NativeSelectOption>
                      </NativeSelect>
                      <Input
                        className="h-7 w-56 text-sm"
                        placeholder={
                          scopeKind === "company"
                            ? tr("公司名或 id")
                            : scopeKind === "ip" || scopeKind === "cidr"
                              ? tr("如 10.0.0.1 或 10.0.0.0/24")
                              : scopeKind === "icp"
                                ? tr("如 京ICP备12345678号-1")
                                : scopeKind === "keyword"
                                  ? tr("如 企业名称关键词")
                                  : tr("如 example.com")
                        }
                        value={scopeValueInput}
                        onChange={(e) => setScopeValueInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void addScope();
                        }}
                        disabled={scopeBusy}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={scopeBusy || !scopeValueInput.trim()}
                        onClick={() => void addScope()}
                      >
                        <PlusIcon className="size-3.5" /> {tr("添加")}
                      </Button>
                      {scopeErr && <span className="text-xs text-red-500">{scopeErr}</span>}
                    </div>
                  </div>
                )}
              </div>
              {/* 范围列表 */}
              {scope.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {scope.map((row) => (
                    <div
                      key={row.id}
                      className="brief-editable-row flex items-center gap-2 border-b border-border/70 py-2.5 text-sm"
                    >
                      <span className="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-xs">
                        {SCOPE_KIND_LABELS[row.kind]}
                      </span>
                      <span className="min-w-0 flex-1 truncate font-mono text-xs">{scopeValue(row)}</span>
                      <span className="text-muted-foreground shrink-0 text-xs">{SCOPE_SOURCE_LABELS[row.source]}</span>
                      {row.task_id.toString() === taskId ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 shrink-0 px-1.5"
                          onClick={() => void removeScope(row)}
                        >
                          <Trash2Icon className="size-3.5 text-red-500" />
                        </Button>
                      ) : (
                        <span className="text-muted-foreground shrink-0 text-xs">{tr("继承")}</span>
                      )}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-muted-foreground text-sm">{tr("暂无测试范围")}</p>
              )}
            </SurfaceBody>
          </RecordSurface>
          <RecordSurface className="brief-section brief-constraints">
            <SurfaceHeader>
              <SurfaceTitle className="flex items-center gap-2 text-base">
                <ShieldAlertIcon className="size-4 text-amber-500" /> {tr("操作约定")}
                <span className="text-muted-foreground text-xs font-normal">
                  {task?.freescope
                    ? tr("（Freescope：{{v0}} 条约束已保存，当前暂不生效）", { v0: constraints.length })
                    : tr("（框定 planner/worker 的探索边界，共 {{v0}} 条；改动下一轮规划生效）", {
                        v0: constraints.length,
                      })}
                </span>
              </SurfaceTitle>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-3">
              <div className="brief-add">
                <Button size="sm" variant="outline" onClick={() => setConAdd((v) => !v)}>
                  <PlusIcon className="size-3.5" />
                  {conAdd ? tr("取消") : tr("添加约束")}
                </Button>
                {conAdd && (
                  <div className="pt-3">
                    {/* 新增表单 */}
                    <div className="flex flex-wrap items-center gap-2">
                      <NativeSelect
                        size="sm"
                        value={conKind}
                        onChange={(e) => setConKind(e.target.value as TaskConstraint["kind"])}
                      >
                        <NativeSelectOption value="deny">{tr("禁止")}</NativeSelectOption>
                        <NativeSelectOption value="allow">{tr("允许")}</NativeSelectOption>
                      </NativeSelect>
                      <Input
                        className="h-7 min-w-56 flex-1 text-sm"
                        placeholder={tr("一条操作约束，如『仅测当前端口，不扫其他端口』")}
                        value={conText}
                        onChange={(e) => setConText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void addConstraint();
                        }}
                        disabled={conBusy}
                      />
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={conBusy || !conText.trim()}
                        onClick={() => void addConstraint()}
                      >
                        <PlusIcon className="size-3.5" /> {tr("添加")}
                      </Button>
                    </div>
                  </div>
                )}
              </div>
              {/* 约束列表 */}
              {constraints.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {constraints.map((c) =>
                    editingConId === c.id ? (
                      <div key={c.id} className="flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5">
                        <NativeSelect
                          size="sm"
                          value={editConKind}
                          onChange={(e) => setEditConKind(e.target.value as TaskConstraint["kind"])}
                        >
                          <NativeSelectOption value="deny">{tr("禁止")}</NativeSelectOption>
                          <NativeSelectOption value="allow">{tr("允许")}</NativeSelectOption>
                        </NativeSelect>
                        <Input
                          className="h-7 min-w-56 flex-1 text-sm"
                          value={editConText}
                          aria-label={tr("操作约束")}
                          onChange={(e) => setEditConText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") void saveEditConstraint(c);
                            if (e.key === "Escape") cancelEditConstraint();
                          }}
                          disabled={conBusy}
                          autoFocus
                        />
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 shrink-0 px-1.5"
                          disabled={conBusy || !editConText.trim()}
                          onClick={() => void saveEditConstraint(c)}
                          aria-label={tr("保存")}
                        >
                          <CheckIcon className="size-3.5 text-emerald-500" />
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-6 shrink-0 px-1.5"
                          disabled={conBusy}
                          onClick={cancelEditConstraint}
                          aria-label={tr("取消")}
                        >
                          <XIcon className="size-3.5" />
                        </Button>
                      </div>
                    ) : (
                      <article key={c.id} className="brief-constraint-row">
                        <span
                          className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${
                            c.kind === "allow"
                              ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                              : "bg-red-500/15 text-red-600 dark:text-red-400"
                          }`}
                        >
                          {c.kind === "allow" ? tr("允许") : tr("禁止")}
                        </span>
                        <div className="brief-constraint-content">
                          <p>{c.text}</p>
                          <details className="brief-source">
                            <summary>{constraintSourceLabel(c)}</summary>
                            <dl>
                              <dt>{tr("来源")}</dt>
                              <dd>{constraintSourceLabel(c)}</dd>
                              {c.source?.reference && (
                                <>
                                  <dt>{tr("来源引用")}</dt>
                                  <dd>{c.source.reference === "manual" ? tr("手动") : c.source.reference}</dd>
                                </>
                              )}
                              {c.source?.quote && (
                                <>
                                  <dt>{tr("原文")}</dt>
                                  <dd>{c.source.quote}</dd>
                                </>
                              )}
                            </dl>
                          </details>
                        </div>
                        <div className="brief-row-actions">
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 shrink-0 px-1.5"
                            disabled={conBusy}
                            onClick={() => startEditConstraint(c)}
                            aria-label={tr("编辑约束")}
                          >
                            <PencilIcon className="size-3.5" />
                          </Button>
                          <Button
                            size="sm"
                            variant="ghost"
                            className="h-6 shrink-0 px-1.5"
                            disabled={conBusy}
                            onClick={() => void removeConstraint(c)}
                            aria-label={tr("删除约束")}
                          >
                            <Trash2Icon className="size-3.5 text-red-500" />
                          </Button>
                        </div>
                      </article>
                    ),
                  )}
                </div>
              ) : (
                <p className="text-muted-foreground text-sm">{tr("暂无操作约束")}</p>
              )}
              {conErr && (
                <p role="alert" className="text-sm text-destructive">
                  {conErr}
                </p>
              )}
            </SurfaceBody>
          </RecordSurface>
        </section>
      </div>
      <section className="brief-execution" aria-label={tr("执行摘要")}>
        <div className="brief-section-heading">
          <div>
            <h3>{tr("执行摘要")}</h3>
            <p>{tr("工作进展与登记发现分别保留，可继续追溯完整记录。")}</p>
          </div>
          <Link href={"/function/tasks/detail/?id=" + taskId + "&tab=activity"}>{tr("查看执行追踪")}</Link>
        </div>
        <div className={"brief-live-grid " + (!running.length ? "brief-live-idle" : "")}>
          <RecordSurface className="brief-section brief-active">
            <SurfaceHeader>
              <SurfaceTitle className="flex items-center gap-2 text-sm">
                <TargetIcon className="size-4" /> {tr("执行中工作项")}
              </SurfaceTitle>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-2">
              {running.slice(0, 6).map((i) => (
                <div key={i.id} className="flex items-center gap-2 text-sm">
                  <StatusBadge domain="intent" value={i.state} />
                  <div className="min-w-0 flex-1">
                    <Link
                      href={"/function/tasks/detail?id=" + taskId + "&tab=sessions&intent=" + i.id}
                      className="line-clamp-2 leading-relaxed hover:underline"
                    >
                      {intentSummary(i)}
                    </Link>
                    <span className="text-xs text-muted-foreground">{tr("意图 #{{v0}}", { v0: i.id })}</span>
                  </div>
                </div>
              ))}
              {running.length === 0 && (
                <p className="text-sm text-muted-foreground">
                  {task?.status === "done"
                    ? tr("本次测试执行已结束")
                    : task?.paused
                      ? tr("测试已暂停")
                      : tr("当前没有执行中的意图")}
                </p>
              )}
            </SurfaceBody>
          </RecordSurface>
          <RecordSurface className="brief-section brief-recent">
            <SurfaceHeader>
              <SurfaceTitle className="flex items-center gap-2 text-sm">
                <BugIcon className="size-4 text-red-500" /> {tr("最近发现")}
                <span className="ms-auto">
                  <TaskReportBackfillButton findings={taskFindings} />
                </span>
              </SurfaceTitle>
              <SurfaceDescription>
                {tr("{{v0}} 份报告已完成", { v0: taskFindings.filter((f) => f.report_status === "completed").length })}
              </SurfaceDescription>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-2">
              {taskFindings.slice(0, 6).map((f) => (
                <div key={f.id} className="flex items-center gap-2 text-sm">
                  <StatusBadge domain="severity" value={f.severity} dot />
                  <Link
                    className="min-w-0 flex-1 truncate hover:underline"
                    href={`/function/findings/detail?id=${encodeURIComponent(f.finding_id || f.id)}&context_task=${encodeURIComponent(taskId)}`}
                  >
                    {f.name || f.summary}
                  </Link>
                  <ReportStatusBadge status={f.report_status} />
                </div>
              ))}
              {taskFindings.length === 0 && <p className="text-sm text-muted-foreground">{tr("暂无发现")}</p>}
            </SurfaceBody>
          </RecordSurface>
        </div>
        {blocked.length > 0 && (
          <RecordSurface className="brief-section brief-blocked border-destructive/25">
            <SurfaceHeader className="flex-row items-center justify-between gap-2 space-y-0">
              <SurfaceTitle className="flex items-center gap-2 text-sm">
                <AlertTriangleIcon className="size-4 text-red-500" /> {tr("待处理工作")}
                <span className="text-xs font-normal text-muted-foreground">
                  {blocked.some(isConditionsMissing)
                    ? tr("（共 {{v0}} 条，其中 {{v1}} 条条件不足）", {
                        v0: blocked.length,
                        v1: blocked.filter(isConditionsMissing).length,
                      })
                    : tr("（共 {{v0}} 条，可重跑）", { v0: blocked.length })}
                </span>
              </SurfaceTitle>
              <Button size="sm" variant="outline" disabled={rerunning.has("__all__")} onClick={() => void rerunAll()}>
                <RefreshCwIcon className={`size-3.5 ${rerunning.has("__all__") ? "animate-spin" : ""}`} />
                {tr("全部重跑")}
              </Button>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-2">
              {blocked.slice(0, 20).map((i) => (
                <div key={i.id} className="flex items-center gap-2 text-sm">
                  <span className="brief-pending-state">{pendingWork(i).label}</span>
                  <div className="brief-pending-content">
                    <Link href={"/function/tasks/detail/?id=" + taskId + "&tab=sessions&intent=" + i.id}>
                      {intentSummary(i)}
                    </Link>
                    {pendingWork(i).description && <small>{pendingWork(i).description}</small>}
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 shrink-0 px-2 text-xs"
                    disabled={rerunning.has(i.id)}
                    onClick={() => {
                      if (
                        isConditionsMissing(i) &&
                        !window.confirm(tr("该任务因缺少必要条件阻塞，请确认条件已恢复后再重跑。"))
                      )
                        return;
                      void rerunOne(i.id);
                    }}
                  >
                    <RefreshCwIcon className={`size-3 ${rerunning.has(i.id) ? "animate-spin" : ""}`} />
                    {isConditionsMissing(i) ? tr("条件恢复后重跑") : tr("重跑")}
                  </Button>
                </div>
              ))}
              {blocked.length > 20 && (
                <p className="text-xs text-muted-foreground">
                  {tr("仅显示前 20 条，点「全部重跑」处理剩余 {{v0}} 条。", { v0: blocked.length - 20 })}
                </p>
              )}
            </SurfaceBody>
          </RecordSurface>
        )}
      </section>
      <div className="brief-evolution">
        <TaskOrchestrationStatus taskId={taskId} />
        <TaskExperienceStatus taskId={taskId} />
      </div>
      <div className="brief-resources" data-has-coverage={!!(coverage?.enabled && coverage.scope_rows > 0)}>
        {coverage && coverage.enabled && coverage.scope_rows > 0 && (
          <RecordSurface className="brief-section brief-coverage">
            <SurfaceHeader>
              <SurfaceTitle className="flex items-center gap-2 text-base">
                <TargetIcon className="size-4 text-emerald-500" /> {tr("资产测试覆盖度")}
                <span className="text-muted-foreground text-xs font-normal">{tr("按已记录实测统计")}</span>
              </SurfaceTitle>
            </SurfaceHeader>
            <SurfaceBody className="flex flex-col gap-3">
              <div className="flex items-baseline gap-3">
                <span className="text-2xl font-semibold tabular-nums">
                  {coverage.pct != null ? Math.round(coverage.pct * 100) + "%" : "—"}
                </span>
                <span className="text-muted-foreground text-sm">
                  {tr("已测")}
                  {coverage.tested} {tr("/ 范围内")} {coverage.denominator}
                </span>
              </div>
              {coverage.pct != null && <Progress value={Math.round(coverage.pct * 100)} />}
              {coverage.by_type.length > 0 && (
                <div className="brief-coverage-distribution">
                  {coverage.by_type.map((b) => (
                    <div key={b.type} className="brief-coverage-type">
                      <span>{b.type}</span>
                      <div className="brief-coverage-track" aria-hidden="true">
                        <div
                          style={{
                            width: `${b.total > 0 ? Math.min(100, Math.max(0, (b.tested / b.total) * 100)) : 0}%`,
                          }}
                        />
                      </div>
                      <bdi dir="ltr">
                        {b.tested}/{b.total}
                      </bdi>
                    </div>
                  ))}
                </div>
              )}
            </SurfaceBody>
          </RecordSurface>
        )}
        <RecordSurface className="brief-section brief-usage">
          <SurfaceHeader>
            <SurfaceTitle className="flex items-center gap-2 text-base">
              <CoinsIcon className="size-4 text-amber-500" /> {tr("模型用量")}
              <span className="text-muted-foreground text-xs font-normal">
                {tr("（按模型统计")}
                {tokenTotals.calls > 0 ? tr("，共 {{v0}} 次调用", { v0: tokenTotals.calls }) : ""}）
              </span>
            </SurfaceTitle>
            <Button size="sm" variant="ghost" onClick={() => setTokensOpen((v) => !v)}>
              {tokensOpen ? tr("收起明细") : tr("模型明细")}
            </Button>
          </SurfaceHeader>
          <SurfaceBody className="flex flex-col gap-3">
            {modelTokens.length > 0 ? (
              <>
                {/* 合计总览 */}
                <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm">
                  <span className="tabular-nums">
                    <span className="text-muted-foreground">{tr("未缓存输入")} </span>
                    <span className="font-semibold">{fmtTokens(tokenTotals.input)}</span>
                  </span>
                  <span className="tabular-nums">
                    <span className="text-muted-foreground">{tr("输出")} </span>
                    <span className="font-semibold">{fmtTokens(tokenTotals.output)}</span>
                  </span>
                  <span className="tabular-nums">
                    <span className="text-muted-foreground">{tr("缓存读")} </span>
                    <span className="font-semibold">{fmtTokens(tokenTotals.cacheRead)}</span>
                  </span>
                  <span className="tabular-nums">
                    <span className="text-muted-foreground">{tr("缓存写入")} </span>
                    <span className="font-semibold">{fmtTokens(tokenTotals.cacheWrite)}</span>
                  </span>
                  <span
                    className="tabular-nums"
                    title={
                      tr("缓存读取") + " / (" + tr("未缓存输入") + " + " + tr("缓存读取") + " + " + tr("缓存写入") + ")"
                    }
                  >
                    <span className="text-muted-foreground">{tr("缓存命中率")} </span>
                    <span className="font-semibold text-emerald-500">
                      {cacheHitRate(tokenTotals.cacheRead, tokenTotals.input, tokenTotals.cacheWrite)}
                    </span>
                  </span>
                </div>
                {/* 按模型明细表 */}
                {tokensOpen && (
                  <div className="overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-muted-foreground border-b text-start text-xs">
                          <th className="py-1.5 pe-3 font-medium">{tr("模型")}</th>
                          <th className="py-1.5 pe-3 text-end font-medium">{tr("调用")}</th>
                          <th className="py-1.5 pe-3 text-end font-medium">{tr("未缓存输入")}</th>
                          <th className="py-1.5 pe-3 text-end font-medium">{tr("输出")}</th>
                          <th className="py-1.5 pe-3 text-end font-medium">{tr("缓存读")}</th>
                          <th className="py-1.5 pe-3 text-end font-medium">{tr("缓存写入")}</th>
                          <th className="py-1.5 text-end font-medium">{tr("命中率")}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {modelTokens.map((m) => (
                          <tr key={m.model} className="border-b last:border-0">
                            <td className="max-w-[16rem] truncate py-1.5 pe-3 font-mono text-xs" title={m.model}>
                              {m.model}
                            </td>
                            <td className="py-1.5 pe-3 text-end tabular-nums">{m.calls}</td>
                            <td className="py-1.5 pe-3 text-end tabular-nums">{fmtTokens(m.input_tokens)}</td>
                            <td className="py-1.5 pe-3 text-end tabular-nums">{fmtTokens(m.output_tokens)}</td>
                            <td className="py-1.5 pe-3 text-end tabular-nums">{fmtTokens(m.cache_read_tokens)}</td>
                            <td className="py-1.5 pe-3 text-end tabular-nums">{fmtTokens(m.cache_write_tokens)}</td>
                            <td className="py-1.5 text-end tabular-nums text-emerald-500">
                              {cacheHitRate(m.cache_read_tokens, m.input_tokens, m.cache_write_tokens)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            ) : (
              <p className="text-muted-foreground text-sm">
                {tr("暂无 LLM 用量（任务尚未产生调用，或记录仍在写入）。")}
              </p>
            )}
          </SurfaceBody>
        </RecordSurface>
      </div>
      <div className="brief-advanced">
        <Button variant="ghost" size="sm" onClick={() => setRulesOpen((v) => !v)}>
          {rulesOpen ? tr("收起资产规则") : tr("管理任务级资产规则")}
        </Button>
        {rulesOpen && (
          <div className="pt-4">
            <TaskInterceptRulesCard taskId={taskId} />
          </div>
        )}
      </div>
    </div>
  );
}

const TASK_RULE_KIND_OPTIONS: { value: AssetInterceptKind; label: string; placeholder: string }[] = [
  {
    value: "exact_domain",
    get label() {
      return tr("域名(全等)");
    },
    get placeholder() {
      return tr("example.gov.cn");
    },
  },
  {
    value: "exact_ip",
    get label() {
      return tr("IP(全等)");
    },
    placeholder: "203.0.113.10",
  },
  {
    value: "exact_url",
    get label() {
      return tr("URL(全等)");
    },
    placeholder: "https://example.com/login",
  },
  {
    value: "fuzzy_domain",
    get label() {
      return tr("域名(模糊)");
    },
    placeholder: ".gov.cn",
  },
  {
    value: "fuzzy_ip",
    get label() {
      return tr("IP(模糊)");
    },
    placeholder: "203.0.113.",
  },
  {
    value: "fuzzy_url",
    get label() {
      return tr("URL(模糊)");
    },
    placeholder: "/admin",
  },
  {
    value: "cidr",
    get label() {
      return tr("CIDR 网段");
    },
    placeholder: "192.168.0.0/16",
  },
];

const TASK_RULE_KIND_LABEL: Record<AssetInterceptKind, string> = Object.fromEntries(
  TASK_RULE_KIND_OPTIONS.map((o) => [o.value, o.label]),
) as Record<AssetInterceptKind, string>;

// TaskInterceptRulesCard 在任务详情总览里管理「任务级资产拦截 / 允许规则」：
// 列表 + 新增 + 行内编辑 + 删除 + 启用开关。规则仅本任务生效，不进全局表。
function TaskInterceptRulesCard({ taskId }: { taskId: string }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const active = useTaskSectionActive();
  const readGeneration = React.useRef(0);
  const activeTask = React.useRef<string | null>(null);
  const [rules, setRules] = React.useState<AssetInterceptRule[]>([]);
  const [busy, setBusy] = React.useState(false);
  const [err, setErr] = React.useState("");
  const [newAction, setNewAction] = React.useState<"block" | "allow">("block");
  const [newKind, setNewKind] = React.useState<AssetInterceptKind>("fuzzy_domain");
  const [newPattern, setNewPattern] = React.useState("");
  const [newNote, setNewNote] = React.useState("");
  const [editId, setEditId] = React.useState<number | null>(null);
  const [editAction, setEditAction] = React.useState<"block" | "allow">("block");
  const [editKind, setEditKind] = React.useState<AssetInterceptKind>("fuzzy_domain");
  const [editPattern, setEditPattern] = React.useState("");
  const [editNote, setEditNote] = React.useState("");

  const load = React.useCallback(async () => {
    if (!active || activeTask.current !== taskId) return;
    const generation = readGeneration.current;
    try {
      const next = await api.taskInterceptRules(taskId);
      if (generation === readGeneration.current) setRules(next);
    } catch {
      // 忽略瞬时错误
    }
  }, [taskId, active]);

  React.useEffect(() => {
    readGeneration.current += 1;
    activeTask.current = active ? taskId : null;
    if (!active) return;
    void load();
    return () => {
      readGeneration.current += 1;
      activeTask.current = null;
    };
  }, [load, active]);

  async function add() {
    if (!newPattern.trim()) return;
    setBusy(true);
    setErr("");
    try {
      await api.createTaskInterceptRule(taskId, {
        action: newAction,
        kind: newKind,
        pattern: newPattern.trim(),
        note: newNote.trim(),
        enabled: true,
      });
      setNewPattern("");
      setNewNote("");
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  function startEdit(r: AssetInterceptRule) {
    setEditId(r.id);
    setEditAction(r.action ?? "block");
    setEditKind(r.kind);
    setEditPattern(r.pattern);
    setEditNote(r.note);
    setErr("");
  }

  async function saveEdit(r: AssetInterceptRule) {
    if (!editPattern.trim()) return;
    setBusy(true);
    setErr("");
    try {
      await api.updateTaskInterceptRule(taskId, r.id, {
        action: editAction,
        kind: editKind,
        pattern: editPattern.trim(),
        note: editNote.trim(),
        enabled: r.enabled,
      });
      setEditId(null);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function remove(r: AssetInterceptRule) {
    setRules((prev) => prev.filter((x) => x.id !== r.id));
    try {
      await api.deleteTaskInterceptRule(taskId, r.id);
    } catch {
      await load();
    }
  }

  async function toggle(r: AssetInterceptRule) {
    setRules((prev) => prev.map((x) => (x.id === r.id ? { ...x, enabled: !x.enabled } : x)));
    try {
      await api.toggleTaskInterceptRule(taskId, r.id, !r.enabled);
    } catch {
      await load();
    }
  }

  const placeholder = TASK_RULE_KIND_OPTIONS.find((o) => o.value === newKind)?.placeholder ?? "";

  return (
    <RecordSurface>
      <SurfaceHeader>
        <SurfaceTitle className="flex items-center gap-2 text-base">
          <ShieldCheckIcon className="size-4 text-sky-500" /> {tr("任务级资产拦截 / 允许")}
          <span className="text-muted-foreground text-xs font-normal">
            {tr("（仅本任务生效，不进全局；先拦截后允许，共 {{v0}} 条）", { v0: rules.length })}
          </span>
        </SurfaceTitle>
      </SurfaceHeader>
      <SurfaceBody className="flex flex-col gap-3">
        {/* 新增表单 */}
        <div className="flex flex-wrap items-center gap-2">
          <NativeSelect size="sm" value={newAction} onChange={(e) => setNewAction(e.target.value as "block" | "allow")}>
            <NativeSelectOption value="block">{tr("拦截")}</NativeSelectOption>
            <NativeSelectOption value="allow">{tr("允许")}</NativeSelectOption>
          </NativeSelect>
          <NativeSelect size="sm" value={newKind} onChange={(e) => setNewKind(e.target.value as AssetInterceptKind)}>
            {TASK_RULE_KIND_OPTIONS.map((o) => (
              <NativeSelectOption key={o.value} value={o.value}>
                {o.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <Input
            className="h-7 min-w-56 flex-1 text-sm"
            placeholder={placeholder}
            value={newPattern}
            onChange={(e) => setNewPattern(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void add();
            }}
            disabled={busy}
          />
          <Input
            className="h-7 w-36 text-sm"
            placeholder={tr("备注(可选)")}
            value={newNote}
            onChange={(e) => setNewNote(e.target.value)}
            disabled={busy}
          />
          <Button size="sm" variant="outline" disabled={busy || !newPattern.trim()} onClick={() => void add()}>
            <PlusIcon className="size-3.5" /> {tr("添加")}
          </Button>
          {err && <span className="text-xs text-red-500">{err}</span>}
        </div>
        {/* 规则列表 */}
        {rules.length > 0 ? (
          <div className="flex flex-col gap-1.5">
            {rules.map((r) =>
              editId === r.id ? (
                <div key={r.id} className="flex flex-wrap items-center gap-2 rounded-md border px-2.5 py-1.5">
                  <NativeSelect
                    size="sm"
                    value={editAction}
                    onChange={(e) => setEditAction(e.target.value as "block" | "allow")}
                  >
                    <NativeSelectOption value="block">{tr("拦截")}</NativeSelectOption>
                    <NativeSelectOption value="allow">{tr("允许")}</NativeSelectOption>
                  </NativeSelect>
                  <NativeSelect
                    size="sm"
                    value={editKind}
                    onChange={(e) => setEditKind(e.target.value as AssetInterceptKind)}
                  >
                    {TASK_RULE_KIND_OPTIONS.map((o) => (
                      <NativeSelectOption key={o.value} value={o.value}>
                        {o.label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Input
                    className="h-7 min-w-56 flex-1 text-sm"
                    value={editPattern}
                    onChange={(e) => setEditPattern(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void saveEdit(r);
                      if (e.key === "Escape") setEditId(null);
                    }}
                    disabled={busy}
                    autoFocus
                  />
                  <Input
                    className="h-7 w-36 text-sm"
                    placeholder={tr("备注(可选)")}
                    value={editNote}
                    onChange={(e) => setEditNote(e.target.value)}
                    disabled={busy}
                  />
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-1.5"
                    disabled={busy || !editPattern.trim()}
                    onClick={() => void saveEdit(r)}
                  >
                    <CheckIcon className="size-3.5 text-emerald-500" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-1.5"
                    disabled={busy}
                    onClick={() => setEditId(null)}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                </div>
              ) : (
                <div
                  key={r.id}
                  className="overview-editable-row flex items-center gap-2 border-b border-border/70 py-2.5 text-sm"
                >
                  <span
                    className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${
                      r.action === "allow"
                        ? "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                        : "bg-red-500/15 text-red-600 dark:text-red-400"
                    }`}
                  >
                    {r.action === "allow" ? tr("允许") : tr("拦截")}
                  </span>
                  <span className="text-muted-foreground shrink-0 text-xs">{TASK_RULE_KIND_LABEL[r.kind]}</span>
                  <code className="bg-muted min-w-0 flex-1 truncate rounded px-1.5 py-0.5 text-xs">{r.pattern}</code>
                  {r.note && (
                    <span className="text-muted-foreground max-w-[120px] shrink-0 truncate text-xs">{r.note}</span>
                  )}
                  <Switch checked={r.enabled} onCheckedChange={() => void toggle(r)} />
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-1.5"
                    disabled={busy}
                    onClick={() => startEdit(r)}
                  >
                    <PencilIcon className="size-3.5" />
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 shrink-0 px-1.5"
                    disabled={busy}
                    onClick={() => void remove(r)}
                  >
                    <Trash2Icon className="size-3.5 text-red-500" />
                  </Button>
                </div>
              ),
            )}
          </div>
        ) : (
          <p className="text-muted-foreground text-sm">{tr("暂无任务级规则")}</p>
        )}
      </SurfaceBody>
    </RecordSurface>
  );
}
