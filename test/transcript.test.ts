import { test } from "node:test";
import assert from "node:assert/strict";
import { Transcript } from "../src/transcript";
import type { OmniMessage } from "../src/client";

const msg = (type: string, payload: Record<string, any>, extra: Partial<OmniMessage> = {}): OmniMessage => ({
  type,
  payload,
  ...extra,
});

test("history renders main-session messages, skips harness/origin/internal records", () => {
  const t = new Transcript();
  t.applyHistory([
    msg("model_msg", { type: "text", role: "user", text: "你好" }),
    msg("model_msg", { type: "text", role: "user", text: "[context_summary] 内部" }),
    msg("model_msg", { type: "text", role: "user", text: "钩子注入", sender: "harness" }),
    msg("model_msg", { type: "text", role: "assistant", text: "你好，有什么可以帮你？" }),
    msg("model_msg", { type: "tool_call", role: "assistant", name: "read_file", arguments: '{"path":"a.ts"}', tool_call_id: "tc1" }),
    msg("model_msg", { type: "tool_call_output", role: "user", output: "content", tool_call_id: "tc1" }),
    msg("model_msg", { type: "text", role: "assistant", text: "子代理消息" }, { origin: ["child-1"] }),
    msg("model_msg", { type: "thinking", role: "assistant", thinking: "思考" }),
    msg("session_meta", { session_id: "s1" }),
  ]);
  const snap = t.snapshot();
  assert.equal(snap.items.length, 3);
  assert.deepEqual(
    snap.items.map((i) => [i.kind, i.text]),
    [
      ["user", "你好"],
      ["assistant", "你好，有什么可以帮你？"],
      ["tool", '{"path":"a.ts"}'],
    ],
  );
  assert.equal(snap.items[2]!.name, "read_file");
  assert.equal(snap.items[2]!.done, true);
});

test("streaming partial text is replaced by the complete text (no duplicate)", () => {
  const t = new Transcript();
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "start", text: "" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "Hel" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "lo" }));
  let snap = t.snapshot();
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0]!.text, "Hello");
  assert.equal(snap.items[0]!.streaming, true);
  t.applyMessage(msg("model_msg", { type: "text", role: "assistant", text: "Hello!" }));
  snap = t.snapshot();
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0]!.text, "Hello!");
  assert.equal(snap.items[0]!.streaming, false);
});

test("a second assistant turn after the first starts a new item", () => {
  const t = new Transcript();
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "start", text: "" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "first" }));
  t.applyMessage(msg("model_msg", { type: "text", role: "assistant", text: "first" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "start", text: "" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "second" }));
  t.applyMessage(msg("model_msg", { type: "text", role: "assistant", text: "second" }));
  assert.deepEqual(
    t.snapshot().items.map((i) => i.text),
    ["first", "second"],
  );
});

test("streaming tool call is finalized by the complete tool_call and marked done by output", () => {
  const t = new Transcript();
  t.applyMessage(msg("model_msg", { type: "partial_tool_call", role: "assistant", event_type: "start", name: "exec_command", arguments: '{"cmd":', tool_call_id: "tc9" }));
  t.applyMessage(msg("model_msg", { type: "partial_tool_call", role: "assistant", event_type: "delta", arguments: '"ls"}', tool_call_id: "tc9" }));
  let snap = t.snapshot();
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0]!.kind, "tool");
  assert.equal(snap.items[0]!.text, '{"cmd":"ls"}');
  t.applyMessage(msg("model_msg", { type: "tool_call", role: "assistant", name: "exec_command", arguments: '{"cmd":"ls"}', tool_call_id: "tc9" }));
  snap = t.snapshot();
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0]!.streaming, false);
  t.applyMessage(msg("model_msg", { type: "tool_call_output", role: "user", output: "ok", tool_call_id: "tc9" }));
  assert.equal(t.snapshot().items[0]!.done, true);
});

test("thinking partials and complete message merge", () => {
  const t = new Transcript();
  t.applyMessage(msg("model_msg", { type: "partial_thinking", role: "assistant", event_type: "start", thinking: "" }));
  t.applyMessage(msg("model_msg", { type: "partial_thinking", role: "assistant", event_type: "delta", thinking: "先想" }));
  t.applyMessage(msg("model_msg", { type: "thinking", role: "assistant", thinking: "先想想" }));
  const snap = t.snapshot();
  assert.equal(snap.items.length, 1);
  assert.equal(snap.items[0]!.kind, "thinking");
  assert.equal(snap.items[0]!.text, "先想想");
});

test("items carry rev on changed content and generation on history reset", () => {
  const t = new Transcript();
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "start", text: "" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "a" }));
  const first = t.snapshot();
  const gen = first.generation;
  assert.equal(first.items[0]!.rev, 1);
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "b" }));
  const second = t.snapshot();
  assert.equal(second.items[0]!.rev, 2);
  assert.equal(second.generation, gen);
  t.applyHistory([msg("model_msg", { type: "text", role: "user", text: "hi" })]);
  const third = t.snapshot();
  assert.equal(third.generation, gen + 1);
  assert.equal(third.items[0]!.rev, undefined);
});

