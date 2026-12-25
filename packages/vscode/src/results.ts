// Turns a `preflight check --json` report or a `preflight scan --json` result into Problems-panel
// entries. Pure (no vscode import), so it is tested without an editor.

export type Level = "error" | "warning" | "info" | "hint";

export interface Problem {
  /** Relative to the project folder. */
  file: string;
  line: number;
  level: Level;
  message: string;
  /** "attack" for a failing live attack, "static" for the scanner, "ai" for a model pointer. */
  source: "attack" | "static" | "ai";
}

interface Finding {
  file: string;
  line: number;
  severity: "critical" | "fail" | "warn" | "review" | "pass";
  source: "static" | "ai";
  message: string;
  route?: string;
  claim?: { kind: string; value: number | null };
  proof?: { verdict: "confirmed" | "refuted" | "untested"; probe: string; evidence: string };
}

interface Probe {
  probe: string;
  title: string;
  outcome: "pass" | "fail" | "inconclusive" | "skip";
  evidence: string;
  cause?: { file: string; line: number; message: string };
}

interface Report {
  tool?: string;
  routes?: { path: string; probes: Probe[]; findings?: Finding[] }[];
  scan?: { findings: Finding[] };
  findings?: Finding[];
}

/** The JSON document at the end of the CLI's stdout (it is pretty-printed over many lines). */
export function parseCliJson<T>(stdout: string): T | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== "{") continue;
    try {
      return JSON.parse(lines.slice(i).join("\n")) as T;
    } catch {}
  }
  const one = lines.reverse().find((l) => l.trim().startsWith("{"));
  try {
    return one ? (JSON.parse(one) as T) : null;
  } catch {
    return null;
  }
}

const what = (f: Finding) => (f.claim ? f.claim.kind.replace(/_/g, " ") + (f.claim.value !== null ? ` ${f.claim.value.toLocaleString("en-US")}` : "") : "pointer");

export function problemsFrom(r: Report): Problem[] {
  const out: Problem[] = [];
  const findings = r.scan?.findings ?? r.findings ?? [];
  const causes = new Set<string>();
  for (const route of r.routes ?? []) {
    for (const p of route.probes) {
      if (p.outcome !== "fail" || !p.cause) continue;
      causes.add(`${p.cause.file}:${p.cause.line}:${p.cause.message}`);
      out.push({ file: p.cause.file, line: p.cause.line, level: "error", source: "attack", message: `FAIL ${route.path}: ${p.title}: ${p.evidence}. Cause: ${p.cause.message}` });
    }
  }
  for (const f of findings) {
    if (f.severity === "pass") continue;
    if (f.source === "ai") {
      const v = f.proof?.verdict;
      const tag = v === "confirmed" ? "CONFIRMED" : v === "refuted" ? "REFUTED" : v === "untested" ? "UNTESTED" : "REVIEW";
      const level: Level = v === "refuted" ? "warning" : v === "confirmed" ? "info" : "hint";
      const proof = f.proof ? ` (${f.proof.probe}: ${f.proof.evidence})` : " (run Check this app to put it to the live attack)";
      out.push({ file: f.file, line: f.line, level, source: "ai", message: `${tag} AI pointer${f.route ? ` on ${f.route}` : ""}: ${what(f)}${proof}. A pointer is never a PASS.` });
      continue;
    }
    if (causes.has(`${f.file}:${f.line}:${f.message}`)) continue; // already shown with its failing attack
    const level: Level = f.severity === "critical" || f.severity === "fail" ? "error" : f.severity === "warn" ? "warning" : "info";
    out.push({ file: f.file, line: f.line, level, source: "static", message: `${f.severity.toUpperCase()}${f.route ? ` ${f.route}` : ""}: ${f.message}` });
  }
  return out;
}

/** One line for the status message after a run. */
export function summaryOf(r: Report): string {
  const probes = (r.routes ?? []).flatMap((x) => x.probes);
  const fail = probes.filter((p) => p.outcome === "fail").length;
  const pass = probes.filter((p) => p.outcome === "pass").length;
  const ai = (r.scan?.findings ?? r.findings ?? []).filter((f) => f.source === "ai");
  const v = (k: string) => ai.filter((f) => f.proof?.verdict === k).length;
  const attacks = r.routes ? `${fail} failing, ${pass} passing attacks` : `${(r.findings ?? []).filter((f) => f.severity === "critical" || f.severity === "fail").length} failing findings`;
  const pointers = ai.length ? ` · AI pointers: ${v("confirmed")} confirmed, ${v("refuted")} refuted, ${ai.length - v("confirmed") - v("refuted")} not proven` : "";
  return attacks + pointers;
}
