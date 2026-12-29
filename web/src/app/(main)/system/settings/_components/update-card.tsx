"use client";
import * as React from "react";
import { DownloadIcon, ExternalLinkIcon, RefreshCwIcon, LoaderCircleIcon } from "lucide-react";
import { toast } from "sonner";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";
import { api } from "@/lib/api";
import type { UpdateCheck, UpdateProgress } from "@/lib/types";
import { SettingsSection, SettingsRow } from "@/components/settings-layout";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Markdown } from "@/components/markdown";

const finished = new Set(["idle", "completed", "cancelled", "failed", "rolled_back"]);
const cancellable = new Set(["downloading", "building", "waiting"]);
const waitingStates:Record<string,string>={initializing:"准备中…",idle:"待命",running:"运行中",closing:"等待停止",cleanup_failed:"错误"};
const phases: Record<UpdateProgress["phase"], string> = {
  idle: "待命",
  downloading: "下载 Release 源码",
  building: "构建更新镜像",
  waiting: "等待任务和对话空闲",
  backing_up: "备份数据库和运行数据",
  restarting: "切换版本并检查健康状态",
  restoring: "恢复上一版本及数据",
  completed: "更新完成",
  cancelled: "已取消",
  failed: "更新失败",
  rolled_back: "更新失败，已恢复上一版本",
};

