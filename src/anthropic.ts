import { z } from "zod";
import { usageSchema, type Usage } from "./types.js";

/** Current Messages API version (Anthropic docs, December 2026). Sent only when a client omits it. */
export const DEFAULT_ANTHROPIC_VERSION = "2026-10-21";
export const DEFAULT_UPSTREAM_URL = "https://api.anthropic.com";

export interface SseEvent {
  event: string | undefined;
  data: string;
}

/** Incremental Server-Sent Events parser: push bytes as they arrive, receive complete events. */
export class SseParser {
  #buffer = "";
  readonly #decoder = new TextDecoder();

  push(chunk: Uint8Array): SseEvent[] {
    this.#buffer += this.#decoder.decode(chunk, { stream: true });
    const events: SseEvent[] = [];
    for (let match = /\r?\n\r?\n/.exec(this.#buffer); match !== null; match = /\r?\n\r?\n/.exec(this.#buffer)) {
      const raw = this.#buffer.slice(0, match.index);
      this.#buffer = this.#buffer.slice(match.index + match[0].length);
      let event: string | undefined;
      const data: string[] = [];
      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      if (event !== undefined || data.length > 0) events.push({ event, data: data.join("\n") });
    }
    return events;
  }
}

/** Usage fields as they appear in stream events, where any of them may be missing. */
const usagePartSchema = z.looseObject({
  input_tokens: z.number().nullish(),
  output_tokens: z.number().nullish(),
  cache_read_input_tokens: z.number().nullish(),
  cache_creation_input_tokens: z.number().nullish(),
});

const streamEventSchema = z.discriminatedUnion("type", [
  z.looseObject({
    type: z.literal("message_start"),
    message: z.looseObject({ model: z.string().optional(), usage: usagePartSchema.optional() }),
  }),
  z.looseObject({
    type: z.literal("message_delta"),
    delta: z.looseObject({ stop_reason: z.string().nullish() }).optional(),
    usage: usagePartSchema.optional(),
  }),
  z.looseObject({
    type: z.literal("content_block_delta"),
    delta: z.looseObject({ type: z.string(), text: z.string().optional() }),
  }),
  z.looseObject({ type: z.literal("error"), error: z.looseObject({ type: z.string(), message: z.string() }) }),
]);

const USAGE_FIELDS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"] as const;

/** Collects what the router needs from a streamed Messages response. */
export class MessageStreamAccumulator {
  model: string | undefined;
  usage: Usage | undefined;
  stopReason: string | null = null;
  text = "";
  error: { type: string; message: string } | undefined;

  /** Without text collection, the per-token `content_block_delta` events are never parsed. */
  constructor(private readonly collectText: boolean) {}

  add(event: SseEvent): void {
    if (event.event === "content_block_delta" && !this.collectText) return;
    if (event.event === "ping" || event.event === "content_block_start" || event.event === "content_block_stop") return;
    let json: unknown;
    try {
      json = JSON.parse(event.data);
    } catch {
      return;
    }
    const parsed = streamEventSchema.safeParse(json);
    if (!parsed.success) return;
    const payload = parsed.data;
    switch (payload.type) {
      case "message_start":
        this.model = payload.message.model;
        this.#mergeUsage(payload.message.usage);
        break;
      case "message_delta":
        this.stopReason = payload.delta?.stop_reason ?? this.stopReason;
        this.#mergeUsage(payload.usage);
        break;
      case "content_block_delta":
        if (this.collectText && payload.delta.type === "text_delta") this.text += payload.delta.text ?? "";
        break;
      case "error":
        this.error = { type: payload.error.type, message: payload.error.message };
        break;
    }
  }

  /** Later events report cumulative totals, so each reported field replaces the earlier value. */
  #mergeUsage(part: z.infer<typeof usagePartSchema> | undefined): void {
    if (part === undefined) return;
    const usage: Usage = { input_tokens: 0, output_tokens: 0, ...this.usage };
    for (const field of USAGE_FIELDS) {
      const value = part[field];
      if (typeof value === "number") usage[field] = value;
    }
    this.usage = usage;
  }
}

const messageResponseSchema = z.looseObject({
  model: z.string().optional(),
  usage: usageSchema.optional(),
  stop_reason: z.string().nullish(),
  content: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).optional(),
});

/** The fields the router reads from a Messages response. */
export interface MessageSummary {
  model: string | undefined;
  usage: Usage | undefined;
  stopReason: string | null;
  text: string;
}

/** Undefined when the body is not a Messages response. */
export function summarizeMessage(body: unknown): MessageSummary | undefined {
  const parsed = messageResponseSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const message = parsed.data;
  const text = (message.content ?? []).map(block => (block.type === "text" ? (block.text ?? "") : "")).join("");
  return { model: message.model, usage: message.usage, stopReason: message.stop_reason ?? null, text };
}
