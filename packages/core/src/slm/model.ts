// `preflight model pull`: fetch the fine-tuned GGUF at a pinned Hugging Face commit, check its
// SHA-256 while it streams, write the Modelfile from spec.json, and `ollama create` it.
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SPEC, SPEC_TEXT } from "./slice.ts";

export const SPEC_SHA256 = crypto.createHash("sha256").update(SPEC_TEXT).digest("hex");
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
/** The model this version of Preflight was built and evaluated with. */
export const DEFAULT_MANIFEST = path.join(here, "manifest.json");

export interface Manifest {
  format: string;
  spec_sha256: string;
  name: string;
  hf_repo: string;
  commit_sha: string;
  filename: string;
  sha256: string;
  download_url: string;
  base_model?: string;
  quantization?: string;
}

export class ManifestError extends Error {}

/** Checks a manifest against the rules every model must meet; returns it typed. */
export function validateManifest(raw: unknown): Manifest {
  const m = raw as Record<string, unknown>;
  const need = (k: string, re: RegExp, what: string) => {
    if (typeof m?.[k] !== "string" || !re.test(m[k] as string)) throw new ManifestError(`manifest ${k} must be ${what}`);
  };
  need("format", /^preflight-slm\/\d+$/, "preflight-slm/<n>");
  if (m.format !== SPEC.format) throw new ManifestError(`manifest is for ${m.format}; this Preflight speaks ${SPEC.format}`);
  need("spec_sha256", /^[0-9a-f]{64}$/, "64 hex digits");
  if (m.spec_sha256 !== SPEC_SHA256)
    throw new ManifestError(`the model was trained on a different spec (${String(m.spec_sha256).slice(0, 12)}…, this Preflight has ${SPEC_SHA256.slice(0, 12)}…): its prompts would not match`);
  need("hf_repo", /^[\w.-]+\/[\w.-]+$/, "owner/name");
  need("commit_sha", /^[0-9a-f]{40}$/, "a full 40-character commit SHA (a branch name can change)");
  need("filename", /^[\w.-]+\.gguf$/, "a .gguf file name");
  need("sha256", /^[0-9a-f]{64}$/, "64 hex digits");
  const expected = `https://huggingface.co/${m.hf_repo}/resolve/${m.commit_sha}/${m.filename}`;
  if (m.download_url !== expected) throw new ManifestError(`manifest download_url must be ${expected} (the pinned commit), not ${String(m.download_url)}`);
  if (m.name !== undefined && (typeof m.name !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(m.name))) throw new ManifestError("manifest name must be lowercase letters, digits, . _ -");
  return { ...(m as unknown as Manifest), name: (m.name as string | undefined) ?? "preflight-reviewer" };
}

export function loadManifest(file = DEFAULT_MANIFEST): Manifest {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new ManifestError(`cannot read manifest ${file}: ${(e as Error).message}`);
  }
  return validateManifest(raw);
}

/** The Ollama tag Preflight uses for a manifest: name plus the start of the file's SHA-256. */
export function modelTag(m: Manifest): string {
  return `${m.name}:${m.sha256.slice(0, 12)}`;
}

export function modelsDir(): string {
  return process.env.PREFLIGHT_HOME ? path.join(process.env.PREFLIGHT_HOME, "models") : path.join(os.homedir(), ".preflight", "models");
}

/** The Modelfile, from spec.json: the chat template the model was trained with, no system prompt. */
export function modelfile(ggufPath: string): string {
  const mf = SPEC.ollama_modelfile;
  const lines = [`FROM ${ggufPath.replace(/\\/g, "/")}`, `TEMPLATE """${mf.template}"""`];
  for (const s of mf.parameters.stop) lines.push(`PARAMETER stop "${s}"`);
  lines.push(`PARAMETER temperature ${mf.parameters.temperature}`, `PARAMETER num_ctx ${mf.parameters.num_ctx}`);
  return lines.join("\n") + "\n";
}

export async function sha256File(file: string): Promise<string> {
  const h = crypto.createHash("sha256");
  await pipeline(fs.createReadStream(file), h);
  return h.digest("hex");
}