export function UpdateCard() {
  "use no memo";
  useUILanguage();
  const [info, setInfo] = React.useState<UpdateCheck | null>(null),
    [job, setJob] = React.useState<UpdateProgress | null>(null);
  const [checking, setChecking] = React.useState(false),
    [starting, setStarting] = React.useState(false),
    [offline, setOffline] = React.useState(false),
    [error, setError] = React.useState("");
  const busy = starting || (!!job && !finished.has(job.phase));
  const seen = React.useRef<string>("");
  const check = React.useCallback(async (force = false) => {
    setChecking(true);
    setError("");
    if (force) toast.loading(tr("正在检查") + "…", { id: "gatyusha-update-check" });
    try {
      const result = await api.checkUpdate(force);
      setInfo(result);
      if (result.job) setJob(result.job);
      if (force) {
        const options = { id: "gatyusha-update-check" };
        if (result.error) toast.error(tr("检查更新失败：") + result.error, options);
        else if (result.has_update && result.latest)
          toast.info(tr("发现新版本 {{v0}}", { v0: result.latest }), options);
        else if (result.comparable && result.latest)
          toast.success(tr("当前已是最新版本。"), { ...options, description: result.current });
        else toast.info(tr("暂时无法确认最新版本，请稍后重试。"), options);
      }
    } catch (reason) {
      const message = (reason as Error).message;
      setError(message);
      if (force) toast.error(tr("检查更新失败：") + message, { id: "gatyusha-update-check" });
    } finally {
      setChecking(false);
    }
  }, []);
  React.useEffect(() => {
    void check();
  }, [check]);
  React.useEffect(() => {
    if (!job || finished.has(job.phase)) return;
    let alive = true,
      flight = false;
    const timer = setInterval(async () => {
      if (flight) return;
      flight = true;
      try {
        const next = await api.updateStatus();
        if (!alive) return;
        setJob(next);
        setOffline(false);
        if (finished.has(next.phase)) {
          const key = next.id + ":" + next.phase;
          if (seen.current !== key) {
            seen.current = key;
            if (next.phase === "completed") {
              toast.success(tr("更新完成，正在重新加载页面"));
              window.location.reload();
            } else if (next.phase === "rolled_back" || next.phase === "failed") toast.error(tr(phases[next.phase]));
          }
          void check();
        }
      } catch {
        if (alive) setOffline(true);
      } finally {
        flight = false;
      }
    }, 2000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [job?.id, job?.phase, check]);
  async function apply() {
    if (!info?.latest || !info.can_apply || busy) return;
    setStarting(true);
    setError("");
    try {
      setJob(await api.applyUpdate(info.latest));
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setStarting(false);
    }
  }
  return (
    <SettingsSection title={tr("版本与更新")}>
      <SettingsRow title={tr("当前版本")} description={tr("手动点击检查更新；只有点击更新后才安装。")}>
        <span className="font-mono text-sm">{info?.current ?? "…"}</span>
        {info?.latest && (
          <Badge variant="outline">
            {tr("最新")} {info.latest}
          </Badge>
        )}
        <Button size="sm" variant="outline" onClick={() => void check(true)} disabled={checking || busy} aria-busy={checking}>
          <RefreshCwIcon className={checking ? "size-4 animate-spin" : "size-4"} />
          {checking ? tr("正在检查") + "…" : tr("检查更新")}
        </Button>
      </SettingsRow>
      <div className="settings-update-details space-y-4">
        <p className="text-sm text-muted-foreground">
          {tr("更新前等待任务和对话空闲，备份数据库与运行数据，再切换程序。账号、配置和任务数据保留。")}
        </p>
        {(error || info?.error) && (
          <p role="alert" className="text-sm text-destructive">
            {error || info?.error}
          </p>
        )}
        {!info?.can_apply && info?.reason && <p className="text-sm text-muted-foreground">{info.reason}</p>}
        {!checking && !error && info?.latest && !info.has_update && !info.error && info.comparable && (
          <p role="status" className="text-sm text-muted-foreground">{tr("当前已是最新版本。")}</p>
        )}
        {job && job.phase !== "idle" && (
          <div role="status" className="space-y-2 rounded-md border p-3">
            <p className="flex items-center gap-2 text-sm">
              {busy && <LoaderCircleIcon className="size-4 animate-spin" />}
              {tr(phases[job.phase])}
              {job.target && " · " + job.target}
            </p>
            {offline && <p className="text-sm text-muted-foreground">{tr("正在等待服务恢复，请保持页面打开。")}</p>}
            {job.phase === "waiting" && job.waiting && (
              <div className="space-y-1 text-xs text-muted-foreground">
                <p>{tr("会话")} {job.waiting.sessions} · {tr("请求")} {job.waiting.requests}</p>
                {job.waiting.runtime_busy && <p>{tr("等待当前动作结束…")}</p>}
                <ul className="space-y-1">
                  {job.waiting.blockers.map(blocker => (
                    <li key={blocker.id} className={blocker.state === "cleanup_failed" ? "text-destructive" : ""}>
                      {blocker.task_id != null && `${tr("任务")} #${blocker.task_id} · `}
                      {blocker.worker && `${blocker.worker} · `}
                      {tr(blocker.kind === "session" ? "会话" : "请求")}
                      {blocker.operation && ` · ${blocker.operation}`}
                      {blocker.state && ` · ${tr(waitingStates[blocker.state] ?? "等待当前动作结束…")}`}
                      {` · ${tr("耗时")} ${Math.floor(blocker.age_ms / 1000)}s`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {job.error && (
              <p role="alert" className="break-words text-sm text-destructive">
                {job.error}
              </p>
            )}
            {job.backup && (
              <p className="break-all font-mono text-xs text-muted-foreground">
                {tr("备份位置")} {job.backup}
              </p>
            )}
            {busy && cancellable.has(job.phase) && job.id && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => void api.cancelUpdate(job.id!).catch((reason) => setError(reason.message))}
              >
                {tr("取消本次更新")}
              </Button>
            )}
          </div>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <Button size="sm" onClick={() => void apply()} disabled={busy || !info?.has_update || !info.can_apply}>
            <DownloadIcon className="size-4" />
            {info?.has_update ? tr("更新到 {{v0}}", { v0: info.latest }) : tr("立即更新")}
          </Button>
          {info?.html_url && (
            <a
              href={info.html_url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-sm text-primary"
            >
              {tr("更新日志")}
              <ExternalLinkIcon className="size-3" />
            </a>
          )}
        </div>
        {info?.notes && (
          <details className="text-sm">
            <summary className="cursor-pointer text-muted-foreground">{tr("更新日志")}</summary>
            <div className="mt-3">
              <Markdown text={info.notes} />
            </div>
          </details>
        )}
      </div>
    </SettingsSection>
  );
}
