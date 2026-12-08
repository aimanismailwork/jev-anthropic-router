import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  DEFAULT_ANTHROPIC_VERSION,
  MessageStreamAccumulator,
  SseParser,
  summarizeMessage,
  type MessageSummary,
} from "./anthropic.js";
import { estimateCostUsd, jevCostUsd } from "./catalog.js";
import { extractFeatures, type RequestFeatures } from "./features.js";
import type { DecisionLog } from "./log.js";
import { NoEligibleModelError, parseRoutedModel, type RouteDecision, type Router } from "./router.js";
import { applyPin, continuationDecision, type StickyStatus, type StickyStore } from "./sticky.js";
import { messagesRequestSchema, type MessagesRequest, type TierName } from "./types.js";

export interface ProxyOptions {
  router: Router;
  sticky: StickyStore;
  /** Anthropic API root, e.g. https://api.anthropic.com. */
  upstreamUrl: string;
  log?: DecisionLog;
  /** Log the decision Jev would make for requests that name a real model, without changing them. */
  shadow?: boolean;
  /** Include the latest user message in decision log entries. */
  includePrompts?: boolean;
  /** Model whose price the log compares against, e.g. claude-opus-5-5. */
  baselineModel?: string;
  fetch?: typeof fetch;
  maxBodyBytes?: number;
}

/** Request headers that belong to one hop, or that the proxy recomputes. */
const REQUEST_HEADERS_DROPPED: Record<string, true> = {
  host: true,
  connection: true,
  "keep-alive": true,
  "proxy-authorization": true,
  "proxy-connection": true,
  te: true,
  trailer: true,
  "transfer-encoding": true,
  upgrade: true,
  "content-length": true,
  "accept-encoding": true,
};

/** `fetch` decompresses bodies, so encoding and length headers from upstream no longer apply. */
const RESPONSE_HEADERS_DROPPED: Record<string, true> = {
  connection: true,
  "keep-alive": true,
  "transfer-encoding": true,
  "content-encoding": true,
  "content-length": true,
};

const DEFAULT_MAX_BODY_BYTES = 64 * 1024 * 1024;

class PayloadTooLargeError extends Error {}

interface ForwardOutcome {
  status: number;
  summary?: MessageSummary | undefined;
}

function sendError(res: ServerResponse, status: number, type: string, message: string): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ type: "error", error: { type, message } }));
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > limit) throw new PayloadTooLargeError(`Request body exceeds ${limit} bytes`);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** A request the router can read, or undefined to forward the body untouched and let the API answer. */
function parseRequest(body: Buffer): MessagesRequest | undefined {
  let json: unknown;
  try {
    json = JSON.parse(body.toString("utf8"));
  } catch {
    return undefined;
  }
  const parsed = messagesRequestSchema.safeParse(json);
  return parsed.success ? parsed.data : undefined;
}

/** Header values must be printable ASCII; reasons contain arrows and minus signs. */
function headerValue(text: string): string {
  return text
    .replaceAll("→", "->")
    .replaceAll("−", "-")
    .replace(/[^\x20-\x7e]/g, "?")
    .slice(0, 1024);
}

function routeHeaders(decision: RouteDecision, status: StickyStatus): Record<string, string> {
  return {
    "x-jev-model": decision.model,
    "x-jev-tier": decision.tier,
    "x-jev-effort": decision.effort,
    "x-jev-reason": headerValue(decision.reasons.join("; ")),
    "x-jev-route-ms": decision.routeMs.toFixed(0),
    "x-jev-sticky": status,
  };
}

