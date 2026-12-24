// Dated price table. Every exposure figure prints `asOf` and whether the rates were checked
// against the providers' pricing pages. UNVERIFIED rates are placeholders to be confirmed
// (SRD section 12, phase 5) and the report says so next to every dollar figure.

export interface ModelPrice {
  inputPerMTok: number;
  outputPerMTok: number;
  /** Largest output one request can ask for: what an uncapped request is priced at. */
  maxOutputTokens: number;
  source: string;
}

export interface HostingPrice {
  egressPerGb: number;
  computePerGbSecond: number;
  perMillionInvocations: number;
  source: string;
}

export const PRICES = {
  asOf: "2026-12-23",
  verified: false,
  models: {
    "gpt-4o-mini": { inputPerMTok: 0.15, outputPerMTok: 0.6, maxOutputTokens: 16_384, source: "https://openai.com/api/pricing/" },
    "gpt-4o": { inputPerMTok: 2.5, outputPerMTok: 10, maxOutputTokens: 16_384, source: "https://openai.com/api/pricing/" },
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
