#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { runRouted, type RunResult } from "./cascade.js";
import { jevCostUsd } from "./catalog.js";
import { AnthropicApiChannel, ClaudeCodeChannel, type Channel } from "./channels.js";
import { createRouter, loadConfig, type AppConfig } from "./config.js";
import { formatEvalReport, loadEvalItems, runEval } from "./eval.js";
import { JevJudge } from "./judgments.js";
import { JsonlDecisionLog } from "./log.js";
import { createProxy } from "./proxy.js";
import { ROUTED_MODEL, type RouteDecision } from "./router.js";
import { StickyStore } from "./sticky.js";
import { isTierName, type MessagesRequest, type TierName } from "./types.js";

const HELP = `jev-anthropic — route each Claude request to the cheapest capable model and effort, using Jev

Usage
  jev-anthropic route [prompt]   Show the routing decision; Claude is not called
  jev-anthropic run [prompt]     Route, run on Claude, and print the answer with a receipt
  jev-anthropic serve            Start the Anthropic-compatible proxy (model "jev-auto")
  jev-anthropic eval [dataset]   Score routing against a labeled JSONL set (default data/routing-eval.jsonl)

Prompt input: arguments, --file <path>, or stdin.

Options
  --config <path>        JSON config (default: JEV_ROUTER_CONFIG)
  --system <text>        System prompt (route, run)
  --file <path>          Read the prompt from a file (route, run)
  --ceiling <tier>       Highest tier: haiku | sonnet | opus | fable (route, run)
  --max-tokens <n>       max_tokens for the request (route, run; default 64000)
  --channel <name>       api | claude-code (run; default api when ANTHROPIC_API_KEY is set)
  --verify               Check the answer with Jev and escalate a tier when a check fires (run)
  --max-attempts <n>     Attempts including the first (run; default from config, 2)
  --host <host>          Proxy host (serve; default 127.0.0.1)
  --port <n>             Proxy port (serve; default 8787)
  --log <path>           Append decisions as JSON lines (serve; default JEV_ROUTER_LOG)
  --shadow               Log what Jev would route for requests that name a real model (serve)
  --concurrency <n>      Parallel Jev requests (eval; default 8)
  --json                 Machine-readable output
  -h, --help             Show this help

Environment
  TYPESAFE_API_KEY       Required for routing (Jev)
  ANTHROPIC_API_KEY      Required for run --channel api
  JEV_MODEL, JEV_COVERAGE, JEV_ROUTER_LOG, JEV_UPSTREAM_URL, JEV_SHADOW override the config file`;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string" },
    system: { type: "string" },
    file: { type: "string" },
    ceiling: { type: "string" },
    "max-tokens": { type: "string" },
    channel: { type: "string" },
    verify: { type: "boolean", default: false },
    "max-attempts": { type: "string" },
    host: { type: "string" },
    port: { type: "string" },
    log: { type: "string" },
    shadow: { type: "boolean", default: false },
    concurrency: { type: "string" },
    json: { type: "boolean", default: false },
    help: { type: "boolean", short: "h", default: false },
  },
});

function integerOption(name: keyof typeof values, fallback: number): number {
  const raw = values[name];
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) throw new Error(`--${name} must be a non-negative integer, got ${String(raw)}`);
  return parsed;
}

function ceilingOption(): TierName | undefined {
  const { ceiling } = values;
  if (ceiling === undefined) return undefined;
  if (!isTierName(ceiling)) throw new Error(`--ceiling must be haiku, sonnet, opus or fable, got ${ceiling}`);
  return ceiling;
}

