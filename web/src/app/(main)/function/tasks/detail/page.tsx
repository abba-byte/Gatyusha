"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { HelpButton } from "@/components/user-guide";
import { locateTaskSection } from "@/components/team-workspace/task-section";
import { BusinessAssetsWorkspace } from "@/components/business-assets";
import { TaskViews } from "@/components/team-workspace/task-views";
import { TaskTraffic } from "@/components/team-workspace/task-traffic";
import "./task-page.css";
import { TeamWorkspace } from "@/components/team-workspace/team-workspace";
import { TaskCodeAnalysis } from "@/components/reverse-analysis";
import { TaskNetworkStatus, TaskNetworkBadge } from "@/components/network-mode";
import { WindowsWorkspace } from "@/components/windows/workspace";
import { AndroidWorkspace } from "@/components/android/android-workspace";

import * as React from "react";
import { TaskProgressStatus } from "@/components/task-progress-status";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";

import {
  ArchiveIcon,
  ArrowLeftIcon,
  BrainIcon,
  CheckIcon,
  CircleAlertIcon,
  PauseIcon,
  PlayIcon,
  Network,
} from "lucide-react";
import { toast } from "sonner";

import { StatusBadge } from "@/components/status-badge";
import { BusinessModelingPanel } from "@/components/business-modeling-panel";
import { TaskLLMProfileChain } from "@/components/task-llm-profile-chain";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api, http } from "@/lib/api";
import type { LLMProfile, Task } from "@/lib/types";

import { AssetsTab } from "./_tabs/assets-tab";
import { BroadcastTab } from "./_tabs/broadcast-tab";
import { CoverageGraphTab } from "./_tabs/coverage-graph-tab";
import { FindingsTab } from "./_tabs/findings-tab";
import { InterceptTab } from "./_tabs/intercept-tab";
import { OverviewTab } from "./_tabs/overview-tab";
import { ReportTab } from "./_tabs/report-tab";
import { RetestsTab } from "./_tabs/retests-tab";
import { TaskBrowserPanel, useTaskBrowserSessions } from "@/components/task-browser-panel";

function taskProfileIDs(task: Task): string[] {
  if (task.llm_profile_ids && task.llm_profile_ids.length > 0) {
    return task.llm_profile_ids.map(String);
  }
  return task.llm_profile_id ? [String(task.llm_profile_id)] : [];
}

