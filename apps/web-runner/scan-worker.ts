// Child process for the hosted repo scan: reads the code with Preflight's scanner (nothing is
// installed or run), optionally asks an API model for REVIEW pointers through the same contract
// and checker as the local model, plans the same deterministic fixes the CLI writes, and prints
// a trimmed JSON result. Run with --max-old-space-size so a huge repo cannot take the container down.
//   SCAN_AI=gemini + GEMINI_API_KEY: AI review on (the server decides, within its daily budget)
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const CORE = process.env.PREFLIGHT_CORE ?? path.resolve(here, "../../packages/core/src/index.ts");
const CORE_DIR = path.dirname(CORE);
const dir = process.argv[2];
const core = await import(CORE);
const r = core.scanProject(dir);
const rank: Record<string, number> = { critical: 0, fail: 1, warn: 2, review: 3, pass: 4 };

let ai: { model: string; slices: number; kept: number; dropped: number; errors: string[]; tokens: { input: number; output: number } } | null = null;
if (process.env.SCAN_AI === "gemini" && process.env.GEMINI_API_KEY && r.routes.some((x: any) => x.probeable)) {
  const { localReview } = await import(path.join(CORE_DIR, "slm", "review.ts"));
  const { geminiChat } = await import(path.join(CORE_DIR, "slm", "gemini.ts"));
  const model = process.env.PREFLIGHT_AI_MODEL || "gemini-3.6-flash";
  const apiKey = process.env.GEMINI_API_KEY;
  const t = await localReview(r, dir, {
    model,
    remote: true,
    maxSlices: Number(process.env.SCAN_AI_MAX_SLICES ?? 8),
    chat: (m: string, msgs: any) => geminiChat(m, msgs, { apiKey, timeoutMs: 45_000, retries: 1 }),
  });
  for (const f of t.added) f.proof = { verdict: "untested", probe: "none", evidence: "the website only reads the code: run `preflight check --ai` on your machine to put this pointer to the live attacks" };
  r.findings.push(...t.added);
  ai = { model, slices: t.routes, kept: t.added.length, dropped: t.dropped.length, errors: [...new Set(t.errors.map((e: any) => e.error))].slice(0, 3) as string[], tokens: t.tokens };
}

// The fixes `preflight fix` would write, from the scan alone (no live run here), as one patch.
let fix: { changes: { file: string; title: string; failureId: string }[]; manual: { file: string; line: number; message: string }[]; patch: string } | null = null;
try {
  const { planFixes } = await import(path.join(CORE_DIR, "fix", "plan.ts"));
  const { loadConfig } = await import(path.join(CORE_DIR, "config.ts"));
  const { gitPatch } = await import(path.join(CORE_DIR, "report", "fix.ts"));
  const plan = planFixes(r, null, loadConfig(dir).config, { style: "inline" });
  let patch = "";
  for (const [file, f] of plan.files) patch += gitPatch(file, f.before, f.after);
  if (plan.guard?.create && plan.changes.some((c: any) => c.needsGuard)) patch += gitPatch(plan.guard.file, null, plan.guard.content);
  fix = {
    changes: plan.changes.map((c: any) => ({ file: c.file, title: c.title, failureId: c.failureId })),
    manual: plan.manual.map((m: any) => ({ file: m.file, line: m.line, message: m.message })),
    patch: patch.length > 200_000 ? patch.slice(0, 200_000) + "\n… (patch cut at 200 KB: run `preflight fix` locally for the rest)\n" : patch,
  };
} catch (e) {
  fix = { changes: [], manual: [], patch: `# could not plan fixes here: ${(e as Error).message.split("\n")[0]}\n` };
}

process.stdout.write(
  JSON.stringify({
    filesScanned: r.filesScanned,
    durationMs: r.durationMs,
    routes: r.routes.map((x: any) => ({ path: x.path, file: x.file, probeable: x.probeable, sinks: x.sinks.map((s: any) => `${s.provider}${s.stream ? " (stream)" : ""}`), context: x.context ?? [] })),
    findings: r.findings
      .filter((f: any) => f.severity !== "pass")
      .sort((a: any, b: any) => rank[a.severity] - rank[b.severity])
      .slice(0, 80)
      .map((f: any) => ({ severity: f.severity, failureId: f.failureId, source: f.source, file: f.file, line: f.line, message: f.message, route: f.route, claim: f.claim, proof: f.proof })),
    unresolved: r.unresolved.slice(0, 10),
    skipped: r.skipped.length,
    ai,
    fix,
  }),
);
