import fs from "node:fs";
import path from "node:path";
import { z } from "zod";

/** One AI-backed route Preflight should attack. Phase 2's scanner will fill these in automatically. */
const RouteSchema = z.object({
  path: z.string().startsWith("/"),
  method: z.enum(["POST", "PUT", "PATCH"]).default("POST"),
  /** Streams its answer? Leave out to let Preflight detect it from the baseline request. */
  stream: z.boolean().optional(),
  /**
   * Request body. Default sends both shapes chat routes commonly read:
   * {"messages":[{"role":"user","content":INPUT}],"prompt":INPUT}.
   * Custom: any JSON string containing {{input}} (and optionally {{messages}}).
   */
  body: z.string().optional(),
  headers: z.record(z.string(), z.string()).default({}),
});

export const ConfigSchema = z.object({
  routes: z.array(RouteSchema).default([]),
  probes: z
    .object({
      requests: z.number().int().min(1).max(500).default(30),
      bots: z.number().int().min(2).max(100).default(10),
      concurrency: z.number().int().min(1).max(50).default(5),
      payloadChars: z.number().int().min(1000).max(1_000_000).default(50_000),
      abortAfterChunks: z.number().int().min(1).max(100).default(3),
      graceMs: z.number().int().min(0).max(10_000).default(1000),
      watchMs: z.number().int().min(500).max(30_000).default(3000),
      retryWindowMs: z.number().int().min(500).max(30_000).default(3000),
    })
    .prefault({}),
  guards: z
    .object({
      maxRpm: z.number().int().min(1).default(20),
      /** Requests a minute the whole route may serve (all clients). Default: 2 x maxRpm. */
      routeRpm: z.number().int().min(1).optional(),
      maxInputChars: z.number().int().min(100).default(4000),
      maxTokens: z.number().int().min(1).default(500),
      /** Output cap written for reasoning models: their reasoning tokens count against it too. */
      maxTokensReasoning: z.number().int().min(1).default(4000),
      maxRetries: z.number().int().min(0).max(10).default(2),
    })
    .prefault({}),
  pricing: z
    .object({
      model: z.string().default("gpt-6-luna"),
      hosting: z.enum(["vercel", "netlify", "flat"]).default("vercel"),
      functionMemoryGb: z.number().positive().default(1),
    })
    .prefault({}),
});

export type PreflightConfig = z.infer<typeof ConfigSchema>;
export type RouteConfig = z.infer<typeof RouteSchema>;

export class ConfigError extends Error {}

/** Reads preflight.config.json from `dir` if present; flags override it later. */
export function loadConfig(dir: string, explicitFile?: string): { config: PreflightConfig; file: string | null } {
  const file = explicitFile ? path.resolve(explicitFile) : path.join(dir, "preflight.config.json");
  if (!fs.existsSync(file)) {
    if (explicitFile) throw new ConfigError(`Config file not found: ${file}`);
    return { config: ConfigSchema.parse({}), file: null };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ConfigError(`${file} is not valid JSON: ${(e as Error).message}`);
  }
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`).join("\n");
    throw new ConfigError(`${file} has invalid settings:\n${issues}`);
  }
  return { config: parsed.data, file };
}
