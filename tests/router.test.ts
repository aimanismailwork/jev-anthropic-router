import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractFeatures } from "../src/features.js";
import { NoEligibleModelError, parseRoutedModel } from "../src/router.js";
import type { MessagesRequest } from "../src/types.js";
import { answers, FakeJudge, oneHot, testRouter } from "./helpers.js";

const ask = (content: string, extra: Partial<MessagesRequest> = {}): MessagesRequest => ({
  model: "jev-auto",
  max_tokens: 64_000,
  messages: [{ role: "user", content }],
  ...extra,
});

describe("parseRoutedModel", () => {
  it("routes jev-auto and tier-capped names, and passes everything else through", () => {
    assert.deepEqual(parseRoutedModel("jev-auto"), { ceiling: undefined });
    assert.deepEqual(parseRoutedModel("jev-auto-sonnet"), { ceiling: "sonnet" });
    assert.equal(parseRoutedModel("jev-auto-gpt"), undefined);
    assert.equal(parseRoutedModel("claude-opus-5-5"), undefined);
    assert.equal(parseRoutedModel(undefined), undefined);
  });
});

describe("Router.route", () => {
  it("sends easy work to Haiku at low effort and hard work to a stronger model", async () => {
    const router = testRouter(new FakeJudge(state => (state.latest_user_message === "hi" ? answers() : answers({ reasoning: oneHot(3, 5) }))));
    const easy = await router.route(ask("hi"));
    assert.equal(easy.model, "claude-haiku-5-5");
    assert.equal(easy.effort, "low");
    const hard = await router.route(ask("Design a lock-free MPMC queue"));
    assert.equal(hard.model, "claude-opus-5-5");
    assert.equal(hard.effort, "high");
  });

  it("caps the tier at the request's ceiling", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(4, 5) })));
    const decision = await router.route(ask("Port SQLite's planner to Rust"), { ceiling: "sonnet" });
    assert.equal(decision.tier, "sonnet");
    assert.equal(decision.required, "sonnet");
    assert.ok(decision.reasons.includes("capped at ceiling sonnet"));
  });

  it("only uses models that accept forced tool_choice, and says when that constrains the route", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(3, 5) })));
    const decision = await router.route(ask("Extract the invoice", { tool_choice: { type: "tool", name: "record" } }));
    assert.equal(decision.model, "claude-haiku-5-5");
    assert.equal(decision.required, "opus");
    assert.equal(decision.constrained, true);
  });

  it("sends between_tools requests only to Sonnet", async () => {
    const router = testRouter(new FakeJudge(() => answers()));
    const decision = await router.route(ask("Summarize this", { thinking: { type: "between_tools" } }));
    assert.equal(decision.model, "claude-sonnet-5-5");
  });

  it("rejects a request no model within the ceiling can serve", async () => {
    const router = testRouter(new FakeJudge());
    await assert.rejects(
      router.route(ask("Summarize this", { thinking: { type: "between_tools" } }), { ceiling: "haiku" }),
      NoEligibleModelError,
    );
  });

  it("keeps a client-set effort and leaves output_config untouched", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(2, 5) })));
    const request = ask("Debug this", { output_config: { effort: "max", format: { type: "json_schema" } } });
    const decision = await router.route(request);
    assert.equal(decision.effort, "max");
    assert.equal(decision.effortSource, "client");
    assert.deepEqual(router.apply(request, decision).output_config, request.output_config);
  });

  it("sets effort without dropping other output_config fields", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(2, 5) })));
    const request = ask("Debug this", { output_config: { format: { type: "json_schema" } } });
    const applied = router.apply(request, await router.route(request));
    assert.equal(applied.model, "claude-sonnet-5-5");
    assert.deepEqual(applied.output_config, { format: { type: "json_schema" }, effort: "high" });
    assert.equal(request.model, "jev-auto");
  });

  it("caps effort for a small max_tokens budget", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(3, 5) })));
    const decision = await router.route(ask("Prove it", { max_tokens: 1_000 }));
    assert.equal(decision.effort, "low");
  });

  it("falls back when Jev is unavailable, preferring the configured fallback model", async () => {
    const router = testRouter(new FakeJudge(() => new Error("connect ECONNREFUSED")));
    const decision = await router.route(ask("anything"));
    assert.equal(decision.fallback, true);
    assert.equal(decision.model, "claude-sonnet-5-5");
    assert.match(decision.reasons[0] ?? "", /^jev_unavailable: connect ECONNREFUSED/);

    const constrained = await router.route(ask("anything", { thinking: { type: "disabled" } }));
    assert.equal(constrained.model, "claude-haiku-5-5");
  });

  it("applies the configured minimum tier", async () => {
    const router = testRouter(new FakeJudge(() => answers()), { minTier: "sonnet" });
    assert.equal((await router.route(ask("hi"))).model, "claude-sonnet-5-5");
  });

  it("escalates one tier at a time and stops at the ceiling", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(1, 5) })));
    const request = ask("Summarize this report");
    const features = extractFeatures(request);
    const first = await router.route(request, { ceiling: "opus" });
    const second = router.escalate(first, features, "incomplete");
    const third = second && router.escalate(second, features, "incomplete");
    assert.deepEqual([first.tier, second?.tier, third?.tier], ["haiku", "sonnet", "opus"]);
    assert.equal(third && router.escalate(third, features, "incomplete"), undefined);
  });
});
