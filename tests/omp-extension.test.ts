import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { OmpContext, OmpEvents, OmpExtensionApi, OmpModel, OmpSessionEntry, OmpThinkingLevel } from "../omp/host.js";
import { ENTRY_TYPE, jevRouterExtension } from "../omp/jev-anthropic-router.js";
import { configSchema } from "../src/config.js";
import type { JevState } from "../src/features.js";
import type { RoutingAnswers } from "../src/judgments.js";
import { answers, FakeJudge, oneHot } from "./helpers.js";

const HAIKU: OmpModel = { provider: "anthropic", id: "claude-haiku-5-5", contextWindow: 100_000 };
const SONNET: OmpModel = { provider: "anthropic", id: "claude-sonnet-5-5", contextWindow: 1_000_000 };
const OPUS: OmpModel = { provider: "anthropic", id: "claude-opus-5-5", contextWindow: 1_000_000 };
const FABLE: OmpModel = { provider: "anthropic", id: "claude-fable-5-2", contextWindow: 1_000_000 };
const GPT: OmpModel = { provider: "openai", id: "gpt-5.6", contextWindow: 400_000 };

/** Prompts that mention "design" need Opus at high effort; the rest go to Haiku at low effort. */
function byPrompt(state: JevState): RoutingAnswers {
  return state.latest_user_message.includes("design") ? answers({ reasoning: oneHot(3, 5) }) : answers();
}

/** An OMP session double. It records model switches, the thinking level, journal entries and notices. */
class FakeOmp implements OmpExtensionApi {
  readonly handlers: Partial<OmpEvents> = {};
  readonly commands = new Map<string, (args: string, ctx: OmpContext) => Promise<void>>();
  readonly entries: OmpSessionEntry[] = [];
  readonly switches: string[] = [];
  readonly notices: string[] = [];
  model: OmpModel = OPUS;
  level: OmpThinkingLevel | undefined = "medium";
  contextTokens = 2_000;
  kind: "main" | "sub" = "main";
  status: string | undefined;

  on<K extends keyof OmpEvents>(event: K, handler: OmpEvents[K]): void {
    this.handlers[event] = handler;
  }

  registerCommand(name: string, command: { handler: (args: string, ctx: OmpContext) => Promise<void> }): void {
    this.commands.set(name, command.handler);
  }

  async setModel(model: OmpModel): Promise<boolean> {
    this.switches.push(model.id);
    this.model = model;
    return true;
  }

  getThinkingLevel(): OmpThinkingLevel | undefined {
    return this.level;
  }

  setThinkingLevel(level: OmpThinkingLevel): void {
    this.level = level;
  }

  appendEntry(customType: string, data: unknown): void {
    this.entries.push({ type: "custom", customType, data: JSON.parse(JSON.stringify(data)) });
  }

  getActiveTools(): string[] {
    return ["read", "bash", "edit"];
  }

  context(): OmpContext {
    return {
      agent: { kind: this.kind },
      models: { list: () => [HAIKU, SONNET, OPUS, FABLE, GPT], current: () => this.model },
      modelRegistry: { getApiKeyForProvider: async () => undefined },
      sessionManager: { getSessionId: () => "session-1", getBranch: () => this.entries },
      getContextUsage: () => ({ tokens: this.contextTokens }),
      ui: {
        notify: message => {
          this.notices.push(message);
        },
        setStatus: (_key, text) => {
          this.status = text;
        },
      },
    };
  }

  /** Runs the hook as OMP does for a typed prompt, then records the exchange in the journal. */
  async prompt(text: string, options: { reason?: "prompt" | "revive"; images?: unknown[] } = {}): Promise<void> {
    const event = { reason: options.reason ?? "prompt", prompt: text, ...(options.images && { images: options.images }) };
    await this.handlers.before_agent_start?.(event, this.context());
    this.entries.push({ type: "message", message: { role: "user", content: text } });
    this.entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `On ${text}` }] } });
  }

  async command(args: string): Promise<void> {
    await this.commands.get("jev")?.(args, this.context());
  }

  /** The newest routing state the extension saved. */
  saved(): unknown {
    return this.entries.findLast(entry => entry.customType === ENTRY_TYPE)?.data;
  }
}

function setup(onRouting: (state: JevState) => RoutingAnswers | Error = byPrompt): { omp: FakeOmp; judge: FakeJudge } {
  const omp = new FakeOmp();
  const judge = new FakeJudge(onRouting);
  jevRouterExtension({ config: configSchema.parse({}), judge })(omp);
  return { omp, judge };
}