function TaskLLMControl({ task, profiles, onUpdated }: { task: Task; profiles: LLMProfile[]; onUpdated: () => void }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [open, setOpen] = React.useState(false);
  const [profileIDs, setProfileIDs] = React.useState<string[]>(() => taskProfileIDs(task));
  const [activeProfileID, setActiveProfileID] = React.useState(
    task.active_llm_profile_id ? String(task.active_llm_profile_id) : (taskProfileIDs(task)[0] ?? ""),
  );
  const [saving, setSaving] = React.useState(false);
  const popoverContentRef = React.useRef<HTMLDivElement>(null);

  const chain = taskProfileIDs(task);
  const exhausted = task.llm_failover_state === "chain_exhausted";
  // 任何状态都可以改链,终态也不例外:任务结束后主 Agent 对话仍走这条链,
  // 链上模型出问题时必须能换掉,否则已完成任务就没法继续交互。
  const terminal = ["done", "failed", "timeout"].includes(task.status);
  // A null active profile on an exhausted, non-empty chain is a persisted end
  // cursor. Keep the status display honest; choosing the first profile is only
  // the editor's reset draft and does not mean it is currently active.
  let activeID = chain[0] ?? "";
  if (exhausted) activeID = "";
  if (task.active_llm_profile_id) activeID = String(task.active_llm_profile_id);
  const activeProfile = profiles.find((profile) => profile.id === activeID);
  const currentLabel = exhausted
    ? "配置链已耗尽"
    : (activeProfile?.name ?? (activeID ? `配置 #${activeID}` : "跟随默认配置"));
  const activeIndex = chain.indexOf(activeID);
  const backupCount = activeIndex >= 0 ? Math.max(0, chain.length - activeIndex - 1) : 0;
  const currentTitle = [currentLabel, activeProfile?.model, backupCount > 0 ? `${backupCount} 个备用` : ""]
    .filter(Boolean)
    .join(" · ");
  let editorDescription = tr("调整顺序或当前配置后，将从下一次 LLM 调用开始生效。");
  if (terminal) editorDescription = "任务已结束，改动只影响后续的主 Agent 对话。";
  let saveLabel = tr("保存");
  if (exhausted) saveLabel = "保存并重置";
  if (saving) saveLabel = "保存中";

  const syncDraft = React.useCallback(() => {
    const next = taskProfileIDs(task);
    setProfileIDs(next);
    setActiveProfileID(task.active_llm_profile_id ? String(task.active_llm_profile_id) : (next[0] ?? ""));
  }, [task]);

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    if (next) syncDraft();
  };

  const handleProfileIDsChange = (next: string[]) => {
    setProfileIDs(next);
    setActiveProfileID((current) => (next.includes(current) ? current : (next[0] ?? "")));
  };

  const save = async () => {
    setSaving(true);
    try {
      const result = await api.updateTaskLLMProfiles(
        task.id,
        profileIDs.map(Number),
        activeProfileID ? Number(activeProfileID) : undefined,
      );
      if (result.switch_event) {
        toast.info(result.switch_event.summary, { id: `task-${task.id}-llm-${result.switch_event.seq}` });
      } else {
        toast.success(
          result.reopened_intents > 0
            ? `LLM 配置已更新，并恢复 ${result.reopened_intents} 条额度阻塞意图`
            : tr("LLM 配置已更新"),
        );
      }
      setOpen(false);
      onUpdated();
    } catch (error) {
      toast.error(tr("更新失败：") + (error as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <Button
          size="sm"
          variant={exhausted ? "destructive" : "outline"}
          aria-label={tr("查看或切换任务 LLM 配置")}
          title={currentTitle}
        >
          <BrainIcon data-icon="inline-start" />
          <span className="hidden max-w-36 truncate lg:inline">{currentLabel}</span>
          {backupCount > 0 && <span className="hidden text-muted-foreground xl:inline">+{backupCount}</span>}
        </Button>
      </PopoverTrigger>
      <PopoverContent ref={popoverContentRef} align="start" className="w-[min(28rem,calc(100vw-2rem))] gap-4 p-4">
        <PopoverHeader>
          <PopoverTitle>{tr("任务 LLM 配置链")}</PopoverTitle>
          <PopoverDescription>{editorDescription}</PopoverDescription>
        </PopoverHeader>

        {exhausted && (
          <Alert variant="destructive">
            <CircleAlertIcon />
            <AlertTitle>{tr("配置链额度已耗尽")}</AlertTitle>
            <AlertDescription>
              {task.llm_failover_reason ?? tr("所有已选配置均被判定为额度不足。保存配置链可重置故障状态。")}
            </AlertDescription>
          </Alert>
        )}

        <TaskLLMProfileChain
          profiles={profiles}
          value={profileIDs}
          onValueChange={handleProfileIDsChange}
          activeProfileId={activeProfileID}
          onActiveProfileChange={setActiveProfileID}
          inputId="task-llm-profiles"
          disabled={saving}
          portalContainer={popoverContentRef}
        />

        <div className="flex justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setOpen(false)}>
            {tr("关闭")}</Button>
          <Button type="button" size="sm" onClick={save} disabled={saving}>
            {saving && <Spinner data-icon="inline-start" />}
            {saveLabel}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function TaskFreescopeControl({ task, onUpdated }: { task: Task; onUpdated: (updated: Task) => void }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [saving, setSaving] = React.useState(false);
  const disabled =
    saving ||
    ["done", "failed", "timeout"].includes(task.status) ||
    !(task.paused || task.status === "paused" || task.status === "created");
  const toggle = async () => {
    setSaving(true);
    try {
      const updated = await api.setTaskFreescope(task.id, !task.freescope);
      toast.success(task.freescope ? tr("已恢复标准规则") : tr("已开启 Freescope"));
      onUpdated(updated);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Button
      variant={task.freescope ? "default" : "outline"}
      size="sm"
      disabled={disabled}
      title={disabled ? tr("暂停任务后可切换 Freescope") : tr("原规则保留，切换后从新的运行上下文继续")}
      onClick={() => void toggle()}
    >
      {saving ? tr("保存中…") : task.freescope ? tr("Freescope · 已开启") : tr("Freescope · 关闭")}
    </Button>
  );
}

function StallReview({ review }: { review: NonNullable<Task["stall_review"]> }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const label = {
    queued: "等待复盘",
    running: "正在复盘",
    completed: "复盘已完成",
    failed: "复盘未完成",
  }[review.state];
  return (
    <details className="rounded-md border border-border px-3 py-2 text-xs">
      <summary className="cursor-pointer font-medium">{tr("研究停滞复盘 ·")}{" "}{label}</summary>
      <p className="mt-2 text-muted-foreground">
        {tr("有效运行")}{Math.floor(review.active_seconds / 60)} {" "}{tr("分钟，已完成")}{" "}{review.completed_rounds} {tr("轮。")}</p>
      {review.result && <p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-words">{review.result}</p>}
      {review.state === "failed" && <p className="mt-2 text-muted-foreground">{tr("模型未返回完整复盘结果。")}</p>}
    </details>
  );
}

function TaskDetailInner() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const router = useRouter();
  const searchParams = useSearchParams();
  const id = searchParams.get("id") ?? "";
  const [task, setTask] = React.useState<Task | null>(null);
  const [paused, setPaused] = React.useState(false);
  const [loaded, setLoaded] = React.useState(false);
  React.useEffect(() => {
    setTask(null);
    setLoaded(false);
  }, [id]);
  const legacyTab = searchParams.get("tab");
  const [tab, updateTab] = React.useState(legacyTab || "graph");
  const setTab = (section: string) => {
    updateTab(section);
    locateTaskSection(id, section);
  };
  const [assetCount, setAssetCount] = React.useState<number | null>(null);
  React.useEffect(() => {
    let alive = true,
      busy = false;
    setAssetCount(null);
    const read = async () => {
      if (busy || document.hidden) return;
      busy = true;
      try {
        const counts = await api.assetCounts(id);
        if (alive) setAssetCount(Object.values(counts).reduce((sum, value) => sum + value, 0));
      } catch {
        /* Keep the last successful count. */
      } finally {
        busy = false;
      }
    };
    void read();
    const timer = setInterval(read, 15000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [id]);
  const [interceptPendingCount, setInterceptPendingCount] = React.useState(0);
  const [profiles, setProfiles] = React.useState<LLMProfile[]>([]);
  const [archiving, setArchiving] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const executing = task?.status === "running" && !paused && !task.queued && !stopping;
  const browsers = useTaskBrowserSessions(id, !!id);
  const browserCount = browsers.sessions.length;
  const loginRequested = browserCount > 0 && browsers.sessions.some((session) => session.tabs.some((tab) => tab.loginRequested && !tab.human));

  React.useEffect(() => {
    api
      .llmProfiles()
      .then(setProfiles)
      .catch(() => setProfiles([]));
  }, []);

  React.useEffect(() => {
    let alive = true;
    const load = () =>
      api
        .interceptTask(id)
        .then((rows) => {
          if (alive) setInterceptPendingCount(rows.filter((r) => r.status === "pending").length);
        })
        .catch(() => {
          // Polling is best-effort; the next interval retries automatically.
        });
    void load();
    const t = setInterval(load, 5000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [id]);

  const taskLoadInFlight = React.useRef<{ id: string } | null>(null);
  const load = React.useCallback(() => {
    if (taskLoadInFlight.current?.id === id) return;
    const request = { id };
    taskLoadInFlight.current = request;
    Promise.all([api.task(id), api.stats(id).catch(() => null)])
      .then(([task, s]) => {
        if (taskLoadInFlight.current !== request) return;
        const base = { ...task };
        const at = s?.active_task;
        if (at) {
          base.in_flight = at.in_flight;
          base.goals_total = at.goals_total;
          base.goals_met = at.goals_met;
          base.engine_mode = s?.engine_mode ?? at.engine_mode;
          base.paused = at.paused;
        }
        setTask(base);
        setPaused(at?.paused ?? base.paused ?? false);
      })
      .catch(() => {
        // Keep the last rendered task state during a transient poll failure.
      })
      .finally(() => {
        if (taskLoadInFlight.current === request) {
          taskLoadInFlight.current = null;
          setLoaded(true);
        }
      });
  }, [id]);
  React.useEffect(() => {
    load();
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [load]);

  async function togglePause() {
    if (task && ["done", "failed", "timeout"].includes(task.status)) return;
    const next = !paused;
    try {
      await api.controlTask(id, next ? "pause" : "resume");
      setPaused(next);
      toast.success(next ? tr("已暂停探索") : tr("已恢复探索"));
    } catch (e) {
      toast.error(tr("操作失败：") + (e as Error).message);
    }
  }

  async function stopTask() {
    if (stopping) return;
    setStopping(true);
    try {
      await http("/tasks/" + encodeURIComponent(id) + "/stop", { method: "POST" });
      toast.success(tr("Worker 已停止，现有报告已保存"));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : tr("停止任务失败"));
    } finally {
      setStopping(false);
      load();
    }
  }

  async function archiveTask() {
    if (!task || archiving) return;
    setArchiving(true);
    try {
      await api.archiveTask(task.id);
      toast.success(tr("任务已加入归档队列"));
      router.push("/function/tasks");
    } catch (error) {
      toast.error(tr("归档失败：{{v0}}", {v0: (error as Error).message}));
      setArchiving(false);
    }
  }

  if (!task) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 p-10 text-center">
        <p className="text-muted-foreground">{loaded ? tr("任务 {{v0}} 已被删除、归档或不存在", {v0: id}) : tr("加载中…")}</p>
        {loaded && (
          <Button asChild variant="outline">
            <Link href="/function/tasks">
              <ArrowLeftIcon /> {tr("返回任务列表")}</Link>
          </Button>
        )}
      </div>
    );
  }

  const completed = task.status === "done";
  const terminal = ["done", "failed", "timeout"].includes(task.status);
  const archiveLifecycleEligible = terminal || paused || task.status === "paused";
  const canArchive = archiveLifecycleEligible && !task.archive_blocked_by_task_id;
  let archiveDisabledReason = task.queued ? "排队中的任务必须先暂停" : "运行中的任务必须先暂停";
  if (archiveLifecycleEligible && task.archive_blocked_by_task_id) {
    archiveDisabledReason = `任务被未归档任务 #${task.archive_blocked_by_task_id} 直接继承，请先归档依赖任务`;
  }
  let controlVariant: "default" | "secondary" | "outline" = "outline";
  let controlIcon = <PauseIcon data-icon="inline-start" />;
  let controlLabel = tr("暂停");
  if (terminal) {
    controlVariant = "secondary";
    controlIcon = <CheckIcon data-icon="inline-start" />;
    controlLabel = completed ? "已完成" : "已结束";
  } else if (paused) {
    controlVariant = "default";
    controlIcon = <PlayIcon data-icon="inline-start" />;
    controlLabel = "恢复";
  }
  const archiveTrigger = (
    <Button
      size="icon-sm"
      variant="ghost"
      disabled={!canArchive || archiving}
      aria-label={canArchive ? tr("归档任务") : archiveDisabledReason}
    >
      {archiving ? <Spinner /> : <ArchiveIcon />}
    </Button>
  );

  return (
    <div className="task-shell task-tab-page flex min-h-0 min-w-0 flex-1 flex-col">
      {/* Top fixed area */}
      <header className="task-shell-header task-header-compact flex shrink-0 flex-col gap-2 px-4 py-3 lg:px-6">
        <div className="task-header-main flex items-center gap-2">
          <SidebarTrigger className="-ms-1 md:hidden" />
          <Button asChild variant="ghost" size="icon" className="size-7">
            <Link href="/function/tasks">
              <ArrowLeftIcon />
            </Link>
          </Button>
          <HelpButton
            compact
            topic={
              tab === "browser"
                ? "browser"
                : tab === "modeling"
                  ? "modeling"
                  : tab === "assets" || tab === "coverage"
                    ? "assets"
                    : tab === "intercept"
                      ? "intercept"
                      : ["findings", "retests", "graph", "report"].includes(tab)
                        ? "findings"
                        : "tasks"
            }
          />
          <h1 className="min-w-0 flex-1 truncate text-sm font-semibold" title={task.name || task.description}>
            {task.name || task.description}
          </h1>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => router.push(`/function/workspace/?path=${encodeURIComponent(`tasks/${id}`)}`)}
          >
            {tr("工作文件")}</Button>
          <code className="hidden rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground sm:inline">
            {task.id}
          </code>
          <Separator orientation="vertical" className="mx-1 hidden h-4 sm:block" />
          <TaskFreescopeControl
            task={task}
            onUpdated={(updated) => {
              taskLoadInFlight.current = null;
              setTask((current) =>
                current ? { ...current, freescope: updated.freescope, stall_review: undefined } : current,
              );
              load();
            }}
          />
          <StatusBadge
            domain="task"
            value={terminal ? task.status : paused ? "paused" : task.queued ? "queued" : task.status}
            dot
          />
          {canArchive ? (
            <AlertDialog>
              <AlertDialogTrigger asChild>{archiveTrigger}</AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("归档任务 #{{v0}}？", {v0: task.id})}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {tr("任务图谱、关联记录、独占资产与流量、工作文件和 LLM 历史将压缩到冷存储。归档完成后可在任务列表的“已归档”页还原。")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{tr("取消")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void archiveTask()}>{tr("确认归档")}</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          ) : (
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="inline-flex">{archiveTrigger}</span>
              </TooltipTrigger>
              <TooltipContent>{archiveDisabledReason}</TooltipContent>
            </Tooltip>
          )}
          <Button size="sm" variant={controlVariant} onClick={togglePause} disabled={terminal || stopping}>
            {controlIcon}
            {controlLabel}
          </Button>
          {(!terminal || stopping) && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button size="sm" variant="outline" disabled={stopping}>
                  {stopping ? tr("正在停止…") : tr("停止任务")}
                </Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("停止当前任务？")}</AlertDialogTitle>
                  <AlertDialogDescription>
                    {tr("取消运行中的 Worker 和浏览器操作，并保存已有发现和报告。")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{tr("取消")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void stopTask()}>{tr("确认停止")}</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
        <div className="task-header-status" aria-label={tr("任务运行摘要")}>
          <button type="button" className="task-page-stat-link" onClick={() => setTab("findings")}>
            {tr("发现")}<strong>{Object.values(task.findings ?? {}).reduce((sum, value) => sum + value, 0)}</strong>
          </button>
          <button type="button" className="task-page-stat-link" onClick={() => setTab("assets")}>
            {tr("资产")}<strong>{assetCount ?? "—"}</strong>
          </button>
          <div className="task-header-progress">
            <TaskProgressStatus task={task} compact />
            {terminal && (
              <span className="truncate text-xs text-muted-foreground" title={task.goal}>
                {task.goal || tr("任务已结束")}
              </span>
            )}
          </div>
          <TaskLLMControl task={task} profiles={profiles} onUpdated={load} />
          <TaskNetworkBadge task={task} />
          <TaskCodeAnalysis taskId={task.id} compact />
          <Popover>
            <PopoverTrigger asChild>
              <button type="button" className="task-status-link" aria-label={tr("查看任务运行情况")}>
                <CircleAlertIcon className="size-3.5" />
                <span>{tr("运行情况")}</span>
                {(!!task.modeling_unavailable || task.stall_review?.state === "failed") && (
                  <span className="task-status-attention" aria-label={tr("有异常状态")} />
                )}
              </button>
            </PopoverTrigger>
            <PopoverContent align="end" className="task-runtime-popover w-96 max-w-[calc(100vw-2rem)]">
              <PopoverHeader>
                <PopoverTitle>{tr("运行情况")}</PopoverTitle>
                <PopoverDescription className="sr-only">{tr("任务目标、网络、复盘和建模状态")}</PopoverDescription>
              </PopoverHeader>
              <div className="mt-3 space-y-3 text-xs">
                <p className="break-words text-muted-foreground">{task.goal || tr("未设置任务目标")}</p>
                <TaskNetworkStatus task={task} />
                {task.stall_review && <StallReview review={task.stall_review} />}
                {!!task.modeling_pending && <p className="text-muted-foreground">{tr("业务建模正在后台更新。")}</p>}
                {!!task.modeling_unavailable && (
                  <p className="text-amber-600 dark:text-amber-400">{tr("部分业务模型暂不可用。")}</p>
                )}
                {(!!task.modeling_pending || !!task.modeling_unavailable) && (
                  <Button size="sm" variant="outline" onClick={() => setTab("modeling")}>
                    {tr("查看业务建模")}</Button>
                )}
                {!task.stall_review && !task.modeling_pending && !task.modeling_unavailable && (
                  <p className="text-muted-foreground">{tr("暂无额外运行提示。")}</p>
                )}
              </div>
            </PopoverContent>
          </Popover>
        </div>
      </header>

      <TaskViews
        key={id}
        taskId={id}
        initialSection={legacyTab}
        onSectionChange={updateTab}
        browserCount={browserCount}
        loginRequested={loginRequested}
        pending={interceptPendingCount}
        panels={{
          workbench: (
            <TeamWorkspace
              taskId={id}
              initialRecords={legacyTab === "sessions" || legacyTab === "activity"}
              layout="task"
              initialNodeId={searchParams.get("node") ?? undefined}
              readOnly={false}
            />
          ),
          findings: (
            <FindingsTab
              taskId={id}
              onLocate={async (finding) => {
                try {
                  const lineage = await api.findingLineage(finding.finding_id || finding.id);
                  if (new URL(window.location.href).searchParams.get("id") !== id) return;
                  const node = lineage.nodes.find(
                    (node) =>
                      node.type === "finding" && (!finding.finding_node_id || node.id === finding.finding_node_id),
                  );
                  const source = node && lineage.edges.find((edge) => edge.dst === node.id && edge.rel === "yields");
                  locateTaskSection(id, "graph");
                  if (node)
                    requestAnimationFrame(() =>
                      requestAnimationFrame(() =>
                        window.dispatchEvent(
                          new CustomEvent("gatyusha:task-path-focus", {
                            detail: { taskId: id, node: node.id, intent: source?.src },
                          }),
                        ),
                      ),
                    );
                  else toast.info(tr("该发现暂未关联路径节点"));
                } catch (reason) {
                  toast.error((reason as Error).message);
                }
              }}
            />
          ),
          retests: <RetestsTab taskId={id} />,
          assets: <BusinessAssetsWorkspace taskId={id} />,
          modeling: <BusinessModelingPanel taskId={id} />,
          coverage: <CoverageGraphTab taskId={id} coverageEnabled={task.coverage_enabled !== false} />,
          browser: <TaskBrowserPanel taskId={id} active={executing} feed={browsers} />,
          windows: <WindowsWorkspace taskId={id} />,
          android: <AndroidWorkspace taskId={id} />,
          traffic: <TaskTraffic taskId={id} />,
          code: <TaskCodeAnalysis taskId={id} showEmpty />,
          intercept: <InterceptTab taskId={id} />,
          overview: <OverviewTab taskId={id} />,
          broadcast: <BroadcastTab taskId={id} />,
          report: <ReportTab taskId={id} />,
        }}
      />
    </div>
  );
}

// useSearchParams must sit under a Suspense boundary for static export.
export default function TaskDetailPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <React.Suspense fallback={null}>
      <TaskDetailInner />
    </React.Suspense>
  );
}
