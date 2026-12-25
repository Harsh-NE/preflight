// The local model, through Ollama's /api/chat on this machine only. The request is built from
// spec.json exactly as the training rows were, with the response schema as Ollama's `format`.
import { SPEC } from "./slice.ts";

export const DEFAULT_OLLAMA = "http://127.0.0.1:11434";

export class OllamaError extends Error {}

/** Refuses any address that is not this machine: slices are the user's code. */
export function localOllamaUrl(host = process.env.OLLAMA_HOST || DEFAULT_OLLAMA): URL {
  const withScheme = /^https?:\/\//.test(host) ? host : `http://${host}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw new OllamaError(`OLLAMA_HOST "${host}" is not an address`);
  }
  const h = url.hostname.replace(/^\[|\]$/g, "");
  const local = h === "localhost" || h === "::1" || /^127(\.\d{1,3}){3}$/.test(h);
  if (!local) throw new OllamaError(`refusing to send code to ${url.host}: --ai local only talks to Ollama on this machine (127.0.0.1, ::1 or localhost)`);
  if (!url.port) url.port = "11434";
  return url;
}

export interface ChatMessage {
  role: string;
  content: string;
}

/** The exact request body for one slice (exported so tests can compare it byte for byte). */
export function chatBody(model: string, messages: ChatMessage[]) {
  return { model, messages, stream: false, format: SPEC.response_schema, options: SPEC.inference.options, keep_alive: "10m" };
}

/** Per-answer time limit: PREFLIGHT_OLLAMA_TIMEOUT seconds, else 600 s (a laptop CPU needs minutes for a long slice). */
export function defaultTimeoutMs(): number {
  const s = Number(process.env.PREFLIGHT_OLLAMA_TIMEOUT);
  return Number.isFinite(s) && s > 0 ? s * 1000 : 600_000;
}

/** Sends system + user messages, returns the model's raw text. */
export async function ollamaChat(model: string, messages: ChatMessage[], opts: { host?: string; timeoutMs?: number } = {}): Promise<{ content: string; promptTokens?: number; outputTokens?: number; ms: number }> {
  const url = localOllamaUrl(opts.host);
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(new URL("/api/chat", url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(chatBody(model, messages.slice(0, 2))),
      signal: AbortSignal.timeout(opts.timeoutMs ?? defaultTimeoutMs()),
    });
  } catch (e) {
    const code = (e as { cause?: { code?: string } }).cause?.code;
    if (code === "ECONNREFUSED") throw new OllamaError(`Ollama is not running at ${url.host}: start it (open the Ollama app, or run \`ollama serve\`)`);
    if ((e as Error).name === "TimeoutError") throw new OllamaError(`Ollama did not answer within ${Math.round((opts.timeoutMs ?? defaultTimeoutMs()) / 1000)} s (raise it with PREFLIGHT_OLLAMA_TIMEOUT=<seconds>)`);
    throw new OllamaError(`could not reach Ollama at ${url.host}: ${(e as Error).message}`);
  }
  const text = await res.text();
  if (res.status === 404 && /not found/i.test(text)) throw new OllamaError(`model "${model}" is not in Ollama: run \`preflight model pull\` first`);
  if (!res.ok) throw new OllamaError(`Ollama answered ${res.status}: ${text.slice(0, 200)}`);
  const body = JSON.parse(text) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
  return { content: body.message?.content ?? "", promptTokens: body.prompt_eval_count, outputTokens: body.eval_count, ms: Date.now() - started };
}

/** Names of the models Ollama has, or null when it is not running. */
export async function ollamaModels(host?: string): Promise<string[] | null> {
  const url = localOllamaUrl(host);
  try {
    const res = await fetch(new URL("/api/tags", url), { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return null;
    const body = (await res.json()) as { models?: { name: string }[] };
    return (body.models ?? []).map((m) => m.name);
  } catch {
    return null;
  }
}
