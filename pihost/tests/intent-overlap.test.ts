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

test("generic running seed intent warns instead of hard-blocking concrete decompositions", () => {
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
  assert.equal(duplicate.hard, undefined, "seed intent goal wording must not hard-block a concrete plan");
  assert.ok(duplicate.warnings.some((w) => w.id === 2 && w.generic));

  const sameKeyAsSeed = detectIntentOverlap(
    { summary: "另一个具体方向", test_key: "seed-goal" },
    [{ ...active[0]!, test_key: "seed-goal" }],
  );
  assert.ok(sameKeyAsSeed.hard, "exact test_key match on a seed intent still hard-blocks");
  assert.equal(sameKeyAsSeed.hard?.same_test_key, "seed-goal");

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

test("shared Chinese bigrams and shared origin host do not hard-block unrelated directions", () => {
  const active = [
    {
      id: 84,
      state: "running",
      summary: "检查 http://172.18.0.1:8081/api/login 的登录枚举与会话授权边界",
      activity: "在 http://172.18.0.1:8081/api/user/login 逐个测试参数与会话授权",
    },
  ];
  const candidate = detectIntentOverlap(
    { summary: "验证 http://172.18.0.1:8081/api/orders/172 的越权读取与资金字段篡改" },
    active,
  );
  assert.equal(candidate.hard, undefined, "origin host and Chinese bigrams must not block");
  const tokens = overlapTokens("访问 http://172.18.0.1:8081/api/orders 并检查");
  assert.ok(tokens.has("/api/orders"));
  assert.ok(![...tokens].some((token) => token.includes("172.18.0.1")));
});

test("same test_key or two shared concrete endpoints hard-blocks", () => {
  const sameKey = detectIntentOverlap(
    { summary: "另一段描述", test_key: "orders-idor" },
    [{ id: 12, state: "running", summary: "完全不同的字面表达", test_key: "orders-idor" }],
  );
  assert.ok(sameKey.hard);
  assert.equal(sameKey.hard?.same_test_key, "orders-idor");
  const twoPaths = detectIntentOverlap(
    { summary: "检查 /api/orders 与 /api/refunds 的并发问题" },
    [{ id: 13, state: "running", summary: "验证 /api/orders 与 /api/refunds 的边界" }],
  );
  assert.ok(twoPaths.hard);
});

test("shared task-context paths and scoring/report words do not hard-block distinct work", () => {
  const active = [
    { id: 1, state: "running", summary: "核对 /api/vulns/validate 的 vuln_type 与 vuln_url 参数，提交 finding 计分", test_key: "score-a" },
    { id: 2, state: "running", summary: "核对 /api/vulns/validate 的 vuln_type 与 params，提交 finding 计分", test_key: "score-b" },
    { id: 3, state: "running", summary: "核对 /api/vulns/validate 的 vuln_type 与 location，提交 finding 计分", test_key: "score-c" },
    { id: 4, state: "running", summary: "核对 /api/vulns/validate 的 vuln_type 与 vuln_url，提交 finding 计分", test_key: "score-d" },
    { id: 5, state: "running", summary: "核对 /api/vulns/validate 的 vuln_type 与 params，提交 finding 计分", test_key: "score-e" },
  ];
  const candidate = detectIntentOverlap(
    { summary: "核对 /api/vulns/validate 的 vuln_type、vuln_url、params 与 location，对 finding:2636 提交一次计分" },
    active,
  );
  assert.equal(candidate.hard, undefined, "task-wide scoring/report context must not hard-block a distinct target");
  assert.ok(candidate.warnings.some((w) => w.id === 1));
});

test("strategic round default is 240 seconds and accepts up to 300", () => {
  assert.equal(strategicDefaults.round_seconds, 240);
  const config = { ...strategicDefaults };
  assert.equal(validateStrategicSettings(config).round_seconds, 240);
  assert.equal(validateStrategicSettings({ ...config, round_seconds: 300 }).round_seconds, 300);
  assert.throws(() => validateStrategicSettings({ ...config, round_seconds: 301 }), /round_seconds/);
});

test("task 17 seed goal no longer hard-blocks login contract or actuator recon plans", () => {
  const seed = {
    id: 203,
    state: "running",
    origin: "seed",
    summary:
      "完成任务目标：对 http://172.18.0.1:8081/ （天积商城 HeaSec Mall，Java Spring Boot + Vue 前后端分离，含用户购物/商户管理/管理员后台三大模块及独立第三方支付系统\"天积宝\"）进行完整渗透测试，尽可能多地发现并验证漏洞，并在 http://172.18.0.1:8081/vuln 漏洞挖掘页面提交。系统共 17 种细分类型、34 个漏洞点（满分 6000 分）。\n" +
      "关键信息：\n- 漏洞提交页面 http://172.18.0.1:8081/vuln ，页面说明卡片里有账号密码说明，先读取该页面（含其前端 JS/接口）拿到提交格式与评分规则，再据此规划。\n" +
      "- 测试账号：heasecadmin（管理员）、maijia1 / maijia2（商户）、shanghu1 / shanghu2（商户），密码见 /vuln 页面说明。\n" +
      "- 技术栈：Spring Boot 后端 + Vue 前端分离，独立支付系统天积宝。\n" +
      "测试方向（覆盖 17 类细分类型，重点关注）：\n" +
      "1. 认证与会话：JWT/Token 伪造与弱密钥、越权（水平/垂直，商户互看、普通用户越权访问后台）、IDOR、默认口令/弱口令。\n" +
      "2. 注入：SQL 注入（搜索、排序、登录）、NoSQL、命令注入、SpEL/OGNL 表达式注入、模板注入。\n" +
      "6. 服务端：SSRF、XXE、反序列化（Shiro/Fastjson/Jackson）、Actuator/Swagger 等管理端点暴露、Spring Boot 常见 CVE、Log4j2。\n" +
      "要求：\n- 先侦察：目录/接口枚举、Swagger/Actuator、前端 JS 中提取 API 路径与隐藏参数、Vue 打包产物。\n" +
      "发现后按 /vuln 页面规则提交到漏洞挖掘页面，并用 report_finding 登记（带证据与 intent_id）。",
  };
  const loginContract = detectIntentOverlap(
    {
      summary:
        "对 http://172.18.0.1:8081 的 5 个已知测试账号（heasecadmin/maijia1/maijia2/shanghu1/shanghu2，密码取值以 /vuln 页面说明卡片及 assets/VulnView-DWayzq_8.js 中提取的为准）完成一次最小登录契约确认：先定位真实登录接口与请求字段（从 /assets/*.js 提取 /api/ 认证路径），再用每个账号各尝试一次登录，记录成功响应中的 token/session 形态与角色字段，保存可复用会话供后续越权/IDOR/业务逻辑意图使用；若登录失败只记录一次原因与真实响应，不暴力枚举口令。",
      test_key: "172.18.0.1:8081|auth_login|5_accounts|token_shape",
    },
    [seed],
  );
  assert.equal(loginContract.hard, undefined, "login contract recon must not be blocked by the seed goal");
  assert.ok(loginContract.warnings.some((w) => w.id === 203));

  const actuatorRecon = detectIntentOverlap(
    {
      summary:
        "对 http://172.18.0.1:8081 已确认未授权暴露的 Spring Boot Actuator 端点做全量敏感信息采集与利用评估：逐一读取 /actuator、/actuator/env（含 spring.datasource、JWT 密钥、第三方支付 appkey）、/actuator/mappings（完整 API 路由矩阵，作为后续接口清单来源）、/actuator/heapdump、/actuator/configprops、/actuator/loggers、/actuator/httptrace、/actuator/scheduledtasks，从中提取密钥/凭据/数据库连接/内部路径，并把 mappings 中的 /api/ 路由整理为可测试接口矩阵，报告信息泄露类漏洞。",
      test_key: "172.18.0.1:8081|actuator|sensitive_endpoints|anon",
    },
    [seed],
  );
  assert.equal(actuatorRecon.hard, undefined, "actuator recon must not be blocked by the seed goal");
  assert.ok(actuatorRecon.warnings.some((w) => w.id === 203));
});
