import { sortCatalog, type ModelSpec } from "./catalog.js";
import { buildJevState, extractFeatures, type RequestFeatures } from "./features.js";
import type { Judge, JudgmentMeta, RoutingAnswers, RoutingJudgment } from "./judgments.js";
import { capEffort, chooseEffort, requiredTier, type Levels, type PolicyConfig } from "./policy.js";
import { EFFORTS, effortRank, isTierName, tierRank, type Effort, type MessagesRequest, type TierName } from "./types.js";

export interface RouterConfig {
  catalog: readonly ModelSpec[];
  policy: PolicyConfig;
  /** Floor applied to every decision, unless the request's features rule the tier out. */
  minTier: TierName;
  /** Global ceiling; a routed model name can lower it per request. */
  maxTier: TierName;
  /** Used when Jev is unavailable. */
  fallbackModel: string;
}

export interface RouteDecision {
  model: string;
  tier: TierName;
  effort: Effort;
  /** `client` when the request set `output_config.effort`; the router then leaves it alone. */
  effortSource: "client" | "router";
  /** The tier the judgments asked for, after the floor and ceiling. */
  required: TierName;
  ceiling: TierName;
  /** The request's features ruled out every model at the required tier. */
  constrained: boolean;
  /** Jev was unavailable and the fallback model was used. */
  fallback: boolean;
  reasons: string[];
  answers?: RoutingAnswers;
  levels?: Levels;
  jev?: JudgmentMeta;
  routeMs: number;
}

/** Thrown when no catalog model within the ceiling accepts the request's features. */
export class NoEligibleModelError extends Error {
  override readonly name = "NoEligibleModelError";
}

export const ROUTED_MODEL = "jev-auto";

/**
 * `jev-auto` routes across every tier; `jev-auto-<tier>` caps the route at that tier.
 * Returns undefined for any other model name, which then passes through untouched.
 */
export function parseRoutedModel(model: unknown): { ceiling: TierName | undefined } | undefined {
  if (model === ROUTED_MODEL) return { ceiling: undefined };
  if (typeof model !== "string" || !model.startsWith(`${ROUTED_MODEL}-`)) return undefined;
  const ceiling = model.slice(ROUTED_MODEL.length + 1);
  return isTierName(ceiling) ? { ceiling } : undefined;
}

/** The highest effort the model supports at or below `effort`, else the model's default. */
function supportedEffort(spec: ModelSpec, effort: Effort): Effort {
  if (spec.efforts.includes(effort)) return effort;
  const lower = EFFORTS.slice(0, effortRank(effort)).filter(level => spec.efforts.includes(level));
  return lower.at(-1) ?? spec.defaultEffort;
}

export class Router {
  /** Ordered by tier, cheapest first within a tier. */
  readonly catalog: readonly ModelSpec[];

  constructor(
    readonly config: RouterConfig,
    private readonly judge: Judge,
  ) {
    this.catalog = sortCatalog(config.catalog);
  }

  /** The effective ceiling: the lower of the request's ceiling and the global one. */
  ceilingFor(requested: TierName | undefined): TierName {
    if (requested === undefined || tierRank(requested) > tierRank(this.config.maxTier)) return this.config.maxTier;
    return requested;
  }

  /** Models within the ceiling that accept every feature of the request, weakest and cheapest first. */
  eligible(features: RequestFeatures, ceiling: TierName): ModelSpec[] {
    return this.catalog.filter(spec => {
      if (tierRank(spec.tier) > tierRank(ceiling)) return false;
      if (features.forcedToolChoice && !spec.accepts.forcedToolChoice) return false;
      if (features.thinkingType === "disabled" && !spec.accepts.thinkingDisabled) return false;
      if (features.thinkingType === "between_tools" && !spec.accepts.thinkingBetweenTools) return false;
      if (features.clientEffort !== undefined && !spec.efforts.includes(features.clientEffort)) return false;
      return true;
    });
  }

  async route(request: MessagesRequest, options: { ceiling?: TierName | undefined } = {}): Promise<RouteDecision> {
    const started = performance.now();
    const features = extractFeatures(request);
    const ceiling = this.ceilingFor(options.ceiling);
    const eligible = this.eligible(features, ceiling);
    if (eligible.length === 0) {
      throw new NoEligibleModelError(
        `No model at or below ${ceiling} accepts this request (forced tool_choice: ${features.forcedToolChoice}, thinking: ${features.thinkingType ?? "default"}).`,
      );
    }
    let judged: RoutingJudgment;
    try {
      judged = await this.judge.routing(buildJevState(request));
    } catch (error) {
      return this.fallback(features, eligible, ceiling, error, performance.now() - started);
    }
    return { ...this.decide(judged.answers, features, eligible, ceiling), jev: judged.meta, routeMs: performance.now() - started };
  }

