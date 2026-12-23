import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Pool } from "pg";
export const DISCLAIMER_LOCALES = ["zh-CN", "en"] as const;
const content = readFileSync(new URL("../../resources/legal/disclaimer.md", import.meta.url), "utf8").replace(
  /\r\n/g,
  "\n",
);
const sourceVersion = "2026-11-20." + createHash("sha256").update(content).digest("hex");
export const disclaimer = Object.freeze({
  effective_date: "2026-11-20",
  version: sourceVersion,
  content,
  locale: "zh-CN",
  translated: false,
  source_version: sourceVersion,
});
type Disclaimer = Omit<typeof disclaimer, "locale" | "translated"> & { locale: string; translated: boolean };
const translations = new Map<string, Disclaimer>();
try {
  const manifest = JSON.parse(
    readFileSync(new URL("../../resources/legal/translations.json", import.meta.url), "utf8"),
  );
  if (manifest.source_version === sourceVersion)
    for (const locale of DISCLAIMER_LOCALES.filter((v) => v !== "zh-CN")) {
      try {
        const text = readFileSync(
          new URL("../../resources/legal/disclaimer." + locale + ".md", import.meta.url),
          "utf8",
        ).replace(/\r\n/g, "\n");
        const hash = createHash("sha256").update(text).digest("hex");
        if (manifest.translations?.[locale]?.content_hash === hash)
          translations.set(
            locale,
            Object.freeze({
              ...disclaimer,
              content: text,
              locale,
              translated: true,
              version:
                "2026-11-20." +
                locale +
                "." +
                createHash("sha256")
                  .update(sourceVersion + "\n" + text)
                  .digest("hex"),
            }),
          );
      } catch {}
    }
} catch {}
export function getDisclaimer(locale: unknown = "zh-CN"): Disclaimer {
  if (locale === "zh-CN" || locale === undefined || locale === null) return disclaimer;
  return translations.get(String(locale)) ?? translations.get("en") ?? disclaimer;
}
export function acceptedDisclaimer(body: Record<string, unknown> | null | undefined): boolean {
  const locale = body?.disclaimer_locale ?? "zh-CN";
  if (typeof locale !== "string" || !DISCLAIMER_LOCALES.includes(locale as (typeof DISCLAIMER_LOCALES)[number]))
    return false;
  return body?.disclaimer_accepted === true && body.disclaimer_version === getDisclaimer(locale).version;
}
/** Local confirmation metadata, not an identity-certified electronic signature. */
export async function recordDisclaimerAcceptance(
  pool: Pool,
  username: string,
  action: "login" | "init",
  locale: unknown = "zh-CN",
) {
  const notice = getDisclaimer(locale);
  await pool.query(
    `INSERT INTO app_settings(key,value) VALUES($1,$2)
 ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()`,
    [
      "auth.disclaimer.last_acceptance",
      JSON.stringify({
        username,
        action,
        version: notice.version,
        locale: notice.locale,
        source_version: sourceVersion,
        accepted_at: new Date().toISOString(),
      }),
    ],
  );
}
