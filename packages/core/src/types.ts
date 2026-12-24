// Shared contract between the engine, the CLI and the web runner (SRD section 11).
import type { ScanFinding, ScanResult } from "./discover/types.ts";

export type FailureId =
  | "rate-limit"
  | "spoof-bypass"
  | "input-cap"
  | "max-tokens"
  | "retry-cap"
  | "abort-signal"
  | "leaked-key";

export type Confidence = "high" | "medium" | "low";

/** How a finding was established (SRD section 2, evidence levels). */
export type EvidenceLevel = "mock" | "http" | "static";

export interface Finding {
  id: string;
  failureId: FailureId;
  file: string;
  line: number;
  confidence: Confidence;
  manualOnly?: boolean;
  message: string;
}

/** One upstream call as the mock provider saw it. */
export interface UpstreamCall {
  at: number;
  endpoint: "chat.completions";
  stream: boolean;
  promptTokens: number;
  /** Output cap the app asked for; null = no cap in the request. */
  maxOutputRequested: number | null;
  status: number;
  chunks: number;
  completionTokens: number;
  /** The app closed the upstream connection before the answer finished. */
  closedEarly: boolean;
}

export interface ProxyMetrics {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  chunks: number;
  rateLimited: number;
  closedEarly: number;
  /** Requests that set no output cap. */
  uncappedRequests: number;
  /** Largest output cap requested; null when none set one. */
  maxOutputRequested: number | null;
  recent: UpstreamCall[];
}

export interface ProxyMode {
  /** Answer every completion request with 429. */
  force429: boolean;
  /** Tokens generated when the request sets no cap (stands in for "the model's maximum"). */
  uncappedTokens: number;
  /** Delay between streamed chunks, in ms. */
  chunkIntervalMs: number;
}

export type ProbeOutcome = "pass" | "fail" | "inconclusive" | "skip";

export type ProbeId = "baseline-normal" | "baseline-long" | "output-cap" | "flood" | "spoof" | "oversize" | "retry-storm" | "zombie";

export interface ProbeCounters {
  requestsSent?: number;
  accepted?: number;
  upstreamRequests?: number;
  promptTokens?: number;
  uncappedRequests?: number;
  maxOutputRequested?: number | null;
  chunksInGrace?: number;
  chunksAfterGrace?: number;
  responseBytes?: number;
  durationMs?: number;
}

export interface ProbeResult {
  probe: ProbeId;
  title: string;
  route: string;
  failureId: FailureId | "smoke";
  outcome: ProbeOutcome;
  evidenceLevel: EvidenceLevel;
  statuses: Record<number, number>;
  counters: ProbeCounters;
  evidence: string;
  /** The line of code the scanner blames for a failing probe. */
  cause?: { file: string; line: number; message: string; source: "static" | "ai" };
}

export interface ExposureBreakdown {
  route: string;
  requestsPerHour: number;
  aiUsdPerRequest: number;
  egressUsdPerRequest: number;
  computeUsdPerRequest: number;
  usdPerHour: number;
  /** Inputs to the formula, so a later run can price the same attack under new limits. */
  promptTokensPerCall?: number;
  outputTokensPerCall?: number;
  aiCallsPerRequest?: number;
  /** Shown beside the number so anyone can redo it by hand. */
  formula: string;
  assumptions: string[];
}

export interface RouteReport {
  path: string;
  stream: boolean;
  probes: ProbeResult[];
  exposure?: ExposureBreakdown;
  /** Static (and AI-reviewed) findings for this route. */
  findings?: ScanFinding[];
  /** Set when the handler is already wrapped with withPreflight(): where its limits are written. */
  guard?: { file: string; line: number; wrapper: string };
}

export interface CheckReport {
  tool: "preflight";
  version: string;
  target: string;
  startedAt: string;
  durationMs: number;
  prices: { asOf: string; verified: boolean; model: string };
  routes: RouteReport[];
  /** Static scan of the project, when it ran. */
  scan?: Pick<ScanResult, "filesScanned" | "skipped" | "unresolved" | "findings" | "durationMs" | "blocksLiveTest"> & {
    routesFound: number;
    ai?: { model: string; added: number; discarded: { findingId: string; reason: string }[]; tokens: { input: number; output: number } };
  };
  /** Problems that stopped part of the run (app did not start, proxy unreachable...). */
  errors: string[];
  summary: { pass: number; fail: number; inconclusive: number; skip: number };
  exitCode: 0 | 1 | 2;
}

export interface FixProposal {
  id: string;
  file: string;
  failureId: Exclude<FailureId, "leaked-key">;
  title: string;
  evidence: string;
  dependsOn?: string;
  diff: string;
}
