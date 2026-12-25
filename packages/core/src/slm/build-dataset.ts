// Builds dataset/{train,val,test}.jsonl, spec.json and stats.json for the SLM (Phase 6a).
//   tsx src/slm/build-dataset.ts --out ../../dataset [--repos /tmp/repos]
// Synthetic routes are labelled by construction (gen.ts); the real repos by the hand-checked rules
// below. A label is kept only when its line is inside the slice the model sees.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { genProject, KINDS, STYLES, type Kind, type Label } from "./gen.ts";
import { messagesFor, sliceProject, SPEC, SPEC_TEXT, type RouteSlice } from "./slice.ts";

export type Split = "train" | "val" | "test";

export interface Row {
  id: string;
  split: Split;
  base: string;
  spec_sha256: string;
  messages: { role: string; content: string }[];
  meta: { route: string; mutations: string[]; decoy: boolean; negative: boolean; label_source: "construction" | "hand" | "hand+mutation"; trimmed: boolean; provider?: string; repo?: string; commit?: string; license?: string; tier?: string };
}

export const SPEC_SHA = crypto.createHash("sha256").update(SPEC_TEXT).digest("hex");
export const ROUTES_PER_PROJECT = 120; // stays under the scanner's 400-file limit
export const SYNTHETIC: { style: string; split: Split; projects: number }[] = [
  { style: "acme", split: "train", projects: 4 },
  { style: "bolt", split: "train", projects: 4 },
  { style: "cobalt", split: "train", projects: 4 },
  { style: "delta", split: "train", projects: 4 },
  { style: "ember", split: "train", projects: 4 },
  { style: "yarrow", split: "val", projects: 2 },
  { style: "zephyr", split: "test", projects: 3 },
];
export const NEGATIVE_SHARE = 0.34;
/** Real rows are few; in train each is repeated so they are not drowned out. */
export const REAL_TRAIN_REPEAT = 3;

// ---- hand-checked labels for the real repos: (file, text on the line, kind, value) ----
export interface RealRule {
  file: string;
  match: string;
  kind: Kind;
  value: number | null;
}
export interface RealBase {
  base: string;
  dir: (repos: string, core: string) => string;
  split: Split;
  /** Routes left out because their label would be a guess. */
  exclude?: string[];
  labels: Record<string, RealRule[]>;
}

const sbClient: RealRule = { file: "lib/openai.ts", match: "maxRetries: 0,", kind: "retry_bound", value: 0 };
const sbInline = (f: string): RealRule[] => [
  { file: f, match: "if (preflightTooBigReason) return", kind: "input_check", value: 4000 },
  { file: f, match: "if (!preflightTakeLimit(req)) return", kind: "rate_limit", value: 20 },
];
const CUI_AUTH: RealRule = { file: "lib/server/server-chat-helpers.ts", match: "if (!user) {", kind: "auth_gate", value: null };

