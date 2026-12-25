// The hosted front door, port 3000 in the container:
//   /run                  the page
//   /api/run/stream       SSE: queue position, live log, the before and after reports
//   /api/scan-repo        SSE: scan-only report for a public GitHub repo (child process, capped)
//   /fixes.json           what `preflight fix` wrote at build time
//   everything else       passed through to StudyBuddy (Next.js) on NEXT_URL, streams and hang-ups included
// Plain Node with built-in type stripping; the only code it imports is Preflight's own engine.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Queue, type Job } from "./queue.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 3000);
const NEXT_URL = new URL(process.env.NEXT_URL ?? "http://127.0.0.1:3001");
const SOURCE = path.resolve(process.env.SOURCE_DIR ?? path.resolve(here, "../sample-app"));
const DIST = path.resolve(process.env.RUNNER_DIST ?? path.resolve(here, "dist"));
const CORE = process.env.PREFLIGHT_CORE ?? path.resolve(here, "../../packages/core/src/index.ts");
const CORE_DIR = path.dirname(CORE);
// Scanning any repo loads TypeScript's compiler (~230 MB) in a child process: too much next to the
// app and the runner on a 512 MB host. Off unless REPO_SCAN=1 (e.g. on a 2 GB plan), and even then
// refused when the container lacks the headroom. The page shows precomputed example scans instead.
const REPO_SCAN = process.env.REPO_SCAN === "1" || process.env.SCAN_ONLY === "1";
// SCAN_ONLY=1: a second deployment that only scans repos (no StudyBuddy beside it, so a 512 MB plan has room).
const SCAN_ONLY = process.env.SCAN_ONLY === "1";
const DEMO_URL = process.env.DEMO_URL ?? "";
// on the demo deployment: where the scan-only deployment answers, so the page can send visitors there
const SCAN_URL = process.env.SCAN_URL ?? "";
const SCAN_HEADROOM_MB = Number(process.env.SCAN_HEADROOM_MB ?? 280); // a scan peaked at ~240 MB on a real repo
// AI review of scanned repos goes to Gemini with the server's key: capped per day so nobody can run up its bill.
const SCAN_AI_DAILY = Number(process.env.SCAN_AI_DAILY ?? 100);
let aiDay = "";
let aiUsed = 0;
/** Network settings a child may need (a proxy, its CA), and nothing else from this process's environment. */
const netEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v && /^(https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|GIT_SSL_CAINFO)$/i.test(k))) as Record<string, string>;
function takeAiBudget(): boolean {
  const day = new Date().toISOString().slice(0, 10);
  if (day !== aiDay) [aiDay, aiUsed] = [day, 0];
  if (!process.env.GEMINI_API_KEY || aiUsed >= SCAN_AI_DAILY) return false;
  aiUsed++;
  return true;
}
const examples = fs.existsSync(path.join(here, "evidence", "scans"))
  ? fs.readdirSync(path.join(here, "evidence", "scans")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(here, "evidence", "scans", f), "utf8")))
  : [];
const RUN_TIMEOUT_MS = 480_000; // "all 3 routes" takes about 4 minutes
const FIXED_WINDOW_MS = 65_000; // the fixed routes' rate-limit window (60 s) plus a margin

// The mock AI provider runs inside this process (one copy of the tokenizer tables, not two):
// StudyBuddy reaches it on 127.0.0.1:4100 like any OpenAI-compatible endpoint.
if (process.env.START_MOCK === "1") {
  const { startMockProxy } = await import(path.join(CORE_DIR, "proxy", "mock-proxy.ts"));
  await startMockProxy({ port: Number(process.env.PREFLIGHT_PROXY_PORT ?? 4100), host: "127.0.0.1" });
  console.log("mock AI provider on 127.0.0.1:4100 (in this process)");
}

// Only what a run needs: not the scanner (StudyBuddy was scanned at build time, see dist/scan.json).
const { runCheck } = await import(path.join(CORE_DIR, "check.ts"));
const { afterExposure } = await import(path.join(CORE_DIR, "report", "fix.ts"));
const presetScan = JSON.parse(fs.readFileSync(path.join(DIST, "scan.json"), "utf8"));
const page = fs.readFileSync(path.join(here, "public", "run.html"), "utf8");
const fixesJson = fs.existsSync(path.join(DIST, "fixes.json")) ? fs.readFileSync(path.join(DIST, "fixes.json"), "utf8") : '{"changes":[],"diffs":[]}';