/** Forwards the request upstream and relays the response, streaming SSE without buffering it. */
async function forward(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  body: Buffer | string,
  extraHeaders: Record<string, string>,
  options: ProxyOptions,
): Promise<ForwardOutcome> {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || Object.hasOwn(REQUEST_HEADERS_DROPPED, name)) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  if (!headers.has("anthropic-version")) headers.set("anthropic-version", DEFAULT_ANTHROPIC_VERSION);

  const controller = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) controller.abort();
  });
  const method = req.method ?? "GET";
  let upstream: Response;
  try {
    upstream = await (options.fetch ?? fetch)(new URL(url.pathname + url.search, options.upstreamUrl), {
      method,
      headers,
      ...(method === "GET" || method === "HEAD" ? {} : { body }),
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) return { status: 499 };
    sendError(res, 502, "api_error", `Upstream request failed: ${error instanceof Error ? error.message : String(error)}`);
    return { status: 502 };
  }

  const responseHeaders: Record<string, string> = {};
  upstream.headers.forEach((value, name) => {
    if (!Object.hasOwn(RESPONSE_HEADERS_DROPPED, name)) responseHeaders[name] = value;
  });
  res.writeHead(upstream.status, { ...responseHeaders, ...extraHeaders });
  if (upstream.body === null) {
    res.end();
    return { status: upstream.status };
  }

  if (upstream.headers.get("content-type")?.includes("text/event-stream")) {
    const parser = new SseParser();
    const stream = new MessageStreamAccumulator(false);
    try {
      for await (const chunk of upstream.body) {
        if (!res.write(chunk)) {
          const { promise, resolve } = Promise.withResolvers<void>();
          res.once("drain", resolve);
          res.once("close", resolve);
          await promise;
        }
        for (const event of parser.push(chunk)) stream.add(event);
      }
      res.end();
    } catch {
      res.destroy();
      return { status: controller.signal.aborted ? 499 : 502 };
    }
    return {
      status: upstream.status,
      summary: { model: stream.model, usage: stream.usage, stopReason: stream.stopReason, text: stream.text },
    };
  }

  const bytes = Buffer.from(await upstream.arrayBuffer());
  res.end(bytes);
  if (!upstream.ok) return { status: upstream.status };
  try {
    return { status: upstream.status, summary: summarizeMessage(JSON.parse(bytes.toString("utf8"))) };
  } catch {
    return { status: upstream.status };
  }
}

function logEntry(
  kind: "route" | "shadow",
  request: MessagesRequest,
  features: RequestFeatures,
  decision: RouteDecision,
  outcome: ForwardOutcome,
  options: ProxyOptions,
  sticky?: StickyStatus,
): Record<string, unknown> {
  const { catalog } = options.router;
  const usage = outcome.summary?.usage;
  const served = catalog.find(spec => spec.id === (kind === "route" ? decision.model : request.model));
  const routed = catalog.find(spec => spec.id === decision.model);
  const baseline = catalog.find(spec => spec.id === options.baselineModel);
  return {
    ts: new Date().toISOString(),
    kind,
    conversation: features.conversationKey,
    sticky,
    requestedModel: request.model,
    model: decision.model,
    tier: decision.tier,
    effort: decision.effort,
    effortSource: decision.effortSource,
    required: decision.required,
    ceiling: decision.ceiling,
    constrained: decision.constrained,
    fallback: decision.fallback,
    reasons: decision.reasons,
    levels: decision.levels,
    answers: decision.answers,
    jev: decision.jev && { ...decision.jev, costUsd: jevCostUsd(decision.jev.inputTokens) },
    routeMs: Math.round(decision.routeMs),
    stream: request.stream === true,
    upstream: { status: outcome.status, model: outcome.summary?.model, stopReason: outcome.summary?.stopReason, usage },
    costUsd: usage && served ? estimateCostUsd(served, usage) : undefined,
    routedCostUsd: kind === "shadow" && usage && routed ? estimateCostUsd(routed, usage) : undefined,
    baselineCostUsd: usage && baseline ? estimateCostUsd(baseline, usage) : undefined,
    prompt: options.includePrompts ? features.latestUserText : undefined,
  };
}

