// Optional AI triage (Gemini) for code the static scanner could not settle: custom wrappers,
// conditional guards, calls it could not follow. Rules (SRD: AI proposes, deterministic code decides):
//  - only small slices of the flagged files are sent; keys and long secrets are masked; .env never sent
//  - the answer must match a JSON schema, and its file, line and quote are checked against the real file
//  - an answer can add a REVIEW finding; it can never mark anything as passing
//  - in `preflight check`, the live probes have the final word
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ScanFinding, ScanResult } from "./types.ts";

export const DEFAULT_AI_MODEL = "gemini-3.6-flash";

const KINDS = ["rate_limiter", "auth_check", "input_limit", "output_cap", "retry_ceiling", "abort_signal", "ai_call", "paid_api_call", "none", "unknown"] as const;
const SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: KINDS, description: "What the code the question points at does." },
    applies: { type: "string", enum: ["always", "conditionally", "never", "unknown"], description: "Whether it applies to every request." },
    keyedOn: { type: "string", description: "For a rate limiter: what it counts per (a request header, user id, session, global). Empty otherwise." },
    file: { type: "string", description: "Path of the file holding the evidence, exactly as given." },
    line: { type: "integer", description: "Line number of the evidence in that file." },
    quote: { type: "string", description: "One line of code copied exactly from that file at that line." },
    explanation: { type: "string", description: "At most 200 characters, plain English." },
  },
  required: ["kind", "applies", "keyedOn", "file", "line", "quote", "explanation"],
};

const SYSTEM = [
  "You assist a pre-deploy scanner that looks for code which lets strangers run up an app's AI or API bill.",
  "Answer the question about the code using only evidence that appears verbatim in the files provided.",
  "Copy the quote exactly from the numbered file at the line you cite, without the line number.",
  "If the files do not show the answer, use kind \"unknown\". Describe what the code does; do not judge whether it is safe.",
].join(" ");

export const SECRET = /\b(sk-(?:proj-)?[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|AKIA[0-9A-Z]{16}|[sr]k_live_[0-9a-zA-Z]{16,}|[A-Za-z0-9+/_-]{40,})\b/g;

export interface TriageItem {
  findingId: string;
  question: string;
  files: { file: string; text: string }[];
}

export interface TriageOutcome {
  added: ScanFinding[];
  discarded: { findingId: string; reason: string }[];
  sent: { findingId: string; files: string[]; chars: number }[];
  tokens: { input: number; output: number };
  dryRun: boolean;
}

export interface TriageOptions {
  apiKey?: string;
  model?: string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  cacheFile?: string;
  log?: (msg: string) => void;
  /** First retry delay for busy answers (tests shorten it). */
  retryBaseMs?: number;
  /** How long to wait for one answer. */
  timeoutMs?: number;
}

/** Picks what to ask about: review/warn findings (not leaked keys) and unresolved calls. */
export function triageItems(scan: ScanResult): TriageItem[] {
  const items: TriageItem[] = [];
  for (const f of scan.findings) {
    if (!(f.severity === "review" || f.severity === "warn") || f.failureId === "leaked-key") continue;
    const files = sliceFiles(scan.root, f.file, f.quote);
    items.push({ findingId: f.id, files, question: questionFor(f) });
  }
  for (const u of scan.unresolved) {
    items.push({ findingId: `U:${u.file}:${u.line}`, files: sliceFiles(scan.root, u.file), question: `The scanner ${u.reason} at ${u.file}:${u.line}. Does the called code make a paid AI or API call, or guard one? Answer for the call at that line.` });
  }
  return items.slice(0, 12);
}

function questionFor(f: ScanFinding): string {
  const at = `${f.file}:${f.line}`;
  switch (f.failureId) {
    case "rate-limit":
      return `Finding at ${at}: "${f.message}". Does this code limit how often a client can call the route, and if so, what does it count per (keyedOn)? Cite the line that enforces the limit.`;
    case "max-tokens":
      return `Finding at ${at}: "${f.message}". Is the AI call's output length capped for every request, only some, or none? Cite the line.`;
    case "abort-signal":
      return `Finding at ${at}: "${f.message}". Does the streaming AI call stop when the client disconnects, for every request or only some? Cite the line.`;
    case "retry-cap":
      return `Finding at ${at}: "${f.message}". Is the number of retries limited for every request, only some, or never? Cite the line.`;
    default:
      return `Finding at ${at}: "${f.message}". What does the code at that line do? Cite the line.`;
  }
}

/** The finding's file plus project files it imports that define names used in the quote (wrappers). */
function sliceFiles(root: string, file: string, quote?: string): { file: string; text: string }[] {
  const out: { file: string; text: string }[] = [];
  const read = (rel: string) => {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs) || /(^|\/)\.env/.test(rel)) return null;
    return fs.readFileSync(abs, "utf8").split("\n").slice(0, 300).join("\n");
  };
  const main = read(file);
  if (main === null) return out;
  out.push({ file, text: main });
  const names = new Set((quote ?? "").match(/[A-Za-z_$][\w$]*/g) ?? []);
  for (const m of main.matchAll(/import\s*\{([^}]+)\}\s*from\s*["']([^"']+)["']/g)) {
    const imported = m[1].split(",").map((s) => s.trim().split(/\s+as\s+/).pop()!);
    if (!imported.some((n) => names.has(n))) continue;
    const resolved = resolveImport(root, file, m[2]);
    const text = resolved && read(resolved);
    if (resolved && text) out.push({ file: resolved, text });
  }
  return out;
}

