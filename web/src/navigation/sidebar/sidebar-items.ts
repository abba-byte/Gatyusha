
import { tr } from "@/lib/i18n/core";
import {
  Activity,
  Archive,
  Binary,
  BookOpen,
  Boxes,
  BrainCircuit,
  BookMarked,
  Cable,
  ClipboardCheck,
  Compass,
  Cpu,
  FileClock,
  Fingerprint,
  Gauge,
  FolderKanban,
  type LucideIcon,
  Network,
  Palette,
  UserRound,
  RadioTower,
  Settings2,
  ShieldCheck,
  Smartphone,
  Sparkles,
  TerminalSquare,
  Wrench,
  UsersRound,
  CircleHelp,
  BellRing,
} from "lucide-react";
export type NavBadge = "new" | "soon";
export interface NavSubItem {
  id: string;
  title: string;
  url: string;
  icon?: LucideIcon;
  badge?: NavBadge;
  disabled?: boolean;
  newTab?: boolean;
}
interface NavItemBase {
  id: string;
  title: string;
  icon?: LucideIcon;
  badge?: NavBadge;
  disabled?: boolean;
  newTab?: boolean;
}
export interface NavMainLinkItem extends NavItemBase {
  url: string;
  subItems?: never;
}
export interface NavMainParentItem extends NavItemBase {
  subItems: NavSubItem[];
}
export type NavMainItem = NavMainLinkItem | NavMainParentItem;
export interface NavGroup {
  id: number;
  label?: string;
  items: NavMainItem[];
}
export const workbenchItems: NavGroup[] = [
  {
    id: 1,
    items: [
      { id: "dashboard", get title() { return tr("仪表盘"); }, url: "/dashboard", icon: Gauge },
      { id: "chat", get title() { return tr("对话"); }, url: "/chat", icon: Compass },
      { id: "tasks", get title() { return tr("任务"); }, url: "/function/tasks", icon: FolderKanban },
      { id: "findings", get title() { return tr("发现"); }, url: "/function/findings", icon: ShieldCheck },
      { id: "business-models", get title() { return tr("业务建模"); }, url: "/function/business-models", icon: Boxes },
    ],
  },
];
export const settingsItems: NavGroup[] = [
  {
    id: 2,
    get label() { return tr("数字员工与能力"); },
    items: [
      { id: "extensions", get title() { return tr("可选扩展"); }, url: "/system/extensions", icon: Boxes },
      { id: "agents", get title() { return tr("数字员工"); }, url: "/system/agents", icon: UsersRound },
      { id: "llm", get title() { return tr("模型"); }, url: "/system/llm", icon: BrainCircuit },
      { id: "skills", get title() { return tr("技能"); }, url: "/system/skills", icon: Sparkles },
      { id: "mcp", title: "MCP", url: "/system/mcp", icon: Cable },
      { id: "tools", get title() { return tr("工具配置"); }, url: "/system/tools", icon: Wrench },
      { id: "commands", get title() { return tr("工具运行"); }, url: "/function/commands", icon: TerminalSquare },
      { id: "reverse", get title() { return tr("逆向与代码分析"); }, url: "/system/reverse", icon: Binary },
    ],
  },
  {
    id: 3,
    get label() { return tr("知识与资源"); },
    items: [
      { id: "pocs", get title() { return tr("PoC 知识库"); }, url: "/system/pocs", icon: BookOpen },
      { id: "fingerprints", get title() { return tr("指纹库"); }, url: "/system/fingerprints", icon: Fingerprint },
      { id: "experiences", get title() { return tr("经验库"); }, url: "/system/experiences", icon: BookMarked },
    ],
  },
  {
    id: 4,
    get label() { return tr("运行管理"); },
    items: [
      { id: "traffic", get title() { return tr("全局流量"); }, url: "/function/traffic", icon: RadioTower },
      { id: "workspace", get title() { return tr("工作空间"); }, url: "/function/workspace", icon: Archive },
      { id: "llm-records", get title() { return tr("模型调用记录"); }, url: "/function/llm-records", icon: Activity },
      { id: "approvals", get title() { return tr("审批记录"); }, url: "/system/intercept/approvals", icon: ClipboardCheck },
      { id: "logs", get title() { return tr("日志"); }, url: "/system/logs", icon: FileClock },
    ],
  },
  {
    id: 5,
    get label() { return tr("系统管理"); },
    items: [
      {
        id: "devices",
        get title() { return tr("设备管理"); },
        icon: Cpu,
        subItems: [
          { id: "windows-devices", get title() { return tr("Windows 设备"); }, url: "/system/devices/windows", icon: Cpu },
          { id: "android-devices", get title() { return tr("安卓设备"); }, url: "/system/devices/android", icon: Smartphone },
        ],
      },
      { id: "notify", get title() { return tr("通知渠道"); }, url: "/system/notify", icon: BellRing },
      { id: "intercept", get title() { return tr("执行规则"); }, url: "/system/intercept", icon: ShieldCheck },
      { id: "asset-intercept", get title() { return tr("资产拦截"); }, url: "/system/intercept/assets", icon: ShieldCheck },
      { id: "settings", get title() { return tr("系统配置"); }, url: "/system/settings", icon: Settings2 },
      { id: "appearance", get title() { return tr("交互与外观"); }, url: "/system/appearance", icon: Palette },
      { id: "account", get title() { return tr("账户"); }, url: "/system/account", icon: UserRound },
      { id: "help", get title() { return tr("使用说明"); }, url: "/help", icon: CircleHelp },
    ],
  },
];
const managedRoutes = settingsItems.flatMap((group) =>
  group.items.flatMap((item) =>
    "subItems" in item && item.subItems ? item.subItems.map((sub) => sub.url) : "url" in item ? [item.url] : [],
  ),
);
export function isSettingsRoute(path: string) {
  const normalized = path.replace(/\/+$/, "");
  return (
    normalized.startsWith("/system/") ||
    managedRoutes.some((route) => normalized === route || normalized.startsWith(route + "/"))
  );
}
