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
  | "not_in_ai_call"
  | "not_request_input"
  | "value_unbound";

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
    if (cl.kind === "input_check" && !checksRequestInput(sf, cl.line, view)) return drop("not_request_input");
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
      } else if (numberWritten(codeText(view), cl.value)) {
        // elsewhere in the slice, a limit is a named value or a limiter's argument, not any number (`.slice(0, 28)`)
        if (!numberBound(codeText(view), cl.value)) return drop("value_unbound");
        valueCheck = "slice";
      } else return drop("value_not_in_slice");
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

/**
 * The slice's code without its line-number prefixes (so "27| " is not a number in the code), and
 * without HTTP statuses (`status: 429`, `error(429, …)`): a status code is never the limit.
 */
function codeText(view: SliceView): string {
  return [...view.files.values()]
    .map((f) => [...f.values()].join("\n"))
    .join("\n")
    .replace(/["']?status(Code)?["']?\s*:\s*[45]\d\d\b/g, "")
    .replace(/\b(error|json|respon[sd]\w*|status|reply|send|fail|reject|deny)\w*\(\s*[45]\d\d\b/gi, "$1(");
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

/**
 * A number written elsewhere in the slice counts as a limit only where it is bound to a name: a declaration
 * (`const MAX = 20`, `const DAILY = Number(env ?? 2000)`), a property (`limit: 10`), a default (`perMinute = 10`),
 * or an argument of a limiter-like call (`Ratelimit.fixedWindow(5, "30s")`).
 */
function numberBound(text: string, value: number): boolean {
  const n = String(value).split("").join("_?");
  const tok = `(?<![\\w.])${n}(?![\\w])`;
  const forms = [
    new RegExp(`^\\s*(export\\s+)?(const|let|var)\\s+[^=]+=.*${tok}`),
    new RegExp(`[\\w"'\\]]\\s*:\\s*${tok}`),
    new RegExp(`\\b\\w+\\s*=\\s*${tok}`),
    new RegExp(`(limit|window|bucket|throttl|rate|quota|max|per)\\w*\\s*\\([^)]*${tok}`, "i"),
  ];
  // an argument of a string or array method is a position, not a limit
  const strip = (l: string) => l.replace(/\.(slice|substring|substr|split|splice|toFixed|padStart|padEnd|at|charAt|repeat|indexOf)\([^)]*\)/g, ".$1()");
  return text.split("\n").map(strip).some((l) => new RegExp(tok).test(l) && forms.some((f) => f.test(l)));
}

type Source = "request" | "ai" | "stored" | "const" | "unknown";
const REQUEST_RE = /\b(req|request)\s*\.\s*(json|formData|text|body|nextUrl|headers|url|arrayBuffer|blob)\b|\bsearchParams\b/;
const STORED_RE = /\bsupabase\b|\bprisma\b|\.from\(\s*['"`]|\bdb\.\w|\b(findUnique|findFirst|findMany|selectFrom)\b|\bredis\b|\bkv\.get\b|\bgetDocs?\b|\bfirestore\b|\bmongo/i;
const GLOBALS = new Set(["JSON", "Array", "String", "Number", "Math", "Object", "Boolean", "Date", "process", "console", "undefined", "Promise", "Buffer", "encodeURIComponent"]);
const HANDLER = /^(GET|POST|PUT|PATCH|DELETE|handler|middleware)$/;

/**
 * Data flow for an input check: what the trimmed or measured value comes from, followed back through
 * variables, destructuring, `for…of` and helper parameters (their call sites). A check is dropped only
 * when every source is known not to be the request: the model's own answer, stored data, or a constant.
 */
function checksRequestInput(sf: SourceFile, line: number, view: SliceView): boolean {
  const at = sf.getDescendants().filter((n) => n.getStartLineNumber() === line);
  const receivers: Node[] = [];
  for (const n of sf.getDescendants()) {
    if (!Node.isPropertyAccessExpression(n)) continue;
    const name = n.getName();
    const onLine = n.getNameNode().getStartLineNumber() === line;
    if (!onLine) continue;
    if (/^(slice|substring)$/.test(name) && Node.isCallExpression(n.getParent())) receivers.push(n.getExpression());
    if (name === "length" && n.getAncestors().some((a) => Node.isIfStatement(a) && a.getStartLineNumber() === line)) receivers.push(n.getExpression());
  }
  if (!receivers.length) return true; // a 413, a schema .max(): not a value flow we follow
  void at;
  const sinkLines = view.sinks.filter((x) => x.file === fileOf(sf, view)).map((x) => x.line);
  const seen = new Set<Node>();
  const sources = new Set<Source>();
  for (const r of receivers) for (const s of sourcesOf(r, sf, sinkLines, seen, 0)) sources.add(s);
  return !sources.size || sources.has("request") || sources.has("unknown");
}

const flowCache = new WeakMap<Node, Set<Source>>();
function sourcesOf(expr: Node, sf: SourceFile, sinkLines: number[], seen: Set<Node>, depth: number): Set<Source> {
  const cached = flowCache.get(expr);
  if (cached) return cached;
  // a node already being followed (a cycle) adds nothing; too deep is unknown
  if (seen.has(expr)) return new Set();
  if (depth > 8) return new Set(["unknown"]);
  seen.add(expr);
  const out = sourcesOfUncached(expr, sf, sinkLines, seen, depth);
  flowCache.set(expr, out);
  return out;
}

function sourcesOfUncached(expr: Node, sf: SourceFile, sinkLines: number[], seen: Set<Node>, depth: number): Set<Source> {
  const out = new Set<Source>();
  const start = expr.getStartLineNumber();
  const end = expr.getEndLineNumber();
  if (sinkLines.some((l) => l >= start && l <= end) && [expr, ...expr.getDescendants()].some((d) => Node.isCallExpression(d) && sinkLines.includes(d.getStartLineNumber()))) {
    out.add("ai");
    return out;
  }
  const text = expr.getText();
  if (REQUEST_RE.test(text)) {
    out.add("request");
    return out;
  }
  if (STORED_RE.test(text)) {
    out.add("stored");
    return out;
  }
  const ids = [expr, ...expr.getDescendants()].filter((d) => {
    if (!Node.isIdentifier(d)) return false;
    const p = d.getParent();
    if (p && Node.isPropertyAccessExpression(p) && p.getNameNode() === d) return false;
    if (p && Node.isCallExpression(p) && p.getExpression() === d) return false;
    if (p && Node.isPropertyAssignment(p) && p.getNameNode() === d) return false;
    return !GLOBALS.has(d.getText());
  });
  if (!ids.length) {
    out.add("const");
    return out;
  }
  for (const id of ids) {
    const name = id.getText();
    if (name === "req" || name === "request") {
      out.add("request");
      continue;
    }
    const found = resolve(id, sf, sinkLines, seen, depth);
    for (const s of found) out.add(s);
  }
  return out;
}

/** The declaration a name refers to at this place: the innermost enclosing scope that declares it. */
function resolve(id: Node, sf: SourceFile, sinkLines: number[], seen: Set<Node>, depth: number): Set<Source> {
  const name = id.getText();
  const out = new Set<Source>();
  const scopeOf = (d: Node): Node =>
    Node.isParameterDeclaration(d)
      ? d.getParent()
      : d.getAncestors().find((a) => Node.isBlock(a) || Node.isSourceFile(a) || Node.isForOfStatement(a) || Node.isForInStatement(a) || Node.isForStatement(a) || Node.isArrowFunction(a) || Node.isFunctionDeclaration(a) || Node.isFunctionExpression(a) || Node.isMethodDeclaration(a)) ?? sf;
  const contains = (scope: Node) => scope.getPos() <= id.getPos() && id.getEnd() <= scope.getEnd();
  const decls = sf.getDescendants().filter(
    (d) =>
      (Node.isVariableDeclaration(d) && Node.isIdentifier(d.getNameNode()) && d.getName() === name) ||
      (Node.isBindingElement(d) && d.getName() === name) ||
      (Node.isParameterDeclaration(d) && Node.isIdentifier(d.getNameNode()) && d.getName() === name),
  );
  const visible = decls.map((d) => ({ d, scope: scopeOf(d) })).filter((x) => contains(x.scope));
  if (!visible.length) {
    out.add("unknown");
    return out;
  }
  const inner = Math.max(...visible.map((x) => x.scope.getPos()));
  for (const { d } of visible.filter((x) => x.scope.getPos() === inner)) {
    if (Node.isVariableDeclaration(d)) {
      const init = d.getInitializer();
      const forOf = d.getAncestors().find((a) => Node.isForOfStatement(a) || Node.isForInStatement(a));
      const src = init ?? (forOf && (Node.isForOfStatement(forOf) || Node.isForInStatement(forOf)) ? forOf.getExpression() : undefined);
      if (!src) out.add("unknown");
      else for (const s of sourcesOf(src, sf, sinkLines, seen, depth + 1)) out.add(s);
    } else if (Node.isBindingElement(d)) {
      const decl = d.getAncestors().find(Node.isVariableDeclaration);
      const par = d.getAncestors().find(Node.isParameterDeclaration);
      const init = decl?.getInitializer();
      if (init) for (const s of sourcesOf(init, sf, sinkLines, seen, depth + 1)) out.add(s);
      else if (par) for (const s of paramSources(par, sf, sinkLines, seen, depth)) out.add(s);
      else out.add("unknown");
    } else if (Node.isParameterDeclaration(d)) for (const s of paramSources(d, sf, sinkLines, seen, depth)) out.add(s);
  }
  return out;
}

/** A parameter: the request in a route handler, else whatever its call sites in the slice pass. */
function paramSources(p: import("ts-morph").ParameterDeclaration, sf: SourceFile, sinkLines: number[], seen: Set<Node>, depth: number): Set<Source> {
  const out = new Set<Source>();
  const fn = p.getParent();
  const type = p.getTypeNode()?.getText() ?? "";
  let fname = "";
  if (Node.isFunctionDeclaration(fn)) fname = fn.getName() ?? "";
  else if ((Node.isArrowFunction(fn) || Node.isFunctionExpression(fn)) && Node.isVariableDeclaration(fn.getParent())) fname = (fn.getParent() as import("ts-morph").VariableDeclaration).getName();
  if (HANDLER.test(fname) || /\b(Next)?Request\b/.test(type)) {
    out.add("request");
    return out;
  }
  if (!fname || !Node.isFunctionDeclaration(fn) && !Node.isArrowFunction(fn) && !Node.isFunctionExpression(fn)) {
    out.add("unknown");
    return out;
  }
  const index = (fn as import("ts-morph").FunctionDeclaration).getParameters().indexOf(p);
  const calls = sf.getDescendants().filter((c) => Node.isCallExpression(c) && c.getExpression().getText() === fname) as import("ts-morph").CallExpression[];
  if (!calls.length) {
    out.add("unknown");
    return out;
  }
  for (const c of calls) {
    const arg = c.getArguments()[index];
    if (!arg) out.add("unknown");
    else for (const s of sourcesOf(arg, sf, sinkLines, seen, depth + 1)) out.add(s);
  }
  return out;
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
