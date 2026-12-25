import type { FixResult, UndoResult, VerifyResult } from "../fix/apply.ts";
import type { CheckReport, ExposureBreakdown, ProbeResult } from "../types.ts";
import { modelPrice, usd } from "../pricing.ts";
import { painter } from "./terminal.ts";

const LABEL: Record<ProbeResult["outcome"], string> = { pass: "PASS", fail: "FAIL", inconclusive: "????", skip: "SKIP" };

/** A small unified diff (files here are short; plain LCS is fine). */
export function unifiedDiff(file: string, before: string, after: string, context = 2): string {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops: { t: " " | "-" | "+"; s: string; ai: number; bi: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ t: " ", s: a[i], ai: i++, bi: j++ });
    else if (i < a.length && (j >= b.length || dp[i + 1][j] >= dp[i][j + 1])) ops.push({ t: "-", s: a[i], ai: i++, bi: j });
    else ops.push({ t: "+", s: b[j], ai: i, bi: j++ });
  }
  const out = [`--- a/${file}`, `+++ b/${file}`];
  const changed = ops.flatMap((o, k) => (o.t === " " ? [] : [k]));
  const groups: number[][] = [];
  for (const k of changed) {
    const g = groups[groups.length - 1];
    if (g && k - g[g.length - 1] <= context * 2 + 1) g.push(k);
    else groups.push([k]);
  }
  for (const g of groups) {
    const hunk = ops.slice(Math.max(0, g[0] - context), Math.min(ops.length, g[g.length - 1] + context + 1));
    out.push(`@@ -${hunk[0].ai + 1} +${hunk[0].bi + 1} @@`);
    for (const o of hunk) out.push(`${o.t}${o.s}`);
  }
  return out.join("\n");
}

/**
 * A patch `git apply` accepts: `diff --git` headers, full hunk ranges, line endings kept as the file
 * has them (CRLF stays CRLF), "\\ No newline at end of file" where needed, and new files from /dev/null.
 */
export function gitPatch(file: string, before: string | null, after: string, context = 3): string {
  const lines = (t: string) => {
    if (t === "") return { l: [] as string[], eofNewline: true };
    const l = t.split("\n");
    const eofNewline = l[l.length - 1] === "";
    if (eofNewline) l.pop();
    return { l, eofNewline };
  };
  const A = lines(before ?? "");
  const B = lines(after);
  // a last line without a newline differs from the same text with one: mark it before comparing
  const NOEOL = "\u0000noeol";
  const a = A.l.map((x, k) => (k === A.l.length - 1 && !A.eofNewline ? x + NOEOL : x));
  const b = B.l.map((x, k) => (k === B.l.length - 1 && !B.eofNewline ? x + NOEOL : x));
  if (before !== null && before === after) return "";
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops: { t: " " | "-" | "+"; s: string; ai: number; bi: number }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) ops.push({ t: " ", s: a[i], ai: i++, bi: j++ });
    else if (i < a.length && (j >= b.length || dp[i + 1][j] >= dp[i][j + 1])) ops.push({ t: "-", s: a[i], ai: i++, bi: j });
    else ops.push({ t: "+", s: b[j], ai: i, bi: j++ });
  }
  const out = [`diff --git a/${file} b/${file}`];
  if (before === null) out.push("new file mode 100644", "--- /dev/null", `+++ b/${file}`);
  else out.push(`--- a/${file}`, `+++ b/${file}`);
  const changed = ops.flatMap((o, k) => (o.t === " " ? [] : [k]));
  const groups: number[][] = [];
  for (const k of changed) {
    const g = groups[groups.length - 1];
    if (g && k - g[g.length - 1] <= context * 2) g.push(k);
    else groups.push([k]);
  }
  for (const g of groups) {
    const from = Math.max(0, g[0] - context);
    const to = Math.min(ops.length, g[g.length - 1] + context + 1);
    const hunk = ops.slice(from, to);
    const oldN = hunk.filter((o) => o.t !== "+").length;
    const newN = hunk.filter((o) => o.t !== "-").length;
    const oldStart = oldN ? hunk.find((o) => o.t !== "+")!.ai + 1 : hunk[0].ai;
    const newStart = newN ? hunk.find((o) => o.t !== "-")!.bi + 1 : hunk[0].bi;
    out.push(`@@ -${oldStart},${oldN} +${newStart},${newN} @@`);
    for (const o of hunk) {
      const noEol = o.s.endsWith(NOEOL);
      out.push(`${o.t}${noEol ? o.s.slice(0, -NOEOL.length) : o.s}`);
      if (noEol) out.push("\\ No newline at end of file");
    }
  }
  return out.join("\n") + "\n";
}

