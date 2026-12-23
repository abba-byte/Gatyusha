import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile, mkdir, cp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { disclaimer, getDisclaimer, acceptedDisclaimer, DISCLAIMER_LOCALES } from "../src/auth/disclaimer.ts";

test("notice acceptance is bound to the exact language and source revision read", () => {
  const versions = new Set();
  for (const locale of DISCLAIMER_LOCALES) {
    const doc = getDisclaimer(locale);
    assert.equal(doc.locale, locale);
    assert.equal(doc.source_version, disclaimer.version);
    assert.equal(doc.translated, locale !== "zh-CN");
    versions.add(doc.version);
    assert.equal(
      acceptedDisclaimer({ disclaimer_accepted: true, disclaimer_version: doc.version, disclaimer_locale: locale }),
      true,
    );
    assert.equal(
      acceptedDisclaimer({ disclaimer_accepted: "true", disclaimer_version: doc.version, disclaimer_locale: locale }),
      false,
    );
    assert.equal(
      acceptedDisclaimer({
        disclaimer_accepted: true,
        disclaimer_version: doc.version,
        disclaimer_locale: locale === "zh-CN" ? "en" : "zh-CN",
      }),
      false,
    );
  }
  assert.equal(versions.size, 2);
  assert.equal(acceptedDisclaimer({ disclaimer_accepted: true, disclaimer_version: disclaimer.version }), true);
  assert.equal(
    acceptedDisclaimer({
      disclaimer_accepted: true,
      disclaimer_version: disclaimer.version,
      disclaimer_locale: "unknown",
    }),
    false,
  );
  assert.equal(getDisclaimer("unknown").locale, "en");
});
test("stale or changed legal translations fail closed to a verifiable source version", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "gatyusha-notice-languages-"));
  try {
    await mkdir(path.join(dir, "src/auth"), { recursive: true });
    await mkdir(path.join(dir, "resources/legal"), { recursive: true });
    const moduleFile = path.join(dir, "src/auth/disclaimer.ts");
    await cp(new URL("../src/auth/disclaimer.ts", import.meta.url), moduleFile);
    for (const name of ["disclaimer.md", "disclaimer.en.md", "translations.json"])
      await cp(new URL("../resources/legal/" + name, import.meta.url), path.join(dir, "resources/legal", name));
    const manifestFile = path.join(dir, "resources/legal/translations.json");
    const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
    await writeFile(path.join(dir, "resources/legal/disclaimer.en.md"), "changed translation");
    const corrupted = await import(pathToFileURL(moduleFile).href + "?case=corrupt");
    assert.equal(corrupted.getDisclaimer("en").locale, "zh-CN");
    await writeFile(manifestFile, JSON.stringify({ ...manifest, source_version: "stale" }));
    const stale = await import(pathToFileURL(moduleFile).href + "?case=stale");
    assert.equal(stale.getDisclaimer("en").locale, "zh-CN");
    const source = await readFile(new URL("../resources/legal/disclaimer.md", import.meta.url), "utf8");
    assert.equal(
      disclaimer.version,
      "2026-11-20." + createHash("sha256").update(source.replace(/\r\n/g, "\n")).digest("hex"),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
