import fs from "node:fs";
import path from "node:path";
import { Node, Project, SyntaxKind, ts, type CallExpression, type SourceFile } from "ts-morph";
import type { DiscoveredRoute, ScanFinding, ScanResult, SinkRef, Unresolved } from "./types.ts";
import { BYOK_RE, evalValue, findProp, hasInputCheck, isStreaming, RATE_CUSTOM_RE, RATE_LIBRARY_RE, RESUMABLE_RE, ruleFor, type ProviderRule } from "./rules.ts";

const MAX_FILES = 400;
const MAX_DEPTH = 2;
const SOURCE_DIRS = ["app", "src", "lib", "utils", "server", "services", "actions", "helpers"];
const EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/;
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build", ".git", ".preflight", "coverage", ".vercel", ".turbo"]);
const METHODS = ["POST", "PUT", "PATCH", "GET", "DELETE"];
const CAP_PROPS = /\b(max_tokens|max_completion_tokens|maxOutputTokens|maxTokens|max_output_tokens)\b/;

// ---------- patterns: what counts as a guard ----------
const AUTH_RE = /\b(auth|getServerSession|currentUser|getAuth|requireUser|requireAuth|getUser|verifyIdToken|getToken|validateRequest|getSession)\s*\(|supabase\.auth\.|clerkClient|withAuth\s*\(/;
// Proven limiters (PASS) and look-alikes (REVIEW) live in rules.ts; RATE_RE is "either", for paid SMS/email.
const RATE_RE = new RegExp(`${RATE_LIBRARY_RE.source}|${RATE_CUSTOM_RE.source}`, "i");
// Input checks: see hasInputCheck in rules.ts (a real size threshold, not `.length > 0`).
const _INPUT_RE_OLD = /\.length\s*(>|>=|<|<=)\s*\d|\.(slice|substring)\(\s*0\s*,\s*\d|\.max\(\s*\d|maxInputChars|content-length|maxLength\b|truncate\w*\(/i;
const PUBLIC_KEY_RE = /\bNEXT_PUBLIC_[A-Z0-9_]*(?:API_?KEY|SECRET|TOKEN|PRIVATE)[A-Z0-9_]*/;
const HARDCODED_KEY_RE = /\b(sk-(?:proj-)?[A-Za-z0-9_-]{24,}|sk-ant-[A-Za-z0-9_-]{24,}|AIza[0-9A-Za-z_-]{35}|AKIA[0-9A-Z]{16}|[sr]k_live_[0-9a-zA-Z]{20,})\b/;
const PLACEHOLDER_RE = /x{4,}|your|example|placeholder|preflight|dummy|fake|test|<|\.\.\./i;
const AI_HOSTS = /api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|api\.groq\.com|openrouter\.ai|api\.mistral\.ai|api\.together\.xyz|api\.deepseek\.com/;

const posix = (p: string) => p.split(path.sep).join("/");

/** Static scan of a Next.js App Router project. Reads code only; never runs it. */
export function scanProject(rootDir: string): ScanResult {
  const started = Date.now();
  seq = 0;
  const root = path.resolve(rootDir);
  const skipped: ScanResult["skipped"] = [];
  const files = listSourceFiles(root);
  if (files.length >= MAX_FILES) skipped.push({ file: "(project)", reason: `stopped at ${MAX_FILES} files; scan a subfolder for full coverage` });

  const project = openProject(root);

  const good: SourceFile[] = [];
  for (const f of files) {
    try {
      const sf = project.addSourceFileAtPath(f);
      const diags = (sf.compilerNode as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] }).parseDiagnostics ?? [];
      if (diags.length) {
        const d = diags[0];
        const line = sf.getLineAndColumnAtPos(d.start).line;
        skipped.push({ file: rel(root, f), reason: `syntax error at line ${line}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}` });
        continue;
      }
      good.push(sf);
    } catch (e) {
      skipped.push({ file: rel(root, f), reason: (e as Error).message });
    }
  }

  const findings: ScanFinding[] = [];
  const unresolved: Unresolved[] = [];
  const routes: DiscoveredRoute[] = [];
  let blocksLiveTest = false;
  const middlewareText = good.filter((sf) => /(^|\/)(src\/)?middleware\.(ts|js)$/.test(rel(root, sf.getFilePath()))).map((sf) => sf.getFullText()).join("\n");

  // ---- keys exposed to the browser or written into the code (every file) ----
  for (const sf of good) {
    const file = rel(root, sf.getFilePath());
    sf.getFullText()
      .split("\n")
      .forEach((text, i) => {
        const pub = text.match(PUBLIC_KEY_RE);
        if (pub)
          findings.push(finding({ failureId: "leaked-key", severity: "critical", confidence: "high", file, line: i + 1, message: `${pub[0]} is copied into the JavaScript every browser downloads: move it server-side, rotate the key, set a provider spend cap (manual fix)`, quote: text.trim() }));
        const hard = text.match(HARDCODED_KEY_RE);
        if (hard && !PLACEHOLDER_RE.test(hard[0])) {
          blocksLiveTest = true;
          findings.push(finding({ failureId: "leaked-key", severity: "critical", confidence: "high", file, line: i + 1, message: `a real-looking API key (${hard[0].slice(0, 7)}…) is written in the code: rotate it now; live attacks are blocked until it is removed`, quote: text.trim().replace(hard[0], `${hard[0].slice(0, 7)}…`) }));
        }
      });
  }

  // ---- routes and server actions ----
  for (const sf of good) {
    const file = rel(root, sf.getFilePath());
    const m = file.match(/^(?:src\/)?app\/(.*?)\/?route\.(?:ts|js|tsx|jsx|mjs)$/);
    const isAction = isUseServer(sf);
    if (!m && !isAction) continue;

    const handlers: { method: string; node: Node; line: number; wrapper?: string; wrapperNode?: Node }[] = [];
    if (m) {
      for (const method of METHODS) {
        const h = exportedHandler(sf, method);
        if (h) handlers.push({ method, ...h });
      }
    } else {
      for (const fn of sf.getFunctions()) if (fn.isExported() && fn.getName()) handlers.push({ method: `ACTION:${fn.getName()}`, node: fn, line: fn.getStartLineNumber() });
      for (const v of sf.getVariableDeclarations()) {
        const init = v.getInitializer();
        if (v.getVariableStatement()?.isExported() && init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init)))
          handlers.push({ method: `ACTION:${v.getName()}`, node: init, line: v.getStartLineNumber() });
      }
    }
    if (!handlers.length) continue;

    const urlPath = m ? "/" + m[1].split("/").filter((s) => s && !/^\(.*\)$/.test(s) && !s.startsWith("@")).join("/") : `action:${file}`;
    const allSinks: Sink[] = [];
    const routeFindings: ScanFinding[] = [];
    let wrapper: string | undefined;
    let bodyTemplate: string | undefined;
    const context = new Set<string>();

    for (const h of handlers) {
      const visited = new Set<Node>();
      const bodies: Node[] = [];
      const sinks: Sink[] = [];
      walk(h.node, 0, [], root, visited, bodies, sinks, unresolved, urlPath);
      allSinks.push(...sinks);
      if (!sinks.length) continue;
      wrapper ??= h.wrapper;
      const text = bodies.map((b) => b.getText()).join("\n");
      bodyTemplate ??= inferBody(text);
      const ctx = { root, route: urlPath, file, line: h.line };

      // 1. auth / rate limit
      const guardedByMiddleware = middlewareText && (AUTH_RE.test(middlewareText) || RATE_RE.test(middlewareText));
      const wrapperKnown = h.wrapper && RATE_LIBRARY_RE.test(h.wrapper);
      const custom = text.match(RATE_CUSTOM_RE);
      // the limiter instance is often created at the top of the file, outside the handler
      const fileImportsLimiter = /@upstash\/ratelimit|rate-limiter-flexible/.test(sf.getImportDeclarations().map((i) => i.getModuleSpecifierValue()).join(" "));
      if (RATE_LIBRARY_RE.test(text) || wrapperKnown || (fileImportsLimiter && /\.(limit|consume)\s*\(/.test(text))) {
        routeFindings.push(finding({ ...ctx, failureId: "rate-limit", severity: "pass", confidence: "high", message: "rate limit found before the paid call" }));
      } else if (custom) {
        // looks like a limit, but a custom function or a quota is not proof: the live flood probe settles it
        routeFindings.push(finding({ ...ctx, failureId: "rate-limit", severity: "review", confidence: "medium", message: `custom limit (${custom[0].replace(/\s*\($/, "()").slice(0, 60)}) found, not proven: \`preflight check\` tests it with a live flood`, quote: custom[0] }));
      } else if (AUTH_RE.test(text)) {
        routeFindings.push(finding({ ...ctx, failureId: "rate-limit", severity: "warn", confidence: "medium", message: "login required, but no rate limit: one signed-in account can still call it without limit" }));
      } else if (h.wrapper) {
        const wtext = h.wrapperNode?.getText() ?? "";
        routeFindings.push(finding({ ...ctx, failureId: "rate-limit", severity: "review", confidence: "low", message: `custom wrapper ${h.wrapper}() may guard this route${/429/.test(wtext) ? " (it can answer 429)" : ""}: needs review`, quote: `export const ${h.method} = ${h.wrapper}(...)` }));
      } else if (guardedByMiddleware) {
        routeFindings.push(finding({ ...ctx, failureId: "rate-limit", severity: "warn", confidence: "low", message: "no guard in the route; middleware.ts mentions auth or rate limiting and may cover it" }));
      } else {
        routeFindings.push(finding({ ...ctx, failureId: "rate-limit", severity: "fail", confidence: "high", message: "no auth or rate limit before the paid call: anyone, including bots, can call it" }));
      }

      // 2. input length: only the handler itself and its wrapper count. A helper's unrelated
      // `items.length > 500` must not pass for a check on the user's request.
      const ownText = bodies[0].getText() + "\n" + (h.wrapperNode?.getText() ?? "");
      const schema = schemaLimit(bodies[0]);
      if (!hasInputCheck(ownText) && schema) routeFindings.push(finding({ ...ctx, failureId: "input-cap", severity: "pass", confidence: "medium", message: `input length is validated by ${schema} (a .max() limit)` }));
      else if (hasInputCheck(ownText)) routeFindings.push(finding({ ...ctx, failureId: "input-cap", severity: "pass", confidence: "medium", message: "input length is checked or trimmed" }));
      else routeFindings.push(finding({ ...ctx, failureId: "input-cap", severity: "fail", confidence: "medium", message: "no input-length check: a huge prompt is forwarded as-is" }));

      const resumable = RESUMABLE_RE.test(sf.getFullText()) || RESUMABLE_RE.test(text);
      if (resumable) context.add("resumable streams: generation continues after a disconnect on purpose, so the user can reconnect");
      if (BYOK_RE.test(text)) context.add("bring your own key: each user's own API key pays for these calls; runaway use costs them, not the app owner");
      for (const s of sinks.filter((s) => s.kind === "ai")) {
        const call = s.node;
        // 3. output cap
        routeFindings.push(capFinding(call, s, ctx));
        // 4. abort signal on streams
        if (s.stream) routeFindings.push(signalFinding(call, s, ctx, resumable));
      }
      for (const s of sinks.filter((s) => s.kind === "ai-fetch"))
        routeFindings.push(finding({ ...ctx, file: s.file, line: s.line, failureId: "max-tokens", severity: "review", confidence: "low", message: `raw fetch to an AI API (${s.provider}): Preflight's mock cannot intercept it and the request body is not checked` }));
      for (const s of sinks.filter((s) => s.kind === "sms" || s.kind === "email"))
        if (!RATE_RE.test(text) && !AUTH_RE.test(text))
          routeFindings.push(finding({ ...ctx, file: s.file, line: s.line, failureId: "paid-api", severity: "fail", confidence: "medium", message: `paid ${s.kind.toUpperCase()} call (${s.provider}) reachable without auth or rate limit: bots can send messages on your bill` }));

      // 5. retry loops around paid calls
      routeFindings.push(...retryFindings(bodies, ctx));
    }

    for (const f of dedupe(routeFindings)) findings.push(f);
    routes.push({
      path: urlPath,
      kind: m ? "route" : "action",
      file,
      line: handlers[0].line,
      methods: handlers.map((h) => h.method),
      sinks: allSinks.map(({ node: _n, ...s }) => s),
      wrapper,
      bodyTemplate,
      ...(context.size ? { context: [...context] } : {}),
      ...(() => {
        const i = sf.getFullText().indexOf("const PREFLIGHT_LIMITS");
        return i >= 0 ? { guardLine: sf.getLineAndColumnAtPos(i).line } : {};
      })(),
      probeable: Boolean(m) && handlers.some((h) => ["POST", "PUT", "PATCH"].includes(h.method)) && allSinks.some((s) => s.kind === "ai"),
    });
  }

  routes.sort((a, b) => a.path.localeCompare(b.path));
  return { root, filesScanned: good.length, skipped, routes, findings, unresolved: collapseAuthNoise(unresolved), blocksLiveTest, durationMs: Date.now() - started };
}

// ---------- helpers ----------

type Sink = SinkRef & { node: CallExpression; rule?: ProviderRule };

/** A ts-morph project for the folder, set up the way the scanner reads it (no files added yet). */
export function openProject(root: string): Project {
  const tsconfig = path.join(root, "tsconfig.json");
  return fs.existsSync(tsconfig)
    ? new Project({ tsConfigFilePath: tsconfig, skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true, skipLoadingLibFiles: true })
    : new Project({ compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve }, skipLoadingLibFiles: true });
}

export function rel(root: string, f: string) {
  return posix(path.relative(root, f));
}

export function listSourceFiles(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    if (out.length >= MAX_FILES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (out.length >= MAX_FILES) return;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) visit(path.join(dir, e.name));
      } else if (EXT.test(e.name) && !e.name.endsWith(".d.ts") && !/\.(test|spec)\./.test(e.name)) out.push(path.join(dir, e.name));
    }
  };
  for (const d of SOURCE_DIRS) visit(path.join(root, d));
  for (const f of ["middleware.ts", "middleware.js"]) if (fs.existsSync(path.join(root, f))) out.push(path.join(root, f));
  return out;
}