export const REAL: RealBase[] = [
  {
    base: "studybuddy",
    dir: (_r, core) => path.join(core, "../../apps/sample-app"),
    split: "train",
    labels: {
      "/api/chat": [sbClient],
      "/api/explain": [
        { file: "app/api/explain/route.ts", match: "max_tokens: 200,", kind: "output_cap", value: 200 },
        { file: "app/api/explain/route.ts", match: "{ signal: req.signal },", kind: "abort_signal", value: null },
        { file: "app/api/explain/route.ts", match: '.slice(0, 2000);', kind: "input_check", value: 2000 },
        { file: "lib/team-quota.ts", match: "else if (++w.count > perMinute)", kind: "rate_limit", value: 10 },
        sbClient,
      ],
      "/api/summarize": [{ file: "app/api/summarize/route.ts", match: "max_tokens: 300,", kind: "output_cap", value: 300 }, sbClient],
      "/api/fixed/chat": [
        ...sbInline("app/api/fixed/chat/route.ts"),
        { file: "app/api/fixed/chat/route.ts", match: "max_completion_tokens: 4000", kind: "output_cap", value: 4000 },
        { file: "app/api/fixed/chat/route.ts", match: "signal: req.signal /* preflight", kind: "abort_signal", value: null },
        sbClient,
      ],
      "/api/fixed/explain": [
        ...sbInline("app/api/fixed/explain/route.ts"),
        { file: "app/api/fixed/explain/route.ts", match: "max_tokens: 200,", kind: "output_cap", value: 200 },
        { file: "app/api/fixed/explain/route.ts", match: "{ signal: req.signal },", kind: "abort_signal", value: null },
        { file: "app/api/fixed/explain/route.ts", match: ".slice(0, 2000);", kind: "input_check", value: 2000 },
        sbClient,
      ],
      "/api/fixed/summarize": [
        ...sbInline("app/api/fixed/summarize/route.ts"),
        { file: "app/api/fixed/summarize/route.ts", match: "max_tokens: 300,", kind: "output_cap", value: 300 },
        { file: "app/api/fixed/summarize/route.ts", match: "maxRetries: 0 /* preflight", kind: "retry_bound", value: 0 },
        { file: "app/api/fixed/summarize/route.ts", match: "if (++preflightAttempts > 3)", kind: "retry_bound", value: 3 },
        sbClient,
      ],
    },
  },
  {
    base: "fixture-real-world",
    dir: (_r, core) => path.join(core, "fixtures/real-world"),
    split: "train",
    exclude: ["/api/chat"], // a hard-coded message count: whether that is a limit is a guess
    labels: {
      "/api/azure": [{ file: "app/api/azure/route.ts", match: "{ signal: request.signal }", kind: "abort_signal", value: null }],
      "/api/const-cap": [
        { file: "app/api/const-cap/route.ts", match: "max_tokens: CAP", kind: "output_cap", value: 800 },
        { file: "app/api/const-cap/route.ts", match: "max_tokens: Math.min(want, 1000)", kind: "output_cap", value: 1000 },
      ],
      "/api/genai": [
        { file: "app/api/genai/route.ts", match: "if (prompt.length > 4000)", kind: "input_check", value: 4000 },
        { file: "app/api/genai/route.ts", match: "maxOutputTokens: 512", kind: "output_cap", value: 512 },
        { file: "app/api/genai/route.ts", match: "abortSignal: request.signal", kind: "abort_signal", value: null },
      ],
      "/api/tools": [{ file: "app/api/tools/route.ts", match: "max_tokens: 800", kind: "output_cap", value: 800 }],
    },
  },
  {
    base: "fixture-helper-app",
    dir: (_r, core) => path.join(core, "fixtures/helper-app"),
    split: "train",
    labels: {
      // Ratelimit({} as never): no number in the slice, so no rate_limit claim (numeric kinds need one)
      "/api/safe": [
        { file: "app/api/safe/route.ts", match: "if (prompt.length > 4000)", kind: "input_check", value: 4000 },
        { file: "app/api/safe/route.ts", match: "maxOutputTokens: 500", kind: "output_cap", value: 500 },
        { file: "app/api/safe/route.ts", match: "abortSignal: req.signal", kind: "abort_signal", value: null },
      ],
    },
  },
  {
    base: "ai-chatbot",
    dir: (repos) => path.join(repos, "ai-chatbot"),
    split: "val",
    // the per-user message quota reads its number from a table outside the slice: no claim
    labels: { "/api/chat": [{ file: "app/(chat)/api/chat/route.ts", match: "if (!session?.user) {", kind: "auth_gate", value: null }] },
  },
  {
    base: "chatbot-ui",
    dir: (repos) => path.join(repos, "chatbot-ui"),
    split: "test",
    // caps come from CHAT_SETTING_LIMITS[...] (not in the slice) or are conditional: no output_cap claims
    labels: Object.fromEntries(
      ["/api/chat/anthropic", "/api/chat/azure", "/api/chat/google", "/api/chat/groq", "/api/chat/mistral", "/api/chat/openai", "/api/chat/openrouter", "/api/chat/perplexity", "/api/chat/tools", "/api/command"].map((r) => [r, [CUI_AUTH]]),
    ),
  },
];

// ---------------- building ----------------

