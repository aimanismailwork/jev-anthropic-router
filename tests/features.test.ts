import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildJevState, extractFeatures, truncateMiddle } from "../src/features.js";
import type { MessagesRequest } from "../src/types.js";

const toolLoop: MessagesRequest = {
  model: "jev-auto",
  max_tokens: 4_096,
  system: "You are a coding agent.",
  tools: [{ name: "run_tests", description: "Run the test suite" }],
  messages: [
    { role: "user", content: "Fix the failing date parser test." },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "", signature: "sig" },
        { type: "tool_use", id: "t1", name: "run_tests", input: { path: "tests/date.test.ts" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "1 failing: expected 2026-01-01" }] },
  ],
};

describe("extractFeatures", () => {
  it("recognizes a tool-result continuation and the user request behind it", () => {
    const features = extractFeatures(toolLoop);
    assert.equal(features.isContinuation, true);
    assert.equal(features.latestUserText, "Fix the failing date parser test.");
    assert.equal(features.toolCount, 1);
  });

  it("keys a conversation by its opening, so later turns share the key", () => {
    const opening = extractFeatures({ ...toolLoop, messages: toolLoop.messages.slice(0, 1) });
    const later = extractFeatures(toolLoop);
    const other = extractFeatures({ ...toolLoop, messages: [{ role: "user", content: "Write a haiku." }] });
    assert.equal(opening.conversationKey, later.conversationKey);
    assert.notEqual(opening.conversationKey, other.conversationKey);
  });

  it("reads the constraints that limit which models can serve the request", () => {
    const features = extractFeatures({
      ...toolLoop,
      tool_choice: { type: "tool", name: "run_tests" },
      thinking: { type: "disabled" },
      output_config: { effort: "low", format: { type: "json_schema" } },
    });
    assert.equal(features.forcedToolChoice, true);
    assert.equal(features.thinkingType, "disabled");
    assert.equal(features.clientEffort, "low");
    assert.equal(extractFeatures({ ...toolLoop, tool_choice: { type: "auto" } }).forcedToolChoice, false);
  });
});

describe("buildJevState", () => {
  it("sends prior turns, tools and attachment counts but never media bytes", () => {
    const state = buildJevState({
      model: "jev-auto",
      messages: [
        { role: "user", content: "Earlier question" },
        { role: "assistant", content: "Earlier answer" },
        {
          role: "user",
          content: [
            { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgoAAAANSUhEUg" } },
            { type: "text", text: "What does this chart show?" },
          ],
        },
      ],
      tools: [{ name: "search", description: "Search the web" }],
    });
    assert.equal(state.latest_user_message, "[image]\nWhat does this chart show?");
    assert.deepEqual(state.conversation, [
      { role: "user", text: "Earlier question" },
      { role: "assistant", text: "Earlier answer" },
    ]);
    assert.deepEqual(state.tools_available, ["search: Search the web"]);
    assert.deepEqual(state.attachments, { images: 1, documents: 0 });
    assert.doesNotMatch(JSON.stringify(state), /iVBORw0KGgo/);
    assert.equal("system_prompt" in state, false);
  });

  it("keeps the head and tail of a very long message", () => {
    const text = `INSTRUCTION ${"x".repeat(50_000)} QUESTION`;
    const kept = truncateMiddle(text, 1_000);
    assert.ok(kept.length <= 1_000);
    assert.match(kept, /^INSTRUCTION/);
    assert.match(kept, /QUESTION$/);
    assert.match(kept, /characters omitted/);
  });
});
