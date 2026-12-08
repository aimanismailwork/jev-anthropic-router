import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { after, before, beforeEach, describe, it } from "node:test";
import { z } from "zod";
import type { DecisionLog } from "../src/log.js";
import { createProxy } from "../src/proxy.js";
import { StickyStore } from "../src/sticky.js";
import { messagesRequestSchema, type MessagesRequest } from "../src/types.js";
import { answers, FakeJudge, oneHot, testRouter, until } from "./helpers.js";

const errorBodySchema = z.object({ type: z.literal("error"), error: z.object({ type: z.string(), message: z.string() }) });

interface Captured {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

const MESSAGE = (model: string) =>
  JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1_000, output_tokens: 200 },
  });

const SSE_EVENTS = [
  'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":50,"output_tokens":1}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":12}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
];

async function listen(server: Server): Promise<string> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

/** The request the proxy sent upstream, validated as a Messages request. */
function sent(captured: Captured[], index = 0): MessagesRequest {
  return messagesRequestSchema.parse(JSON.parse(captured[index]?.body ?? ""));
}

describe("proxy", () => {
  const captured: Captured[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    captured.push({ method: req.method ?? "", path: req.url ?? "", headers: req.headers, body });
    const parsed = body ? messagesRequestSchema.safeParse(JSON.parse(body)).data : undefined;
    if (parsed?.stream) {
      res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_stream" });
      for (const event of SSE_EVENTS) res.write(event);
      res.end();
      return;
    }
    if (req.url === "/v1/messages/count_tokens") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"input_tokens":42}');
      return;
    }
    res.writeHead(200, { "content-type": "application/json", "request-id": "req_plain" });
    res.end(MESSAGE(parsed?.model ?? "unknown"));
  });

  const judge = new FakeJudge(state => {
    if (state.latest_user_message.includes("hard")) return answers({ reasoning: oneHot(3, 5) });
    return answers();
  });
  const entries: Array<Record<string, unknown>> = [];
  const log: DecisionLog = {
    write: async entry => {
      entries.push(entry);
    },
  };
  let proxy: Server;
  let base: string;

  before(async () => {
    const upstreamUrl = await listen(upstream);
    proxy = createProxy({
      router: testRouter(judge),
      sticky: new StickyStore({ maxEntries: 100, ttlMs: 60_000 }),
      upstreamUrl,
      log,
      shadow: true,
      baselineModel: "claude-opus-5-5",
    });
    base = await listen(proxy);
  });

  after(() => {
    proxy.close();
    upstream.close();
  });

  beforeEach(() => {
    captured.length = 0;
    entries.length = 0;
  });

  const post = (body: unknown, headers: Record<string, string> = {}, path = "/v1/messages") =>
    fetch(`${base}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2026-10-21", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });

  it("forwards requests for real models byte for byte, with no routing headers", async () => {
    const raw = '{"model":"claude-opus-5-5","max_tokens":10,  "messages":[{"role":"user","content":"hi"}]}';
    const calls = judge.routingCalls;
    const response = await post(raw, { "x-api-key": "sk-client" });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("x-jev-model"), null);
    assert.equal(captured[0]?.body, raw);
    assert.equal(captured[0]?.headers["x-api-key"], "sk-client");
    assert.match(await response.text(), /"model":"claude-opus-5-5"/);
    // Shadow mode judges the request after the response, without changing it.
    await until(() => entries.length === 1);
    assert.equal(entries[0]?.kind, "shadow");
    assert.equal(entries[0]?.model, "claude-haiku-5-5");
    assert.equal(judge.routingCalls, calls + 1);
  });

  it("routes jev-auto: rewrites model and effort, forwards credentials, and reports the route", async () => {
    const response = await post(
      { model: "jev-auto", max_tokens: 64_000, messages: [{ role: "user", content: "hello there" }] },
      { authorization: "Bearer sk-client" },
    );
    assert.equal(response.status, 200);
    const request = sent(captured);
    assert.equal(request.model, "claude-haiku-5-5");
    assert.deepEqual(request.output_config, { effort: "low" });
    assert.equal(captured[0]?.headers.authorization, "Bearer sk-client");
    assert.equal(captured[0]?.headers["anthropic-version"], "2026-10-21");
    assert.equal(response.headers.get("x-jev-model"), "claude-haiku-5-5");
    assert.equal(response.headers.get("x-jev-tier"), "haiku");
    assert.equal(response.headers.get("x-jev-effort"), "low");
    assert.equal(response.headers.get("x-jev-sticky"), "new");
    assert.equal(response.headers.get("request-id"), "req_plain");
    await response.text();
    await until(() => entries.length === 1);
    assert.equal(entries[0]?.kind, "route");
    const { costUsd, baselineCostUsd } = entries[0] ?? {};
    assert.ok(typeof costUsd === "number" && typeof baselineCostUsd === "number" && costUsd < baselineCostUsd);
  });

  it("relays a streamed response unchanged and logs its usage", async () => {
    const response = await post({
      model: "jev-auto",
      max_tokens: 64_000,
      stream: true,
      messages: [{ role: "user", content: "stream me a greeting" }],
    });
    assert.equal(response.headers.get("content-type"), "text/event-stream");
    assert.equal(await response.text(), SSE_EVENTS.join(""));
    await until(() => entries.length === 1);
    assert.deepEqual(entries[0]?.upstream, {
      status: 200,
      model: "claude-haiku-5-5",
      stopReason: "end_turn",
      usage: { input_tokens: 50, output_tokens: 12 },
    });
  });

  it("keeps a tool loop on its pinned model without asking Jev, and only moves up on new user turns", async () => {
    const opening = { role: "user", content: "Help me with this repo" };
    const turn = (messages: MessagesRequest["messages"]) => post({ model: "jev-auto", max_tokens: 64_000, messages });

    const first = await turn([opening]);
    assert.equal(first.headers.get("x-jev-model"), "claude-haiku-5-5");

    const callsBefore = judge.routingCalls;
    const continuation = await turn([
      opening,
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "ls", input: {} }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "src tests" }] },
    ]);
    assert.equal(continuation.headers.get("x-jev-sticky"), "continuation");
    assert.equal(continuation.headers.get("x-jev-model"), "claude-haiku-5-5");
    assert.equal(judge.routingCalls, callsBefore);

    const harder = await turn([opening, { role: "assistant", content: "ok" }, { role: "user", content: "Now the hard part: redesign the scheduler" }]);
    assert.equal(harder.headers.get("x-jev-sticky"), "upgrade");
    assert.equal(harder.headers.get("x-jev-model"), "claude-opus-5-5");

    const easier = await turn([opening, { role: "assistant", content: "done" }, { role: "user", content: "thanks!" }]);
    assert.equal(easier.headers.get("x-jev-sticky"), "held");
    assert.equal(easier.headers.get("x-jev-model"), "claude-opus-5-5");
    await Promise.all([first.text(), continuation.text(), harder.text(), easier.text()]);
  });

  it("answers 400 when no model within the ceiling accepts the request", async () => {
    const response = await post({
      model: "jev-auto-haiku",
      max_tokens: 1_000,
      thinking: { type: "between_tools" },
      messages: [{ role: "user", content: "hi" }],
    });
    assert.equal(response.status, 400);
    assert.equal(errorBodySchema.parse(await response.json()).error.type, "invalid_request_error");
    assert.equal(captured.length, 0);
  });

  it("gives count_tokens a concrete model", async () => {
    const response = await post(
      { model: "jev-auto", messages: [{ role: "user", content: "count me" }] },
      {},
      "/v1/messages/count_tokens",
    );
    assert.equal(response.status, 200);
    assert.equal(sent(captured).model, "claude-sonnet-5-5");
    assert.deepEqual(await response.json(), { input_tokens: 42 });
  });

  it("returns 502 in the Anthropic error shape when the upstream is unreachable", async () => {
    const dead = createProxy({
      router: testRouter(judge),
      sticky: new StickyStore({ maxEntries: 10, ttlMs: 1_000 }),
      upstreamUrl: "http://127.0.0.1:9",
    });
    const deadBase = await listen(dead);
    try {
      const response = await fetch(`${deadBase}/v1/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-haiku-5-5", max_tokens: 5, messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(response.status, 502);
      assert.equal(errorBodySchema.parse(await response.json()).error.type, "api_error");
    } finally {
      dead.close();
    }
  });
});
