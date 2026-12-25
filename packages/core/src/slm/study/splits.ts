// Real-repo study, step 3: split repos (never routes) so no family spans two splits.
// One held-out test set of 20 repos (10 popular, 10 small) is shared by both studies, so their
// scores compare directly; the 50-study trains on 25 repos and validates on 5, the 30-study on 8 and 2.
import fs from "node:fs";
import type { SelectedRepo } from "./select.ts";

/** Near-copies (same template, or a fork by another name): always in the same split. */
export const FAMILIES: number[][] = [
  [10, 23], // the same portfolio-chat template
  [26, 32], // next-ai-draw-io and a copy of it
  [29], // a fork of chatbot-ui (the first dataset's real test repo): training only
];
const TRAIN_ONLY = new Set([10, 23, 26, 32, 29]);

export interface Splits {
  test: number[];
  train50: number[];
  val50: number[];
  train30: number[];
  val30: number[];
}

function shuffle<T>(xs: T[], seed: number): T[] {
  let s = seed;
  const r = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const a = [...xs];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

export function makeSplits(sel: SelectedRepo[], seed = 2026): Splits {
  const idx = sel.map((_, i) => i);
  const free = idx.filter((i) => !TRAIN_ONLY.has(i));
  const pick = (tier: string, n: number) => shuffle(free.filter((i) => sel[i].tier === tier), seed + n).slice(0, n);
  const test = [...pick("popular", 10), ...pick("small", 10)].sort((a, b) => a - b);
  const rest = shuffle(idx.filter((i) => !test.includes(i)), seed + 1);
  // keep families together: place family members next to each other, train first
  const fam = rest.filter((i) => TRAIN_ONLY.has(i));
  const others = rest.filter((i) => !TRAIN_ONLY.has(i));
  const val50 = others.slice(0, 5).sort((a, b) => a - b);
  const train50 = [...fam, ...others.slice(5)].sort((a, b) => a - b);
  // the 30-study: a subset of the 50-study's repos, same test set
  const val30 = val50.slice(0, 2);
  const train30 = shuffle(others.slice(5), seed + 3).slice(0, 8).sort((a, b) => a - b);
  return { test, train50, val50, train30, val30 };
}

if (process.argv[1]?.endsWith("splits.ts")) {
  const sel = JSON.parse(fs.readFileSync(process.argv[2] ?? "/tmp/study/selected.json", "utf8")) as SelectedRepo[];
  const s = makeSplits(sel);
  const tiers = (xs: number[]) => xs.map((i) => sel[i].tier[0]).join("");
  for (const [k, v] of Object.entries(s)) console.log(k.padEnd(8), v.length, tiers(v), v.join(","));
  const overlap = s.test.filter((i) => s.train50.includes(i) || s.val50.includes(i));
  console.log("test overlap", overlap.length);
  fs.writeFileSync(process.argv[3] ?? "/tmp/study/splits.json", JSON.stringify(s, null, 2));
}
