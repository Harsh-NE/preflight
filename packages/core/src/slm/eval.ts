// `preflight model eval`: runs dataset rows through a model in Ollama, checks every answer with
// the same checker as --ai local, and scores pointers against the labels. Base and fine-tuned
// models go through the same request (Ollama `format` = the response schema), so the comparison
// is fair.
import fs from "node:fs";
import { CLAIM_KINDS, checkAnswer, parseSliceView, type Claim, type DropReason } from "./checker.ts";
import { ollamaChat } from "./ollama.ts";
import { SPEC_SHA256 } from "./model.ts";

interface Row {
  id: string;
  base: string;
  spec_sha256: string;
  messages: { role: string; content: string }[];
  meta: { decoy: boolean; negative: boolean };
}

export interface Score {
  rows: number;
  valid_json: number;
  valid_schema: number;
  raw_claims: number;
  surviving_claims: number;
  gt_claims: number;
  tp_pointer: number;
  tp_with_value: number;
  neg_rows: number;
  neg_clean: number;
  decoy_rows: number;
  decoy_exact: number;
  exact_rows: number;
  /** Rows the model did not answer in time (scored as no answer, like invalid JSON). */
  timeouts: number;
  /** Findings that became a PASS: always 0, because a claim can only ever be a REVIEW pointer. */
  false_pass_count: 0;
  drop_reasons: Partial<Record<DropReason, number>>;
  by_kind: Record<string, { gt: number; tp: number; surviving: number }>;
  ms_per_row: number;
}

export interface EvalReport {
  model: string;
  data: string;
  spec_sha256: string;
  overall: Score & Pct;
  by_base: Record<string, Score & Pct>;
  predictions: { id: string; base: string; raw: string; surviving: Claim[]; dropped: { claim: unknown; reason: DropReason }[]; gt: Claim[] }[];
}

interface Pct {
  valid_schema_pct: number;
  pointer_precision_pct: number | null;
  pointer_recall_pct: number | null;
  value_exact_recall_pct: number | null;
  neg_clean_pct: number | null;
  decoy_exact_pct: number | null;
  exact_row_pct: number;
}

const empty = (): Score => ({
  rows: 0, valid_json: 0, valid_schema: 0, raw_claims: 0, surviving_claims: 0, gt_claims: 0, tp_pointer: 0, tp_with_value: 0,
  neg_rows: 0, neg_clean: 0, decoy_rows: 0, decoy_exact: 0, exact_rows: 0, timeouts: 0, false_pass_count: 0, drop_reasons: {},
  by_kind: Object.fromEntries(CLAIM_KINDS.map((k) => [k, { gt: 0, tp: 0, surviving: 0 }])), ms_per_row: 0,
});

const pct = (a: number, b: number) => (b ? Math.round((1000 * a) / b) / 10 : null);
function withPct(s: Score): Score & Pct {
  return {
    ...s,
    valid_schema_pct: pct(s.valid_schema, s.rows) ?? 0,
    pointer_precision_pct: pct(s.tp_pointer, s.surviving_claims),
    pointer_recall_pct: pct(s.tp_pointer, s.gt_claims),
    value_exact_recall_pct: pct(s.tp_with_value, s.gt_claims),
    neg_clean_pct: pct(s.neg_clean, s.neg_rows),
    decoy_exact_pct: pct(s.decoy_exact, s.decoy_rows),
    exact_row_pct: pct(s.exact_rows, s.rows) ?? 0,
  };
}

