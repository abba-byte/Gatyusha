"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";


import * as React from "react";
import { createPortal } from "react-dom";
import { useFindingInspector } from "@/components/finding-browser";
import { FindingDetail } from "@/components/finding-detail";
import { SettingsDisclosure } from "@/components/settings-controls";

import Link from "next/link";

import {
  ArrowUpRightIcon,
  ChevronRightIcon,
  FileTextIcon,
  FlaskConicalIcon,
  RotateCcwIcon,
  ShieldAlertIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";

import { CopyButton } from "@/components/copy-button";
import { Markdown } from "@/components/markdown";
import { StatusBadge } from "@/components/status-badge";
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
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { statusMeta } from "@/lib/status";
import type { ActiveFindingRetest, Finding, FindingStatus, Severity } from "@/lib/types";
import { cn } from "@/lib/utils";

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

export const FINDING_STATUSES: FindingStatus[] = [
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

export const UNASSIGNED_TASK = "__unassigned__";

// 行内编辑缓冲:当前展开行的名称/类别/严重等级。
export interface FindingEdit {
  name: string;
  vulnclass: string;
  severity: Severity;
}

export type FindingReport = { status: "loading" | "done" | "error"; text: string };

// Exploration node ids are only unique inside a task. Prefer the persisted
// finding id and otherwise namespace the node id by task so editing one group
// cannot update a similarly-named node in another expanded group.
export function findingRowKey(finding: Finding): string {
  if (finding.finding_id) return `finding:${finding.finding_id}`;
  return `node:${finding.task_id ?? UNASSIGNED_TASK}:${finding.id}`;
}

export function isSameFinding(left: Finding, right: Finding): boolean {
  return findingRowKey(left) === findingRowKey(right);
}

export function fmtTime(ts: string) {
  return new Date(ts).toLocaleString(getUILocale(), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

const COLUMN_COUNT = 9;

interface FindingsTableProps {
  items: Finding[];
  selectedIds: Set<string>;
  onToggleSelected: (id: string, checked: boolean) => void;
  onToggleSelectedPage: (ids: string[], checked: boolean) => void;
  /** 当前展开行的 findingRowKey;null = 全部收起。 */
  expandedKey: string | null;
  onToggleRow: (finding: Finding) => void;
  reports: Record<string, FindingReport>;
  edit: FindingEdit | null;
  onEditChange: React.Dispatch<React.SetStateAction<FindingEdit | null>>;
  saving: boolean;
  onSave: (finding: Finding) => void;
  onStatusChange: (finding: Finding, next: FindingStatus) => void;
  onRetest: (finding: Finding) => void;
  activeRetests: Record<string, ActiveFindingRetest>;
  onDeepen: (finding: Finding) => void;
  onDelete: (finding: Finding) => void;
  onDetailUpdated?: (finding: Finding) => void;
  /** 全选框的无障碍标签,平铺视图与分组视图措辞不同。 */
  selectAllLabel?: string;
}

// FindingsTable 是发现列表的表格主体,平铺视图与按任务分组视图共用同一份行渲染
// (勾选 / 行内展开 / 行内改名与改状态 / 复测 / 深入 / 删除),差异只在外层容器与分页。
export function FindingsTable({
  items,
  selectedIds,
  onToggleSelected,
  onToggleSelectedPage,
  expandedKey,
  onToggleRow,
  reports,
  edit,
  onEditChange,
  saving,
  onSave,
  onStatusChange,
  onRetest,
  activeRetests,
  onDeepen,
  onDelete,
  onDetailUpdated,
  selectAllLabel = "选择当前页全部",
}: FindingsTableProps) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const selectableIds = items.map((finding) => finding.finding_id).filter((id): id is string => Boolean(id));
  const selectedCount = selectableIds.filter((id) => selectedIds.has(id)).length;
  let headerChecked: boolean | "indeterminate" = false;
  if (selectableIds.length > 0 && selectedCount === selectableIds.length) {
    headerChecked = true;
  } else if (selectedCount > 0) {
    headerChecked = "indeterminate";
  }

  const inspector = useFindingInspector();
  const selected = items.find((finding) => findingRowKey(finding) === expandedKey);
  const verification: Record<string, string> = {
    verified: "已验证",
    pending: "待复核",
    running: "复核中",
    needs_evidence: "待补证",
    not_reproduced: "未复现",
    superseded: "证据已更新",
    not_reviewed: "未复核",
  };
  const selectedRetest = selected?.finding_id ? activeRetests[selected.finding_id] : undefined;
  const pane = selected && (
    <div>
      <div className="finding-inspector-toolbar">
        <strong>{tr("发现详情")}</strong>
        {selected.finding_id && (
          <Button asChild size="icon-sm" variant="ghost" aria-label={tr("独立打开发现")}>
            <Link href={"/function/findings/detail/?id=" + selected.finding_id}>
              <ArrowUpRightIcon />
            </Link>
          </Button>
        )}
        <Button size="icon-sm" variant="ghost" aria-label={tr("关闭发现详情")} onClick={() => onToggleRow(selected)}>
          <XIcon />
        </Button>
      </div>
      <div className="px-4 pt-2">
        <div className="flex flex-wrap gap-2 py-2">
          {selectedRetest ? (
            <Button asChild variant="outline" size="sm">
              <Link href={"/chat?c=" + selectedRetest.conversation_id}>{tr("复测中")}</Link>
            </Button>
          ) : (
            selected.finding_id &&
            !selected.inherited && (
              <Button variant="outline" size="sm" onClick={() => onRetest(selected)}>
                {tr("复测")}</Button>
            )
          )}
          {selected.finding_id && selected.task_id && (
            <Button variant="outline" size="sm" onClick={() => onDeepen(selected)}>
              {tr("深入验证")}</Button>
          )}
          {selected.finding_id && !selected.inherited && (
            <AlertDialog>
              <AlertDialogTrigger asChild>
                <Button variant="ghost" size="sm" className="text-muted-foreground">
                  {tr("删除")}</Button>
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>{tr("删除该发现？")}</AlertDialogTitle>
                  <AlertDialogDescription>{tr("删除发现及其关联记录，此操作不可撤销。")}</AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>{tr("取消")}</AlertDialogCancel>
                  <AlertDialogAction onClick={() => onDelete(selected)}>{tr("确认删除")}</AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          )}
        </div>
        {selected.finding_id && edit && !selected.inherited && (
          <SettingsDisclosure title={tr("编辑发现信息")}>
            <div className="finding-inline-edit">
              <label htmlFor={"finding-name-" + selected.finding_id} className="grid gap-1 text-xs">
                {tr("发现名称")}<Input
                  id={"finding-name-" + selected.finding_id}
                  value={edit.name}
                  onChange={(event) =>
                    onEditChange((current) => (current ? { ...current, name: event.target.value } : current))
                  }
                />
              </label>
              <label htmlFor={"finding-type-" + selected.finding_id} className="grid gap-1 text-xs">
                {tr("漏洞类型")}<Input
                  id={"finding-type-" + selected.finding_id}
                  value={edit.vulnclass}
                  onChange={(event) =>
                    onEditChange((current) => (current ? { ...current, vulnclass: event.target.value } : current))
                  }
                />
              </label>
              <div className="flex gap-2">
                <Select
                  value={edit.severity}
                  onValueChange={(value) =>
                    onEditChange((current) => (current ? { ...current, severity: value as Severity } : current))
                  }
                >
                  <SelectTrigger aria-label={tr("编辑发现风险等级")}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {SEVERITIES.map((value) => (
                      <SelectItem key={value} value={value}>
                        {statusMeta("severity", value).label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button size="sm" disabled={saving} onClick={() => onSave(selected)}>
                  {saving ? tr("保存中…") : tr("保存更改")}
                </Button>
              </div>
            </div>
          </SettingsDisclosure>
        )}
      </div>
      {selected.finding_id ? (
        <FindingDetail
          key={selected.finding_id}
          id={selected.finding_id}
          embedded
          refreshKey={[selected.name, selected.vulnclass, selected.severity, selected.status].join("|")}
          onUpdated={onDetailUpdated}
        />
      ) : (
        <div className="p-4">
          <p>{selected.summary}</p>
          <Markdown text={reports[findingRowKey(selected)]?.text || selected.evidence || ""} />
        </div>
      )}
    </div>
  );
  return (
    <>
      <Table className="findings-table">
        <TableHeader>
          <TableRow>
            <TableHead className="w-10">
              <Checkbox
                checked={headerChecked}
                onCheckedChange={(checked) => onToggleSelectedPage(selectableIds, checked === true)}
                aria-label={selectAllLabel}
              />
            </TableHead>
            <TableHead>{tr("发现")}</TableHead>
            <TableHead className="w-24" data-dense-hide>
              {tr("复核")}</TableHead>
            <TableHead className="w-28" data-dense-hide>
              {tr("处置")}</TableHead>
            <TableHead className="w-28" data-dense-hide data-mobile-hide>
              {tr("发现时间")}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {items.map((f) => {
            const key = findingRowKey(f),
              open = expandedKey === key;
            const verify = verification[f.verification_status ?? "not_reviewed"] ?? tr("未复核");
            const object = f.assets?.map((asset) => asset.label).join(" · ") || f.task_description || tr("未关联资产");
            return (
              <TableRow key={key} className={open ? "finding-row-selected" : ""}>
                <TableCell>
                  {f.finding_id && (
                    <Checkbox
                      checked={selectedIds.has(f.finding_id)}
                      onCheckedChange={(value) => onToggleSelected(f.finding_id!, value === true)}
                      aria-label={tr("选择该漏洞")}
                    />
                  )}
                </TableCell>
                <TableCell>
                  <div className="finding-name-line">
                    <StatusBadge domain="severity" value={f.severity} dot />
                    <div className="min-w-0 flex-1">
                      <button type="button" className="finding-name" onClick={() => onToggleRow(f)} aria-pressed={open}>
                        {f.name || f.vulnclass || tr("未命名发现")}
                      </button>
                      <span className="finding-object" title={object}>
                        {object}
                      </span>
                      <div className="finding-compact-state">
                        <span>{verify}</span>
                        <span>{statusMeta("finding", f.status).label}</span>
                      </div>
                    </div>
                  </div>
                </TableCell>
                <TableCell data-dense-hide>
                  <span
                    className={
                      "text-xs " + (f.verification_status === "verified" ? "text-emerald-600" : "text-muted-foreground")
                    }
                  >
                    {verify}
                  </span>
                </TableCell>
                <TableCell data-dense-hide>
                  {f.finding_id && !f.inherited ? (
                    <Select value={f.status} onValueChange={(value) => onStatusChange(f, value as FindingStatus)}>
                      <SelectTrigger size="sm" className="h-7 border-none px-1 shadow-none" aria-label={tr("发现处置状态")}>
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
                </TableCell>
                <TableCell data-dense-hide data-mobile-hide className="text-xs text-muted-foreground">
                  {fmtTime(f.ts)}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
      {pane && (inspector ? createPortal(pane, inspector) : pane)}
    </>
  );
}
