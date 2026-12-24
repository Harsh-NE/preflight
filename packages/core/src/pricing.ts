// Dated price table. Every exposure figure prints `asOf` and whether the rates were checked
// against the providers' pricing pages. UNVERIFIED rates are placeholders to be confirmed
// (SRD section 12, phase 5) and the report says so next to every dollar figure.

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Largest output one request can ask for: what an uncapped request is priced at. */
  maxOutputTokens: number;
  /** Reasoning models count reasoning tokens against the output cap and take max_completion_tokens. */
  reasoning: boolean;
  /** Checked against the provider's own page on PRICES.asOf. */
  verified: boolean;
  /** Shown next to figures priced with this model. */
  note?: string;
  source: string;
}

export interface HostingPrice {
  egressPerGb: number;
  computePerGbSecond: number;
  perMillionInvocations: number;
  source: string;
}

export const PRICES = {
  asOf: "2026-12-24",
  /** Kept for older reports; each model now says whether it was verified. */
  verified: true,
  models: {
    // OpenAI model page, checked 2026-12-24: $0.10 in / $0.50 out per 1M tokens, 1,050,000 context,
    // 128,000 max output, reasoning (default effort: medium). Prompts over 272K input tokens cost
    // 2x input and 1.5x output for the whole request (not modelled: Preflight's probes stay far below).
    "gpt-6-luna": { inputPerMTok: 0.1, outputPerMTok: 0.5, maxOutputTokens: 128_000, reasoning: true, verified: true, source: "https://developers.openai.com/docs/models/gpt-6-luna" },
    "gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6, maxOutputTokens: 16_384, reasoning: false, verified: false, note: "retires from OpenAI's API on 2027-01-14 (replacement: gpt-6-luna)", source: "https://developers.openai.com/api/docs/deprecations" },
    "gpt-4o": { inputPerMTok: 2.5, outputPerMTok: 10, maxOutputTokens: 16_384, reasoning: false, verified: false, note: "retires from OpenAI's API on 2027-01-14 (replacement: gpt-6-luna)", source: "https://developers.openai.com/api/docs/deprecations" },
  } as Record<string, ModelPrice>,
  hosting: {
    vercel: { egressPerGb: 0.15, computePerGbSecond: 0.00005, perMillionInvocations: 0.6, source: "https://vercel.com/pricing" },
    netlify: { egressPerGb: 0.55, computePerGbSecond: 0.00005, perMillionInvocations: 0, source: "https://www.netlify.com/pricing/" },
    flat: { egressPerGb: 0, computePerGbSecond: 0, perMillionInvocations: 0, source: "flat-rate host" },
  } as Record<string, HostingPrice>,
};

/** `check` refuses unknown models up front; this throws rather than price one model as another. */
export function modelPrice(model: string): ModelPrice {
  const m = PRICES.models[model];
  if (!m) throw new Error(`no price for model "${model}" (known: ${Object.keys(PRICES.models).join(", ")})`);
  return m;
}

export function hostingPrice(host: string): HostingPrice {
  return PRICES.hosting[host] ?? PRICES.hosting.vercel;
}

export function usd(n: number): string {
  if (n >= 100) return `$${Math.round(n).toLocaleString("en-US")}`;
  if (n >= 1) return `$${n.toFixed(2)}`;
  if (n >= 0.01) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(5)}`;
}
