import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { extractFeatures } from "../src/features.js";
import { applyPin, continuationDecision, StickyStore } from "../src/sticky.js";
import type { MessagesRequest } from "../src/types.js";
import { answers, FakeJudge, oneHot, testRouter } from "./helpers.js";

const request: MessagesRequest = { model: "jev-auto", max_tokens: 64_000, messages: [{ role: "user", content: "next question" }] };

describe("StickyStore", () => {
  it("expires pins after the TTL and evicts the least recently used", () => {
    let now = 0;
    const store = new StickyStore({ maxEntries: 2, ttlMs: 100, now: () => now });
    const pin = { model: "claude-haiku-5-5", tier: "haiku", effort: "low" } as const;
    store.set("a", pin);
    store.set("b", pin);
    assert.deepEqual(store.get("a"), pin);
    store.set("c", pin);
    assert.equal(store.get("b"), undefined);
    assert.deepEqual(store.get("a"), pin);
    now = 150;
    assert.equal(store.get("a"), undefined);
  });
});

describe("applyPin", () => {
  it("never moves a conversation down a tier or lowers its effort", async () => {
    const router = testRouter(new FakeJudge(() => answers()));
    const features = extractFeatures(request);
    const easy = await router.route(request);
    const { decision, status } = applyPin(easy, { model: "claude-opus-5-5", tier: "opus", effort: "high" }, router, features);
    assert.equal(status, "held");
    assert.equal(decision.model, "claude-opus-5-5");
    assert.equal(decision.effort, "high");
  });

  it("moves up when a new turn needs a stronger model", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(3, 5) })));
    const features = extractFeatures(request);
    const hard = await router.route(request);
    const { decision, status } = applyPin(hard, { model: "claude-haiku-5-5", tier: "haiku", effort: "low" }, router, features);
    assert.equal(status, "upgrade");
    assert.equal(decision.model, "claude-opus-5-5");
  });

  it("raises effort on the pinned model when the same tier needs more", async () => {
    const router = testRouter(new FakeJudge(() => answers({ reasoning: oneHot(2, 5) })));
    const { decision, status } = applyPin(
      await router.route(request),
      { model: "claude-sonnet-5-5", tier: "sonnet", effort: "medium" },
      router,
      extractFeatures(request),
    );
    assert.equal(status, "hit");
    assert.equal(decision.effort, "high");
  });
});

describe("continuationDecision", () => {
  it("reuses the pin, and gives up when the pinned model can't serve the request", () => {
    const router = testRouter(new FakeJudge());
    const pin = { model: "claude-opus-5-5", tier: "opus", effort: "high" } as const;
    const reused = continuationDecision(pin, router, extractFeatures(request), "fable");
    assert.equal(reused?.model, "claude-opus-5-5");
    assert.equal(reused?.effort, "high");
    const forced = extractFeatures({ ...request, tool_choice: { type: "any" } });
    assert.equal(continuationDecision(pin, router, forced, "fable"), undefined);
  });
});
