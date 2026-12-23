import type { CheckReport, ProbeOutcome } from "../types.ts";
import { usd } from "../pricing.ts";

const LABEL: Record<ProbeOutcome, string> = { pass: "PASS", fail: "FAIL", inconclusive: "????", skip: "SKIP" };

export function renderReport(r: CheckReport, opts: { color: boolean }): string {
  const c = (code: string, s: string) => (opts.color ? `\x1b[${code}m${s}\x1b[0m` : s);
  const bold = (s: string) => c("1", s);
  const dim = (s: string) => c("2", s);
  const tag = (o: ProbeOutcome) => {
    const t = LABEL[o];
    return o === "pass" ? c("32", t) : o === "fail" ? c("31;1", t) : o === "skip" ? dim(t) : c("33", t);
  };
  const lines: string[] = [];
  lines.push("");
  lines.push(`${bold("PREFLIGHT")} ${dim(`v${r.version}`)}  target ${r.target}  ${dim(`${(r.durationMs / 1000).toFixed(1)} s`)}`);

  for (const route of r.routes) {
    lines.push("");
    lines.push(bold(`PROVE  POST ${route.path}`) + dim(`  ${route.stream ? "streaming" : "json"} · upstream spend $0.00 (mock provider)`));
    const width = Math.max(...route.probes.map((p) => p.title.length), 20);
    for (const p of route.probes) lines.push(`  ${tag(p.outcome)}  ${p.title.padEnd(width)}  ${p.evidence}`);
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
  lines.push("");
  lines.push(
    `${bold("RESULT")}  ${c("31;1", `${s.fail} failed`)} · ${c("32", `${s.pass} passed`)} · ${s.inconclusive} inconclusive · ${s.skip} skipped  ${dim(`exit ${r.exitCode}`)}`,
  );
  const next =
    r.exitCode === 1
      ? "Fixes arrive in the next build phase (`preflight fix`). Each FAIL line above names what to guard."
      : r.exitCode === 0
        ? "Every probe passed: safe to deploy, as far as these attacks go."
        : "Some checks could not run. Fix the problem above and run again; nothing was proven safe.";
  lines.push(dim(`NEXT    ${next}`));
  if (!r.prices.verified) lines.push(dim(`        Dollar figures use placeholder prices dated ${r.prices.asOf}, not yet verified.`));
  lines.push("");
  return lines.join("\n");
}
