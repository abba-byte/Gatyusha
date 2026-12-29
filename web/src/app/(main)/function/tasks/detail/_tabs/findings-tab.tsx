"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { useTaskSectionActive } from "@/components/team-workspace/task-section";

import Link from "next/link";
import { FindingDetail } from "@/components/finding-detail";
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription } from "@/components/ui/sheet";

import { ArrowDownIcon, ArrowUpIcon, ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import { toast } from "sonner";

import { ReportStatusBadge } from "@/components/finding-report-panel";
import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { RecordSurface, SurfaceBody } from "@/components/workbench-layout";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useStoredSortPreference } from "@/lib/sort-preference";
import { statusMeta } from "@/lib/status";
import type { Finding, FindingStatus } from "@/lib/types";
import { cn } from "@/lib/utils";

type FindingSortField = "time";

const FINDING_SORT_FIELDS: readonly FindingSortField[] = ["time"];
const FINDING_SORT_PREFERENCE_KEY = "gatyusha_task_findings_sort";

function findingLabel(finding: Finding): string {
  if (finding.name?.trim()) return finding.name;
  if (finding.vulnclass?.trim()) return finding.vulnclass;
  return tr("未分类");
}

const FINDING_STATUSES: FindingStatus[] = [
  "pending",
  "in_progress",
  "confirmed",
  "resolved",
  "fixed",
  "false_positive",
  "ignored",
  "duplicate",
  "risk_accepted",
];