describe("OMP extension", () => {
  test("routes each prompt and never moves the session down", async () => {
    const { omp, judge } = setup();
    await omp.prompt("hi");
    assert.deepEqual(omp.switches, ["claude-haiku-5-5"]);
    assert.equal(omp.level, "low");
    assert.equal(omp.status, "jev: haiku · low");

    await omp.prompt("design the billing schema");
    await omp.prompt("thanks");
    assert.deepEqual(omp.switches, ["claude-haiku-5-5", "claude-opus-5-5"]);
    assert.equal(omp.level, "high");
    assert.equal(judge.routingCalls, 3);
    assert.partialDeepStrictEqual(omp.saved(), {
      enabled: true,
      pin: { model: "claude-opus-5-5", tier: "opus", effort: "high" },
      applied: "anthropic/claude-opus-5-5:high",
      route: { status: "held", jevInputTokens: 1_000 },
    });
  });

  test("sends Jev the previous exchange, the agent's tools and the image count", async () => {
    const { omp, judge } = setup();
    omp.entries.push(
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Why is the build red?" }] } },
      {
        type: "message",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "check CI" },
            { type: "toolCall", id: "1", name: "bash", arguments: {} },
          ],
        },
      },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "exit 1" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "A type error in cli.ts." }] } },
    );
    await omp.prompt("fix it", { images: [{}] });
    assert.partialDeepStrictEqual(judge.states[0], {
      latest_user_message: "[image]\nfix it",
      conversation: [
        { role: "user", text: "Why is the build red?" },
        { role: "assistant", text: "A type error in cli.ts." },
      ],
      tools_available: ["read", "bash", "edit"],
      attachments: { images: 1, documents: 0 },
    });
  });

  test("leaves subagents and revived turns alone", async () => {
    const { omp, judge } = setup();
    await omp.prompt("hi", { reason: "revive" });
    omp.kind = "sub";
    await omp.prompt("hi");
    assert.equal(judge.routingCalls, 0);
    assert.deepEqual(omp.switches, []);
  });

  test("routes a turn once when OMP runs the hook again for it", async () => {
    const { omp, judge } = setup();
    const event = { reason: "prompt" as const, prompt: "hi" };
    await omp.handlers.before_agent_start?.(event, omp.context());
    await omp.handlers.before_agent_start?.(event, omp.context());
    assert.equal(judge.routingCalls, 1);
    assert.deepEqual(omp.switches, ["claude-haiku-5-5"]);
  });

  test("pauses when the model is changed by hand, and /jev on resumes from there", async () => {
    const { omp, judge } = setup();
    await omp.prompt("hi");
    omp.model = SONNET;
    await omp.prompt("design the billing schema");
    assert.equal(judge.routingCalls, 1);
    assert.equal(omp.model, SONNET);
    assert.match(omp.notices.join("\n"), /paused: the model or thinking level was changed to anthropic\/claude-sonnet-5-5:low/);
    assert.partialDeepStrictEqual(omp.saved(), { enabled: false });

    await omp.command("on");
    await omp.prompt("design the billing schema again");
    assert.deepEqual(omp.switches, ["claude-haiku-5-5", "claude-opus-5-5"]);
  });

  test("leaves a session on a model outside the catalog alone", async () => {
    const { omp, judge } = setup();
    omp.model = GPT;
    await omp.prompt("hi");
    assert.equal(judge.routingCalls, 0);
    assert.deepEqual(omp.switches, []);
    assert.match(omp.notices.join("\n"), /openai\/gpt-5\.6 is not one of the router's Claude models/);
  });

  test("keeps the current model when Jev fails, and warns once", async () => {
    const { omp, judge } = setup(() => new Error("timeout"));
    await omp.prompt("hi");
    await omp.prompt("hello");
    assert.equal(judge.routingCalls, 2);
    assert.deepEqual(omp.switches, []);
    assert.equal(omp.notices.length, 1);
    assert.match(omp.notices[0] ?? "", /kept the current model: jev_unavailable: timeout/);
  });

  test("skips models whose context window the session has outgrown", async () => {
    const { omp } = setup();
    omp.contextTokens = 90_000;
    await omp.prompt("hi");
    assert.deepEqual(omp.switches, ["claude-sonnet-5-5"]);
  });

  test("restores the pin from the session journal", async () => {
    const { omp } = setup();
    omp.level = "high";
    omp.entries.push({
      type: "custom",
      customType: ENTRY_TYPE,
      data: {
        enabled: true,
        pin: { model: "claude-opus-5-5", tier: "opus", effort: "high" },
        applied: "anthropic/claude-opus-5-5:high",
      },
    });
    await omp.prompt("hi");
    assert.deepEqual(omp.switches, []);
    assert.equal(omp.level, "high");
  });

  test("/jev off stops routing, and /jev reset lets the next prompt route down", async () => {
    const { omp, judge } = setup();
    await omp.prompt("design the billing schema");
    await omp.command("off");
    await omp.prompt("hi");
    assert.equal(judge.routingCalls, 1);

    await omp.command("on");
    await omp.command("reset");
    await omp.prompt("hi");
    assert.deepEqual(omp.switches, ["claude-haiku-5-5"]);
    assert.match(omp.notices.at(-1) ?? "", /Jev routing is on \(no pin\)/);
  });
});
