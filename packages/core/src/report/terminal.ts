import type { CheckReport, ProbeOutcome } from "../types.ts";
import type { ScanFinding, ScanResult, Severity } from "../discover/types.ts";
import { usd } from "../pricing.ts";

const LABEL: Record<ProbeOutcome, string> = { pass: "PASS", fail: "FAIL", inconclusive: "????", skip: "SKIP" };
const SEV_LABEL: Record<Severity, string> = { critical: "CRITICAL", fail: "FAIL", warn: "WARN", review: "REVIEW", pass: "PASS" };
const SEV_ORDER: Record<Severity, number> = { critical: 0, fail: 1, warn: 2, review: 3, pass: 4 };

type Paint = { c: (code: string, s: string) => string; bold: (s: string) => string; dim: (s: string) => string };
const painter = (color: boolean): Paint => {
  const c = (code: string, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
  return { c, bold: (s) => c("1", s), dim: (s) => c("2", s) };
};

function sevTag(p: Paint, s: Severity) {
  const t = SEV_LABEL[s].padEnd(8);
  return s === "critical" ? p.c("41;97;1", t) : s === "fail" ? p.c("31;1", t) : s === "warn" ? p.c("33", t) : s === "review" ? p.c("36", t) : p.c("32", t);
}

function discoverLines(p: Paint, findings: ScanFinding[], opts: { showPass: boolean }): string[] {
  const lines: string[] = [];
  // AI answers are shown under the static finding they reviewed, not as rows of their own.
  const ids = new Set(findings.map((f) => f.id));
  const attached = (f: ScanFinding) => f.source === "ai" && f.reviewOf && ids.has(f.reviewOf);
  const list = findings.filter((f) => (opts.showPass || f.severity !== "pass") && !attached(f)).sort((a, b) => SEV_ORDER[a.severity] - SEV_ORDER[b.severity] || a.file.localeCompare(b.file) || a.line - b.line);
  const width = Math.min(40, Math.max(0, ...list.map((f) => `${f.file}:${f.line}`.length)));
  const pad = " ".repeat(9 + width);
  for (const f of list) {
    const loc = `${f.file}:${f.line}`.padEnd(width);
    lines.push(`  ${sevTag(p, f.severity)} ${loc}  ${f.source === "ai" ? p.c("36", "[AI] ") : ""}${f.message}`);
    for (const a of findings.filter((x) => attached(x) && x.reviewOf === f.id)) {
      lines.push(`  ${pad}  ${p.c("36", "AI:")} ${a.message.replace(/^AI: /, "")}`);
      lines.push(p.dim(`  ${pad}      evidence ${a.file}:${a.line}  ${a.quote ?? ""}`));
    }
  }
  return lines;
}

export { painter, type Paint };

/** True when every failure is on a route that already has withPreflight(): `fix` cannot help, its numbers can. */
function wrappedOnly(r: CheckReport): boolean {
  const failing = r.routes.filter((x) => x.probes.some((p) => p.outcome === "fail"));
  return failing.length > 0 && failing.every((x) => x.guard && x.probes.filter((p) => p.outcome === "fail").every((p) => ["flood", "spoof", "oversize"].includes(p.probe)));
}

export function renderScan(r: ScanResult, opts: { color: boolean; ai?: { model: string; added: number; discarded: { findingId: string; reason: string }[]; tokens: { input: number; output: number }; dryRun?: boolean; sent?: { findingId: string; files: string[]; chars: number }[] } }): string {
  const p = painter(opts.color);
  const lines: string[] = [""];
  const ai = r.routes.filter((x) => x.probeable);
  lines.push(`${p.bold("DISCOVER")}  ${r.filesScanned} files · ${r.routes.length} routes · ${ai.length} reach a paid AI call  ${p.dim(`${(r.durationMs / 1000).toFixed(1)} s`)}`);
  lines.push("");
  for (const route of r.routes) {
    const sinks = route.sinks.map((s) => `${s.provider}${s.stream ? " (stream)" : ""}${s.via.length ? ` via ${s.via.join(" > ")}` : ""}`);
    lines.push(`  ${route.probeable ? p.bold(route.path) : p.dim(route.path)}  ${p.dim(`${route.methods.join(",")} · ${route.file}`)}${sinks.length ? `  -> ${sinks.join(", ")}` : p.dim("  (no paid calls)")}${route.wrapper ? p.dim(`  wrapped by ${route.wrapper}()`) : ""}`);
    for (const c of route.context ?? []) lines.push(p.dim(`      context: ${c}`));
  }
  lines.push("");
  lines.push(...discoverLines(p, r.findings, { showPass: true }));
  if (r.unresolved.length) {
    lines.push("");
    lines.push(p.c("33", "NOT FOLLOWED") + p.dim("  (could not see inside; not proven safe)"));
    for (const u of r.unresolved) lines.push(`  ${u.file}:${u.line}  ${u.reason}`);
  }
  if (r.skipped.length) {
    lines.push("");
    lines.push(p.c("33", "SKIPPED FILES"));
    for (const s of r.skipped) lines.push(`  ${s.file}  ${s.reason}`);
  }
  if (opts.ai) {
    lines.push("");
    if (opts.ai.dryRun) {
      lines.push(`${p.bold("AI REVIEW")}  dry run: nothing sent. ${opts.ai.sent?.length ?? 0} questions would go to ${opts.ai.model}:`);
      for (const s of opts.ai.sent ?? []) lines.push(p.dim(`  ${s.findingId}: ${s.files.join(", ")} (${s.chars.toLocaleString("en-US")} characters, keys masked)`));
    } else {
      lines.push(`${p.bold("AI REVIEW")}  ${opts.ai.model}: ${opts.ai.added} answers verified against the code, ${opts.ai.discarded.length} discarded  ${p.dim(`${opts.ai.tokens.input.toLocaleString("en-US")} in / ${opts.ai.tokens.output.toLocaleString("en-US")} out tokens`)}`);
      for (const d of opts.ai.discarded) lines.push(p.dim(`  discarded ${d.findingId}: ${d.reason}`));
      lines.push(p.dim("  AI answers can only add REVIEW items. Run `preflight check` to prove them with live requests."));
    }
  }
  const crit = r.findings.filter((f) => f.severity === "critical").length;
  const fail = r.findings.filter((f) => f.severity === "fail").length;
  const warn = r.findings.filter((f) => (f.severity === "warn" || f.severity === "review") && f.source !== "ai").length;
  lines.push("");
  lines.push(`${p.bold("RESULT")}  ${crit} critical · ${fail} failing · ${warn} to review  ${p.dim(`exit ${scanExitCode(r)}`)}`);
  if (r.blocksLiveTest) lines.push(p.c("31;1", "        A real-looking key is in the code: `preflight check` will refuse to run live attacks until it is removed."));
  lines.push(p.dim("NEXT    Static findings show where to look. `preflight check` proves each one with live requests."));
  lines.push("");
  return lines.join("\n");
}

export function scanExitCode(r: ScanResult): 0 | 1 | 2 {
  if (r.filesScanned === 0) return 2;
  return r.findings.some((f) => f.severity === "critical" || f.severity === "fail") ? 1 : 0;
}

export function renderReport(r: CheckReport, opts: { color: boolean }): string {
  const p = painter(opts.color);
  const { c, bold, dim } = p;
  const tag = (o: ProbeOutcome) => {
    const t = LABEL[o];
    return o === "pass" ? c("32", t) : o === "fail" ? c("31;1", t) : o === "skip" ? dim(t) : c("33", t);
  };
  const lines: string[] = [];
  lines.push("");
  lines.push(`${bold("PREFLIGHT")} ${dim(`v${r.version}`)}  target ${r.target}  ${dim(`${(r.durationMs / 1000).toFixed(1)} s`)}`);

  if (r.scan) {
    lines.push("");
    lines.push(`${bold("DISCOVER")}  ${r.scan.filesScanned} files read · ${r.scan.routesFound} AI routes found${r.scan.ai ? ` · AI review: ${r.scan.ai.added} verified, ${r.scan.ai.discarded.length} discarded` : ""}`);
    const routeless = r.scan.findings.filter((f) => !f.route || !r.routes.some((x) => x.path === f.route));
    lines.push(...discoverLines(p, routeless, { showPass: false }));
    if (r.scan.unresolved.length) lines.push(dim(`  ${r.scan.unresolved.length} call(s) could not be followed; see \`preflight scan\``));
  }

  for (const route of r.routes) {
    lines.push("");
    lines.push(bold(`PROVE  POST ${route.path}`) + dim(`  ${route.stream ? "streaming" : "json"} · upstream spend $0.00 (mock provider)`));
    const width = Math.max(...route.probes.map((x) => x.title.length), 20);
    for (const pr of route.probes) {
      lines.push(`  ${tag(pr.outcome)}  ${pr.title.padEnd(width)}  ${pr.evidence}`);
      if (pr.cause) lines.push(dim(`        ${" ".repeat(width)}  cause: ${pr.cause.file}:${pr.cause.line}  ${pr.cause.source === "ai" ? "[AI] " : ""}${pr.cause.message}`));
    }
    const isCause = (f: ScanFinding) => route.probes.some((x) => x.cause?.line === f.line && x.cause?.file === f.file && x.cause?.message === f.message);
    const proven = (route.findings ?? []).filter((f) => f.source === "ai" && f.proof);
    if (proven.length) {
      lines.push(dim("  AI pointers, put to the live attacks (a pointer is never a PASS):"));
      const VERDICT = { confirmed: p.c("32;1", "CONFIRMED"), refuted: p.c("31;1", "REFUTED  "), untested: p.dim("UNTESTED ") };
      for (const f of proven) {
        const what = f.claim ? f.claim.kind.replace(/_/g, " ") + (f.claim.value !== null ? ` ${f.claim.value.toLocaleString("en-US")}` : "") : f.failureId;
        lines.push(`    ${VERDICT[f.proof!.verdict]}  ${f.file}:${f.line}  ${what}: ${f.proof!.evidence}`);
      }
    }
    const reviews = (route.findings ?? []).filter((f) => (f.severity === "review" || f.severity === "warn") && !isCause(f) && !f.proof);
    if (reviews.length) {
      lines.push(dim("  static notes:"));
      lines.push(...discoverLines(p, reviews, { showPass: false }).map((l) => "  " + l));
    }
    if (route.exposure) {
      const e = route.exposure;
      lines.push("");
      lines.push(`  ${bold("EXPOSURE")}  up to ${c("31;1", usd(e.usdPerHour) + "/hour")} if one script hits ${route.path} once a second`);
      lines.push(dim(`            per bot request: AI ${usd(e.aiUsdPerRequest)} · egress ${usd(e.egressUsdPerRequest)} · compute ${usd(e.computeUsdPerRequest)}`));
      lines.push(dim(`            ${e.formula}`));
      for (const a of e.assumptions) lines.push(dim(`            - ${a}`));
    }
  }

  if (r.errors.length) {
    lines.push("");
    lines.push(c("33;1", "COULD NOT TEST"));
    for (const e of r.errors) lines.push("  " + e.replace(/\n/g, "\n  "));
  }

  const s = r.summary;
  const crit = r.scan?.findings.filter((f) => f.severity === "critical").length ?? 0;
  lines.push("");
  lines.push(
    `${bold("RESULT")}  ${c("31;1", `${s.fail} failed`)} · ${c("32", `${s.pass} passed`)} · ${s.inconclusive} inconclusive · ${s.skip} skipped${crit ? ` · ${c("31;1", `${crit} critical in code`)}` : ""}  ${dim(`exit ${r.exitCode}`)}`,
  );
  const next =
    r.exitCode === 1
      ? s.fail > 0
        ? wrappedOnly(r)
          ? `The failing routes are already guarded by Preflight: adjust its limits (PREFLIGHT_LIMITS, or withPreflight's arguments) at ${[...new Set(r.routes.filter((x) => x.guard && x.probes.some((p) => p.outcome === "fail")).map((x) => `${x.guard!.file}:${x.guard!.line}`))].join(", ")}, then run check again.`
          : "Run `preflight fix` to write the guards, review them in your IDE's Source Control view, then run `preflight verify`."
        : "Every probe passed; the critical finding in code needs a manual fix (see DISCOVER)."
      : r.exitCode === 0
        ? "Every probe passed: safe to deploy, as far as these attacks go."
        : "Some checks could not run. Fix the problem above and run again; nothing was proven safe.";
  lines.push(dim(`NEXT    ${next}`));
  if (!r.prices.verified) lines.push(dim(`        Dollar figures use placeholder prices dated ${r.prices.asOf}, not yet verified.`));
  lines.push("");
  return lines.join("\n");
}
