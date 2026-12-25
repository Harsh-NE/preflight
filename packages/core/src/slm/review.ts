// `--ai local`: each AI route's slice goes to the local model; every claim is checked
// (checker.ts) and what survives becomes a REVIEW pointer, never a PASS. Pointers the static
// scan could not prove, repeated across routes, become proposed rules for a person to review.
import fs from "node:fs";
import path from "node:path";
import { Node, Project, SyntaxKind } from "ts-morph";
import type { ScanFinding, ScanResult } from "../discover/types.ts";
import type { FailureId } from "../types.ts";
import { checkAnswer, parseSliceView, type CheckedClaim, type ClaimKind, type DropReason } from "./checker.ts";
import { ollamaChat } from "./ollama.ts";
import { maskSlice } from "./gemini.ts";
import { messagesFor, sliceProject } from "./slice.ts";

export const KIND_TO_FAILURE: Record<ClaimKind, FailureId> = {
  output_cap: "max-tokens",
  rate_limit: "rate-limit",
  input_check: "input-cap",
  abort_signal: "abort-signal",
  retry_bound: "retry-cap",
  auth_gate: "rate-limit", // the "no auth or rate limit before the paid call" finding
};
const LABEL: Record<ClaimKind, string> = {
  output_cap: "output cap",
  rate_limit: "rate limit",
  input_check: "input size check",
  abort_signal: "abort signal passed on",
  retry_bound: "retry bound",
  auth_gate: "sign-in check",
};

export interface RuleProposal {
  kind: ClaimKind;
  /** The name of the function the protection runs through, e.g. allowRequest or getServerProfile. */
  callee: string;
  /** A regular expression the rules table could add, for a person to review. */
  pattern: string;
  routes: string[];
  examples: string[];
}

export interface LocalReviewOutcome {
  model: string;
  routes: number;
  added: ScanFinding[];
  dropped: { route: string; claim: unknown; reason: DropReason }[];
  errors: { route: string; error: string }[];
  proposals: RuleProposal[];
  tokens: { input: number; output: number };
  ms: number;
}

export async function localReview(
  scan: ScanResult,
  project: string,
  opts: {
    model: string;
    host?: string;
    log?: (s: string) => void;
    chat?: typeof ollamaChat;
    proposalsFile?: string;
    /** The chat sends slices off this machine (an API model): secrets are masked, and the checker reads the masked text. */
    remote?: boolean;
    /** Stop after this many slices (a hosted scan's budget). */
    maxSlices?: number;
  },
): Promise<LocalReviewOutcome> {
  const started = Date.now();
  const chat = opts.chat ?? ollamaChat;
  const log = opts.log ?? (() => {});
  const { slices } = sliceProject(project, { scan });
  const out: LocalReviewOutcome = { model: opts.model, routes: slices.length, added: [], dropped: [], errors: [], proposals: [], tokens: { input: 0, output: 0 }, ms: 0 };
  const unproven: { route: string; claim: CheckedClaim }[] = [];
  let n = 0;
  for (const slice of slices.slice(0, opts.maxSlices ?? slices.length)) {
    const user = opts.remote ? maskSlice(slice.user) : slice.user;
    let raw: string;
    try {
      const r = await chat(opts.model, messagesFor(slice), { host: opts.host });
      raw = r.content;
      out.tokens.input += r.promptTokens ?? 0;
      out.tokens.output += r.outputTokens ?? 0;
    } catch (e) {
      out.errors.push({ route: slice.route, error: (e as Error).message });
      // the same failure for every route (Ollama down, model missing): stop asking
      if (out.errors.length >= 2 && out.errors.every((x) => x.error === out.errors[0].error)) break;
      continue;
    }
    const res = checkAnswer(raw, parseSliceView(user));
    for (const d of res.dropped) out.dropped.push({ route: slice.route, ...d });
    if (!res.validJson || !res.validSchema) out.dropped.push({ route: slice.route, claim: raw.slice(0, 200), reason: "bad_claim_keys" });
    for (const c of res.surviving) {
      const failureId = KIND_TO_FAILURE[c.kind];
      const staticFinding = scan.findings.find((f) => f.source === "static" && f.route === slice.route && f.failureId === failureId && f.severity !== "pass");
      const proven = scan.findings.some((f) => f.source === "static" && f.route === slice.route && f.failureId === failureId && f.severity === "pass");
      const value = c.value !== null ? `, ${c.value} ${c.valueCheck === "line" ? "on that line" : "written in the slice"}` : "";
      out.added.push({
        id: `SLM-${++n}`,
        failureId,
        severity: "review",
        confidence: c.valueCheck === "slice" ? "low" : "medium",
        source: "ai",
        route: slice.route,
        file: c.file,
        line: c.line,
        quote: c.quote,
        reviewOf: staticFinding?.id,
        claim: { kind: c.kind, value: c.value },
        message:
          `${opts.remote ? `AI (${opts.model})` : "local model"}: ${LABEL[c.kind]} (quote ✓, code ✓${value})` +
          (staticFinding ? ". The static scan could not prove it; the live attack decides." : proven ? ". The static scan agrees." : "."),
      });
      if (!proven) unproven.push({ route: slice.route, claim: c });
    }
    log(`local model: ${slice.route}: ${res.surviving.length} pointer${res.surviving.length === 1 ? "" : "s"} kept, ${res.dropped.length} dropped`);
  }
  out.proposals = proposeRules(project, unproven);
  if (opts.proposalsFile && out.proposals.length) {
    fs.mkdirSync(path.dirname(opts.proposalsFile), { recursive: true });
    fs.writeFileSync(
      opts.proposalsFile,
      JSON.stringify({ note: "Proposed by the local model from checked pointers the static scan could not prove. Review each before adding it to rules.ts; nothing here is applied.", proposals: out.proposals }, null, 2) + "\n",
    );
  }
  out.ms = Date.now() - started;
  return out;
}

