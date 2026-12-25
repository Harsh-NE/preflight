// `preflight fix` (write the edits for review in the IDE), `preflight undo` and `preflight verify`.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { loadConfig } from "../config.ts";
import { scanProject } from "../discover/scan.ts";
import { runCheck, type CheckOptions } from "../check.ts";
import type { CheckReport } from "../types.ts";
import { planFixes, type FixPlan } from "./plan.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const stateDir = (project: string) => path.join(project, ".preflight");
const lastRunDir = (project: string) => path.join(stateDir(project), "last-run");

// ---------- remembered check runs ----------

/** The options `verify` needs to repeat a check (paths made absolute). */
export type SavedCheckOptions = Pick<CheckOptions, "cmd" | "url" | "control" | "configFile" | "envFile" | "timeoutMs" | "allowRemote" | "noScan" | "headers">;

export function saveLastCheck(project: string, options: SavedCheckOptions, report: CheckReport) {
  const dir = stateDir(path.resolve(project));
  fs.mkdirSync(dir, { recursive: true });
  const opts = { ...options, configFile: options.configFile && path.resolve(options.configFile), envFile: options.envFile && path.resolve(options.envFile) };
  fs.writeFileSync(path.join(dir, "last-check.json"), JSON.stringify({ savedAt: new Date().toISOString(), options: opts, report }, null, 2));
}

export function loadLastCheck(project: string): { savedAt: string; options: SavedCheckOptions; report: CheckReport } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(stateDir(path.resolve(project)), "last-check.json"), "utf8"));
  } catch {
    return null;
  }
}

// ---------- type checking ----------

export interface TsResult {
  ran: boolean;
  /** Why it did not run. */
  reason?: string;
  errors: { file: string; line: number; code: string; message: string }[];
}

export function typecheck(project: string): TsResult {
  if (!fs.existsSync(path.join(project, "tsconfig.json"))) return { ran: false, reason: "no tsconfig.json", errors: [] };
  let tsc: string;
  try {
    tsc = createRequire(path.join(project, "package.json")).resolve("typescript/bin/tsc");
  } catch {
    return { ran: false, reason: "TypeScript is not installed in the project", errors: [] };
  }
  const r = spawnSync(process.execPath, [tsc, "--noEmit", "-p", project], { cwd: project, encoding: "utf8", timeout: 180_000 });
  if (r.error) return { ran: false, reason: r.error.message, errors: [] };
  const errors: TsResult["errors"] = [];
  for (const l of `${r.stdout}\n${r.stderr}`.split(/\r?\n/)) {
    const m = /^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/.exec(l.trim());
    if (m) errors.push({ file: m[1].split(path.sep).join("/"), line: Number(m[2]), code: m[3], message: m[4] });
  }
  if (r.status !== 0 && !errors.length) return { ran: false, reason: (r.stdout + r.stderr).trim().split("\n").slice(-3).join(" ") || `tsc exited ${r.status}`, errors: [] };
  return { ran: true, errors };
}

const tsKey = (e: TsResult["errors"][number]) => `${e.file}|${e.code}|${e.message}`;
/** Errors in `after` that were not there before (line numbers ignored: edits move lines). */
export function newTsErrors(before: TsResult["errors"], after: TsResult["errors"]) {
  const left = new Map<string, number>();
  for (const e of before) left.set(tsKey(e), (left.get(tsKey(e)) ?? 0) + 1);
  return after.filter((e) => {
    const k = tsKey(e);
    const c = left.get(k) ?? 0;
    if (c > 0) {
      left.set(k, c - 1);
      return false;
    }
    return true;
  });
}

// ---------- git ----------

function gitDirty(project: string, files: string[]): { repo: boolean; dirty: string[] } {
  const r = spawnSync("git", ["status", "--porcelain", "--", ...files], { cwd: project, encoding: "utf8" });
  if (r.error || r.status !== 0) return { repo: false, dirty: [] };
  return { repo: true, dirty: r.stdout.split(/\r?\n/).filter(Boolean) };
}

// ---------- fix ----------