// The runner's own endpoints are protected by the same guard `preflight fix` writes into apps.
const guardPath = path.join(DIST, "preflight-guard.ts");
const { withPreflight } = fs.existsSync(guardPath) ? await import(guardPath) : { withPreflight: (h: (r: Request) => Promise<Response>) => h };
const runGate = withPreflight(async () => new Response("ok"), { maxRpm: 6, routeRpm: 40, maxInputChars: 4000 });
const scanGate = withPreflight(async () => new Response("ok"), { maxRpm: 6, routeRpm: 30, maxInputChars: 4000 });

const ROUTES: Record<string, string[]> = { quick: ["/api/chat"], all: ["/api/chat", "/api/summarize", "/api/explain"] };
const fixedOf = (p: string) => p.replace(/^\/api\//, "/api/fixed/");
let lastFixedRun = 0;

const queue = new Queue(RUN_TIMEOUT_MS);

async function attack(job: Job, mode: string) {
  const routes = ROUTES[mode] ?? ROUTES.quick;
  const log = (msg: string) => job.emit("log", { msg });
  const check = (paths: string[]) =>
    runCheck({ project: SOURCE, url: NEXT_URL.origin, onlyRoutes: paths, presetScan, log: (m: string) => log(m.replace(/^using the mock AI provider.*$/, "mock AI provider ready (upstream spend: $0.00)")) });

  job.emit("phase", { name: "before", routes });
  const before = await check(routes);
  job.emit("report", { which: "before", report: slim(before) });
  if (job.aborted) return;

  // The fixed routes really rate-limit: wait until the last visitor's bots have left the window.
  const wait = lastFixedRun + FIXED_WINDOW_MS - Date.now();
  if (wait > 0) {
    job.emit("phase", { name: "cooldown", seconds: Math.ceil(wait / 1000) });
    log(`the fixed route's rate limit is still counting the previous run's bots: waiting ${Math.ceil(wait / 1000)} s (that limit is working)`);
    await new Promise((r) => setTimeout(r, wait));
    if (job.aborted) return;
  }
  lastFixedRun = Date.now();
  job.emit("phase", { name: "after", routes: routes.map(fixedOf) });
  const after = await check(routes.map(fixedOf));
  job.emit("report", { which: "after", report: slim(after) });
  job.emit("done", summarize(before, after));
}

/** What the page needs, not the whole report (findings and counters trimmed). */
function slim(r: any) {
  return {
    durationMs: r.durationMs,
    summary: r.summary,
    errors: r.errors,
    prices: r.prices,
    routes: r.routes.map((x: any) => ({
      path: x.path,
      stream: x.stream,
      exposure: x.exposure ? { usdPerHour: x.exposure.usdPerHour, formula: x.exposure.formula, assumptions: x.exposure.assumptions } : null,
      probes: x.probes.map((p: any) => ({ probe: p.probe, title: p.title, outcome: p.outcome, evidence: p.evidence, cause: p.cause ? `${p.cause.file}:${p.cause.line}  ${p.cause.message}` : null })),
    })),
  };
}

function summarize(before: any, after: any) {
  const fixes = JSON.parse(fixesJson);
  const limits = { routeRpm: fixes.limits?.routeRpm ?? 40, maxRpm: fixes.limits?.maxRpm ?? 20 };
  let beforeUsd = 0;
  let afterUsd = 0;
  let ceilingUsd = 0;
  for (const r of before.routes) {
    if (!r.exposure) continue;
    beforeUsd += r.exposure.usdPerHour;
    const fixedPath = fixedOf(r.path);
    const x = afterExposure(r.exposure, after, fixedPath, limits.routeRpm, limits.maxRpm);
    afterUsd += x.atOnePerSecond;
    ceilingUsd += x.ceiling;
  }
  return {
    failBefore: before.summary.fail,
    failAfter: after.summary.fail,
    passAfter: after.summary.pass,
    untestedAfter: after.summary.inconclusive + (after.errors?.length ? 1 : 0),
    beforeUsd,
    afterUsd,
    ceilingUsd,
    limits,
    prices: before.prices,
  };
}

// ---------------- HTTP ----------------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  try {
    if (url.pathname === "/run" || url.pathname === "/run/") return send(res, 200, page, "text/html; charset=utf-8");
    if (SCAN_ONLY && url.pathname === "/api/health") return send(res, 200, '{"ok":true,"mode":"scan-only"}', "application/json");
    if (SCAN_ONLY && url.pathname === "/") {
      res.writeHead(302, { location: "/run" });
      return void res.end();
    }
    if (SCAN_ONLY && url.pathname === "/api/run/stream") return send(res, 404, JSON.stringify({ error: "attacks run on the main demo" }), "application/json");
    if (url.pathname === "/fixes.json") return send(res, 200, fixesJson, "application/json");
    if (url.pathname === "/api/run/stream") return await runStream(req, res, url);
    if (url.pathname === "/api/scan-repo") return await scanRepo(req, res, url);
    if (url.pathname === "/api/run/status") return send(res, 200, JSON.stringify({ queued: queue.length, running: queue.busy, repoScan: REPO_SCAN, scanOnly: SCAN_ONLY, demoUrl: DEMO_URL, scanUrl: SCAN_URL, scanAi: Boolean(process.env.GEMINI_API_KEY) && aiUsed < SCAN_AI_DAILY }), "application/json");
    if (url.pathname === "/api/scan-examples") return send(res, 200, JSON.stringify(examples), "application/json");
    return pass(req, res);
  } catch (e) {
    if (!res.headersSent) send(res, 500, JSON.stringify({ error: (e as Error).message }), "application/json");
    else res.end();
  }
});
server.listen(PORT, "0.0.0.0", () => console.log(`web runner on :${PORT}, StudyBuddy at ${NEXT_URL.origin}`));

