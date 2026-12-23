"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
const fields = [
  ["max_rounds", "每个岗位最多轮次", 1, 100],
  ["round_seconds", "单轮时间（秒）", 15, 300],
  ["cooldown_seconds", "轮次间隔（秒）", 15, 900],
  ["intents_per_round", "单轮派单上限", 1, 4],
  ["pending_per_role", "每个岗位待办上限", 1, 12],
  ["business_weight", "业务逻辑执行份额（%）", 5, 40],
  ["counter_weight", "反向探索执行份额（%）", 5, 30],
  ["revisit_seconds", "低频方向回访（秒）", 60, 3600],
] as const;
export function StrategicSettings() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const [config, setConfig] = useState<Record<string, number | boolean> | null>(null),
    [message, setMessage] = useState(""),
    [saving, setSaving] = useState(false);
  const headers = () => ({
    "Content-Type": "application/json",
    ...(localStorage.getItem("gatyusha_token") ? { Authorization: "Bearer " + localStorage.getItem("gatyusha_token") } : {}),
  });
  useEffect(() => {
    fetch("/api/strategy/settings", { credentials: "include", headers: headers() })
      .then(async (r) => {
        if (!r.ok) throw Error("专项规划配置读取失败");
        return r.json();
      })
      .then(setConfig)
      .catch((e) => setMessage(e.message));
  }, []);
  return (
    <section className="rounded-xl border p-5 space-y-4" aria-label={tr("探索协作设置")}>
      <div className="flex items-center justify-between">
        <div>
          <h3 className="font-medium">{tr("探索协作")}</h3>
          <p className="text-xs text-muted-foreground mt-1">{tr("专项规划共享现有测试员工，按实际执行时间调节份额。")}</p>
        </div>
        {config && (
          <Switch
            aria-label={tr("启用专项规划")}
            checked={!!config.enabled}
            onCheckedChange={(enabled) => setConfig({ ...config, enabled })}
          />
        )}
      </div>
      {config && (
        <>
          <div className="grid gap-4 sm:grid-cols-2">
            {fields.map(([key, label, min, max]) => (
              <label key={key} className="text-sm space-y-1.5">
                <span>{tr(label)}</span>
                <Input
                  type="number"
                  min={min}
                  max={max}
                  value={Number(config[key])}
                  onChange={(e) => setConfig({ ...config, [key]: Number(e.target.value) })}
                />
              </label>
            ))}
          </div>
          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>
              {tr("主规划份额")}{100 - Number(config.business_weight) - Number(config.counter_weight)}{tr("% · 空闲份额自动复用")}</span>
            <Button
              size="sm"
              disabled={saving}
              onClick={async () => {
                setSaving(true);
                try {
                  const r = await fetch("/api/strategy/settings", {
                      method: "PUT",
                      credentials: "include",
                      headers: headers(),
                      body: JSON.stringify(config),
                    }),
                    data = await r.json();
                  if (!r.ok) throw Error(data.error || "保存失败");
                  setConfig(data);
                  setMessage(tr("已保存"));
                } catch (e) {
                  setMessage((e as Error).message);
                } finally {
                  setSaving(false);
                }
              }}
            >
              {tr("保存")}</Button>
          </div>
        </>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
    </section>
  );
}
