import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadEvalItems, runEval, type EvalItem } from "../src/eval.js";
import type { TierName } from "../src/types.js";
import { answers, FakeJudge, oneHot, testRouter } from "./helpers.js";

/** A 400-character prompt, so every item costs 100 input tokens in the index. */
function item(id: string, expected: TierName): EvalItem {
  return { id, expected, kind: id.startsWith("code") ? "coding" : "chat", prompt: `${id}:`.padEnd(400, ".") };
}

const REASONING_BY_ID: Record<string, number> = { "chat-easy": 0, "chat-under": 0, "code-hard": 3, "code-over": 4 };

describe("runEval", () => {
  it("scores agreement, direction of misses and cost against fixed strategies", async () => {
    const judge = new FakeJudge(state => {
      const id = state.latest_user_message.split(":")[0] ?? "";
      return answers({ reasoning: oneHot(REASONING_BY_ID[id] ?? 0, 5) });
    });
    const report = await runEval(
      [item("chat-easy", "haiku"), item("chat-under", "sonnet"), item("code-hard", "opus"), item("code-over", "haiku")],
      testRouter(judge),
      { concurrency: 3 },
    );

    assert.equal(report.n, 4);
    assert.equal(report.agreement, 0.5);
    assert.equal(report.under, 0.25);
    assert.equal(report.over, 0.25);
    assert.equal(report.withinOneTier, 0.75);
    assert.deepEqual(report.confusion, {
      haiku: { haiku: 1, sonnet: 0, opus: 0, fable: 1 },
      sonnet: { haiku: 1, sonnet: 0, opus: 0, fable: 0 },
      opus: { haiku: 0, sonnet: 0, opus: 1, fable: 0 },
      fable: { haiku: 0, sonnet: 0, opus: 0, fable: 0 },
    });
    assert.deepEqual(report.byKind, { chat: { n: 2, agreement: 1, under: 1 }, coding: { n: 2, agreement: 1, under: 0 } });
    assert.deepEqual(
      report.misses.map(row => row.id),
      ["chat-under", "code-over"],
    );

    // 100 input and 300 output tokens per item, at the catalog's per-MTok prices.
    const price = { haiku: 0.00016, sonnet: 0.0032, opus: 0.0064, fable: 0.0128 };
    const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} ≠ ${expected}`);
    close(report.cost.routed, 2 * price.haiku + price.opus + price.fable);
    close(report.cost.labeled, 2 * price.haiku + price.sonnet + price.opus);
    close(report.cost.alwaysOpus, 4 * price.opus);
    close(report.cost.alwaysFable, 4 * price.fable);
    assert.equal(report.jev.inputTokens, 4_000);
  });

  it("scores a Jev outage as what users get: the fallback model", async () => {
    const report = await runEval([item("chat-easy", "haiku")], testRouter(new FakeJudge(() => new Error("down"))));
    assert.equal(report.fallbacks, 1);
    assert.equal(report.rows[0]?.model, "claude-sonnet-5-5");
    assert.equal(report.over, 1);
  });
});

describe("routing eval dataset", () => {
  it("loads, with every tier equally represented", async () => {
    const items = await loadEvalItems("data/routing-eval.jsonl");
    const perTier: Record<string, number> = {};
    for (const entry of items) perTier[entry.expected] = (perTier[entry.expected] ?? 0) + 1;
    assert.deepEqual(perTier, { haiku: 16, sonnet: 16, opus: 16, fable: 16 });
    assert.equal(new Set(items.map(entry => entry.id)).size, items.length);
  });
});