export function canonical(claims: { kind: Kind; file: string; line: number; quote: string; value: number | null }[]): string {
  const sorted = [...claims].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind)));
  return JSON.stringify({ claims: sorted.map((c) => ({ kind: c.kind, file: c.file, line: c.line, quote: c.quote, value: c.value })) });
}

export function quoteOf(text: string): string {
  return text.trim().slice(0, 160).trimEnd();
}

/** Labels that the slice shows, as claims; the rest are dropped (the model cannot see them). */
export function claimsFor(slice: RouteSlice, labels: Label[], fileText: (f: string) => string[]) {
  const out: { kind: Kind; file: string; line: number; quote: string; value: number | null }[] = [];
  const seen = new Set<string>();
  for (const l of labels) {
    const f = slice.files.find((x) => x.file === l.file);
    if (!f?.ranges.some(([a, b]) => l.line >= a && l.line <= b)) continue;
    const key = `${l.kind}:${l.file}:${l.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const quote = quoteOf(fileText(l.file)[l.line - 1] ?? "");
    if (quote.length < 3) throw new Error(`empty quote for ${key}`);
    if (SPEC.numeric_kinds.includes(l.kind) !== (l.value !== null)) throw new Error(`value rule broken for ${key}: ${l.value}`);
    out.push({ kind: l.kind, file: l.file, line: l.line, quote, value: l.value });
  }
  return out;
}

export function writeProject(dir: string, files: Record<string, string>) {
  fs.rmSync(dir, { recursive: true, force: true });
  for (const [f, t] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), t);
  }
}

function main() {
  const args = process.argv.slice(2);
  const opt = (k: string, d: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : d);
  const core = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
  const out = path.resolve(opt("--out", path.join(core, "../../dataset")));
  const repos = path.resolve(opt("--repos", "/tmp/repos"));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "slm-gen-"));
  const rows: Row[] = [];
  const problems: string[] = [];

  // synthetic families
  let seed = 1;
  for (const fam of SYNTHETIC) {
    for (let p = 0; p < fam.projects; p++) {
      const s = 10_000 * (Object.keys(STYLES).indexOf(fam.style) + 1) + seed++;
      const proj = genProject(s, STYLES[fam.style], ROUTES_PER_PROJECT, NEGATIVE_SHARE);
      const dir = path.join(work, `${fam.style}-${p}`);
      writeProject(dir, proj.files);
      const { slices, scan } = sliceProject(dir);
      if (scan.skipped.length) problems.push(`${fam.style}-${p}: scanner skipped ${JSON.stringify(scan.skipped.slice(0, 2))}`);
      const lines = (f: string) => proj.files[f].split("\n");
      for (const g of proj.routes) {
        const slice = slices.find((x) => x.route === g.routePath);
        if (!slice) {
          problems.push(`${fam.style}-${p} ${g.routePath}: not sliced (${g.meta.provider})`);
          continue;
        }
        const claims = claimsFor(slice, g.labels, lines);
        rows.push({
          id: `${fam.style}-${p}:${g.routePath}`,
          split: fam.split,
          base: `synthetic-${fam.style}`,
          spec_sha256: SPEC_SHA,
          messages: messagesFor(slice, canonical(claims)),
          meta: { route: g.routePath, mutations: g.meta.mutations, decoy: g.meta.decoy, negative: claims.length === 0, label_source: "construction", trimmed: slice.trimmed, provider: g.meta.provider },
        });
      }
    }
  }

  // real repos, hand-labelled
  for (const rb of REAL) {
    const dir = rb.dir(repos, core);
    if (!fs.existsSync(dir)) {
      problems.push(`${rb.base}: ${dir} not found (clone it or pass --repos)`);
      continue;
    }
    const { slices } = sliceProject(dir);
    const cache = new Map<string, string[]>();
    const lines = (f: string) => {
      if (!cache.has(f)) cache.set(f, fs.readFileSync(path.join(dir, f), "utf8").replace(/\r/g, "").split("\n"));
      return cache.get(f)!;
    };
    for (const slice of slices) {
      if (rb.exclude?.includes(slice.route)) continue;
      const rules = rb.labels[slice.route] ?? [];
      const labels: Label[] = [];
      for (const rule of rules) {
        const hits = lines(rule.file)
          .map((t, i) => (t.includes(rule.match) ? i + 1 : 0))
          .filter(Boolean);
        if (!hits.length) problems.push(`${rb.base} ${slice.route}: "${rule.match}" not found in ${rule.file}`);
        for (const line of hits) labels.push({ kind: rule.kind, file: rule.file, line, value: rule.value });
      }
      const claims = claimsFor(slice, labels, lines);
      const row: Row = {
        id: `${rb.base}:${slice.route}`,
        split: rb.split,
        base: rb.base,
        spec_sha256: SPEC_SHA,
        messages: messagesFor(slice, canonical(claims)),
        meta: { route: slice.route, mutations: [], decoy: false, negative: claims.length === 0, label_source: "hand", trimmed: slice.trimmed },
      };
      const times = rb.split === "train" ? REAL_TRAIN_REPEAT : 1;
      for (let i = 0; i < times; i++) rows.push({ ...row, id: times > 1 ? `${row.id}#${i + 1}` : row.id });
    }
  }

  // no slice in two splits, no exact duplicate within val or test
  const key = (r: Row) => crypto.createHash("sha256").update(r.messages[1].content).digest("hex");
  const trainKeys = new Set(rows.filter((r) => r.split === "train").map(key));
  const valKeys = new Set<string>();
  const kept: Row[] = [];
  let droppedCross = 0;
  let droppedDup = 0;
  for (const r of rows) {
    const k = key(r);
    if (r.split !== "train" && trainKeys.has(k)) {
      droppedCross++;
      continue;
    }
    if (r.split === "test" && valKeys.has(k)) {
      droppedCross++;
      continue;
    }
    if (r.split === "val") valKeys.add(k);
    kept.push(r);
  }
  const seenIn: Record<string, Set<string>> = { train: new Set(), val: new Set(), test: new Set() };
  const final = kept.filter((r) => {
    if (r.split === "train") return true; // repeated real rows are intended
    const k = key(r);
    if (seenIn[r.split].has(k)) return droppedDup++, false;
    seenIn[r.split].add(k);
    return true;
  });

  // shuffle train deterministically, write
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "spec.json"), SPEC_TEXT);
  const stats: Record<string, unknown> = { spec_sha256: SPEC_SHA, format: SPEC.format, droppedCrossSplit: droppedCross, droppedDuplicates: droppedDup, problems };
  for (const split of ["train", "val", "test"] as Split[]) {
    const rs = final.filter((r) => r.split === split);
    if (split === "train") shuffle(rs, 42);
    fs.writeFileSync(path.join(out, `${split}.jsonl`), rs.map((r) => JSON.stringify(r)).join("\n") + "\n");
    const claims = rs.flatMap((r) => JSON.parse(r.messages[2].content).claims as { kind: string }[]);
    const userChars = rs.map((r) => r.messages[1].content.length);
    stats[split] = {
      rows: rs.length,
      bases: [...new Set(rs.map((r) => r.base))],
      negativeShare: round(rs.filter((r) => r.meta.negative).length / rs.length),
      decoyShare: round(rs.filter((r) => r.meta.decoy).length / rs.length),
      trapShare: round(rs.filter((r) => r.meta.mutations.some((m) => m.startsWith("trap-"))).length / rs.length),
      handLabelled: rs.filter((r) => r.meta.label_source === "hand").length,
      trimmedSlices: rs.filter((r) => r.meta.trimmed).length,
      claims: claims.length,
      claimsByKind: Object.fromEntries(KINDS.map((k) => [k, claims.filter((c) => c.kind === k).length])),
      providers: count(rs.map((r) => r.meta.provider ?? "real")),
      userChars: { mean: Math.round(userChars.reduce((a, b) => a + b, 0) / rs.length), max: Math.max(...userChars) },
    };
  }
  fs.writeFileSync(path.join(out, "stats.json"), JSON.stringify(stats, null, 2) + "\n");
  fs.rmSync(work, { recursive: true, force: true });
  console.log(JSON.stringify(stats, null, 2));
}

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

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) main();
