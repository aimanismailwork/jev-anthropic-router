import { createHash } from "node:crypto";
import { contentBlocksSchema, isEffort, type ContentBlock, type Effort, type Message, type MessagesRequest } from "./types.js";

/** Facts about a request that code can read directly, without a model. */
export interface RequestFeatures {
  /** Text of the most recent user turn that contains more than tool results. */
  latestUserText: string;
  /** The last message is a user turn made only of `tool_result` blocks: an agent loop continuing. */
  isContinuation: boolean;
  /** Stable across the turns of one conversation: system prompt, tool names, first user message. */
  conversationKey: string;
  imageCount: number;
  documentCount: number;
  toolCount: number;
  /** `tool_choice` of type `any` or `tool`. */
  forcedToolChoice: boolean;
  thinkingType: string | undefined;
  /** `output_config.effort` the client set; the router never overrides it. */
  clientEffort: Effort | undefined;
  maxTokens: number | undefined;
  /** Characters of text across system, tools and messages, for rough token estimates. */
  promptChars: number;
}

export interface StateLimits {
  systemChars: number;
  latestUserChars: number;
  priorTurns: number;
  priorTurnChars: number;
  tools: number;
  toolDescriptionChars: number;
}

/** Keeps the Jev state near 40k characters (about 10k tokens), well inside Jev's 32k-token per-question limit. */
export const DEFAULT_STATE_LIMITS: StateLimits = {
  systemChars: 4_000,
  latestUserChars: 24_000,
  priorTurns: 6,
  priorTurnChars: 1_500,
  tools: 40,
  toolDescriptionChars: 160,
};

/**
 * The structured view of a request that Jev judges. Empty parts are omitted, never undefined, so the
 * state is plain JSON (a type alias, so it satisfies the SDK's JSON object type).
 */
export type JevState = {
  latest_user_message: string;
  system_prompt?: string;
  conversation?: Array<{ role: string; text: string }>;
  tools_available?: string[];
  attachments?: { images: number; documents: number };
};

/** Keeps the head and the tail of long text, which usually hold the instruction and the question. */
export function truncateMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const marker = `\n…[${text.length - maxChars} characters omitted]…\n`;
  const keep = Math.max(0, maxChars - marker.length);
  const head = Math.ceil(keep * 0.6);
  return text.slice(0, head) + marker + text.slice(text.length - (keep - head));
}

function stringify(value: unknown, maxChars: number): string {
  if (typeof value === "string") return truncateMiddle(value, maxChars);
  try {
    return truncateMiddle(JSON.stringify(value) ?? "", maxChars);
  } catch {
    return "";
  }
}

/** Readable text for one content block. Thinking is skipped; media become placeholders. */
export function blockText(block: ContentBlock): string {
  switch (block.type) {
    case "text":
      return typeof block.text === "string" ? block.text : "";
    case "image":
      return "[image]";
    case "document": {
      const title = typeof block.title === "string" ? `: ${block.title}` : "";
      return `[document${title}]`;
    }
    case "tool_use":
    case "server_tool_use":
      return `[tool call ${String(block.name ?? "")}: ${stringify(block.input, 300)}]`;
    case "tool_result": {
      const nested = contentBlocksSchema.safeParse(block.content);
      const text = nested.success ? nested.data.map(blockText).join("\n") : stringify(block.content, 500);
      return `[tool result: ${truncateMiddle(text, 500)}]`;
    }
    case "thinking":
    case "redacted_thinking":
      return "";
    default:
      return `[${block.type}]`;
  }
}

export function contentText(content: Message["content"] | undefined): string {
  if (content === undefined) return "";
  if (typeof content === "string") return content;
  return content
    .map(blockText)
    .filter(part => part.length > 0)
    .join("\n");
}

function systemText(system: MessagesRequest["system"]): string {
  if (system === undefined) return "";
  return typeof system === "string" ? system : contentText(system);
}

function isToolResultOnly(message: Message): boolean {
  return (
    message.role === "user" &&
    Array.isArray(message.content) &&
    message.content.length > 0 &&
    message.content.every(block => block.type === "tool_result")
  );
}

