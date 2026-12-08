import { readFile } from "node:fs/promises";
import { z } from "zod";
import { estimateCostUsd, jevCostUsd, type ModelSpec } from "./catalog.js";
import type { Router } from "./router.js";
import { TIER_NAMES, tierRank, type MessagesRequest, type TierName } from "./types.js";

export const evalItemSchema = z.object({
  id: z.string().min(1),
  prompt: z.string().min(1),
  system: z.string().optional(),
  /** The cheapest tier expected to answer correctly and completely. */
  expected: z.enum(TIER_NAMES),
  kind: z.string().optional(),
  rationale: z.string().optional(),
});

export type EvalItem = z.infer<typeof evalItemSchema>;

export async function loadEvalItems(path: string): Promise<EvalItem[]> {
  const lines = (await readFile(path, "utf8")).split("\n");
  const items: EvalItem[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.trim().length === 0) continue;
    const parsed = evalItemSchema.safeParse(JSON.parse(line));
    if (!parsed.success) throw new Error(`${path}:${index + 1}: ${z.prettifyError(parsed.error)}`);
    items.push(parsed.data);
  }
  return items;
}

export interface EvalRow {
  id: string;
  kind: string | undefined;
  expected: TierName;
  chosen: TierName;
  model: string;
  effort: string;
  predictedKind: string | undefined;
  reasoningLevel: number | undefined;
  fallback: boolean;
  routeMs: number;
  jevInputTokens: number;
  reasons: string[];
  /** Cost-index token profile for this item. */
  inputTokens: number;
  outputTokens: number;
}

export interface EvalReport {
  n: number;
  agreement: number;
  under: number;
  over: number;
  withinOneTier: number;
  fallbacks: number;
  /** confusion[expected][chosen] */
  confusion: Record<TierName, Record<TierName, number>>;
  byKind: Record<string, { n: number; agreement: number; under: number }>;
  /** Same token profile priced per strategy; an index for comparison, not a bill. */
  cost: { routed: number; alwaysOpus: number; alwaysFable: number; labeled: number };
  latencyMs: { p50: number; p95: number; max: number };
  jev: { inputTokens: number; costUsd: number };
  misses: EvalRow[];
  rows: EvalRow[];
}

/** Output tokens assumed for each `output_length` level when building the cost index. */
const OUTPUT_TOKENS_BY_LEVEL = [60, 300, 1_200, 4_000];

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)] ?? 0;
}

export async function runEval(
  items: readonly EvalItem[],
  router: Router,
  options: { concurrency?: number } = {},
): Promise<EvalReport> {
  const rows: EvalRow[] = new Array(items.length);
  // Workers share one iterator, so each item is routed exactly once.
  const queue = items.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      const request: MessagesRequest = {
        model: "jev-auto",
        max_tokens: 64_000,
        messages: [{ role: "user", content: item.prompt }],
        ...(item.system === undefined ? {} : { system: item.system }),
      };
      const decision = await router.route(request);
      rows[index] = {
        id: item.id,
        kind: item.kind,
        expected: item.expected,
        chosen: decision.tier,
        model: decision.model,
        effort: decision.effort,
        predictedKind: decision.answers?.task_kind.choice,
        reasoningLevel: decision.levels?.reasoning,
        fallback: decision.fallback,
        routeMs: decision.routeMs,
        jevInputTokens: decision.jev?.inputTokens ?? 0,
        reasons: decision.reasons,
        inputTokens: Math.ceil((item.prompt.length + (item.system?.length ?? 0)) / 4),
        outputTokens: OUTPUT_TOKENS_BY_LEVEL[decision.levels?.output_length ?? 1] ?? 300,
      };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 8) }, worker));

  const emptyRow = (): Record<TierName, number> => ({ haiku: 0, sonnet: 0, opus: 0, fable: 0 });
  const confusion: EvalReport["confusion"] = { haiku: emptyRow(), sonnet: emptyRow(), opus: emptyRow(), fable: emptyRow() };
  const byKind: EvalReport["byKind"] = {};
  const cheapest = (tier: TierName): ModelSpec => {
    const spec = router.catalog.find(candidate => candidate.tier === tier);
    if (spec === undefined) throw new Error(`The catalog has no ${tier} model`);
    return spec;
  };
  const cost = { routed: 0, alwaysOpus: 0, alwaysFable: 0, labeled: 0 };
  for (const row of rows) {
    confusion[row.expected][row.chosen] += 1;
    const kind = (byKind[row.kind ?? "unknown"] ??= { n: 0, agreement: 0, under: 0 });
    kind.n += 1;
    if (row.chosen === row.expected) kind.agreement += 1;
    if (tierRank(row.chosen) < tierRank(row.expected)) kind.under += 1;
    const usage = { input_tokens: row.inputTokens, output_tokens: row.outputTokens };
    const routedSpec = router.catalog.find(spec => spec.id === row.model) ?? cheapest(row.chosen);
    cost.routed += estimateCostUsd(routedSpec, usage);
    cost.alwaysOpus += estimateCostUsd(cheapest("opus"), usage);
    cost.alwaysFable += estimateCostUsd(cheapest("fable"), usage);
    cost.labeled += estimateCostUsd(cheapest(row.expected), usage);
  }
  // Fallbacks stay in: a Jev timeout is latency the request path really pays.
  const latencies = rows.map(row => row.routeMs).sort((a, b) => a - b);
  const jevInputTokens = rows.reduce((sum, row) => sum + row.jevInputTokens, 0);
  const count = (predicate: (row: EvalRow) => boolean): number => rows.filter(predicate).length;
  return {
    n: rows.length,
    agreement: count(row => row.chosen === row.expected) / rows.length,
    under: count(row => tierRank(row.chosen) < tierRank(row.expected)) / rows.length,
    over: count(row => tierRank(row.chosen) > tierRank(row.expected)) / rows.length,
    withinOneTier: count(row => Math.abs(tierRank(row.chosen) - tierRank(row.expected)) <= 1) / rows.length,
    fallbacks: count(row => row.fallback),
    confusion,
    byKind,
    cost,
    latencyMs: { p50: percentile(latencies, 0.5), p95: percentile(latencies, 0.95), max: latencies.at(-1) ?? 0 },
    jev: { inputTokens: jevInputTokens, costUsd: jevCostUsd(jevInputTokens) },
    misses: rows.filter(row => row.chosen !== row.expected),
    rows,
  };
}

