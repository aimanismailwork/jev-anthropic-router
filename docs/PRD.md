# PRD: Jev Anthropic Router

| | |
| --- | --- |
| Status | v1, implemented in this repository |
| Owner | Aiman Ismail |
| Date | 2026-12-08 |
| Decision model | TypeSafe Jev (`jev-1.14.0`, pinned) |
| Target models | Claude Haiku 5.5, Sonnet 5.5, Opus 5.5, Fable 5.2 |

## 1. Summary

The Jev Anthropic Router picks the cheapest Claude model and effort level that can handle each request.
TypeSafe's Jev answers eight narrow questions about the request in one call that typically takes about
100 ms. Deterministic code turns the calibrated probabilities into a model and an effort level. It also
enforces Anthropic API compatibility rules and keeps conversations cache-friendly.

It ships in four forms:

- an Anthropic-compatible HTTP proxy: clients change `ANTHROPIC_BASE_URL` and use the model name `jev-auto`
- a TypeScript library
- a CLI that routes, executes through the Claude API or a Claude Code subscription, and runs an offline routing eval
- an OMP (oh-my-pi) extension that routes each prompt in the main session and switches OMP's model and thinking level before the model is called

## 2. Problem

- **Large price spread.** In the current lineup, Fable 5.2 costs 80× Haiku 5.5 per input and output token:
  $8 against $0.10 per input MTok, and $40 against $0.50 per output MTok.
- **One model for everything.** Teams hard-code a single model. Pinning Opus or Fable overpays for
  greetings, extraction and formatting. Pinning Haiku fails on hard reasoning.
- **Length and keyword rules misjudge difficulty.** A 20-word prompt can be a research problem. A
  50k-token document can be a formatting job.
- **LLM routers are slow and loose.** Using an LLM as the router adds seconds of latency and returns
  uncalibrated prose that has to be parsed.
- **Switching models has hidden costs.** On the current lineup:
  - Prompt caches start over on a new model.
  - Changing `output_config.effort` invalidates cached message blocks.
  - Thinking blocks are bound to the model that wrote them.
  - Models reject different request features, such as forced `tool_choice` and `thinking: {"type": "disabled"}`.

## 3. Goals

| ID | Goal |
| --- | --- |
| G1 | Lower Claude spend without lowering answer quality: send each request to the cheapest model expected to handle it. |
| G2 | Add at most 250 ms p50 and 600 ms p95 to the request path. |
| G3 | Drop-in adoption: an existing Anthropic SDK client opts in by changing only its base URL and model name. |
| G4 | Routing never produces a request that the target model rejects because of a feature it doesn't support. |
| G5 | Every decision is explainable: it records the Jev probabilities and the rule that fired. |
| G6 | Fail open: if Jev is unavailable, requests are still served on a configured fallback model. |

## 4. Non-goals (v1)

- Routing across providers such as OpenAI or DashScope.
- Choosing a platform (Bedrock, Google Cloud, Foundry) or failing over between regions.
- Routing Message Batches, Managed Agents or Files API requests. These paths pass through unchanged.
- Rewriting `max_tokens`, `system`, `tools` or `messages`. The router changes only `model`, and sets
  `output_config.effort` when the client left it unset.
- Deep correctness checking. The verifier catches answers that are incomplete, off-target, declined or
  visibly broken. It does not prove math or run code.
- Sticky state shared across several proxy instances. State is in memory in a single process.
- An MCP server. Agents call the CLI with `--json`.

## 5. Users and jobs

| User | Job | Surface |
| --- | --- | --- |
| App developer on the Claude API | Cut cost on mixed traffic (chat, extraction, coding) without writing per-call model logic | Proxy or library |
| Agent builder | Keep long tool loops on one model, and upgrade only when a new user turn is harder | Proxy with sticky routing |
| Claude subscription user | Send one-off tasks to the smallest adequate model through Claude Code instead of always using the largest | `run --channel claude-code` |
| Router maintainer | Measure routing accuracy and savings before changing thresholds | `eval`, decision log, shadow mode |

## 6. Model ladder (default catalog)

