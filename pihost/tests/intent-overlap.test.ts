import assert from "node:assert/strict";
import { test } from "node:test";
import { detectIntentOverlap, overlapTokens } from "../src/domains/exploration/intent-overlap.ts";
import { strategicDefaults, validateStrategicSettings } from "../src/domains/strategic/settings.ts";

test("path and wildcard tokens normalize to comparable directories", () => {
  const wildcard = overlapTokens("抓取 /assets/*.js 和 /vuln 检查登录");
  const concrete = overlapTokens("分析 /assets/index-BgcBZbIS.js 的 API 与 /vuln");
  assert.ok(wildcard.has("/assets"));
  assert.ok(wildcard.has("/vuln"));
  assert.ok(concrete.has("/assets"));
  assert.ok(concrete.has("/assets/index-bgcbzbis.js"));
  assert.ok(concrete.has("/vuln"));
});

test("generic running seed intent blocks duplicate concrete directions but allows distinct methods", () => {
  const active = [
    {
      id: 2,
      state: "running",
      origin: "seed",
      summary: "完成任务目标：对天积商城 HeaSec Mall 进行漏洞挖掘（任务：目标 /vuln 提交流程）",
      activity: "抓取 /assets/index-BgcBZbIS.js 并枚举 /api/login",
    },
  ];
  const duplicate = detectIntentOverlap(
    { summary: "抓取 /vuln 和 /assets/*.js 提取 API 并检查登录/越权" },
    active,
  );
  assert.ok(duplicate.hard, "shared /vuln + /assets must be treated as overlap");
  assert.equal(duplicate.hard?.id, 2);
  assert.equal(duplicate.hard?.generic, true);

  const differentMethod = detectIntentOverlap(
    { summary: "对 /api/login 做 SQL 注入验证" },
    [
      {
        id: 7,
        state: "running",
        summary: "检查 /api/login 的越权访问",
        test_key: "login-idor",
      },
    ],
  );
  assert.equal(differentMethod.hard, undefined, "same endpoint with a different method should stay allowed");
  assert.ok(differentMethod.warnings.length >= 1);
});

test("paused intents only warn and exact resource extraction duplicates are hard-blocked", () => {
  const hit = detectIntentOverlap(
    { summary: "分析 /assets/index-BgcBZbIS.js 与 /assets/*.js 差异" },
    [
      {
        id: 9,
        state: "running",
        summary: "抓取 /assets/index-BgcBZbIS.js 并提取 API",
      },
    ],
  );
  assert.ok(hit.hard);

  const paused = detectIntentOverlap(
    { summary: "抓取 /assets/index-BgcBZbIS.js 并提取 API" },
    [{ id: 9, state: "paused", summary: "抓取 /assets/index-BgcBZbIS.js 并提取 API" }],
  );
  assert.equal(paused.hard, undefined);
  assert.ok(paused.warnings.some((warning) => warning.id === 9));
});

test("strategic round default is 180 seconds and accepts up to 300", () => {
  assert.equal(strategicDefaults.round_seconds, 180);
  const config = { ...strategicDefaults };
  assert.equal(validateStrategicSettings(config).round_seconds, 180);
  assert.equal(validateStrategicSettings({ ...config, round_seconds: 300 }).round_seconds, 300);
  assert.throws(() => validateStrategicSettings({ ...config, round_seconds: 301 }), /round_seconds/);
});
