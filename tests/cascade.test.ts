import assert from "node:assert/strict";
import { once } from "node:events";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { runRouted, type RunOptions } from "../src/cascade.js";
import { AnthropicApiChannel, ClaudeCodeChannel, claudeCodeInvocation, type Channel, type ChannelResult } from "../src/channels.js";
import { messagesRequestSchema, type MessagesRequest } from "../src/types.js";
import { FakeJudge, PASSING_CHECKS, testRouter } from "./helpers.js";

class FakeChannel implements Channel {
  readonly id = "api";
  readonly requests: MessagesRequest[] = [];

  constructor(private readonly reply: (request: MessagesRequest, attempt: number) => Partial<ChannelResult> | Error = () => ({})) {}

  async execute(request: MessagesRequest): Promise<ChannelResult> {
    this.requests.push(request);
    const result = this.reply(request, this.requests.length);
    if (result instanceof Error) throw result;
    return {
      text: `answer from ${request.model}`,
      model: request.model,
      stopReason: "end_turn",
      usage: { input_tokens: 1_000, output_tokens: 500 },
      reportedCostUsd: undefined,
      elapsedMs: 1,
      ...result,
    };
  }
}

const request: MessagesRequest = { model: "jev-auto", max_tokens: 64_000, messages: [{ role: "user", content: "Summarize the meeting notes" }] };

async function run(channel: Channel, judge: FakeJudge, options: RunOptions) {
  return runRouted(request, { router: testRouter(judge), channel, judge, baselineModel: "claude-opus-5-5" }, options);
}

describe("runRouted", () => {
  it("escalates one tier when a check fires, then accepts the stronger model's answer", async () => {
    const judge = new FakeJudge(undefined, state =>
      state.response.includes("haiku") ? { ...PASSING_CHECKS, incomplete: 0.92 } : PASSING_CHECKS,
    );
    const channel = new FakeChannel();
    const result = await run(channel, judge, { verify: true, maxAttempts: 3 });
    assert.equal(result.outcome, "accepted");
    assert.equal(result.text, "answer from claude-sonnet-5-5");
    assert.deepEqual(
      channel.requests.map(sent => sent.model),
      ["claude-haiku-5-5", "claude-sonnet-5-5"],
    );
    assert.deepEqual(result.receipt.attempts[0]?.fired, ["incomplete"]);
    assert.deepEqual(result.receipt.attempts[1]?.fired, []);
    assert.equal(result.receipt.verified, true);
    // One routing judgment plus two verifications.
    assert.equal(result.receipt.jevInputTokens, 2_000);
    const [first, second] = result.receipt.attempts;
    assert.ok(first?.costUsd !== undefined && second?.costUsd !== undefined);
    assert.equal(result.receipt.costUsd, first.costUsd + second.costUsd);
    assert.ok(result.receipt.baselineCostUsd !== undefined && result.receipt.baselineCostUsd > second.costUsd);
  });

  it("runs once without asking Jev to check when verification is off", async () => {
    const judge = new FakeJudge();
    const channel = new FakeChannel();
    const result = await run(channel, judge, {});
    assert.equal(result.outcome, "accepted");
    assert.equal(channel.requests.length, 1);
    assert.equal(judge.verificationCalls, 0);
    assert.equal(result.receipt.verified, false);
  });

  it("returns a refusal as is instead of retrying it on a stronger model", async () => {
    const judge = new FakeJudge();
    const channel = new FakeChannel(() => ({ stopReason: "refusal", text: "" }));
    const result = await run(channel, judge, { verify: true });
    assert.equal(result.outcome, "refused");
    assert.equal(channel.requests.length, 1);
    assert.equal(judge.verificationCalls, 0);
  });

  it("reports exhaustion when the last allowed attempt still fails its checks", async () => {
    const judge = new FakeJudge(undefined, () => ({ ...PASSING_CHECKS, visible_error: 0.95 }));
    const channel = new FakeChannel();
    const result = await run(channel, judge, { verify: true, maxAttempts: 2 });
    assert.equal(result.outcome, "escalation_exhausted");
    assert.equal(channel.requests.length, 2);
    assert.equal(result.text, "answer from claude-sonnet-5-5");
  });

  it("does not verify on the strongest model the ceiling allows", async () => {
    const judge = new FakeJudge();
    const result = await run(new FakeChannel(), judge, { verify: true, ceiling: "haiku" });
    assert.equal(result.outcome, "accepted");
    assert.equal(result.receipt.verified, false);
    assert.equal(judge.verificationCalls, 0);
    assert.match(result.receipt.notes[0] ?? "", /strongest eligible model/);
  });

  it("keeps the answer when Jev can't verify it", async () => {
    const judge = new FakeJudge(undefined, () => new Error("timeout"));
    const result = await run(new FakeChannel(), judge, { verify: true });
    assert.equal(result.outcome, "accepted");
    assert.equal(result.receipt.verified, false);
    assert.match(result.receipt.notes[0] ?? "", /Jev was unavailable \(timeout\)/);
  });

  it("reports a channel failure with its message", async () => {
    const result = await run(new FakeChannel(() => new Error("Not logged in")), new FakeJudge(), {});
    assert.equal(result.outcome, "failed");
    assert.equal(result.text, undefined);
    assert.equal(result.receipt.attempts[0]?.error, "Not logged in");
  });
});