function send(res: http.ServerResponse, status: number, body: string, type: string) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(body);
}

/** Runs the request through withPreflight; answers for it when the guard says no. */
async function gate(g: (r: Request) => Promise<Response>, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v);
  const r = await g(new Request(`http://runner${req.url}`, { method: "GET", headers }));
  if (r.status === 200) return true;
  res.writeHead(r.status, { "content-type": "application/json", "retry-after": r.headers.get("retry-after") ?? "60" });
  res.end(await r.text());
  return false;
}

function sse(res: http.ServerResponse) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  res.flushHeaders();
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  res.on("close", () => clearInterval(ping));
  return (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
}

async function runStream(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (!(await gate(runGate, req, res))) return;
  const emit = sse(res);
  const mode = url.searchParams.get("mode") === "all" ? "all" : "quick";
  const job = queue.add((j) => attack(j, mode), emit, () => res.end());
  // a closed tab (or a phone that locked) leaves the queue, or stops receiving its run
  res.on("close", () => queue.cancel(job));
}

// ---------------- repo scan (scan-only, in a capped child process) ----------------

async function scanRepo(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  if (!(await gate(scanGate, req, res))) return;
  const emit = sse(res);
  const repoUrl = (url.searchParams.get("url") ?? "").trim().replace(/\.git$/, "").replace(/\/$/, "");
  const m = repoUrl.match(/^https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)$/);
  if (!REPO_SCAN) return done(emit, res, "error", { message: "The live repo scan is switched off on this small server. Run `preflight scan <dir>` on your machine, or see the example scans below." });
  if (!m) return done(emit, res, "error", { message: "Paste a public GitHub repository URL, like https://github.com/owner/repo" });
  // scans wait their turn behind attack runs, so the scan's process never shares memory with one
  const job = queue.add((j) => scanJob(j, m[1], m[2]), emit, () => res.end());
  res.on("close", () => queue.cancel(job));
}

