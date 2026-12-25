import type { Confidence, FailureId } from "../types.ts";

export type Severity = "critical" | "fail" | "warn" | "review" | "pass";
export type ScanFailureId = FailureId | "paid-api";

export interface ScanFinding {
  id: string;
  failureId: ScanFailureId;
  severity: Severity;
  confidence: Confidence;
  /** "static" = pattern scanner; "ai" = Gemini triage, verified against the file (never a pass). */
  source: "static" | "ai";
  route?: string;
  file: string;
  line: number;
  message: string;
  quote?: string;
  /** For an AI answer: the id of the static finding it reviewed. */
  reviewOf?: string;
  /** For an AI answer: what it claims protects the route, and the limit it names (numeric kinds). */
  claim?: { kind: PointerKind; value: number | null };
  /** For an AI answer, after a live check: what the attack for that kind showed. Never a PASS by itself. */
  proof?: PointerProof;
}

export type PointerKind = "output_cap" | "rate_limit" | "input_check" | "abort_signal" | "retry_bound" | "auth_gate";

export interface PointerProof {
  /** confirmed: the attack was stopped as the pointer says; refuted: it got through; untested: this run could not tell. */
  verdict: "confirmed" | "refuted" | "untested";
  /** The attack that decided it. */
  probe: string;
  evidence: string;
}

export interface SinkRef {
  kind: "ai" | "ai-fetch" | "sms" | "email";
  provider: string;
  callee: string;
  file: string;
  line: number;
  stream: boolean;
  /** Helper functions walked through from the route handler to reach this call. */
  via: string[];
}

export interface DiscoveredRoute {
  path: string;
  kind: "route" | "action";
  file: string;
  line: number;
  methods: string[];
  sinks: SinkRef[];
  /** Name of a wrapper around the exported handler, e.g. withTeamQuota. */
  wrapper?: string;
  /** Request body template inferred from how the handler reads JSON ({{input}} placeholder). */
  bodyTemplate?: string;
  /** Line of `const PREFLIGHT_LIMITS` when `preflight fix` wrote its limits into this route. */
  guardLine?: number;
  /** Facts that change how to read the findings (resumable streams, bring-your-own-key). */
  context?: string[];
  /** True when Preflight can attack it live (POST route handler that reaches a paid call). */
  probeable: boolean;
}

export interface Unresolved {
  file: string;
  line: number;
  route?: string;
  reason: string;
}

export interface ScanResult {
  root: string;
  filesScanned: number;
  skipped: { file: string; reason: string }[];
  routes: DiscoveredRoute[];
  findings: ScanFinding[];
  unresolved: Unresolved[];
  /** A real-looking key is written in the code: live attacks could spend real money. */
  blocksLiveTest: boolean;
  durationMs: number;
}
