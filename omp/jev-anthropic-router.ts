/**
 * OMP (oh-my-pi) extension. Before each prompt in the main session, Jev routes the prompt and OMP
 * switches to the chosen Claude model and thinking level, before the model is called.
 * Install it with `omp plugin link <path to this repo>`.
 */
import { z } from "zod";
import { createRouter, loadConfig, type AppConfig } from "../src/config.js";
import { extractFeatures } from "../src/features.js";
import { JevJudge, type Judge } from "../src/judgments.js";
import { NoEligibleModelError, ROUTED_MODEL, type RouteDecision } from "../src/router.js";
import { applyPin, type Pin, type StickyStatus } from "../src/sticky.js";
import { EFFORTS, TIER_NAMES, type MessagesRequest } from "../src/types.js";
import type { OmpContext, OmpExtensionApi, OmpSessionEntry } from "./host.js";

/** Session journal entry that holds the routing state, so a resumed session keeps its pin. */
export const ENTRY_TYPE = "jev-route";
const STATUS_KEY = "jev";
/** A model is a candidate only while the session's context fills at most this share of its window. */
const CONTEXT_HEADROOM = 0.8;
/** Rough size of a token, for the prompt, which is not in the context yet. */
const CHARS_PER_TOKEN = 4;

const savedStateSchema = z.looseObject({
  enabled: z.boolean(),
  pin: z.object({ model: z.string(), tier: z.enum(TIER_NAMES), effort: z.enum(EFFORTS) }).optional(),
  applied: z.string().optional(),
});

/** The text-bearing parts of an OMP message. */
const textMessageSchema = z.looseObject({
  role: z.string(),
  content: z.union([z.string(), z.array(z.looseObject({ type: z.string(), text: z.string().optional() }))]),
  synthetic: z.boolean().optional(),
  attribution: z.string().optional(),
});

interface SessionRouting {
  enabled: boolean;
  /** The tier and effort the session is held at. Routing only moves them up. */
  pin: Pin | undefined;
  /** `provider/model:level` as the router last set it. Anything else means someone changed it by hand. */
  applied: string | undefined;
  /** The last routed prompt. OMP can run this hook again for the same turn; its route is already set. */
  lastPrompt: string | undefined;
  /** A kept-model warning was shown. Later ones only update the status. */
  warned: boolean;
}

interface Exchange {
  request: string;
  reply: string;
}

export interface JevRouterExtensionOptions {
  /** Router config. Default: `loadConfig()`, which reads JEV_ROUTER_CONFIG and the JEV_* overrides. */
  config?: AppConfig;
  /** Decision model. Default: Jev, with the TypeSafe key OMP holds, else TYPESAFE_API_KEY. */
  judge?: Judge;
}

/** The newest saved state on the branch, or routing on with no pin. */
function restore(entries: readonly OmpSessionEntry[]): SessionRouting {
  const state: SessionRouting = { enabled: true, pin: undefined, applied: undefined, lastPrompt: undefined, warned: false };
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
    const saved = savedStateSchema.safeParse(entry.data);
    if (saved.success) return { ...state, enabled: saved.data.enabled, pin: saved.data.pin, applied: saved.data.applied };
  }
  return state;
}

/** The last exchange on the branch: the user's request and the assistant's final text. */
function previousExchange(entries: readonly OmpSessionEntry[]): Exchange | undefined {
  let reply: string | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (entry?.type !== "message") continue;
    const parsed = textMessageSchema.safeParse(entry.message);
    if (!parsed.success) continue;
    const { role, content, synthetic, attribution } = parsed.data;
    const text =
      typeof content === "string"
        ? content
        : content.flatMap(part => (part.type === "text" && part.text ? [part.text] : [])).join("\n");
    if (role === "assistant") reply ??= text || undefined;
    else if (role === "user" && !synthetic && attribution !== "agent" && text) return { request: text, reply: reply ?? "" };
  }
  return undefined;
}

/** What Jev judges: the previous exchange for context, then the prompt with its images and the agent's tools. */
function routingRequest(prompt: string, images: number, previous: Exchange | undefined, tools: readonly string[]): MessagesRequest {
  const latest = images > 0 ? [...Array.from({ length: images }, () => ({ type: "image" })), { type: "text", text: prompt }] : prompt;
  return {
    model: ROUTED_MODEL,
    messages: [
      ...(previous === undefined
        ? []
        : [
            { role: "user", content: previous.request },
            { role: "assistant", content: previous.reply },
          ]),
      { role: "user", content: latest },
    ],
    tools: tools.map(name => ({ name })),
  };
}

async function prepare(ctx: OmpContext, options: JevRouterExtensionOptions): Promise<{ config: AppConfig; judge: Judge }> {
  const config = options.config ?? (await loadConfig());
  const judge =
    options.judge ??
    new JevJudge({
      model: config.jev.model,
      timeoutMs: config.jev.timeoutMs,
      apiKey: await ctx.modelRegistry.getApiKeyForProvider("typesafe"),
    });
  return { config, judge };
}

