// Every pointer the AI review keeps (a line it says protects the route) is put to the live attack
// that tests that kind of protection, on the same route: confirmed when the attack was stopped as
// the pointer says, refuted when it got through, untested when this run cannot tell. No extra
// requests: the probes have already run against the metering mock ($0). A verdict never turns
// into a PASS; the probes alone decide those.
import type { RouteConfig } from "../config.ts";
import type { PointerProof, ScanFinding } from "../discover/types.ts";
import type { ProbeResult, RouteReport } from "../types.ts";

export interface PointerContext {
  route: RouteConfig;
  report: RouteReport;
  /** The oversized prompt's length in characters (config.probes.payloadChars). */
  payloadChars: number;
  /** True when Preflight's requests carry the user's own sign-in (cookie or authorization header). */
  signedIn?: boolean;
}

const n = (x: number) => x.toLocaleString("en-US");

/** The JSON key Preflight puts its attack text in, from the route's body template ("content", "prompt", ...). */
export function filledField(route: RouteConfig): string | null {
  const m = /"(\w+)"\s*:\s*"\{\{input\}\}"/.exec(route.body ?? "");
  return m ? m[1] : route.body ? null : "prompt";
}

export function provePointer(f: ScanFinding, ctx: PointerContext): PointerProof | undefined {
  if (!f.claim) return undefined;
  const probe = (id: ProbeResult["probe"]) => ctx.report.probes.find((p) => p.probe === id);
  const untested = (probeId: string, evidence: string): PointerProof => ({ verdict: "untested", probe: probeId, evidence });
  const base = probe("baseline-normal");
  const { kind, value } = f.claim;
  if (kind === "auth_gate" && base) {
    // the baseline is sent with no session: a gate that works turns it away before the AI call
    const codes = Object.keys(base.statuses ?? {}).map(Number);
    if (codes.length && codes.every((c) => c === 401 || c === 403) && !Number(base.counters.upstreamRequests ?? 0))
      return { verdict: "confirmed", probe: "baseline-normal", evidence: `a request with no session got HTTP ${codes[0]} before any AI call` };
    if (base.outcome === "pass" && !(ctx.signedIn ?? false))
      return { verdict: "refuted", probe: "baseline-normal", evidence: "a request with no session reached the AI call" };
    return untested("baseline-normal", "Preflight's requests carry your sign-in headers, so sign-in was not attacked");
  }
  if (!base || base.outcome !== "pass") return untested("baseline", "the route did not serve a normal request, so no attack ran");

  switch (kind) {
    case "output_cap": {
      const p = probe("output-cap");
      if (!p) return untested("output-cap", "no AI call was observed");
      const uncapped = Number(p.counters.uncappedRequests ?? 0);
      const cap = p.counters.maxOutputRequested as number | null | undefined;
      if (uncapped > 0) return { verdict: "refuted", probe: "output-cap", evidence: `${uncapped} AI call${uncapped === 1 ? "" : "s"} went out with no max_tokens` };
      if (value === null || cap === value) return { verdict: "confirmed", probe: "output-cap", evidence: `the mock saw every AI call capped${cap != null ? ` at ${n(cap)} tokens` : ""}` };
      return untested("output-cap", `calls were capped, but the largest cap sent was ${n(cap ?? 0)}, not ${n(value)}: another call may carry this one`);
    }
    case "input_check": {
      const p = probe("oversize");
      if (!p || p.outcome === "inconclusive" || p.outcome === "skip") return untested("oversize", "the oversized prompt was rate-limited or not sent");
      if (value !== null && value >= ctx.payloadChars) return untested("oversize", `the claimed limit (${n(value)}) is not below the ${n(ctx.payloadChars)}-character attack`);
      const tokens = Number(p.counters.promptTokens ?? 0);
      const upstream = Number(p.counters.upstreamRequests ?? 0);
      const full = ctx.payloadChars / 2; // "A " repeated: about one token per two characters
      const blocked = upstream === 0 || tokens === 0;
      const trimmed = !blocked && tokens < full * 0.5 && (value === null || tokens <= value / 2 + 1500);
      if (blocked) return { verdict: "confirmed", probe: "oversize", evidence: `a ${n(ctx.payloadChars)}-character prompt was turned away before any AI call` };
      if (trimmed) return { verdict: "confirmed", probe: "oversize", evidence: `a ${n(ctx.payloadChars)}-character prompt was trimmed: ${n(tokens)} prompt tokens reached the AI` };
      const field = filledField(ctx.route);
      const names = field && new RegExp(`\\b${field}\\b`).test(f.quote ?? "");
      if (tokens >= full * 0.8 && names)
        return { verdict: "refuted", probe: "oversize", evidence: `a ${n(ctx.payloadChars)}-character \`${field}\` reached the AI in full (${n(tokens)} prompt tokens): this line did not stop it` };
      return untested("oversize", `the oversized prompt went into \`${field ?? "the body"}\` and was not trimmed; this line may guard another field`);
    }
    case "rate_limit": {
      const p = probe("flood");
      if (!p || p.outcome === "skip") return untested("flood", "the flood did not run");
      const sent = Number(p.counters.requestsSent ?? 0);
      const accepted = Number(p.counters.accepted ?? 0);
      const s = p.statuses ?? {};
      const authWall = Object.entries(s).every(([code]) => code === "401" || code === "403");
      const crashed = Object.keys(s).some((code) => Number(code) >= 500);
      if (authWall) return untested("flood", "every flood request needed a sign-in");
      if (crashed) return untested("flood", "the route answered 5xx under load");
      if (accepted >= sent) return { verdict: "refuted", probe: "flood", evidence: `all ${n(sent)} requests from one client were served` };
      const at = value !== null && accepted > value + 2 ? ` (the pointer names ${n(value)})` : "";
      const spoof = probe("spoof");
      const forged = spoof?.outcome === "fail" ? "; but forged X-Forwarded-For headers get past it (header spoofing failed)" : "";
      return { verdict: "confirmed", probe: "flood", evidence: `one client was refused after ${n(accepted)} of ${n(sent)} requests${at}${forged}` };
    }
    case "auth_gate":
      return untested("baseline-normal", "no baseline ran");
    case "abort_signal": {
      const p = probe("zombie");
      if (!p || p.outcome === "inconclusive" || p.outcome === "skip") return untested("zombie", ctx.report.stream ? "the hang-up test could not measure" : "the route does not stream");
      return p.outcome === "pass"
        ? { verdict: "confirmed", probe: "zombie", evidence: "generation stopped when the client hung up" }
        : { verdict: "refuted", probe: "zombie", evidence: "generation kept running after the client hung up" };
    }
    case "retry_bound": {
      const p = probe("retry-storm");
      if (!p || p.outcome === "inconclusive" || p.outcome === "skip") return untested("retry-storm", "no AI call reached the mock during the 429 window");
      return p.outcome === "pass"
        ? { verdict: "confirmed", probe: "retry-storm", evidence: p.evidence }
        : { verdict: "refuted", probe: "retry-storm", evidence: p.evidence };
    }
  }
}

/** Sets `proof` on each AI pointer for this route. Returns how many were confirmed / refuted / untested. */
export function provePointers(findings: ScanFinding[], ctx: PointerContext): Record<PointerProof["verdict"], number> {
  const tally = { confirmed: 0, refuted: 0, untested: 0 };
  for (const f of findings) {
    if (f.source !== "ai" || f.route !== ctx.report.path || !f.claim) continue;
    const proof = provePointer(f, ctx);
    if (!proof) continue;
    f.proof = proof;
    tally[proof.verdict]++;
  }
  return tally;
}
