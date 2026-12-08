import { z } from "zod";
import { EFFORTS, TIER_NAMES, tierRank, type Usage } from "./types.js";

const effortSchema = z.enum(EFFORTS);

export const modelSpecSchema = z.object({
  id: z.string().min(1),
  tier: z.enum(TIER_NAMES),
  label: z.string().min(1),
  pricing: z.object({
    inputPerMTok: z.number().nonnegative(),
    outputPerMTok: z.number().nonnegative(),
    /** Multiplier on the input price for prompt-cache reads. */
    cacheReadMultiplier: z.number().nonnegative(),
    /** Multiplier on the input price for 5-minute prompt-cache writes. */
    cacheWriteMultiplier: z.number().nonnegative().default(1.25),
    /** Higher prices that apply when a prompt is longer than `thresholdTokens`. */
    longPrompt: z
      .object({
        thresholdTokens: z.number().int().positive(),
        inputPerMTok: z.number().nonnegative(),
        outputPerMTok: z.number().nonnegative(),
      })
      .optional(),
  }),
  defaultEffort: effortSchema,
  efforts: z.array(effortSchema).min(1),
  accepts: z.object({
    /** `tool_choice` of type `any` or `tool`. */
    forcedToolChoice: z.boolean(),
    /** `thinking: {"type": "disabled"}`. */
    thinkingDisabled: z.boolean(),
    /** `thinking: {"type": "between_tools"}`. */
    thinkingBetweenTools: z.boolean(),
  }),
});

export type ModelSpec = z.infer<typeof modelSpecSchema>;

/**
 * Current Claude lineup (Anthropic docs, December 2026): pricing page, effort page, and each model's
 * what's-new and migration pages. Claude Mythos 5.2 is limited-access and left out; add it through
 * config if your organization is verified.
 */
export const DEFAULT_CATALOG: readonly ModelSpec[] = [
  {
    id: "claude-haiku-5-5",
    tier: "haiku",
    label: "Claude Haiku 5.5",
    pricing: {
      inputPerMTok: 0.1,
      outputPerMTok: 0.5,
      cacheReadMultiplier: 0.1,
      cacheWriteMultiplier: 1.25,
      longPrompt: { thresholdTokens: 100_000, inputPerMTok: 0.5, outputPerMTok: 2.5 },
    },
    defaultEffort: "medium",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    accepts: { forcedToolChoice: true, thinkingDisabled: true, thinkingBetweenTools: false },
  },
  {
    id: "claude-sonnet-5-5",
    tier: "sonnet",
    label: "Claude Sonnet 5.5",
    pricing: { inputPerMTok: 2, outputPerMTok: 10, cacheReadMultiplier: 0.05, cacheWriteMultiplier: 1.25 },
    defaultEffort: "high",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    accepts: { forcedToolChoice: false, thinkingDisabled: false, thinkingBetweenTools: true },
  },
  {
    id: "claude-opus-5-5",
    tier: "opus",
    label: "Claude Opus 5.5",
    pricing: { inputPerMTok: 4, outputPerMTok: 20, cacheReadMultiplier: 0.05, cacheWriteMultiplier: 1.25 },
    defaultEffort: "medium",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    accepts: { forcedToolChoice: false, thinkingDisabled: false, thinkingBetweenTools: false },
  },
  {
    id: "claude-fable-5-2",
    tier: "fable",
    label: "Claude Fable 5.2",
    pricing: { inputPerMTok: 8, outputPerMTok: 40, cacheReadMultiplier: 0.025, cacheWriteMultiplier: 1.25 },
    defaultEffort: "high",
    efforts: ["low", "medium", "high", "xhigh", "max"],
    accepts: { forcedToolChoice: false, thinkingDisabled: false, thinkingBetweenTools: false },
  },
];

/** Catalog entries ordered by tier, then by input price, so the first match is the cheapest. */
export function sortCatalog(catalog: readonly ModelSpec[]): ModelSpec[] {
  return [...catalog].sort(
    (a, b) => tierRank(a.tier) - tierRank(b.tier) || a.pricing.inputPerMTok - b.pricing.inputPerMTok,
  );
}

/** Estimated USD cost of one Messages API call, including prompt-cache reads and writes. */
export function estimateCostUsd(spec: ModelSpec, usage: Usage): number {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  const promptTokens = usage.input_tokens + cacheRead + cacheWrite;
  const long = spec.pricing.longPrompt;
  const useLong = long !== undefined && promptTokens > long.thresholdTokens;
  const inputPrice = useLong ? long.inputPerMTok : spec.pricing.inputPerMTok;
  const outputPrice = useLong ? long.outputPerMTok : spec.pricing.outputPerMTok;
  const dollars =
    usage.input_tokens * inputPrice +
    cacheRead * inputPrice * spec.pricing.cacheReadMultiplier +
    cacheWrite * inputPrice * spec.pricing.cacheWriteMultiplier +
    usage.output_tokens * outputPrice;
  return dollars / 1_000_000;
}

/** Jev bills input tokens only: $0.042 per million on Jev 1.13 and 1.14. */
export const JEV_INPUT_USD_PER_MTOK = 0.042;

export function jevCostUsd(inputTokens: number | null): number {
  return ((inputTokens ?? 0) * JEV_INPUT_USD_PER_MTOK) / 1_000_000;
}
