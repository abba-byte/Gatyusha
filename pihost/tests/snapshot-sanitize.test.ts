import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanJsonbText, stringifySnapshot, type SideSnapshot } from "../src/domains/sidequestions/store.ts";

test("checkpoint snapshot serialization drops NUL and lone surrogates instead of failing jsonb persistence", () => {
  assert.equal(cleanJsonbText("a\u0000b"), "ab");
  assert.equal(cleanJsonbText("ok\uD800tail"), "oktail");
  const snap: SideSnapshot = {
    parent: { taskId: 1, explorationId: 2, intentId: 3 },
    run_id: 4,
    version: 5,
    captured_at: "2026-12-23T00:00:00.000Z",
    model: { profile_id: 1, name: "fixture", format: "anthropic", model: "mock-1", identity: "fixture", streaming: false, window_tokens: 1000 },
    request: { systemPrompt: "hello\u0000world", messages: [{ role: "assistant", content: [{ type: "text", text: "tail\u0000" }] }] },
  };
  const text = stringifySnapshot(snap);
  assert.equal(text.includes("\\u0000"), false);
  const parsed = JSON.parse(text) as SideSnapshot;
  assert.equal(parsed.request.systemPrompt, "helloworld");
  assert.ok(JSON.stringify(parsed.request.messages).includes("tail"));
});

test("toJSON-injected escapes and tool-result-style payloads are made jsonb-safe", () => {
  const heap = "JAVA PROFILE 1.0.2\u0000\u0000\u0000\u0008";
  const snap: SideSnapshot = {
    parent: { taskId: 1, explorationId: 2 },
    run_id: 1,
    version: 1,
    captured_at: "2026-12-24T00:00:00.000Z",
    model: { profile_id: 1, name: "fixture", format: "anthropic", model: "mock-1", identity: "fixture", streaming: false, window_tokens: 1000 },
    // Provider JSON that already contains a pre-escaped \u0000 survives JSON.parse as a NUL:
    request: { systemPrompt: "x", messages: [{ role: "toolResult", content: [{ type: "text", text: heap }] }, { role: "assistant", content: JSON.parse('{"type":"text","text":"pre\\\\u0000escaped"}') }] },
  };
  const text = stringifySnapshot(snap);
  assert.equal(/\\u0000/i.test(text), false);
  assert.equal(text.includes("\u0000"), false);
  const parsed = JSON.parse(text) as SideSnapshot;
  assert.equal((parsed.request.messages[0] as any).content[0].text, "JAVA PROFILE 1.0.2\u0008");
});
