import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const locales = ["zh-CN", "en"];
const read = (p) => readFileSync(path.join(root, p), "utf8").replace(/\r\n/g, "\n");
const source = JSON.parse(read("src/locales/zh-CN.json"));
const articles = JSON.parse(read("src/content/user-guide.json"));
assert.deepEqual(
  source.guides,
  Object.fromEntries(articles.map((g) => [g.id, { title: g.title, keywords: g.keywords, content: g.content }])),
  "Update all language guides after changing the Chinese source",
);
const keys = Object.keys(source.messages).sort();
const variables = (s) => [...s.matchAll(/\{\{[^}]+\}\}/g)].map((m) => m[0]).sort();
const blocks = (s) => s.match(/```[\s\S]*?```/g) ?? [];
const targets = (s) => [...s.matchAll(/\]\(([^)]+)\)/g)].map((m) => m[1]);
const headings = (s) => [...s.matchAll(/^#{2,3} (.+)$/gm)];
const errors = [];
for (const locale of locales) {
  const data = JSON.parse(read(`src/locales/${locale}.json`));
  try {
    assert.deepEqual(Object.keys(data.messages).sort(), keys);
  } catch {
    errors.push(`${locale}: UI key set differs`);
  }
  for (const key of keys) {
    const value = data.messages[key];
    if (typeof value !== "string" || !value.trim()) {
      errors.push(`${locale}: empty text: ${key}`);
      continue;
    }
    try {
      assert.deepEqual(variables(value), variables(key));
    } catch {
      errors.push(`${locale}: placeholder mismatch: ${key}`);
    }
    if (/ZX[VQ]\s*\d{5}/i.test(value)) errors.push(`${locale}: translation token: ${key}`);
  }
  for (const [id, original] of Object.entries(source.guides)) {
    const translated = data.guides[id];
    if (!translated) {
      errors.push(`${locale}: missing guide ${id}`);
      continue;
    }
    try {
      assert.equal(headings(translated.content).length, headings(original.content).length);
      assert.deepEqual(blocks(translated.content), blocks(original.content));
      assert.deepEqual(targets(translated.content), targets(original.content));
    } catch (e) {
      errors.push(`${locale}: guide structure changed: ${id}: ${e.message}`);
    }
  }
}
function visit(directory) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const p = path.join(directory, entry.name);
    if (entry.isDirectory()) visit(p);
    else if (/\.(ts|tsx)$/.test(p) && !p.includes(".test.")) {
      const file = ts.createSourceFile(p, readFileSync(p, "utf8"), ts.ScriptTarget.Latest, true);
      function walk(n) {
        if (
          ts.isCallExpression(n) &&
          n.expression.getText(file) === "tr" &&
          n.arguments[0] &&
          ts.isStringLiteral(n.arguments[0]) &&
          !Object.hasOwn(source.messages, n.arguments[0].text)
        )
          errors.push(`Uncatalogued string in ${path.relative(root, p)}: ${n.arguments[0].text}`);
        ts.forEachChild(n, walk);
      }
      walk(file);
    }
  }
}
visit(path.join(root, "src"));
const legalRoot = path.join(root, "../pihost/resources/legal");
const legal = (p) => readFileSync(path.join(legalRoot, p), "utf8").replace(/\r\n/g, "\n");
const hash = (s) => createHash("sha256").update(s).digest("hex");
const original = legal("disclaimer.md"),
  manifest = JSON.parse(legal("translations.json"));
assert.equal(
  manifest.source_version,
  "2026-11-20." + hash(original),
  "Legal translations must be reviewed when Chinese source changes",
);
for (const locale of locales.slice(1)) {
  const content = legal(`disclaimer.${locale}.md`);
  assert.equal(manifest.translations[locale].content_hash, hash(content), `${locale}: legal translation hash mismatch`);
  assert.equal(headings(content).length, headings(original).length, `${locale}: legal sections missing`);
}
assert.equal(errors.length, 0, errors.join("\n"));
console.log(
  `i18n: ${locales.length} languages, ${keys.length} UI strings per language, ${Object.keys(source.guides).length} guides; placeholders, code blocks, links and legal versions verified.`,
);
