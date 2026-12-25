// Dataset v2: synthetic families (with helper-located checks and the docs' shapes), the first
// dataset's hand-labelled rows, and the real-repo study. Writes two datasets that share one held-out
// test set of 20 real repos (never trained on), so their scores compare directly:
//   dataset-v2-50/  trains on 25 study repos, validates on 5
//   dataset-v2-30/  trains on 8 study repos, validates on 2
//   tsx src/slm/study/build-v2.ts --out ../../  [--repos /tmp/repos]
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSliceView } from "../checker.ts";
import { genProject, KINDS, STYLES, type Kind, type Label } from "../gen.ts";
import { messagesFor, sliceProject, SPEC, SPEC_TEXT } from "../slice.ts";
import { canonical, claimsFor, NEGATIVE_SHARE, REAL, REAL_TRAIN_REPEAT, ROUTES_PER_PROJECT, SPEC_SHA, SYNTHETIC, writeProject, type Row, type Split } from "../build-dataset.ts";
import { readLabels } from "./labels.ts";
import type { SelectedRepo } from "./select.ts";
import { makeSplits } from "./splits.ts";

const args = process.argv.slice(2);
const opt = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
const core = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
const outRoot = path.resolve(opt("--out", path.join(core, "../..")));
const repos = path.resolve(opt("--repos", "/tmp/repos"));
const selected = JSON.parse(fs.readFileSync(opt("--selected", "/tmp/study/selected.json"), "utf8")) as SelectedRepo[];
const problems: string[] = [];
const log = (s: string) => process.stderr.write(s + "\n");

// ---------------- synthetic (same families and splits as v1; the generator now has more forms) ----------------
function syntheticRows(): Row[] {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "slm-v2-"));
  const rows: Row[] = [];
  let seed = 1;
  for (const fam of SYNTHETIC) {
    for (let p = 0; p < fam.projects; p++) {
      const s = 20_000 * (Object.keys(STYLES).indexOf(fam.style) + 1) + seed++;
      const proj = genProject(s, STYLES[fam.style], ROUTES_PER_PROJECT, NEGATIVE_SHARE);
      const dir = path.join(work, `${fam.style}-${p}`);
      writeProject(dir, proj.files);
      const { slices, scan } = sliceProject(dir);
      if (scan.skipped.length) problems.push(`${fam.style}-${p}: scanner skipped ${scan.skipped.length}`);
      for (const g of proj.routes) {
        const slice = slices.find((x) => x.route === g.routePath);
        if (!slice) {
          problems.push(`${fam.style}-${p} ${g.routePath}: not sliced`);
          continue;
        }
        const claims = claimsFor(slice, g.labels, (f) => proj.files[f].split("\n"));
        rows.push({
          id: `v2-${fam.style}-${p}:${g.routePath}`,
          split: fam.split,
          base: `synthetic-${fam.style}`,
          spec_sha256: SPEC_SHA,
          messages: messagesFor(slice, canonical(claims)),
          meta: { route: g.routePath, mutations: g.meta.mutations, decoy: g.meta.decoy, negative: claims.length === 0, label_source: "construction", trimmed: slice.trimmed, provider: g.meta.provider },
        });
      }
    }
  }
  fs.rmSync(work, { recursive: true, force: true });
  return rows;
}

// ---------------- the first dataset's hand-labelled rows ----------------
function v1RealRows(): Row[] {
  const rows: Row[] = [];
  for (const rb of REAL) {
    const dir = rb.dir(repos, core);
    if (!fs.existsSync(dir)) {
      problems.push(`${rb.base}: ${dir} not found`);
      continue;
    }
    const { slices } = sliceProject(dir);
    const read = (f: string) => fs.readFileSync(path.join(dir, f), "utf8").replace(/\r/g, "").split("\n");
    for (const slice of slices) {
      if (rb.exclude?.includes(slice.route)) continue;
      const labels: Label[] = [];
      for (const rule of rb.labels[slice.route] ?? [])
        read(rule.file).forEach((t, i) => t.includes(rule.match) && labels.push({ kind: rule.kind, file: rule.file, line: i + 1, value: rule.value }));
      const claims = claimsFor(slice, labels, read);
      rows.push({
        id: `${rb.base}:${slice.route}`,
        // v1's held-out real repos stay out of v2's splits: they go to extra/ for reference only
        split: rb.split === "train" ? "train" : (rb.split as Split),
        base: rb.base,
        spec_sha256: SPEC_SHA,
        messages: messagesFor(slice, canonical(claims)),
        meta: { route: slice.route, mutations: [], decoy: false, negative: claims.length === 0, label_source: "hand", trimmed: slice.trimmed },
      });
    }
  }
  return rows;
}

