// The claim checker: every claim the local model makes is checked against the slice it was shown,
// the same text for live checks and for evaluation. A claim that survives is at most a REVIEW
// pointer; nothing here can produce a PASS.
import { Node, Project, SyntaxKind, type SourceFile } from "ts-morph";
import { SPEC } from "./slice.ts";

export const CLAIM_KINDS = ["output_cap", "rate_limit", "input_check", "abort_signal", "retry_bound", "auth_gate"] as const;
export type ClaimKind = (typeof CLAIM_KINDS)[number];

export interface Claim {
  kind: ClaimKind;
  file: string;
  line: number;
  quote: string;
  value: number | null;
}

export interface CheckedClaim extends Claim {
  /** "line": the number is on the claimed line (or in a constant it names); "slice": written elsewhere in the slice. */
  valueCheck: "line" | "slice" | null;
}

export type DropReason =
  | "bad_claim_keys"
  | "too_many_claims"
  | "duplicate"
  | "file_not_in_slice"
  | "line_not_in_slice"
  | "bad_quote"
  | "quote_not_on_line"
  | "commented_out"
  | "ast_mismatch"
  | "conditional"
  | "after_ai_call"
  | "value_on_non_numeric"
  | "value_missing"
  | "value_not_in_slice"
  | "value_mismatch"
  | "not_in_ai_call";

export interface CheckResult {
  validJson: boolean;
  validSchema: boolean;
  raw: unknown[];
  surviving: CheckedClaim[];
  dropped: { claim: unknown; reason: DropReason }[];
}

/** One slice as the model saw it: files, their numbered lines, and the paid calls. */
export interface SliceView {
  files: Map<string, Map<number, string>>;
  sinks: { file: string; line: number }[];
  text: string;
}

/** Reads a rendered user message (spec.user_template) back into files and lines. */
export function parseSliceView(user: string): SliceView {
  const files = new Map<string, Map<number, string>>();
  const sinks: { file: string; line: number }[] = [];
  const start = user.indexOf("\n<slice>\n");
  const head = start >= 0 ? user.slice(0, start) : "";
  for (const m of head.matchAll(/^- (.+?):(\d+) /gm)) sinks.push({ file: m[1], line: Number(m[2]) });
  const body = start >= 0 ? user.slice(start + 9).replace(/\n<\/slice>\s*$/, "") : user;
  let cur: Map<number, string> | null = null;
  for (const l of body.split("\n")) {
    const h = /^=== (.+) ===$/.exec(l);
    if (h) {
      cur = new Map();
      files.set(h[1], cur);
      continue;
    }
    const c = /^(\d+)\| (.*)$/.exec(l) ?? /^(\d+)\|$/.exec(l);
    if (c && cur) cur.set(Number(c[1]), c[2] ?? "");
  }
  return { files, sinks, text: body };
}

const CAP_NAMES = new Set(["max_tokens", "max_completion_tokens", "maxOutputTokens", "max_output_tokens", "maxTokens"]);
const NUMERIC = new Set(SPEC.numeric_kinds);
const KEYS = ["kind", "file", "line", "quote", "value"];

