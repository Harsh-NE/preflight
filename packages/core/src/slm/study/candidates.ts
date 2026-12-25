// Real-repo study, step 2: for every selected route, the lines that could be a protection by the
// checker's own structure rules, printed compactly for a person to accept, reject or correct.
//   tsx src/slm/study/candidates.ts /tmp/study/selected.json [from] [to] > review.txt
import fs from "node:fs";
import { parseSliceView, structuralCandidates } from "../checker.ts";
import { sliceProject } from "../slice.ts";
import type { SelectedRepo } from "./select.ts";

const [file, from = "0", to = "999"] = process.argv.slice(2);
const sel = (JSON.parse(fs.readFileSync(file, "utf8")) as SelectedRepo[]).slice(Number(from), Number(to));
for (const [i, s] of sel.entries()) {
  const { slices } = sliceProject(s.dir, { routes: s.routes });
  process.stdout.write(`\n##### [${Number(from) + i}] ${s.repo} (${s.tier}, ${s.license})\n`);
  for (const sl of slices) {
    const view = parseSliceView(sl.user);
    const cands = structuralCandidates(view);
    const sinks = sl.sinks.map((x) => `${x.file}:${x.line} ${x.callee}`).join("; ");
    process.stdout.write(`## ${sl.route}  sinks: ${sinks}${sl.trimmed ? "  (trimmed)" : ""}\n`);
    // numeric constants and defaults the slice defines, to settle values for checks whose line has no number
    const consts: string[] = [];
    for (const [f, lines] of view.files)
      for (const [n, t] of lines) {
        const m = /\b(?:const|let)\s+(\w+)\s*(?::\s*\w+)?\s*=\s*([\d_]+)\b|[(,]\s*(\w+)\s*(?::\s*\w+)?\s*=\s*([\d_]+)\s*[,)]|\b(\w+)\s*:\s*([\d_]{2,})\b/.exec(t);
        if (m) consts.push(`${m[1] ?? m[3] ?? m[5]}=${(m[2] ?? m[4] ?? m[6]).replace(/_/g, "")}@${f.split("/").pop()}:${n}`);
      }
    if (consts.length) process.stdout.write(`   consts: ${consts.slice(0, 14).join("  ")}\n`);
    if (!cands.length) process.stdout.write("   (no candidates)\n");
    for (const c of cands) {
      const lines = view.files.get(c.file)!;
      const before = (lines.get(c.line - 1) ?? "").trim().slice(0, 70);
      process.stdout.write(`   ${c.kind.padEnd(12)} ${c.file}:${c.line}  ${c.quote.slice(0, 110)}${c.numbers.length ? `  [${c.numbers.join(",")}]` : ""}${before ? `   ‹prev: ${before}›` : ""}\n`);
    }
  }
}