export interface FixOptions {
  project: string;
  configFile?: string;
  dryRun?: boolean;
  /** Write even when the files have uncommitted changes or no git repository is found. */
  force?: boolean;
  /** inline (default): limits written into each route; helper: a shared guard file + withPreflight(). */
  style?: "inline" | "helper";
  /** Skip the type check before and after (faster; verify still checks). */
  noTypecheck?: boolean;
  log?: (msg: string) => void;
}

export interface Manifest {
  createdAt: string;
  files: { path: string; created: boolean; beforeSha: string; afterSha: string }[];
  tsBaseline: TsResult;
  before: CheckReport | null;
  beforeSavedAt: string | null;
}

export interface FixResult {
  plan: FixPlan;
  written: string[];
  rolledBack: { file: string; errors: TsResult["errors"] }[];
  git: { repo: boolean; dirty: string[] };
  usedCheck: string | null;
  blocked?: string;
  ts: TsResult | null;
}

export async function runFix(opts: FixOptions): Promise<FixResult> {
  const project = path.resolve(opts.project);
  const log = opts.log ?? (() => {});
  const { config } = loadConfig(project, opts.configFile);
  const last = loadLastCheck(project);
  const scan = scanProject(project);
  const plan = planFixes(scan, last?.report ?? null, config, { style: opts.style });
  const targets = [...plan.files.keys(), ...(plan.guard ? [plan.guard.file] : [])];
  const res: FixResult = { plan, written: [], rolledBack: [], git: { repo: false, dirty: [] }, usedCheck: last?.savedAt ?? null, ts: null };
  if (!targets.length || opts.dryRun) return res;

  res.git = gitDirty(project, [...plan.files.keys()]);
  if (!opts.force && !res.git.repo) {
    res.blocked = "No git repository here, so your IDE's Source Control view cannot show the changes. Run `git init && git add -A && git commit -m baseline` first, or pass --force (then use `preflight undo` to revert).";
    return res;
  }
  if (!opts.force && res.git.dirty.length) {
    res.blocked = `These files have uncommitted changes, which would mix with Preflight's in the review:\n  ${res.git.dirty.join("\n  ")}\nCommit or stash them first, or pass --force.`;
    return res;
  }
  if (plan.guard && !plan.guard.create && fs.readFileSync(path.join(project, plan.guard.file), "utf8") !== plan.guard.content)
    log(`${plan.guard.file} already exists and differs from Preflight's version: keeping yours`);

  if (!opts.noTypecheck) log("type-checking the project before any change");
  const tsBefore = opts.noTypecheck ? { ran: false, reason: "skipped", errors: [] } : typecheck(project);
  res.ts = tsBefore;

  // back up, then write
  const backup = lastRunDir(project);
  fs.rmSync(backup, { recursive: true, force: true });
  fs.mkdirSync(path.join(backup, "files"), { recursive: true });
  const manifest: Manifest = { createdAt: new Date().toISOString(), files: [], tsBaseline: tsBefore, before: last?.report ?? null, beforeSavedAt: last?.savedAt ?? null };
  const write = (rel: string, before: string | null, after: string) => {
    const abs = path.join(project, rel);
    if (before !== null) {
      fs.mkdirSync(path.dirname(path.join(backup, "files", rel)), { recursive: true });
      fs.writeFileSync(path.join(backup, "files", rel), before);
    }
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, after);
    manifest.files.push({ path: rel, created: before === null, beforeSha: before === null ? "" : sha(before), afterSha: sha(after) });
    res.written.push(rel);
  };
  if (plan.guard?.create) write(plan.guard.file, null, plan.guard.content);
  for (const [rel, f] of plan.files) write(rel, f.before, f.after);
  fs.writeFileSync(path.join(backup, "manifest.json"), JSON.stringify(manifest, null, 2));

  // a patch must never leave the project failing to compile: roll back the files that broke it
  if (tsBefore.ran) {
    log("type-checking the patched project");
    const tsAfter = typecheck(project);
    const added = newTsErrors(tsBefore.errors, tsAfter.errors);
    const broken = new Set(added.map((e) => path.relative(project, path.resolve(project, e.file)).split(path.sep).join("/")));
    for (const rel of broken) {
      const f = plan.files.get(rel);
      if (!f) continue;
      fs.writeFileSync(path.join(project, rel), f.before);
      res.rolledBack.push({ file: rel, errors: added.filter((e) => e.file.endsWith(rel)) });
      res.written = res.written.filter((w) => w !== rel);
      manifest.files = manifest.files.filter((m) => m.path !== rel);
      plan.changes = plan.changes.filter((c) => c.file !== rel);
    }
    if (res.rolledBack.length) fs.writeFileSync(path.join(backup, "manifest.json"), JSON.stringify(manifest, null, 2));
  }
  return res;
}