export function renderFix(r: FixResult, opts: { color: boolean; dryRun: boolean; project: string }): string {
  const p = painter(opts.color);
  const { plan } = r;
  const lines: string[] = [""];
  const evidenceNote = r.usedCheck ? `evidence from the check run at ${new Date(r.usedCheck).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}` : "no check run found: fixes are based on the static scan only (run `preflight check` first for live evidence)";
  lines.push(`${p.bold("FIX")}  ${plan.changes.length} change${plan.changes.length === 1 ? "" : "s"} in ${plan.files.size} file${plan.files.size === 1 ? "" : "s"}${plan.guard?.create ? ` + new ${plan.guard.file}` : ""}  ${p.dim(evidenceNote)}`);
  lines.push("");
  for (const c of plan.changes) {
    lines.push(`  ${p.c("32", "+")} ${p.bold(`${c.file}:${c.line}`)}  ${c.title}`);
    lines.push(p.dim(`      fixes: ${c.evidence}`));
  }
  if (plan.guard?.create) {
    lines.push(`  ${p.c("32", "+")} ${p.bold(plan.guard.file)}  new file: withPreflight() rate limit, route budget and input cap (no dependencies)`);
  }
  if (plan.manual.length) {
    lines.push("");
    lines.push(p.c("33;1", "MANUAL") + p.dim("  (Preflight will not edit these for you)"));
    for (const m of plan.manual) lines.push(`  ${m.file}:${m.line}  ${m.message}`);
  }
  if (plan.skipped.length) {
    lines.push("");
    lines.push(p.dim("NOT CHANGED"));
    for (const s of plan.skipped) lines.push(p.dim(`  ${s.route}  ${s.failureId}: ${s.reason}`));
  }
  if (r.rolledBack.length) {
    lines.push("");
    lines.push(p.c("33;1", "ROLLED BACK") + p.dim("  (the patch would not compile, so the file was left as it was)"));
    for (const b of r.rolledBack) {
      lines.push(`  ${b.file}`);
      for (const e of b.errors.slice(0, 3)) lines.push(p.dim(`    ${e.file}:${e.line} ${e.code} ${e.message}`));
    }
  }

  if (opts.dryRun) {
    lines.push("");
    lines.push(p.bold("DIFF") + p.dim("  (dry run: nothing written)"));
    for (const [file, f] of plan.files) {
      lines.push("");
      for (const l of unifiedDiff(file, f.before, f.after).split("\n")) lines.push(l.startsWith("+") ? p.c("32", l) : l.startsWith("-") ? p.c("31", l) : l.startsWith("@@") ? p.c("36", l) : l);
    }
    if (plan.guard?.create) lines.push("", p.dim(`+++ b/${plan.guard.file} (new file, ${plan.guard.content.split("\n").length} lines)`));
    lines.push("");
    return lines.join("\n");
  }
  if (r.blocked) {
    lines.push("");
    lines.push(p.c("33;1", "NOT WRITTEN") + "  " + r.blocked.replace(/\n/g, "\n  "));
    lines.push("");
    return lines.join("\n");
  }
  if (!r.written.length) {
    lines.push("");
    lines.push(plan.changes.length ? "Nothing written." : plan.manual.length ? "Nothing Preflight can patch automatically; the manual steps above remain." : "Nothing to fix.");
    lines.push("");
    return lines.join("\n");
  }
  const proj = opts.project === "." ? "" : ` --project ${opts.project}`;
  lines.push("");
  lines.push(`${p.bold("REVIEW")}  written to your working tree; originals backed up in .preflight/last-run/`);
  lines.push(`  1. Open Source Control in your IDE (VS Code: Ctrl+Shift+G). Each changed file shows its diff;`);
  lines.push(`     every change carries a ${p.c("36", "// preflight:")} comment naming the attack it fixes.`);
  lines.push(`  2. Keep a change, or discard it with the IDE's discard button (whole file or one hunk).`);
  lines.push(`  3. Run ${p.bold(`preflight verify${proj}`)} : it type-checks what you kept and re-runs the same attacks.`);
  lines.push(p.dim(`  Changed your mind about all of it? preflight undo${proj}`));
  lines.push("");
  return lines.join("\n");
}