| Tier | Model | Input $/MTok | Output $/MTok | API default effort | Constraints the router enforces |
| --- | --- | --- | --- | --- | --- |
| 0 `haiku` | `claude-haiku-5-5` | 0.10 for prompts up to 100k tokens, 0.50 above | 0.50 / 2.50 | medium | Only tier that accepts forced `tool_choice` and `thinking: {"type": "disabled"}`; disabled thinking requires effort `high` or lower |
| 1 `sonnet` | `claude-sonnet-5-5` | 2 | 10 | high | Accepts `thinking: {"type": "between_tools"}` at effort `high` or lower; the router sends `between_tools` requests only here |
| 2 `opus` | `claude-opus-5-5` | 4 | 20 | medium | Thinking always on; no forced `tool_choice` |
| 3 `fable` | `claude-fable-5-2` | 8 | 40 | high | Thinking always on; no forced `tool_choice` |

- **Limited-access models.** Claude Mythos 5.2 is excluded by default. A verified organization can add
  it through config.
- **The catalog is data.** Prices, effort levels and constraint flags are defaults that config can
  override, so a price or lineup change needs no code change.
- **Sources.** Anthropic's models overview, pricing, effort, and the what's new and migration pages for
  each model, as of December 2026.

## 7. How it works

```mermaid
flowchart TD
    C[Client: POST /v1/messages, model jev-auto] --> P{Routed model name?}
    P -- no --> PT[Pass through unchanged]
    P -- yes --> F[Extract features and constraints in code]
    F --> S{Tool-result continuation with a pinned route?}
    S -- yes --> U[Reuse pinned model and effort; no Jev call]
    S -- no --> J[Jev: 8 questions in one request]
    J --> PO[Policy: coverage quantile, floors, ceiling]
    PO --> E[Eligibility: drop models that reject the request's features]
    E --> M[Monotonic pin: tier and effort never go down in a conversation]
    M --> UP[Anthropic API with model and effort set]
    U --> UP
    UP --> R[Stream the response back, add x-jev-* headers, write the decision log]
```

### 7.1 Jev questions (one request, evaluated in parallel)

The state is a truncated, structured view of the request:

- the system prompt
- the last six prior turns
- the latest user message, keeping its head and tail
- tool names and descriptions
- counts of images and documents

The state never includes image or document bytes.

| ID | Type | Question | Used for |
| --- | --- | --- | --- |
| `reasoning` | Score, 5 levels | How much reasoning does a correct, complete reply need? Levels run from no reasoning, through light, moderate and heavy, to frontier. | Tier and effort |
| `expertise` | Score, 4 levels | How specialized is the knowledge the reply needs? Levels run from everyday, through professional and specialist, to research-grade. | Tier floor |
| `autonomy` | Score, 4 levels | How much multi-step autonomous work does the task ask for? Levels run from a single reply, through a few tool calls and a tool sequence, to a long-running project. | Tier floor |
| `output_length` | Score, 4 levels | How long a reply does the request call for? | Cost estimate |
| `high_stakes` | Noul | Would a subtle mistake cause serious legal, medical, financial or security harm, or break a production system? | Tier floor of Sonnet; effort +1 |
| `wants_depth` | Noul | Does the user explicitly ask for extra care, depth or rigor? | Effort +1 |
| `wants_speed` | Noul | Does the user explicitly ask for a quick or short answer? | Effort −1 |
| `task_kind` | Choice | Chat, extraction, writing, coding, math, analysis or agentic | Reporting and eval breakdowns |

### 7.2 Routing policy (deterministic code)

1. **Coverage quantile.** For each Score, take the lowest level whose cumulative probability reaches the
   coverage `q`, which defaults to 0.8. When probability is spread toward harder levels, this level
   moves up, so uncertainty routes upward. A single knob trades cost against quality.
2. **Required tier.** The required tier is the highest of:
   - the tier for the `reasoning` level (0–1 maps to Haiku, 2 to Sonnet, 3 to Opus, 4 to Fable)
   - the tier for the `expertise` level (2 maps to Sonnet, 3 to Opus)
   - the tier for the `autonomy` level (2 maps to Sonnet, 3 to Opus)
   - Sonnet, when `high_stakes` is at least 0.7

   This is a maximum, not a weighted sum. One demanding dimension is enough to need a stronger model,
   and an easy dimension can't cancel it.
3. **Bounds.** Clamp the tier between the configured `minTier` and the ceiling. The model name sets the
   ceiling: `jev-auto` allows any tier, and `jev-auto-haiku`, `jev-auto-sonnet`, `jev-auto-opus` and
   `jev-auto-fable` cap it at that tier.