  /** Composes Jev's answers into a decision. Pure: the same answers and request give the same decision. */
  decide(
    answers: RoutingAnswers,
    features: RequestFeatures,
    eligible: readonly ModelSpec[],
    ceiling: TierName,
  ): Omit<RouteDecision, "jev" | "routeMs"> {
    const { policy, minTier } = this.config;
    const requirement = requiredTier(answers, policy);
    const reasons = [...requirement.reasons];
    let required = requirement.tier;
    if (tierRank(minTier) > tierRank(required)) {
      required = minTier;
      reasons.push(`minTier → ${minTier}`);
    }
    if (tierRank(required) > tierRank(ceiling)) {
      required = ceiling;
      reasons.push(`capped at ceiling ${ceiling}`);
    }
    const spec = eligible.find(candidate => tierRank(candidate.tier) >= tierRank(required)) ?? eligible.at(-1);
    if (spec === undefined) throw new NoEligibleModelError("No eligible model");
    const constrained = tierRank(spec.tier) < tierRank(required);
    if (constrained) reasons.push(`constrained: request features rule out ${required}; using ${spec.tier}`);
    const effort = this.effortFor(spec, requirement.levels.reasoning, answers, features, reasons);
    return {
      model: spec.id,
      tier: spec.tier,
      effort,
      effortSource: features.clientEffort === undefined ? "router" : "client",
      required,
      ceiling,
      constrained,
      fallback: false,
      reasons,
      answers,
      levels: requirement.levels,
    };
  }

  /**
   * Effort for a model: the client's when set, otherwise the policy table for this model's tier
   * (or the model's default without judgments), capped by what the request can support.
   */
  effortFor(
    spec: ModelSpec,
    reasoningLevel: number | undefined,
    answers: RoutingAnswers | undefined,
    features: RequestFeatures,
    reasons: string[],
  ): Effort {
    if (features.clientEffort !== undefined) {
      reasons.push(`client effort ${features.clientEffort}`);
      return features.clientEffort;
    }
    let effort = spec.defaultEffort;
    if (answers !== undefined && reasoningLevel !== undefined) {
      const chosen = chooseEffort(spec.tier, reasoningLevel, answers, this.config.policy);
      effort = chosen.effort;
      reasons.push(...chosen.reasons);
    }
    const capped = capEffort(effort, features, this.config.policy);
    if (capped.reason !== undefined) reasons.push(capped.reason);
    return supportedEffort(spec, capped.effort);
  }

  /** Jev failed: serve the request anyway on the fallback model, or the strongest eligible one. */
  fallback(
    features: RequestFeatures,
    eligible: readonly ModelSpec[],
    ceiling: TierName,
    error: unknown,
    routeMs: number,
  ): RouteDecision {
    const spec = eligible.find(candidate => candidate.id === this.config.fallbackModel) ?? eligible.at(-1);
    if (spec === undefined) throw new NoEligibleModelError("No eligible model");
    const message = error instanceof Error ? error.message : String(error);
    const reasons = [`jev_unavailable: ${message}`];
    const effort = this.effortFor(spec, undefined, undefined, features, reasons);
    return {
      model: spec.id,
      tier: spec.tier,
      effort,
      effortSource: features.clientEffort === undefined ? "router" : "client",
      required: spec.tier,
      ceiling,
      constrained: false,
      fallback: true,
      reasons,
      routeMs,
    };
  }

  /** The next stronger eligible model after a failed check, or undefined at the top. */
  escalate(previous: RouteDecision, features: RequestFeatures, because: string): RouteDecision | undefined {
    const spec = this.eligible(features, previous.ceiling).find(
      candidate => tierRank(candidate.tier) > tierRank(previous.tier),
    );
    if (spec === undefined) return undefined;
    const reasons = [...previous.reasons, `escalated to ${spec.tier}: ${because}`];
    const effort = this.effortFor(spec, previous.levels?.reasoning, previous.answers, features, reasons);
    return { ...previous, model: spec.id, tier: spec.tier, effort, constrained: false, reasons };
  }

  /** The request with the routed model and effort set. Every other field is left as the client sent it. */
  apply(request: MessagesRequest, decision: RouteDecision): MessagesRequest {
    if (decision.effortSource === "client") return { ...request, model: decision.model };
    return { ...request, model: decision.model, output_config: { ...request.output_config, effort: decision.effort } };
  }
}