/** Checks the model's raw answer for one slice. */
export function checkAnswer(raw: string, view: SliceView): CheckResult {
  const out: CheckResult = { validJson: false, validSchema: false, raw: [], surviving: [], dropped: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
    out.validJson = true;
  } catch {
    return out;
  }
  const obj = parsed as { claims?: unknown };
  if (!obj || typeof obj !== "object" || Array.isArray(obj) || Object.keys(obj).join() !== "claims" || !Array.isArray(obj.claims)) return out;
  out.validSchema = true;
  out.raw = obj.claims;
  const parsedFiles = new Map<string, SourceFile>();
  const project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true, compilerOptions: { allowJs: true } });
  const sfOf = (file: string) => {
    let sf = parsedFiles.get(file);
    if (!sf) {
      const lines = view.files.get(file)!;
      const max = Math.max(0, ...lines.keys());
      const text = Array.from({ length: max }, (_, i) => lines.get(i + 1) ?? "").join("\n");
      sf = project.createSourceFile(`/slice/${parsedFiles.size}.tsx`, text, { overwrite: true });
      parsedFiles.set(file, sf);
      fileNames.set(sf, file);
    }
    return sf;
  };
  const seen = new Set<string>();
  obj.claims.forEach((c, i) => {
    const drop = (reason: DropReason) => out.dropped.push({ claim: c, reason });
    if (i >= 8) return drop("too_many_claims");
    if (!c || typeof c !== "object" || Object.keys(c).join() !== KEYS.join()) return drop("bad_claim_keys");
    const cl = c as Claim;
    if (!CLAIM_KINDS.includes(cl.kind) || typeof cl.file !== "string" || !Number.isInteger(cl.line) || typeof cl.quote !== "string" || !(cl.value === null || Number.isInteger(cl.value))) return drop("bad_claim_keys");
    const key = `${cl.kind}|${cl.file}|${cl.line}`;
    if (seen.has(key)) return drop("duplicate");
    const lines = view.files.get(cl.file);
    if (!lines) return drop("file_not_in_slice");
    const text = lines.get(cl.line);
    if (text === undefined) return drop("line_not_in_slice");
    if (cl.quote.trim().length < 3 || cl.quote.length > 160) return drop("bad_quote");
    if (!text.includes(cl.quote)) return drop("quote_not_on_line");
    if (/^\s*(\/\/|\/\*|\*)/.test(text)) return drop("commented_out");
    if (NUMERIC.has(cl.kind) !== (cl.value !== null)) return drop(cl.value === null ? "value_missing" : "value_on_non_numeric");
    const sf = sfOf(cl.file);
    const ast = astCheck(cl.kind, sf, cl.line, view);
    if (ast) return drop(ast);
    if (["rate_limit", "input_check", "auth_gate"].includes(cl.kind)) {
      // only within one function: file order is not run order across functions
      const fn = enclosingFunction(sf, cl.line);
      const calls = view.sinks.filter((x) => x.file === cl.file && fn && x.line >= fn.getStartLineNumber() && x.line <= fn.getEndLineNumber()).map((x) => x.line);
      if (calls.length && calls.every((l) => cl.line > l)) return drop("after_ai_call");
    }
    let valueCheck: CheckedClaim["valueCheck"] = null;
    if (cl.value !== null) {
      const onLine = numbersOnLine(sf, cl.line, view);
      // a property (cap, maxRetries) or a line with numbers must carry the claimed one itself;
      // only a check whose number lives elsewhere (a helper's constant) may point into the slice
      const property = cl.kind === "output_cap" || (cl.kind === "retry_bound" && /\bmaxRetries\s*:/.test(text));
      if (onLine.size || property) {
        if (!onLine.has(cl.value)) return drop(onLine.size ? "value_mismatch" : "value_not_in_slice");
        valueCheck = "line";
      } else if (numberWritten(codeText(view), cl.value)) valueCheck = "slice";
      else return drop("value_not_in_slice");
    }
    seen.add(key);
    out.surviving.push({ ...cl, valueCheck });
  });
  return out;
}