// ---------- undo ----------

export interface UndoResult {
  restored: string[];
  removed: string[];
  untouched: string[];
  kept: { file: string; reason: string }[];
  none?: boolean;
}

export function runUndo(opts: { project: string; force?: boolean }): UndoResult {
  const project = path.resolve(opts.project);
  const dir = lastRunDir(project);
  const res: UndoResult = { restored: [], removed: [], untouched: [], kept: [] };
  let manifest: Manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  } catch {
    return { ...res, none: true };
  }
  for (const f of manifest.files) {
    const abs = path.join(project, f.path);
    const now = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : null;
    if (f.created) {
      if (now === null) res.untouched.push(f.path);
      else if (sha(now) === f.afterSha || opts.force) {
        fs.rmSync(abs);
        res.removed.push(f.path);
      } else res.kept.push({ file: f.path, reason: "edited since Preflight wrote it" });
      continue;
    }
    if (now !== null && sha(now) === f.beforeSha) {
      res.untouched.push(f.path);
      continue;
    }
    if (now !== null && sha(now) !== f.afterSha && !opts.force) {
      res.kept.push({ file: f.path, reason: "edited since Preflight changed it (pass --force to restore Preflight's backup anyway)" });
      continue;
    }
    fs.writeFileSync(abs, fs.readFileSync(path.join(dir, "files", f.path)));
    res.restored.push(f.path);
  }
  // the code is back to how the first check saw it, so its evidence is current again
  const last = loadLastCheck(project);
  if (manifest.before && last && !res.kept.length) saveLastCheck(project, last.options, manifest.before);
  // keep the backups while any file still waits for a decision (`undo --force`)
  if (!res.kept.length) fs.rmSync(dir, { recursive: true, force: true });
  return res;
}

// ---------- verify ----------

export interface VerifyResult {
  ts: TsResult;
  newErrors: TsResult["errors"];
  /** False when there was no type check from before the fix to compare with. */
  baseline: boolean;
  before: CheckReport | null;
  after: CheckReport;
  options: SavedCheckOptions;
  exitCode: 0 | 1 | 2;
}

export async function runVerify(opts: { project: string; overrides?: Partial<SavedCheckOptions>; log?: (m: string) => void; appLog?: (l: string) => void }): Promise<VerifyResult> {
  const project = path.resolve(opts.project);
  const log = opts.log ?? (() => {});
  let manifest: Manifest | null = null;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(lastRunDir(project), "manifest.json"), "utf8"));
  } catch {}
  const last = loadLastCheck(project);
  const options: SavedCheckOptions = { ...(last?.options ?? {}), ...Object.fromEntries(Object.entries(opts.overrides ?? {}).filter(([, v]) => v !== undefined)) };

  log("type-checking what you kept");
  const ts = typecheck(project);
  // Without a baseline (changes made in the VS Code extension) every current error is reported.
  const baseline = Boolean(manifest?.tsBaseline.ran);
  const newErrors = ts.ran ? (baseline ? newTsErrors(manifest!.tsBaseline.errors, ts.errors) : ts.errors) : [];
  const before = manifest?.before ?? last?.report ?? null;
  const after = await runCheck({ project, ...options, log, appLog: opts.appLog });
  // kept apart from last-check.json: `fix` takes its evidence from the last real check
  fs.mkdirSync(stateDir(project), { recursive: true });
  fs.writeFileSync(path.join(stateDir(project), "last-verify.json"), JSON.stringify({ savedAt: new Date().toISOString(), report: after }, null, 2));
  const exitCode: 0 | 1 | 2 = newErrors.length ? 1 : after.exitCode;
  return { ts, newErrors, baseline, before, after, options, exitCode };
}
