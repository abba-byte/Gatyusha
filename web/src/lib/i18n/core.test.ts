import assert from "node:assert/strict";
import { test } from "node:test";
import { LOCALES, resolveLocale, directionFor } from "./locales";
import { uiI18n, loadLanguage, getUILocale, tr, uiDate, uiNumber } from "./core";
import { getGuideTopics, guideSections, guideTopic, searchGuide } from "../user-guide";
import { workbenchItems as sidebarItems } from "@/navigation/sidebar/sidebar-items";

test("locale resolution keeps only Simplified Chinese and English and falls back to English", () => {
  assert.deepEqual([...LOCALES], ["zh-CN", "en"]);
  for (const [input, expected] of [
    ["zh-TW", "zh-CN"],
    ["zh-CN", "zh-CN"],
    ["zh", "zh-CN"],
    ["en-GB", "en"],
    ["en", "en"],
    ["ja_JP", "en"],
    ["ko-KR", "en"],
    ["ar-SA", "en"],
    ["es-MX", "en"],
    ["el-GR", "en"],
    ["hi-IN", "en"],
    ["de-DE", "en"],
    ["", "en"],
  ])
    assert.equal(resolveLocale(input), expected);
  for (const lang of LOCALES) assert.equal(directionFor(lang), "ltr");
});
test("all bundled locales translate and interpolate without changing source values or guide anchors", async () => {
  await uiI18n.changeLanguage("zh-CN");
  const originalSections = getGuideTopics().map((t) => [t.id, guideSections(t).map((s) => s.id)]);
  const navChinese = JSON.stringify(sidebarItems);
  for (const lang of LOCALES) {
    await Promise.all([loadLanguage(lang), loadLanguage(lang)]);
    await uiI18n.changeLanguage(lang);
    assert.equal(getUILocale(), lang);
    assert.ok(tr("登录"));
    if (lang !== "zh-CN") assert.notEqual(tr("登录"), "登录");
    assert.equal(tr(undefined), undefined);
    assert.equal(tr(null), null);
    assert.equal(tr(0), 0);
    assert.equal(tr("https://原始内容.example/path"), "https://原始内容.example/path");
    assert.equal(tr("Uncatalogued {{name}}", { name: "<keep>&" }), "Uncatalogued <keep>&");
    const topics = getGuideTopics();
    assert.deepEqual(
      topics.map((t) => [t.id, guideSections(t).map((s) => s.id)]),
      originalSections,
    );
    const first = topics[0];
    assert.ok(searchGuide(first.title).some((r) => r.topic === first.id));
    assert.equal(guideTopic(first.id).id, first.id);
    assert.equal(uiNumber(12345.6), new Intl.NumberFormat(lang).format(12345.6));
    assert.equal(
      uiDate(0, { timeZone: "UTC", year: "numeric" }),
      new Date(0).toLocaleString(lang, { timeZone: "UTC", year: "numeric" }),
    );
  }
  await uiI18n.changeLanguage("en");
  assert.notEqual(JSON.stringify(sidebarItems), navChinese);
  // Missing translated keys fall back to the bundled English resource.
  uiI18n.addResource("en", "ui", "__fallback_fixture", "English fallback");
  assert.equal(tr("__fallback_fixture"), "English fallback");
  await uiI18n.changeLanguage("zh-CN");
});
