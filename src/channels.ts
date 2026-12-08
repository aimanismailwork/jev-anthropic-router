import { spawn } from "node:child_process";
import { z } from "zod";
import { DEFAULT_ANTHROPIC_VERSION, DEFAULT_UPSTREAM_URL, MessageStreamAccumulator, SseParser } from "./anthropic.js";
import { contentText } from "./features.js";
import { usageSchema, type MessagesRequest, type Usage } from "./types.js";

/** The result object `claude --print --output-format json` writes to stdout. */
const claudeCodeResultSchema = z.looseObject({
  is_error: z.boolean().optional(),
  result: z.string().optional(),
  terminal_reason: z.string().optional(),
  stop_reason: z.string().nullish(),
  usage: usageSchema.optional(),
  modelUsage: z.record(z.string(), z.unknown()).optional(),
  total_cost_usd: z.number().optional(),
});

export interface ChannelResult {
  text: string;
  model: string;
  stopReason: string | null;
  usage: Usage | undefined;
  /** Cost the channel reported itself, such as Claude Code's `total_cost_usd`. */
  reportedCostUsd: number | undefined;
  elapsedMs: number;
}

/** Somewhere a routed request can run. */
export interface Channel {
  readonly id: "api" | "claude-code";
  execute(request: MessagesRequest): Promise<ChannelResult>;
}

export interface AnthropicApiChannelOptions {
  apiKey: string | undefined;
  baseUrl?: string;
  version?: string;
  fetch?: typeof fetch;
}

/** The Claude Messages API, billed per token. Streams internally so long outputs don't time out. */
export class AnthropicApiChannel implements Channel {
  readonly id = "api";

  constructor(private readonly options: AnthropicApiChannelOptions) {}

  async execute(request: MessagesRequest): Promise<ChannelResult> {
    const { apiKey } = this.options;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set; the api channel needs it.");
    const started = performance.now();
    const response = await (this.options.fetch ?? fetch)(new URL("/v1/messages", this.options.baseUrl ?? DEFAULT_UPSTREAM_URL), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": this.options.version ?? DEFAULT_ANTHROPIC_VERSION,
      },
      body: JSON.stringify({ ...request, stream: true }),
    });
    if (!response.ok || response.body === null) {
      throw new Error(`Anthropic API returned HTTP ${response.status}: ${await response.text()}`);
    }
    const parser = new SseParser();
    const stream = new MessageStreamAccumulator(true);
    for await (const chunk of response.body) {
      for (const event of parser.push(chunk)) stream.add(event);
    }
    if (stream.error !== undefined) throw new Error(`Anthropic API stream error ${stream.error.type}: ${stream.error.message}`);
    return {
      text: stream.text,
      model: stream.model ?? request.model,
      stopReason: stream.stopReason,
      usage: stream.usage,
      reportedCostUsd: undefined,
      elapsedMs: performance.now() - started,
    };
  }
}

/**
 * Arguments for a plain, tool-free Claude Code call on the routed model. Claude Code takes one
 * prompt, so only single-turn text requests are accepted; the prompt itself goes to stdin.
 */
export function claudeCodeInvocation(request: MessagesRequest): { args: string[]; prompt: string } {
  const [message, ...rest] = request.messages;
  const textOnly =
    message !== undefined &&
    (typeof message.content === "string" || message.content.every(block => block.type === "text"));
  if (rest.length > 0 || message?.role !== "user" || !textOnly) {
    throw new Error("The claude-code channel accepts one user message of text; use the api channel for conversations, images or tools.");
  }
  const args = [
    "--print",
    "--model",
    request.model,
    "--output-format",
    "json",
    "--no-session-persistence",
    "--safe-mode",
    "--tools",
    "",
  ];
  const effort = request.output_config?.effort;
  if (effort !== undefined) args.push("--effort", effort);
  const system = typeof request.system === "string" ? request.system : contentText(request.system);
  if (system.length > 0) args.push("--system-prompt", system);
  return { args, prompt: contentText(message.content) };
}

export interface ClaudeCodeChannelOptions {
  command?: string;
  cwd?: string;
  timeoutMs?: number;
}

/** A subscription-authenticated Claude Code CLI (`claude --print`), run with tools and customizations off. */
export class ClaudeCodeChannel implements Channel {
  readonly id = "claude-code";

  constructor(private readonly options: ClaudeCodeChannelOptions = {}) {}

  async execute(request: MessagesRequest): Promise<ChannelResult> {
    const { args, prompt } = claudeCodeInvocation(request);
    const started = performance.now();
    const child = spawn(this.options.command ?? "claude", args, {
      cwd: this.options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: this.options.timeoutMs ?? 600_000,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const { promise, resolve, reject } = Promise.withResolvers<number | null>();
    child.on("error", reject);
    child.on("close", resolve);
    child.stdin.end(prompt);
    const exitCode = await promise;

    let json: unknown;
    try {
      json = JSON.parse(stdout);
    } catch {
      throw new Error(`Claude Code exited ${exitCode} without JSON output: ${(stderr || stdout).trim().slice(0, 500)}`);
    }
    const parsed = claudeCodeResultSchema.safeParse(json);
    if (!parsed.success) throw new Error(`Claude Code returned unexpected JSON: ${z.prettifyError(parsed.error)}`);
    const payload = parsed.data;
    if (payload.is_error || exitCode !== 0) {
      throw new Error(`Claude Code failed (${payload.terminal_reason ?? `exit ${exitCode}`}): ${payload.result ?? stderr.trim()}`);
    }
    return {
      text: payload.result ?? "",
      model: Object.keys(payload.modelUsage ?? {})[0] ?? request.model,
      stopReason: payload.stop_reason ?? null,
      usage: payload.usage,
      reportedCostUsd: payload.total_cost_usd,
      elapsedMs: performance.now() - started,
    };
  }
}
