"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import * as React from "react";
import {StrategicSettings} from "@/components/strategic-settings";
import Link from "next/link";
import { toast } from "sonner";
import { NetworkSettingsSection } from "@/components/network-mode";
import { SettingsPage, SettingsRow, SettingsSection } from "@/components/settings-layout";
import { SettingsDisclosure, SettingsSaveBar } from "@/components/settings-controls";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import type { Settings } from "@/lib/types";
import { TaskBudgetSettings } from "./_components/task-budget-settings";
import { UpdateCard } from "./_components/update-card";
const groups = {
  execution: ["workers", "browser_login_wait_seconds", "task_concurrency_enabled", "task_concurrency_limit"],
  network: ["global_proxy"],
  evidence: ["traffic_capture", "agent_traffic_binding"],
  search: ["web_search_enabled", "web_search_backend", "web_search_proxy"],
  advanced: ["python_interpreter", "constraints_inject_planner", "constraints_inject_worker", "noa_compaction"],
  updates: [],
} satisfies Record<string, (keyof Settings)[]>;
type Section = keyof typeof groups;
export default function SystemSettingsPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [base, setBase] = React.useState<Settings | null>(null),
    [form, setForm] = React.useState<Settings | null>(null);
  const [section, setSection] = React.useState<Section>("execution"),
    [pending, setPending] = React.useState<Section | null>(null),
    [error, setError] = React.useState("");
  const [brave, setBrave] = React.useState(""),
    [tavily, setTavily] = React.useState(""),
    [testing, setTesting] = React.useState(false);
  React.useEffect(() => {
    const key = new URLSearchParams(window.location.search).get("section");
    if (key && key in groups) setSection(key as Section);
  }, []);
  const load = React.useCallback(() => {
    setError("");
    api
      .settings()
      .then((value) => {
        // 旧版本可能保存了已移除的 deepseek 后端，加载时归一为内置免费搜索。
        const normalized = {
          ...value,
          web_search_backend:
            (value.web_search_backend ?? "").trim().toLowerCase() === "deepseek"
              ? "ddgs"
              : value.web_search_backend || "ddgs",
        };
        setBase(normalized);
        setForm(normalized);
      })
      .catch((reason) => setError((reason as Error).message));
  }, []);
  React.useEffect(load, [load]);
  const set = <K extends keyof Settings>(key: K, value: Settings[K]) =>
    setForm((current) => (current ? { ...current, [key]: value } : current));
  const dirty = (group: Section) =>
    !!base &&
    !!form &&
    (groups[group].some((key) => JSON.stringify(form[key]) !== JSON.stringify(base[key])) ||
      (group === "search" && !!(brave || tavily)));
  const reset = (group: Section) => {
    if (!base) return;
    setForm((current) =>
      current ? { ...current, ...Object.fromEntries(groups[group].map((key) => [key, base[key]])) } : current,
    );
    if (group === "search") {
      setBrave("");
      setTavily("");
    }
  };
  const save = async (group: Section) => {
    if (!base || !form || pending) return;
    if (group === "execution" && (!Number.isInteger(Number(form.workers)) || Number(form.workers) < 1)) {
      toast.error(tr("每个任务的并行测试成员数必须是正整数"));
      return;
    }
    if (
      group === "execution" &&
      (!Number.isInteger(Number(form.browser_login_wait_seconds ?? 300)) ||
        Number(form.browser_login_wait_seconds ?? 300) < 30 ||
        Number(form.browser_login_wait_seconds ?? 300) > 1800)
    ) {
      toast.error(tr("人工接管等待时长需为 30–1800 秒的整数"));
      return;
    }
    if (
      group === "execution" &&
      form.task_concurrency_enabled &&
      (!Number.isSafeInteger(Number(form.task_concurrency_limit ?? 3)) ||
        Number(form.task_concurrency_limit ?? 3) < 1)
    ) {
      toast.error(tr("同时运行任务数必须是正整数"));
      return;
    }
    const patch = Object.fromEntries(
      groups[group]
        .filter((key) => JSON.stringify(form[key]) !== JSON.stringify(base[key])&&(key!=="task_concurrency_limit"||(Number.isSafeInteger(form.task_concurrency_limit)&&Number(form.task_concurrency_limit)>=1)))
        .map((key) => [key, form[key]]),
    ) as Partial<Settings>;
    if (group === "search") {
      if (brave.trim()) patch.brave_search_api_key = brave.trim();
      if (tavily.trim()) patch.tavily_search_api_key = tavily.trim();
    }
    if (!Object.keys(patch).length) return;
    setPending(group);
    try {
      const result = await api.setSettings(patch);
      const keys = [...groups[group], ...(group === "search" ? (["brave_key_set", "tavily_key_set"] as const) : [])];
      setBase((current) =>
        current ? { ...current, ...Object.fromEntries(keys.map((key) => [key, result[key]])) } : current,
      );
      setForm((current) =>
        current ? { ...current, ...Object.fromEntries(keys.map((key) => [key, result[key]])) } : current,
      );
      if (group === "search") {
        setBrave("");
        setTavily("");
      }
      toast.success(group === "execution" ? tr("已保存，任务并发上限立即生效；成员数量用于之后启动的任务") : tr("已保存当前分组"));
    } catch (reason) {
      toast.error(tr("保存失败：") + (reason as Error).message);
    } finally {
      setPending(null);
    }
  };
  const bar = (group: Section, scope: string) => (
    <SettingsSaveBar
      dirty={dirty(group)}
      saving={pending === group}
      onSave={() => void save(group)}
      onCancel={() => reset(group)}
      scope={tr(scope)}
    />
  );
  const tabs: [Section, string][] = [
    ["execution", "任务执行"],
    ["network", "网络访问"],
    ["evidence", "证据采集"],
    ["search", "搜索服务"],
    ["advanced", "运行环境"],
    ["updates", "版本与更新"],
  ];
  return (
    <SettingsPage title={tr("系统配置")}>
      <div className="settings-tabs" role="tablist" aria-label={tr("系统配置分组")}>
        {tabs.map(([key, label]) => (
          <button
            type="button"
            role="tab"
            aria-selected={section === key}
            key={key}
            onClick={() => {
              setSection(key);
              const url = new URL(window.location.href);
              url.searchParams.set("section", key);
              window.history.replaceState(window.history.state, "", url.pathname + url.search);
            }}
          >
            {tr(label)}
            {dirty(key) && (
              <span className="ms-1 text-primary" role="img" aria-label={tr("未保存")}>
                •
              </span>
            )}
          </button>
        ))}
      </div>
      {section==='updates'?<UpdateCard/>:error ? (
        <div role="alert" className="settings-empty">
          {error}
          <Button variant="outline" size="sm" onClick={load}>
            {tr("重试")}</Button>
        </div>
      ) : !form || !base ? (
        <p role="status" className="settings-empty">
          {tr("正在读取配置…")}</p>
      ) : (
        <>
          <div hidden={section !== "execution"}>
            <SettingsSection title={tr("任务并发")}>
              <SettingsRow
                title={tr("同时运行的任务数")}
                htmlFor="task-concurrency"
                description={tr("其余任务按队列等待，不会因创建批次而突破上限。")}
              >
                <div className="grid gap-2">
                  <div className="flex items-center gap-2">
                    <Switch id="task-concurrency-custom" checked={form.task_concurrency_enabled}
                      aria-label={tr("自定义任务并发上限")} disabled={!!pending}
                      onCheckedChange={value=>set("task_concurrency_enabled",value)}/>
                    <label htmlFor="task-concurrency-custom">{tr("自定义任务并发上限")}</label>
                  </div>
                  <Input id="task-concurrency" type="number" min={1} step={1} className="w-28"
                    disabled={!!pending||!form.task_concurrency_enabled}
                    value={form.task_concurrency_enabled?(Number.isNaN(form.task_concurrency_limit)?"":form.task_concurrency_limit??3):3}
                    onChange={event=>set("task_concurrency_limit",event.target.value===""?Number.NaN:Number(event.target.value))}/>
                  <p className="text-xs text-muted-foreground">{tr("默认同时运行 3 个任务；调低上限不打断已运行任务，后续任务等待空位。")}</p>
                </div>
              </SettingsRow>
              <SettingsRow
                title={tr("单任务并行测试成员数")}
                htmlFor="workers"
                description={tr("测试成员数量用于新启动的任务，规划与报告等岗位单独调度。")}
              >
                <Input
                  id="workers"
                  type="number"
                  min={1}
                  className="w-28"
                  value={Number.isNaN(form.workers) ? "" : (form.workers ?? 6)}
                  disabled={!!pending}
                  onChange={(event) =>
                    set("workers", event.target.value === "" ? Number.NaN : Number(event.target.value))
                  }
                />
                <span className="text-xs text-muted-foreground">{tr("名成员 / 任务")}</span>
              </SettingsRow>
              <SettingsRow
                title={tr("人工接管等待时长")}
                htmlFor="browser-login-wait"
                description={tr("Worker 调用 request_login 请求人工接管时，等待用户在浏览器内完成登录或操作的最长时间；超时后返回 timed_out。")}
              >
                <Input
                  id="browser-login-wait"
                  type="number"
                  min={30}
                  max={1800}
                  className="w-28"
                  value={Number.isNaN(form.browser_login_wait_seconds) ? "" : (form.browser_login_wait_seconds ?? 300)}
                  disabled={!!pending}
                  onChange={(event) =>
                    set("browser_login_wait_seconds", event.target.value === "" ? Number.NaN : Number(event.target.value))
                  }
                />
                <span className="text-xs text-muted-foreground">{tr("秒 / 次（默认 300 秒）")}</span>
              </SettingsRow>
            </SettingsSection>
            {bar("execution", "并发限制与单任务成员数量分别生效")}
            <div className="my-5"><StrategicSettings/></div>
            <TaskBudgetSettings
              value={base.task_efficiency}
              onSaved={(value) => {
                setBase((current) => (current ? { ...current, task_efficiency: value } : current));
                setForm((current) => (current ? { ...current, task_efficiency: value } : current));
              }}
            />
          </div>
          <div hidden={section !== "network"}>
            <NetworkSettingsSection />
            <SettingsSection title={tr("任务请求出口")}>
              <SettingsRow title={tr("常规出口代理")} htmlFor="global-proxy" description={tr("为空时直连；跳板模式使用所选通道。")}>
                <Input
                  id="global-proxy"
                  autoComplete="off"
                  placeholder="http://host:port"
                  value={form.global_proxy ?? ""}
                  disabled={!!pending}
                  onChange={(event) => set("global_proxy", event.target.value)}
                />
              </SettingsRow>
            </SettingsSection>
            {bar("network", "保存任务请求的默认出口")}
          </div>
          <div hidden={section !== "evidence"}>
            <SettingsSection title={tr("流量与执行证据")}>
              <SettingsRow
                title={tr("采集请求与响应")}
                htmlFor="traffic-capture"
                description={tr("控制新流量采集，已保存的请求仍可查看。")}
              >
                <Switch
                  id="traffic-capture"
                  checked={!!form.traffic_capture}
                  disabled={!!pending}
                  onCheckedChange={(value) => set("traffic_capture", value)}
                />
              </SettingsRow>
              <SettingsRow
                title={tr("自动关联执行流量")}
                htmlFor="agent-traffic-binding"
                description={tr("保留原有流量绑定范围与关联规则。")}
              >
                <Switch
                  id="agent-traffic-binding"
                  checked={!!form.agent_traffic_binding}
                  disabled={!!pending}
                  onCheckedChange={(value) => set("agent_traffic_binding", value)}
                />
              </SettingsRow>
            </SettingsSection>
            {bar("evidence", "保存后更新采集与关联开关")}
          </div>
          <div hidden={section !== "search"}>
            <SettingsSection title={tr("内置搜索服务")}>
              <SettingsRow title={tr("启用搜索服务")} htmlFor="web-search">
                <Switch
                  id="web-search"
                  checked={!!form.web_search_enabled}
                  disabled={!!pending}
                  onCheckedChange={(value) => set("web_search_enabled", value)}
                />
              </SettingsRow>
              {form.web_search_enabled && (
                <>
                  <SettingsRow title={tr("搜索提供方")} htmlFor="search-backend">
                    <select
                      id="search-backend"
                      className="product-filter-select"
                      value={form.web_search_backend || "ddgs"}
                      disabled={!!pending}
                      onChange={(event) => set("web_search_backend", event.target.value)}
                    >
                      <option value="ddgs">{tr("DuckDuckGo")}</option>
                      <option value="brave-free">{tr("Brave")}</option>
                      <option value="tavily">{tr("Tavily")}</option>
                    </select>
                  </SettingsRow>
                  {form.web_search_backend === "brave-free" && (
                    <SettingsRow
                      title={tr("Brave API Key")}
                      htmlFor="brave-key"
                      description={base.brave_key_set ? tr("已配置，留空保持原值") : tr("尚未配置")}
                    >
                      <Input
                        id="brave-key"
                        type="password"
                        autoComplete="off"
                        value={brave}
                        placeholder={tr("输入新的 API Key")}
                        disabled={!!pending}
                        onChange={(event) => setBrave(event.target.value)}
                      />
                    </SettingsRow>
                  )}
                  {form.web_search_backend === "tavily" && (
                    <SettingsRow
                      title={tr("Tavily API Key")}
                      htmlFor="tavily-key"
                      description={base.tavily_key_set ? tr("已配置，留空保持原值") : tr("尚未配置")}
                    >
                      <Input
                        id="tavily-key"
                        type="password"
                        autoComplete="off"
                        value={tavily}
                        placeholder={tr("输入新的 API Key")}
                        disabled={!!pending}
                        onChange={(event) => setTavily(event.target.value)}
                      />
                    </SettingsRow>
                  )}
                  <SettingsRow
                    title={tr("搜索专用代理")}
                    htmlFor="ws-proxy"
                    description={tr("独立于任务请求出口，空值保持原有直连语义。")}
                  >
                    <Input
                      id="ws-proxy"
                      value={form.web_search_proxy ?? ""}
                      disabled={!!pending}
                      onChange={(event) => set("web_search_proxy", event.target.value)}
                      placeholder={tr("http:// 或 socks5://host:port")}
                    />
                  </SettingsRow>
                  <SettingsRow title={tr("连接测试")}>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={testing || !!pending}
                      onClick={async () => {
                        setTesting(true);
                        try {
                          const result = await api.testWebSearch({
                            web_search_backend:
                              (form.web_search_backend ?? "").trim().toLowerCase() === "deepseek"
                                ? "ddgs"
                                : form.web_search_backend || "ddgs",
                            web_search_proxy: form.web_search_proxy ?? "",
                            brave_search_api_key: brave,
                            tavily_search_api_key: tavily,
                          });
                          if (result.ok) toast.success(tr("搜索连接成功"));
                          else toast.error(result.error || tr("连接失败"));
                        } catch (reason) {
                          toast.error((reason as Error).message);
                        } finally {
                          setTesting(false);
                        }
                      }}
                    >
                      {testing ? tr("测试中…") : tr("测试当前配置")}
                    </Button>
                  </SettingsRow>
                </>
              )}
            </SettingsSection>
            {bar("search", "各岗位是否可使用内置搜索，在数字员工中授权")}
          </div>
          <div hidden={section !== "advanced"}>
            <SettingsSection title={tr("运行环境")}>
              <SettingsRow title={tr("Python 解释器")} htmlFor="python-interpreter">
                <Input
                  id="python-interpreter"
                  placeholder="/usr/bin/python3"
                  value={form.python_interpreter ?? ""}
                  disabled={!!pending}
                  onChange={(event) => set("python_interpreter", event.target.value)}
                />
                <Button
                  variant="outline"
                  size="sm"
                  disabled={!!pending}
                  onClick={async () => {
                    try {
                      set("python_interpreter", (await api.detectPython()).python_interpreter);
                    } catch (reason) {
                      toast.error((reason as Error).message);
                    }
                  }}
                >
                  {tr("检测")}</Button>
              </SettingsRow>
            </SettingsSection>
            <SettingsDisclosure title={tr("规划与执行规则")} description={tr("作用于后续规划与执行，不改写已开始的请求。")}>
              <SettingsRow title={tr("规划阶段注入操作约束")} htmlFor="inject-planner">
                <Switch
                  id="inject-planner"
                  checked={form.constraints_inject_planner !== false}
                  disabled={!!pending}
                  onCheckedChange={(value) => set("constraints_inject_planner", value)}
                />
              </SettingsRow>
              <SettingsRow title={tr("执行阶段注入操作约束")} htmlFor="inject-worker">
                <Switch
                  id="inject-worker"
                  checked={form.constraints_inject_worker !== false}
                  disabled={!!pending}
                  onCheckedChange={(value) => set("constraints_inject_worker", value)}
                />
              </SettingsRow>
              <SettingsRow title={tr("上下文压缩")} htmlFor="noa-compaction" badge={tr("实验")}>
                <Switch
                  id="noa-compaction"
                  checked={!!form.noa_compaction}
                  disabled={!!pending}
                  onCheckedChange={(value) => set("noa_compaction", value)}
                />
              </SettingsRow>
            </SettingsDisclosure>
            {bar("advanced", "压缩配置用于下一次运行")}
          </div>
          <p className="settings-context">
            {tr("邮件与推送请到")}{" "}
            <Link href="/system/notify/" className="text-primary">
              {tr("通知渠道")}</Link>
            {tr("，消息发送方式请到")}{" "}
            <Link href="/system/appearance/" className="text-primary">
              {tr("交互与外观")}</Link>
            。
          </p>
        </>
      )}
    </SettingsPage>
  );
}