/** Index of the latest user turn that carries a request, not only tool results. */
function latestUserTurnIndex(messages: Message[]): number {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message && message.role === "user" && !isToolResultOnly(message)) return index;
  }
  return -1;
}

function countBlocks(content: Message["content"] | undefined, type: string): number {
  if (!Array.isArray(content)) return 0;
  return content.reduce((count, block) => {
    if (block.type === type) return count + 1;
    if (block.type !== "tool_result") return count;
    const nested = contentBlocksSchema.safeParse(block.content);
    return nested.success ? count + countBlocks(nested.data, type) : count;
  }, 0);
}

export function conversationKey(request: MessagesRequest): string {
  const firstUser = request.messages.find(message => message.role === "user");
  const tools = (request.tools ?? []).map(tool => tool.name ?? tool.type ?? "tool").join(",");
  const material = [systemText(request.system), tools, contentText(firstUser?.content)].join("\u0000");
  return createHash("sha256").update(material).digest("hex").slice(0, 32);
}

export function extractFeatures(request: MessagesRequest): RequestFeatures {
  const messages = request.messages ?? [];
  const latestIndex = latestUserTurnIndex(messages);
  const latest = latestIndex >= 0 ? messages[latestIndex] : undefined;
  const last = messages.at(-1);
  const toolChoiceType = request.tool_choice?.type;
  const effort = request.output_config?.effort;
  // Tool schemas are billed as input tokens, so they count toward the size estimate.
  const promptChars =
    systemText(request.system).length +
    JSON.stringify(request.tools ?? []).length +
    messages.reduce((sum, message) => sum + contentText(message.content).length, 0);
  return {
    latestUserText: contentText(latest?.content),
    isContinuation: last !== undefined && isToolResultOnly(last),
    conversationKey: conversationKey(request),
    imageCount: messages.reduce((sum, message) => sum + countBlocks(message.content, "image"), 0),
    documentCount: messages.reduce((sum, message) => sum + countBlocks(message.content, "document"), 0),
    toolCount: request.tools?.length ?? 0,
    forcedToolChoice: toolChoiceType === "any" || toolChoiceType === "tool",
    thinkingType: request.thinking?.type,
    clientEffort: isEffort(effort) ? effort : undefined,
    maxTokens: typeof request.max_tokens === "number" ? request.max_tokens : undefined,
    promptChars,
  };
}

/** Builds the truncated, structured state Jev judges. No image or document bytes are included. */
export function buildJevState(request: MessagesRequest, limits: StateLimits = DEFAULT_STATE_LIMITS): JevState {
  const messages = request.messages ?? [];
  const latestIndex = latestUserTurnIndex(messages);
  const latest = latestIndex >= 0 ? messages[latestIndex] : undefined;
  const latestText = truncateMiddle(contentText(latest?.content), limits.latestUserChars);
  const state: JevState = { latest_user_message: latestText.length > 0 ? latestText : "(empty message)" };

  const system = systemText(request.system);
  if (system.length > 0) state.system_prompt = truncateMiddle(system, limits.systemChars);

  const prior = (latestIndex >= 0 ? messages.slice(0, latestIndex) : messages)
    .slice(-limits.priorTurns)
    .map(message => ({ role: message.role, text: truncateMiddle(contentText(message.content), limits.priorTurnChars) }))
    .filter(turn => turn.text.length > 0);
  if (prior.length > 0) state.conversation = prior;

  const tools = (request.tools ?? []).slice(0, limits.tools).map(tool => {
    const name = tool.name ?? tool.type ?? "tool";
    const description = typeof tool.description === "string" ? tool.description : "";
    return description ? `${name}: ${truncateMiddle(description, limits.toolDescriptionChars)}` : name;
  });
  if (tools.length > 0) state.tools_available = tools;

  const images = countBlocks(latest?.content, "image");
  const documents = countBlocks(latest?.content, "document");
  if (images > 0 || documents > 0) state.attachments = { images, documents };
  return state;
}
