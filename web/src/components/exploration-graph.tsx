"use client";
import { tr, getUILocale } from "@/lib/i18n/core";
import {api} from '@/lib/api';
import { useUILanguage } from "@/lib/i18n/provider";
import { useTaskSectionActive } from "./team-workspace/task-section";
import { useTaskViewport } from "./team-workspace/use-task-viewport";

"use no memo";

import * as React from "react";
import {ExplorationScore} from "./exploration-score";

import {
  Background,
  BackgroundVariant,
  Handle,
  MarkerType,
  MiniMap,
  type NodeProps,
  Position,
  ReactFlow,
  ReactFlowProvider,
  type Edge as RFEdge,
  type Node as RFNode,
  useEdgesState,
  useNodesState,
  useReactFlow,
  useViewport,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./exploration-graph.css";

import {
  Activity,
  Navigation,
  Play,
  ChevronDown,
  ChevronRight,
  Crosshair,
  GitBranch,
  Minus,
  PanelLeft,
  Plus,
  Maximize2,
  Search,
  X,
} from "lucide-react";

import { StatusBadge } from "@/components/status-badge";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { PathEdge } from "@/components/path-edge";
import {
  graphDelta,
  placeGraphNodes,
  relatedGraphNodes,
  type GraphPoint,
  type GraphSize,
} from "@/lib/exploration-runtime";
import { explorationAppearance } from "@/lib/exploration-appearance";
import { collapseBranches, projectFindingPaths, runningNeighborhood } from "@/lib/exploration-view";
import type { Edge, ExploreKind, TaskNode } from "@/lib/types";
import { cn } from "@/lib/utils";

export const relLabel: Record<string, string> = {
  spawns: "派生",
  derived_from: "意图链",
  yields: "产出",
  proves: "证明",
};

export const relColor: Record<string, string> = {
  spawns: "#94a3b8",
  derived_from: "#94a3b8",
  yields: "#94a3b8",
  proves: "#64748b",
};

const typeMeta = Object.fromEntries(
  Object.entries(explorationAppearance).map(([key, value]) => [
    key,
    { ...value, iconBg: "bg-slate-100", chip: "bg-slate-100 text-slate-600" },
  ]),
) as { [K in ExploreKind]: (typeof explorationAppearance)[K] & { iconBg: string; chip: string } };

// The task root is an origin fact (kind='fact', state='origin'); render it as "起点".
function viewKind(n: TaskNode): ExploreKind {
  return n.type === "fact" && n.state === "origin" ? "begin" : n.type;
}

const summaryFields: Record<ExploreKind, string[]> = {
  task: ["summary", "description", "goal", "name"],
  begin: ["summary", "description", "goal"],
  goal: ["text", "summary", "description", "name"],
  hint: ["text", "hint", "summary", "message"],
  intent: ["summary", "description", "goal", "name"],
  fact: ["summary", "description", "content", "text"],
  finding: ["name", "summary", "title"],
  digest: ["summary", "body", "text"],
};

function nodePayload(node: TaskNode): Record<string, unknown> | null {
  try {
    const value = JSON.parse(node.payload ?? "");
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
function nodeSummary(node: TaskNode): string {
  const object = nodePayload(node);
  if (object) {
    for (const field of summaryFields[viewKind(node)] ?? []) {
      if (typeof object[field] === "string" && (object[field] as string).trim()) return object[field] as string;
    }
    return tr("{{v0}} · {{v1}} 项信息", {v0: typeMeta[viewKind(node)]?.label ?? "节点", v1: Object.keys(object).length});
  }
  const raw = (node.payload ?? "").trim();
  // Arrays or broken/truncated JSON belong in raw details, not node titles.
  return /^[{[]/.test(raw) ? (typeMeta[viewKind(node)]?.label ?? tr("节点信息")) : raw;
}
function nodeFields(node: TaskNode): Array<{ label: string; value: string }> {
  const object = nodePayload(node);
  if (!object) return node.origin ? [{ label: tr("来源"), value: node.origin }] : [];
  const fields: Array<{ label: string; value: string }> = [];
  const pick = (label: string, keys: string[]) => {
    for (const key of keys) {
      const value = object[key];
      if ((typeof value === "string" && value.trim()) || typeof value === "number") {
        fields.push({ label, value: String(value) });
        return;
      }
    }
  };
  pick("目标", ["url", "target", "domain", "ip", "endpoint", "path"]);
  pick("执行者", ["worker", "owner", "agent"]);
  pick("结论", ["conclusion", "result", "reason"]);
  if (Array.isArray(object.asset_ids) && object.asset_ids.length)
    fields.push({ label: tr("关联资产"), value: `${object.asset_ids.length} 项` });
  if (Array.isArray(object.steps) && object.steps.length)
    fields.push({ label: tr("步骤"), value: `${object.steps.length} 项` });
  if (!fields.length && node.origin) fields.push({ label: tr("来源"), value: node.origin });
  return fields;
}

// digestMemberIds reads the fact/intent ids a digest folds from its payload
// (member_ids.{facts,intents}); ids are numbers in JSON, node ids are strings.
function digestMemberIds(n: TaskNode): string[] {
  if (n.type !== "digest" || !n.payload) return [];
  try {
    const p = JSON.parse(n.payload) as {
      member_ids?: { facts?: Array<string | number>; intents?: Array<string | number> };
    };
    return [...(p.member_ids?.facts ?? []), ...(p.member_ids?.intents ?? [])].map(String);
  } catch {
    return [];
  }
}

// collapseDigestGraph contracts each active digest's covered members into the
// digest super-node: the members are dropped from the rendered set and every
// edge touching a member is rewired onto its digest (member→member internal
// edges collapse to a self-loop and are dropped; the resulting edges are
// deduped by src+rel+dst). covers edges are structural and never drawn.
// Superseded digests (no covers edges) are dropped entirely. A graph with no
// active digest passes through unchanged. The full node list is kept by the
// caller so the detail drawer can still resolve a folded member by id.
function collapseDigestGraph(nodes: TaskNode[], edges: Edge[]): { viewNodes: TaskNode[]; viewEdges: Edge[] } {
  const activeDigests = new Set(nodes.filter((n) => n.type === "digest" && n.state === "active").map((n) => n.id));
  const memberToDigest = new Map<string, string>();
  for (const e of edges) {
    if (e.rel === "covers" && activeDigests.has(e.src)) memberToDigest.set(e.dst, e.src);
  }
  const viewNodes = nodes.filter((n) => (n.type === "digest" ? n.state === "active" : !memberToDigest.has(n.id)));
  const remap = (id: string) => memberToDigest.get(id) ?? id;
  const seen = new Set<string>();
  const rewired: Edge[] = [];
  // src+dst of every rewired yields edge, so the inverse derived_from can be dropped.
  const produced = new Set<string>();
  for (const e of edges) {
    if (e.rel === "covers") continue;
    const src = remap(e.src);
    const dst = remap(e.dst);
    if (src === dst) continue;
    const key = `${src}\u0000${e.rel}\u0000${dst}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (e.rel === "yields") produced.add(`${src} ${dst}`);
    rewired.push(src === e.src && dst === e.dst ? e : { ...e, src, dst });
  }
  // yields(A→B) and derived_from(B→A) are inverse relations: a finding is
  // yielded by one intent but derived_from other intents, so the raw graph has
  // no 2-cycle. Folding those distinct intents into one digest collapses both
  // onto the digest↔member pair, leaving a redundant reverse edge the layered
  // layout draws as an overlapping back-edge. Drop each derived_from whose
  // reverse yields exists, keeping the production direction (→member).
  const viewEdges = rewired.filter((e) => !(e.rel === "derived_from" && produced.has(`${e.dst} ${e.src}`)));
  return projectFindingPaths(nodes, edges, viewNodes, viewEdges);
}

const COL_W = 430;
const ROW_H = 238;

type ExploreNodeData = {
  showScores:boolean;
  node: TaskNode;
  pulse?: "new" | "updated";
  size: GraphSize;
  collapsed: boolean;
  hiddenCount: number;
  hasChildren: boolean;
  onToggle: (id: string) => void;
};
type ExploreRFNode = RFNode<ExploreNodeData, "explore">;

function pushMap(m: Map<string, string[]>, k: string, v: string) {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

// computeLayout auto-layers nodes by longest path along edges (cycle-safe DFS
// break + barycenter ordering), so origin → … → finding reads left-to-right.
function computeLayout(nodes: TaskNode[], edges: Edge[]): Map<string, { x: number; y: number }> {
  const order = nodes.map((n) => n.id);
  const idset = new Set(order);
  const valid = edges.filter((e) => idset.has(e.src) && idset.has(e.dst));
  const key = (s: string, d: string) => `${s}->${d}`;

  const out = new Map<string, string[]>();
  for (const e of valid) pushMap(out, e.src, e.dst);

  const seen = new Map<string, 0 | 1 | 2>();
  const back = new Set<string>();
  for (const root of order) {
    if ((seen.get(root) ?? 0) !== 0) continue;
    const stack: Array<{ u: string; i: number }> = [{ u: root, i: 0 }];
    seen.set(root, 1);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const nbrs = out.get(top.u) ?? [];
      if (top.i >= nbrs.length) {
        seen.set(top.u, 2);
        stack.pop();
        continue;
      }
      const v = nbrs[top.i++];
      const s = seen.get(v) ?? 0;
      if (s === 1) back.add(key(top.u, v));
      else if (s === 0) {
        seen.set(v, 1);
        stack.push({ u: v, i: 0 });
      }
    }
  }

  const dagSucc = new Map<string, string[]>();
  const indeg = new Map<string, number>(order.map((id) => [id, 0]));
  for (const e of valid) {
    if (back.has(key(e.src, e.dst))) continue;
    pushMap(dagSucc, e.src, e.dst);
    indeg.set(e.dst, (indeg.get(e.dst) ?? 0) + 1);
  }
  const layer = new Map<string, number>(order.map((id) => [id, 0]));
  const queue = order.filter((id) => (indeg.get(id) ?? 0) === 0);
  for (let qi = 0; qi < queue.length; qi++) {
    const u = queue[qi];
    for (const v of dagSucc.get(u) ?? []) {
      layer.set(v, Math.max(layer.get(v) ?? 0, (layer.get(u) ?? 0) + 1));
      const d = (indeg.get(v) ?? 0) - 1;
      indeg.set(v, d);
      if (d === 0) queue.push(v);
    }
  }

  const maxLayer = Math.max(0, ...layer.values());
  const columns: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of order) columns[layer.get(id) ?? 0].push(id);

  const colIndexOf = new Map<string, number>();
  columns.forEach((ids, c) => {
    ids.forEach((id) => {
      colIndexOf.set(id, c);
    });
  });
  const neighbors = new Map<string, string[]>();
  for (const e of valid) {
    const cs = colIndexOf.get(e.src);
    const cd = colIndexOf.get(e.dst);
    if (cs === undefined || cd === undefined || Math.abs(cs - cd) !== 1) continue;
    pushMap(neighbors, e.src, e.dst);
    pushMap(neighbors, e.dst, e.src);
  }
  const sweep = (dir: 1 | -1) => {
    const start = dir === 1 ? 1 : columns.length - 2;
    const end = dir === 1 ? columns.length : -1;
    for (let c = start; c !== end; c += dir) {
      const ref = c - dir;
      const refIndex = new Map(columns[ref].map((id, i) => [id, i]));
      const scored = columns[c].map((id, i) => {
        const ns = (neighbors.get(id) ?? [])
          .map((nid) => refIndex.get(nid))
          .filter((v): v is number => v !== undefined);
        const bary = ns.length ? ns.reduce((a, b) => a + b, 0) / ns.length : i;
        return { id, bary, i };
      });
      scored.sort((a, b) => a.bary - b.bary || a.i - b.i);
      columns[c] = scored.map((s) => s.id);
    }
  };
  for (let iter = 0; iter < 4; iter++) {
    sweep(1);
    sweep(-1);
  }

  const maxCount = Math.max(1, ...columns.map((c) => c.length));
  const midline = ((maxCount - 1) * ROW_H) / 2;
  const pos = new Map<string, { x: number; y: number }>();
  columns.forEach((ids, c) => {
    const startY = midline - ((ids.length - 1) * ROW_H) / 2;
    ids.forEach((id, i) => {
      pos.set(id, { x: c * COL_W, y: startY + i * ROW_H });
    });
  });
  return pos;
}

function nodeSize(node: TaskNode): GraphSize {
  const kind = viewKind(node),
    width =
      kind === "begin"
        ? 238
        : kind === "finding"
          ? 310
          : kind === "fact"
            ? 246
            : kind === "hint"
              ? 260
              : kind === "intent"
                ? 278
                : 288;
  if (kind === "intent" || kind === "fact") return { width, height: 100 };
  return { width, height: 120 + nodeFields(node).slice(0, 3).length * 18 + (nodeSummary(node).length > 22 ? 20 : 0) };
}
type RuntimeEvent = { key: string; nodeId: string; label: string; at: number };
const runtimeState: Record<string, string> = {
  running: "开始执行",
  done: "执行完成",
  failed: "执行失败",
  blocked: "等待条件",
  paused: "已暂停",
  stopped: "已停止",
  met: "目标已达成",
  open: "等待执行",
};

// A neutral, structured card: payload stays in the secondary detail drawer.
function ExploreNode({ data, selected }: NodeProps<ExploreRFNode>) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const node = data.node,
    kind = viewKind(node),
    meta = typeMeta[kind] ?? typeMeta.intent,
    Icon = meta.icon;
  const live = !node.inherited && node.type === "intent" && node.state === "running";
  const compact = kind === "intent" || kind === "fact";
  const fields = compact ? [] : nodeFields(node).slice(0, 3);
  return (
    <div
      className={cn(
        "path-node",
        compact && "path-node-compact",
        selected && "path-node-selected",
        data.pulse === "new" && "path-node-entering",
        data.pulse === "updated" && "path-node-updated",
        live && "path-node-live",
        kind === "finding" && "path-node-finding",
      )}
      style={
        {
          "--path-accent": kind === "finding" ? "var(--path-risk)" : meta.hex,
          width: data.size.width,
          minHeight: data.size.height,
        } as React.CSSProperties
      }
      onPointerMove={(event) => {
        if (event.pointerType !== "mouse" || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const element = event.currentTarget;
        const bounds = element.getBoundingClientRect();
        element.style.setProperty("--glass-x", ((event.clientX - bounds.left) / bounds.width * 100) + "%");
        element.style.setProperty("--glass-y", ((event.clientY - bounds.top) / bounds.height * 100) + "%");
      }}
      onPointerLeave={(event) => {
        event.currentTarget.style.removeProperty("--glass-x");
        event.currentTarget.style.removeProperty("--glass-y");
      }}
      data-path-node-id={node.id}
      data-kind={kind}
      data-state={node.state}
      data-finding-path={node.finding_path || undefined}
    >
      <Handle type="target" position={Position.Left} className="!size-1.5 !border-slate-300 !bg-white" />
      <div className="path-node-meta">
        <Icon className="size-3.5" style={{ color: meta.hex }} />
        <span>{meta.label}</span>
        {data.pulse && <span className="path-node-update-label">{data.pulse === "new" ? tr("新增") : tr("更新")}</span>}
        <span className="ms-auto font-mono">#{node.id}</span>
        {data.showScores&&node.exploration_value&&<span className="path-value-badge" title={tr("探索投入价值，点击节点查看依据")}>{tr("探索价值")}{" "}{node.exploration_value.score}{node.exploration_value.delta!==0&&<small>{node.exploration_value.delta>0?" ↑":" ↓"}{Math.abs(node.exploration_value.delta)}</small>}</span>}
      </div>
      <div className="path-node-title" title={nodeSummary(node)}>
        {nodeSummary(node)}
      </div>
      {fields.length > 0 && (
        <dl className="path-node-fields">
          {fields.map((field) => (
            <div key={field.label}>
              <dt>{field.label}</dt>
              <dd title={field.value}>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="path-node-footer">
        {data.hasChildren && (
          <button
            type="button"
            className="path-branch-toggle nodrag nopan"
            aria-expanded={!data.collapsed}
            aria-label={tr("{{v0}}节点 {{v1}} 的分支", {v0: data.collapsed ? "展开" : "折叠", v1: node.id})}
            onClick={(event) => {
              event.stopPropagation();
              data.onToggle(node.id);
            }}
          >
            {data.collapsed ? <ChevronRight className="size-3" /> : <ChevronDown className="size-3" />}
            {data.collapsed ? tr("{{v0}} 项已折叠", {v0: data.hiddenCount}) : tr("分支")}
          </button>
        )}
        {node.inherited && node.source_task_id ? (
          <span>{tr("来源任务 #")}{node.source_task_id} {" "}{tr("· 只读")}</span>
        ) : node.type === "goal" || node.type === "intent" ? (
          <StatusBadge
            domain={node.type === "goal" ? "goal" : "intent"}
            value={node.state}
            dot
            className="path-node-status px-1.5 py-0 text-[10px]"
          />
        ) : compact ? null : (
          <span>{meta.label}</span>
        )}
        {!compact && node.priority > 0 && (node.type === "goal" || node.type === "intent") && <span>{tr("优先级")}{" "}{node.priority}</span>}
      </div>
      <Handle type="source" position={Position.Right} className="!size-1.5 !border-slate-300 !bg-white" />
    </div>
  );
}

const nodeTypes = { explore: React.memo(ExploreNode) };
const edgeTypes = { path: PathEdge };

function DetailRow({ label, children }: { label: string; children: React.ReactNode }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <div className="flex items-start gap-3 py-1.5 text-sm">
      <span className="w-14 shrink-0 text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1 break-words text-foreground">{children}</span>
    </div>
  );
}

function NodeInspector({
  node:preview,
  taskId,
  nodesById,
  onSelect,
  onClose,
  docked,
  upstream,
}: {
  node: TaskNode | null;
  taskId?:string;
  nodesById: Map<string, TaskNode>;
  onSelect: (n: TaskNode) => void;
  onClose: () => void;
  docked: boolean;
  upstream: TaskNode[];
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [copied, setCopied] = React.useState(false);
  const [full, setFull] = React.useState<{ key: string; node: TaskNode } | null>(null);
  const [detailError, setDetailError] = React.useState(""), [attempt, setAttempt] = React.useState(0);
  const detailKey = `${taskId ?? ""}:${preview?.id}:${preview?.exploration_value?.revision ?? ""}:${preview?.state}`;
  React.useEffect(() => {
    setDetailError("");
    if (!preview?.payload_summary || !taskId) return;
    let alive = true;
    void api.explorationNode(taskId, preview.id)
      .then((result) => { if (alive) setFull({ key: detailKey, node: result.node }); })
      .catch((error) => { if (alive) setDetailError(error.message); });
    return () => { alive = false; };
  }, [detailKey, taskId, attempt, preview?.payload_summary]);
  const node = full?.key === detailKey ? full.node : preview;
  const incomplete = !!node?.payload_summary;
  const meta = node ? (typeMeta[viewKind(node)] ?? typeMeta.intent) : null;
  const Icon = meta?.icon;
  const raw = node ? JSON.stringify(node, null, 2) : "";
  const memberIds = node ? digestMemberIds(node) : [];
  const members = memberIds.map((id) => nodesById.get(id)).filter((m): m is TaskNode => !!m);

  const Title = docked ? "h2" : SheetTitle;
  const copy = () => {
    void navigator.clipboard?.writeText(raw).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    });
  };

  if (!node || !meta || !Icon) return null;
  const content = (
    <>
      <SheetHeader className="path-inspector-header border-b p-4">
        <div className="flex items-center gap-2.5 pe-8">
          <span
            className={cn("flex size-8 shrink-0 items-center justify-center rounded-lg shadow-sm", meta.iconBg)}
          >
            <Icon className="size-4" style={{ color: meta.hex }} />
          </span>
          <div className="min-w-0">
            <Title className="font-medium leading-tight">{meta.label}</Title>
            <span className="font-mono text-muted-foreground text-xs">{node.id}</span>
          </div>
          {node.inherited && node.source_task_id && (
            <Badge variant="outline" className="ms-auto shrink-0">
              {tr("来源任务 #")}{node.source_task_id} {tr("· 只读")}</Badge>
          )}
        </div>
        {docked && (
          <Button variant="ghost" size="icon-sm" className="absolute right-3 top-3" aria-label={tr("关闭节点详情")} onClick={onClose}>
            <X />
          </Button>
        )}
      </SheetHeader>

      <ScrollArea className="path-inspector-scroll min-h-0 flex-1">
        <div className="flex w-full min-w-0 flex-col gap-4 p-4">
          {incomplete&&<p role={detailError?'alert':'status'} className="text-xs text-muted-foreground">{detailError?<><span>{tr('完整节点加载失败')}</span><button type="button" className="ms-2 text-primary" onClick={()=>setAttempt(value=>value+1)}>{tr('重试')}</button></>:tr('正在加载完整节点…')}</p>}
          <section>
            <h4 className="mb-1 font-medium text-muted-foreground text-xs">{tr("属性")}</h4>
            <DetailRow label={tr("类型")}>{meta.label}</DetailRow>
            <DetailRow label={tr("状态")}>
              {node.type === "goal" || node.type === "intent" ? (
                <StatusBadge
                  domain={node.type === "goal" ? "goal" : "intent"}
                  value={node.state}
                  dot
                  className="px-1.5 py-0 text-[10px]"
                />
              ) : (
                <span className="font-mono text-xs">{node.state}</span>
              )}
            </DetailRow>
            <DetailRow label={tr("优先级")}>
              <span className="tabular-nums">{node.priority}</span>
            </DetailRow>
            <DetailRow label={tr("来源")}>
              <span className="font-mono text-xs">{node.origin}</span>
            </DetailRow>
            {node.inherited && node.source_task_id && (
              <DetailRow label={tr("来源任务")}>
                <span className="font-mono text-xs">#{node.source_task_id}{tr("（继承，只读）")}</span>
              </DetailRow>
            )}
            <DetailRow label={tr("时间")}>{new Date(node.ts).toLocaleString(getUILocale())}</DetailRow>
          </section>

          {!incomplete&&<ExplorationScore node={node}/>}
          <section className="border-t pt-3">
            <h4 className="mb-2 font-medium text-muted-foreground text-xs">{tr("内容摘要")}</h4>
            <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{nodeSummary(node)}</p>
            {nodeFields(node).map((field) => (
              <DetailRow key={field.label} label={field.label}>
                {field.value}
              </DetailRow>
            ))}
          </section>
          {upstream.length > 0 && (
             <section className="path-inspector-links border-t pt-3">
               <h4 className="mb-2 font-medium text-muted-foreground text-xs">{tr("直接上游")}</h4>
               {upstream.map((parent) => (
                 <button key={parent.id} type="button" onClick={() => onSelect(parent)}>
                   <span>{typeMeta[viewKind(parent)]?.label} · #{parent.id}</span>
                   <strong>{nodeSummary(parent) || parent.id}</strong>
                   <ChevronRight className="size-3.5" />
                 </button>
               ))}
             </section>
           )}
           {node.type === "digest" && (
            <>
              {nodeSummary(node) && (
                <section className="border-t pt-3">
                  <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">{tr("压缩结论")}</h4>
                  <p className="whitespace-pre-wrap break-words text-foreground text-sm leading-relaxed">
                    {nodeSummary(node)}
                  </p>
                </section>
              )}
              <section className="border-t pt-3">
                <h4 className="mb-1.5 font-medium text-muted-foreground text-xs">{tr("压缩的节点（{{v0}}）", {v0: memberIds.length})}</h4>
                <div className="flex flex-col gap-1.5">
                  {members.map((m) => {
                    const mMeta = typeMeta[viewKind(m)] ?? typeMeta.intent;
                    const MIcon = mMeta.icon;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => onSelect(m)}
                        className="flex items-start gap-2 rounded-md border p-2 text-start transition-colors hover:bg-accent"
                      >
                        <span
                          className={cn(
                            "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded",
                            mMeta.iconBg,
                          )}
                        >
                          <MIcon className="size-3" style={{ color: mMeta.hex }} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="line-clamp-2 text-foreground text-xs leading-snug">
                            {nodeSummary(m) || mMeta.label}
                          </span>
                          <span className="block font-mono text-[10px] text-muted-foreground">
                            {mMeta.label} · #{m.id}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                  {members.length < memberIds.length && (
                    <span className="text-[10px] text-muted-foreground">{tr("另有 {{v0}} 个成员节点未随当前图加载", {v0: memberIds.length - members.length})}</span>
                  )}
                </div>
              </section>
            </>
          )}

          <details className="border-t pt-3">
            <summary className="cursor-pointer font-medium text-muted-foreground text-xs">{tr("原始数据")}</summary>
            <div className="mt-2 mb-1.5 flex items-center justify-between">
              <h4 className="font-medium text-muted-foreground text-xs">{tr("原始数据")}</h4>
              <button
                type="button"
                onClick={copy}
                disabled={incomplete}
                className="text-muted-foreground text-xs transition-colors hover:text-foreground"
              >
                {copied ? tr("已复制") : tr("复制")}
              </button>
            </div>
            <pre className="max-w-full overflow-hidden whitespace-pre-wrap break-all rounded-md border bg-muted/50 p-3 font-mono text-foreground text-xs leading-relaxed">
              {incomplete?tr('完整内容加载后可查看原始数据'):raw}
            </pre>
          </details>
        </div>
      </ScrollArea>
    </>
  );
  if (docked) return (
    <aside className="path-inspector" aria-label={tr("节点详情")} onKeyDown={(event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    }}>{content}</aside>
  );
  return (
    <Sheet open onOpenChange={(open) => { if (!open) onClose(); }}>
      <SheetContent side="right" aria-describedby={undefined} className="flex w-full flex-col gap-0 p-0 data-[side=right]:sm:max-w-md">
        {content}
      </SheetContent>
    </Sheet>
  );
}

const finiteViewport = (value: { x: number; y: number; zoom: number }) =>
  Number.isFinite(value.x) && Number.isFinite(value.y) && Number.isFinite(value.zoom) && value.zoom > 0;

function CanvasDecorations({ ready, children }: { ready: boolean; children: React.ReactNode }) {
  const viewport = useViewport();
  return ready && finiteViewport(viewport) ? <>{children}</> : null;
}

function PathZoomControls({ onRead, onFit, onManual, ready }: { onRead: () => void; onFit: () => void; onManual: () => void; ready: boolean }) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const { zoom } = useViewport();
  const { zoomIn, zoomOut } = useReactFlow();
  return (
    <div className="path-action-group path-zoom" role="group" aria-label={tr("画布视图")}>
      <Button variant="ghost" size="icon-sm" title={tr("缩小")} aria-label={tr("缩小")} disabled={!ready}
        onClick={() => { onManual(); void zoomOut({ duration: graphMotionDuration() }); }}><Minus /></Button>
      <Button variant="ghost" size="sm" className="path-zoom-value" aria-label={tr("阅读比例")} title={tr("恢复阅读比例")} disabled={!ready} onClick={onRead}>
        {Number.isFinite(zoom) ? Math.round(zoom * 100) + "%" : "—"}
      </Button>
      <Button variant="ghost" size="icon-sm" title={tr("放大")} aria-label={tr("放大")} disabled={!ready}
        onClick={() => { onManual(); void zoomIn({ duration: graphMotionDuration() }); }}><Plus /></Button>
      <Button variant="ghost" size="sm" disabled={!ready} onClick={onFit}><Maximize2 className="size-3.5" />{tr("全图")}</Button>
    </div>
  );
}

// ExplorationGraphInner renders the given nodes/edges as a React Flow canvas.
// Positions are auto-laid-out and preserved across prop updates (so a polling
// caller's graph doesn't jump); click a node to open its detail drawer.
function graphMotionDuration() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 220;
}

function ExplorationGraphInner({
  taskId,
  nodes,
  edges,
  emptyHint = "暂无探索数据",
  fitInitialView = false,
  initialZoom = 1,
  focusRequestKey = 0,
  initialNodeId,
  focusedNodeId,
  onNodeSelect,
}: {
  taskId?:string;
  nodes: TaskNode[];
  edges: Edge[];
  emptyHint?: string;
  fitInitialView?: boolean;
  initialZoom?: number;
  focusRequestKey?: number;
  initialNodeId?: string;
  focusedNodeId?: string;
  onNodeSelect?: (node: TaskNode, sourceIntent?: string) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const sectionActive = useTaskSectionActive();
  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<ExploreRFNode>([]);
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<RFEdge>([]);
  const [selected, setSelected] = React.useState<TaskNode | null>(null);
  const openedByLink = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (!initialNodeId) { openedByLink.current = undefined; return; }
    if (initialNodeId === openedByLink.current) return;
    const node = nodes.find(entry => entry.id === initialNodeId);
    if (node) {
      openedByLink.current = initialNodeId;
      setSelected(node);
      setFocusedID(node.id);
    }
  }, [nodes, initialNodeId]);
  const [motionEnabled, setMotionEnabled] = React.useState(true);
  const [motionAllowed, setMotionAllowed] = React.useState(false);
  const [pageVisible, setPageVisible] = React.useState(true);
  const canvas = useTaskViewport<HTMLDivElement>(sectionActive && pageVisible);
  const [following, setFollowing] = React.useState(false);
  const [showScores,setShowScores]=React.useState(true);
  const [events, setEvents] = React.useState<RuntimeEvent[]>([]);
  const [pulseRevision, setPulseRevision] = React.useState(0);
  const pulses = React.useRef(new Map<string, { kind: "new" | "updated"; until: number }>());
  const snapshot = React.useRef<{ nodes: TaskNode[]; edges: Edge[] } | null>(null);
  const positions = React.useRef(new Map<string, GraphPoint>());
  const lastFollow = React.useRef("");
  const [indexOpen, setIndexOpen] = React.useState(false);
  const [minimapOpen,setMinimapOpen]=React.useState(true);
  const [indexTab, setIndexTab] = React.useState<"nodes" | "changes">("nodes");
  const [docked, setDocked] = React.useState(false);
  const workspace = React.useRef<HTMLDivElement>(null);
  const navigationId = React.useId();
  const glassFilterId = React.useId().replaceAll(":", "") + "-glass";
  React.useLayoutEffect(() => {
    if (!canvas.ready) return;
    const width = workspace.current?.getBoundingClientRect().width ?? 0;
    if (Number.isFinite(width) && width > 0) setDocked(width >= 1000);
  }, [canvas.ready, canvas.width]);
  const [query, setQuery] = React.useState("");
  const [kindFilter, setKindFilter] = React.useState("all");
  const [indexLimit, setIndexLimit] = React.useState(40);
  const [focusedID, setFocusedID] = React.useState("");
  const [collapsedRoots, setCollapsedRoots] = React.useState<Set<string>>(new Set());
  const [focusRunning, setFocusRunning] = React.useState(false);
  const [pendingFocus, setPendingFocus] = React.useState("");
  const [fitRequested, setFitRequested] = React.useState(false);
  const toggleBranch = React.useCallback(
    (id: string) =>
      setCollapsedRoots((previous) => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    [],
  );
  const { setCenter, fitView, getZoom, getViewport, setViewport, viewportInitialized } = useReactFlow<ExploreRFNode>();
  const initialized = React.useRef(false);
  const initializing = React.useRef(false);
  const lastViewport = React.useRef({ x: 0, y: 0, zoom: 1 });
  React.useLayoutEffect(() => {
    if (!canvas.ready || !viewportInitialized) return;
    const viewport = getViewport();
    if (finiteViewport(viewport)) lastViewport.current = viewport;
    else void setViewport(lastViewport.current, { duration: 0 });
  }, [canvas.ready, canvas.width, canvas.height, viewportInitialized, getViewport, setViewport]);
  const focusNode = React.useCallback(
    (node: TaskNode) => {
      setFollowing(false);
      if (!canvas.ready) { setPendingFocus(node.id); return; }
      const visibleID = rfNodes.some((entry) => entry.id === node.id)
        ? node.id
        : edges.find((edge) => edge.rel === "covers" && edge.dst === node.id)?.src;
      const visible = rfNodes.find((entry) => entry.id === visibleID);
      if (visible) {
        setFocusedID(visible.id);
        void setCenter(
          visible.position.x + visible.data.size.width / 2,
          visible.position.y + visible.data.size.height / 2,
          { zoom: 1, duration: graphMotionDuration() },
        );
      } else if (
        nodes.some((entry) => entry.id === node.id) &&
        node.type !== "digest" &&
        !edges.some((edge) => edge.rel === "covers" && edge.dst === node.id)
      ) {
        setCollapsedRoots(new Set());
        setFocusRunning(false);
        setPendingFocus(node.id);
      } else setSelected(node);
    },
    [rfNodes, edges, nodes, setCenter, canvas.ready],
  );
  const linkedFocus = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    if (!canvas.ready || !focusedNodeId || linkedFocus.current === `${focusedNodeId}:${focusRequestKey}` || !rfNodes.length) return;
    const node = nodes.find(entry => entry.id === focusedNodeId);
    if (!node) return;
    linkedFocus.current = `${focusedNodeId}:${focusRequestKey}`;
    focusNode(node);
  }, [focusedNodeId, focusRequestKey, nodes, rfNodes.length, focusNode, canvas.ready]);
  React.useEffect(() => {
    if (!canvas.ready || !viewportInitialized || !rfNodes.length || initialized.current || initializing.current) return;
    const frame = window.requestAnimationFrame(() => {
      const bounds = canvas.ref.current?.getBoundingClientRect();
      if (!bounds || bounds.width <= 0 || bounds.height <= 0) return;
      initializing.current = true;
      let action: Promise<boolean>;
      if (!fitInitialView && rfNodes.length > 2) {
        const node = rfNodes.find((entry) => entry.id === initialNodeId) ?? rfNodes.find((entry) => entry.data.node.state === "running") ?? rfNodes[0];
        const zoom = Number.isFinite(initialZoom) && initialZoom > 0 ? initialZoom : 1;
        const rootOffset = !initialNodeId && zoom < 1 && !rfNodes.some(entry => entry.data.node.state === "running")
          ? (workspace.current?.clientWidth ?? 0) * 0.3 / zoom : 0;
        action = setCenter(node.position.x + node.data.size.width / 2 + rootOffset, node.position.y + node.data.size.height / 2, {
          zoom,
          duration: graphMotionDuration(),
        });
      } else action = fitView({ padding: 0.16, minZoom: 0.1, maxZoom: 0.9, duration: graphMotionDuration() });
      void action.then(success => {
        const viewport = getViewport();
        if (success && finiteViewport(viewport)) { initialized.current = true; lastViewport.current = viewport; }
        else if (!finiteViewport(viewport)) void setViewport(lastViewport.current, { duration: 0 });
      }).catch(error => {
        console.warn("[task-graph] viewport initialization failed", error);
      }).finally(() => { initializing.current = false; });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [viewportInitialized, rfNodes, fitView, setCenter, fitInitialView, initialZoom, initialNodeId, canvas.ready, canvas.ref, getViewport, setViewport]);
  React.useEffect(() => {
    if (!canvas.ready || !pendingFocus) return;
    const target = rfNodes.find((node) => node.id === pendingFocus);
    if (!target) return;
    void setCenter(target.position.x + target.data.size.width / 2, target.position.y + target.data.size.height / 2, {
      zoom: 1,
      duration: graphMotionDuration(),
    });
    setFocusedID(target.id);
    setPendingFocus("");
  }, [pendingFocus, rfNodes, setCenter, canvas.ready]);
  React.useEffect(() => {
    if (!canvas.ready || !fitRequested) return;
    const frame = window.requestAnimationFrame(() => {
      const active = focusRunning ? rfNodes.find((entry) => entry.data.node.state === "running") : undefined;
      if (active)
        void setCenter(
          active.position.x + active.data.size.width / 2,
          active.position.y + active.data.size.height / 2,
          { zoom: 1, duration: graphMotionDuration() },
        );
      else void fitView({ padding: 0.2, maxZoom: 0.9, duration: graphMotionDuration() });
      setFitRequested(false);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [fitRequested, rfNodes, focusRunning, fitView, setCenter, canvas.ready]);
  const indexNodes = React.useMemo(
    () =>
      nodes.filter(
        (node) =>
          (kindFilter === "all" || viewKind(node) === kindFilter) &&
          `${node.id} ${nodeSummary(node)} ${nodeFields(node)
            .map((field) => field.value)
            .join(" ")}`
            .toLowerCase()
            .includes(query.trim().toLowerCase()),
      ),
    [nodes, query, kindFilter, getUILocale()],
  );
  // Full node index (incl. folded members) so the digest drawer can resolve
  // covered members even though they are not rendered on the canvas.
  const nodesById = React.useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes, getUILocale()]);
  // Collapsed view: folded members removed, their edges rewired onto the digest.
  const folded = React.useMemo(() => collapseDigestGraph(nodes, edges), [nodes, edges, getUILocale()]);
  const branches = React.useMemo(
    () => collapseBranches(folded.viewNodes, folded.viewEdges, collapsedRoots),
    [folded, collapsedRoots, getUILocale()],
  );
  const { nodes: viewNodes, edges: viewEdges } = React.useMemo(
    () => (focusRunning ? runningNeighborhood(branches.nodes, branches.edges) : branches),
    [branches, focusRunning, getUILocale()],
  );
  const hasRunning = nodes.some((node) => node.type === "intent" && node.state === "running" && !node.inherited);
  const isEmpty = viewNodes.length === 0;

  React.useEffect(() => {
    const media = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => {
      setMotionAllowed(!media.matches && document.visibilityState === "visible");
      setPageVisible(document.visibilityState === "visible");
    };
    update();
    media.addEventListener("change", update);
    document.addEventListener("visibilitychange", update);
    return () => {
      media.removeEventListener("change", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  React.useEffect(() => {
    const previous = snapshot.current;
    snapshot.current = nodes.length || previous ? { nodes, edges } : null;
    if (!previous) return;
    const delta = graphDelta(previous.nodes, nodes, previous.edges, edges);
    if (!delta.added.length && !delta.changed.length && !delta.removed.length && !delta.relationsChanged) return;
    const now = Date.now(),
      before = new Map(previous.nodes.map((n) => [n.id, n]));
    for (const node of delta.added) pulses.current.set(node.id, { kind: "new", until: now + 2800 });
    for (const node of delta.changed) pulses.current.set(node.id, { kind: "updated", until: now + 2200 });
    const stateChanged = delta.changed.filter((n) => before.get(n.id)?.state !== n.state);
    const main =
      delta.added.find((n) => n.type === "finding") ??
      stateChanged.find((n) => n.type === "intent") ??
      stateChanged[0] ??
      delta.added.find((n) => n.type === "intent") ??
      delta.added[0] ??
      delta.changed[0];
    const prefix = main
      ? delta.added.includes(main)
        ? main.type === "finding"
          ? "新增发现"
          : main.type === "intent"
            ? main.state === "running"
              ? "开始执行"
              : "新增执行步骤"
            : main.type === "fact"
              ? "记录新事实"
              : main.type === "goal"
                ? "新增目标"
                : "新增节点"
        : before.get(main.id)?.state !== main.state
          ? (runtimeState[main.state] ?? "状态已更新")
          : "节点内容更新"
      : "路径关系已更新";
    const total = delta.added.length + delta.changed.length;
    const label = main
      ? prefix + " · " + nodeSummary(main).slice(0, 42) + (total > 1 ? "（另有 " + (total - 1) + " 项变化）" : "")
      : prefix;
    setEvents((old) =>
      [{ key: now + "-" + (main?.id ?? "edges"), nodeId: main?.id ?? "", label, at: now }, ...old].slice(0, 8),
    );
    setPulseRevision((v) => v + 1);
  }, [nodes, edges]);
  React.useEffect(() => {
    if (!sectionActive || !pulses.current.size) return;
    const until = Math.min(...[...pulses.current.values()].map((p) => p.until));
    const timer = window.setTimeout(
      () => {
        for (const [id, p] of pulses.current) if (p.until <= Date.now()) pulses.current.delete(id);
        setPulseRevision((v) => v + 1);
      },
      Math.max(10, until - Date.now() + 10),
    );
    return () => window.clearTimeout(timer);
  }, [pulseRevision, sectionActive]);
  const related = React.useMemo(
    () => relatedGraphNodes(viewNodes, viewEdges, focusedID, nodesById.get(focusedID)?.type === "finding" ? "upstream" : "both"),
    [viewNodes, viewEdges, focusedID, nodesById, getUILocale()],
  );
  const activeIntent = React.useCallback(
    (n: TaskNode) => !n.inherited && n.type === "intent" && (!n.assessment_state || n.assessment_state === "active"),
    [],
  );
  const runningNodes = React.useMemo(
    () => nodes.filter((n) => activeIntent(n) && n.state === "running"),
    [nodes, activeIntent, getUILocale()],
  );
  const activeBlocked = React.useMemo(
    () => nodes.filter((n) => activeIntent(n) && n.state === "blocked"),
    [nodes, activeIntent, getUILocale()],
  );
  const waitingConditions = React.useMemo(
    () => activeBlocked.filter((n) => n.blocked_reason === "worker_conditions_missing").length,
    [activeBlocked],
  );
  const partialCount = activeBlocked.length - waitingConditions;

  React.useEffect(() => {
    setSelected((cur) => (cur ? (nodesById.get(cur.id) ?? cur) : cur));
    const liveTargets = new Set(
      viewNodes.filter((n) => !n.inherited && n.type === "intent" && n.state === "running").map((n) => n.id),
    );
    const layout = computeLayout(viewNodes, viewEdges),
      sizes = new Map(viewNodes.map((n) => [n.id, nodeSize(n)]));
    const known = new Set(nodes.map((n) => n.id));
    for (const id of positions.current.keys()) if (!known.has(id)) positions.current.delete(id);
    setRfNodes((prev) => {
      const priorNodes = new Map(prev.map((n) => [n.id, n]));
      const previous = new Map(prev.map((n) => [n.id, n.position]));
      for (const [id, p] of previous) positions.current.set(id, p);
      const placed = placeGraphNodes(viewNodes, viewEdges, layout, positions.current, previous, sizes);
      for (const [id, p] of placed) positions.current.set(id, p);
      return viewNodes.map((n) => ({
        ...priorNodes.get(n.id),
        id: n.id,
        type: "explore" as const,
        position: placed.get(n.id) ?? { x: 0, y: 0 },
        style: { opacity: related.size && !related.has(n.id) ? (n.finding_path ? 0.66 : 0.34) : 1 },
        data: {
          node: n,
          showScores,
          size: sizes.get(n.id)!,
          pulse: pulses.current.get(n.id)?.kind,
          collapsed: collapsedRoots.has(n.id),
          hiddenCount: branches.counts.get(n.id) ?? 0,
          hasChildren: folded.viewEdges.some((e) => e.src === n.id),
          onToggle: toggleBranch,
        },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
      }));
    });
    let flowing = 0;
    setRfEdges(
      viewEdges.map((e) => {
        const color = e.finding_path
          ? "var(--path-risk)"
          : liveTargets.has(e.dst)
            ? "var(--path-running)"
            : "var(--path-edge)";
        const active = liveTargets.has(e.dst),
          dimmed = related.size > 0 && (!related.has(e.src) || !related.has(e.dst));
        const flow = active && canvas.ready && motionEnabled && motionAllowed && !dimmed && flowing++ < 12;
        return {
          id: `e-${e.src}-${e.rel}-${e.dst}`,
          source: e.src,
          target: e.dst,
          label: (relLabel[e.rel] ?? e.rel)+(showScores&&e.exploration_value?" · "+e.exploration_value.score:""),
          type: "path",
          className: cn(e.finding_path && "path-finding-edge", active && "path-working-edge"),
          data: { flowing: flow },
          style: {
            stroke: color,
            strokeWidth: e.finding_path ? 2.2 : active ? 1.8 : related.size && !dimmed ? 1.65 : 1.15,
            opacity: dimmed ? (e.finding_path ? 0.68 : 0.22) : 1,
            strokeOpacity: e.finding_path || active ? 1 : 0.72,
          },
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 },
        } satisfies RFEdge;
      }),
    );
  }, [
    showScores,
    viewNodes,
    viewEdges,
    nodesById,
    nodes,
    setRfNodes,
    setRfEdges,
    collapsedRoots,
    branches.counts,
    folded.viewEdges,
    toggleBranch,
    related,
    motionEnabled,
    motionAllowed,
    canvas.ready,
    pulseRevision,
  ]);

  React.useEffect(() => {
    if (!canvas.ready || !following || !pageVisible || !viewportInitialized || selected || indexOpen || !runningNodes.length) return;
    const recent = events.find((e) => runningNodes.some((n) => n.id === e.nodeId));
    const target = rfNodes.find((n) => n.id === (recent?.nodeId ?? runningNodes[0].id));
    if (!target) return;
    const key = target.id + ":" + runningNodes.map((n) => n.id).join(",");
    if (lastFollow.current === key) return;
    lastFollow.current = key;
    setFocusedID(target.id);
    void setCenter(target.position.x + target.data.size.width / 2, target.position.y + target.data.size.height / 2, {
      zoom: Math.min(1, Math.max(0.8, getZoom())),
      duration: graphMotionDuration(),
    });
  }, [
    following,
    canvas.ready,
    pageVisible,
    viewportInitialized,
    selected,
    indexOpen,
    runningNodes,
    rfNodes,
    events,
    setCenter,
    getZoom,
  ]);

  const focusedNode = nodesById.get(focusedID);
  const inspectNode = (node: TaskNode) => {
    const sourceIntent = node.type === "intent" ? node.id : edges.find(edge => edge.dst === node.id && edge.rel === "yields" && nodesById.get(edge.src)?.type === "intent")?.src;
    onNodeSelect?.(node, sourceIntent);
    setFollowing(false);
    const visible = viewNodes.some((entry) => entry.id === node.id);
    const digest = edges.find((edge) => edge.rel === "covers" && edge.dst === node.id)?.src;
    setFocusedID(visible ? node.id : digest ?? node.id);
    setSelected(node);
  };
  const upstream = selected
    ? [...new Set(edges.filter((edge) => edge.dst === selected.id && edge.rel !== "covers" && edge.src !== selected.id).map((edge) => edge.src))]
      .map((id) => nodesById.get(id)).filter((node): node is TaskNode => !!node)
    : [];

  return (
    <div ref={workspace} className="path-workspace" data-motion={canvas.ready && motionEnabled && motionAllowed ? "on" : "off"}
      style={{ "--path-refraction": 'url("#' + glassFilterId + '")' } as React.CSSProperties}>
      <svg width="0" height="0" className="path-glass-filters" aria-hidden="true">
        <defs>
          <filter id={glassFilterId} x="-20%" y="-20%" width="140%" height="140%" colorInterpolationFilters="sRGB">
            <feTurbulence type="fractalNoise" baseFrequency="0.008 0.016" numOctaves="2" seed="8" result="refraction" />
            <feDisplacementMap in="SourceGraphic" in2="refraction" scale="18" xChannelSelector="R" yChannelSelector="G" />
          </filter>
        </defs>
      </svg>
      <div className="path-workspace-toolbar">
        <div className="path-title">
          <GitBranch className="size-5" aria-hidden="true" />
          <div><strong>{tr("路径工作台")}</strong><p>{viewNodes.length} {" "}{tr("个节点")}{branches.hiddenCount > 0 ? " · " + branches.hiddenCount + tr(" 项折叠") : ""}</p></div>
        </div>
        <div className="path-toolbar-actions">
          <Button variant={indexOpen ? "secondary" : "outline"} size="sm" aria-expanded={indexOpen} aria-controls={indexOpen ? navigationId : undefined}
            onClick={() => { setFollowing(false); setIndexTab("nodes"); setIndexOpen((open) => !open); }}>
            <PanelLeft className="size-3.5" />{tr("导航")}</Button>
          <Button variant={minimapOpen?"secondary":"ghost"} size="sm" aria-pressed={minimapOpen} onClick={()=>setMinimapOpen(value=>!value)}>{tr("缩略图")}</Button>
          <PathZoomControls ready={canvas.ready} onManual={() => setFollowing(false)}
            onRead={() => {
              const node = rfNodes.find((entry) => entry.id === focusedID) ?? rfNodes[0];
              if (node) focusNode(node.data.node);
            }}
            onFit={() => {
              setFollowing(false);
              void fitView({ padding: 0.2, minZoom: 0.1, maxZoom: 1, duration: graphMotionDuration() });
            }} />
          <Button variant={showScores?"secondary":"ghost"} size="sm" aria-pressed={showScores} onClick={()=>setShowScores(v=>!v)}>{tr("探索价值")}</Button>
          <div className="path-action-group" role="group" aria-label={tr("执行显示")}>
            <Button variant={following ? "secondary" : "ghost"} size="sm" aria-pressed={following}
              disabled={!hasRunning && !following} onClick={() => { lastFollow.current = ""; setFollowing((v) => !v); }}>
              <Navigation className="size-3.5" />{tr("跟随执行")}</Button>
            <Button variant={motionEnabled ? "secondary" : "ghost"} size="sm" aria-pressed={motionEnabled}
              title={motionEnabled ? tr("关闭运行动态，继续接收状态更新") : tr("开启运行动态")} onClick={() => setMotionEnabled((v) => !v)}>
              <Play className="size-3.5" />{tr("运行动态")}</Button>
            <Button variant={focusRunning ? "secondary" : "ghost"} size="sm" disabled={!hasRunning && !focusRunning}
              aria-pressed={focusRunning} onClick={() => {
                setFocusRunning((value) => !value);
                setCollapsedRoots(new Set());
                setFocusedID("");
                setFitRequested(true);
              }}>{tr("执行中")}</Button>
          </div>
          {collapsedRoots.size > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setCollapsedRoots(new Set())}>{tr("展开分支")}</Button>
          )}
        </div>
      </div>
      <div className="path-runtime-strip">
        <span className="path-runtime-state" data-live={runningNodes.length > 0}>
          <Activity className="size-3.5" />
          {runningNodes.length ? runningNodes.length + tr(" 个步骤执行中") : tr("当前无执行中的步骤")}
          {waitingConditions > 0 && " · " + waitingConditions + tr(" 项等待条件")}
          {partialCount > 0 && " · " + partialCount + tr(" 项待续作")}
        </span>
        {viewEdges.some((edge) => edge.finding_path) && <span className="path-finding-legend">{tr("发现路径")}</span>}
        {focusedNode && related.size > 0 && (
          <button type="button" className="path-focus-chip" aria-label={tr("清除路径聚焦")} onClick={() => setFocusedID("")}>
            <Crosshair className="size-3.5" />
            <span>{focusedNode.type === "finding" ? tr("发现来路") : tr("关联路径")} · #{focusedNode.id}</span>
            <X className="size-3" />
          </button>
        )}
        <span className="path-runtime-announcement" role="status" aria-live="polite">{events[0]?.label ?? ""}</span>
        {events.length > 0 && (
          <button type="button" className="path-runtime-link" onClick={() => {
            setFollowing(false); setIndexTab("changes"); setIndexOpen(true);
          }}>{tr("最近变化")}{" "}<ChevronRight className="size-3.5" /></button>
        )}
      </div>
      <div className="path-workspace-body">
        {indexOpen && (
          <aside id={navigationId} className="path-index" aria-label={tr("路径导航")}>
            <div className="path-index-header">
              <strong>{tr("路径导航")}</strong>
              <Button variant="ghost" size="icon-sm" aria-label={tr("关闭路径导航")} onClick={() => setIndexOpen(false)}><X /></Button>
            </div>
            <div className="path-index-scroll">
              <div className="path-index-switch" role="group" aria-label={tr("导航内容")}>
                <button type="button" aria-pressed={indexTab === "nodes"} onClick={() => setIndexTab("nodes")}>{tr("节点")}</button>
                <button type="button" aria-pressed={indexTab === "changes"} onClick={() => setIndexTab("changes")}>{tr("最近变化")}</button>
              </div>
              {indexTab === "changes" ? (
                <div className="path-history-list">
                  {events.length ? events.map((event) => (
                    <button key={event.key} type="button" disabled={!nodesById.has(event.nodeId)}
                      onClick={() => { const node = nodesById.get(event.nodeId); if (node) focusNode(node); }}>
                      <time>{new Date(event.at).toLocaleTimeString(getUILocale(), { hour12: false })}</time>
                      <span>{event.label}</span>
                    </button>
                  )) : <p className="p-3 text-muted-foreground text-xs">{tr("暂无变化")}</p>}
                </div>
              ) : <>
              <div className="path-index-filters">
                <div className="relative">
                  <Search className="absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
                  <Input
                    aria-label={tr("搜索执行节点")}
                    className="h-8 ps-8 text-xs"
                    placeholder={tr("名称、目标或节点编号")}
                    value={query}
                    onChange={(event) => {
                      setQuery(event.target.value);
                      setIndexLimit(40);
                    }}
                  />
                </div>
                <select
                  aria-label={tr("筛选执行节点类型")}
                  value={kindFilter}
                  onChange={(event) => {
                    setKindFilter(event.target.value);
                    setIndexLimit(40);
                  }}
                >
                  <option value="all">{tr("全部类型")}</option>
                  {Object.entries(typeMeta)
                    .filter(([key]) => key !== "task")
                    .map(([key, meta]) => (
                      <option key={key} value={key}>
                        {meta.label}
                      </option>
                    ))}
                </select>
              </div>
              <div className="path-index-list">
                {indexNodes.slice(0, indexLimit).map((node) => {
                  const meta = typeMeta[viewKind(node)] ?? typeMeta.intent,
                    Icon = meta.icon;
                  return (
                    <div key={node.id} className="path-index-item" data-active={focusedID === node.id}>
                      <button
                        type="button"
                        aria-label={tr("定位 {{v0}}", {v0: nodeSummary(node) || node.id})}
                        onClick={() => focusNode(node)}
                      >
                        <span>
                          <Icon className="size-3.5" style={{ color: meta.hex }} />
                          {meta.label}
                          <code>#{node.id}</code>
                        </span>
                        <strong>{nodeSummary(node) || meta.label}</strong>
                      </button>
                      <button
                        type="button"
                        className="path-index-detail"
                        aria-label={tr("查看节点 {{v0}} 详情", {v0: node.id})}
                        onClick={() => inspectNode(node)}
                      >
                        {tr("详情")}</button>
                    </div>
                  );
                })}
                {!indexNodes.length && <p className="p-3 text-muted-foreground text-xs">{tr("没有匹配的节点")}</p>}
                {indexNodes.length > indexLimit && (
                  <Button variant="ghost" size="sm" onClick={() => setIndexLimit((value) => value + 40)}>
                    {tr("显示更多节点")}</Button>
                )}
              </div>
                <p className="path-index-footer">{tr("{{v0}} 项", {v0: indexNodes.length})}</p>
              </>}
              <details className="path-index-legend">
                <summary>{tr("节点图例")}</summary>
                <div>
                  {(["begin", "goal", "intent", "fact", "finding", "hint", "digest"] as ExploreKind[]).map((kind) => {
                    const meta = typeMeta[kind], Icon = meta.icon;
                    return <span key={kind}><Icon className="size-3.5" style={{ color: meta.hex }} />{meta.label}</span>;
                  })}
                </div>
              </details>
            </div>
          </aside>
        )}
          <div
            ref={canvas.ref}
            className="path-flow-frame"
            onPointerDownCapture={() => setFollowing(false)}
            onWheelCapture={() => setFollowing(false)}
            onKeyDownCapture={() => setFollowing(false)}
          >
            <ReactFlow
              nodes={rfNodes.map((node) => ({ ...node, selected: node.id === focusedID }))}
              edges={rfEdges}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onNodeClick={(_, node) => inspectNode(node.data.node)}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onMoveStart={(event) => {
                if (event) setFollowing(false);
              }}
              onNodeDragStart={() => setFollowing(false)}
              onPaneClick={() => {
                setFollowing(false);
                setFocusedID("");
              }}
              defaultViewport={{ x: 0, y: 0, zoom: 1 }}
              onMoveEnd={(_, viewport) => {
                if (finiteViewport(viewport)) lastViewport.current = viewport;
                else if (canvas.ready) void setViewport(lastViewport.current, { duration: 0 });
              }}
              panOnScroll
              zoomOnScroll={false}
              zoomOnDoubleClick={false}
              nodesConnectable={false}
              proOptions={{ hideAttribution: true }}
              onlyRenderVisibleElements
              minZoom={0.1}
              className="path-canvas"
            >
              <CanvasDecorations ready={canvas.ready}>
              <Background variant={BackgroundVariant.Lines} gap={28} lineWidth={0.7} color="var(--path-grid)" />
              {!isEmpty && minimapOpen && <MiniMap position="bottom-left" className="path-canvas-minimap" style={{width:184,height:112}} pannable zoomable ariaLabel={tr("执行路径小地图")}
                  maskColor="var(--path-minimap-mask)" maskStrokeColor="var(--ring)" maskStrokeWidth={1}
                  nodeColor={(node) => {
                    const data = node.data as ExploreNodeData | undefined;
                    if (data?.node.type === "finding") return "var(--path-risk)";
                    return typeMeta[data?.node ? viewKind(data.node) : "intent"]?.hex ?? "#94a3b8";
                  }} nodeStrokeWidth={0} nodeBorderRadius={3} />}
              </CanvasDecorations>
            </ReactFlow>
            {isEmpty && <p className="path-empty">{emptyHint}</p>}
          </div>
        {sectionActive && pageVisible && <NodeInspector taskId={taskId} node={selected?(nodesById.get(selected.id)??selected):null} nodesById={nodesById} upstream={upstream}
          docked={docked} onSelect={inspectNode} onClose={() => setSelected(null)} />}
      </div>
    </div>
  );
}

// ExplorationGraph is the shared探索图/攻击链路图 canvas — used by the task graph
// tab (full graph, polled) and the finding lineage view (origin→finding subgraph).
export function ExplorationGraph({
  taskId,
  nodes,
  edges,
  className,
  emptyHint,
  fitInitialView,
  initialZoom,
  focusRequestKey,
  initialNodeId,
  focusedNodeId,
  onNodeSelect,
}: {
  taskId?:string;
  nodes: TaskNode[];
  edges: Edge[];
  className?: string;
  emptyHint?: string;
  fitInitialView?: boolean;
  initialZoom?: number;
  focusRequestKey?: number;
  initialNodeId?: string;
  focusedNodeId?: string;
  onNodeSelect?: (node: TaskNode, sourceIntent?: string) => void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  return (
    <div className={cn("w-full overflow-hidden rounded-xl", className)}>
      <ReactFlowProvider>
        <ExplorationGraphInner taskId={taskId} nodes={nodes} edges={edges} emptyHint={emptyHint} fitInitialView={fitInitialView} initialZoom={initialZoom} focusRequestKey={focusRequestKey} initialNodeId={initialNodeId} focusedNodeId={focusedNodeId} onNodeSelect={onNodeSelect} />
      </ReactFlowProvider>
    </div>
  );
}
