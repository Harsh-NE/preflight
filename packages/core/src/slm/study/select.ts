// Real-repo study, step 1: pick repos from the search pool, clone each at a pinned commit, keep
// those whose AI routes the slicer reaches, and skip near-copies of a repo already taken (template
// clones would leak test answers into training).
//   tsx src/slm/study/select.ts --pool /tmp/study/pool.json --work /tmp/study/repos --want 50 --out /tmp/study/selected.json
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sliceProject } from "../slice.ts";

interface PoolRepo {
  full_name: string;
  stars: number;
  license: string;
  pushed_at: string;
  default_branch: string;
}

export interface SelectedRepo {
  repo: string;
  commit: string;
  license: string;
  stars: number;
  tier: "popular" | "small";
  dir: string;
  routes: string[];
  /** AI routes found before the cap. */
  routesFound: number;
}

const MAX_ROUTES = 8;
/** Repos from the first dataset: never in this study. */
const EXCLUDE = new Set(["vercel/ai-chatbot", "vercel/chatbot", "mckaywrigley/chatbot-ui"]);

function arg(k: string, d: string) {
  const a = process.argv.indexOf(k);
  return a > 0 ? process.argv[a + 1] : d;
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

/** Whitespace- and comment-insensitive fingerprint of a slice's code lines. */
function fingerprint(text: string): string {
  const code = text
    .split("\n")
    .filter((l) => !l.startsWith("=== ") && l !== "...")
    .map((l) => l.replace(/^\d+\| /, "").replace(/\/\/.*$/, "").replace(/\s+/g, ""))
    .filter(Boolean)
    .join("\n");
  return crypto.createHash("sha1").update(code).digest("hex");
}

function main() {
  const pool = JSON.parse(fs.readFileSync(arg("--pool", "/tmp/study/pool.json"), "utf8")) as PoolRepo[];
  const work = arg("--work", "/tmp/study/repos");
  const want = Number(arg("--want", "50"));
  const out = arg("--out", "/tmp/study/selected.json");
  fs.mkdirSync(work, { recursive: true });
  // half from popular repos (10+ stars), half from small ones (0-9): "good" and "quick demo" code both
  const popular = shuffle(pool.filter((p) => p.stars >= 10 && !EXCLUDE.has(p.full_name.toLowerCase())), 7);
  const small = shuffle(pool.filter((p) => p.stars < 10 && !EXCLUDE.has(p.full_name.toLowerCase())), 11);
  const order: PoolRepo[] = [];
  for (let i = 0; i < Math.max(popular.length, small.length); i++) {
    if (popular[i]) order.push(popular[i]);
    if (small[i]) order.push(small[i]);
  }
  const selected: SelectedRepo[] = fs.existsSync(out) ? JSON.parse(fs.readFileSync(out, "utf8")) : [];
  const seenPrints = new Map<string, string>();
  const tried = new Set(selected.map((s) => s.repo));
  const log = (s: string) => process.stderr.write(s + "\n");
  for (const s of selected) for (const sl of sliceProject(s.dir, { routes: s.routes }).slices) seenPrints.set(fingerprint(sl.text), s.repo);
  const tiers = () => ({ popular: selected.filter((s) => s.tier === "popular").length, small: selected.filter((s) => s.tier === "small").length });
  for (const p of order) {
    if (selected.length >= want) break;
    if (tried.has(p.full_name)) continue;
    tried.add(p.full_name);
    const tier = p.stars >= 10 ? "popular" : "small";
    // keep the two tiers balanced while both still have candidates
    if (tiers()[tier] >= Math.ceil(want / 2) && order.some((o) => !tried.has(o.full_name) && (o.stars >= 10 ? "popular" : "small") !== tier)) continue;
    const dir = path.join(work, p.full_name.replace("/", "__"));
    try {
      if (!fs.existsSync(path.join(dir, ".git"))) {
        fs.rmSync(dir, { recursive: true, force: true });
        execFileSync("git", ["clone", "-q", "--depth", "1", "--single-branch", `https://github.com/${p.full_name}`, dir], { timeout: 120_000, stdio: "ignore" });
      }
      const commit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"]).toString().trim();
      const { slices } = sliceProject(dir);
      if (!slices.length) {
        log(`skip ${p.full_name}: no AI route the slicer reaches`);
        continue;
      }
      const chosen = [...slices].sort((a, b) => (a.route < b.route ? -1 : 1)).slice(0, MAX_ROUTES);
      const prints = chosen.map((s) => fingerprint(s.text));
      const dup = prints.filter((f) => seenPrints.has(f));
      if (dup.length * 2 >= prints.length) {
        log(`skip ${p.full_name}: near-copy of ${seenPrints.get(dup[0])}`);
        continue;
      }
      for (const f of prints) seenPrints.set(f, p.full_name);
      selected.push({ repo: p.full_name, commit, license: p.license, stars: p.stars, tier, dir, routes: chosen.map((s) => s.route), routesFound: slices.length });
      fs.writeFileSync(out, JSON.stringify(selected, null, 2));
      log(`take ${p.full_name} (${tier}, ${p.stars}★, ${p.license}) ${chosen.length}/${slices.length} routes  [${selected.length}/${want}]`);
    } catch (e) {
      log(`skip ${p.full_name}: ${(e as Error).message.split("\n")[0].slice(0, 100)}`);
    }
  }
  log(`selected ${selected.length}: ${JSON.stringify(tiers())}`);
}

main();