describe("AnthropicApiChannel", () => {
  let base: string;
  let seen: { headers: IncomingHttpHeaders; body: MessagesRequest } | undefined;
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    seen = { headers: req.headers, body: messagesRequestSchema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8"))) };
    if (seen.body.model === "claude-broken") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end('{"type":"error","error":{"type":"invalid_request_error","message":"bad"}}');
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: message_start\ndata: {"type":"message_start","message":{"model":"claude-haiku-5-5","usage":{"input_tokens":40,"output_tokens":1}}}\n\n');
    // Split one event across writes to exercise the parser's buffering.
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_');
    res.write('delta","text":"Hi "}}\n\nevent: ping\ndata: {"type":"ping"}\n\n');
    res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}\n\n');
    res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":9}}\n\n');
    res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
  });

  before(async () => {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    base = `http://127.0.0.1:${address.port}`;
  });

  after(() => server.close());

  it("streams the reply and returns its text, usage and stop reason", async () => {
    const channel = new AnthropicApiChannel({ apiKey: "sk-test", baseUrl: base });
    const result = await channel.execute({ ...request, model: "claude-haiku-5-5" });
    assert.equal(result.text, "Hi there");
    assert.equal(result.model, "claude-haiku-5-5");
    assert.equal(result.stopReason, "end_turn");
    assert.deepEqual(result.usage, { input_tokens: 40, output_tokens: 9 });
    assert.equal(seen?.headers["x-api-key"], "sk-test");
    assert.equal(seen?.headers["anthropic-version"], "2026-10-21");
    assert.equal(seen?.body.stream, true);
  });

  it("fails with the API's status and message", async () => {
    const channel = new AnthropicApiChannel({ apiKey: "sk-test", baseUrl: base });
    await assert.rejects(channel.execute({ ...request, model: "claude-broken" }), /HTTP 400: .*bad/);
  });

  it("needs an API key", async () => {
    await assert.rejects(new AnthropicApiChannel({ apiKey: undefined, baseUrl: base }).execute(request), /ANTHROPIC_API_KEY/);
  });
});

describe("Claude Code channel", () => {
  it("runs one tool-free turn on the routed model and effort", () => {
    const { args, prompt } = claudeCodeInvocation({
      ...request,
      model: "claude-sonnet-5-5",
      system: "Answer in French.",
      output_config: { effort: "medium" },
    });
    assert.deepEqual(args, [
      "--print",
      "--model",
      "claude-sonnet-5-5",
      "--output-format",
      "json",
      "--no-session-persistence",
      "--safe-mode",
      "--tools",
      "",
      "--effort",
      "medium",
      "--system-prompt",
      "Answer in French.",
    ]);
    assert.equal(prompt, "Summarize the meeting notes");
  });

  it("refuses conversations and non-text content", () => {
    assert.throws(
      () => claudeCodeInvocation({ ...request, messages: [...request.messages, { role: "assistant", content: "ok" }, { role: "user", content: "more" }] }),
      /one user message of text/,
    );
    assert.throws(
      () => claudeCodeInvocation({ ...request, messages: [{ role: "user", content: [{ type: "image", source: {} }] }] }),
      /one user message of text/,
    );
  });

  describe("with a stand-in claude executable", () => {
    let dir: string;

    before(async () => {
      dir = await mkdtemp(join(tmpdir(), "jev-claude-"));
    });

    after(() => rm(dir, { recursive: true, force: true }));

    async function standIn(output: string, exitCode = 0): Promise<string> {
      const path = join(dir, `claude-${exitCode}-${output.length}`);
      await writeFile(path, `#!/bin/sh\ncat > /dev/null\necho '${output}'\nexit ${exitCode}\n`);
      await chmod(path, 0o755);
      return path;
    }

    it("reads the result, usage and reported cost", async () => {
      const command = await standIn(
        '{"type":"result","is_error":false,"result":"Bonjour","stop_reason":"end_turn","usage":{"input_tokens":12,"output_tokens":3},"modelUsage":{"claude-haiku-5-5":{}},"total_cost_usd":0.0001}',
      );
      const result = await new ClaudeCodeChannel({ command }).execute({ ...request, model: "claude-haiku-5-5" });
      assert.equal(result.text, "Bonjour");
      assert.equal(result.model, "claude-haiku-5-5");
      assert.equal(result.reportedCostUsd, 0.0001);
      assert.deepEqual(result.usage, { input_tokens: 12, output_tokens: 3 });
    });

    it("surfaces Claude Code's own error, such as a missing login", async () => {
      const command = await standIn(
        '{"type":"result","is_error":true,"result":"Not logged in · Please run /login","terminal_reason":"api_error"}',
        1,
      );
      await assert.rejects(new ClaudeCodeChannel({ command }).execute(request), /Claude Code failed \(api_error\): Not logged in/);
    });
  });
});
