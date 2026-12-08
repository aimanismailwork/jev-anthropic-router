import { readFile } from "node:fs/promises";
import { z } from "zod";
import { DEFAULT_UPSTREAM_URL } from "./anthropic.js";
import { DEFAULT_CATALOG, modelSpecSchema } from "./catalog.js";
import { JevJudge, type Judge } from "./judgments.js";
import { DEFAULT_POLICY } from "./policy.js";
import { Router } from "./router.js";
import { EFFORTS, TIER_NAMES } from "./types.js";

const tier = z.enum(TIER_NAMES);
const effort = z.enum(EFFORTS);
const probability = z.number().min(0.5).max(0.99);

/** Each field defaults to DEFAULT_POLICY, so a config file names only what it changes. */
const policySchema = z.object({
  coverage: probability.default(DEFAULT_POLICY.coverage),
  yesThreshold: probability.default(DEFAULT_POLICY.yesThreshold),
  reasoningTiers: z.array(tier).length(5).default(DEFAULT_POLICY.reasoningTiers),
  expertiseTiers: z.array(tier).length(4).default(DEFAULT_POLICY.expertiseTiers),
  autonomyTiers: z.array(tier).length(4).default(DEFAULT_POLICY.autonomyTiers),
  stakesFloor: tier.default(DEFAULT_POLICY.stakesFloor),
  effortTable: z
    .object({
      haiku: z.array(effort).length(5),
      sonnet: z.array(effort).length(5),
      opus: z.array(effort).length(5),
      fable: z.array(effort).length(5),
    })
    .default(DEFAULT_POLICY.effortTable),
  effortCaps: z
    .array(z.object({ belowMaxTokens: z.number().int().positive(), cap: effort }))
    .default(DEFAULT_POLICY.effortCaps),
  maxAutoEffort: effort.default(DEFAULT_POLICY.maxAutoEffort),
});

export const configSchema = z
  .object({
    jev: z
      .object({
        /** Pinned because thresholds are tuned against one Jev version. */
        model: z.string().min(1).default("jev-1.14.0"),
        timeoutMs: z.number().int().positive().default(2_500),
      })
      .prefault({}),
    policy: policySchema.prefault({}),
    minTier: tier.default("haiku"),
    maxTier: tier.default("fable"),
    fallbackModel: z.string().min(1).default("claude-sonnet-5-5"),
    baselineModel: z.string().min(1).default("claude-opus-5-5"),
    catalog: z.array(modelSpecSchema).min(1).default(() => [...DEFAULT_CATALOG]),
    verify: z
      .object({
        fireThreshold: probability.default(0.7),
        maxAttempts: z.number().int().min(1).max(4).default(2),
      })
      .prefault({}),
    sticky: z
      .object({
        maxEntries: z.number().int().positive().default(10_000),
        ttlMs: z.number().int().positive().default(6 * 60 * 60 * 1_000),
      })
      .prefault({}),
    log: z
      .object({
        path: z.string().min(1).optional(),
        includePrompts: z.boolean().default(false),
      })
      .prefault({}),
    proxy: z
      .object({
        host: z.string().min(1).default("127.0.0.1"),
        port: z.number().int().min(0).max(65_535).default(8_787),
        upstreamUrl: z.url().default(DEFAULT_UPSTREAM_URL),
        shadow: z.boolean().default(false),
      })
      .prefault({}),
  })
  .superRefine((config, context) => {
    for (const field of ["fallbackModel", "baselineModel"] as const) {
      if (!config.catalog.some(spec => spec.id === config[field])) {
        context.addIssue({ code: "custom", path: [field], message: `${config[field]} is not in the catalog` });
      }
    }
  });

export type AppConfig = z.output<typeof configSchema>;

/**
 * Reads the JSON config file (from `path` or JEV_ROUTER_CONFIG), fills in defaults, then applies
 * the JEV_MODEL, JEV_COVERAGE, JEV_ROUTER_LOG, JEV_UPSTREAM_URL and JEV_SHADOW overrides.
 * Invalid values, from the file or the environment, fail with the field that is wrong.
 */
export async function loadConfig(path?: string, env: NodeJS.ProcessEnv = process.env): Promise<AppConfig> {
  const file = path ?? env.JEV_ROUTER_CONFIG;
  const validate = (input: unknown): AppConfig => {
    const parsed = configSchema.safeParse(input);
    if (!parsed.success) throw new Error(`Invalid router config${file ? ` in ${file}` : ""}:\n${z.prettifyError(parsed.error)}`);
    return parsed.data;
  };
  const config = validate(file ? JSON.parse(await readFile(file, "utf8")) : {});
  // A second pass through the schema validates the environment values too.
  return validate({
    ...config,
    jev: { ...config.jev, ...(env.JEV_MODEL ? { model: env.JEV_MODEL } : {}) },
    policy: { ...config.policy, ...(env.JEV_COVERAGE ? { coverage: Number(env.JEV_COVERAGE) } : {}) },
    log: { ...config.log, ...(env.JEV_ROUTER_LOG ? { path: env.JEV_ROUTER_LOG } : {}) },
    proxy: {
      ...config.proxy,
      ...(env.JEV_UPSTREAM_URL ? { upstreamUrl: env.JEV_UPSTREAM_URL } : {}),
      ...(env.JEV_SHADOW ? { shadow: env.JEV_SHADOW === "1" || env.JEV_SHADOW === "true" } : {}),
    },
  });
}

/** A router wired to Jev, or to the judge you pass (tests, custom decision models). */
export function createRouter(config: AppConfig, judge?: Judge): Router {
  return new Router(
    {
      catalog: config.catalog,
      policy: config.policy,
      minTier: config.minTier,
      maxTier: config.maxTier,
      fallbackModel: config.fallbackModel,
    },
    judge ?? new JevJudge({ model: config.jev.model, timeoutMs: config.jev.timeoutMs }),
  );
}
