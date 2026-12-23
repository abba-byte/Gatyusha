export const LOCALES = ["zh-CN", "en"] as const;
export type UILocale = (typeof LOCALES)[number];
export const LANGUAGE_STORAGE_KEY = "gatyusha_ui_language";
export const LANGUAGE_NAMES: Record<UILocale, string> = {
  "zh-CN": "简体中文",
  en: "English",
};
export function resolveLocale(value: unknown): UILocale {
  if (typeof value !== "string") return "en";
  const normalized = value.replace(/_/g, "-").toLowerCase();
  if (normalized === "zh" || normalized.startsWith("zh-")) return "zh-CN";
  return normalized === "en" || normalized.startsWith("en-") ? "en" : "en";
}
export function directionFor(_locale: UILocale): "rtl" | "ltr" {
  return "ltr";
}