/** Streams a URL to dest, hashing as it goes; keeps the file only if the hash matches. */
export async function downloadVerified(url: string, sha256: string, dest: string, onProgress?: (done: number, total: number | null) => void): Promise<void> {
  const res = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(60 * 60_000) });
  if (!res.ok || !res.body) throw new ManifestError(`download failed: ${res.status} ${res.statusText} (${url})`);
  const total = Number(res.headers.get("content-length")) || null;
  const part = `${dest}.part`;
  const h = crypto.createHash("sha256");
  let done = 0;
  const src = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  src.on("data", (chunk: Buffer) => {
    h.update(chunk);
    done += chunk.length;
    onProgress?.(done, total);
  });
  try {
    await pipeline(src, fs.createWriteStream(part));
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
  const got = h.digest("hex");
  if (got !== sha256) {
    fs.rmSync(part, { force: true });
    throw new ManifestError(`SHA-256 mismatch: expected ${sha256}, got ${got}. The file was deleted; nothing was installed.`);
  }
  fs.renameSync(part, dest);
}

export type Runner = (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
const defaultRunner: Runner = (cmd, args) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { maxBuffer: 10 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => (err ? reject(Object.assign(err, { stderr })) : resolve({ stdout, stderr }))),
  );

export interface PullResult {
  tag: string;
  gguf: string;
  downloaded: boolean;
  modelfile: string;
}

/** Downloads (or reuses, or takes --from-file), verifies, and registers the model with Ollama. */
export async function modelPull(m: Manifest, opts: { fromFile?: string; runner?: Runner; log?: (s: string) => void } = {}): Promise<PullResult> {
  const log = opts.log ?? (() => {});
  const dir = modelsDir();
  fs.mkdirSync(dir, { recursive: true });
  const gguf = path.join(dir, `${m.sha256.slice(0, 12)}-${m.filename}`);
  let downloaded = false;
  if (opts.fromFile) {
    log(`checking ${opts.fromFile} …`);
    const got = await sha256File(opts.fromFile);
    if (got !== m.sha256) throw new ManifestError(`${opts.fromFile} has SHA-256 ${got}, not the manifest's ${m.sha256}: refusing it`);
    fs.copyFileSync(opts.fromFile, gguf);
  } else if (fs.existsSync(gguf) && (await sha256File(gguf)) === m.sha256) {
    log(`already downloaded and verified: ${gguf}`);
  } else {
    log(`downloading ${m.hf_repo} @ ${m.commit_sha.slice(0, 7)} (${m.filename}) …`);
    let last = -1;
    await downloadVerified(m.download_url, m.sha256, gguf, (done, total) => {
      const pct = total ? Math.floor((100 * done) / total) : -1;
      if (pct >= 0 && pct >= last + 10) {
        last = pct;
        log(`  ${pct}% of ${(total! / 1e6).toFixed(0)} MB`);
      }
    });
    downloaded = true;
    log(`SHA-256 verified: ${m.sha256}`);
  }
  const mfPath = path.join(dir, `${m.sha256.slice(0, 12)}.Modelfile`);
  fs.writeFileSync(mfPath, modelfile(gguf));
  const tag = modelTag(m);
  const run = opts.runner ?? defaultRunner;
  try {
    await run("ollama", ["create", tag, "-f", mfPath]);
  } catch (e) {
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    if (err.code === "ENOENT") throw new ManifestError("the `ollama` command was not found: install Ollama from https://ollama.com and run this again");
    throw new ManifestError(`ollama create failed: ${(err.stderr || err.message).trim().slice(0, 300)}`);
  }
  fs.writeFileSync(path.join(dir, "installed.json"), JSON.stringify({ tag, sha256: m.sha256, spec_sha256: m.spec_sha256, hf_repo: m.hf_repo, commit_sha: m.commit_sha, gguf }, null, 2) + "\n");
  log(`ready: ${tag}`);
  return { tag, gguf, downloaded, modelfile: mfPath };
}

/** The tag `preflight model pull` installed, if any. */
export function installedTag(): string | null {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(modelsDir(), "installed.json"), "utf8")) as { tag?: string; spec_sha256?: string };
    return j.spec_sha256 === SPEC_SHA256 ? (j.tag ?? null) : null;
  } catch {
    return null;
  }
}
