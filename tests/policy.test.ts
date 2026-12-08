import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { capEffort, chooseEffort, coverageLevel, DEFAULT_POLICY, requiredTier } from "../src/policy.js";
import { answers, oneHot } from "./helpers.js";

describe("coverageLevel", () => {
  it("routes split probability upward at the default coverage", () => {
    assert.equal(coverageLevel([0, 0.6, 0.4, 0, 0], 0.8), 2);
    assert.equal(coverageLevel([0, 0.6, 0.4, 0, 0], 0.5), 1);
  });

  it("never lowers the level when coverage rises", () => {
    let seed = 7;
    const random = (): number => {
      seed = (seed * 16_807) % 2_147_483_647;
      return seed / 2_147_483_647;
    };
    for (let trial = 0; trial < 500; trial++) {
      const raw = Array.from({ length: 5 }, random);
      const total = raw.reduce((sum, value) => sum + value, 0);
      const distribution = raw.map(value => value / total);
      let previous = -1;
      for (let coverage = 0.5; coverage <= 0.99; coverage += 0.01) {
        const level = coverageLevel(distribution, coverage);
        assert.ok(level >= previous, `coverage ${coverage.toFixed(2)} lowered the level for ${distribution.join(",")}`);
        previous = level;
      }
    }
  });
});

describe("requiredTier", () => {
  it("takes the most demanding dimension instead of averaging", () => {
    const requirement = requiredTier(answers({ expertise: oneHot(2, 4) }), DEFAULT_POLICY);
    assert.equal(requirement.tier, "sonnet");
    assert.deepEqual(requirement.reasons, ["expertise L2 → sonnet"]);
  });

  it("maps reasoning levels onto the ladder", () => {
    const tiers = [0, 1, 2, 3, 4].map(level => requiredTier(answers({ reasoning: oneHot(level, 5) }), DEFAULT_POLICY).tier);
    assert.deepEqual(tiers, ["haiku", "haiku", "sonnet", "opus", "fable"]);
  });

  it("floors high-stakes requests at Sonnet", () => {
    assert.equal(requiredTier(answers({ high_stakes: 0.85 }), DEFAULT_POLICY).tier, "sonnet");
    assert.equal(requiredTier(answers({ high_stakes: 0.5 }), DEFAULT_POLICY).tier, "haiku");
  });

  it("long-running autonomous work needs Opus", () => {
    assert.equal(requiredTier(answers({ autonomy: oneHot(3, 4) }), DEFAULT_POLICY).tier, "opus");
  });
});

describe("chooseEffort", () => {
  it("runs a stronger model lighter on easier work", () => {
    assert.equal(chooseEffort("haiku", 0, answers(), DEFAULT_POLICY).effort, "low");
    assert.equal(chooseEffort("sonnet", 2, answers(), DEFAULT_POLICY).effort, "high");
    assert.equal(chooseEffort("opus", 2, answers(), DEFAULT_POLICY).effort, "medium");
  });

  it("shifts at most one level, and never past xhigh", () => {
    const deep = answers({ wants_depth: 0.9, high_stakes: 0.9 });
    assert.equal(chooseEffort("sonnet", 1, deep, DEFAULT_POLICY).effort, "high");
    assert.equal(chooseEffort("opus", 4, deep, DEFAULT_POLICY).effort, "xhigh");
    assert.equal(chooseEffort("opus", 4, answers({ wants_depth: 0.9 }), { ...DEFAULT_POLICY, maxAutoEffort: "high" }).effort, "high");
    assert.equal(chooseEffort("sonnet", 2, answers({ wants_speed: 0.9 }), DEFAULT_POLICY).effort, "medium");
  });
});

describe("capEffort", () => {
  const request = { thinkingType: undefined };

  it("keeps thinking from eating a small max_tokens budget", () => {
    assert.equal(capEffort("xhigh", { ...request, maxTokens: 1_000 }, DEFAULT_POLICY).effort, "low");
    assert.equal(capEffort("high", { ...request, maxTokens: 4_096 }, DEFAULT_POLICY).effort, "medium");
    assert.equal(capEffort("xhigh", { ...request, maxTokens: 16_000 }, DEFAULT_POLICY).effort, "high");
    assert.equal(capEffort("xhigh", { ...request, maxTokens: 64_000 }, DEFAULT_POLICY).effort, "xhigh");
  });

  it("caps thinking modes that require high effort or below", () => {
    const capped = capEffort("xhigh", { maxTokens: 64_000, thinkingType: "between_tools" }, DEFAULT_POLICY);
    assert.equal(capped.effort, "high");
    assert.match(capped.reason ?? "", /between_tools/);
  });
});
