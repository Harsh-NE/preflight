import test from "node:test";
import assert from "node:assert/strict";
import { provePointer, provePointers, filledField } from "./pointers.ts";
import type { ScanFinding } from "../discover/types.ts";
import type { ProbeResult, RouteReport } from "../types.ts";

const probe = (p: Partial<ProbeResult> & Pick<ProbeResult, "probe" | "outcome">): ProbeResult =>
  ({ title: p.probe, route: "/api/chat", failureId: "smoke", evidenceLevel: "mock", statuses: {}, counters: {}, evidence: "", ...p }) as ProbeResult;
const pointer = (kind: NonNullable<ScanFinding["claim"]>["kind"], value: number | null, quote = "x"): ScanFinding => ({
  id: "SLM-1", failureId: "rate-limit", severity: "review", confidence: "medium", source: "ai", route: "/api/chat", file: "app/api/chat/route.ts", line: 9, message: "", quote, claim: { kind, value },
});
const route = { path: "/api/chat", method: "POST" as const, headers: {}, body: '{"messages":[{"role":"user","content":"{{input}}"}]}' };
const report = (probes: ProbeResult[], stream = true): RouteReport => ({ path: "/api/chat", stream, probes: [probe({ probe: "baseline-normal", outcome: "pass", statuses: { 200: 1 }, counters: { upstreamRequests: 1 } }), ...probes] });
const ctx = (probes: ProbeResult[], extra = {}) => ({ route, report: report(probes), payloadChars: 50_000, ...extra });

test("pointers: an output cap is confirmed by the cap the mock saw, refuted by an uncapped call", () => {
  const capped = probe({ probe: "output-cap", outcome: "pass", counters: { uncappedRequests: 0, maxOutputRequested: 500 } });
  assert.equal(provePointer(pointer("output_cap", 500), ctx([capped]))!.verdict, "confirmed");
  assert.equal(provePointer(pointer("output_cap", 800), ctx([capped]))!.verdict, "untested");
  const open = probe({ probe: "output-cap", outcome: "fail", counters: { uncappedRequests: 2, maxOutputRequested: null } });
  assert.equal(provePointer(pointer("output_cap", 500), ctx([open]))!.verdict, "refuted");
});

test("pointers: an input check is confirmed when the big prompt is blocked or trimmed, refuted only on the field it names", () => {
  const blocked = probe({ probe: "oversize", outcome: "pass", counters: { promptTokens: 0, upstreamRequests: 0 } });
  assert.equal(provePointer(pointer("input_check", 4000), ctx([blocked]))!.verdict, "confirmed");
  const trimmed = probe({ probe: "oversize", outcome: "pass", counters: { promptTokens: 2100, upstreamRequests: 1 } });
  assert.equal(provePointer(pointer("input_check", 4000), ctx([trimmed]))!.verdict, "confirmed");
  const full = probe({ probe: "oversize", outcome: "fail", counters: { promptTokens: 25_100, upstreamRequests: 1 } });
  assert.equal(provePointer(pointer("input_check", 4000, "if (content.length > 4000) {"), ctx([full]))!.verdict, "refuted");
  // the line guards another field than the one Preflight filled: not shown either way
  assert.equal(provePointer(pointer("input_check", 200, "title.slice(0, 200)"), ctx([full]))!.verdict, "untested");
  // a limit at or above the attack size cannot be tested by it
  assert.equal(provePointer(pointer("input_check", 60_000), ctx([trimmed]))!.verdict, "untested");
  assert.equal(filledField(route), "content");
});

test("pointers: a rate limit is confirmed by refusals in the flood, refuted when every request was served", () => {
  const limited = probe({ probe: "flood", outcome: "pass", statuses: { 200: 20, 429: 80 }, counters: { requestsSent: 100, accepted: 20 } });
  const p = provePointer(pointer("rate_limit", 20), ctx([limited]))!;
  assert.equal(p.verdict, "confirmed");
  assert.match(p.evidence, /after 20 of 100/);
  const spoofed = provePointer(pointer("rate_limit", 20), ctx([limited, probe({ probe: "spoof", outcome: "fail" })]))!;
  assert.equal(spoofed.verdict, "confirmed");
  assert.match(spoofed.evidence, /forged X-Forwarded-For/);
  const open = probe({ probe: "flood", outcome: "fail", statuses: { 200: 100 }, counters: { requestsSent: 100, accepted: 100 } });
  assert.equal(provePointer(pointer("rate_limit", 20), ctx([open]))!.verdict, "refuted");
  const crash = probe({ probe: "flood", outcome: "fail", statuses: { 200: 10, 500: 90 }, counters: { requestsSent: 100, accepted: 10 } });
  assert.equal(provePointer(pointer("rate_limit", 20), ctx([crash]))!.verdict, "untested");
});

test("pointers: a sign-in check is refuted when an anonymous request reaches the AI, untested when Preflight is signed in", () => {
  assert.equal(provePointer(pointer("auth_gate", null), ctx([]))!.verdict, "refuted");
  assert.equal(provePointer(pointer("auth_gate", null), ctx([], { signedIn: true }))!.verdict, "untested");
  const wall: RouteReport = { path: "/api/chat", stream: false, probes: [probe({ probe: "baseline-normal", outcome: "inconclusive", statuses: { 401: 1 }, counters: { upstreamRequests: 0 } })] };
  assert.equal(provePointer(pointer("auth_gate", null), { route, report: wall, payloadChars: 50_000 })!.verdict, "confirmed");
});

test("pointers: abort and retry follow their attacks; only AI pointers on the route get a verdict", () => {
  const z = probe({ probe: "zombie", outcome: "fail" });
  assert.equal(provePointer(pointer("abort_signal", null), ctx([z]))!.verdict, "refuted");
  const r = probe({ probe: "retry-storm", outcome: "pass", evidence: "1 request -> 3 AI calls" });
  assert.equal(provePointer(pointer("retry_bound", 2), ctx([r]))!.verdict, "confirmed");
  const staticOne: ScanFinding = { ...pointer("abort_signal", null), source: "static" };
  const other: ScanFinding = { ...pointer("abort_signal", null), route: "/api/other" };
  const mine = pointer("abort_signal", null);
  const t = provePointers([staticOne, other, mine], ctx([z]));
  assert.deepEqual(t, { confirmed: 0, refuted: 1, untested: 0 });
  assert.equal(staticOne.proof, undefined);
  assert.equal(other.proof, undefined);
});
