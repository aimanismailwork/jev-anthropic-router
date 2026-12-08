import type { RoutingAnswers } from "./judgments.js";
import { EFFORTS, effortRank, tierRank, type Effort, type TierName } from "./types.js";

/** Every threshold and mapping the router applies to Jev's answers. Tune these in config, not prompts. */
export interface PolicyConfig {
  /** Each Score is read at the lowest level whose cumulative probability reaches this value. */
  coverage: number;
  /** A Noul at or above this probability counts as yes. */
  yesThreshold: number;
  /** Tier needed for each `reasoning` level (0–4). */
  reasoningTiers: TierName[];
  /** Tier needed for each `expertise` level (0–3). */
  expertiseTiers: TierName[];
  /** Tier needed for each `autonomy` level (0–3). */
  autonomyTiers: TierName[];
  /** Minimum tier when `high_stakes` is yes. */
  stakesFloor: TierName;
  /** Effort by chosen tier and `reasoning` level, so a strong model chosen for easier work runs lighter. */
  effortTable: Record<TierName, Effort[]>;
  /** Thinking tokens count toward `max_tokens`, so small budgets cap effort. The smallest matching cap applies. */
  effortCaps: Array<{ belowMaxTokens: number; cap: Effort }>;
  /** The router never chooses effort above this. */
  maxAutoEffort: Effort;
}

export const DEFAULT_POLICY: PolicyConfig = {
  coverage: 0.8,
  yesThreshold: 0.7,
  reasoningTiers: ["haiku", "haiku", "sonnet", "opus", "fable"],
  expertiseTiers: ["haiku", "haiku", "sonnet", "opus"],
  autonomyTiers: ["haiku", "haiku", "sonnet", "opus"],
  stakesFloor: "sonnet",
  effortTable: {
    haiku: ["low", "medium", "high", "high", "high"],
    sonnet: ["low", "medium", "high", "high", "high"],
    opus: ["low", "medium", "medium", "high", "high"],
    fable: ["low", "medium", "medium", "high", "high"],
  },
  effortCaps: [
    { belowMaxTokens: 2_048, cap: "low" },
    { belowMaxTokens: 8_192, cap: "medium" },
    { belowMaxTokens: 32_000, cap: "high" },
  ],
  maxAutoEffort: "xhigh",
};

/**
 * The lowest level whose cumulative probability reaches `coverage`. Probability spread toward
 * harder levels moves the answer up, so uncertainty routes to a stronger model.
 */
export function coverageLevel(distribution: readonly number[], coverage: number): number {
  let cumulative = 0;
  for (let level = 0; level < distribution.length; level++) {
    cumulative += distribution[level] ?? 0;
    if (cumulative >= coverage - 1e-9) return level;
  }
  return Math.max(0, distribution.length - 1);
}

export interface Levels {
  reasoning: number;
  expertise: number;
  autonomy: number;
  output_length: number;
}

export interface Requirement {
  tier: TierName;
  levels: Levels;
  reasons: string[];
}

/**
 * The tier the request needs: the highest tier any single dimension demands. One demanding
 * dimension is enough, so this is a maximum rather than a weighted sum.
 */
export function requiredTier(answers: RoutingAnswers, policy: PolicyConfig): Requirement {
  const levels: Levels = {
    reasoning: coverageLevel(answers.reasoning, policy.coverage),
    expertise: coverageLevel(answers.expertise, policy.coverage),
    autonomy: coverageLevel(answers.autonomy, policy.coverage),
    output_length: coverageLevel(answers.output_length, policy.coverage),
  };
  const demands: Array<{ tier: TierName; reason: string }> = [];
  for (const [dimension, tiers] of [
    ["reasoning", policy.reasoningTiers],
    ["expertise", policy.expertiseTiers],
    ["autonomy", policy.autonomyTiers],
  ] as const) {
    const level = levels[dimension];
    const tier = tiers[Math.min(level, tiers.length - 1)] ?? "haiku";
    demands.push({ tier, reason: `${dimension} L${level} → ${tier}` });
  }
  if (answers.high_stakes >= policy.yesThreshold) {
    demands.push({ tier: policy.stakesFloor, reason: `high_stakes ${answers.high_stakes.toFixed(2)} → ${policy.stakesFloor}` });
  }
  const tier = demands.reduce<TierName>((top, demand) => (tierRank(demand.tier) > tierRank(top) ? demand.tier : top), "haiku");
  const reasons = demands.filter(demand => demand.tier === tier).map(demand => demand.reason);
  return { tier, levels, reasons };
}

/** Effort from the table, shifted at most one level by the explicit-depth, stakes and speed signals. */
export function chooseEffort(
  tier: TierName,
  reasoningLevel: number,
  answers: RoutingAnswers,
  policy: PolicyConfig,
): { effort: Effort; reasons: string[] } {
  const row = policy.effortTable[tier];
  const base = row[Math.min(reasoningLevel, row.length - 1)] ?? "medium";
  const reasons = [`effort ${base} for ${tier} at reasoning L${reasoningLevel}`];
  let shift = 0;
  if (answers.wants_depth >= policy.yesThreshold) {
    shift += 1;
    reasons.push(`wants_depth ${answers.wants_depth.toFixed(2)} → +1`);
  }
  if (answers.high_stakes >= policy.yesThreshold) {
    shift += 1;
    reasons.push(`high_stakes ${answers.high_stakes.toFixed(2)} → +1`);
  }
  if (answers.wants_speed >= policy.yesThreshold) {
    shift -= 1;
    reasons.push(`wants_speed ${answers.wants_speed.toFixed(2)} → −1`);
  }
  shift = Math.max(-1, Math.min(1, shift));
  const rank = Math.max(0, Math.min(effortRank(base) + shift, effortRank(policy.maxAutoEffort)));
  return { effort: EFFORTS[rank] ?? base, reasons };
}

/**
 * Lowers effort when the request can't support it: a small `max_tokens` (thinking counts toward it),
 * or a thinking mode that is only accepted at `high` effort or below.
 */
export function capEffort(
  effort: Effort,
  request: { maxTokens: number | undefined; thinkingType: string | undefined },
  policy: PolicyConfig,
): { effort: Effort; reason?: string } {
  let capped = effort;
  let reason: string | undefined;
  const { maxTokens } = request;
  if (maxTokens !== undefined) {
    const cap = [...policy.effortCaps]
      .sort((a, b) => a.belowMaxTokens - b.belowMaxTokens)
      .find(entry => maxTokens < entry.belowMaxTokens);
    if (cap && effortRank(capped) > effortRank(cap.cap)) {
      capped = cap.cap;
      reason = `max_tokens ${maxTokens} caps effort at ${cap.cap}`;
    }
  }
  const limitedThinking = request.thinkingType === "disabled" || request.thinkingType === "between_tools";
  if (limitedThinking && effortRank(capped) > effortRank("high")) {
    capped = "high";
    reason = `thinking ${request.thinkingType} caps effort at high`;
  }
  return reason === undefined ? { effort: capped } : { effort: capped, reason };
}