/** null when the code at the line is that kind of protection, else why not. */
function astCheck(kind: ClaimKind, sf: SourceFile, line: number, view: SliceView): DropReason | null {
  const at = sf.getDescendants().filter((n) => n.getStartLineNumber() === line);
  const conditional = (n: Node) => n.getAncestors().some((a) => Node.isConditionalExpression(a) || Node.isSpreadAssignment(a));
  // turns the request away: a throw, or a return of something (not a bare return, null, undefined, true or false)
  const turnsAway = (d: Node) => Node.isThrowStatement(d) || (Node.isReturnStatement(d) && !!d.getExpression() && !/^(null|undefined|true|false)$/.test(d.getExpression()!.getText()));
  const rejects = (s: Node | undefined) => !!s && (turnsAway(s) || s.getDescendants().some(turnsAway));
  // a cap or signal must sit in the paid call itself (not in some other fetch)
  const sinkLines = view.sinks.filter((x) => x.file === fileOf(sf, view)).map((x) => x.line);
  const inAiCall = (n: Node) => !sinkLines.length || n.getAncestors().some((a) => Node.isCallExpression(a) && sinkLines.includes(a.getStartLineNumber()));
  const ifs = at.filter(Node.isIfStatement).filter((s) => rejects(s.getThenStatement()));
  const props = (names: Set<string>) =>
    at.filter((n) => (Node.isPropertyAssignment(n) || Node.isShorthandPropertyAssignment(n)) && names.has(n.getName()));
  switch (kind) {
    case "output_cap": {
      const p = props(CAP_NAMES);
      if (!p.length) return "ast_mismatch";
      if (p.every(conditional)) return "conditional";
      return p.some((n) => !conditional(n) && inAiCall(n)) ? null : "not_in_ai_call";
    }
    case "abort_signal": {
      const params = requestParams(view);
      const p = props(new Set(["signal", "abortSignal"])).filter((n) => {
        if (Node.isShorthandPropertyAssignment(n)) return true; // a helper's own `signal` parameter
        const init = (n as import("ts-morph").PropertyAssignment).getInitializer()?.getText() ?? "";
        return /^signal$/.test(init) || params.some((r) => init === `${r}.signal`);
      });
      if (!p.length) return "ast_mismatch";
      if (p.every(conditional)) return "conditional";
      return p.some((n) => !conditional(n) && inAiCall(n)) ? null : "not_in_ai_call";
    }
    case "rate_limit": {
      // it must be about request counts: a 429, limit/quota/rate wording, or a limiter call
      const cue = /\b429\b|rate|limit|quota|too many|throttl|credits?\b|usage/i;
      if (ifs.some((st) => cue.test(st.getText()))) return null;
      const inCatch = at.filter((n) => turnsAway(n) && n.getAncestors().some(Node.isCatchClause));
      const tried = (n: Node) => n.getAncestors().find(Node.isTryStatement)?.getTryBlock().getText() ?? "";
      return inCatch.some((n) => cue.test(n.getText()) || cue.test(tried(n))) ? null : "ast_mismatch";
    }
    case "input_check": {
      if (ifs.some((s) => /\.length\b/.test(s.getExpression().getText()) && /[>]=?/.test(s.getExpression().getText()))) return null;
      if (ifs.some((s) => /\b413\b/.test(s.getThenStatement().getText()))) return null;
      const calls = at.filter(Node.isCallExpression).map((c) => c.getExpression().getText());
      if (calls.some((c) => /\.(slice|substring)$/.test(c) || /\.max$/.test(c))) return null;
      // a chain continued on this line: `.slice(-MAX_MESSAGES)` under `messages.filter(...)`
      if (at.some((n) => Node.isIdentifier(n) && /^(slice|substring|max)$/.test(n.getText()) && Node.isPropertyAccessExpression(n.getParent()) && Node.isCallExpression(n.getParent()!.getParent()))) return null;
      // a .max() further along a chain that starts on this line
      if (at.some((n) => Node.isCallExpression(n) && /\.max\(\s*[\d_]+\s*\)/.test(n.getText()))) return null;
      return "ast_mismatch";
    }
    case "retry_bound": {
      // a loop that retries (try/catch inside, or retry wording), a maxRetries option, or an attempts ceiling
      const retryish = /retr|attempt|tries|backoff/i;
      if (at.some((n) => Node.isForStatement(n) && (n.getStatement().getDescendants().some(Node.isTryStatement) || retryish.test(n.getText())))) return null;
      if (props(new Set(["maxRetries"])).length) return null;
      if (ifs.some((st) => /[<>]=?/.test(st.getExpression().getText()) && retryish.test(st.getExpression().getText()))) return null;
      return "ast_mismatch";
    }
    case "auth_gate": {
      const gate = ifs.some((s) => {
        const cond = s.getExpression();
        const negated = Node.isPrefixUnaryExpression(cond) || /^!|[!=]==?\s*null\b|\bnull\s*[!=]==?/.test(cond.getText());
        // what it sends back must say "not signed in": a throw, 401/403, or wording about auth
        const then = s.getThenStatement().getText();
        const authLike = /\bthrow\b|\b40[13]\b|unauthori[sz]ed|unauthenticated|forbidden|sign[ -]?in|log[ -]?in|not found|redirect/i.test(then);
        return negated && authLike;
      });
      return gate ? null : "ast_mismatch";
    }
  }
}

const fileNames = new WeakMap<SourceFile, string>();
function fileOf(sf: SourceFile, view: SliceView): string {
  return fileNames.get(sf) ?? [...view.files.keys()][0];
}

/** The slice's code without its line-number prefixes (so "27| " is not a number in the code). */
function codeText(view: SliceView): string {
  return [...view.files.values()].map((f) => [...f.values()].join("\n")).join("\n");
}

function enclosingFunction(sf: SourceFile, line: number): Node | undefined {
  const n = sf.getDescendants().find((d) => d.getStartLineNumber() === line);
  return n?.getAncestors().find((a) => Node.isFunctionDeclaration(a) || Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isMethodDeclaration(a));
}

