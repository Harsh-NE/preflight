import fs from "node:fs";
import path from "node:path";
import { loadConfig, type PreflightConfig } from "./config.ts";
import { controlReachable, localControl, remoteControl, type ProxyControl } from "./control.ts";
import { startMockProxy, type MockProxy } from "./proxy/mock-proxy.ts";
import { AppStartError, parseEnvFile, startApp, type RunningApp } from "./runner/app-runner.ts";
import { probeRoute } from "./prove/probes.ts";
import { PRICES } from "./pricing.ts";
import type { CheckReport, RouteReport } from "./types.ts";

export const VERSION = "0.1.0";

export interface CheckOptions {
  /** Project folder: where preflight.config.json lives and where --cmd runs. */
  project: string;
  cmd?: string;
  url?: string;
  /** Control endpoint of an already-running mock (e.g. a hosted demo's /api/preflight-control). */
  control?: string;
  configFile?: string;
  envFile?: string;
  timeoutMs?: number;
  allowRemote?: boolean;
  headers?: Record<string, string>;
  /** Flag overrides applied on top of the config file. */
  override?: (c: PreflightConfig) => void;
  log?: (msg: string) => void;
  appLog?: (line: string) => void;
}

export class SafetyError extends Error {}

const isLocal = (u: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(u);

export async function runCheck(opts: CheckOptions): Promise<CheckReport> {
  const started = Date.now();
  const log = opts.log ?? (() => {});
  const errors: string[] = [];
  const project = path.resolve(opts.project);
  const { config } = loadConfig(project, opts.configFile);
  opts.override?.(config);

  const targetUrl = (opts.url ?? "http://localhost:3000").replace(/\/$/, "");
  const finish = (routes: RouteReport[]): CheckReport => buildReport(targetUrl, started, config, routes, errors);

  if (config.routes.length === 0) {
    errors.push(`No routes to test. Add them to ${path.join(project, "preflight.config.json")} under "routes" (phase 2's scanner will find them for you).`);
    return finish([]);
  }

  // Never let Preflight become a way to flood someone else's site.
  if (!isLocal(targetUrl) && !opts.allowRemote) {
    const p = config.probes;
    if (p.requests > 50 || p.concurrency > 5)
      throw new SafetyError(
        `Refusing to send ${p.requests} requests with ${p.concurrency} in parallel to ${targetUrl}, which is not on this machine. ` +
          `Lower --requests to 50 and --concurrency to 5, or pass --allow-remote if you own this site.`,
      );
  }

  let proxy: MockProxy | null = null;
  let control: ProxyControl;
  let app: RunningApp | null = null;

  try {
    if (opts.control) {
      control = remoteControl(opts.control);
      if (!(await controlReachable(control))) {
        errors.push(`Cannot reach the mock provider's control endpoint at ${opts.control}.`);
        return finish([]);
      }
    } else if (opts.cmd) {
      proxy = await startMockProxy({ port: 0 });
      control = localControl(proxy);
      log(`mock AI provider on ${proxy.baseUrl} (upstream spend: $0.00)`);
    } else {
      const existing = remoteControl("http://127.0.0.1:4100/__preflight");
      if (await controlReachable(existing)) {
        control = existing;
        log("using the mock AI provider already running on port 4100");
      } else {
        proxy = await startMockProxy({ port: 4100 });
        control = localControl(proxy);
        log(`started the mock AI provider on ${proxy.baseUrl}; your app must use OPENAI_BASE_URL=${proxy.openAiBaseUrl}`);
      }
    }

    if (opts.cmd && proxy) {
      const fileEnv = opts.envFile ? parseEnvFile(fs.readFileSync(path.resolve(opts.envFile), "utf8")) : {};
      log(`starting your app: ${opts.cmd}`);
      try {
        app = await startApp({
          cmd: opts.cmd,
          cwd: project,
          url: targetUrl,
          urlGiven: Boolean(opts.url),
          timeoutMs: opts.timeoutMs ?? 90_000,
          onLog: opts.appLog,
          env: {
            ...fileEnv,
            OPENAI_BASE_URL: proxy.openAiBaseUrl,
            OPENAI_API_KEY: "preflight-mock-key",
            ANTHROPIC_BASE_URL: proxy.baseUrl,
            ANTHROPIC_API_KEY: "preflight-mock-key",
            GOOGLE_GEMINI_BASE_URL: proxy.baseUrl,
            GEMINI_API_KEY: "preflight-mock-key",
            PREFLIGHT: "1",
          },
        });
        log(`app is answering at ${app.url}`);
      } catch (e) {
        if (e instanceof AppStartError) {
          errors.push(e.message + (e.logTail.length ? `\nLast app output:\n  ${e.logTail.slice(-15).join("\n  ")}` : ""));
          return finish([]);
        }
        throw e;
      }
    }

    const appUrl = app?.url ?? targetUrl;
    const routes: RouteReport[] = [];
    for (const route of config.routes) {
      try {
        routes.push(await probeRoute({ appUrl, control, config, headers: opts.headers, log }, route));
      } catch (e) {
        errors.push(`${route.path}: probing stopped: ${(e as Error).message}`);
      }
    }
    return finish(routes);
  } finally {
    if (app) await app.stop();
    if (proxy) await proxy.close();
  }
}

function buildReport(target: string, started: number, config: PreflightConfig, routes: RouteReport[], errors: string[]): CheckReport {
  const summary = { pass: 0, fail: 0, inconclusive: 0, skip: 0 };
  for (const r of routes) for (const p of r.probes) summary[p.outcome]++;
  const exitCode: 0 | 1 | 2 = summary.fail > 0 ? 1 : errors.length > 0 || summary.inconclusive > 0 || routes.length === 0 ? 2 : 0;
  return {
    tool: "preflight",
    version: VERSION,
    target,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    prices: { asOf: PRICES.asOf, verified: PRICES.verified, model: config.pricing.model },
    routes,
    errors,
    summary,
    exitCode,
  };
}