function resolveImport(root: string, fromFile: string, spec: string): string | null {
  let base: string;
  if (spec.startsWith("@/") || spec.startsWith("~/")) base = spec.slice(2);
  else if (spec.startsWith(".")) base = path.posix.join(path.posix.dirname(fromFile), spec);
  else return null;
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}/index.ts`, `src/${base}.ts`])
    if (fs.existsSync(path.join(root, cand)) && fs.statSync(path.join(root, cand)).isFile()) return cand;
  return null;
}

export const mask = (t: string) => t.replace(SECRET, "[MASKED]");
const numbered = (t: string) => t.split("\n").map((l, i) => `${String(i + 1).padStart(4)} | ${l}`).join("\n");

function promptFor(item: TriageItem): string {
  const files = item.files.map((f) => `=== FILE ${f.file} ===\n${numbered(mask(f.text))}`).join("\n\n");
  return `${files}\n\n=== QUESTION ===\n${item.question}`;
}

/** The checked-pointer kind an answer names, so the live attack for that kind can confirm or refute it. */
const POINTER_KIND: Partial<Record<(typeof KINDS)[number], import("./types.ts").PointerKind>> = {
  rate_limiter: "rate_limit",
  auth_check: "auth_gate",
  input_limit: "input_check",
  output_cap: "output_cap",
  retry_ceiling: "retry_bound",
  abort_signal: "abort_signal",
};

type Answer = { kind: (typeof KINDS)[number]; applies: string; keyedOn: string; file: string; line: number; quote: string; explanation: string };

/** Checks an answer against the real files. Returns a reason when it must be discarded. */
export function verifyAnswer(a: Answer, item: TriageItem): string | null {
  if (!a || typeof a !== "object") return "answer was not an object";
  if (!KINDS.includes(a.kind)) return `unknown kind "${a.kind}"`;
  const f = item.files.find((x) => x.file === a.file);
  if (!f) return `cites ${a.file}, which was not provided`;
  const lines = f.text.split("\n");
  if (!Number.isInteger(a.line) || a.line < 1 || a.line > lines.length) return `cites line ${a.line}, outside ${a.file}`;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim();
  const quote = norm(a.quote ?? "");
  if (quote.length < 4) return "quote is empty";
  const window = norm(lines.slice(Math.max(0, a.line - 3), a.line + 2).join(" "));
  if (!window.includes(quote)) return `quote not found near ${a.file}:${a.line}`;
  return null;
}

export async function aiTriage(scan: ScanResult, opts: TriageOptions): Promise<TriageOutcome> {
  const model = opts.model ?? DEFAULT_AI_MODEL;
  const items = triageItems(scan);
  const outcome: TriageOutcome = { added: [], discarded: [], sent: [], tokens: { input: 0, output: 0 }, dryRun: Boolean(opts.dryRun) };
  const cache: Record<string, Answer> = opts.cacheFile && fs.existsSync(opts.cacheFile) ? JSON.parse(fs.readFileSync(opts.cacheFile, "utf8")) : {};
  const doFetch = opts.fetchImpl ?? fetch;

  for (const item of items) {
    const prompt = promptFor(item);
    outcome.sent.push({ findingId: item.findingId, files: item.files.map((f) => f.file), chars: prompt.length });
    if (opts.dryRun) continue;
    if (!opts.apiKey) throw new Error("GEMINI_API_KEY is not set");
    const key = crypto.createHash("sha256").update(model + "\n" + prompt).digest("hex");
    let answer = cache[key];
    if (!answer) {
      opts.log?.(`asking ${model} about ${item.findingId} (${item.files.map((f) => f.file).join(", ")})`);
      // Never throws: a timeout or network failure becomes a retryable 504/503 so the scan carries on.
      const request = async (): Promise<Response> => {
        try {
          return await doFetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-goog-api-key": opts.apiKey! },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: SYSTEM }] },
              contents: [{ role: "user", parts: [{ text: prompt }] }],
              generationConfig: { responseMimeType: "application/json", responseJsonSchema: SCHEMA, temperature: 0 },
            }),
            signal: AbortSignal.timeout(opts.timeoutMs ?? 90_000),
          });
        } catch (e) {
          const timedOut = (e as Error).name === "TimeoutError" || (e as Error).name === "AbortError";
          const message = timedOut ? `no answer within ${Math.round((opts.timeoutMs ?? 90_000) / 1000)} s` : `network error: ${(e as Error).message}`;
          return new Response(JSON.stringify({ error: { message } }), { status: timedOut ? 504 : 503 });
        }
      };
      // Busy or rate-limited: wait and try again (honouring Retry-After), up to 3 more times.
      let res = await request();
      for (let attempt = 0; attempt < 3 && [429, 500, 502, 503, 504].includes(res.status); attempt++) {
        const after = Number(res.headers.get("retry-after"));
        const waitMs = Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 20_000) : (opts.retryBaseMs ?? 1500) * 2 ** attempt;
        opts.log?.(`${model} busy (HTTP ${res.status}); retrying in ${(waitMs / 1000).toFixed(1)} s`);
        await new Promise((r) => setTimeout(r, waitMs));
        res = await request();
      }
      if (!res.ok) {
        let reason = `HTTP ${res.status}`;
        try {
          const j = (await res.json()) as { error?: { message?: string } };
          if (j.error?.message) reason = res.status >= 503 && /no answer|network/.test(j.error.message) ? j.error.message : `${reason}: ${j.error.message.split(". ")[0]}`;
        } catch {}
        const fatal = [400, 401, 403, 404].includes(res.status);
        outcome.discarded.push({ findingId: item.findingId, reason: `Gemini ${reason}${fatal ? " (check the key and model; stopped asking)" : " (temporary; run again to ask only the missing ones)"}` });
        if (fatal) break;
        continue;
      }
      const data = (await res.json().catch(() => ({}))) as { candidates?: { content?: { parts?: { text?: string }[] } }[]; usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number } };
      outcome.tokens.input += data.usageMetadata?.promptTokenCount ?? 0;
      outcome.tokens.output += data.usageMetadata?.candidatesTokenCount ?? 0;
      try {
        answer = JSON.parse(data.candidates?.[0]?.content?.parts?.[0]?.text ?? "");
      } catch {
        outcome.discarded.push({ findingId: item.findingId, reason: "answer was not valid JSON" });
        continue;
      }
      cache[key] = answer;
    }
    const problem = verifyAnswer(answer, item);
    if (problem) {
      outcome.discarded.push({ findingId: item.findingId, reason: problem });
      continue;
    }
    const base = scan.findings.find((f) => f.id === item.findingId);
    // Two questions often lead to the same line: keep one answer per line and kind.
    if (outcome.added.some((f) => f.file === answer.file && f.line === answer.line && f.message.startsWith(`AI: ${answer.kind.replace(/_/g, " ")}`))) continue;
    const keyed = answer.keyedOn?.trim();
    const spoofable = keyed && /forwarded|x-real-ip|header/i.test(keyed);
    outcome.added.push({
      id: `AI-${item.findingId}`,
      failureId: base?.failureId ?? "rate-limit",
      severity: "review",
      confidence: answer.applies === "always" ? "medium" : "low",
      source: "ai",
      route: base?.route,
      file: answer.file,
      line: answer.line,
      quote: answer.quote.trim(),
      reviewOf: base?.id,
      ...(POINTER_KIND[answer.kind] ? { claim: { kind: POINTER_KIND[answer.kind]!, value: null } } : {}),
      message:
        `AI: ${answer.kind.replace(/_/g, " ")} (${answer.applies})${keyed ? `, keyed on ${keyed}` : ""}: ${answer.explanation.slice(0, 200)}` +
        (spoofable ? " The key is a header the client can forge; the header-spoofing probe will test it." : ""),
    });
  }
  if (opts.cacheFile && !opts.dryRun) {
    fs.mkdirSync(path.dirname(opts.cacheFile), { recursive: true });
    fs.writeFileSync(opts.cacheFile, JSON.stringify(cache, null, 2));
  }
  return outcome;
}