function Row({
  f,
  contextTaskId,
  onStatus,
  onLocate,
  onOpen,
}: {
  f: Finding;
  contextTaskId: string;
  onStatus: (f: Finding, next: FindingStatus) => void;
  onLocate?: (finding: Finding) => void;
  onOpen: (finding: Finding) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const verification: Record<string, string> = {
    verified: "已验证",
    pending: "待复核",
    running: "复核中",
    needs_evidence: "待补证",
    not_reproduced: "未复现",
    superseded: "证据已更新",
    not_reviewed: "未复核",
  };
  return (
    <div className="task-finding-review-row">
      <StatusBadge domain="severity" value={f.severity} dot />
      <button type="button" className="min-w-0 flex-1 text-start" onClick={() => onOpen(f)}>
        <strong className="task-finding-title font-medium">{findingLabel(f)}</strong>
        <span className="finding-object" title={f.assets?.map((asset) => asset.label).join(" · ")}>
          {f.assets?.[0]?.label || f.vulnclass || tr("未关联资产")}
          {f.inherited && f.source_task_id ? tr(" · 来源任务 #") + f.source_task_id : ""}
        </span>
      </button>
      <span className="text-xs text-muted-foreground">
        {tr(verification[f.verification_status ?? "not_reviewed"]) ?? tr("未复核")}
      </span>
      {f.finding_id && !f.inherited ? (
        <Select value={f.status} onValueChange={(value) => onStatus(f, value as FindingStatus)}>
          <SelectTrigger size="sm" className="h-7 w-24 border-none shadow-none" aria-label={tr("发现处置状态")}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent position="popper" align="end">
            <SelectGroup>
              {FINDING_STATUSES.map((value) => (
                <SelectItem key={value} value={value}>
                  {statusMeta("finding", value).label}
                </SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      ) : (
        <span className="text-xs text-muted-foreground">{statusMeta("finding", f.status).label}</span>
      )}
      {onLocate && (
        <button type="button" className="task-finding-path-link" onClick={() => onLocate(f)}>
          {tr("在路径中定位")}</button>
      )}
      {f.finding_id && (
        <button type="button" className="text-xs text-muted-foreground" onClick={() => onOpen(f)}>
          {tr("详情")}</button>
      )}
    </div>
  );
}

export function FindingsTab({ taskId, onLocate }: { taskId: string; onLocate?: (finding: Finding) => void }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const sectionActive = useTaskSectionActive();
  const [selected, setSelected] = React.useState<Finding | null>(null);
  React.useEffect(() => {
    if (!sectionActive) setSelected(null);
  }, [sectionActive]);
  const [findings, setFindings] = React.useState<Finding[]>([]);
  const [sortPreference, setSortPreference] = useStoredSortPreference(
    FINDING_SORT_PREFERENCE_KEY,
    FINDING_SORT_FIELDS,
    "time",
    "desc",
  );

  React.useEffect(() => {
    if (!sectionActive) return;
    let active = true;
    const load = () => {
      api
        .findings(taskId)
        .then((fs) => {
          if (active) setFindings(fs);
        })
        .catch(() => {
          // Keep the last successful snapshot during transient refresh failures.
        });
    };
    load();
    const t = setInterval(load, 3000);
    return () => {
      active = false;
      clearInterval(t);
    };
  }, [taskId, sectionActive]);

  const onStatus = React.useCallback(async (f: Finding, next: FindingStatus) => {
    if (f.inherited || !f.finding_id || next === f.status) return;
    const prev = f.status;
    setFindings((cur) => cur.map((x) => (x.id === f.id ? { ...x, status: next } : x)));
    try {
      await api.setFindingStatus(f.finding_id, next);
      toast.success(tr("已标记为「{{v0}}」", {v0: statusMeta("finding", next).label}));
    } catch (e) {
      setFindings((cur) => cur.map((x) => (x.id === f.id ? { ...x, status: prev } : x)));
      toast.error(tr("更新失败：") + (e as Error).message);
    }
  }, []);

  const items = findings
    .filter((f) => f.task_id === taskId || f.inherited)
    .sort((a, b) => {
      const compared = Date.parse(a.ts) - Date.parse(b.ts);
      if (compared !== 0) return sortPreference.direction === "asc" ? compared : -compared;
      return b.id.localeCompare(a.id, undefined, { numeric: true });
    });

  return (
    <>
      <RecordSurface className="overflow-hidden py-0">
        <SurfaceBody className="px-0">
          <div className="flex items-center border-b px-4 py-2 text-xs text-muted-foreground">
            <span className="min-w-0 flex-1">{tr("漏洞")}</span>
            <button
              type="button"
              className="inline-flex items-center gap-1 outline-none focus-visible:underline"
              aria-label={tr("发现时间当前{{v0}}，点击切换排序方向", {v0: sortPreference.direction === "asc" ? "正序" : "倒序"})}
              onClick={() =>
                setSortPreference((current) => ({
                  field: "time",
                  direction: current.direction === "asc" ? "desc" : "asc",
                }))
              }
            >
              <span>{tr("发现时间")}</span>
              {sortPreference.direction === "asc" ? (
                <ArrowUpIcon className="size-3.5" />
              ) : (
                <ArrowDownIcon className="size-3.5" />
              )}
            </button>
          </div>
          {items.map((f) => (
            <Row onOpen={setSelected} onLocate={onLocate} key={f.id} f={f} contextTaskId={taskId} onStatus={onStatus} />
          ))}
          {items.length === 0 && (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">{tr("本任务及直接关联任务暂无确认发现。")}</p>
          )}
        </SurfaceBody>
      </RecordSurface>
      <Sheet
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) setSelected(null);
        }}
      >
        <SheetContent
          side="right"
          className="task-finding-sheet flex flex-col overflow-auto p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-[1100px]"
        >
          <SheetHeader className="border-b px-5 py-3">
            <SheetTitle>{tr("发现详情")}</SheetTitle>
            <SheetDescription className="sr-only">{tr("查看证据、发现路径与复核结果")}</SheetDescription>
            {selected && (
              <Link
                className="text-xs text-primary"
                href={
                  "/function/findings/detail/?id=" +
                  selected.finding_id +
                  (selected.inherited ? "&context_task=" + taskId : "")
                }
              >
                {tr("在独立页面打开")}</Link>
            )}
          </SheetHeader>
          {selected && (
            <FindingDetail
              key={selected.finding_id}
              id={selected.finding_id!}
              contextTaskId={selected.inherited ? taskId : ""}
              embedded
            />
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
