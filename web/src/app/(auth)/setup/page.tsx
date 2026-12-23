"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { DisclaimerConsent } from "../_components/disclaimer-consent";
import { useRef, useState } from "react";
import { LoaderCircle, KeyRound, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { auth } from "@/lib/auth";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordField } from "../_components/password-field";
import { useAuthEntry, authErrorMessage } from "../_components/use-auth-entry";

export default function SetupPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const { state, checkError, retry } = useAuthEntry("setup");
  const [username, setUsername] = useState("Gatyusha");
  const [password, setPassword] = useState(""),
    [confirm, setConfirm] = useState(""),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false);
  const [disclaimerVersion, setDisclaimerVersion] = useState<string | null>(null);
  const [disclaimerLocale,setDisclaimerLocale]=useState("zh-CN");
  const busy = useRef(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!disclaimerVersion || busy.current || state !== "ready") return;
    if (!username.trim()) {
      setError(tr("请输入账户"));
      return;
    }
    if (password.length < 8) {
      setError(tr("密码至少需要 8 位"));
      return;
    }
    if (password !== confirm) {
      setError(tr("两次输入的密码不一致"));
      return;
    }
    busy.current = true;
    setLoading(true);
    setError("");
    try {
      const { token } = await api.initPassword(password, undefined, username.trim(), disclaimerVersion, disclaimerLocale);
      auth.setToken(token);
      window.location.replace("/function/tasks");
    } catch (error) {
      setError(authErrorMessage(error));
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }
  return (
    <>
      <div className="gatyusha-entry-emblem">
        <KeyRound />
      </div>
      <div className="gatyusha-entry-heading">
        <h1>{tr("初始化账户")}</h1>
      </div>
      {state === "checking" ? (
        <div className="gatyusha-entry-connection" role="status">
          <LoaderCircle className="gatyusha-entry-spin" />
          {tr("正在检查")}</div>
      ) : state === "unavailable" ? (
        <div className="gatyusha-entry-recovery">
          <p className="gatyusha-entry-error" role="alert">
            <AlertCircle />
            {checkError}
          </p>
          <Button className="gatyusha-entry-submit" onClick={retry}>
            {tr("重试连接")}</Button>
        </div>
      ) : (
        <form onSubmit={submit} className="gatyusha-entry-form" aria-busy={loading}>
          <div className="gatyusha-entry-field">
            <Label htmlFor="username">{tr("账户")}</Label>
            <div className="gatyusha-entry-input">
              <Input
                id="username"
                name="username"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  setError("");
                }}
                autoComplete="username"
                maxLength={48}
                disabled={loading}
                required
                placeholder={tr("请输入账户")}
              />
            </div>
          </div>
          <PasswordField
            id="password"
            label={tr("设置密码")}
            value={password}
            onChange={(value) => {
              setPassword(value);
              setError("");
            }}
            autoComplete="new-password"
            autoFocus
            disabled={loading}
            placeholder={tr("至少 8 位")}
          />
          <PasswordField
            id="confirm"
            label={tr("确认密码")}
            value={confirm}
            onChange={(value) => {
              setConfirm(value);
              setError("");
            }}
            autoComplete="new-password"
            disabled={loading}
            placeholder={tr("再次输入密码")}
          />
          <DisclaimerConsent
            active={state === "ready"}
            disabled={loading}
            onChange={setDisclaimerVersion}
            onLocaleChange={setDisclaimerLocale}
          />
          {error && (
            <p className="gatyusha-entry-error" role="alert">
              <AlertCircle />
              {error}
            </p>
          )}
          <Button
            type="submit"
            className="gatyusha-entry-submit"
            disabled={loading || !disclaimerVersion || !username.trim() || !password || !confirm}
          >
            {loading ? (
              <>
                <LoaderCircle className="gatyusha-entry-spin" />
                {tr("正在设置")}</>
            ) : (
              <>{tr("保存并登录")}</>
            )}
          </Button>
        </form>
      )}
    </>
  );
}
