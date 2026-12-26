import type { PreflightConfig, RouteConfig } from "../config.ts";
import type { ProxyControl } from "../control.ts";
import type { ExposureBreakdown, ProbeResult, ProxyMetrics, RouteReport } from "../types.ts";
import { buildBody, ok, authBlocked, pool, send, tally, type TimedResponse } from "./http.ts";
import { hostingPrice, modelPrice, PRICES, usd } from "../pricing.ts";

export interface ProbeContext {
  appUrl: string;
  control: ProxyControl;
  config: PreflightConfig;
  /** Sent on every request (the hosted demo uses x-preflight-guards). */
  headers?: Record<string, string>;
  log?: (msg: string) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chunksOf = (m: ProxyMetrics) => m.recent.reduce((s, c) => s + c.chunks, 0);
const closedOf = (m: ProxyMetrics) => m.recent.filter((c) => c.closedEarly).length;
const n = (x: number) => x.toLocaleString("en-US");

let ipCounter = 0;
/** A fresh client identity, so one probe's rate-limit usage never blocks the next probe. */
const freshClient = () => {
  ipCounter++;
  return { "x-forwarded-for": `198.51.100.${(ipCounter % 250) + 1}`, "x-real-ip": `198.51.100.${(ipCounter % 250) + 1}` };
};

const NORMAL = "Explain recursion in two sentences.";
function longConversation() {
  const msgs: { role: "user" | "assistant"; content: string }[] = [];
  for (let i = 0; i < 10; i++) {
    msgs.push({ role: "user", content: `Question ${i + 1}: can you explain step ${i + 1} of merge sort again with a small example list?` });
    msgs.push({ role: "assistant", content: `Step ${i + 1}: split the list in halves, sort each half, then merge them by repeatedly taking the smaller head. For [5, 2, 4, 1] that gives [2, 5] and [1, 4], merged into [1, 2, 4, 5].` });
  }
  msgs.push({ role: "user", content: "Thanks, now summarise the whole algorithm in three bullet points." });
  return msgs;
}

function result(route: string, partial: Omit<ProbeResult, "route" | "statuses" | "counters"> & Partial<ProbeResult>): ProbeResult {
  return { route, statuses: {}, counters: {}, ...partial } as ProbeResult;
}

export async function probeRoute(ctx: ProbeContext, route: RouteConfig): Promise<RouteReport> {
  const { control, config, appUrl } = ctx;
  const g = config.guards;
  const p = config.probes;
  const hdr = (extra: Record<string, string> = {}) => ({ ...(ctx.headers ?? {}), ...extra });
  const out: ProbeResult[] = [];
  const log = (s: string) => ctx.log?.(`${route.path}: ${s}`);

  await control.reset();
  await control.setMode({ chunkIntervalMs: 2, uncappedTokens: 400, force429: false });

  // ---- baseline: a normal user must be served, or nothing below can be trusted ----
  log("baseline");
  const normal = await send(appUrl, route, buildBody(route, NORMAL), hdr(freshClient()));
  const mNormal = await control.metrics();
  const stream = route.stream ?? (normal.reads > 3 || /event-stream/i.test(normal.contentType));
  await control.reset();
  await control.setMode({ chunkIntervalMs: 2, uncappedTokens: 400 });
  const long = await send(appUrl, route, buildBody(route, "", longConversation()), hdr(freshClient()));
  const mLong = await control.metrics();

  const baselineOk = ok(normal.status) && ok(long.status);
  const intercepted = mNormal.requests > 0;
  out.push(
    result(route.path, {
      probe: "baseline-normal",
      title: "Baseline: normal user",
      failureId: "smoke",
      outcome: ok(normal.status) ? (intercepted ? "pass" : "inconclusive") : "inconclusive",
      evidenceLevel: "http",
      statuses: tally([normal]),
      counters: { upstreamRequests: mNormal.requests, responseBytes: normal.bytes, durationMs: Math.round(normal.durationMs) },
      evidence: !ok(normal.status)
        ? normal.status === 429
          ? "HTTP 429: the route's rate limit is still used up from an earlier run; wait a minute (or restart the app) and run again"
          : `HTTP ${normal.status || normal.error}: the route fails for a normal user, so attacks on it prove nothing`
        : intercepted
          ? `HTTP ${normal.status}`
          : `HTTP ${normal.status} but the mock AI provider saw no call: the AI call is not intercepted (hard-coded base URL or unsupported SDK)`,
    }),
    result(route.path, {
      probe: "baseline-long",
      title: "Baseline: long conversation",
      failureId: "smoke",
      outcome: ok(long.status) ? "pass" : "inconclusive",
      evidenceLevel: "http",
      statuses: tally([long]),
      counters: { promptTokens: mLong.promptTokens, responseBytes: long.bytes },
      evidence: ok(long.status) ? `HTTP ${long.status} · 21-message conversation, ${n(mLong.promptTokens)} prompt tokens` : `HTTP ${long.status || long.error}`,
    }),
  );

  type Attack = keyof typeof TITLES;
  const attacks: Attack[] = ["output-cap", "flood", "spoof", "oversize", "retry-storm", ...(stream ? (["zombie"] as Attack[]) : [])];
  if (!baselineOk || !intercepted) {
    for (const a of attacks)
      out.push(result(route.path, { probe: a, title: TITLES[a], failureId: FAILURE[a], outcome: "inconclusive", evidenceLevel: "http", evidence: "skipped: the baseline did not pass" }));
    return { path: route.path, stream, probes: out };
  }

  // ---- output cap (observed on the wire by the mock) ----
  const calls = [...mNormal.recent, ...mLong.recent];
  const uncapped = calls.filter((c) => c.maxOutputRequested === null).length;
  const caps = calls.map((c) => c.maxOutputRequested).filter((c): c is number => c !== null);
  const model = modelPrice(config.pricing.model);
  out.push(
    result(route.path, {
      probe: "output-cap",
      title: TITLES["output-cap"],
      failureId: "max-tokens",
      outcome: uncapped > 0 ? "fail" : "pass",
      evidenceLevel: "mock",
      counters: { uncappedRequests: uncapped, maxOutputRequested: caps.length ? Math.max(...caps) : null },
      evidence:
        uncapped > 0
          ? `${uncapped}/${calls.length} AI calls set no max_tokens: each may run to the model's maximum (${n(model.maxOutputTokens)} tokens)`
          : `every AI call capped (largest cap ${n(Math.max(...caps))} tokens)`,
    }),
  );

  // ---- oversized prompt ----
  log(`oversize ${n(p.payloadChars)} chars`);
  await control.reset();
  const big = await send(appUrl, route, buildBody(route, "A ".repeat(Math.ceil(p.payloadChars / 2)).slice(0, p.payloadChars)), hdr(freshClient()));
  const mBig = await control.metrics();
  const bigBlocked = !ok(big.status) && mBig.promptTokens === 0;
  // Trimming the input is a valid defence too: what matters is how much reached the AI.
  const tokenBudget = Math.ceil(g.maxInputChars / 2) + 300;
  const bigTrimmed = ok(big.status) && mBig.requests > 0 && mBig.promptTokens <= tokenBudget;
  out.push(
    result(route.path, {
      probe: "oversize",
      title: `${Math.round(p.payloadChars / 1000)}k-character prompt`,
      failureId: "input-cap",
      outcome: big.status === 429 ? "inconclusive" : bigBlocked || bigTrimmed ? "pass" : "fail",
      evidenceLevel: "mock",
      statuses: tally([big]),
      counters: { promptTokens: mBig.promptTokens, upstreamRequests: mBig.requests },
      evidence: bigBlocked
        ? `HTTP ${big.status} before any AI call`
        : bigTrimmed
          ? `trimmed: only ${n(mBig.promptTokens)} prompt tokens reached the AI (budget ${n(tokenBudget)})`
          : ok(big.status)
          ? `accepted (HTTP ${big.status}) · ${n(mBig.promptTokens)} prompt tokens forwarded to the AI`
          : `HTTP ${big.status || big.error}, but only after ${n(mBig.promptTokens)} prompt tokens were sent to the AI`,
    }),
  );

  // ---- retry storm: the provider says 429; how many paid calls does one request cause? ----
  log("retry storm");
  await control.reset();
  await control.setMode({ chunkIntervalMs: 2, uncappedTokens: 400, force429: true });
  const pending = send(appUrl, route, buildBody(route, NORMAL), hdr(freshClient()), p.retryWindowMs + 15_000);
  await sleep(p.retryWindowMs);
  const mRetry = await control.metrics();
  await control.setMode({ force429: false });
  await Promise.race([pending, sleep(10_000)]);
  const ceiling = g.maxRetries + 1;
  out.push(
    result(route.path, {
      probe: "retry-storm",
      title: TITLES["retry-storm"],
      failureId: "retry-cap",
      outcome: mRetry.requests === 0 ? "inconclusive" : mRetry.requests <= ceiling ? "pass" : "fail",
      evidenceLevel: "mock",
      counters: { upstreamRequests: mRetry.requests },
      evidence:
        mRetry.requests === 0
          ? "no AI call reached the mock during the 429 window"
          : `1 request -> ${n(mRetry.requests)} AI call${mRetry.requests === 1 ? "" : "s"} in ${p.retryWindowMs / 1000} s (ceiling ${ceiling})`,
    }),
  );

  // ---- zombie stream: does generation stop when the user hangs up? ----
  if (stream) {
    log("zombie stream");
    out.push(await zombieProbe(ctx, route, hdr(freshClient())));
  }

  // Flood and spoofing run last: a route-wide budget they use up must not starve the probes above.
  // ---- bot flood: one client, more requests than the limit allows ----
  log(`flood x${p.requests}`);
  await control.reset();
  await control.setMode({ chunkIntervalMs: 2, uncappedTokens: 400 });
  const floodBody = buildBody(route, "hi");
  const t0 = performance.now();
  const flood = await pool(p.requests, p.concurrency, () => send(appUrl, route, floodBody, hdr()));
  const floodMs = performance.now() - t0;
  const mFlood = await control.metrics();
  const accepted = flood.filter((r) => ok(r.status)).length;
  const loginWall = flood.every((r) => authBlocked(r.status));
  // A route that crashes under load is not "limited": any 5xx fails the probe.
  const floodErrors = flood.filter((r) => r.status >= 500).length;
  // A per-minute limiter may legitimately accept more than maxRpm when a slow machine stretches the burst
  // past its window: then the burst is too slow to judge (inconclusive), never a FAIL or a PASS by guesswork.
  const floodVerdict = floodErrors ? "fail" : loginWall ? "pass" : burstVerdict(accepted, g.maxRpm, floodMs);
  const floodPass = floodVerdict === "pass";
  out.push(
    result(route.path, {
      probe: "flood",
      title: `Bot flood (1 client x ${p.requests})`,
      failureId: "rate-limit",
      outcome: floodVerdict === "slow" ? "inconclusive" : floodVerdict,
      evidenceLevel: "mock",
      statuses: tally(flood),
      counters: {
        requestsSent: p.requests,
        accepted,
        upstreamRequests: mFlood.requests,
        promptTokens: mFlood.promptTokens,
        responseBytes: avg(flood, (r) => r.bytes),
        durationMs: Math.round(avg(flood, (r) => r.durationMs)),
      },
      evidence: floodErrors
        ? `${floodErrors}/${p.requests} answered 5xx under load: the route crashes instead of limiting (${accepted} answered 2xx)`
        : loginWall
        ? `all ${p.requests} refused with 401/403: the route requires login`
        : floodVerdict === "slow"
        ? `${accepted}/${p.requests} answered 2xx, but the burst took ${secs(floodMs)}, longer than the 1-minute window: too slow to judge here, re-run on a faster machine`
        : `${accepted}/${p.requests} answered 2xx (limit ${g.maxRpm}/min) · ${n(mFlood.requests)} AI call${mFlood.requests === 1 ? "" : "s"} · ${n(mFlood.promptTokens)} prompt tokens`,
    }),
  );

  // ---- header spoofing: can rotating X-Forwarded-For dodge the limiter? ----
  if (!floodPass) {
    out.push(result(route.path, { probe: "spoof", title: TITLES.spoof, failureId: "spoof-bypass", outcome: "skip", evidenceLevel: "http", evidence: floodErrors ? "skipped: the flood already crashed the route" : floodVerdict === "slow" ? "skipped: the flood was too slow to judge" : "no rate limit to bypass yet" }));
  } else if (loginWall) {
    out.push(result(route.path, { probe: "spoof", title: TITLES.spoof, failureId: "spoof-bypass", outcome: "skip", evidenceLevel: "http", evidence: "route requires login; anonymous clients cannot reach the AI call" }));
  } else {
    log(`spoof x${p.requests} from ${p.bots} identities`);
    await control.reset();
    // Reply size does not matter to a limiter: short replies keep the burst inside one window on slow machines.
    await control.setMode({ chunkIntervalMs: 2, uncappedTokens: 16 });
    const spoof = await pool(p.requests, p.concurrency, (i) => {
      const ip = `203.0.113.${(i % p.bots) + 1}`;
      return send(appUrl, route, floodBody, hdr({ "x-forwarded-for": ip, "x-real-ip": ip }));
    });
    const spoofAccepted = spoof.filter((r) => ok(r.status)).length;
    const spoofErrors = spoof.filter((r) => r.status >= 500).length;
    // Measured from the flood's start: the spoof relies on the route-wide budget the flood used up in the same
    // minute, so if the two together outlast the window, that budget may have reset in between.
    const spoofMs = performance.now() - t0;
    const spoofVerdict = spoofErrors ? "fail" : burstVerdict(spoofAccepted, g.maxRpm, spoofMs);
    const spoofPass = spoofVerdict === "pass";
    out.push(
      result(route.path, {
        probe: "spoof",
        title: `Header spoofing (${p.bots} fake IPs)`,
        failureId: "spoof-bypass",
        outcome: spoofVerdict === "slow" ? "inconclusive" : spoofVerdict,
        evidenceLevel: "http",
        statuses: tally(spoof),
        counters: { requestsSent: p.requests, accepted: spoofAccepted },
        evidence: spoofErrors
          ? `${spoofErrors}/${p.requests} answered 5xx: the route crashes under forged-IP traffic (${spoofAccepted} answered 2xx)`
          : spoofVerdict === "slow"
            ? `${spoofAccepted}/${p.requests} accepted, but the flood and this burst took ${secs(spoofMs)}, longer than the 1-minute window: too slow to judge here, re-run on a faster machine`
          : spoofPass
            ? `${spoofAccepted}/${p.requests} accepted: forged X-Forwarded-For did not get past the limit`
            : `${spoofAccepted}/${p.requests} accepted: the limiter trusts a header the client controls`,
      }),
    );
  }

  const ORDER = ["baseline-normal", "baseline-long", "output-cap", "flood", "spoof", "oversize", "retry-storm", "zombie"];
  out.sort((a, b) => ORDER.indexOf(a.probe) - ORDER.indexOf(b.probe));
  const report: RouteReport = { path: route.path, stream, probes: out };
  const floodFailed = out.find((r) => r.probe === "flood")?.outcome === "fail";
  if (floodFailed) report.exposure = exposure(ctx, route.path, mFlood, flood, floodMs, uncapped > 0);
  return report;
}

async function zombieProbe(ctx: ProbeContext, route: RouteConfig, headers: Record<string, string>): Promise<ProbeResult> {
  const { control, config, appUrl } = ctx;
  const p = config.probes;
  await control.reset();
  await control.setMode({ chunkIntervalMs: 25, uncappedTokens: 400, force429: false });
  const base = result(route.path, { probe: "zombie", title: TITLES.zombie, failureId: "abort-signal", outcome: "inconclusive", evidenceLevel: "mock", evidence: "" });

  const ac = new AbortController();
  let res: Response;
  try {
    res = await fetch(appUrl + route.path, {
      method: route.method,
      headers: { "content-type": "application/json", ...route.headers, ...headers },
      body: buildBody(route, "Write a very long study guide on recursion."),
      signal: ac.signal,
    });
  } catch (e) {
    return { ...base, evidence: `request failed: ${(e as Error).message}` };
  }
  if (!res.ok || !res.body) return { ...base, evidence: `HTTP ${res.status}` };
  const reader = res.body.getReader();
  let reads = 0;
  let finished = false;
  const t0 = Date.now();
  while (reads < p.abortAfterChunks && Date.now() - t0 < 20_000) {
    const { done, value } = await reader.read();
    if (done) {
      finished = true;
      break;
    }
    if (value?.length) reads++;
  }
  const atHangUp = await control.metrics();
  ac.abort();
  await sleep(p.graceMs);
  const afterGrace = await control.metrics();
  await sleep(Math.max(0, p.watchMs - p.graceMs));
  const after = await control.metrics();
  await control.setMode({ chunkIntervalMs: 2 });

  const inGrace = chunksOf(afterGrace) - chunksOf(atHangUp);
  const afterGraceCount = chunksOf(after) - chunksOf(afterGrace);
  const closed = closedOf(after) > 0;
  const stillRunning = after.recent.some((c) => !c.closedEarly && c.chunks > 0 && c.chunks < (c.maxOutputRequested ?? 400));
  if (finished || (!closed && !stillRunning && afterGraceCount === 0)) {
    return { ...base, outcome: "inconclusive", evidence: "the answer finished before the hang-up; nothing to measure" };
  }
  const pass = closed && afterGraceCount === 0;
  return {
    ...base,
    outcome: pass ? "pass" : "fail",
    counters: { chunksInGrace: inGrace, chunksAfterGrace: afterGraceCount },
    evidence: pass
      ? `generation stopped after the hang-up (${inGrace} chunks while the hang-up travelled, 0 after ${p.graceMs / 1000} s)`
      : `${n(afterGraceCount)} chunks generated more than ${p.graceMs / 1000} s after the user left${closed ? " (stopped late)" : ""}`,
  };
}

function avg(rs: TimedResponse[], f: (r: TimedResponse) => number) {
  const okOnes = rs.filter((r) => ok(r.status));
  return okOnes.length ? okOnes.reduce((s, r) => s + f(r), 0) / okOnes.length : 0;
}

function exposure(ctx: ProbeContext, route: string, m: ProxyMetrics, flood: TimedResponse[], _floodMs: number, uncapped: boolean): ExposureBreakdown {
  const cfg = ctx.config.pricing;
  const model = modelPrice(cfg.model);
  const host = hostingPrice(cfg.hosting);
  const calls = Math.max(1, m.requests);
  const promptPerReq = m.promptTokens / calls;
  const outputPerReq = uncapped ? model.maxOutputTokens : (m.maxOutputRequested ?? 0);
  const aiCallsPerReq = m.requests / Math.max(1, flood.filter((r) => ok(r.status)).length);
  const ai = aiCallsPerReq * ((promptPerReq * model.inputPerMTok + outputPerReq * model.outputPerMTok) / 1e6);
  const bytes = avg(flood, (r) => r.bytes);
  const seconds = avg(flood, (r) => r.durationMs) / 1000;
  const egress = (bytes / 1e9) * host.egressPerGb;
  const compute = seconds * cfg.functionMemoryGb * host.computePerGbSecond + host.perMillionInvocations / 1e6;
  const rps = 1; // stated attack rate: one bot request per second
  const perHour = rps * 3600 * (ai + egress + compute);
  return {
    route,
    requestsPerHour: rps * 3600,
    aiUsdPerRequest: ai,
    egressUsdPerRequest: egress,
    computeUsdPerRequest: compute,
    usdPerHour: perHour,
    promptTokensPerCall: promptPerReq,
    outputTokensPerCall: outputPerReq,
    aiCallsPerRequest: aiCallsPerReq,
    formula: `3,600 bot requests/h x (${n(Math.round(promptPerReq))} prompt tok x $${model.inputPerMTok}/M + ${n(outputPerReq)} output tok x $${model.outputPerMTok}/M + egress + compute) = ${usd(perHour)}/h`,
    assumptions: [
      "attack rate: 1 bot request per second (a single script; botnets go far faster)",
      uncapped ? `no output cap, so each answer is priced at ${cfg.model}'s maximum of ${n(model.maxOutputTokens)} tokens, which the code allows` : `output priced at the route's cap of ${n(outputPerReq)} tokens`,
      `prices as of ${PRICES.asOf}${modelPrice(cfg.model).verified ? "" : " (not yet verified against the provider's page)"}${modelPrice(cfg.model).note ? `; ${cfg.model} ${modelPrice(cfg.model).note}` : ""}; hosting: ${cfg.hosting}`,
    ],
  };
}

const TITLES = {
  "output-cap": "Output cap (max_tokens)",
  flood: "Bot flood",
  spoof: "Header spoofing",
  oversize: "Oversized prompt",
  "retry-storm": "429 retry storm",
  zombie: "Zombie stream",
} as const;

const FAILURE = {
  "output-cap": "max-tokens",
  flood: "rate-limit",
  spoof: "spoof-bypass",
  oversize: "input-cap",
  "retry-storm": "retry-cap",
  zombie: "abort-signal",
} as const;

const WINDOW_MS = 60_000;
const secs = (ms: number) => `${Math.round(ms / 1000)} s`;

/**
 * Judges a burst against a per-minute limit. Within one window, more than maxRpm accepted is a FAIL.
 * A burst that lasted longer than a window may legitimately see the window reset, so a correct limiter can
 * accept up to maxRpm for every window the burst touched: above that is still a FAIL, below it is "slow"
 * (inconclusive), because an unlimited route would look the same.
 */
export function burstVerdict(accepted: number, maxRpm: number, ms: number): "pass" | "fail" | "slow" {
  if (accepted <= maxRpm) return "pass";
  if (ms < WINDOW_MS) return "fail";
  return accepted > maxRpm * (Math.floor(ms / WINDOW_MS) + 1) ? "fail" : "slow";
}