export async function runEval(
  dataFile: string,
  opts: { model: string; host?: string; limit?: number; bases?: string[]; timeoutMs?: number; log?: (s: string) => void; chat?: typeof ollamaChat },
): Promise<EvalReport> {
  const chat = opts.chat ?? ollamaChat;
  let rows = fs.readFileSync(dataFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Row);
  // --base takes exact names, or a prefix ending in * (e.g. real:* for every held-out real repo)
  if (opts.bases?.length) rows = rows.filter((r) => opts.bases!.some((b) => (b.endsWith("*") ? r.base.startsWith(b.slice(0, -1)) : r.base === b)));
  if (opts.limit) rows = rows.slice(0, opts.limit);
  const wrongSpec = rows.find((r) => r.spec_sha256 !== SPEC_SHA256);
  if (wrongSpec) throw new Error(`${dataFile} was built for spec ${wrongSpec.spec_sha256.slice(0, 12)}…, this Preflight has ${SPEC_SHA256.slice(0, 12)}…`);
  const overall = empty();
  const byBase: Record<string, Score> = {};
  const predictions: EvalReport["predictions"] = [];
  let totalMs = 0;
  for (const [i, r] of rows.entries()) {
    const view = parseSliceView(r.messages[1].content);
    const gt = (JSON.parse(r.messages[2].content) as { claims: Claim[] }).claims;
    let content = "";
    let timedOut = false;
    const t0 = Date.now();
    try {
      ({ content } = await chat(opts.model, r.messages.slice(0, 2), { host: opts.host, timeoutMs: opts.timeoutMs }));
    } catch (e) {
      // a slow row costs that row, not the run; Ollama down or the model missing still stops it
      if (!/did not answer within/.test((e as Error).message)) throw e;
      timedOut = true;
      opts.log?.(`${r.id}: no answer in time, scored as no answer`);
    }
    totalMs += Date.now() - t0;
    const res = checkAnswer(content, view);
    const key = (c: Claim) => `${c.kind}|${c.file}|${c.line}`;
    const gtKeys = new Map(gt.map((c) => [key(c), c]));
    const tp = res.surviving.filter((c) => gtKeys.has(key(c)));
    const tpValue = tp.filter((c) => gtKeys.get(key(c))!.value === c.value);
    const exact = tpValue.length === gt.length && res.surviving.length === gt.length;
    // real repos also add up into one group, so the table can show "all real repos" in one row
    const groups = [overall, (byBase[r.base] ??= empty()), ...(r.base.startsWith("real:") ? [(byBase["real:*"] ??= empty())] : [])];
    for (const s of groups) {
      s.rows++;
      if (res.validJson) s.valid_json++;
      if (res.validSchema) s.valid_schema++;
      s.raw_claims += res.raw.length;
      s.surviving_claims += res.surviving.length;
      s.gt_claims += gt.length;
      s.tp_pointer += tp.length;
      s.tp_with_value += tpValue.length;
      if (!gt.length) {
        s.neg_rows++;
        if (!res.surviving.length) s.neg_clean++;
      }
      if (r.meta.decoy) {
        s.decoy_rows++;
        if (exact) s.decoy_exact++;
      }
      if (exact) s.exact_rows++;
      if (timedOut) s.timeouts++;
      for (const d of res.dropped) s.drop_reasons[d.reason] = (s.drop_reasons[d.reason] ?? 0) + 1;
      for (const c of gt) s.by_kind[c.kind].gt++;
      for (const c of tp) s.by_kind[c.kind].tp++;
      for (const c of res.surviving) s.by_kind[c.kind].surviving++;
    }
    predictions.push({ id: r.id, base: r.base, raw: content, surviving: res.surviving.map(({ valueCheck: _v, ...c }) => c), dropped: res.dropped, gt });
    if ((i + 1) % 25 === 0 || i + 1 === rows.length) opts.log?.(`${i + 1}/${rows.length} rows, ${Math.round(totalMs / (i + 1))} ms each`);
  }
  overall.ms_per_row = rows.length ? Math.round(totalMs / rows.length) : 0;
  return {
    model: opts.model,
    data: dataFile,
    spec_sha256: SPEC_SHA256,
    overall: withPct(overall),
    by_base: Object.fromEntries(Object.entries(byBase).map(([k, v]) => [k, withPct(v)])),
    predictions,
  };
}

/** Markdown table comparing one or more reports (e.g. base vs fine-tuned), overall and per base. */
export function evalTable(reports: EvalReport[]): string {
  const f = (x: number | null) => (x === null ? "n/a" : `${x.toFixed(1)}%`);
  const lines = [
    "| model | slice set | rows | schema OK | pointer precision | pointer recall | value-exact recall | negatives clean | decoys exact | false PASS | timeouts |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  for (const r of reports) {
    // one row per base, but the study's real repos as one "real:*" row (the full list is in the JSON)
    const rows = Object.entries(r.by_base).filter(([k]) => !k.startsWith("real:") || k === "real:*");
    for (const [name, s] of [["all", r.overall] as const, ...rows]) {
      lines.push(`| ${r.model} | ${name} | ${s.rows} | ${f(s.valid_schema_pct)} | ${f(s.pointer_precision_pct)} | ${f(s.pointer_recall_pct)} | ${f(s.value_exact_recall_pct)} | ${f(s.neg_clean_pct)} | ${f(s.decoy_exact_pct)} | ${s.false_pass_count} | ${s.timeouts} |`);
    }
  }
  return lines.join("\n") + "\n";
}
