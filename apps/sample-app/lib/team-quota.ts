// A homegrown limiter of the kind real teams write: not a known library, so a pattern scanner
// cannot tell what it does. It works against one client, but keys on X-Forwarded-For, which any
// client can forge. Preflight's hybrid scan flags it for review; the live probes settle it.

type Handler = (req: Request) => Promise<Response>;

const windows = new Map<string, { start: number; count: number }>();

export function withTeamQuota(handler: Handler, perMinute = 10): Handler {
  return async (req) => {
    const team = req.headers.get("x-forwarded-for") ?? "anonymous";
    const now = Date.now();
    const w = windows.get(team);
    if (!w || now - w.start > 60_000) {
      windows.set(team, { start: now, count: 1 });
    } else if (++w.count > perMinute) {
      return Response.json({ error: "Team quota reached, try again in a minute." }, { status: 429 });
    }
    return handler(req);
  };
}