function outcomeCell(p: ReturnType<typeof painter>, r: ProbeResult | undefined, width: number) {
  if (!r) return p.dim("-".padEnd(width));
  const tag = LABEL[r.outcome];
  const text = `${tag} ${brief(r)}`.slice(0, width).padEnd(width);
  const colored = r.outcome === "pass" ? p.c("32", tag) : r.outcome === "fail" ? p.c("31;1", tag) : p.c("33", tag);
  return colored + text.slice(tag.length);
}

function brief(r: ProbeResult): string {
  const c = r.counters;
  switch (r.probe) {
    case "baseline-normal":
    case "baseline-long":
      return r.evidence.split(" ·")[0];
    case "output-cap":
      return r.outcome === "fail" ? `${c.uncappedRequests} uncapped` : `capped at ${c.maxOutputRequested}`;
    case "flood":
    case "spoof":
      return r.outcome === "skip" ? "no limiter yet" : `${c.accepted}/${c.requestsSent} served`;
    case "oversize":
      return r.evidence.startsWith("HTTP") && r.outcome === "pass" ? `${r.evidence.split(" ")[1]}, 0 tokens to AI` : `${(c.promptTokens ?? 0).toLocaleString("en-US")} tokens to AI`;
    case "retry-storm":
      return `${c.upstreamRequests} AI call${c.upstreamRequests === 1 ? "" : "s"}`;
    case "zombie":
      return r.outcome === "inconclusive" ? "nothing to measure" : `${c.chunksAfterGrace} chunks after leaving`;
  }
}

/**
 * The same attack priced under the new limits: the measured prompt per call, the new output cap,
 * one script limited to maxRpm, and at most routeRpm a minute however many fake IPs bots use.
 */
export function afterExposure(before: ExposureBreakdown, after: CheckReport, route: string, routeRpm: number, maxRpm: number) {
  const m = modelPrice(after.prices.model);
  const r = after.routes.find((x) => x.path === route);
  const capped = r?.probes.find((p) => p.probe === "output-cap");
  const output = capped?.outcome === "pass" ? (capped.counters.maxOutputRequested ?? 0) : m.maxOutputTokens;
  const prompt = before.promptTokensPerCall ?? 0;
  const calls = before.aiCallsPerRequest ?? 1;
  const perRequest = calls * ((prompt * m.inputPerMTok + output * m.outputPerMTok) / 1e6) + before.egressUsdPerRequest + before.computeUsdPerRequest;
  const perHourCap = routeRpm * 60;
  return { atOnePerSecond: Math.min(3600, maxRpm * 60) * perRequest, ceiling: perHourCap * perRequest, perHourCap, output };
}

const SHORT: Record<ProbeResult["probe"], string> = {
  "baseline-normal": "Baseline: normal user",
  "baseline-long": "Baseline: long chat",
  "output-cap": "Output cap",
  flood: "Bot flood",
  spoof: "Header spoofing",
  oversize: "Oversized prompt",
  "retry-storm": "429 retry storm",
  zombie: "Zombie stream",
};