async function scanJob(job: Job, owner: string, repo: string) {
  const emit = job.emit;
  const free = headroomMb();
  if (free !== null && free < SCAN_HEADROOM_MB) return void emit("error", { message: `The server is short on memory right now (${free} MB free, a scan needs about ${SCAN_HEADROOM_MB}). Try again in a minute, or run \`preflight scan\` locally.` });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-repo-"));
  try {
    emit("log", { msg: `checking ${owner}/${repo} on GitHub` });
    const meta = await fetch(`https://api.github.com/repos/${owner}/${repo}`, { headers: { accept: "application/vnd.github+json", "user-agent": "preflight-runner" }, signal: AbortSignal.timeout(6000) }).catch(() => null);
    if (meta?.status === 404) return void emit("error", { message: "Repository not found (or it is private). Only public repositories can be scanned." });
    const info = meta?.ok ? ((await meta.json()) as { size?: number }) : null;
    if (info?.size && info.size > 60_000) return void emit("error", { message: `That repository is ${Math.round(info.size / 1000)} MB; the hosted scan takes up to 60 MB. Run \`preflight scan\` locally instead.` });
    if (job.aborted) return;
    emit("log", { msg: "cloning (latest commit only)" });
    // core.symlinks=false: a link in the repo becomes a small text file, so it cannot point the scanner at this server's files
    await run("git", ["-c", "core.symlinks=false", "-c", "protocol.file.allow=never", "clone", "--depth", "1", "--single-branch", "--no-tags", `https://github.com/${owner}/${repo}.git`, dir], 25_000, { ...netEnv(), PATH: process.env.PATH ?? "", HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: "0", GIT_LFS_SKIP_SMUDGE: "1", GIT_CONFIG_NOSYSTEM: "1" }, true);
    if (job.aborted) return;
    const useAi = takeAiBudget();
    emit("log", { msg: useAi ? "reading the code (nothing is installed or run); route slices go to Gemini for review, then through Preflight's checker" : "reading the code (nothing is installed or run)" });
    // the worker gets only what it needs: never the control secret, and the AI key only when the budget allows
    const childEnv = { ...netEnv(), PATH: process.env.PATH ?? "", HOME: os.tmpdir(), PREFLIGHT_CORE: CORE, SCAN_AI: useAi ? "gemini" : "", GEMINI_API_KEY: useAi ? process.env.GEMINI_API_KEY ?? "" : "", PREFLIGHT_AI_MODEL: process.env.PREFLIGHT_AI_MODEL ?? "" };
    const out = await run(process.execPath, ["--max-old-space-size=224", "--experimental-strip-types", "--no-warnings", path.join(here, "scan-worker.ts"), dir], useAi ? 150_000 : 40_000, childEnv, true);
    emit("result", { repo: `${owner}/${repo}`, ...JSON.parse(out) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Free memory under the container's limit (cgroup v2 or v1), or null outside a container. */
function headroomMb(): number | null {
  const read = (f: string) => {
    try {
      return fs.readFileSync(f, "utf8").trim();
    } catch {
      return null;
    }
  };
  const max = read("/sys/fs/cgroup/memory.max") ?? read("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  const cur = read("/sys/fs/cgroup/memory.current") ?? read("/sys/fs/cgroup/memory/memory.usage_in_bytes");
  if (!max || !cur || max === "max" || Number(max) > 2 ** 50) return null;
  return Math.round((Number(max) - Number(cur)) / 1048576);
}

function done(emit: (e: string, d: unknown) => void, res: http.ServerResponse, event: string, data: unknown) {
  emit(event, data);
  res.end();
}

function run(cmd: string, args: string[], timeoutMs: number, env: Record<string, string> = {}, onlyEnv = false): Promise<string> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { env: onlyEnv ? env : { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d).length > 4_000_000 && p.kill("SIGKILL"));
    p.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    const t = setTimeout(() => {
      p.kill("SIGKILL");
      reject(new Error(cmd === "git" ? "Cloning took too long; the repository may be too big for the hosted scan." : "The scan took too long and was stopped."));
    }, timeoutMs);
    p.on("close", (code) => {
      clearTimeout(t);
      if (code === 0) resolve(out);
      else reject(new Error(cmd === "git" ? "Could not clone that repository (is it public?)." : `The scan failed: ${err.split("\n").filter(Boolean).slice(-1)[0] ?? `exit ${code}`}`));
    });
  });
}

// ---------------- everything else: StudyBuddy ----------------

function pass(req: http.IncomingMessage, res: http.ServerResponse) {
  const up = http.request(
    { host: NEXT_URL.hostname, port: NEXT_URL.port, method: req.method, path: req.url, headers: req.headers },
    (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      res.flushHeaders();
      r.pipe(res);
    },
  );
  up.on("error", () => {
    if (!res.headersSent) send(res, 502, "StudyBuddy is starting; try again in a moment.", "text/plain");
    else res.end();
  });
  // the visitor hung up: hang up on the app too, so its req.signal fires (the zombie-stream fix depends on it)
  res.on("close", () => {
    if (!res.writableFinished) up.destroy();
  });
  req.pipe(up);
}