test("server events: task_state, approvals, title and resync", () => {
  const t = new Transcript();
  t.applyServerEvent({ type: "task_state", state: "running" });
  assert.equal(t.snapshot().running, true);
  t.applyServerEvent({
    type: "approval_request",
    toolCall: msg("model_msg", { type: "tool_call", name: "write_file", arguments: '{"path":"x"}', tool_call_id: "tc2" }),
  });
  let snap = t.snapshot();
  assert.equal(snap.pendingApprovals.length, 1);
  assert.equal(snap.pendingApprovals[0]!.toolCallId, "tc2");
  assert.equal(snap.pendingApprovals[0]!.name, "write_file");

  t.resolveApproval("tc2");
  assert.equal(t.snapshot().pendingApprovals.length, 0);

  t.applyServerEvent({ type: "approval_request", toolCall: msg("model_msg", { type: "tool_call", name: "write_file", arguments: "{}", tool_call_id: "tc3" }) });
  t.applyServerEvent({ type: "task_state", state: "idle" });
  snap = t.snapshot();
  assert.equal(snap.running, false);
  assert.equal(snap.pendingApprovals.length, 0);

  t.applyServerEvent({ type: "session_title", sessionId: "s1", title: "新标题" });
  assert.equal(t.snapshot().title, "新标题");
  assert.equal(t.applyServerEvent({ type: "resync_required" }), "resync");
});

test("history produces a per-round stats item with tokens, cost inputs and generation speed", () => {
  const t = new Transcript();
  t.applyHistory([
    msg("model_msg", { type: "text", role: "user", text: "看看" }, { timestamp: "2026-12-18T12:00:00.000Z" }),
    msg("event_msg", { type: "request_begin", endpoint: { model: "deepseek-flash" } }, { timestamp: "2026-12-18T12:00:01.000Z" }),
    msg("model_msg", { type: "text", role: "assistant", text: "好" }, { timestamp: "2026-12-18T12:00:01.500Z" }),
    msg(
      "event_msg",
      { type: "token_usage", session: { cache_read: 100, cache_write: 50, output: 40, total: 190 }, request: { cache_read: 100, cache_write: 50, output: 40, total: 190 } },
      { timestamp: "2026-12-18T12:00:02.000Z" },
    ),
    msg("event_msg", { type: "request_end", status: "completed" }, { timestamp: "2026-12-18T12:00:03.000Z" }),
    msg("model_msg", { type: "text", role: "user", text: "再来" }, { timestamp: "2026-12-18T12:00:04.000Z" }),
  ]);
  const items = t.snapshot().items;
  assert.deepEqual(items.map((i) => i.kind), ["user", "assistant", "stats", "user"]);
  const stats = items[2]!.stats!;
  assert.equal(stats.tokens, 190);
  assert.equal(stats.cacheRead, 100);
  assert.equal(stats.cacheWrite, 50);
  assert.equal(stats.output, 40);
  assert.equal(stats.tps, 20);
  assert.equal(stats.model, "deepseek-flash");
});

test("live task_state idle settles round stats, compaction usage is excluded", () => {
  const t = new Transcript();
  t.applyServerEvent({ type: "task_state", state: "running" });
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "start", text: "" }, { timestamp: "2026-12-18T12:00:00.000Z" }));
  t.applyMessage(msg("model_msg", { type: "partial_text", role: "assistant", event_type: "delta", text: "hi" }, { timestamp: "2026-12-18T12:00:00.100Z" }));
  t.applyMessage(msg("event_msg", { type: "request_begin", endpoint: { model: "m1" } }, { timestamp: "2026-12-18T12:00:00.000Z" }));
  t.applyMessage(msg("event_msg", { type: "token_usage", session: {}, request: { cache_read: 10, cache_write: 5, output: 30, total: 45 } }, { timestamp: "2026-12-18T12:00:01.500Z" }));
  t.applyMessage(msg("event_msg", { type: "request_end", status: "completed" }, { timestamp: "2026-12-18T12:00:02.000Z" }));
  // 压缩期间的请求与用量不计入本轮
  t.applyMessage(msg("event_msg", { type: "compaction_begin", reason: "auto", mode: "summarize", context: 45, turns: 1 }, { timestamp: "2026-12-18T12:00:02.100Z" }));
  t.applyMessage(msg("event_msg", { type: "request_begin", endpoint: { model: "m1" } }, { timestamp: "2026-12-18T12:00:02.200Z" }));
  t.applyMessage(msg("event_msg", { type: "token_usage", session: {}, request: { cache_read: 999, cache_write: 999, output: 999, total: 2997 } }, { timestamp: "2026-12-18T12:00:02.500Z" }));
  t.applyMessage(msg("event_msg", { type: "request_end", status: "completed" }, { timestamp: "2026-12-18T12:00:02.700Z" }));
  t.applyMessage(msg("event_msg", { type: "compaction_end", reason: "auto", mode: "summarize", status: "completed" }, { timestamp: "2026-12-18T12:00:02.800Z" }));
  t.applyServerEvent({ type: "task_state", state: "idle" });
  const items = t.snapshot().items;
  assert.deepEqual(items.map((i) => i.kind), ["assistant", "stats"]);
  assert.equal(items[1]!.stats!.tokens, 45);
  assert.equal(items[1]!.stats!.tps, 15);
});