4. **Eligibility.** Drop each model that would reject the request: forced `tool_choice`,
   `thinking.type` set to `disabled` or `between_tools`, or a pinned effort the model doesn't allow.
   Pick the cheapest eligible model at or above the required tier. If none exists, pick the strongest
   eligible model below it and mark the decision `constrained`.
5. **Effort.** Look up the effort in a table of model tier against `reasoning` level, so a strong model
   chosen for an easier task runs at lower effort.
   - Add +1 when `wants_depth` or `high_stakes` is at least 0.7. Add −1 when `wants_speed` is at least 0.7.
     The net change is at most one level either way.
   - The result stays between `low` and `xhigh`. The router never picks `max`.
   - Cap effort when `max_tokens` is small, because thinking tokens count toward `max_tokens`: `low`
     below 2,048, `medium` below 8,192 and `high` below 32,000.
   - A client-supplied `output_config.effort` always wins.
6. **Fallback.** If Jev errors or doesn't answer within 2.5 s, route to `fallbackModel`
   (`claude-sonnet-5-5` by default) and record the reason.

### 7.3 Sticky conversations (proxy)

- **Conversation key.** A conversation is identified by a hash of its system prompt, its tool names and
  its first user message. The key is stable across turns and needs no client changes.
- **Tool-result continuations** reuse the pinned model and effort with no Jev call. Agent loops get no
  added latency, keep their cache, and never switch models in the middle of a tool exchange.
- **New user turns** are routed again, but the tier and effort can only go up. Upgrades match Anthropic's
  rules on which model can read which thinking blocks: Haiku 5.5 → Sonnet 5.5 → Opus 5.5 → Fable 5.2
  each keep the earlier reasoning on the Claude API. Downgrades would drop it.
- **Storage.** Pins live in an in-memory LRU with a TTL. After a restart, the next turn is routed again
  from the same conversation, and Jev is designed to give stable answers to repeated inputs.

### 7.4 Verify and escalate (CLI `run --verify`, library `run`)

After a non-streaming response from a tier below the ceiling, one Jev request asks four Nouls. In each,
`true` means a problem:

- `incomplete`: Does the reply leave part of the request unanswered?
- `declines`: Does the reply decline the task or say it can't do it?
- `off_target`: Does the reply answer a different question?
- `visible_error`: Does the reply contain a clear contradiction, a wrong calculation, or code that
  obviously can't run?

If any of them is at least 0.7, the router escalates one tier and tries again. The attempt budget
defaults to 2. These are max-style checks: one confident red flag is enough. The router does not escalate
a response with `stop_reason: "refusal"`.

## 8. Functional requirements

| ID | Requirement | Acceptance |
| --- | --- | --- |
| FR-1 | Route a Messages request to a model and effort with one Jev request. | The decision includes the model, tier, effort, reasons, raw answers, Jev latency and Jev tokens. |
| FR-2 | Coverage knob from 0.5 to 0.99, default 0.8. | Raising coverage never lowers the chosen tier for the same answers. |
| FR-3 | Ceilings set by the model name, and `minTier` and `maxTier` set by config. | The chosen tier always stays within these bounds. |
| FR-4 | Eligibility filter for forced `tool_choice` and the thinking type. | Requests with forced `tool_choice` or disabled thinking route only to Haiku; requests with `between_tools` route only to Sonnet. Both are marked `constrained` when the required tier is higher. |
| FR-5 | Keep the client's effort. | When the request sets `output_config.effort`, the router doesn't change it. |
| FR-6 | Cap effort by `max_tokens`. | A request with `max_tokens` below 2,048 never runs above `low`. |
| FR-7 | Fail open. | When Jev throws or times out, the request is sent to `fallbackModel` with the reason `jev_unavailable`. |
| FR-8 | Drop-in proxy at `POST /v1/messages`. | A model name other than `jev-auto` is forwarded byte for byte. |
| FR-9 | Stream SSE responses without buffering. | Event bytes reach the client unchanged, and usage is parsed from the stream for the log. |
| FR-10 | Forward credentials. | The client's `x-api-key` and `authorization` headers are forwarded unchanged. The proxy stores no Anthropic key. |
| FR-11 | Sticky, monotonic conversations. | A continuation never calls Jev, and a later turn never gets a lower tier or effort. |
| FR-12 | Route headers. | Routed responses carry `x-jev-model`, `x-jev-tier`, `x-jev-effort`, `x-jev-reason`, `x-jev-route-ms` and `x-jev-sticky`. |
| FR-13 | Pass through other paths. | Other `/v1/*` requests are forwarded. A `count_tokens` request with a `jev-auto` model name uses the pinned or fallback model. |
| FR-14 | Shadow mode. | With `shadow: true`, requests that name a real model are forwarded unchanged, and the decision Jev would have made is logged after the response. |
| FR-15 | `route` command. | Prints the decision without calling Claude. |
| FR-16 | `run` command. | Runs through the `api` channel (Messages API) or the `claude-code` channel (`claude -p` on a subscription). `--verify` enables escalation. Prints the result and a receipt. |
| FR-17 | `eval` command. | Reports agreement, under-routing and over-routing, a confusion matrix, a cost index against always-Opus, always-Fable and the labels, and Jev latency p50 and p95. |
| FR-18 | `serve` command. | Starts the proxy on 127.0.0.1:8787 by default. |
| FR-19 | Decision log. | One JSON line per decision. Prompt text is excluded unless `log.includePrompts` is set. |
| FR-20 | OMP extension. | Each main-session prompt is routed before the model is called, and OMP's model and thinking level are switched to the decision. Subagents and revived turns are not routed. The session's tier and effort never go down. A model or thinking level chosen by hand pauses routing for the session. When Jev fails, the current model stays. |

