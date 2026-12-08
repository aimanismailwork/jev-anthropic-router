import { estimateCostUsd, jevCostUsd } from "./catalog.js";
import type { Channel, ChannelResult } from "./channels.js";
import { contentText, extractFeatures, truncateMiddle } from "./features.js";
import { VERIFICATION_CHECKS, type Judge, type JudgmentMeta, type VerificationAnswers, type VerificationCheck } from "./judgments.js";
import type { RouteDecision, Router } from "./router.js";
import { tierRank, type MessagesRequest, type TierName } from "./types.js";

export interface RunOptions {
  ceiling?: TierName | undefined;
  /** Check each answer with Jev and escalate one tier when a check fires. */
  verify?: boolean;
  /** Semantic attempts, the first one included. */
  maxAttempts?: number;
  /** A verification Noul at or above this probability fires. */
  fireThreshold?: number;
}

export interface RunDependencies {
  router: Router;
  channel: Channel;
  judge: Judge;
  /** Model the receipt compares cost against, e.g. claude-opus-5-5. */
  baselineModel: string;
}

export interface Attempt {
  decision: RouteDecision;
  result?: ChannelResult;
  error?: string;
  checks?: VerificationAnswers;
  fired?: VerificationCheck[];
  verification?: JudgmentMeta;
  /** API-equivalent cost of this attempt, from its usage. */
  costUsd?: number;
}

export type RunOutcome = "accepted" | "escalation_exhausted" | "refused" | "failed";

export interface RunReceipt {
  outcome: RunOutcome;
  channel: Channel["id"];
  verified: boolean;
  attempts: Attempt[];
  /** Routing and verification calls to Jev. */
  jevInputTokens: number;
  jevCostUsd: number;
  /** Sum of the attempts' API-equivalent costs. */
  costUsd: number;
  /** Sum of the costs the channel reported. */
  reportedCostUsd: number | undefined;
  /** The final attempt's usage priced at the baseline model. */
  baselineCostUsd: number | undefined;
  notes: string[];
  elapsedMs: number;
}

export interface RunResult {
  outcome: RunOutcome;
  text?: string;
  receipt: RunReceipt;
}

const VERIFY_RESPONSE_CHARS = 24_000;

/**
 * Routes a request, runs it on the chosen model and, when asked, verifies the answer with Jev,
 * escalating one tier per fired check until the attempt budget or the ceiling is reached.
 */
export async function runRouted(request: MessagesRequest, deps: RunDependencies, options: RunOptions = {}): Promise<RunResult> {
  const started = performance.now();
  const { router, channel, judge } = deps;
  const maxAttempts = options.maxAttempts ?? 2;
  const fireThreshold = options.fireThreshold ?? 0.7;
  const features = extractFeatures(request);
  const attempts: Attempt[] = [];
  const notes: string[] = [];
  let verified = false;
  let outcome: RunOutcome = "failed";
  let text: string | undefined;
  let decision: RouteDecision | undefined = await router.route(request, { ceiling: options.ceiling });

  while (decision !== undefined && attempts.length < maxAttempts) {
    const current: RouteDecision = decision;
    const attempt: Attempt = { decision: current };
    attempts.push(attempt);
    let result: ChannelResult;
    try {
      result = await channel.execute(router.apply(request, current));
    } catch (error) {
      attempt.error = error instanceof Error ? error.message : String(error);
      outcome = "failed";
      break;
    }
    attempt.result = result;
    const spec = router.catalog.find(candidate => candidate.id === current.model);
    if (result.usage !== undefined && spec !== undefined) attempt.costUsd = estimateCostUsd(spec, result.usage);
    text = result.text;
    if (result.stopReason === "refusal") {
      outcome = "refused";
      break;
    }
    outcome = "accepted";
    if (!options.verify) break;
    const stronger = router.eligible(features, current.ceiling).some(candidate => tierRank(candidate.tier) > tierRank(current.tier));
    if (!stronger) {
      notes.push(`Not verified: ${current.model} is the strongest eligible model, so there is nothing to escalate to.`);
      break;
    }
    let checks: VerificationAnswers;
    try {
      const judged = await judge.verification({
        request: truncateMiddle(features.latestUserText, VERIFY_RESPONSE_CHARS),
        response: truncateMiddle(result.text, VERIFY_RESPONSE_CHARS),
        ...(request.system === undefined
          ? {}
          : { system_prompt: truncateMiddle(typeof request.system === "string" ? request.system : contentText(request.system), 4_000) }),
      });
      checks = judged.answers;
      attempt.verification = judged.meta;
    } catch (error) {
      notes.push(`Not verified: Jev was unavailable (${error instanceof Error ? error.message : String(error)}).`);
      break;
    }
    verified = true;
    attempt.checks = checks;
    const fired = VERIFICATION_CHECKS.filter(check => checks[check] >= fireThreshold);
    attempt.fired = fired;
    if (fired.length === 0) break;
    if (attempts.length >= maxAttempts) {
      outcome = "escalation_exhausted";
      break;
    }
    decision = router.escalate(current, features, fired.join(", "));
  }

  const jevInputTokens = attempts.reduce(
    (sum, attempt, index) =>
      sum + (index === 0 ? (attempt.decision.jev?.inputTokens ?? 0) : 0) + (attempt.verification?.inputTokens ?? 0),
    0,
  );
  const reported = attempts.map(attempt => attempt.result?.reportedCostUsd).filter(cost => cost !== undefined);
  const finalUsage = attempts.at(-1)?.result?.usage;
  const baseline = router.catalog.find(spec => spec.id === deps.baselineModel);
  const receipt: RunReceipt = {
    outcome,
    channel: channel.id,
    verified,
    attempts,
    jevInputTokens,
    jevCostUsd: jevCostUsd(jevInputTokens),
    costUsd: attempts.reduce((sum, attempt) => sum + (attempt.costUsd ?? 0), 0),
    reportedCostUsd: reported.length > 0 ? reported.reduce((sum, cost) => sum + cost, 0) : undefined,
    baselineCostUsd: finalUsage !== undefined && baseline !== undefined ? estimateCostUsd(baseline, finalUsage) : undefined,
    notes,
    elapsedMs: performance.now() - started,
  };
  return text === undefined ? { outcome, receipt } : { outcome, text, receipt };
}
