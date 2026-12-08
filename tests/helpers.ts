import { setTimeout as sleep } from "node:timers/promises";
import { configSchema, createRouter } from "../src/config.js";
import type { JevState } from "../src/features.js";
import type {
  Judge,
  RoutingAnswers,
  RoutingJudgment,
  VerificationAnswers,
  VerificationJudgment,
  VerificationState,
} from "../src/judgments.js";
import type { Router } from "../src/router.js";

/** All probability on one level. */
export function oneHot(level: number, size: number): number[] {
  return Array.from({ length: size }, (_, index) => (index === level ? 1 : 0));
}

/** An easy chat request unless overridden. */
export function answers(overrides: Partial<RoutingAnswers> = {}): RoutingAnswers {
  return {
    reasoning: oneHot(0, 5),
    expertise: oneHot(0, 4),
    autonomy: oneHot(0, 4),
    output_length: oneHot(1, 4),
    high_stakes: 0.02,
    wants_depth: 0.02,
    wants_speed: 0.02,
    task_kind: { choice: "chat", probability: 0.9 },
    ...overrides,
  };
}

export const PASSING_CHECKS: VerificationAnswers = { incomplete: 0.05, declines: 0.02, off_target: 0.03, visible_error: 0.04 };

/** A Judge whose answers come from functions, counting calls. Returning an Error makes the call fail. */
export class FakeJudge implements Judge {
  routingCalls = 0;
  verificationCalls = 0;
  readonly states: JevState[] = [];

  constructor(
    private readonly onRouting: (state: JevState) => RoutingAnswers | Error = () => answers(),
    private readonly onVerification: (state: VerificationState) => VerificationAnswers | Error = () => PASSING_CHECKS,
  ) {}

  async routing(state: JevState): Promise<RoutingJudgment> {
    this.routingCalls += 1;
    this.states.push(state);
    const result = this.onRouting(state);
    if (result instanceof Error) throw result;
    return { answers: result, meta: { model: "jev-test", inputTokens: 1_000, latencyMs: 1 } };
  }

  async verification(state: VerificationState): Promise<VerificationJudgment> {
    this.verificationCalls += 1;
    const result = this.onVerification(state);
    if (result instanceof Error) throw result;
    return { answers: result, meta: { model: "jev-test", inputTokens: 500, latencyMs: 1 } };
  }
}

export function testRouter(judge: Judge, overrides: Record<string, unknown> = {}): Router {
  return createRouter(configSchema.parse(overrides), judge);
}

/** Waits for an asynchronous side effect, such as a decision log write after a response ends. */
export async function until(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for condition");
    await sleep(5);
  }
}
