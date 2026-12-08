# jev-anthropic-router

Routes each Claude request to the cheapest Anthropic model and effort level expected to handle it.
[TypeSafe Jev](https://typesafe.ai) reads the request and answers eight small questions about it:
how much reasoning it needs, how much expertise, how autonomous the work is, how long the answer
will be, and whether it is high-stakes. Plain code turns those probabilities into a tier on the ladder
Haiku 5.5 → Sonnet 5.5 → Opus 5.5 → Fable 5.2, and an `output_config.effort` level.

The requirements and design are in [docs/PRD.md](docs/PRD.md).

There are four ways to use it:

- **Proxy.** A local Anthropic-compatible endpoint. Point an SDK at it and send model `jev-auto`.
- **CLI.** `route` shows a decision, `run` routes and calls Claude, `eval` scores the router.
- **Library.** `createRouter(...).route(request)` returns a decision you apply yourself.
- **OMP extension.** Routes each prompt in an [oh-my-pi](https://github.com/can1357/oh-my-pi) session
  before the model is called.

## How a request is routed

1. **Jev judgment.** One Jev request asks all eight questions at once. It costs about 1,700 input
   tokens, roughly $0.00007.
2. **Coverage quantile.** Each 0–4 score is read at the 80th percentile of Jev's probabilities, not at
   its most likely value. When Jev is unsure, the request goes to the higher tier.
3. **Tier.** The required tier is the highest one any dimension asks for. High-stakes requests
   (medical, legal, financial, production changes) get Sonnet or above.
4. **Effort.** Effort comes from a table of tier and reasoning level. Depth, stakes or speed signals
   move it one step at most. A small `max_tokens` caps it, and an effort the client set always wins.
5. **Eligibility.** The router only picks models that accept the request's features:
   - Forced `tool_choice` and `thinking: {"type": "disabled"}` go to Haiku.
   - `thinking: {"type": "between_tools"}` goes to Sonnet.

   If the required tier can't take the request, the strongest model that can is used, and the
   decision is marked `constrained`.
6. **Conversations stay put.**
   - A tool-result turn reuses the model and effort the conversation is already on, without
     calling Jev.
   - A new user turn can move the conversation up a tier, never down.

   This keeps the prompt cache and keeps thinking blocks readable.
7. **Fail open.** If Jev errors or takes longer than 2.5 s, the request goes to `claude-sonnet-5-5`.

## Setup

Requires Node 22 or newer.

```sh
git clone https://github.com/aimanismailwork/jev-anthropic-router
cd jev-anthropic-router
npm install
npm run build
export TYPESAFE_API_KEY=...      # required: routing calls Jev
export ANTHROPIC_API_KEY=...     # only for `run --channel api`
```

## CLI

```sh
node dist/cli.js route "Write a Python function that reverses a linked list, with tests."
# → claude-sonnet-5-5  (tier sonnet, effort high)
#   why       reasoning L2 → sonnet; effort high for sonnet at reasoning L2
#   jev       jev-1.14.0 · 385 ms · 1,673 tokens · $0.000070

node dist/cli.js run --verify "Explain the CAP theorem with one concrete example"
node dist/cli.js run --channel claude-code --ceiling sonnet "Summarize: ..."
node dist/cli.js eval data/routing-eval.jsonl
node dist/cli.js serve --log decisions.jsonl
```

`run --verify` asks Jev whether the answer is incomplete, declined, off-target or visibly wrong. If any
of those checks comes back at 0.7 or higher, the request is retried one tier up. A refusal is never
retried.

`run` has two channels:

- **`api`.** The Claude Messages API, billed per token. Needs `ANTHROPIC_API_KEY`.
- **`claude-code`.** Your Claude Code subscription, through `claude --print` with tools turned off.
  Run `claude /login` first. This channel accepts only single-turn text prompts.

## Proxy

```sh
node dist/cli.js serve            # listens on 127.0.0.1:8787
```

```ts
import Anthropic from "@anthropic-ai/sdk";

const client = new Anthropic({ baseURL: "http://127.0.0.1:8787" });
const message = await client.messages.create({
  model: "jev-auto",              // or "jev-auto-sonnet" to cap the tier
  max_tokens: 16000,
  messages: [{ role: "user", content: "..." }],
});
```

- The proxy holds no Anthropic key. It forwards the client's `x-api-key` or `authorization` header.
- Only requests whose model is `jev-auto` or `jev-auto-<tier>` are routed. Other requests are
  forwarded byte for byte.
- Streaming responses are relayed as they arrive.
- Each routed response carries these headers:
  - `x-jev-model`, `x-jev-tier`, `x-jev-effort`
  - `x-jev-reason`
  - `x-jev-route-ms`
  - `x-jev-sticky`: `new`, `continuation`, `hit`, `held` or `upgrade`
- `--shadow` leaves requests unchanged and logs what the router would have chosen, so you can measure
  the savings on real traffic before switching.
- If no model within the request's tier cap can take its features, the proxy answers 400 with an
  `invalid_request_error`.

## Library

```ts
import { createRouter, loadConfig } from "jev-anthropic-router";

const router = createRouter(await loadConfig());
const decision = await router.route(request);   // { model, tier, effort, reasons, answers, ... }
const routed = router.apply(request, decision);  // the request with model and effort set
```

## OMP extension

[omp/jev-anthropic-router.ts](omp/jev-anthropic-router.ts) runs before every prompt in the main OMP
session. Jev routes the prompt, and OMP switches to the chosen Claude model and thinking level before
the model is called.

```sh
npm install
omp plugin link /path/to/jev-anthropic-router
```

- Routing is on in every new session. `/jev` shows the state. `/jev off` and `/jev on` pause and
  resume it for the session, and `/jev reset` clears the session's pin.
  `omp plugin disable jev-anthropic-router` turns it off everywhere.
- A session only moves up: a later prompt never gets a lower tier or effort.
- Choosing a model or thinking level by hand pauses routing for that session. So does starting the
  session on a model outside the catalog, such as GPT.
- A model is skipped once the session's context fills more than 80% of its window.
- If Jev fails, the current model stays, and a warning is shown once per session.
- Jev uses the TypeSafe key OMP holds, else `TYPESAFE_API_KEY`. The router reads its config from
  `JEV_ROUTER_CONFIG` and the variables listed under [Configuration](#configuration).
- Each route is saved in the session as a `jev-route` entry, which OMP does not send to the model. A
  resumed session keeps its pin.
- Subagents keep the models OMP assigns them.

## Configuration

Pass a JSON file with `--config`, or set `JEV_ROUTER_CONFIG`. Every field is optional. This example
shows the defaults:

```json
{
  "jev": { "model": "jev-1.14.0", "timeoutMs": 2500 },
  "policy": { "coverage": 0.8, "stakesFloor": "sonnet", "maxAutoEffort": "xhigh" },
  "minTier": "haiku",
  "maxTier": "fable",
  "fallbackModel": "claude-sonnet-5-5",
  "verify": { "fireThreshold": 0.7, "maxAttempts": 2 },
  "sticky": { "maxEntries": 10000, "ttlMs": 21600000 },
  "proxy": { "host": "127.0.0.1", "port": 8787, "upstreamUrl": "https://api.anthropic.com", "shadow": false }
}
```

The `catalog` field holds the model list, prices and feature constraints, so a lineup change is a
config edit. These environment variables override the file: `JEV_MODEL`, `JEV_COVERAGE`,
`JEV_ROUTER_LOG`, `JEV_UPSTREAM_URL` and `JEV_SHADOW`.

## Eval results

`data/routing-eval.jsonl` has 64 prompts, 16 for each tier. Each prompt is labeled with the cheapest
tier expected to answer it well. Some are adversarial, such as a "quick" request for exactly-once
delivery, or a child's medicine dose asked casually.

The labels are expert judgment, not graded outcomes. Treat the numbers as a sanity check, not as tuning
targets.

These runs used Jev `jev-1.14.0` on 8 December 2026, at concurrency 8. Runs where Jev timed out are
left out, because their fallbacks measure Jev's availability rather than the routing. Each row is the
mean of the runs without timeouts.

| Coverage | Runs without timeouts | Agreement | Under-routed | Over-routed | Cost vs labeled tiers |
| --- | --- | --- | --- | --- | --- |
| 0.8 (default) | 2 | 85.2% | 0.8% | 14.1% | 108.8% |
| 0.7 | 3 | 88.5% | 3.1% | 8.3% | 103.6% |
| 0.6 | 1 | 90.6% | 3.1% | 6.2% | 104.8% |
| 0.5 | 3 | 92.7% | 3.1% | 4.2% | 104.4% |

Notes on these runs:

- **Why 0.8 is the default.** At 0.7 and below, two adversarial prompts were under-routed in every run:
  - `quick-outbox-exactly-once` is labeled Opus. Its "quick" framing pulled it down to Sonnet.
  - `raft-jepsen-lost-writes` is labeled Fable. It went to Opus.

  At 0.8 the upper tail of Jev's distribution catches both, which costs some over-routing. Across the
  two clean 0.8 runs, one prompt was under-routed in total.
- **Latency.** Across the 9 runs without timeouts, routing took 350–573 ms at p50 and 635–2,198 ms at
  p95, measured from this workstation. That misses the PRD targets of 250 ms and 600 ms.
  Tool-result continuations add no latency, because they skip Jev.
- **Timeouts.** Four of the twelve sweep runs hit bursts of Jev timeouts, 3 to 17 requests each.
  Those requests fell back to Sonnet, as designed.

## Development

```sh
npm run typecheck
npm test
```

The tests replace Jev with a fake judge and Anthropic with local fake servers, so they need no keys or
network access.

## License

MIT. See [LICENSE](LICENSE).
