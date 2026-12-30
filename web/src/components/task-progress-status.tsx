"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import type { Task } from "@/lib/types";

function formatDuration(seconds: number) {
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

export function TaskProgressStatus({ task, compact = false }: { task: Task; compact?: boolean }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  if (["done", "failed", "timeout"].includes(task.status)) return null;
  const paused = task.paused || task.status === "paused",
    queued = task.queued,
    progress = task.progress,
    waiting = progress?.phase === "planning_retry_wait",
    modelRetry = progress?.phase === "model_retry",
    waitingCondition = progress?.phase === "waiting_condition",
    planning = progress?.phase === "planning" || progress?.phase === "planning_recovery";
  const updated = progress?.updated_at ? new Date(progress.updated_at).getTime() : NaN;
  const elapsed = Number.isFinite(updated) ? Math.max(0, Math.floor((now - updated) / 1000)) : 0;
  const heartbeat = progress?.heartbeat_at ? new Date(progress.heartbeat_at).getTime() : updated;
  const heartbeatAge = Number.isFinite(heartbeat) ? Math.max(0, Math.floor((now - heartbeat) / 1000)) : 0;
  const stalled = !paused && !queued && planning && Number.isFinite(heartbeat) && heartbeatAge >= 30;
  const roundStarted = progress?.round_started_at ? new Date(progress.round_started_at).getTime() : NaN;
  const roundElapsed = Number.isFinite(roundStarted) ? Math.max(0, Math.floor((now - roundStarted) / 1000)) : elapsed;
  const stepLabels: Record<string, string> = {
    starting: tr("正在准备规划"),
    snapshot: tr("正在生成状态快照"),
    model: tr("正在调用模型"),
    executing: tr("正在执行动作"),
  };
  const stepLabel = planning && progress?.step_state ? stepLabels[progress.step_state] : undefined;
  const message = paused
    ? "任务已暂停"
    : queued
      ? "任务已受理，正在等待执行条件"
      : modelRetry
        ? progress?.message || tr("上游模型服务异常，模型调度正在重试")
        : waitingCondition
          ? progress?.message || tr("等待条件")
          : stalled
            ? tr("规划疑似停滞（心跳中断 {{v0}}s）", { v0: heartbeatAge })
            : stepLabel || progress?.message || "任务已启动，正在准备执行";
  const nextAttempt = progress?.next_attempt_at ? new Date(progress.next_attempt_at).getTime() : NaN;
  const remaining = Number.isFinite(nextAttempt) ? Math.max(0, Math.ceil((nextAttempt - now) / 1000)) : null;
  const showTiming = waiting || modelRetry || stalled || !!stepLabel || (elapsed >= 5 && !waitingCondition);
  return (
    <div
      className={compact ? "task-progress-status task-progress-compact" : "task-progress-status"}
      role="status"
      data-phase={paused ? "paused" : queued ? "queued" : stalled ? "planning_stalled" : waitingCondition ? "waiting_condition" : (progress?.phase ?? "starting")}
      data-step={planning ? progress?.step_state ?? undefined : undefined}
    >
      <span className={`stream-status-track ${paused || queued || waiting || waitingCondition || stalled ? "stream-status-track-idle" : ""}`} aria-hidden="true">
        <span />
      </span>
      <span className={compact ? "min-w-0 truncate" : "min-w-0 break-words"} title={message}>{message}</span>
      {!paused && !queued && showTiming && (
        <span className="ms-auto shrink-0 text-xs text-muted-foreground" aria-hidden="true">
          {modelRetry
            ? remaining !== null
              ? remaining > 0 ? tr("约 {{v0}}s 后重试", {v0: remaining}) : tr("正在进行下一次重试")
              : tr("模型调度重试中")
            : waiting && remaining !== null
              ? remaining > 0 ? tr("下轮复盘 {{v0}}s", {v0: remaining}) : tr("下轮复盘即将开始")
              : stalled
                ? tr("最近心跳 {{v0}}s 前", {v0: heartbeatAge})
                : stepLabel
                  ? tr("本轮 {{v0}}", {v0: formatDuration(roundElapsed)})
                  : tr("当前阶段 {{v0}}", {v0: formatDuration(elapsed)})}
        </span>
      )}
    </div>
  );
}