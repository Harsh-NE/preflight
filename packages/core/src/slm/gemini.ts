// The same review contract (preflight-slm/1: system prompt, slice, claims schema) answered by
// Gemini over its API instead of the local model, for hosts that cannot run Ollama (the website).
// What comes back goes through the same checker, so the model is swappable and the rules are not.
// Keys and long secrets in the slice are masked before it leaves the machine.
import { mask } from "../discover/ai-triage.ts";
import type { ChatMessage } from "./ollama.ts";
import { SPEC } from "./slice.ts";

export class GeminiError extends Error {}

export interface GeminiChatOptions {
  apiKey: string;
  timeoutMs?: number;
  /** Retries on 429/5xx (default 2), waiting retryBaseMs * 2^n. */
  retries?: number;
  retryBaseMs?: number;
  fetch?: typeof fetch;
}

/** A slice with secrets masked in its code lines only (file headers and paid-call lines keep their paths). */
export function maskSlice(user: string): string {
  return user
    .split("\n")
    .map((l) => {
      const m = /^(\d+\| )(.*)$/.exec(l);
      return m ? m[1] + mask(m[2]) : l;
    })
    .join("\n");
}

/** The messages as they are sent: secrets masked in the slice. The checker must see exactly this text. */
export function maskedMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.slice(0, 2).map((m, i) => ({ role: m.role, content: i === 1 ? maskSlice(m.content) : m.content }));
}

export function geminiBody(messages: ChatMessage[]) {
  const [system, user] = maskedMessages(messages);
  return {
    systemInstruction: { parts: [{ text: system.content }] },
    contents: [{ role: "user", parts: [{ text: user.content }] }],
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: SPEC.response_schema, temperature: 0, maxOutputTokens: 2048 },
  };
}

/** Same shape as ollamaChat, so localReview can use either. */
export async function geminiChat(model: string, messages: ChatMessage[], opts: GeminiChatOptions): Promise<{ content: string; promptTokens?: number; outputTokens?: number; ms: number }> {
  if (!opts.apiKey) throw new GeminiError("GEMINI_API_KEY is not set");
  const doFetch = opts.fetch ?? fetch;
  const started = Date.now();
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const body = JSON.stringify(geminiBody(messages));
  let res: Response | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      res = await doFetch(url, { method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey }, body, signal: AbortSignal.timeout(opts.timeoutMs ?? 60_000) });
    } catch (e) {
      res = null;
      if (attempt >= (opts.retries ?? 2)) throw new GeminiError((e as Error).name === "TimeoutError" ? "Gemini did not answer in time" : `could not reach Gemini: ${(e as Error).message}`);
    }
    if (res && ![429, 500, 502, 503, 504].includes(res.status)) break;
    if (attempt >= (opts.retries ?? 2)) break;
    await new Promise((r) => setTimeout(r, (opts.retryBaseMs ?? 1500) * 2 ** attempt));
  }
  const text = await res!.text();
  if (!res!.ok) {
    let reason = `HTTP ${res!.status}`;
    try {
      const j = JSON.parse(text) as { error?: { message?: string } };
      if (j.error?.message) reason += `: ${j.error.message.split(". ")[0]}`;
    } catch {}
    throw new GeminiError(`Gemini answered ${reason}`);
  }
  const j = JSON.parse(text) as { candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
  const content = (j.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? "").join("");
  return { content, promptTokens: j.usageMetadata?.promptTokenCount, outputTokens: j.usageMetadata?.candidatesTokenCount, ms: Date.now() - started };
}