function isUseServer(sf: SourceFile) {
  const first = sf.getStatements()[0];
  return Boolean(first && Node.isExpressionStatement(first) && /^['"]use server['"]$/.test(first.getExpression().getText()));
}

export function exportedHandler(sf: SourceFile, method: string): { node: Node; line: number; wrapper?: string; wrapperNode?: Node } | null {
  const fn = sf.getFunction(method);
  if (fn?.isExported()) return { node: fn, line: fn.getStartLineNumber() };
  const v = sf.getVariableDeclaration(method);
  if (!v || !v.getVariableStatement()?.isExported()) return null;
  const init = v.getInitializer();
  if (!init) return null;
  if (Node.isArrowFunction(init) || Node.isFunctionExpression(init)) return { node: init, line: v.getStartLineNumber() };
  if (Node.isCallExpression(init)) {
    // Wrappers can nest: withPreflight(withTeamQuota(handler), {...}). Walk in to the handler.
    const wrappers: string[] = [];
    const wrapperBodies: Node[] = [];
    let call: Node = init;
    while (Node.isCallExpression(call)) {
      wrappers.push(call.getExpression().getText());
      const body = functionBodyOf(call.getExpression());
      if (body) wrapperBodies.push(body);
      const arg = call.getArguments()[0];
      if (!arg) break;
      call = arg;
    }
    let target: Node = call;
    if (Node.isIdentifier(call)) target = functionBodyOf(call) ?? call;
    const wrapperNode = wrapperBodies.length > 1 ? new MultiText(wrapperBodies) : wrapperBodies[0];
    return { node: target, line: v.getStartLineNumber(), wrapper: wrappers.join(" > "), wrapperNode: wrapperNode as unknown as Node | undefined };
  }
  return null;
}

/** Several wrapper bodies read as one block of text (only getText is used). */
class MultiText {
  private nodes: Node[];
  constructor(nodes: Node[]) {
    this.nodes = nodes;
  }
  getText() {
    return this.nodes.map((n) => n.getText()).join("\n");
  }
}

/** Resolves an identifier or property access to a function declared in the project (not node_modules). */
export function functionBodyOf(expr: Node): Node | undefined {
  let sym = expr.getSymbol();
  if (!sym) return undefined;
  if (sym.isAlias()) sym = sym.getAliasedSymbol() ?? sym;
  for (const d of sym.getDeclarations()) {
    const sf = d.getSourceFile();
    if (sf.isInNodeModules() || sf.isDeclarationFile()) continue;
    if (Node.isFunctionDeclaration(d) || Node.isMethodDeclaration(d) || Node.isArrowFunction(d) || Node.isFunctionExpression(d)) return d;
    if (Node.isVariableDeclaration(d)) {
      const init = d.getInitializer();
      if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) return init;
      // const wrapped = withX(withY(handler)): follow the wrappers' first arguments to the handler
      let call: Node | undefined = init;
      for (let i = 0; i < 4 && call && Node.isCallExpression(call); i++) call = call.getArguments()[0];
      if (call && call !== init && (Node.isIdentifier(call) || Node.isArrowFunction(call) || Node.isFunctionExpression(call)))
        return Node.isIdentifier(call) ? functionBodyOf(call) : call;
    }
  }
  return undefined;
}

function rootOrigin(expr: Node): string {
  let e: Node = expr;
  while (Node.isPropertyAccessExpression(e) || Node.isCallExpression(e)) e = Node.isPropertyAccessExpression(e) ? e.getExpression() : e.getExpression();
  if (!Node.isIdentifier(e)) return "";
  let sym = e.getSymbol();
  if (!sym) return "";
  const parts: string[] = [];
  for (const d of sym.getDeclarations()) {
    parts.push(d.getText());
    const imp = d.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
    if (imp) parts.push(imp.getModuleSpecifierValue());
  }
  if (sym.isAlias()) {
    sym = sym.getAliasedSymbol() ?? sym;
    for (const d of sym.getDeclarations()) {
      parts.push(d.getText().slice(0, 300));
      parts.push(...d.getSourceFile().getImportDeclarations().map((i) => i.getModuleSpecifierValue()));
    }
  }
  return parts.join(" ");
}

function classify(call: CallExpression, root: string, via: string[]): Sink | null {
  const callee = call.getExpression().getText().replace(/\s+/g, "");
  const file = rel(root, call.getSourceFile().getFilePath());
  const line = call.getStartLineNumber();
  const firstArg = call.getArguments()[0];
  const argText = firstArg?.getText() ?? "";
  const streamFlag = /\bstream\s*:\s*true\b/.test(argText);
  const base = { callee, file, line, via, node: call };

  const rule = ruleFor(call);
  if (rule) {
    // Twilio's client also has messages.create: a paid SMS, not an AI call
    if (rule.id === "anthropic" && /twilio/i.test(rootOrigin(call.getExpression()))) return { ...base, kind: "sms", provider: "twilio", stream: false };
    return { ...base, kind: "ai", provider: rule.provider, stream: isStreaming(rule, call), rule };
  }
  if (/\.emails\.send$/.test(callee)) return { ...base, kind: "email", provider: "resend", stream: false };
  if (/\.sendMail$/.test(callee)) return { ...base, kind: "email", provider: "nodemailer", stream: false };
  if (/^sgMail\.send$|\.send$/.test(callee) && /@sendgrid/.test(rootOrigin(call.getExpression()))) return { ...base, kind: "email", provider: "sendgrid", stream: false };
  if (/\.verifications\.create$/.test(callee)) return { ...base, kind: "sms", provider: "twilio-verify", stream: false };
  if (callee === "fetch" && AI_HOSTS.test(argText)) return { ...base, kind: "ai-fetch", provider: argText.match(AI_HOSTS)?.[0] ?? "ai", stream: false };
  return null;
}

function walk(node: Node, depth: number, via: string[], root: string, visited: Set<Node>, bodies: Node[], sinks: Sink[], unresolved: Unresolved[], route: string) {
  if (visited.has(node)) return;
  visited.add(node);
  bodies.push(node);
  for (const call of node.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const s = classify(call, root, via);
    if (s) {
      sinks.push(s);
      continue;
    }
    if (depth >= MAX_DEPTH) continue;
    const expr = call.getExpression();
    if (!Node.isIdentifier(expr) && !Node.isPropertyAccessExpression(expr)) continue;
    const target = functionBodyOf(expr);
    if (target) {
      walk(target, depth + 1, [...via, expr.getText()], root, visited, bodies, sinks, unresolved, route);
    } else if (Node.isIdentifier(expr)) {
      // A project import we could not load (outside the scanned folders, or re-exported oddly).
      const sym = expr.getSymbol();
      const imp = sym?.getDeclarations()[0]?.getFirstAncestorByKind(SyntaxKind.ImportDeclaration);
      const spec = imp?.getModuleSpecifierValue();
      if (spec && (spec.startsWith(".") || spec.startsWith("@/") || spec.startsWith("~/")))
        unresolved.push({ route, file: rel(root, call.getSourceFile().getFilePath()), line: call.getStartLineNumber(), reason: `could not follow ${expr.getText()}() from "${spec}"` });
    }
  }
}

/** Resolves an expression to the object literal it is built from, if it is local and simple. */
function objectOf(node: Node | undefined): { text: string; conditional: boolean; resolved: boolean } {
  if (!node) return { text: "", conditional: false, resolved: true };
  if (Node.isObjectLiteralExpression(node)) {
    let text = node.getText();
    let conditional = false;
    let resolved = true;
    for (const p of node.getProperties()) {
      if (Node.isSpreadAssignment(p)) {
        const inner = objectOf(resolveIdent(p.getExpression()));
        text += "\n" + inner.text;
        conditional ||= inner.conditional && CAP_PROPS.test(inner.text + "signal");
        resolved &&= inner.resolved;
      }
    }
    return { text, conditional, resolved };
  }
  if (Node.isConditionalExpression(node)) {
    const a = objectOf(node.getWhenTrue());
    const b = objectOf(node.getWhenFalse());
    return { text: a.text + "\n" + b.text, conditional: true, resolved: a.resolved && b.resolved };
  }
  if (Node.isIdentifier(node)) {
    const r = resolveIdent(node);
    if (r === node) return { text: "", conditional: false, resolved: false };
    return objectOf(r);
  }
  return { text: node.getText(), conditional: false, resolved: !Node.isCallExpression(node) };
}

function resolveIdent(node: Node): Node {
  if (!Node.isIdentifier(node)) return node;
  const d = node.getSymbol()?.getDeclarations()[0];
  if (d && Node.isVariableDeclaration(d)) return d.getInitializer() ?? node;
  return node;
}

/** A property written straight into the object literal after every spread: it always applies. */
function directAfterSpreads(node: Node | undefined, name: RegExp): { name: string; value: string } | null {
  if (!node || !Node.isObjectLiteralExpression(node)) return null;
  const ps = node.getProperties();
  const lastSpread = ps.reduce((i, p, k) => (Node.isSpreadAssignment(p) ? k : i), -1);
  for (const p of ps.slice(lastSpread + 1)) {
    if (!Node.isPropertyAssignment(p) && !Node.isShorthandPropertyAssignment(p)) continue;
    const key = p.getName();
    if (!new RegExp(name.source.replace(/^\\b\(/, "^(").replace(/\)\\b$/, ")$")).test(key)) continue;
    const value = Node.isPropertyAssignment(p) ? (p.getInitializer()?.getText() ?? "") : key;
    if (Node.isPropertyAssignment(p) && Node.isConditionalExpression(p.getInitializer()!)) return null;
    return { name: key, value };
  }
  return null;
}

type Loc = { route: string; file: string; line: number; quote: string };
const capFail = (loc: Loc, why: string) => finding({ ...loc, failureId: "max-tokens", severity: "fail", confidence: "high", message: why });

/** PASS only with proof: a number (or two numbers on both branches) that always applies. */
function capFinding(call: CallExpression, s: Sink, ctx: { route: string; file: string; line: number }): ScanFinding {
  const loc: Loc = { route: ctx.route, file: s.file, line: s.line, quote: call.getText().split("\n")[0].trim() };
  const rule = s.rule;
  if (!rule?.cap) return finding({ ...loc, failureId: "max-tokens", severity: "review", confidence: "low", message: "this kind of call has no known output-cap setting: check it by hand" });
  const optsNode = call.getArguments()[rule.optionsArg];
  const names = rule.cap.props;
  const prop = findProp(optsNode, names, rule.cap.nested);
  if (prop) return capVerdict(loc, prop.name, evalValue(prop.value));
  // not written straight on the call: look through spreads and conditionals
  const opts = objectOf(optsNode);
  const m = opts.text.match(new RegExp(`\\b(${names.join("|")})\\s*:\\s*([^,}\\n]+)`));
  if (m && opts.conditional) return finding({ ...loc, failureId: "max-tokens", severity: "warn", confidence: "medium", message: `${m[1]} is set only under a condition: other requests can run to the model's maximum` });
  if (m) {
    const v = m[2].trim();
    if (/^\d+$/.test(v)) return finding({ ...loc, failureId: "max-tokens", severity: "pass", confidence: "high", message: `${m[1]}: ${v}` });
    if (/^(undefined|null)$/.test(v)) return capFail(loc, `${m[1]}: ${v} is no cap: every answer may run to the model's maximum`);
    return finding({ ...loc, failureId: "max-tokens", severity: "review", confidence: "low", message: `${m[1]} comes from ${v.slice(0, 60)}: could not prove it is a number` });
  }
  if (rule.capElsewhere) return finding({ ...loc, failureId: "max-tokens", severity: "review", confidence: "low", message: `no output cap on this call; it may be set ${rule.capElsewhere}` });
  if (!opts.resolved) return finding({ ...loc, failureId: "max-tokens", severity: "review", confidence: "low", message: "the AI call's options are built elsewhere; could not see an output cap" });
  return capFail(loc, `no ${names[0]}: every answer may run to the model's maximum`);
}

function capVerdict(loc: Loc, name: string, v: ReturnType<typeof evalValue>): ScanFinding {
  switch (v.kind) {
    case "number":
      return finding({ ...loc, failureId: "max-tokens", severity: "pass", confidence: "high", message: `${name}: ${v.value}` });
    case "none":
      return capFail(loc, `${name}: ${v.text} is no cap: every answer may run to the model's maximum`);
    case "sometimes":
      return finding({ ...loc, failureId: "max-tokens", severity: "warn", confidence: "high", message: `${name} is a number only on one branch (${v.text.replace(/\s+/g, " ").slice(0, 70)}): otherwise uncapped` });
    case "signal":
      return finding({ ...loc, failureId: "max-tokens", severity: "review", confidence: "low", message: `${name} is set to ${v.text}: not a number` });
    default:
      return finding({ ...loc, failureId: "max-tokens", severity: "review", confidence: "low", message: `${name} comes from ${v.text.replace(/\s+/g, " ").slice(0, 60)} (${v.why}): could not prove it is a number` });
  }
}

function signalFinding(call: CallExpression, s: Sink, ctx: { route: string; file: string; line: number }, resumable: boolean): ScanFinding {
  const loc: Loc = { route: ctx.route, file: s.file, line: s.line, quote: call.getText().split("\n")[0].trim() };
  const verdict = rawSignalFinding(call, s, loc);
  // Resumable streams keep generating on purpose: a missing signal is a design choice, not a bug.
  if (resumable && verdict.severity !== "pass")
    return finding({ ...loc, failureId: "abort-signal", severity: "review", confidence: "high", message: "resumable stream: generation is meant to continue after a disconnect so the user can reconnect; make sure an output cap and a time limit still bound each stream" });
  return verdict;
}

function rawSignalFinding(call: CallExpression, s: Sink, loc: Loc): ScanFinding {
  const rule = s.rule;
  if (!rule?.signal) return finding({ ...loc, failureId: "abort-signal", severity: "review", confidence: "low", message: "this kind of call has no known abort setting: check by hand that generation stops when the user leaves" });
  const arg = call.getArguments()[rule.signal.arg];
  const prop = findProp(arg, rule.signal.props, true);
  if (prop) {
    const v = evalValue(prop.value);
    if (v.kind === "signal") return finding({ ...loc, failureId: "abort-signal", severity: "pass", confidence: "high", message: `abort signal passed to the streaming call (${v.text})` });
    if (v.kind === "none") return finding({ ...loc, failureId: "abort-signal", severity: "fail", confidence: "high", message: `${prop.name}: ${v.text} passes no signal: generation continues after the user closes the tab` });
    if (v.kind === "sometimes") return finding({ ...loc, failureId: "abort-signal", severity: "warn", confidence: "high", message: "the abort signal is passed only on one branch: other streams keep generating after the user leaves" });
    return finding({ ...loc, failureId: "abort-signal", severity: "review", confidence: "low", message: `${prop.name} comes from ${prop.value?.getText().slice(0, 60) ?? "?"}: could not prove it is the request's signal` });
  }
  const where = objectOf(arg);
  const has = new RegExp(`\\b(${rule.signal.props.join("|")})\\b`).test(where.text);
  if (has && where.conditional) return finding({ ...loc, failureId: "abort-signal", severity: "warn", confidence: "medium", message: "the request's abort signal is passed only under a condition: other streams keep generating after the user leaves" });
  if (has) return finding({ ...loc, failureId: "abort-signal", severity: "review", confidence: "low", message: "a signal is set through a spread object: could not prove it is the request's signal" });
  if (!where.resolved) return finding({ ...loc, failureId: "abort-signal", severity: "review", confidence: "low", message: "request options are built elsewhere; could not see an abort signal" });
  return finding({ ...loc, failureId: "abort-signal", severity: "fail", confidence: "high", message: "streaming call does not receive req.signal: generation continues after the user closes the tab" });
}

function retryFindings(bodies: Node[], ctx: { route: string; file: string; line: number; root: string }): ScanFinding[] {
  const out: ScanFinding[] = [];
  for (const b of bodies) {
    const loops = [...b.getDescendantsOfKind(SyntaxKind.WhileStatement), ...b.getDescendantsOfKind(SyntaxKind.DoStatement), ...b.getDescendantsOfKind(SyntaxKind.ForStatement)];
    for (const loop of loops) {
      const hasPaidCall = loop.getDescendantsOfKind(SyntaxKind.CallExpression).some((c) => classify(c, ctx.root, []) || /retry|request|call|fetch|create|generate|send/i.test(c.getExpression().getText()));
      if (!hasPaidCall) continue;
      const cond = Node.isForStatement(loop) ? loop.getCondition() : Node.isWhileStatement(loop) || Node.isDoStatement(loop) ? loop.getExpression() : undefined;
      const unbounded = !cond || /^(true|1|!0)$/.test(cond.getText().trim());
      if (!unbounded) continue;
      const file = rel(ctx.root, loop.getSourceFile().getFilePath());
      const line = loop.getStartLineNumber();
      const quote = loop.getText().split("\n")[0].trim();
      const incremented = new Set(loop.getDescendantsOfKind(SyntaxKind.PostfixUnaryExpression).concat(loop.getDescendantsOfKind(SyntaxKind.PrefixUnaryExpression) as never[]).map((u) => u.getOperand().getText()));
      const exits = loop.getDescendantsOfKind(SyntaxKind.IfStatement).filter((ifs) => {
        const t = ifs.getExpression().getText();
        const counter = [...incremented].some((v) => new RegExp(`\\b${v.replace(/[.$]/g, "\\$&")}\\b\\s*(>|>=|<|<=|===)`).test(t) || new RegExp(`(>|>=|<|<=)\\s*\\b${v}\\b`).test(t));
        const leaves = ifs.getThenStatement().getDescendantsOfKind(SyntaxKind.ReturnStatement).length + ifs.getThenStatement().getDescendantsOfKind(SyntaxKind.ThrowStatement).length + ifs.getThenStatement().getDescendantsOfKind(SyntaxKind.BreakStatement).length > 0 || /^\s*(return|throw|break)\b/.test(ifs.getThenStatement().getText().replace(/^\{\s*/, ""));
        return counter && leaves;
      });
      if (!exits.length) {
        out.push(finding({ route: ctx.route, file, line, quote, failureId: "retry-cap", severity: "fail", confidence: "high", message: `${quote.replace(/\{$/, "").trim()} retry loop around a paid call has no ceiling` }));
      } else {
        const cond2 = exits[0].getExpression();
        const conditional = Node.isBinaryExpression(cond2) && cond2.getOperatorToken().getText() === "&&" && ![cond2.getLeft(), cond2.getRight()].every((s) => /[<>]=?|===/.test(s.getText()));
        out.push(
          conditional
            ? finding({ route: ctx.route, file, line: exits[0].getStartLineNumber(), quote: exits[0].getExpression().getText(), failureId: "retry-cap", severity: "warn", confidence: "medium", message: "the retry ceiling applies only under a condition; otherwise the loop retries forever" })
            : finding({ route: ctx.route, file, line, quote, failureId: "retry-cap", severity: "pass", confidence: "medium", message: "retry loop has a ceiling" }),
        );
      }
    }
  }
  return out;
}

function inferBody(text: string): string | undefined {
  if (/\b\w+\.messages\b|\{\s*[^}]*\bmessages\b[^}]*\}\s*=\s*await/.test(text)) return undefined; // default shape already sends messages
  const destr = text.match(/const\s*\{\s*([^}]+)\}\s*=\s*await\s+\w+\.json\(\)/);
  const names = destr ? destr[1].split(",").map((s) => s.trim().split(/[\s:=]/)[0]).filter(Boolean) : [];
  const pick = ["prompt", "text", "input", "message", "query", "question", "content"].find((k) => names.includes(k)) ?? names[0];
  return pick ? JSON.stringify({ [pick]: "{{input}}" }) : undefined;
}

