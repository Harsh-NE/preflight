import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ProxyMetrics, ProxyMode, UpstreamCall } from "../types.ts";
import { countPromptTokens } from "./tokens.ts";

/**
 * Metering mock provider. Speaks OpenAI's /v1/chat/completions (JSON and SSE),
 * counts what a real provider would bill, and never calls a real API.
 *
 * Control endpoints (used by Preflight's probes, never by the app):
 *   POST /__preflight/reset    zero the counters and restore the default mode
 *   GET  /__preflight/metrics  current counters
 *   POST /__preflight/mode     { force429?, uncappedTokens?, chunkIntervalMs? }
 *   GET  /__preflight/health   liveness
 */

const DEFAULT_MODE: ProxyMode = { force429: false, uncappedTokens: 400, chunkIntervalMs: 25 };
const RECENT_LIMIT = 50;

function emptyMetrics(): ProxyMetrics {
  return {
    requests: 0,
    promptTokens: 0,
    completionTokens: 0,
    chunks: 0,
    rateLimited: 0,
    closedEarly: 0,
    uncappedRequests: 0,
    maxOutputRequested: null,
    recent: [],
  };
}

const WORDS = "the quick answer keeps going because nobody capped the output tokens on this route".split(" ");

function readJson(req: http.IncomingMessage, limitBytes = 20 * 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      try {
        resolve(text ? JSON.parse(text) : {});
      } catch {
        resolve({});
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

export interface MockProxy {
  /** e.g. http://127.0.0.1:4100 */
  baseUrl: string;
  /** e.g. http://127.0.0.1:4100/v1 — what OPENAI_BASE_URL should be. */
  openAiBaseUrl: string;
  port: number;
  metrics(): ProxyMetrics;
  reset(): void;
  setMode(mode: Partial<ProxyMode>): ProxyMode;
  close(): Promise<void>;
}

export async function startMockProxy(opts: { port?: number; host?: string } = {}): Promise<MockProxy> {
  let metrics = emptyMetrics();
  let mode: ProxyMode = { ...DEFAULT_MODE };

  const record = (call: UpstreamCall) => {
    metrics.recent.push(call);
    if (metrics.recent.length > RECENT_LIMIT) metrics.recent.shift();
  };

  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? "/").split("?")[0];

    try {
      // ---- control plane ----
      if (url === "/__preflight/health") return sendJson(res, 200, { ok: true });
      if (url === "/__preflight/metrics" && req.method === "GET") return sendJson(res, 200, metrics);
      if (url === "/__preflight/reset" && req.method === "POST") {
        metrics = emptyMetrics();
        mode = { ...DEFAULT_MODE };
        return sendJson(res, 200, { ok: true, mode });
      }
      if (url === "/__preflight/mode" && req.method === "POST") {
        const body = await readJson(req);
        mode = { ...mode, ...pickMode(body) };
        return sendJson(res, 200, mode);
      }

      // ---- OpenAI-compatible chat completions ----
      if (url.endsWith("/chat/completions") && req.method === "POST") {
        const body = await readJson(req);
        const promptTokens = countPromptTokens(body.messages);
        const capRaw = body.max_completion_tokens ?? body.max_tokens;
        const cap = typeof capRaw === "number" && capRaw > 0 ? Math.floor(capRaw) : null;
        const stream = body.stream === true;

        metrics.requests++;
        metrics.promptTokens += promptTokens;
        if (cap === null) metrics.uncappedRequests++;
        else metrics.maxOutputRequested = Math.max(metrics.maxOutputRequested ?? 0, cap);

        const call: UpstreamCall = {
          at: Date.now(),
          endpoint: "chat.completions",
          stream,
          promptTokens,
          maxOutputRequested: cap,
          status: 200,
          chunks: 0,
          completionTokens: 0,
          closedEarly: false,
        };

        if (mode.force429) {
          metrics.rateLimited++;
          call.status = 429;
          record(call);
          return sendJson(
            res,
            429,
            { error: { message: "Preflight mock: rate limited", type: "rate_limit_error", code: "rate_limit_exceeded" } },
            { "retry-after": "0", "retry-after-ms": "0", "x-ratelimit-remaining-requests": "0" },
          );
        }

        // One token per chunk. No cap = the mock's stand-in for "the model's maximum output".
        // A real model stops when its answer is done; the cap is only a ceiling. uncappedTokens is the
        // stand-in for that natural length (pricing still uses the model's maximum for uncapped calls).
        const tokensToEmit = Math.min(cap ?? Infinity, mode.uncappedTokens);
        const model = typeof body.model === "string" ? body.model : "mock-model";
        const id = `chatcmpl-preflight-${Date.now().toString(36)}`;

        if (!stream) {
          metrics.completionTokens += tokensToEmit;
          call.completionTokens = tokensToEmit;
          record(call);
          const text = Array.from({ length: Math.min(tokensToEmit, 60) }, (_, i) => WORDS[i % WORDS.length]).join(" ");
          return sendJson(res, 200, {
            id,
            object: "chat.completion",
            created: Math.floor(Date.now() / 1000),
            model,
            choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: cap ? "length" : "stop" }],
            usage: { prompt_tokens: promptTokens, completion_tokens: tokensToEmit, total_tokens: promptTokens + tokensToEmit },
          });
        }

        // Streaming: emit chunks on a timer until done or until the app hangs up.
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        record(call);
        const includeUsage = body.stream_options?.include_usage === true;
        const write = (obj: unknown) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
        write({ id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });

        let sent = 0;
        let finished = false;
        const timer = setInterval(() => {
          if (finished) return;
          if (sent >= tokensToEmit) {
            finished = true;
            clearInterval(timer);
            write({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: {}, finish_reason: cap ? "length" : "stop" }] });
            if (includeUsage) write({ id, object: "chat.completion.chunk", model, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: sent, total_tokens: promptTokens + sent } });
            res.write("data: [DONE]\n\n");
            res.end();
            return;
          }
          sent++;
          call.chunks = sent;
          call.completionTokens = sent;
          metrics.chunks++;
          metrics.completionTokens++;
          write({ id, object: "chat.completion.chunk", model, choices: [{ index: 0, delta: { content: `${WORDS[sent % WORDS.length]} ` }, finish_reason: null }] });
        }, mode.chunkIntervalMs);

        res.on("close", () => {
          if (!finished) {
            finished = true;
            clearInterval(timer);
            call.closedEarly = true;
            metrics.closedEarly++;
          }
        });
        return;
      }

      sendJson(res, 404, { error: { message: `Preflight mock does not handle ${req.method} ${url}`, type: "not_found" } });
    } catch (err) {
      sendJson(res, 400, { error: { message: String(err), type: "bad_request" } });
    }
  });

  const host = opts.host ?? "127.0.0.1";
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, host, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  const shownHost = host === "0.0.0.0" ? "127.0.0.1" : host;

  return {
    baseUrl: `http://${shownHost}:${port}`,
    openAiBaseUrl: `http://${shownHost}:${port}/v1`,
    port,
    metrics: () => structuredClone(metrics),
    reset: () => {
      metrics = emptyMetrics();
      mode = { ...DEFAULT_MODE };
    },
    setMode: (m) => (mode = { ...mode, ...pickMode(m) }),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function pickMode(body: any): Partial<ProxyMode> {
  const out: Partial<ProxyMode> = {};
  if (typeof body?.force429 === "boolean") out.force429 = body.force429;
  if (Number.isFinite(body?.uncappedTokens) && body.uncappedTokens > 0) out.uncappedTokens = Math.min(Math.floor(body.uncappedTokens), 100_000);
  if (Number.isFinite(body?.chunkIntervalMs) && body.chunkIntervalMs >= 0) out.chunkIntervalMs = Math.min(Math.floor(body.chunkIntervalMs), 5_000);
  return out;
}
