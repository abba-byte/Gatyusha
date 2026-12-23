"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { DisclaimerConsent } from "../_components/disclaimer-consent";
import { useEffect, useRef, useState } from "react";
import { LoaderCircle, LockKeyhole, AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { api } from "@/lib/api";
import { auth } from "@/lib/auth";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { PasswordField } from "../_components/password-field";
import { useAuthEntry, authErrorMessage } from "../_components/use-auth-entry";

export default function LoginPage() {
  "use no memo"; // Locale lookups depend on the active external language store.

  useUILanguage();
  const { state, checkError, retry } = useAuthEntry("login");
  const [username, setUsername] = useState("Gatyusha");
  useEffect(() => {
    setUsername(auth.getRememberedUsername());
  }, []);
  const [password, setPassword] = useState(""),
    [error, setError] = useState(""),
    [loading, setLoading] = useState(false),
    [invalid, setInvalid] = useState(false);
  const [disclaimerVersion, setDisclaimerVersion] = useState<string | null>(null);
  const [disclaimerLocale,setDisclaimerLocale]=useState("zh-CN");
  const busy = useRef(false);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!disclaimerVersion || busy.current || state !== "ready" || !username.trim() || !password) return;
    busy.current = true;
    setLoading(true);
    setError("");
    setInvalid(false);
    try {
      const { token } = await api.login(username.trim(), password, undefined, disclaimerVersion, disclaimerLocale);
      auth.setToken(token);
      window.location.replace("/function/tasks");
    } catch (error) {
      setError(authErrorMessage(error));
      setInvalid((error as { status?: number }).status === 401);
    } finally {
      busy.current = false;
      setLoading(false);
    }
  }
  return (
    <>
      <div className="gatyusha-entry-emblem">
        <LockKeyhole />
      </div>
      <div className="gatyusha-entry-heading">
        <h1>{tr("登录")}</h1>
      </div>
      {state === "checking" ? (
        <div className="gatyusha-entry-connection" role="status">
          <LoaderCircle className="gatyusha-entry-spin" />
          {tr("正在连接")}</div>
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
                  setInvalid(false);
                }}
                autoComplete="username"
                maxLength={48}
                disabled={loading}
                aria-invalid={invalid}
                required
                placeholder={tr("请输入账户")}
              />
            </div>
          </div>
          <PasswordField
            id="password"
            label={tr("密码")}
            value={password}
            onChange={(value) => {
              setPassword(value);
              setInvalid(false);
              setError("");
            }}
            autoFocus
            disabled={loading}
            placeholder={tr("请输入密码")}
            invalid={invalid}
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
            disabled={loading || !disclaimerVersion || !username.trim() || !password}
          >
            {loading ? (
              <>
                <LoaderCircle className="gatyusha-entry-spin" />
                {tr("登录中")}</>
            ) : (
              <>{tr("登录")}</>
            )}
          </Button>
        </form>
      )}
    </>
  );
}