const percent = (value: number): string => `${(value * 100).toFixed(1)}%`;

export function formatEvalReport(report: EvalReport): string {
  const lines: string[] = [];
  const fellBack = report.fallbacks > 0 ? `; ${report.fallbacks} fell back to the fallback model (Jev unavailable) and count in every figure` : "";
  lines.push(`Routing eval: ${report.n} items${fellBack}`);
  lines.push("");
  lines.push(`  agreement       ${percent(report.agreement)}`);
  lines.push(`  under-routed    ${percent(report.under)}   (chosen tier below the label: quality risk)`);
  lines.push(`  over-routed     ${percent(report.over)}   (chosen tier above the label: extra cost)`);
  lines.push(`  within one tier ${percent(report.withinOneTier)}`);
  lines.push("");
  lines.push("  confusion (rows: label, columns: chosen)");
  lines.push(`  ${"".padEnd(8)}${TIER_NAMES.map(tier => tier.padStart(8)).join("")}`);
  for (const expected of TIER_NAMES) {
    lines.push(`  ${expected.padEnd(8)}${TIER_NAMES.map(chosen => String(report.confusion[expected][chosen]).padStart(8)).join("")}`);
  }
  lines.push("");
  lines.push("  by kind          n   agree   under");
  for (const [kind, stats] of Object.entries(report.byKind).sort(([a], [b]) => a.localeCompare(b))) {
    lines.push(`  ${kind.padEnd(12)}${String(stats.n).padStart(5)}${percent(stats.agreement / stats.n).padStart(8)}${percent(stats.under / stats.n).padStart(8)}`);
  }
  lines.push("");
  const { cost } = report;
  lines.push("  cost index (same token profile priced per strategy)");
  lines.push(`  routed          $${cost.routed.toFixed(4)}`);
  lines.push(`  labeled tiers   $${cost.labeled.toFixed(4)}   (routed is ${percent(cost.routed / cost.labeled)} of this)`);
  lines.push(`  always Opus     $${cost.alwaysOpus.toFixed(4)}   (routed is ${percent(cost.routed / cost.alwaysOpus)} of this)`);
  lines.push(`  always Fable    $${cost.alwaysFable.toFixed(4)}   (routed is ${percent(cost.routed / cost.alwaysFable)} of this)`);
  lines.push("");
  lines.push(`  routing latency p50 ${report.latencyMs.p50.toFixed(0)} ms, p95 ${report.latencyMs.p95.toFixed(0)} ms, max ${report.latencyMs.max.toFixed(0)} ms`);
  lines.push(`  jev usage       ${report.jev.inputTokens.toLocaleString("en-US")} input tokens, $${report.jev.costUsd.toFixed(5)}`);
  if (report.misses.length > 0) {
    lines.push("");
    lines.push("  disagreements");
    for (const miss of report.misses) {
      const direction = tierRank(miss.chosen) < tierRank(miss.expected) ? "UNDER" : "over ";
      lines.push(`  ${direction} ${miss.id.padEnd(40)} label ${miss.expected.padEnd(7)} chose ${miss.chosen.padEnd(7)} ${miss.reasons[0] ?? ""}`);
    }
  }
  return lines.join("\n");
}
