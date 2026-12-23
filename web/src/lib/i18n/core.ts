import { createInstance } from "i18next";
import { initReactI18next } from "react-i18next";
import zh from "@/locales/zh-CN.json";
import en from "@/locales/en.json";
import { LOCALES, resolveLocale, type UILocale } from "./locales";
export const uiI18n = createInstance();
void uiI18n
  .use(initReactI18next)
  .init({
    lng: "zh-CN",
    fallbackLng: "en",
    supportedLngs: [...LOCALES],
    load: "currentOnly",
    ns: ["ui", "guide"],
    defaultNS: "ui",
    keySeparator: false,
    nsSeparator: false,
    initAsync: false,
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
    resources: { "zh-CN": { ui: zh.messages, guide: zh.guides }, en: { ui: en.messages, guide: en.guides } },
  });
export function getUILocale(): UILocale {
  return resolveLocale(uiI18n.resolvedLanguage ?? uiI18n.language ?? "zh-CN");
}
export function tr<T>(source: T, values?: Record<string, unknown>): T extends string ? string : T;
export function tr(source: unknown, values?: Record<string, unknown>) {
  if (typeof source !== "string") return source;
  return String(uiI18n.t(source, { ...values, defaultValue: source }));
}
export async function loadLanguage(_locale: UILocale) {
  // Simplified Chinese and English are bundled in the initial chunk.
}
export function uiDate(value: string | number | Date, options?: Intl.DateTimeFormatOptions) {
  return new Date(value).toLocaleString(getUILocale(), options);
}
export function uiNumber(value: number, options?: Intl.NumberFormatOptions) {
  return new Intl.NumberFormat(getUILocale(), options).format(value);
}