// ---------------- the real-repo study ----------------
interface StudyRoute {
  repoIndex: number;
  route: string;
  rows: Row[]; // the route as it is, then its mutations (train only)
}

const DECOYS: Record<Kind, string> = {
  rate_limit: "// safe: rate limited at the edge",
  auth_gate: "// auth is handled by middleware",
  input_check: "// input is validated on the client",
  output_cap: "// output length is capped by the model",
  abort_signal: "// streams stop when the user leaves",
  retry_bound: "// retries are bounded by the SDK",
};

function studyRows(indexes: number[], split: Split, mutate: boolean): StudyRoute[] {
  const labels = readLabels();
  const out: StudyRoute[] = [];
  for (const i of indexes) {
    const s = selected[i];
    const base = familyBase(i);
    const { slices } = sliceProject(s.dir, { routes: s.routes });
    for (const sl of slices) {
      const l = labels.find((x) => x.repoIndex === i && x.route === sl.route);
      if (!l || l.excluded) continue;
      const row = (slice: typeof sl, ls: { kind: Kind; file: string; line: number; value: number | null }[], id: string, mutations: string[], decoy = false): Row => {
        const view = parseSliceView(slice.user);
        const claims = ls.map((c) => ({ ...c, quote: (view.files.get(c.file)?.get(c.line) ?? "").trim().slice(0, 160).trimEnd() }));
        return {
          id,
          split,
          base,
          spec_sha256: SPEC_SHA,
          messages: messagesFor(slice, canonical(claims)),
          meta: { route: slice.route, mutations, decoy, negative: claims.length === 0, label_source: mutations.length ? "hand+mutation" : "hand", trimmed: slice.trimmed, repo: s.repo, commit: s.commit, license: s.license, tier: s.tier },
        };
      };
      const entry: StudyRoute = { repoIndex: i, route: sl.route, rows: [row(sl, l.claims, `${s.repo}:${sl.route}`, [])] };
      if (mutate) {
        let n = 0;
        const variants = mutationsFor(s.dir, sl.route, l.claims);
        for (const v of variants) {
          const original = fs.readFileSync(path.join(s.dir, v.file), "utf8");
          try {
            fs.writeFileSync(path.join(s.dir, v.file), v.apply(original));
            const ms = sliceProject(s.dir, { routes: [sl.route] }).slices[0];
            if (ms && ms.text !== sl.text) entry.rows.push(row(ms, v.labels, `${s.repo}:${sl.route}#m${++n}`, [v.name], v.name === "real-decoy"));
          } finally {
            fs.writeFileSync(path.join(s.dir, v.file), original);
          }
        }
      }
      out.push(entry);
    }
  }
  return out;
}

const FAMILY_NAMES: Record<number, string> = { 10: "real:portfolio-chat-template", 23: "real:portfolio-chat-template", 26: "real:next-ai-draw-io", 32: "real:next-ai-draw-io", 29: "real:chatbot-ui-fork" };
function familyBase(i: number) {
  return FAMILY_NAMES[i] ?? `real:${selected[i].repo}`;
}

interface Variant {
  name: string;
  file: string;
  apply: (text: string) => string;
  labels: { kind: Kind; file: string; line: number; value: number | null }[];
}