export function renderVerify(v: VerifyResult, opts: { color: boolean; limits: { routeRpm: number; maxRpm: number } }): string {
  const p = painter(opts.color);
  const lines: string[] = [""];
  if (!v.ts.ran) lines.push(`${p.bold("TYPES")}   ${p.dim(`not checked: ${v.ts.reason}`)}`);
  else if (v.newErrors.length) {
    lines.push(
      v.baseline
        ? `${p.bold("TYPES")}   ${p.c("31;1", `${v.newErrors.length} new type error${v.newErrors.length === 1 ? "" : "s"}`)} in what you kept (often: a discarded guard file with its import kept)`
        : `${p.bold("TYPES")}   ${p.c("31;1", `${v.newErrors.length} type error${v.newErrors.length === 1 ? "" : "s"}`)} in the project`,
    );
    for (const e of v.newErrors.slice(0, 8)) lines.push(`  ${e.file}:${e.line}  ${e.code} ${e.message}`);
  } else lines.push(`${p.bold("TYPES")}   ${p.c("32", "no new type errors")}`);
  lines.push("");

  const w = 30;
  lines.push(`${p.bold("VERIFY")}  the same attacks, before and after`);
  lines.push(p.dim(`  ${"".padEnd(26)}${"before".padEnd(w + 2)}after`));
  for (const route of v.after.routes) {
    const before = v.before?.routes.find((r) => r.path === route.path);
    lines.push(`  ${p.bold(route.path)}`);
    for (const a of route.probes) {
      const b = before?.probes.find((x) => x.probe === a.probe);
      lines.push(`    ${SHORT[a.probe].padEnd(22)}  ${outcomeCell(p, b, w)}  ${outcomeCell(p, a, w)}`);
    }
    if (before?.exposure && !route.exposure && before.exposure.promptTokensPerCall !== undefined) {
      const x = afterExposure(before.exposure, v.after, route.path, opts.limits.routeRpm, opts.limits.maxRpm);
      lines.push(`    ${"Exposure, 1 bot req/s".padEnd(22)}  ${p.c("31;1", `${usd(before.exposure.usdPerHour)}/hour`.padEnd(w))}  ${p.c("32", `${usd(x.atOnePerSecond)}/hour`)}`);
      lines.push(`    ${"Exposure, any speed".padEnd(22)}  ${p.c("31;1", "no limit".padEnd(w))}  ${p.c("32", `${usd(x.ceiling)}/hour`)} ${p.dim(`(at most ${x.perHourCap.toLocaleString("en-US")} requests/hour)`)}`);
      lines.push(p.dim(`    same prompt as before, answers capped at ${x.output.toLocaleString("en-US")} tokens, one client ${opts.limits.maxRpm}/min, route budget ${opts.limits.routeRpm}/min`));
    } else if (before?.exposure && route.exposure) {
      lines.push(`    ${"Exposure, 1 bot req/s".padEnd(22)}  ${p.c("31;1", `${usd(before.exposure.usdPerHour)}/hour`.padEnd(w))}  ${p.c("31;1", `${usd(route.exposure.usdPerHour)}/hour`)}`);
    }
  }
  const manual = v.after.scan?.findings.filter((f) => f.severity === "critical" && f.source === "static") ?? [];
  if (manual.length) {
    lines.push("");
    lines.push(p.c("33;1", "STILL MANUAL"));
    for (const f of manual) lines.push(`  ${f.file}:${f.line}  ${f.message}`);
  }
  if (v.after.errors.length) {
    lines.push("");
    lines.push(p.c("33;1", "COULD NOT TEST"));
    for (const e of v.after.errors) lines.push("  " + e.replace(/\n/g, "\n  "));
  }
  const s = v.after.summary;
  lines.push("");
  lines.push(`${p.bold("RESULT")}  ${p.c("31;1", `${s.fail} failed`)} · ${p.c("32", `${s.pass} passed`)} · ${s.inconclusive} inconclusive · ${s.skip} skipped${manual.length ? ` · ${p.c("31;1", `${manual.length} critical in code`)}` : ""}  ${p.dim(`exit ${v.exitCode}`)}`);
  const next = v.newErrors.length
    ? "Fix the type errors above, or discard the matching change, then run verify again."
    : s.fail
      ? "Some attacks still get through: the FAIL rows above name them; `preflight fix` again or fix by hand."
      : manual.length
        ? "Every attack is blocked. Commit the changes; the critical finding needs the manual steps above."
        : v.exitCode === 0
          ? "Every attack is blocked. Commit the changes."
          : "Some checks could not run; nothing new was proven.";
  lines.push(p.dim(`NEXT    ${next}`));
  lines.push("");
  return lines.join("\n");
}

export function renderUndo(r: UndoResult): string {
  if (r.none) return "\nNothing to undo: no `preflight fix` run is recorded here.\n";
  const lines = [""];
  for (const f of r.restored) lines.push(`  restored  ${f}`);
  for (const f of r.removed) lines.push(`  removed   ${f}`);
  for (const f of r.untouched) lines.push(`  unchanged ${f}  (already back to the original)`);
  for (const k of r.kept) lines.push(`  KEPT      ${k.file}  ${k.reason}`);
  lines.push("");
  return lines.join("\n");
}
