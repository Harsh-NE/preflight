// Shared contract between the engine, the CLI and the web runner (SRD section 11).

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

export type ProbeOutcome = "pass" | "fail" | "inconclusive";

export interface ProbeResult {
  probe: string;
  failureId: FailureId | "smoke";
  outcome: ProbeOutcome;
  evidenceLevel: EvidenceLevel;
  statuses: Record<number, number>;
  counters: Partial<ProxyMetrics> & { chunksAfterDisconnect?: number; responseBytes?: number; durationMs?: number };
  exposurePerHourUsd?: number;
  evidence: string;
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
