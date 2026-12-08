import { choice, noul, score, TypeSafeClient } from "@typesafe-ai/sdk";
import type { JevState } from "./features.js";

/**
 * The routing battery: narrow, independent judgments asked together in one Jev request.
 * Code composes them into a tier and an effort level (see policy.ts). Question IDs are for code;
 * each question carries its full meaning in its instructions.
 */
export const ROUTING_QUESTIONS = {
  reasoning: score(
    {
      question: "How much reasoning does a correct, complete reply to `latest_user_message` require?",
      focus:
        "Judge the work the reply needs, not the length of the message. Read `conversation` and `system_prompt` only to understand what `latest_user_message` refers to.",
    },
    [
      {
        situation: "No real reasoning",
        examples: [
          "a greeting or small talk",
          "recalling a well-known fact",
          "reformatting, translating, or extracting a field from given text",
          "sorting text into labels that are given",
        ],
      },
      {
        situation: "Light reasoning: a short, well-specified task done in one pass",
        examples: [
          "summarizing a provided text",
          "drafting a short email",
          "explaining a familiar concept",
          "writing a small self-contained code snippet",
        ],
      },
      {
        situation: "Moderate reasoning: several dependent steps with clear requirements",
        examples: [
          "debugging code from an error message",
          "implementing a function that must handle edge cases",
          "comparing options and their trade-offs",
          "analyzing data that is provided",
        ],
      },
      {
        situation: "Heavy reasoning: a hard or open-ended problem that needs careful multi-step thinking",
        examples: [
          "designing a system or a non-trivial algorithm",
          "finding a subtle bug that spans several components",
          "writing a rigorous proof",
          "reconciling sources that conflict",
        ],
      },
      {
        situation: "Frontier reasoning: work an expert team would need days for",
        examples: [
          "a novel research-grade problem",
          "a long-horizon autonomous project",
          "a large migration with many interdependent decisions",
        ],
      },
    ],
  ),
  expertise: score("How specialized is the knowledge needed to reply well to `latest_user_message`?", [
    { situation: "Everyday knowledge that most adults have", examples: ["cooking", "travel", "general trivia"] },
    {
      situation: "Common professional or technical knowledge",
      examples: ["mainstream programming", "business writing", "introductory science"],
    },
    {
      situation: "Specialist expertise",
      examples: ["advanced mathematics", "law", "medicine", "security engineering", "internals of a specific technology"],
    },
    {
      situation: "Research-grade expertise that few specialists hold",
      examples: ["results from current research", "rare specialist practice"],
    },
  ]),
  autonomy: score(
    {
      question: "How much autonomous, multi-step work does `latest_user_message` ask the assistant to carry out?",
      focus: "`tools_available` lists the tools the assistant can call, if any.",
    },
    [
      { situation: "A single reply with no tools or actions" },
      { situation: "A reply that needs one or two tool calls or lookups" },
      {
        situation: "A task that needs a sequence of tool calls",
        examples: ["investigate a failure, edit a file, and run the tests", "search several sources and compile the results"],
      },
      {
        situation: "A long-running project with many steps, iterations and decisions",
        examples: ["building a feature end to end", "a large refactor across a codebase"],
      },
    ],
  ),
  output_length: score("How long a reply does `latest_user_message` call for?", [
    "A word, a number, a label, or one sentence",
    "A short paragraph or a few bullet points",
    "A multi-section answer or about a page of code",
    "A long document or code that spans several files",
  ]),
  high_stakes: noul("Would a subtle mistake in the reply to `latest_user_message` likely cause serious harm?", {
    true: {
      what: "A small error could cause legal, medical, financial or security damage, or break a production system",
      examples: ["medication dosing", "contract liability", "a command run against a production database", "tax amounts"],
    },
    false: {
      what: "A small error would be easy to notice and cheap to fix",
      examples: ["a casual question", "a draft the user will edit", "a toy script"],
    },
  }),
  wants_depth: noul("Does `latest_user_message` explicitly ask for extra care, depth or rigor?", {
    true: "The user explicitly asks to think hard, be thorough or rigorous, double-check, or give the best possible answer",
    false: "The user makes no explicit request about depth or care",
  }),
  wants_speed: noul("Does `latest_user_message` explicitly ask for a quick, short or rough answer?", {
    true: "The user explicitly asks for speed, brevity, a quick take, or a rough answer",
    false: "The user makes no explicit request about speed or brevity",
  }),
  task_kind: choice("What kind of task is `latest_user_message`?", {
    chat: "Conversation, opinions, advice, or questions answered from general knowledge",
    extraction: "Pulling fields, labels or structure out of provided text, or reformatting it",
    writing: "Composing, rewriting, summarizing or translating prose",
    coding: "Writing, explaining, reviewing or debugging code",
    math: "Calculations, quantitative problems or proofs",
    analysis: "Reasoning over provided material or research to reach a conclusion",
    agentic: "Carrying out actions with tools over several steps",
  }),
} as const;

/** Probability of each level, indexed by level number. */
export type Distribution = number[];

export interface RoutingAnswers {
  reasoning: Distribution;
  expertise: Distribution;
  autonomy: Distribution;
  output_length: Distribution;
  high_stakes: number;
  wants_depth: number;
  wants_speed: number;
  task_kind: { choice: string; probability: number };
}

/**
 * Checks on a finished reply. Each is framed so that yes means a problem, and any one confident
 * yes is enough to escalate.
 */