export function jevRouterExtension(options: JevRouterExtensionOptions = {}): (pi: OmpExtensionApi) => void {
  return pi => {
    const sessions = new Map<string, SessionRouting>();
    let setup: Promise<{ config: AppConfig; judge: Judge }> | undefined;

    const stateFor = (ctx: OmpContext): SessionRouting => {
      const id = ctx.sessionManager.getSessionId();
      let state = sessions.get(id);
      if (state === undefined) {
        state = restore(ctx.sessionManager.getBranch());
        sessions.set(id, state);
      }
      return state;
    };

    const save = (state: SessionRouting, route?: { status: StickyStatus; decision: RouteDecision }): void => {
      pi.appendEntry(ENTRY_TYPE, {
        enabled: state.enabled,
        pin: state.pin,
        applied: state.applied,
        ...(route && {
          route: {
            status: route.status,
            reasons: route.decision.reasons,
            routeMs: Math.round(route.decision.routeMs),
            jevInputTokens: route.decision.jev?.inputTokens,
          },
        }),
      });
    };

    const keep = (ctx: OmpContext, state: SessionRouting, reason: string): void => {
      ctx.ui.setStatus(STATUS_KEY, "jev: kept model");
      if (state.warned) return;
      state.warned = true;
      ctx.ui.notify(`Jev routing kept the current model: ${reason}`, "warning");
    };

    const pause = (ctx: OmpContext, state: SessionRouting, reason: string): void => {
      state.enabled = false;
      state.applied = undefined;
      save(state);
      ctx.ui.setStatus(STATUS_KEY, "jev: paused");
      ctx.ui.notify(`Jev routing paused: ${reason}. /jev on resumes it.`, "info");
    };

    pi.on("session_start", (_event, ctx) => {
      if (ctx.agent.kind === "main") ctx.ui.setStatus(STATUS_KEY, stateFor(ctx).enabled ? "jev: on" : "jev: off");
    });

    pi.on("before_agent_start", async (event, ctx) => {
      if (event.reason !== "prompt" || ctx.agent.kind !== "main") return;
      const state = stateFor(ctx);
      const current = ctx.models.current();
      if (!state.enabled || current === undefined) return;
      const now = `${current.provider}/${current.id}:${pi.getThinkingLevel() ?? "default"}`;
      if (state.applied !== undefined && state.applied !== now) {
        pause(ctx, state, `the model or thinking level was changed to ${now}`);
        return;
      }
      if (event.prompt === state.lastPrompt) return;

      let config: AppConfig;
      let judge: Judge;
      try {
        ({ config, judge } = await (setup ??= prepare(ctx, options)));
      } catch (error) {
        keep(ctx, state, `the router could not start: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      if (!config.catalog.some(spec => spec.id === current.id)) {
        pause(ctx, state, `${current.provider}/${current.id} is not one of the router's Claude models`);
        return;
      }

      const needed = (ctx.getContextUsage()?.tokens ?? 0) + Math.ceil(event.prompt.length / CHARS_PER_TOKEN);
      const available = new Map(
        ctx.models
          .list()
          .filter(model => model.provider === current.provider)
          .filter(model => model.contextWindow === undefined || needed <= model.contextWindow * CONTEXT_HEADROOM)
          .map(model => [model.id, model]),
      );
      const router = createRouter({ ...config, catalog: config.catalog.filter(spec => available.has(spec.id)) }, judge);
      const request = routingRequest(
        event.prompt,
        event.images?.length ?? 0,
        previousExchange(ctx.sessionManager.getBranch()),
        pi.getActiveTools(),
      );
      let routed: RouteDecision;
      try {
        routed = await router.route(request);
      } catch (error) {
        if (!(error instanceof NoEligibleModelError)) throw error;
        keep(ctx, state, `no available Claude model within the tier limits has room for ${needed} context tokens`);
        return;
      }
      if (routed.fallback) {
        keep(ctx, state, routed.reasons[0] ?? "Jev is unavailable");
        return;
      }

      const { decision, status } = applyPin(routed, state.pin, router, extractFeatures(request));
      const model = available.get(decision.model);
      if (model === undefined) throw new Error(`Routed to ${decision.model}, which is not in the router's catalog`);
      if (model.id !== current.id && !(await pi.setModel(model))) {
        keep(ctx, state, `OMP has no credential for ${model.provider}/${model.id}`);
        return;
      }
      pi.setThinkingLevel(decision.effort);
      const level = pi.getThinkingLevel();
      state.pin = { model: decision.model, tier: decision.tier, effort: decision.effort };
      state.applied = `${model.provider}/${model.id}:${level ?? "default"}`;
      state.lastPrompt = event.prompt;
      save(state, { status, decision });
      ctx.ui.setStatus(STATUS_KEY, `jev: ${decision.tier} · ${level ?? decision.effort}`);
    });

    pi.registerCommand("jev", {
      description: "Jev model routing: /jev [status|on|off|reset]",
      handler: async (args, ctx) => {
        const state = stateFor(ctx);
        const action = args.trim();
        if (action === "on" || action === "off") {
          state.enabled = action === "on";
          state.applied = undefined;
          state.warned = false;
          save(state);
          ctx.ui.setStatus(STATUS_KEY, `jev: ${action}`);
        } else if (action === "reset") {
          state.pin = undefined;
          state.lastPrompt = undefined;
          save(state);
        } else if (action !== "" && action !== "status") {
          ctx.ui.notify("Usage: /jev [status|on|off|reset]", "warning");
          return;
        }
        const held = state.pin === undefined ? "no pin" : `held at ${state.pin.model}, ${state.pin.effort} effort or more`;
        ctx.ui.notify(`Jev routing is ${state.enabled ? "on" : "off"} (${held}).`, "info");
      },
    });
  };
}

export default jevRouterExtension();
