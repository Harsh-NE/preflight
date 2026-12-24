// Child process for the hosted repo scan: reads the code with Preflight's scanner and prints a
// trimmed JSON result. Run with --max-old-space-size so a huge repo cannot take the container down.
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await import(process.env.PREFLIGHT_CORE ?? path.resolve(here, "../../packages/core/src/index.ts"));
const r = core.scanProject(process.argv[2]);
const rank: Record<string, number> = { critical: 0, fail: 1, warn: 2, review: 3, pass: 4 };
process.stdout.write(
  JSON.stringify({
    filesScanned: r.filesScanned,
    durationMs: r.durationMs,
    routes: r.routes.map((x: any) => ({ path: x.path, file: x.file, probeable: x.probeable, sinks: x.sinks.map((s: any) => `${s.provider}${s.stream ? " (stream)" : ""}`), context: x.context ?? [] })),
    findings: r.findings
      .filter((f: any) => f.severity !== "pass")
      .sort((a: any, b: any) => rank[a.severity] - rank[b.severity])
      .slice(0, 80)
      .map((f: any) => ({ severity: f.severity, failureId: f.failureId, file: f.file, line: f.line, message: f.message })),
    unresolved: r.unresolved.slice(0, 10),
    skipped: r.skipped.length,
  }),
);
