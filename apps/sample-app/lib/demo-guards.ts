// HOSTED DEMO ONLY. The Preflight web runner sends `x-preflight-guards: abort-signal,max-tokens,...`
// so many judges can test fixes at once without anyone rewriting files on the server.
// The CLI (`preflight fix`) never uses this: it patches the route's real source code.
// Honoured only when PREFLIGHT_DEMO=1.

export type DemoGuard = "rate-limit" | "input-cap" | "max-tokens" | "retry-cap" | "abort-signal";

export function demoGuards(req: Request): Set<DemoGuard> {
  if (process.env.PREFLIGHT_DEMO !== "1") return new Set();
  const raw = req.headers.get("x-preflight-guards") ?? "";
  return new Set(raw.split(",").map((s) => s.trim()).filter(Boolean) as DemoGuard[]);
}