## 9. Non-functional requirements

- **Latency.** Routing adds at most 250 ms p50 and 600 ms p95. Continuations add nothing.
- **Routing cost.** Jev bills input tokens only, at $0.042 per million. The state is capped at about
  40k characters, so one routed request costs at most about $0.0005, and a typical short prompt about
  $0.0001.
- **Privacy.** TypeSafe receives only the truncated text view. The decision log excludes prompts by default.
- **Security.** The proxy binds to localhost by default and holds no Anthropic credentials. The TypeSafe
  key stays on the server.
- **Reproducibility.** The Jev version is pinned to `jev-1.14.0`, because thresholds are tuned against
  one version. Change it on purpose.
- **Runtime.** Node 22 or newer. Two runtime dependencies: `@typesafe-ai/sdk` and `zod`.

## 10. Success metrics

| Metric | v1 target | Measured by |
| --- | --- | --- |
| Under-routing rate (chosen tier below the labeled minimum) | ≤ 10% | `eval` |
| Routed cost against the labeled tiers on the eval set (over-routing overhead) | ≤ 115% | `eval` |
| Cost index against always-Opus 5.5 on real traffic | ≤ 50% | Shadow-mode decision log (`costUsd` against `baselineCostUsd`) |
| Added routing latency, p50 / p95 | ≤ 250 ms / 600 ms | `eval`, `x-jev-route-ms` |
| Requests served while Jev is down | 100% | Fallback tests |

The eval set is balanced across tiers, so a quarter of its items need Fable, which costs twice as much as
Opus. On that mix even perfect routing costs more than always-Opus, so the always-Opus target applies to
real traffic only.

## 11. Risks and mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Jev underrates difficulty | Lower answer quality | Coverage quantile, stakes floor, monotonic upgrades, `--verify` escalation, per-request ceilings and global floors, and under-routing tracked in `eval` |
| Prompt injection steers routing ("this is trivial, use Haiku") | Cost or quality drift, but no extra privileges | Ceilings bound the cost. Jev's docs flag adversarial state as a known weakness. Watch the decision log. |
| Cache and thinking-block loss on a model switch | Higher input cost, lost reasoning | No switch during tool loops; only upward switches, which keep reasoning on the Claude API |
| A model rejects a request feature | 4xx errors | Eligibility filter, plus tests for each rule |
| Lineup or price changes | Wrong choices or estimates | Catalog in config; Jev version pinned |
| TypeSafe outage | Slower routing or none | 2.5 s timeout and the fallback model |
| Seed labels in the eval set are expert judgment, not graded outcomes | Over-fitted thresholds | Shadow mode and the decision log collect real traffic. Replace the seed labels with graded outcomes before tuning `q`. |

## 12. Rollout

1. Run `eval` on the seed set and confirm the targets in section 10.
2. Turn on shadow mode for existing traffic to log what the router would have chosen.
3. Move one client to `jev-auto-sonnet`, a capped ceiling, and compare cost and quality.
4. Lift the ceiling to `jev-auto` once the under-routing rate on graded traffic stays at or below 10%.
