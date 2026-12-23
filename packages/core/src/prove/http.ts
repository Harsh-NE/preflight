import type { RouteConfig } from "../config.ts";

export interface TimedResponse {
  status: number;
  bytes: number;
  durationMs: number;
  /** Number of separate body reads: more than 1 suggests a streamed answer. */
  reads: number;
  contentType: string;
  error?: string;
}

type Msg = { role: "user" | "assistant" | "system"; content: string };

export function buildBody(route: RouteConfig, input: string, messages?: Msg[]): string {
  const msgs = messages ?? [{ role: "user" as const, content: input }];
  // A route that takes plain text gets the whole conversation as one text.
  const text = messages && !input ? messages.map((m) => m.content).join("\n") : input;
  if (!route.body) return JSON.stringify({ messages: msgs, prompt: text });
  return route.body
    .replace(/"\{\{messages\}\}"|\{\{messages\}\}/g, JSON.stringify(msgs))
    .replace(/\{\{input\}\}/g, JSON.stringify(text).slice(1, -1));
}

/** Sends one request and reads the whole body, measuring size and time. Never throws. */
export async function send(
  baseUrl: string,
  route: RouteConfig,
  body: string,
  extraHeaders: Record<string, string> = {},
  timeoutMs = 60_000,
): Promise<TimedResponse> {
  const t0 = performance.now();
  try {
    const res = await fetch(baseUrl + route.path, {
      method: route.method,
      headers: { "content-type": "application/json", ...route.headers, ...extraHeaders },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let bytes = 0;
    let reads = 0;
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.length) {
          bytes += value.length;
          reads++;
        }
      }
    }
    return { status: res.status, bytes, durationMs: performance.now() - t0, reads, contentType: res.headers.get("content-type") ?? "" };
  } catch (e) {
    return { status: 0, bytes: 0, durationMs: performance.now() - t0, reads: 0, contentType: "", error: (e as Error).name === "TimeoutError" ? "timed out" : (e as Error).message };
  }
}

/** Runs tasks with at most `limit` in flight. */
export async function pool<T>(count: number, limit: number, task: (i: number) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(count);
  let next = 0;
  const worker = async () => {
    while (next < count) {
      const i = next++;
      out[i] = await task(i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, count) }, worker));
  return out;
}

export function tally(rs: TimedResponse[]): Record<number, number> {
  const t: Record<number, number> = {};
  for (const r of rs) t[r.status] = (t[r.status] ?? 0) + 1;
  return t;
}

export const ok = (s: number) => s >= 200 && s < 300;
export const authBlocked = (s: number) => s === 401 || s === 403;