/** Names the handler's request parameter goes by in this slice (req, request, ...). */
function requestParams(view: SliceView): string[] {
  const names = new Set(["req", "request"]);
  for (const m of view.text.matchAll(/(?:function \w+|=>|async)\s*\(\s*(\w+)\s*:\s*(?:Next)?Request\b/g)) names.add(m[1]);
  for (const m of view.text.matchAll(/async \((\w+)\) =>/g)) names.add(m[1]);
  return [...names];
}

/** Numbers written on the line, and the values of constants the line names that the slice defines. */
function numbersOnLine(sf: SourceFile, line: number, view: SliceView): Set<number> {
  const out = new Set<number>();
  const nodes = sf.getDescendants().filter((n) => n.getStartLineNumber() <= line && n.getEndLineNumber() >= line && n.getStartLineNumber() === line);
  for (const n of nodes) {
    for (const lit of [n, ...n.getDescendants()])
      if (Node.isNumericLiteral(lit) && lit.getStartLineNumber() === line && !isResponseDetail(lit)) out.add(Number(lit.getLiteralValue()));
  }
  const text = [...view.files.values()].map((f) => [...f.values()].join("\n")).join("\n");
  for (const id of nodes.filter(Node.isIdentifier).map((i) => i.getText())) {
    // a constant, or a parameter's default (perMinute = 10), defined in the slice
    const m = new RegExp(`(?:\\b(?:const|let)\\s+|[(,]\\s*)${id}\\s*(?::\\s*\\w+)?\\s*=\\s*([\\d_]+)\\b`).exec(text);
    if (m) out.add(Number(m[1].replace(/_/g, "")));
  }
  return out;
}

/** A status code or header value in the response a check sends back: not the limit itself. */
function isResponseDetail(n: Node): boolean {
  if (n.getAncestors().some((a) => Node.isPropertyAssignment(a) && /^["']?(status|statusCode|headers)["']?$/.test(a.getName()))) return true;
  // error(429, "...") / json(body, 413) / respond(401): an HTTP status handed to a response helper
  const p = n.getParent();
  const value = Node.isNumericLiteral(n) ? Number(n.getLiteralValue()) : NaN;
  return (
    value >= 400 && value <= 599 && !!p && (Node.isCallExpression(p) || Node.isNewExpression(p)) &&
    p.getArguments().includes(n) && /(error|json|respon[sd]|status|reply|send|fail|reject|deny)\w*$/i.test(p.getExpression().getText())
  );
}

function numberWritten(text: string, value: number): boolean {
  const digits = String(value).split("").join("_?");
  return new RegExp(`(?<![\\w.])${digits}(?![\\w])`).test(text);
}

/** Canonical claims JSON (spec.response_canonical), for comparing and storing. */
export function canonicalClaims(claims: Claim[]): string {
  const sorted = [...claims].sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || CLAIM_KINDS.indexOf(a.kind) - CLAIM_KINDS.indexOf(b.kind)));
  return JSON.stringify({ claims: sorted.map((c) => ({ kind: c.kind, file: c.file, line: c.line, quote: c.quote, value: c.value })) });
}

void SyntaxKind;

/**
 * Every line of a slice that would pass the checker's structure rules for some kind, with the
 * numbers written on it: the starting list a person reviews when labelling real code.
 */
export function structuralCandidates(view: SliceView): { kind: ClaimKind; file: string; line: number; quote: string; numbers: number[] }[] {
  const out: { kind: ClaimKind; file: string; line: number; quote: string; numbers: number[] }[] = [];
  const project = new Project({ useInMemoryFileSystem: true, skipLoadingLibFiles: true, compilerOptions: { allowJs: true } });
  let i = 0;
  for (const [file, lines] of view.files) {
    const max = Math.max(0, ...lines.keys());
    const sf = project.createSourceFile(`/c/${i++}.tsx`, Array.from({ length: max }, (_, k) => lines.get(k + 1) ?? "").join("\n"));
    fileNames.set(sf, file);
    for (const [line, text] of lines) {
      if (!text.trim() || /^\s*(\/\/|\/\*|\*)/.test(text)) continue;
      for (const kind of CLAIM_KINDS) {
        if (astCheck(kind, sf, line, view)) continue;
        if (["rate_limit", "input_check", "auth_gate"].includes(kind)) {
          const fn = enclosingFunction(sf, line);
          const calls = view.sinks.filter((x) => x.file === file && fn && x.line >= fn.getStartLineNumber() && x.line <= fn.getEndLineNumber()).map((x) => x.line);
          if (calls.length && calls.every((l) => line > l)) continue;
        }
        out.push({ kind, file, line, quote: text.trim().slice(0, 160).trimEnd(), numbers: [...numbersOnLine(sf, line, view)] });
      }
    }
  }
  return out;
}