async function readPrompt(args: string[]): Promise<string> {
  if (values.file !== undefined) return readFile(values.file, "utf8");
  if (args.length > 0 && args.join(" ") !== "-") return args.join(" ");
  if (process.stdin.isTTY) throw new Error("Give a prompt as arguments, with --file, or on stdin.");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function buildRequest(args: string[]): Promise<MessagesRequest> {
  const prompt = (await readPrompt(args)).trim();
  if (prompt.length === 0) throw new Error("The prompt is empty.");
  return {
    model: ROUTED_MODEL,
    max_tokens: integerOption("max-tokens", 64_000),
    messages: [{ role: "user", content: prompt }],
    ...(values.system === undefined ? {} : { system: values.system }),
  };
}

function formatDecision(decision: RouteDecision): string {
  const lines = [`→ ${decision.model}  (tier ${decision.tier}, effort ${decision.effort}${decision.effortSource === "client" ? " from the request" : ""})`];
  lines.push(`  required  ${decision.required}   ceiling ${decision.ceiling}${decision.constrained ? "   CONSTRAINED" : ""}${decision.fallback ? "   FALLBACK" : ""}`);
  lines.push(`  why       ${decision.reasons.join("; ")}`);
  const { answers, levels, jev } = decision;
  if (answers !== undefined && levels !== undefined) {
    lines.push(
      `  levels    reasoning ${levels.reasoning} · expertise ${levels.expertise} · autonomy ${levels.autonomy} · output ${levels.output_length} · kind ${answers.task_kind.choice} (${answers.task_kind.probability.toFixed(2)})`,
    );
    lines.push(
      `  signals   high_stakes ${answers.high_stakes.toFixed(2)} · wants_depth ${answers.wants_depth.toFixed(2)} · wants_speed ${answers.wants_speed.toFixed(2)}`,
    );
    lines.push(`  reasoning ${answers.reasoning.map(probability => probability.toFixed(2)).join(" ")}  (P of levels 0–4)`);
  }
  if (jev !== undefined) {
    lines.push(
      `  jev       ${jev.model} · ${decision.routeMs.toFixed(0)} ms · ${(jev.inputTokens ?? 0).toLocaleString("en-US")} tokens · $${jevCostUsd(jev.inputTokens).toFixed(6)}`,
    );
  }
  return lines.join("\n");
}

function formatRun(result: RunResult): string {
  const { receipt } = result;
  const lines = [result.text ?? "(no answer)", "", `── receipt: ${receipt.outcome} via ${receipt.channel}${receipt.verified ? ", verified" : ""}`];
  for (const [index, attempt] of receipt.attempts.entries()) {
    const { decision, result: output } = attempt;
    const usage = output?.usage ? `${output.usage.input_tokens} in / ${output.usage.output_tokens} out` : "usage unknown";
    const cost = attempt.costUsd === undefined ? "" : ` · ~$${attempt.costUsd.toFixed(5)}`;
    lines.push(`  ${index + 1}. ${decision.model} @ ${decision.effort} · ${output ? `${(output.elapsedMs / 1000).toFixed(1)} s · ${usage}${cost}` : `error: ${attempt.error}`}`);
    if (attempt.checks !== undefined) {
      const checks = Object.entries(attempt.checks).map(([check, probability]) => `${check} ${probability.toFixed(2)}`);
      lines.push(`     checks ${checks.join(" · ")}${attempt.fired?.length ? `  → fired: ${attempt.fired.join(", ")}` : ""}`);
    }
  }
  lines.push(`  why       ${receipt.attempts[0]?.decision.reasons.join("; ") ?? ""}`);
  lines.push(`  cost      ~$${receipt.costUsd.toFixed(5)} API-equivalent${receipt.baselineCostUsd === undefined ? "" : ` (baseline ~$${receipt.baselineCostUsd.toFixed(5)})`} + Jev $${receipt.jevCostUsd.toFixed(6)}`);
  if (receipt.reportedCostUsd !== undefined) lines.push(`  reported  $${receipt.reportedCostUsd.toFixed(5)} by ${receipt.channel}`);
  for (const note of receipt.notes) lines.push(`  note      ${note}`);
  return lines.join("\n");
}

function channelFor(config: AppConfig): Channel {
  const name = values.channel ?? (process.env.ANTHROPIC_API_KEY ? "api" : "claude-code");
  if (name === "api") return new AnthropicApiChannel({ apiKey: process.env.ANTHROPIC_API_KEY, baseUrl: config.proxy.upstreamUrl });
  if (name === "claude-code") return new ClaudeCodeChannel();
  throw new Error(`--channel must be api or claude-code, got ${name}`);
}

async function serve(config: AppConfig): Promise<void> {
  if (!process.env.TYPESAFE_API_KEY) {
    process.stderr.write("warning: TYPESAFE_API_KEY is not set; every routed request will use the fallback model.\n");
  }
  const logPath = values.log ?? config.log.path;
  const server = createProxy({
    router: createRouter(config),
    sticky: new StickyStore(config.sticky),
    upstreamUrl: config.proxy.upstreamUrl,
    shadow: values.shadow || config.proxy.shadow,
    includePrompts: config.log.includePrompts,
    baselineModel: config.baselineModel,
    ...(logPath === undefined ? {} : { log: new JsonlDecisionLog(logPath) }),
  });
  const host = values.host ?? config.proxy.host;
  const port = integerOption("port", config.proxy.port);
  server.listen(port, host, () => {
    const address = server.address();
    const bound = typeof address === "object" && address !== null ? address.port : port;
    process.stdout.write(
      [
        `jev-anthropic proxy on http://${host}:${bound} → ${config.proxy.upstreamUrl}`,
        `  model "${ROUTED_MODEL}" (or ${ROUTED_MODEL}-haiku|sonnet|opus|fable) is routed; other models pass through.`,
        `  clients: ANTHROPIC_BASE_URL=http://${host}:${bound}`,
        logPath === undefined ? "  decision log: off (--log <path>)" : `  decision log: ${logPath}`,
        "",
      ].join("\n"),
    );
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => server.close(() => process.exit(0)));
  }
}

async function main(): Promise<void> {
  const [command, ...args] = positionals;
  if (values.help || command === undefined || command === "help") {
    process.stdout.write(`${HELP}\n`);
    return;
  }
  const config = await loadConfig(values.config);
  switch (command) {
    case "route": {
      const decision = await createRouter(config).route(await buildRequest(args), { ceiling: ceilingOption() });
      process.stdout.write(`${values.json ? JSON.stringify(decision, null, 2) : formatDecision(decision)}\n`);
      return;
    }
    case "run": {
      const judge = new JevJudge({ model: config.jev.model, timeoutMs: config.jev.timeoutMs });
      const result = await runRouted(
        await buildRequest(args),
        { router: createRouter(config, judge), channel: channelFor(config), judge, baselineModel: config.baselineModel },
        {
          ceiling: ceilingOption(),
          verify: values.verify,
          maxAttempts: integerOption("max-attempts", config.verify.maxAttempts),
          fireThreshold: config.verify.fireThreshold,
        },
      );
      process.stdout.write(`${values.json ? JSON.stringify(result, null, 2) : formatRun(result)}\n`);
      if (result.outcome === "failed") process.exitCode = 1;
      return;
    }
    case "serve":
      await serve(config);
      return;
    case "eval": {
      const items = await loadEvalItems(args[0] ?? "data/routing-eval.jsonl");
      const report = await runEval(items, createRouter(config), { concurrency: integerOption("concurrency", 8) });
      process.stdout.write(`${values.json ? JSON.stringify(report, null, 2) : formatEvalReport(report)}\n`);
      return;
    }
    default:
      throw new Error(`Unknown command "${command}". Run jev-anthropic --help.`);
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`jev-anthropic: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
