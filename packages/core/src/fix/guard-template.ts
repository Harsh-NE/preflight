// The guard file `preflight fix` writes into a project. Hand-written and reviewed, never generated:
// AI plays no part in a fix. It has no imports, so it keeps working if Preflight is removed.

export const GUARD_FILE_TS = `// preflight-guard.ts: written by \`preflight fix\`. It is yours to keep and edit; it needs no package.
//
// withPreflight(handler, limits) runs before a route handler and answers:
//   413 when a request is too large to send to an AI model (checked first; costs nothing),
//   429 when one client goes over maxRpm requests a minute,
//   429 when the route, all clients together, goes over routeRpm requests a minute.
//
// The route-wide budget is the backstop. Clients are told apart by X-Forwarded-For, which a client
// can forge unless your host overwrites it, so a bot rotating fake IPs still hits routeRpm.
// Pass getUserId to count signed-in users instead of IPs.
//
// Counters live in this server's memory: right for one long-running server (a container or a VM).
// On serverless hosts each instance counts on its own; use a shared store such as Redis there.

export interface PreflightLimits {
  /** Requests a minute one client may make. */
  maxRpm: number;
  /** Requests a minute the whole route may serve, all clients together. */
  routeRpm: number;
  /** Longest newest message (or, without a messages array, longest text field), in characters. */
  maxInputChars: number;
  /** Largest whole request body, in characters: bounds the earlier history. Default: 32 x maxInputChars. */
  maxBodyChars?: number;
  /** Return the signed-in user's id to count per user instead of per IP. */
  getUserId?: (req: Request) => string | null | undefined | Promise<string | null | undefined>;
}

type Window = { start: number; count: number };
const MINUTE = 60_000;

/** Counts one request against a window; returns seconds to wait, or 0 if allowed. */
function take(w: Window, limit: number, now: number): number {
  if (now - w.start >= MINUTE) {
    w.start = now;
    w.count = 0;
  }
  if (w.count >= limit) return Math.max(1, Math.ceil((w.start + MINUTE - now) / 1000));
  w.count++;
  return 0;
}

function clientIp(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || req.headers.get("x-real-ip") || "unknown";
}

function longestText(value: unknown, depth = 0): number {
  if (typeof value === "string") return value.length;
  if (depth > 4 || value === null || typeof value !== "object") return 0;
  let longest = 0;
  for (const v of Object.values(value as Record<string, unknown>)) longest = Math.max(longest, longestText(v, depth + 1));
  return longest;
}

/** Why the request is too large for an AI call, or null when it is fine. */
async function inputProblem(req: Request, maxInputChars: number, maxBodyChars: number): Promise<string | null> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > maxBodyChars * 4) return \`Request too large (limit \${maxBodyChars.toLocaleString("en-US")} characters).\`;
  let text: string;
  try {
    text = await req.clone().text();
  } catch {
    return null;
  }
  if (text.length > maxBodyChars) return \`Request too large (limit \${maxBodyChars.toLocaleString("en-US")} characters).\`;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return text.length > maxInputChars ? \`Message too long (limit \${maxInputChars.toLocaleString("en-US")} characters).\` : null;
  }
  const messages = (body as { messages?: unknown })?.messages;
  // Chats: only the newest message must be short; the history (an earlier pasted document,
  // say) is bounded by the body limit above. Single-turn bodies ({ prompt }, { question }):
  // every text field must be short.
  const newest = Array.isArray(messages) && messages.length ? longestText(messages[messages.length - 1]) : longestText(body);
  return newest > maxInputChars ? \`Message too long (limit \${maxInputChars.toLocaleString("en-US")} characters).\` : null;
}

export function withPreflight<R extends Request, A extends unknown[]>(
  handler: (req: R, ...rest: A) => Response | Promise<Response>,
  limits: PreflightLimits,
): (req: R, ...rest: A) => Promise<Response> {
  const clients = new Map<string, Window>();
  const route: Window = { start: 0, count: 0 };
  const maxBodyChars = limits.maxBodyChars ?? limits.maxInputChars * 32;

  return async (req, ...rest) => {
    const tooBig = await inputProblem(req, limits.maxInputChars, maxBodyChars);
    if (tooBig) return Response.json({ error: tooBig }, { status: 413 });

    const now = Date.now();
    const user = limits.getUserId ? await limits.getUserId(req) : null;
    const key = user ? \`user:\${user}\` : \`ip:\${clientIp(req)}\`;
    if (clients.size > 10_000) for (const [k, w] of clients) if (now - w.start >= MINUTE) clients.delete(k);
    let w = clients.get(key);
    if (!w) clients.set(key, (w = { start: now, count: 0 }));

    const wait = take(w, limits.maxRpm, now);
    if (wait) return Response.json({ error: "Too many requests. Try again in a minute." }, { status: 429, headers: { "retry-after": String(wait) } });
    const routeWait = take(route, limits.routeRpm, now);
    if (routeWait) {
      w.count--; // the route refused it, so it should not count against this client
      return Response.json({ error: "This feature is busy. Try again in a minute." }, { status: 429, headers: { "retry-after": String(routeWait) } });
    }
    return handler(req, ...rest);
  };
}
`;