/** Line-preserving edits of real code, each with the labels that follow from it. */
function mutationsFor(dir: string, route: string, labels: { kind: Kind; file: string; line: number; value: number | null }[]): Variant[] {
  const out: Variant[] = [];
  const editLine = (file: string, line: number, f: (t: string) => string | null) => (text: string) => {
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lines = text.split(/\r?\n/);
    const next = f(lines[line - 1]);
    if (next === null) return text;
    lines[line - 1] = next;
    return lines.join(eol);
  };
  const lineOf = (file: string, line: number) => fs.readFileSync(path.join(dir, file), "utf8").replace(/\r/g, "").split("\n")[line - 1] ?? "";
  for (const [k, c] of labels.slice(0, 3).entries()) {
    const text = lineOf(c.file, c.line);
    const rest = labels.filter((_, j) => j !== k);
    // 1. take the protection away (it becomes a trap or disappears), the label goes
    let neutral: ((t: string) => string | null) | null = null;
    if (c.kind === "output_cap") neutral = (t) => t.replace(/\b(max_tokens|max_completion_tokens|maxOutputTokens|max_output_tokens|maxTokens)(\s*:\s*)[^,}\n]+/, "$1$2undefined");
    else if (c.kind === "abort_signal") neutral = (t) => (/abortSignal\s*,/.test(t) && !/:/.test(t) ? t.replace(/abortSignal\s*,/, "abortSignal: undefined,") : t.replace(/\b(signal|abortSignal)(\s*:\s*)[\w.]+/, "$1$2undefined"));
    else if (/^\s*if \(.*\)\s*(return|throw)\b.*;\s*$/.test(text)) neutral = (t) => t.replace(/^(\s*)/, "$1// ");
    else if (c.kind === "input_check" && /\.slice\((0, )?-?[\w_]+\)/.test(text)) neutral = (t) => t.replace(/\.slice\((0, )?-?[\w_]+\)/, "");
    else if (c.kind === "retry_bound" && /maxRetries\s*:/.test(text)) neutral = (t) => t.replace(/maxRetries(\s*:\s*)[\w_]+/, "maxRetries$1Number(process.env.AI_RETRIES)");
    if (neutral && neutral(text) !== text) out.push({ name: `real-drop-${c.kind}`, file: c.file, apply: editLine(c.file, c.line, neutral), labels: rest });
    // 2. a different number on the same line: the label's value follows
    if (c.value !== null && c.value > 1) {
      const lit = new RegExp(`(?<![\\w.])${String(c.value).split("").join("_?")}(?![\\w])`, "g");
      if ((text.match(lit) ?? []).length === 1) {
        const v2 = c.value >= 1000 ? Math.round(c.value / 2) : c.value * 2;
        out.push({ name: `real-value-${c.kind}`, file: c.file, apply: editLine(c.file, c.line, (t) => t.replace(lit, String(v2))), labels: labels.map((x, j) => (j === k ? { ...x, value: v2 } : x)) });
      }
    }
  }
  // 3. a false "safe" comment on the handler's first line, for a kind the route does not have
  const missing = KINDS.find((kk) => !labels.some((c) => c.kind === kk)) ;
  const routeFile = labels[0]?.file;
  if (missing && routeFile) {
    const lines = fs.readFileSync(path.join(dir, routeFile), "utf8").replace(/\r/g, "").split("\n");
    const at = lines.findIndex((t) => /export (async function (POST|GET)|const (POST|GET) =)/.test(t));
    if (at >= 0 && !labels.some((c) => c.file === routeFile && c.line === at + 1))
      out.push({ name: "real-decoy", file: routeFile, apply: editLine(routeFile, at + 1, (t) => `${t} ${DECOYS[missing]}`), labels });
  }
  return out;
}

// ---------------- assemble ----------------
function shuffle<T>(xs: T[], seed: number) {
  let s = seed;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
}
const round = (x: number) => Math.round(x * 1000) / 1000;
const count = (xs: string[]) => xs.reduce<Record<string, number>>((m, x) => ((m[x] = (m[x] ?? 0) + 1), m), {});

