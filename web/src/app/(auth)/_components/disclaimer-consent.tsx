"use client";
import { tr } from "@/lib/i18n/core";
import { useUILanguage } from "@/lib/i18n/provider";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, LoaderCircle } from "lucide-react";
import ReactMarkdown from "react-markdown";
import {LanguageSwitcher} from "@/components/language-switcher";
import {LANGUAGE_NAMES,type UILocale} from "@/lib/i18n/locales";
import { api } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Notice = { version: string; effective_date: string; content: string;locale:string;translated:boolean };
export function DisclaimerConsent({
  active,
  disabled,
  onChange,
  onLocaleChange,
}: {
  active: boolean;
  disabled: boolean;
  onChange: (version: string | null) => void;
  onLocaleChange:(locale:string)=>void;
}) {
  "use no memo"; // Locale lookups depend on the active external language store.

  const {locale}=useUILanguage();
  const [original,setOriginal]=useState(false);
  useEffect(()=>{setOriginal(false);},[locale]);
  const [notice, setNotice] = useState<Notice | null>(null),
    [open, setOpen] = useState(false),
    [read, setRead] = useState(false),
    [accepted, setAccepted] = useState(false),
    [error, setError] = useState(""),
    [attempt, setAttempt] = useState(0);
  const scroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!active) return;
    const abort = new AbortController();
    let disposed = false;
    setError("");
    setNotice(null);
    setAccepted(false);
    onChange(null);
    setOpen(true);
    setRead(false);
    api
      .disclaimer(AbortSignal.any([abort.signal, AbortSignal.timeout(15000)]),original?"zh-CN":locale)
      .then((value) => {
        if (!disposed){setNotice(value);onLocaleChange(value.locale);}
      })
      .catch((e) => {
        if (!disposed) setError(e instanceof Error ? e.message : tr("声明加载失败，请重试"));
      });
    return () => {
      disposed = true;
      abort.abort();
    };
  }, [active, attempt, onChange,onLocaleChange,locale,original]);
  useEffect(() => {
    if (!notice || !open) return;
    const frame = requestAnimationFrame(() => {
      const el = scroll.current;
      if (el && el.scrollHeight <= el.clientHeight + 8) setRead(true);
    });
    return () => cancelAnimationFrame(frame);
  }, [notice, open]);
  function agree() {
    if (!notice || !read) return;
    setAccepted(true);
    onChange(notice.version);
    setOpen(false);
  }
  function decline() {
    setAccepted(false);
    onChange(null);
    setOpen(false);
  }
  return (
    <>
      <div className="gatyusha-entry-consent">
        {accepted ? (
          <span className="gatyusha-entry-consent-status">
            <CheckCircle2 aria-hidden="true" />
            {tr("已确认使用须知与免责声明")}
          </span>
        ) : (
          <span>{tr("登录或初始化前，请先阅读并确认使用声明。")}</span>
        )}
        <button type="button" disabled={disabled} onClick={() => setOpen(true)}>
          {accepted ? tr("查看声明") : tr("阅读并确认")}
        </button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          className="gatyusha-disclaimer-dialog"
          onOpenAutoFocus={(e) => {
            e.preventDefault();
            scroll.current?.focus();
          }}
        >
          <DialogHeader><div className="disclaimer-language"><LanguageSwitcher compact/>{locale!=="zh-CN"&&<button type="button" onClick={()=>setOriginal(v=>!v)}>{original?tr("返回当前语言"):tr("显示中文原文")}</button>}</div>
            <DialogTitle>{tr("Gatyusha 使用须知与免责声明")}</DialogTitle>
            <DialogDescription>
              {notice ? tr("生效日期 {{v0}} · 请完整阅读全部条款后主动确认", {v0: notice.effective_date}) : tr("正在加载当前版本声明")}
            </DialogDescription>
          </DialogHeader>
          <div
            className="gatyusha-disclaimer-scroll"
            ref={scroll}
            tabIndex={0}
            role="region"
            aria-label={tr("使用须知与免责声明全文")}
            lang={notice?.locale}
            dir="ltr"
            onScroll={(e) => {
              const el = e.currentTarget;
              if (el.scrollHeight - el.scrollTop - el.clientHeight <= 12) setRead(true);
            }}
          >
            {notice ? (
              <><p className="disclaimer-language-note">{tr("声明语言：{{v0}}",{v0:tr(LANGUAGE_NAMES[notice.locale as UILocale])??notice.locale})}{notice.translated?" · "+tr("机器翻译，仅供阅读参考"):""}</p><ReactMarkdown>{notice.content}</ReactMarkdown></>
            ) : error ? (
              <div role="alert">
                <p>{error}</p>
                <Button variant="outline" onClick={() => setAttempt((n) => n + 1)}>
                  {tr("重试加载")}</Button>
              </div>
            ) : (
              <p role="status">
                <LoaderCircle className="animate-spin" />
                {tr("正在加载…")}</p>
            )}
          </div>
          <div className="gatyusha-disclaimer-footer">
            <p role="status">
              {notice
                ? read
                  ? tr("请确认您已阅读并理解上述条款。")
                  : tr("请滚动至文末阅读全部条款。 ")
                : tr("声明未加载时无法确认。")}
            </p>
            <div>
              <Button type="button" variant="outline" onClick={decline}>
                {tr("不同意，返回")}</Button>
              <Button type="button" disabled={!notice || !read || disabled} onClick={agree}>
                {tr("我已阅读并同意本声明")}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