let seq = 0;
function finding(f: Omit<ScanFinding, "id" | "source"> & { source?: ScanFinding["source"]; root?: string }): ScanFinding {
  const { root: _r, ...rest } = f;
  return { id: `F${++seq}`, source: "static", ...rest };
}

function dedupe(fs: ScanFinding[]): ScanFinding[] {
  const order = { critical: 0, fail: 1, warn: 2, review: 3, pass: 4 } as const;
  const seen = new Map<string, ScanFinding>();
  for (const f of fs) {
    const key = `${f.route}|${f.failureId}|${f.file}|${f.line}`;
    const prev = seen.get(key);
    if (!prev || order[f.severity] < order[prev.severity]) seen.set(key, f);
  }
  return [...seen.values()];
}

const AUTH_HELPERS = /^could not follow (auth|signIn|signOut|getSession|getServerSession|currentUser|getUser|getAuth|requireUser|requireAuth|validateRequest)\(\)/;

/** Auth helpers the scanner cannot open guard access; they are not AI calls. One line, not dozens. */
function collapseAuthNoise(list: Unresolved[]): Unresolved[] {
  const auth = list.filter((u) => AUTH_HELPERS.test(u.reason));
  if (auth.length < 2) return list;
  const names = [...new Set(auth.map((u) => u.reason.match(/follow (\w+)\(\)/)![1]))];
  const from = [...new Set(auth.map((u) => u.reason.match(/from "([^"]+)"/)?.[1]).filter(Boolean))];
  return [
    ...list.filter((u) => !AUTH_HELPERS.test(u.reason)),
    { file: auth[0].file, line: auth[0].line, reason: `${auth.length} calls to auth helpers (${names.map((x) => x + "()").join(", ")}) from ${from.map((f) => `"${f}"`).join(", ")} not followed: they control access, not AI calls` },
  ];
}

/** A validation schema the handler parses its body with (zod and similar), when its file sets a .max(n). */
function schemaLimit(handler: Node): string | null {
  for (const call of handler.getDescendantsOfKind(SyntaxKind.CallExpression)) {
    const expr = call.getExpression();
    if (!Node.isPropertyAccessExpression(expr) || !/^(parse|safeParse|parseAsync|safeParseAsync)$/.test(expr.getName())) continue;
    const target = expr.getExpression();
    if (!Node.isIdentifier(target)) continue;
    let sym = target.getSymbol();
    if (sym?.isAlias()) sym = sym.getAliasedSymbol() ?? sym;
    const decl = sym?.getDeclarations().find((d) => Node.isVariableDeclaration(d));
    if (!decl || decl.getSourceFile().isInNodeModules()) continue;
    const fileText = decl.getSourceFile().getFullText();
    if (/\bz\.(object|string)\(|yup\.|v\.object\(|t\.type\(/.test(fileText) && /\.max\(\s*\d+/.test(fileText)) return `${target.getText()}`;
  }
  return null;
}
