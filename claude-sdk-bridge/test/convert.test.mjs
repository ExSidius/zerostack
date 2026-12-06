import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MessageAccumulator,
  classify,
  canon,
  configSignature,
  fixEvent,
  hostToolName,
  mergeRuns,
  sdkToolName,
  seedPrompt,
  sessionKey,
  thinkingOptions,
  toMcpResult,
  userBlocks,
} from "../convert.mjs";

const user = (content) => ({ role: "user", content });
const asst = (content) => ({ role: "assistant", content });
const toolUse = (id) => ({ type: "tool_use", id, name: "bash", input: { cmd: "ls" } });
const result = (id, text) => ({ type: "tool_result", tool_use_id: id, content: text });

test("tool names round-trip through the MCP prefix", () => {
  assert.equal(sdkToolName("bash"), "mcp__zs__bash");
  assert.equal(hostToolName("mcp__zs__bash"), "bash");
  assert.equal(hostToolName("other"), "other");
});

test("session key depends on system and first user message only", () => {
  const a = sessionKey("sys", [user("hi"), asst("x")]);
  assert.equal(a, sessionKey([{ type: "text", text: "sys" }], [user("hi")]));
  assert.notEqual(a, sessionKey("sys", [user("bye")]));
  assert.notEqual(a, sessionKey("other", [user("hi")]));
});

test("classify: extension with tool results is extend", () => {
  const first = [user("fix it")];
  const reply = asst([{ type: "text", text: "ok" }, toolUse("t1")]);
  const seen = [...mergeRuns(first).map(canon), canon(reply)];
  const next = [...first, asst([toolUse("t1")]), user([result("t1", "out")])];
  const c = classify(seen, next);
  assert.equal(c.kind, "extend");
  assert.equal(c.tail.length, 1);
  assert.equal(c.tail[0].content[0].tool_use_id, "t1");
});

test("classify: edited history or compaction diverges", () => {
  const seen = [canon(user("fix it")), canon(asst([toolUse("t1")]))];
  assert.equal(classify(seen, [user("summary"), asst([toolUse("t1")]), user("go")]).kind, "diverged");
  assert.equal(classify(seen, [user("fix it")]).kind, "diverged");
  assert.equal(classify(seen, [user("fix it"), asst([toolUse("t2")]), user("go")]).kind, "diverged");
});

test("mergeRuns joins split tool results", () => {
  const m = mergeRuns([user([result("a", "1")]), user([result("b", "2")])]);
  assert.equal(m.length, 1);
  assert.equal(canon(m[0]), "u:r:a|r:b");
});

test("userBlocks strips cache_control and non-user blocks", () => {
  const out = userBlocks([
    { type: "text", text: "x", cache_control: { type: "ephemeral" } },
    result("a", "1"),
  ]);
  assert.deepEqual(out, [{ type: "text", text: "x" }]);
});

test("seedPrompt flattens prior turns and keeps the last user message", () => {
  const out = seedPrompt([user("fix it"), asst([toolUse("t1")]), user([result("t1", "done"), { type: "text", text: "next" }])]);
  assert.match(out[0].text, /<conversation_so_far>/);
  assert.match(out[0].text, /tool call bash id=t1/);
  assert.match(out[1].text, /tool result id=t1\]\ndone/);
  assert.deepEqual(out[2], { type: "text", text: "next" });
});

test("toMcpResult maps text, images, errors and extra text", () => {
  const r = toMcpResult(
    {
      tool_use_id: "a",
      is_error: true,
      content: [
        { type: "text", text: "t" },
        { type: "image", source: { type: "base64", data: "AA", media_type: "image/png" } },
      ],
    },
    ["more"],
  );
  assert.deepEqual(r, {
    content: [
      { type: "text", text: "t" },
      { type: "image", data: "AA", mimeType: "image/png" },
      { type: "text", text: "more" },
    ],
    isError: true,
  });
});

test("thinkingOptions maps request thinking and effort", () => {
  assert.deepEqual(thinkingOptions({}), { thinking: { type: "disabled" } });
  assert.deepEqual(thinkingOptions({ thinking: { type: "adaptive" }, output_config: { effort: "high" } }), {
    thinking: { type: "adaptive", display: "summarized" },
    effort: "high",
  });
  assert.equal(thinkingOptions({ thinking: { type: "enabled", budget_tokens: 2048 } }).thinking.budgetTokens, 2048);
});

test("configSignature changes with tools and model", () => {
  const base = { model: "m", system: "s", tools: [{ name: "a", input_schema: {} }] };
  assert.equal(configSignature(base), configSignature({ ...base }));
  assert.notEqual(configSignature(base), configSignature({ ...base, model: "n" }));
  assert.notEqual(configSignature(base), configSignature({ ...base, tools: [] }));
});

test("fixEvent and MessageAccumulator rebuild a tool_use message with host names", () => {
  const acc = new MessageAccumulator();
  const events = [
    { type: "message_start", message: { id: "m", role: "assistant", content: [], usage: { input_tokens: 5 } } },
    { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "mcp__zs__bash", input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"cmd":' } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"ls"}' } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ].map(fixEvent);
  for (const e of events) acc.push(e);
  assert.equal(acc.message.stop_reason, "tool_use");
  assert.deepEqual(acc.message.content[0], { type: "tool_use", id: "t1", name: "bash", input: { cmd: "ls" } });
  assert.deepEqual(acc.message.usage, { input_tokens: 5, output_tokens: 7 });
});
