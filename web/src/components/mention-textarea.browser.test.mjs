/** Run explicitly with GATYUSHA_MENTION_BROWSER_TESTS=1; no server or model is contacted. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { chromium } from "../../../pihost/node_modules/playwright-core/index.mjs";

const enabled = process.env.GATYUSHA_MENTION_BROWSER_TESTS === "1";
const require = createRequire(new URL("../../package.json", import.meta.url));
const web = fileURLToPath(new URL("../../", import.meta.url));
const executablePath =
  process.env.GATYUSHA_TEST_BROWSER ||
  [
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
  ].find(existsSync);
const record = (kind = "finding", id = 7, label = "fixture record") => ({
  kind,
  id,
  label,
  description: "local fixture",
});

test("real mention component isolates failures, retries, preserves input and keeps locale-independent references", {
  skip: !enabled,
  timeout: 90000,
}, async (t) => {
  const { outputFiles } = await require("esbuild").build({
    stdin: {
      contents: `
      import React from 'react';import {createRoot} from 'react-dom/client';
      import {MentionTextarea} from './src/components/mention-textarea';
      import {uiI18n,loadLanguage} from './src/lib/i18n/core';
      import {mentionKinds} from './src/lib/chat-mentions';
      window.setLanguage=async locale=>{await loadLanguage(locale);await uiI18n.changeLanguage(locale)};
      window.kinds=()=>mentionKinds.map(item=>({kind:item.kind,label:item.label,canonicalLabel:item.canonicalLabel}));
      window.outerEnter=0;window.siblingClicks=0;
      function Fixture(){const[value,setValue]=React.useState('');return <>
        <button id="sibling" onClick={()=>window.siblingClicks++}>sibling navigation</button>
        <MentionTextarea inputGroup value={value} onValueChange={setValue} onKeyDown={event=>{if(event.key==='Enter')window.outerEnter++}}/>
      </>}
      createRoot(document.getElementById('app')).render(<Fixture/>);
    `,
      loader: "tsx",
      resolveDir: web,
    },
    absWorkingDir: web,
    bundle: true,
    write: false,
    jsx: "automatic",
    tsconfig: web + "tsconfig.json",
    define: { "process.env.NODE_ENV": '"production"', "process.env": "{}" },
    logLevel: "error",
    plugins: [
      {
        name: "controlled-render-failure",
        setup(build) {
          build.onLoad({ filter: /[\\/]ui[\\/]badge\.tsx$/ }, (args) => ({
            loader: "tsx",
            resolveDir: fileURLToPath(new URL("./ui/", import.meta.url)),
            contents: readFileSync(args.path, "utf8").replace(
              'const Comp = asChild ? Slot.Root : "span"',
              'if (window.__mentionBadgeFailure && typeof props.children === "string") throw new Error("controlled candidate render failure"); const Comp = asChild ? Slot.Root : "span"',
            ),
          }));
        },
      },
    ],
  });
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  async function mount(responder) {
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } }),
      errors = [],
      calls = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route("http://localhost/**", async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === "/api/chat/mentions") {
        calls.push(url);
        const answer = await responder(url, calls.length);
        if (answer.delay) await new Promise((resolve) => setTimeout(resolve, answer.delay));
        await route
          .fulfill(
            answer.raw !== undefined
              ? { status: answer.status ?? 200, contentType: "application/json", body: answer.raw }
              : { status: answer.status ?? 200, json: answer.page },
          )
          .catch((error) => {
            if (!route.request().failure()) throw error;
          });
      } else await route.fulfill({ contentType: "text/html", body: '<div id="app"></div>' });
    });
    await page.goto("http://localhost/");
    await page.addScriptTag({ content: outputFiles[0].text });
    await page.locator("textarea").waitFor();
    await page.evaluate(() => {
      window.initialInput = document.querySelector("textarea");
    });
    return { page, errors, calls };
  }
  async function assertInput(page, value) {
    assert.equal(await page.locator("textarea").inputValue(), value);
    assert.equal(await page.evaluate(() => document.querySelector("textarea") === window.initialInput), true);
  }
  try {
    await t.test(
      "malformed envelope, null list, invalid row, invalid JSON and HTTP failure recover locally",
      async () => {
        for (const answer of [
          { page: { mentions: [] } },
          { page: { items: null } },
          { page: { items: [{ ...record(), label: { bad: true } }] } },
          { raw: "not JSON" },
          { status: 500, page: { error: "controlled failure" } },
        ]) {
          let healthy = false;
          const { page, errors } = await mount(() => (healthy ? { page: { items: [record()] } } : answer));
          try {
            await page.locator("textarea").fill("keep draft @");
            await page.getByRole("option", { name: "漏洞", exact: true }).click();
            await page.getByRole("alert").waitFor();
            await assertInput(page, "keep draft @漏洞 ");
            assert.equal(await page.getByRole("option").count(), 0);
            assert.equal(
              await page.locator("textarea").evaluate((input) => input.selectionStart),
              "keep draft @漏洞 ".length,
            );
            healthy = true;
            await page.getByRole("button", { name: "重试", exact: true }).click();
            await page.getByRole("option", { name: /fixture record/ }).waitFor();
            await assertInput(page, "keep draft @漏洞 ");
            await page.getByRole("option", { name: /fixture record/ }).click();
            await assertInput(page, "keep draft @[漏洞#7 fixture record] ");
            assert.deepEqual(errors, []);
          } finally {
            await page.close();
          }
        }
      },
    );
    await t.test(
      "all nine categories, typed asset aggregation, empty pages and keyboard selection remain usable",
      async () => {
        const { page, errors, calls } = await mount((url) => ({
          page: {
            items:
              url.searchParams.get("q") === "empty"
                ? []
                : [
                    record(
                      url.searchParams.get("kind") === "asset" ? "ip" : url.searchParams.get("kind"),
                      7,
                      "record " + url.searchParams.get("kind"),
                    ),
                  ],
          },
        }));
        try {
          const kinds = await page.evaluate(() => window.kinds());
          for (const kind of kinds) {
            await page.locator("textarea").fill("@");
            assert.equal(await page.getByRole("option").count(), 9);
            await page.getByRole("option", { name: kind.label, exact: true }).click();
            await page.getByRole("option", { name: /record / }).waitFor();
            await page.locator("textarea").press("Enter");
            const canonical = kind.kind === "asset" ? "IP" : kind.canonicalLabel;
            await assertInput(page, `@[${canonical}#7 record ${kind.kind}] `);
          }
          assert.equal(calls.length, 9);
          await page.locator("textarea").fill("@漏洞 empty");
          await page.getByText("没有匹配记录，请更换名称、地址或 ID").waitFor();
          await page.locator("textarea").press("Escape");
          assert.equal(await page.getByRole("listbox").count(), 0);
          await assertInput(page, "@漏洞 empty");
          await page.locator("textarea").fill("@");
          await page.locator("textarea").press("ArrowDown");
          await page.locator("textarea").press("Enter");
          await page.getByRole("option", { name: /record asset/ }).waitFor();
          await page.locator("textarea").press("Tab");
          await assertInput(page, "@[IP#7 record asset] ");
          assert.equal(await page.evaluate(() => window.outerEnter), 0);
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      },
    );
    await t.test(
      "pagination failure retains earlier rows; retry deduplicates pages and reaches the end",
      async () => {
        let fail = true;
        const { page, errors } = await mount((url) => ({
          page: !url.searchParams.get("cursor")
            ? { items: [record("finding", 1, "first")], next_cursor: "p2" }
            : fail
              ? { items: { bad: true } }
              : {
                  items: [
                    record("finding", 1, "first"),
                    record("finding", 2, "second"),
                    record("finding", 2, "second"),
                  ],
                  next_cursor: "p3",
                },
        }));
        try {
          await page.locator("textarea").fill("@漏洞 ");
          await page.getByRole("option", { name: /first/ }).waitFor();
          await page.locator("textarea").press("ArrowDown");
          await page.getByRole("alert").waitFor();
          assert.equal(await page.getByRole("option").count(), 1);
          await assertInput(page, "@漏洞 ");
          fail = false;
          await page.getByRole("button", { name: "加载失败，点击重试" }).click();
          await page.getByRole("option", { name: /second/ }).waitFor();
          assert.equal(await page.getByRole("option").count(), 2);
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
        const empty = await mount((url) => ({
          page: url.searchParams.get("cursor") ? { items: [] } : { items: [record()], next_cursor: "end" },
        }));
        try {
          await empty.page.locator("textarea").fill("@漏洞 ");
          await empty.page.getByRole("option").waitFor();
          await empty.page.locator("textarea").press("ArrowDown");
          await empty.page.getByText("已显示全部 1 条").waitFor();
          assert.equal(await empty.page.getByRole("option").count(), 1);
          assert.deepEqual(empty.errors, []);
        } finally {
          await empty.page.close();
        }
      },
    );
    await t.test("changing a query cancels both initial and paginated stale results", async () => {
      const { page, errors } = await mount((url) => {
        const q = url.searchParams.get("q"),
          cursor = url.searchParams.get("cursor"),
          kind = url.searchParams.get("kind");
        return {
          delay: q === "old" || cursor ? 450 : 0,
          page: cursor
            ? { items: [record("finding", 8, "late page")] }
            : { items: [record(kind, 7, q || "initial")], ...(q === "pages" ? { next_cursor: "late" } : {}) },
        };
      });
      try {
        let start = page.waitForRequest((request) => request.url().includes("q=old"));
        await page.locator("textarea").fill("@漏洞 old");
        await start;
        await page.locator("textarea").fill("@漏洞 new");
        await page.getByRole("option", { name: /new/ }).waitFor();
        await page.waitForTimeout(500);
        assert.equal(await page.getByRole("option", { name: /old/ }).count(), 0);
        await page.locator("textarea").fill("@漏洞 pages");
        await page.getByRole("option", { name: /pages/ }).waitFor();
        start = page.waitForRequest((request) => request.url().includes("cursor=late"));
        await page.locator("textarea").press("ArrowDown");
        await start;
        await page.locator("textarea").fill("@接口 current");
        await page.getByRole("option", { name: /current/ }).waitFor();
        await page.waitForTimeout(500);
        assert.equal(await page.getByRole("option").count(), 1);
        assert.equal(await page.getByRole("option", { name: /late page/ }).count(), 0);
        assert.deepEqual(errors, []);
      } finally {
        await page.close();
      }
    });
    await t.test(
      "a controlled candidate render failure keeps input, caret and sibling navigation mounted",
      async () => {
        const { page, errors } = await mount(() => ({ page: { items: [record()] } }));
        try {
          await page.evaluate(() => {
            window.__mentionBadgeFailure = true;
          });
          await page.locator("textarea").fill("preserved draft @漏洞 ");
          await page.getByText("引用候选显示异常，输入内容已保留").waitFor();
          await assertInput(page, "preserved draft @漏洞 ");
          assert.equal(
            await page.locator("textarea").evaluate((input) => input.selectionStart),
            "preserved draft @漏洞 ".length,
          );
          await page.evaluate(() => {
            window.__mentionBadgeFailure = false;
          });
          await page.getByRole("button", { name: "重试", exact: true }).click();
          await page.getByRole("option").waitFor();
          await assertInput(page, "preserved draft @漏洞 ");
          await page.locator("#sibling").click();
          assert.equal(await page.evaluate(() => window.siblingClicks), 1);
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      },
    );
    await t.test(
      "both UI languages keep the stable Chinese wire token and translated selection badge",
      async () => {
        const { page, errors } = await mount(() => ({ page: { items: [record()] } }));
        try {
          for (const locale of ["zh-CN", "en"]) {
            await page.evaluate((locale) => window.setLanguage(locale), locale);
            const finding = await page.evaluate(() => window.kinds()[0]);
            await page.locator("textarea").fill("@");
            await page.getByRole("option", { name: finding.label, exact: true }).click();
            await page.getByRole("option", { name: /fixture record/ }).click();
            await assertInput(page, "@[漏洞#7 fixture record] ");
            assert.equal(await page.getByTitle(`${finding.label} #7 · fixture record`).count(), 1);
          }
          assert.deepEqual(errors, []);
        } finally {
          await page.close();
        }
      },
    );
  } finally {
    await browser.close();
  }
});
