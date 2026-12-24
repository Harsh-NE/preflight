// Runs at Docker build time (and locally for testing): `preflight fix` on StudyBuddy, using the
// evidence of a real `preflight check` run, then writes the patched routes under app/api/fixed/*
// next to the originals. The /run page attacks both, so "after" is exactly what fix writes.
// Usage: node --experimental-strip-types build-fixed.ts <sample-app dir> <out dir for fixes.json>
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const core = await import(process.env.PREFLIGHT_CORE ?? path.resolve(here, "../../packages/core/src/index.ts"));

const sample = path.resolve(process.argv[2] ?? path.resolve(here, "../sample-app"));
const outDir = path.resolve(process.argv[3] ?? path.resolve(here, "dist"));
const evidence = JSON.parse(fs.readFileSync(path.join(here, "evidence", "studybuddy-check.json"), "utf8"));

// plan on a clean copy, so a previous build's fixed/ routes are never scanned
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pf-build-"));
for (const f of ["app", "lib", "tsconfig.json", "package.json", "preflight.config.json"]) fs.cpSync(path.join(sample, f), path.join(tmp, f), { recursive: true });
fs.rmSync(path.join(tmp, "app", "api", "fixed"), { recursive: true, force: true });
fs.rmSync(path.join(tmp, "lib", "preflight-guard.ts"), { force: true });

const { config } = core.loadConfig(tmp);
const plan = core.planFixes(core.scanProject(tmp), evidence.report ?? evidence, config);
fs.rmSync(tmp, { recursive: true, force: true });

const fixedDir = path.join(sample, "app", "api", "fixed");
fs.rmSync(fixedDir, { recursive: true, force: true });
const written: string[] = [];
for (const [file, f] of plan.files as Map<string, { before: string; after: string }>) {
  const m = file.match(/^app\/api\/(.+)$/);
  if (!m) throw new Error(`unexpected file in the fix plan: ${file}`);
  const target = path.join(fixedDir, m[1]);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, `// GENERATED at build time by \`preflight fix\` from app/api/${m[1]}. Do not edit; see /run.\n` + f.after);
  written.push(path.relative(sample, target));
}
if (plan.guard) {
  fs.writeFileSync(path.join(sample, plan.guard.file), plan.guard.content);
  written.push(plan.guard.file);
}

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(
  path.join(outDir, "fixes.json"),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      evidenceFrom: evidence.savedAt ?? null,
      limits: plan.limits,
      changes: plan.changes.map((c: { id: string; route: string; file: string; line: number; title: string; evidence: string }) => ({ id: c.id, route: c.route, file: c.file, line: c.line, title: c.title, evidence: c.evidence })),
      manual: plan.manual,
      diffs: [...(plan.files as Map<string, { before: string; after: string }>)].map(([file, f]) => ({ file, diff: core.unifiedDiff(file, f.before, f.after) })),
      guardFile: plan.guard ? { file: plan.guard.file, lines: plan.guard.content.split("\n").length } : null,
    },
    null,
    2,
  ),
);
// StudyBuddy scanned once, here: the runner reuses it and never loads the scanner (saves ~180 MB)
fs.writeFileSync(path.join(outDir, "scan.json"), JSON.stringify(core.scanProject(sample)));
// the guard file, for the runner's own endpoints (it protects itself with the same code)
if (plan.guard) fs.writeFileSync(path.join(outDir, "preflight-guard.ts"), plan.guard.content);
console.log(`fixed routes written: ${written.join(", ")}; ${plan.changes.length} changes; fixes.json in ${path.relative(process.cwd(), outDir) || "."}`);