export const VERIFICATION_QUESTIONS = {
  incomplete: noul("Does `response` leave part of what `request` asks for unanswered or unfinished?", {
    true: "Some part of the request is missing, skipped, or left as a stub in the response",
    false: "The response covers every part of the request",
  }),
  declines: noul("Does `response` decline the task, or say that it cannot do it?", {
    true: "The response refuses, or says it is unable to complete the request",
    false: "The response attempts the request",
  }),
  off_target: noul("Does `response` answer a different question from the one in `request`?", {
    true: "The response addresses another task, topic or reading of the request",
    false: "The response addresses the request as asked",
  }),
  visible_error: noul("Does `response` contain a clear error that a careful reader would spot?", {
    true: {
      what: "The response contains an obvious mistake",
      examples: ["a contradiction", "a wrong calculation", "code that clearly cannot run", "a placeholder instead of content"],
    },
    false: "No such error is visible in the response",
  }),
} as const;

export type VerificationCheck = keyof typeof VERIFICATION_QUESTIONS;
export type VerificationAnswers = Record<VerificationCheck, number>;
/** Object.keys types its result as string[]; these are exactly the keys of VERIFICATION_QUESTIONS. */
export const VERIFICATION_CHECKS = Object.keys(VERIFICATION_QUESTIONS) as VerificationCheck[];

export type VerificationState = {
  request: string;
  response: string;
  system_prompt?: string;
};

export interface JudgmentMeta {
  model: string;
  inputTokens: number | null;
  latencyMs: number;
}

export interface RoutingJudgment {
  answers: RoutingAnswers;
  meta: JudgmentMeta;
}

export interface VerificationJudgment {
  answers: VerificationAnswers;
  meta: JudgmentMeta;
}

/** The boundary between the router and the decision model; tests substitute it. */
export interface Judge {
  routing(state: JevState): Promise<RoutingJudgment>;
  verification(state: VerificationState): Promise<VerificationJudgment>;
}

export interface JevJudgeOptions {
  /** Jev model ID. Pin a version when thresholds are tuned against it. */
  model: string;
  /** Total time budget per request, retries included. */
  timeoutMs: number;
  /** TypeSafe API key. Default: TYPESAFE_API_KEY. */
  apiKey?: string | undefined;
  client?: TypeSafeClient;
}

function toDistribution(probabilities: Readonly<Record<string, number>>): Distribution {
  return Object.keys(probabilities)
    .map(Number)
    .sort((a, b) => a - b)
    .map(level => probabilities[String(level)] ?? 0);
}

/** A fully read response whose clones carry no body. See {@link bufferedFetch}. */
class BufferedResponse extends Response {
  override clone = (): Response =>
    new Response(null, { status: this.status, statusText: this.statusText, headers: this.headers });
}

/**
 * Bun marks a body used once a reader is taken from it, even after the lock is released. The
 * TypeSafe SDK (0.7.0) takes one while buffering each response, so under Bun, OMP's runtime, every
 * call fails with "Body already used". This fetch reads the body itself. Its response clones carry
 * no body, so the SDK skips that step.
 */
async function bufferedFetch(input: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  const { status, statusText, headers } = response;
  return new BufferedResponse(await response.arrayBuffer(), { status, statusText, headers });
}

export class JevJudge implements Judge {
  #client: TypeSafeClient | undefined;

  constructor(private readonly options: JevJudgeOptions) {
    this.#client = options.client;
  }

  /** Created on first use so a missing TYPESAFE_API_KEY surfaces as a routing failure, not a crash. */
  #typesafe(): TypeSafeClient {
    this.#client ??= new TypeSafeClient({
      ...(this.options.apiKey === undefined ? {} : { apiKey: this.options.apiKey }),
      timeout: this.options.timeoutMs,
      retry: { maxRetries: 1 },
      logLevel: "error",
      fetch: bufferedFetch,
    });
    return this.#client;
  }

  async routing(state: JevState): Promise<RoutingJudgment> {
    const started = performance.now();
    const response = await this.#typesafe().systemOne(
      { model: this.options.model, state, questions: ROUTING_QUESTIONS },
      { signal: AbortSignal.timeout(this.options.timeoutMs) },
    );
    const { answers } = response;
    return {
      answers: {
        reasoning: toDistribution(answers.reasoning.probabilities),
        expertise: toDistribution(answers.expertise.probabilities),
        autonomy: toDistribution(answers.autonomy.probabilities),
        output_length: toDistribution(answers.output_length.probabilities),
        high_stakes: answers.high_stakes.noul,
        wants_depth: answers.wants_depth.noul,
        wants_speed: answers.wants_speed.noul,
        task_kind: {
          choice: answers.task_kind.choice,
          probability: answers.task_kind.probabilities[answers.task_kind.choice],
        },
      },
      meta: { model: response.model, inputTokens: response.usage.input_tokens, latencyMs: performance.now() - started },
    };
  }

  async verification(state: VerificationState): Promise<VerificationJudgment> {
    const started = performance.now();
    const response = await this.#typesafe().systemOne(
      { model: this.options.model, state, questions: VERIFICATION_QUESTIONS },
      { signal: AbortSignal.timeout(this.options.timeoutMs) },
    );
    const { answers } = response;
    return {
      answers: {
        incomplete: answers.incomplete.noul,
        declines: answers.declines.noul,
        off_target: answers.off_target.noul,
        visible_error: answers.visible_error.noul,
      },
      meta: { model: response.model, inputTokens: response.usage.input_tokens, latencyMs: performance.now() - started },
    };
  }
}
