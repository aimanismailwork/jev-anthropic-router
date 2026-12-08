import { z } from "zod";

export const TIER_NAMES = ["haiku", "sonnet", "opus", "fable"] as const;
export type TierName = (typeof TIER_NAMES)[number];

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export function tierRank(tier: TierName): number {
  return TIER_NAMES.indexOf(tier);
}

export function effortRank(effort: Effort): number {
  return EFFORTS.indexOf(effort);
}

export function isTierName(value: unknown): value is TierName {
  return typeof value === "string" && (TIER_NAMES as readonly string[]).includes(value);
}

export function isEffort(value: unknown): value is Effort {
  return typeof value === "string" && (EFFORTS as readonly string[]).includes(value);
}

/*
 * Wire shapes. Each schema names only the fields the router reads and keeps every other field
 * (`looseObject`), so a validated request forwards exactly what the client sent.
 */

export const contentBlockSchema = z.looseObject({ type: z.string() });
export type ContentBlock = z.infer<typeof contentBlockSchema>;
export const contentBlocksSchema = z.array(contentBlockSchema);

export const messageSchema = z.looseObject({
  role: z.string(),
  content: z.union([z.string(), contentBlocksSchema]),
});
export type Message = z.infer<typeof messageSchema>;

/** A Messages API request, as far as routing needs it. */
export const messagesRequestSchema = z.looseObject({
  model: z.string(),
  messages: z.array(messageSchema),
  max_tokens: z.number().optional(),
  system: z.union([z.string(), contentBlocksSchema]).optional(),
  tools: z
    .array(z.looseObject({ name: z.string().optional(), description: z.string().optional(), type: z.string().optional() }))
    .optional(),
  tool_choice: z.looseObject({ type: z.string(), name: z.string().optional() }).optional(),
  thinking: z.looseObject({ type: z.string() }).optional(),
  /** `effort` stays a string here so an unfamiliar level is forwarded rather than rejected. */
  output_config: z.looseObject({ effort: z.string().optional() }).optional(),
  stream: z.boolean().optional(),
});
export type MessagesRequest = z.infer<typeof messagesRequestSchema>;

/** Token usage as the Messages API reports it. */
export const usageSchema = z.looseObject({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_input_tokens: z.number().nullish(),
  cache_creation_input_tokens: z.number().nullish(),
});
export type Usage = z.infer<typeof usageSchema>;