async function routeMessages(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  request: MessagesRequest,
  requestedCeiling: TierName | undefined,
  options: ProxyOptions,
): Promise<void> {
  const { router, sticky } = options;
  const features = extractFeatures(request);
  const ceiling = router.ceilingFor(requestedCeiling);
  const pin = sticky.get(features.conversationKey);
  let decision: RouteDecision | undefined;
  let status: StickyStatus = "continuation";
  try {
    if (features.isContinuation && pin !== undefined) decision = continuationDecision(pin, router, features, ceiling);
    if (decision === undefined) {
      ({ decision, status } = applyPin(await router.route(request, { ceiling }), pin, router, features));
    }
  } catch (error) {
    if (!(error instanceof NoEligibleModelError)) throw error;
    sendError(res, 400, "invalid_request_error", error.message);
    return;
  }
  sticky.set(features.conversationKey, { model: decision.model, tier: decision.tier, effort: decision.effort });
  const outcome = await forward(req, res, url, JSON.stringify(router.apply(request, decision)), routeHeaders(decision, status), options);
  await options.log?.write(logEntry("route", request, features, decision, outcome, options, status));
}

/** Token counting needs a concrete model: the conversation's pin, else the fallback, else the strongest eligible. */
async function routeCountTokens(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  request: MessagesRequest,
  requestedCeiling: TierName | undefined,
  options: ProxyOptions,
): Promise<void> {
  const { router, sticky } = options;
  const features = extractFeatures(request);
  const eligible = router.eligible(features, router.ceilingFor(requestedCeiling));
  const pinned = sticky.get(features.conversationKey)?.model;
  const spec =
    eligible.find(candidate => candidate.id === pinned) ??
    eligible.find(candidate => candidate.id === router.config.fallbackModel) ??
    eligible.at(-1);
  if (spec === undefined) {
    sendError(res, 400, "invalid_request_error", "No model within the ceiling accepts this request.");
    return;
  }
  await forward(req, res, url, JSON.stringify({ ...request, model: spec.id }), { "x-jev-model": spec.id }, options);
}

async function shadowMessages(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  body: Buffer,
  request: MessagesRequest,
  options: ProxyOptions,
): Promise<void> {
  const outcome = await forward(req, res, url, body, {}, options);
  if (outcome.status !== 200 || options.log === undefined) return;
  try {
    const decision = await options.router.route(request);
    await options.log.write(logEntry("shadow", request, extractFeatures(request), decision, outcome, options));
  } catch (error) {
    if (!(error instanceof NoEligibleModelError)) throw error;
  }
}

async function handle(req: IncomingMessage, res: ServerResponse, options: ProxyOptions): Promise<void> {
  const url = new URL(req.url ?? "/", "http://proxy.local");
  if (req.method === "GET" && url.pathname === "/healthz") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
    return;
  }
  let body: Buffer;
  try {
    body = await readBody(req, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
  } catch (error) {
    if (!(error instanceof PayloadTooLargeError)) throw error;
    sendError(res, 413, "request_too_large", error.message);
    return;
  }
  const isMessages = url.pathname === "/v1/messages";
  const isCountTokens = url.pathname === "/v1/messages/count_tokens";
  const request = req.method === "POST" && (isMessages || isCountTokens) ? parseRequest(body) : undefined;
  const routed = request === undefined ? undefined : parseRoutedModel(request.model);
  if (request !== undefined && routed !== undefined) {
    const route = isMessages ? routeMessages : routeCountTokens;
    await route(req, res, url, request, routed.ceiling, options);
    return;
  }
  if (request !== undefined && isMessages && options.shadow) {
    await shadowMessages(req, res, url, body, request, options);
    return;
  }
  await forward(req, res, url, body, {}, options);
}

/**
 * An Anthropic-compatible proxy. `POST /v1/messages` with model `jev-auto` or `jev-auto-<tier>` is
 * routed; every other request is forwarded byte for byte. Client credentials pass through; the
 * proxy holds no Anthropic key.
 */
export function createProxy(options: ProxyOptions): Server {
  return createServer((req, res) => {
    handle(req, res, options).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (res.headersSent) res.destroy(error instanceof Error ? error : undefined);
      else sendError(res, 500, "api_error", `Router error: ${message}`);
    });
  });
}