/**
 * A pattern the scanner does not know yet: the function a checked rate limit, input check or
 * sign-in check runs through (the call in its `if`, or the helper it sits in), seen in 2+ routes.
 */
export function proposeRules(project: string, items: { route: string; claim: CheckedClaim }[]): RuleProposal[] {
  const p = new Project({ skipLoadingLibFiles: true, skipAddingFilesFromTsConfig: true, compilerOptions: { allowJs: true } });
  const groups = new Map<string, RuleProposal>();
  for (const { route, claim } of items) {
    if (!["rate_limit", "input_check", "auth_gate"].includes(claim.kind)) continue;
    const file = path.join(project, claim.file);
    if (!fs.existsSync(file)) continue;
    const sf = p.getSourceFile(file) ?? p.addSourceFileAtPath(file);
    const ifs = sf.getDescendantsOfKind(SyntaxKind.IfStatement).filter((s) => s.getStartLineNumber() === claim.line);
    let callee = ifs.flatMap((s) => s.getExpression().getDescendantsOfKind(SyntaxKind.CallExpression)).map((c) => c.getExpression().getText())[0];
    if (!callee) {
      const fn = ifs[0]?.getAncestors().find((a) => Node.isFunctionDeclaration(a) || Node.isVariableDeclaration(a) || Node.isMethodDeclaration(a));
      callee = fn && "getName" in fn ? ((fn as { getName(): string | undefined }).getName() ?? "") : "";
    }
    callee = callee.split(".").pop() ?? "";
    if (!/^[A-Za-z_$][\w$]*$/.test(callee)) continue;
    const key = `${claim.kind}:${callee}`;
    const g = groups.get(key) ?? { kind: claim.kind, callee, pattern: `\\b${callee}\\s*\\(`, routes: [], examples: [] };
    if (!g.routes.includes(route)) g.routes.push(route);
    const ex = `${claim.file}:${claim.line}`;
    if (!g.examples.includes(ex) && g.examples.length < 5) g.examples.push(ex);
    groups.set(key, g);
  }
  return [...groups.values()].filter((g) => g.routes.length >= 2).sort((a, b) => b.routes.length - a.routes.length);
}