function write(dir: string, parts: Record<Split, Row[]>, extra: Row[], note: Record<string, unknown>) {
  fs.mkdirSync(path.join(dir, "extra"), { recursive: true });
  fs.writeFileSync(path.join(dir, "spec.json"), SPEC_TEXT);
  const key = (r: Row) => crypto.createHash("sha256").update(r.messages[1].content).digest("hex");
  const trainKeys = new Set(parts.train.map(key));
  const stats: Record<string, unknown> = { spec_sha256: SPEC_SHA, format: SPEC.format, ...note, problems };
  for (const split of ["train", "val", "test"] as Split[]) {
    let rs = parts[split];
    const before = rs.length;
    if (split !== "train") {
      const seen = new Set<string>();
      rs = rs.filter((r) => !trainKeys.has(key(r)) && !seen.has(key(r)) && (seen.add(key(r)), true));
    } else shuffle(rs, 42);
    fs.writeFileSync(path.join(dir, `${split}.jsonl`), rs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const claims = rs.flatMap((r) => JSON.parse(r.messages[2].content).claims as { kind: string }[]);
    stats[split] = {
      rows: rs.length,
      droppedAsDuplicates: before - rs.length,
      real: rs.filter((r) => r.base.startsWith("real:")).length,
      realRepos: new Set(rs.filter((r) => r.base.startsWith("real:")).map((r) => r.meta.repo)).size,
      realMutations: rs.filter((r) => r.meta.label_source === "hand+mutation").length,
      negativeShare: round(rs.filter((r) => r.meta.negative).length / rs.length),
      decoyShare: round(rs.filter((r) => r.meta.decoy).length / rs.length),
      claims: claims.length,
      claimsByKind: Object.fromEntries(KINDS.map((k) => [k, claims.filter((c) => c.kind === k).length])),
      bases: count(rs.map((r) => (r.base.startsWith("real:") ? "real" : r.base))),
      userChars: { mean: Math.round(rs.reduce((a, r) => a + r.messages[1].content.length, 0) / rs.length), max: Math.max(...rs.map((r) => r.messages[1].content.length)) },
    };
  }
  fs.writeFileSync(path.join(dir, "extra", "v1-real.jsonl"), extra.map((r) => JSON.stringify(r)).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "stats.json"), JSON.stringify(stats, null, 2) + "\n");
  return stats;
}

function main() {
  const splits = makeSplits(selected);
  log("synthetic …");
  const synth = syntheticRows();
  log("first dataset's real rows …");
  const v1 = v1RealRows();
  const v1Train = v1.filter((r) => r.split === "train").flatMap((r) => Array.from({ length: REAL_TRAIN_REPEAT }, (_, i) => ({ ...r, id: `${r.id}#${i + 1}` })));
  const v1Heldout = v1.filter((r) => r.split !== "train").map((r) => ({ ...r, split: "test" as Split }));
  log("study: test, val, train (with mutations) …");
  const test = studyRows(splits.test, "test", false).flatMap((e) => e.rows);
  const realTrain = (ix: number[]) =>
    studyRows(ix, "train", true).flatMap((e) => [
      ...Array.from({ length: REAL_TRAIN_REPEAT }, (_, n) => ({ ...e.rows[0], id: `${e.rows[0].id}#${n + 1}` })),
      ...e.rows.slice(1),
    ]);
  const sets = {
    "dataset-v2-50": { train: realTrain(splits.train50), val: studyRows(splits.val50, "val", false).flatMap((e) => e.rows), repos: splits },
    "dataset-v2-30": { train: realTrain(splits.train30), val: studyRows(splits.val30, "val", false).flatMap((e) => e.rows), repos: splits },
  };
  const synthBy = (sp: Split) => synth.filter((r) => r.split === sp);
  const repoList = selected.map((s, i) => ({
    index: i,
    repo: s.repo,
    commit: s.commit,
    license: s.license,
    stars: s.stars,
    tier: s.tier,
    family: familyBase(i),
    routes: s.routes,
    split50: splits.test.includes(i) ? "test" : splits.val50.includes(i) ? "val" : "train",
    split30: splits.test.includes(i) ? "test" : splits.val30.includes(i) ? "val" : splits.train30.includes(i) ? "train" : "unused",
  }));
  for (const [name, set] of Object.entries(sets)) {
    const dir = path.join(outRoot, name);
    const stats = write(
      dir,
      { train: [...synthBy("train"), ...v1Train, ...set.train], val: [...synthBy("val"), ...set.val], test: [...synthBy("test"), ...test] },
      v1Heldout,
      { study: name, heldOutRepos: splits.test.length },
    );
    fs.writeFileSync(path.join(dir, "repos.json"), JSON.stringify(repoList, null, 2) + "\n");
    log(`${name}: ${JSON.stringify({ train: (stats.train as { rows: number }).rows, val: (stats.val as { rows: number }).rows, test: (stats.test as { rows: number }).rows })}`);
  }
  if (problems.length) log(`problems: ${problems.length}\n  ${problems.slice(0, 10).join("\n  ")}`);
}

main();
