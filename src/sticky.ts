import type { RequestFeatures } from "./features.js";
import { capEffort } from "./policy.js";
import type { RouteDecision, Router } from "./router.js";
import { effortRank, tierRank, type Effort, type TierName } from "./types.js";

/** The route a conversation is held on. */
export interface Pin {
  model: string;
  tier: TierName;
  effort: Effort;
}

/**
 * How a decision related to the conversation's pin:
 * - `new`: no usable pin; the fresh decision was pinned
 * - `continuation`: a tool-result turn reused the pin without asking Jev
 * - `hit`: the fresh decision needed the pinned tier
 * - `held`: the fresh decision needed less; the conversation stayed on the pinned model
 * - `upgrade`: the fresh decision needed more; the conversation moved up
 */
export type StickyStatus = "new" | "continuation" | "hit" | "held" | "upgrade";

export interface StickyOptions {
  maxEntries: number;
  ttlMs: number;
  now?: () => number;
}

/** In-memory LRU of conversation pins with a TTL. One process; not shared across instances. */
export class StickyStore {
  readonly #entries = new Map<string, { pin: Pin; expires: number }>();
  readonly #now: () => number;

  constructor(private readonly options: StickyOptions) {
    this.#now = options.now ?? Date.now;
  }

  get(key: string): Pin | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    this.#entries.delete(key);
    if (entry.expires <= this.#now()) return undefined;
    this.#entries.set(key, entry);
    return entry.pin;
  }

  set(key: string, pin: Pin): void {
    this.#entries.delete(key);
    this.#entries.set(key, { pin, expires: this.#now() + this.options.ttlMs });
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.options.maxEntries) break;
      this.#entries.delete(oldest);
    }
  }
}

/**
 * A tool-result continuation stays on its pinned model and effort, so an agent loop never switches
 * models mid-exchange and pays no routing latency. Undefined when the pin no longer fits the request.
 */
export function continuationDecision(
  pin: Pin,
  router: Router,
  features: RequestFeatures,
  ceiling: TierName,
): RouteDecision | undefined {
  if (router.eligible(features, ceiling).every(spec => spec.id !== pin.model)) return undefined;
  const reasons = ["continuation: reused the pinned route"];
  let effort = features.clientEffort ?? pin.effort;
  if (features.clientEffort === undefined) {
    const capped = capEffort(pin.effort, features, router.config.policy);
    effort = capped.effort;
    if (capped.reason !== undefined) reasons.push(capped.reason);
  }
  return {
    model: pin.model,
    tier: pin.tier,
    effort,
    effortSource: features.clientEffort === undefined ? "router" : "client",
    required: pin.tier,
    ceiling,
    constrained: false,
    fallback: false,
    reasons,
    routeMs: 0,
  };
}

/**
 * Keeps a conversation monotonic: the tier and the router-chosen effort never go down. Moving up
 * keeps the earlier reasoning on the Claude API (Haiku 5.5 → Sonnet 5.5 → Opus 5.5 → Fable 5.2 each
 * read the earlier model's thinking blocks); moving down would drop it and restart the prompt cache.
 */
export function applyPin(
  decision: RouteDecision,
  pin: Pin | undefined,
  router: Router,
  features: RequestFeatures,
): { decision: RouteDecision; status: StickyStatus } {
  if (pin === undefined) return { decision, status: "new" };
  const pinned = router.eligible(features, decision.ceiling).find(spec => spec.id === pin.model);
  if (pinned === undefined) return { decision, status: "new" };
  const step = tierRank(decision.tier) - tierRank(pin.tier);
  if (step > 0) return { decision, status: "upgrade" };

  const reasons = [...decision.reasons, `sticky: stayed on ${pin.model}`];
  let effort = decision.effort;
  if (decision.effortSource === "router") {
    const fresh =
      decision.model === pin.model
        ? decision.effort
        : router.effortFor(pinned, decision.levels?.reasoning, decision.answers, features, reasons);
    const held = effortRank(fresh) >= effortRank(pin.effort) ? fresh : pin.effort;
    const capped = capEffort(held, features, router.config.policy);
    effort = capped.effort;
    if (capped.reason !== undefined) reasons.push(capped.reason);
  }
  return {
    decision: { ...decision, model: pin.model, tier: pin.tier, effort, reasons },
    status: step === 0 ? "hit" : "held",
  };
}
