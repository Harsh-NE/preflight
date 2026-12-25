import fs from "node:fs";
import path from "node:path";
import { ConfigError, loadConfig, type PreflightConfig } from "./config.ts";
import { controlReachable, localControl, remoteControl, type ProxyControl } from "./control.ts";
import { startMockProxy, type MockProxy } from "./proxy/mock-proxy.ts";
import { AppStartError, parseEnvFile, startApp, type RunningApp } from "./runner/app-runner.ts";
import { probeRoute } from "./prove/probes.ts";
import { provePointers } from "./prove/pointers.ts";
import { modelPrice, PRICES } from "./pricing.ts";
import type { CheckReport, ProbeResult, RouteReport } from "./types.ts";
// The scanner (ts-morph + TypeScript, ~100 MB) and the AI review are loaded only when used, so a
// caller that passes `presetScan` (the hosted runner) never pays for them.
import type { ScanFinding, ScanResult } from "./discover/types.ts";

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
  /** Skip the static scan (routes must then be listed in the config). */
  noScan?: boolean;
  /** Ask Gemini to review what the static scan could not settle. */
  /** gemini (default): Gemini reviews what the static scan left open; local: the model in Ollama on this machine. */
  ai?: { provider?: "gemini" | "local"; apiKey?: string; model?: string; host?: string };
  /** A scan made earlier (e.g. at build time): used instead of scanning again. */
  presetScan?: ScanResult;
  /** Attack only these paths (after discovery), e.g. the web runner's /api/chat. */
  onlyRoutes?: string[];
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
  if (!PRICES.models[config.pricing.model])
    throw new ConfigError(`unknown model "${config.pricing.model}": Preflight has prices for ${Object.keys(PRICES.models).join(", ")}. Use one of those (--model) or add the model to pricing.ts, so dollar figures are never priced as another model.`);

  const targetUrl = (opts.url ?? "http://localhost:3000").replace(/\/$/, "");
  let scan: ScanResult | null = null;
  let aiInfo: NonNullable<CheckReport["scan"]>["ai"];
  const finish = (routes: RouteReport[]): CheckReport => buildReport(targetUrl, started, config, routes, errors, scan, aiInfo);

  // ---- DISCOVER: read the code first (never runs it) ----
  if (opts.presetScan) {
    scan = opts.presetScan;
  } else if (!opts.noScan) {
    const { scanProject } = await import("./discover/scan.ts");
    scan = scanProject(project);
    log(`scanned ${scan.filesScanned} files in ${(scan.durationMs / 1000).toFixed(1)} s: ${scan.routes.filter((r) => r.probeable).length} AI routes`);
    if (opts.ai) {
      // one contract (slm/spec.json) and one checker, whichever model answers
      const { localReview } = await import("./slm/review.ts");
      const remote = opts.ai.provider !== "local";
      const { geminiChat } = remote ? await import("./slm/gemini.ts") : { geminiChat: null };
      const model = opts.ai.model ?? (remote ? (await import("./discover/ai-triage.ts")).DEFAULT_AI_MODEL : "");
      const t = await localReview(scan, project, {
        model,
        host: opts.ai.host,
        log,
        remote,
        chat: remote ? (m, msgs) => geminiChat!(m, msgs, { apiKey: opts.ai!.apiKey ?? "" }) : undefined,
        proposalsFile: path.join(project, ".preflight", "rules.proposed.json"),
      });
      if (t.errors.length) log(`${remote ? "Gemini" : "local model"}: ${t.errors[0].error}`);
      scan.findings.push(...t.added);
      aiInfo = { model: remote ? model : `local ${t.model}`, added: t.added.length, discarded: t.dropped.map((d) => ({ findingId: d.route, reason: d.reason })), tokens: t.tokens };
    }
    if (scan.blocksLiveTest) {
      errors.push("A real-looking API key is written in the code (see DISCOVER). Live attacks are blocked so no call can reach a real provider: remove and rotate the key, then run again.");
      return finish([]);
    }
  }
  if (config.routes.length === 0 && scan) {
    config.routes = scan.routes
      .filter((r) => r.probeable)
      .map((r) => ({ path: r.path, method: "POST" as const, body: r.bodyTemplate, headers: {} }));
  }
  if (opts.onlyRoutes) config.routes = config.routes.filter((r) => opts.onlyRoutes!.includes(r.path));
  if (config.routes.length === 0) {
    errors.push(scan ? "No routes that reach a paid AI call were found to attack." : `No routes to test. Add them to ${path.join(project, "preflight.config.json")} under "routes".`);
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
        const report = await probeRoute({ appUrl, control, config, headers: opts.headers, log }, route);
        if (scan) {
          attachFindings(report, scan);
          const signedIn = Object.keys({ ...(opts.headers ?? {}), ...(route.headers ?? {}) }).some((h) => /^(cookie|authorization)$/i.test(h));
          const t = provePointers(scan.findings, { route, report, payloadChars: config.probes.payloadChars, signedIn });
          if (t.confirmed + t.refuted + t.untested) log(`${route.path}: AI pointers: ${t.confirmed} confirmed, ${t.refuted} refuted, ${t.untested} untested by the live attacks`);
        }
        routes.push(report);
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

const PROBE_CAUSES: Partial<Record<ProbeResult["probe"], string[]>> = {
  flood: ["rate-limit"],
  spoof: ["rate-limit"],
  oversize: ["input-cap"],
  "output-cap": ["max-tokens"],
  "retry-storm": ["retry-cap"],
  zombie: ["abort-signal"],
};
const RANK = { critical: 0, fail: 1, warn: 2, review: 3, pass: 9 } as const;

/** Links each failing probe to the line of code the scanner blames. */
function attachFindings(report: RouteReport, scan: ScanResult) {
  const findings = scan.findings;
  report.findings = findings.filter((f) => f.route === report.path);
  const route = scan.routes.find((r) => r.path === report.path);
  if (route?.guardLine) report.guard = { file: route.file, line: route.guardLine, wrapper: "PREFLIGHT_LIMITS" };
  else if (route?.wrapper && /withPreflight/.test(route.wrapper)) report.guard = { file: route.file, line: route.line, wrapper: route.wrapper };
  for (const p of report.probes) {
    if (p.outcome !== "fail") continue;
    const ids = PROBE_CAUSES[p.probe] ?? [];
    const best = report.findings
      .filter((f) => ids.includes(f.failureId) && f.severity !== "pass")
      .sort((a, b) => RANK[a.severity] - RANK[b.severity] || (a.source === "static" ? -1 : 1))[0];
    if (best) p.cause = { file: best.file, line: best.line, message: best.message, source: best.source };
    else if (report.guard && (p.probe === "flood" || p.probe === "spoof" || p.probe === "oversize"))
      p.cause = {
        file: report.guard.file,
        line: report.guard.line,
        message: `already guarded by Preflight (${report.guard.wrapper}), but its limits let this through: ${p.probe === "spoof" ? "lower routeRpm (it is what caps forged IPs), or key the limit on signed-in users" : p.probe === "flood" ? "lower maxRpm" : "lower maxInputChars"}`,
        source: "static",
      };
  }
}

function buildReport(
  target: string,
  started: number,
  config: PreflightConfig,
  routes: RouteReport[],
  errors: string[],
  scan: ScanResult | null,
  ai: NonNullable<CheckReport["scan"]>["ai"],
): CheckReport {
  const summary = { pass: 0, fail: 0, inconclusive: 0, skip: 0 };
  for (const r of routes) for (const p of r.probes) summary[p.outcome]++;
  const critical = scan?.findings.some((f) => f.severity === "critical") ?? false;
  const exitCode: 0 | 1 | 2 = summary.fail > 0 || critical ? 1 : errors.length > 0 || summary.inconclusive > 0 || routes.length === 0 ? 2 : 0;
  return {
    tool: "preflight",
    version: VERSION,
    target,
    startedAt: new Date(started).toISOString(),
    durationMs: Date.now() - started,
    prices: { asOf: PRICES.asOf, verified: modelPrice(config.pricing.model).verified, model: config.pricing.model },
    routes,
    scan: scan
      ? {
          filesScanned: scan.filesScanned,
          skipped: scan.skipped,
          unresolved: scan.unresolved,
          findings: scan.findings,
          durationMs: scan.durationMs,
          blocksLiveTest: scan.blocksLiveTest,
          routesFound: scan.routes.filter((r) => r.probeable).length,
          ai,
        }
      : undefined,
    errors,
    summary,
    exitCode,
  };
}
