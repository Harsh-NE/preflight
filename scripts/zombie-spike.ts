// Day-one spike (SRD section 12, phase 0): does a disconnected user stop the AI bill?
//
// Local:     pnpm proxy            (terminal 1)
//            pnpm sample           (terminal 2, with apps/sample-app/.env.local from .env.example)
//            pnpm spike            (terminal 3)
// Deployed:  PREFLIGHT_CONTROL_TOKEN=<secret> pnpm spike --app https://your-app.example --control https://your-app.example/api/preflight-control
//
// For each variant it opens a streamed answer, reads 3 chunks, hangs up, then watches the
// mock provider for 3 seconds. Chunks generated after the hang-up are money spent on nobody.
// A fix passes when the upstream stream is closed and nothing is generated after a 1 s grace
// period (the time a real network needs to carry the hang-up to the server).

type Call = { at: number; chunks: number; closedEarly: boolean };
type Metrics = { chunks: number; closedEarly: number; requests: number; uncappedRequests: number; recent: Call[] };

// The reset just before each run empties `recent`, so every call in it belongs to this run.
// (Never compare the laptop's clock with the server's: they differ.)
const chunksSince = (m: Metrics, _start: number) => m.recent.reduce((s, c) => s + c.chunks, 0);
const closedSince = (m: Metrics, _start: number) => m.recent.filter((c) => c.closedEarly).length;

function arg(name: string, fallback: string) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

const APP = arg("app", "http://localhost:3000").replace(/\/$/, "");
const CONTROL = arg("control", "http://127.0.0.1:4100/__preflight").replace(/\/$/, "");
const TOKEN = process.env.PREFLIGHT_CONTROL_TOKEN;
const WATCH_MS = Number(arg("watch-ms", "3000"));
const GRACE_MS = Number(arg("grace-ms", "1000"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function control<T>(action: string, body?: object): Promise<T> {
  const res = await fetch(`${CONTROL}/${action}`, {
    method: body ? "POST" : "GET",
    headers: { "content-type": "application/json", ...(TOKEN ? { "x-preflight-control-token": TOKEN } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!res.ok) throw new Error(`control ${action} -> HTTP ${res.status}${res.status === 403 || res.status === 404 ? " (hosted demo: set PREFLIGHT_CONTROL_TOKEN to the demo's PREFLIGHT_CONTROL_SECRET)" : ""}`);
  return res.json() as Promise<T>;
}

async function run(label: string, guards: string) {
  await control("reset", {});
  await control("mode", { chunkIntervalMs: 25, uncappedTokens: 400 });
  const runStart = Date.now();

  const ac = new AbortController();
  const res = await fetch(`${APP}/api/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-preflight-guards": guards },
    body: JSON.stringify({ messages: [{ role: "user", content: "Write a very long study guide on recursion." }] }),
    signal: ac.signal,
  });
  if (!res.ok || !res.body) throw new Error(`${label}: app answered HTTP ${res.status}`);

  const reader = res.body.getReader();
  let received = 0;
  const t0 = Date.now();
  while (received < 3 && Date.now() - t0 < 15_000) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length) received++;
  }
  const atHangUp = await control<Metrics>("metrics");
  ac.abort();
  // Real networks take a moment to carry the hang-up to the server, so a fix gets a grace
  // period. It passes if the upstream stream was closed and nothing is generated after the grace.
  await sleep(GRACE_MS);
  const afterGrace = await control<Metrics>("metrics");
  await sleep(Math.max(0, WATCH_MS - GRACE_MS));
  const after = await control<Metrics>("metrics");
  const total = chunksSince(after, runStart) - chunksSince(atHangUp, runStart);
  const inGrace = chunksSince(afterGrace, runStart) - chunksSince(atHangUp, runStart);
  const afterGraceCount = total - inGrace;
  const closed = closedSince(after, runStart);
  return {
    label,
    guards: guards || "(none)",
    received,
    total,
    inGrace,
    afterGraceCount,
    closed,
    pass: closed > 0 && afterGraceCount === 0,
  };
}

// Exit codes are set, not forced: process.exit() while a network handle is still closing makes
// Node on Windows print an "Assertion failed ... UV_HANDLE_CLOSING" line.
const results: Awaited<ReturnType<typeof run>>[] = [];
let reachable = true;
try {
  await control("health");
} catch (e) {
  console.error(`Cannot reach the mock provider's control endpoint at ${CONTROL}: ${(e as Error).message}`);
  process.exitCode = 2;
  reachable = false;
}

if (reachable) await main();

async function main() {
results.push(await run("vulnerable route", ""));
results.push(await run("with abort-signal fix", "abort-signal"));

console.log(`\nZOMBIE STREAM SPIKE  app=${APP}  grace=${GRACE_MS} ms  watch=${WATCH_MS} ms after hang-up\n`);
for (const r of results) {
  console.log(
    `${r.pass ? "PASS" : "FAIL"}  ${r.label.padEnd(24)} guards=${r.guards.padEnd(13)} chunks after hang-up=${String(r.total).padStart(3)} (in grace ${r.inGrace}, after grace ${r.afterGraceCount})  upstream closed=${r.closed > 0 ? "yes" : "no"}`,
  );
}

const [vuln, fixed] = results;
console.log("");
if (!vuln.pass && fixed.pass) {
  console.log("RESULT: probe works here. The vulnerable route leaks, the fix stops it.");
  process.exitCode = 0;
} else if (!vuln.pass && !fixed.pass) {
  console.log("RESULT: the fix did not stop generation. This runtime likely does not pass client disconnects to req.signal (platform finding, FR-P9).");
  process.exitCode = 1;
} else {
  console.log("RESULT: the vulnerable route did not leak. Check that the route keeps reading the upstream stream after the client leaves.");
  process.exitCode = 1;
}
}
