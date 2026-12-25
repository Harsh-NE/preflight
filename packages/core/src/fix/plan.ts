// Turns what `scan` found and `check` proved into small, deterministic source edits.
// Every edit is computed from the syntax tree, applied as text so the rest of the file keeps its
// formatting, and carries a `preflight:` comment naming the attack it answers.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Node, Project, SyntaxKind, ts, type CallExpression, type ObjectLiteralExpression, type SourceFile } from "ts-morph";
import type { PreflightConfig } from "../config.ts";
import type { CheckReport, FailureId, ProbeResult } from "../types.ts";
import type { ScanFinding, ScanResult } from "../discover/types.ts";
import { GUARD_FILE_TS } from "./guard-template.ts";
import { PRICES } from "../pricing.ts";

export interface TextEdit {
  pos: number;
  end: number;
  text: string;
  /** Changes this edit belongs to (one, unless two fixes share an options object). */
  ids?: string[];
}

export interface FixChange {
  id: string;
  route: string;
  file: string;
  /** Line in the original file. */
  line: number;
  failureId: Exclude<FailureId, "leaked-key" | "spoof-bypass">;
  title: string;
  /** What the live attack (or the scan) showed. */
  evidence: string;
  /** This change's own edits, against the original file text. */
  edits: TextEdit[];
  /** Needs the guard file (lib/preflight-guard.ts). */
  needsGuard?: boolean;
}

export interface ManualStep {
  route?: string;
  file: string;
  line: number;
  failureId: FailureId | "paid-api";
  message: string;
}

export interface FixPlan {
  root: string;
  guard: { file: string; create: boolean; content: string } | null;
  changes: FixChange[];
  /** New content per file (relative path -> text), every change applied. */
  files: Map<string, { before: string; after: string }>;
  manual: ManualStep[];
  /** Problems the scan reported that need no edit, with the reason. */
  skipped: { route: string; failureId: string; reason: string }[];
  limits: { maxRpm: number; routeRpm: number; maxInputChars: number; maxTokens: number; maxRetries: number; reasoning: boolean };
}

const PROBE_FOR: Record<string, ProbeResult["probe"][]> = {
  "rate-limit": ["flood", "spoof"],
  "input-cap": ["oversize"],
  "max-tokens": ["output-cap"],
  "abort-signal": ["zombie"],
  "retry-cap": ["retry-storm"],
};

const AI_CALLEE = /\.chat\.completions\.create$|\.completions\.create$|\.responses\.create$|\.messages\.(create|stream)$|^(streamText|generateText|streamObject|generateObject|streamUI)$|(^|\.)generateContent(Stream)?$/;
const n = (x: number) => x.toLocaleString("en-US");

/**
 * inline (default): the rate limit and input cap are written into each route file, readable and
 * editable where they run. helper: one shared lib/preflight-guard.ts and a withPreflight() wrapper.
 */
export type FixStyle = "inline" | "helper";

export function planFixes(scan: ScanResult, last: CheckReport | null, config: PreflightConfig, opts: { style?: FixStyle } = {}): FixPlan {
  const style: FixStyle = opts.style ?? "inline";
  const root = scan.root;
  const limits = {
    maxRpm: config.guards.maxRpm,
    routeRpm: config.guards.routeRpm ?? config.guards.maxRpm * 2,
    maxInputChars: config.guards.maxInputChars,
    // Reasoning models (gpt-6-luna, …) count reasoning tokens against the cap and take
    // max_completion_tokens; a 500-token cap there can leave answers empty.
    reasoning: PRICES.models[config.pricing.model]?.reasoning ?? false,
    maxTokens: PRICES.models[config.pricing.model]?.reasoning ? config.guards.maxTokensReasoning : config.guards.maxTokens,
    maxRetries: config.guards.maxRetries,
  };
  const plan: FixPlan = { root, guard: null, changes: [], files: new Map(), manual: [], skipped: [], limits };
  const project = new Project({ compilerOptions: { allowJs: true, jsx: ts.JsxEmit.Preserve }, skipAddingFilesFromTsConfig: true });
  const sources = new Map<string, SourceFile>();
  const sourceOf = (rel: string) => {
    let sf = sources.get(rel);
    if (!sf) {
      sf = project.addSourceFileAtPath(path.join(root, rel));
      sources.set(rel, sf);
    }
    return sf;
  };
  const edits = new Map<string, TextEdit[]>();
  const props = new Map<string, { call: CallExpression; index: number; items: { prop: string; comment: string; id: string }[] }>();
  let seq = 0;
  // Edits are queued before the change that owns them is recorded, so they take the next id.
  const nextId = () => `C${seq + 1}`;
  const addEdit = (file: string, e: TextEdit) => edits.set(file, [...(edits.get(file) ?? []), { ...e, ids: e.ids ?? [nextId()] }]);
  const addProp = (file: string, call: CallExpression, index: number, prop: string, comment: string) => {
    const key = `${file}#${call.getStart()}#${index}`;
    const entry = props.get(key) ?? { call, index, items: [] };
    if (!entry.items.some((i) => i.prop === prop)) entry.items.push({ prop, comment, id: nextId() });
    props.set(key, entry);
  };
  const change = (c: Omit<FixChange, "id" | "edits">) => plan.changes.push({ id: `C${++seq}`, edits: [], ...c });

  const probesOf = (route: string) => last?.routes.find((r) => r.path === route)?.probes ?? [];
  const probe = (route: string, id: ProbeResult["probe"]) => probesOf(route).find((p) => p.probe === id);
  /** Live evidence for a problem: failed probes win; "passed" means the live test disagrees with the scan. */
  const live = (route: string, failureId: string): { failed: ProbeResult[]; passed: boolean } => {
    const ps = (PROBE_FOR[failureId] ?? []).map((id) => probe(route, id)).filter((p): p is ProbeResult => Boolean(p));
    const failed = ps.filter((p) => p.outcome === "fail");
    return { failed, passed: ps.length > 0 && failed.length === 0 && ps.every((p) => p.outcome === "pass") };
  };

  // ---- the guard file: one per project, imported by every wrapped route ----
  const libDir = fs.existsSync(path.join(root, "src", "app")) ? "src/lib" : "lib";
  const isJs = !fs.existsSync(path.join(root, "tsconfig.json"));
  const guardRel = `${libDir}/preflight-guard.${isJs ? "js" : "ts"}`;
  const guardContent = isJs ? ts.transpileModule(GUARD_FILE_TS, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText : GUARD_FILE_TS;
  const alias = aliasFor(root, libDir);
  const importSpec = (fromFile: string) => {
    if (alias) return alias;
    let r = path.posix.relative(path.posix.dirname(fromFile), `${libDir}/preflight-guard`);
    if (!r.startsWith(".")) r = "./" + r;
    return r;
  };

  const findingsBy = new Map<string, ScanFinding[]>();
  for (const f of scan.findings) {
    if (f.source !== "static" || !f.route) continue;
    findingsBy.set(f.route, [...(findingsBy.get(f.route) ?? []), f]);
  }

  // leaked keys: never auto-fixed
  for (const f of scan.findings.filter((f) => f.failureId === "leaked-key" && f.source === "static"))
    plan.manual.push({ file: f.file, line: f.line, failureId: "leaked-key", message: f.message.replace(/ \(manual fix\)$/, "") });

  for (const route of scan.routes) {
    const fs_ = findingsBy.get(route.path) ?? [];
    const bad = (f: ScanFinding) => f.severity === "fail" || f.severity === "warn";

    // ---- 1. rate limit + input cap: wrap the exported handler ----
    const rate = fs_.find((f) => f.failureId === "rate-limit");
    const input = fs_.find((f) => f.failureId === "input-cap");
    const rateLive = live(route.path, "rate-limit");
    const inputLive = live(route.path, "input-cap");
    const needRate = rate && ((rate.severity === "fail" && !rateLive.passed) || rateLive.failed.length > 0);
    const needInput = input && ((input.severity === "fail" && !inputLive.passed) || inputLive.failed.length > 0);
    if (rate && rate.severity !== "pass" && rate.severity !== "fail" && !needRate)
      plan.skipped.push({ route: route.path, failureId: "rate-limit", reason: rateLive.passed ? "the live flood and spoofing probes passed" : "needs review; run `preflight check` so a live probe can settle it" });
    if (needRate || needInput) {
      if (route.kind !== "route") {
        plan.manual.push({ route: route.path, file: route.file, line: route.line, failureId: "rate-limit", message: "server action: call a rate limiter at the top of the action (wrapping is only automatic for route handlers)" });
      } else if ((route.wrapper && /withPreflight/.test(route.wrapper)) || /\bpreflightTakeLimit\(/.test(sourceOf(route.file).getFullText())) {
        plan.skipped.push({ route: route.path, failureId: "rate-limit", reason: "already guarded by Preflight (its limits may need tuning)" });
      } else if (style === "inline") {
        const sf = sourceOf(route.file);
        const evidence = [...rateLive.failed, ...inputLive.failed].map(shortEvidence).join("; ") || [needRate && rate && shortStatic(rate), needInput && input && shortStatic(input)].filter(Boolean).join("; ");
        const inl = inlineGuard(sf, route.methods.filter((m) => ["POST", "PUT", "PATCH"].includes(m)), limits, `preflight: ${evidence}`);
        if (!inl.ok) {
          plan.manual.push({ route: route.path, file: route.file, line: route.line, failureId: "rate-limit", message: `${inl.reason}: add a rate limit and an input-size check at the top of the handler` });
        } else {
          for (const e of inl.edits) addEdit(route.file, e);
          change({
            route: route.path,
            file: route.file,
            line: route.line,
            failureId: needRate ? "rate-limit" : "input-cap",
            title: `rate limit ${limits.maxRpm}/min per client and ${limits.routeRpm}/min for the route, newest message capped at ${n(limits.maxInputChars)} chars (written into the route)`,
            evidence,
          });
        }
      } else {
        const sf = sourceOf(route.file);
        const wrapped = wrapExports(sf, route.methods.filter((m) => ["POST", "PUT", "PATCH"].includes(m)), limits, (comment) => comment);
        const evidence = [...rateLive.failed, ...inputLive.failed].map(shortEvidence).join("; ") || [needRate && rate && shortStatic(rate), needInput && input && shortStatic(input)].filter(Boolean).join("; ");
        if (!wrapped.ok) {
          plan.manual.push({ route: route.path, file: route.file, line: route.line, failureId: "rate-limit", message: `${wrapped.reason}: wrap the handler yourself, e.g. export const POST = withPreflight(handler, ${limitsText(limits)})` });
        } else {
          const comment = `preflight: ${evidence}`;
          for (const e of wrapped.edits(comment)) addEdit(route.file, e);
          addEdit(route.file, importEdit(sf, importSpec(route.file)));
          change({
            route: route.path,
            file: route.file,
            line: route.line,
            failureId: needRate ? "rate-limit" : "input-cap",
            title: `withPreflight: ${limits.maxRpm}/min per client, ${limits.routeRpm}/min for the route, ${n(limits.maxInputChars)}-char input cap`,
            evidence,
            needsGuard: true,
          });
          plan.guard = { file: guardRel, create: !fs.existsSync(path.join(root, guardRel)), content: guardContent };
        }
      }
    }

    // ---- 2-3. output cap and abort signal on each AI call ----
    for (const f of fs_.filter((f) => (f.failureId === "max-tokens" || f.failureId === "abort-signal") && f.severity !== "pass")) {
      const lv = live(route.path, f.failureId);
      if (!bad(f)) {
        plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: f.failureId, message: f.message });
        continue;
      }
      if (lv.passed) {
        plan.skipped.push({ route: route.path, failureId: f.failureId, reason: `the live ${PROBE_FOR[f.failureId][0]} probe passed` });
        continue;
      }
      const sf = sourceOf(f.file);
      const call = sf.getDescendantsOfKind(SyntaxKind.CallExpression).find((c) => c.getStartLineNumber() === f.line && AI_CALLEE.test(c.getExpression().getText().replace(/\s+/g, "")));
      const evidence = lv.failed.map(shortEvidence).join("; ") || shortStatic(f);
      if (!call) {
        plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: f.failureId, message: f.message });
        continue;
      }
      const provider = providerOf(call);
      if (f.failureId === "max-tokens") {
        const prop = { openai: limits.reasoning ? "max_completion_tokens" : "max_tokens", responses: "max_output_tokens", anthropic: "max_tokens", vercel: "maxOutputTokens", gemini: "" }[provider];
        const first = call.getArguments()[0];
        if (!prop || !first || !Node.isObjectLiteralExpression(first)) {
          plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: f.failureId, message: `${f.message}: set ${prop || "the output-token limit"} on this call yourself (its options are not written inline)` });
          continue;
        }
        if (first.getProperty(prop) && !first.getProperties().some(Node.isSpreadAssignment)) {
          plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: f.failureId, message: `${prop} is set, but not to a fixed number: make it one (e.g. ${prop}: ${limits.maxTokens})` });
          continue;
        }
        addProp(f.file, call, 0, `${prop}: ${limits.maxTokens}`, `preflight: ${evidence}${limits.reasoning ? "; reasoning tokens count toward this cap" : ""}`);
        change({ route: route.path, file: f.file, line: f.line, failureId: "max-tokens", title: `${prop}: ${limits.maxTokens} on every call`, evidence });
      } else {
        const fn = requestParam(call);
        if (provider === "gemini" || !fn) {
          plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: f.failureId, message: `${f.message}: pass the incoming request's signal into this call` });
          continue;
        }
        if (provider === "vercel") addProp(f.file, call, 0, `abortSignal: ${fn}.signal`, `preflight: ${evidence}`);
        else addProp(f.file, call, 1, `signal: ${fn}.signal`, `preflight: ${evidence}`);
        change({ route: route.path, file: f.file, line: f.line, failureId: "abort-signal", title: `stop generating when the user leaves (${fn}.signal)`, evidence });
      }
    }

    // ---- 4. retry ceiling ----
    for (const f of fs_.filter((f) => f.failureId === "retry-cap" && bad(f))) {
      const lv = live(route.path, "retry-cap");
      if (lv.passed) {
        plan.skipped.push({ route: route.path, failureId: "retry-cap", reason: "the live retry-storm probe passed" });
        continue;
      }
      const sf = sourceOf(f.file);
      const loop = loopAt(sf, f.line);
      const evidence = lv.failed.map(shortEvidence).join("; ") || shortStatic(f);
      const body = loop && (Node.isWhileStatement(loop) || Node.isDoStatement(loop) || Node.isForStatement(loop)) ? loop.getStatement() : undefined;
      if (!loop || !body || !Node.isBlock(body)) {
        plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: "retry-cap", message: `${f.message}: stop after ${limits.maxRetries + 1} attempts` });
        continue;
      }
      const counter = freeName(sf, "preflightAttempts");
      const attempts = limits.maxRetries + 1;
      const inHandler = returnsResponse(loop);
      const stop = inHandler
        ? `return Response.json({ error: "The AI service is busy. Please try again shortly." }, { status: 503 });`
        : `throw new Error("AI service busy: gave up after ${attempts} attempts");`;
      const indent = lineIndent(sf, loop.getStart());
      const inner = lineIndent(sf, body.getStatements()[0]?.getStart() ?? body.getStart()) || indent + "  ";
      addEdit(f.file, { pos: loop.getStart(), end: loop.getStart(), text: `let ${counter} = 0; // preflight: ${evidence}\n${indent}` });
      const open = body.getStart() + 1;
      addEdit(f.file, { pos: open, end: open, text: `\n${inner}if (++${counter} > ${attempts}) ${stop} // preflight: at most ${attempts} attempts` });
      // The SDK's own retries multiply the loop's: one request x 3 SDK tries x every loop pass.
      for (const c of body.getDescendantsOfKind(SyntaxKind.CallExpression)) {
        const p = AI_CALLEE.test(c.getExpression().getText().replace(/\s+/g, "")) ? providerOf(c) : null;
        if (p === "openai" || p === "responses" || p === "anthropic") addProp(f.file, c, 1, "maxRetries: 0", "preflight: the loop above already retries; SDK retries would multiply it");
      }
      change({ route: route.path, file: f.file, line: f.line, failureId: "retry-cap", title: `retry ceiling: ${attempts} attempts, then ${inHandler ? "503" : "an error"}`, evidence });
    }

    for (const f of fs_.filter((f) => f.failureId === "paid-api" && f.severity === "fail"))
      plan.manual.push({ route: route.path, file: f.file, line: f.line, failureId: "paid-api", message: f.message });
  }

  // ---- merge property additions (one edit per options object) ----
  for (const [key, { call, index, items }] of props) {
    const file = key.split("#")[0];
    const e = propsEdit(call, index, items);
    if (e) addEdit(file, { ...e, ids: [...new Set(items.map((i) => i.id))] });
    else plan.manual.push({ file, line: call.getStartLineNumber(), failureId: "max-tokens", message: `could not add ${items.map((i) => i.prop).join(", ")} to this call: add it by hand` });
  }

  // ---- each change gets its own edits; changes that share an edit are offered as one ----
  groupChanges(plan, edits);

  // ---- build the new files ----
  for (const [file, list] of edits) {
    const before = sourceOf(file).getFullText();
    plan.files.set(file, { before, after: applyEdits(before, list) });
  }
  plan.changes.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  return plan;
}

// ---------- edit builders ----------

/** The handler function behind an exported method, if Preflight can rewrite it. */
function handlerFn(sf: SourceFile, method: string): Node | null {
  const isFn = (n: Node | undefined) => Boolean(n && (Node.isFunctionDeclaration(n) || Node.isArrowFunction(n) || Node.isFunctionExpression(n)));
  const byName = (name: string): Node | null => {
    const f = sf.getFunction(name);
    if (f) return f;
    const init = sf.getVariableDeclaration(name)?.getInitializer();
    return isFn(init) ? init! : null;
  };
  const fn = sf.getFunction(method);
  if (fn?.isExported()) return fn;
  const v = sf.getVariableDeclaration(method);
  if (!v?.getVariableStatement()?.isExported()) return null;
  let init: Node | undefined = v.getInitializer();
  // through wrappers: withTeamQuota(explain) -> explain
  while (init && Node.isCallExpression(init)) init = init.getArguments()[0];
  if (!init) return null;
  if (isFn(init)) return init;
  if (Node.isIdentifier(init)) return byName(init.getText());
  return null;
}

/** The inline fix: a check at the top of each handler, and small functions in the same file. */
function inlineGuard(sf: SourceFile, methods: string[], limits: FixPlan["limits"], comment: string): { ok: true; edits: TextEdit[] } | { ok: false; reason: string } {
  const edits: TextEdit[] = [];
  const done = new Set<Node>();
  const checks = (req: string, indent: string) =>
    `\n${indent}// ${comment}` +
    `\n${indent}const preflightTooBigReason = preflightTooBig(await ${req}.clone().text());` +
    `\n${indent}if (preflightTooBigReason) return Response.json({ error: preflightTooBigReason }, { status: 413 });` +
    `\n${indent}if (!preflightTakeLimit(${req})) return Response.json({ error: "Too many requests. Try again in a minute." }, { status: 429, headers: { "retry-after": "60" } });`;
  for (const method of methods) {
    // Exported through a wrapper (export const POST = withTeamQuota(explain)): run the checks BEFORE
    // the wrapper, so requests it turns away still count against the route-wide limit.
    const v = sf.getVariableDeclaration(method);
    const init = v?.getInitializer();
    if (v?.getVariableStatement()?.isExported() && init && Node.isCallExpression(init)) {
      const stmt = v.getVariableStatement()!;
      const ts = /\.tsx?$/.test(sf.getFilePath());
      const name = freeName(sf, `preflightWrapped${method}`);
      const indent = lineIndent(sf, stmt.getStart());
      edits.push({
        pos: stmt.getStart(),
        end: stmt.getEnd(),
        text:
          `const ${name} = ${init.getText()};\n` +
          `${indent}export async function ${method}(...args${ts ? `: Parameters<typeof ${name}>` : ""}) {\n` +
          `${indent}  const req = args[0];` +
          checks("req", indent + "  ") +
          `\n${indent}  return ${name}(...args);\n${indent}}`,
      });
      continue;
    }
    const fn = handlerFn(sf, method);
    if (!fn) return { ok: false, reason: `${method} is exported in a form Preflight does not rewrite` };
    if (done.has(fn)) continue;
    done.add(fn);
    const f = fn as unknown as { getBody(): Node | undefined; getParameters(): { getName(): string }[]; isAsync(): boolean };
    const body = f.getBody();
    if (!body || !Node.isBlock(body)) return { ok: false, reason: `${method}'s handler has no block body` };
    const req = f.getParameters()[0]?.getName();
    if (!req) return { ok: false, reason: `${method}'s handler does not take the request` };
    if (!f.isAsync()) {
      const kw = Node.isFunctionDeclaration(fn) || Node.isFunctionExpression(fn) ? fn.getFirstChildByKind(SyntaxKind.FunctionKeyword) : null;
      const at = kw ? kw.getStart() : fn.getStart();
      edits.push({ pos: at, end: at, text: "async " });
    }
    const first = body.getStatements()[0];
    const indent = first ? lineIndent(sf, first.getStart()) : lineIndent(sf, body.getStart()) + "  ";
    const open = body.getStart() + 1;
    edits.push({ pos: open, end: open, text: checks(req, indent) });
  }
  const isTs = /\.tsx?$/.test(sf.getFilePath());
  const helper = inlineHelpers(limits, isTs);
  const imports = sf.getImportDeclarations();
  const at = imports.length ? imports[imports.length - 1].getEnd() : 0;
  edits.push({ pos: at, end: at, text: (imports.length ? "\n\n" : "") + helper + (imports.length ? "" : "\n") });
  return { ok: true, edits };
}

function inlineHelpers(l: FixPlan["limits"], ts: boolean): string {
  const t = (s: string) => (ts ? s : "");
  return [
    `// ---- preflight: request limits (written by \`preflight fix\`; yours to read, tune and keep) ----`,
    `// Counters live in this server's memory: right for one long-running server. On serverless hosts`,
    `// each instance counts on its own, so use a shared store (e.g. Redis) there.`,
    `const PREFLIGHT_LIMITS = { maxRpm: ${l.maxRpm}, routeRpm: ${l.routeRpm}, maxInputChars: ${l.maxInputChars}, maxBodyChars: ${l.maxInputChars * 32} };`,
    `const preflightClients = new Map${t("<string, { start: number; count: number }>")}();`,
    `const preflightRoute = { start: 0, count: 0 };`,
    ``,
    `/** Why the request is too big to send to an AI model (answered with 413), or null. In a chat only the`,
    ` * newest message is capped; the history is bounded by the whole-body limit. */`,
    `function preflightTooBig(body${t(": string")})${t(": string | null")} {`,
    `  if (body.length > PREFLIGHT_LIMITS.maxBodyChars) return "Request too large";`,
    `  let json${t(": any")};`,
    `  try {`,
    `    json = JSON.parse(body);`,
    `  } catch {`,
    `    return body.length > PREFLIGHT_LIMITS.maxInputChars ? "Message too long" : null;`,
    `  }`,
    `  const texts${t(": string[]")} = Array.isArray(json?.messages)`,
    `    ? [JSON.stringify(json.messages.at(-1)?.content ?? "")]`,
    `    : Object.values(json ?? {}).filter((v) => typeof v === "string")${t(" as string[]")};`,
    `  return texts.some((text) => text.length > PREFLIGHT_LIMITS.maxInputChars) ? "Message too long" : null;`,
    `}`,
    ``,
    `/** Counts one request; false when this client, or the route as a whole, is over its limit for the minute.`,
    ` * Clients are told apart by X-Forwarded-For, which a client can forge unless your host overwrites it: the`,
    ` * route-wide limit still caps forged IPs. If users sign in, key on their id instead. */`,
    `function preflightTakeLimit(req${t(": Request")})${t(": boolean")} {`,
    `  const now = Date.now();`,
    `  const key = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";`,
    `  if (preflightClients.size > 10_000) preflightClients.clear();`,
    `  const client = preflightClients.get(key) ?? { start: now, count: 0 };`,
    `  if (now - client.start >= 60_000) Object.assign(client, { start: now, count: 0 });`,
    `  if (now - preflightRoute.start >= 60_000) Object.assign(preflightRoute, { start: now, count: 0 });`,
    `  if (client.count >= PREFLIGHT_LIMITS.maxRpm || preflightRoute.count >= PREFLIGHT_LIMITS.routeRpm) return false;`,
    `  client.count++;`,
    `  preflightRoute.count++;`,
    `  preflightClients.set(key, client);`,
    `  return true;`,
    `}`,
    `// ---- end preflight ----`,
  ].join("\n");
}

function groupChanges(plan: FixPlan, edits: Map<string, TextEdit[]>) {
  const parent = new Map(plan.changes.map((c) => [c.id, c.id]));
  const find = (x: string): string => (parent.get(x) === x ? x : find(parent.get(x)!));
  for (const list of edits.values()) for (const e of list) for (const id of e.ids ?? []) parent.set(find(id), find(e.ids![0]));
  const byId = new Map(plan.changes.map((c) => [c.id, c]));
  const merged: FixChange[] = [];
  for (const c of plan.changes) {
    const root = byId.get(find(c.id))!;
    if (root !== c) {
      root.title = `${root.title} + ${c.title}`;
      if (!root.evidence.includes(c.evidence)) root.evidence = `${root.evidence}; ${c.evidence}`;
      root.needsGuard ||= c.needsGuard;
    } else merged.push(c);
  }
  for (const [, list] of edits)
    for (const e of list) {
      const owner = byId.get(find(e.ids![0]))!;
      e.ids = [owner.id];
      owner.edits.push(e);
    }
  plan.changes = merged.filter((c) => c.edits.length > 0);
}

function limitsText(l: FixPlan["limits"]) {
  return `{ maxRpm: ${l.maxRpm}, routeRpm: ${l.routeRpm}, maxInputChars: ${l.maxInputChars} }`;
}

function wrapExports(sf: SourceFile, methods: string[], limits: FixPlan["limits"], _c: (s: string) => string): { ok: true; edits: (comment: string) => TextEdit[] } | { ok: false; reason: string } {
  const out: ((comment: string) => TextEdit[])[] = [];
  for (const method of methods) {
    const fn = sf.getFunction(method);
    if (fn?.isExported()) {
      const refs = sf.getDescendantsOfKind(SyntaxKind.Identifier).filter((i) => i.getText() === method).length;
      if (refs > 1) return { ok: false, reason: `${method} is referenced elsewhere in the file` };
      if (fn.isDefaultExport() || fn.isGenerator()) return { ok: false, reason: `${method} is declared in a form Preflight does not rewrite` };
      const name = freeName(sf, `${method.toLowerCase()}Handler`);
      const nameNode = fn.getNameNode()!;
      out.push((comment) => [
        { pos: fn.getStart(), end: nameNode.getEnd(), text: `${fn.isAsync() ? "async " : ""}function ${name}` },
        { pos: sf.getEnd(), end: sf.getEnd(), text: `${/\n$/.test(sf.getFullText()) ? "" : "\n"}\n// ${comment}\nexport const ${method} = withPreflight(${name}, ${limitsText(limits)});\n` },
      ]);
      continue;
    }
    const v = sf.getVariableDeclaration(method);
    const stmt = v?.getVariableStatement();
    const init = v?.getInitializer();
    if (v && stmt?.isExported() && init) {
      const lineStart = sf.getFullText().lastIndexOf("\n", stmt.getStart() - 1) + 1;
      const indent = lineIndent(sf, stmt.getStart());
      out.push((comment) => [
        { pos: lineStart, end: lineStart, text: `${indent}// ${comment}\n` },
        { pos: init.getStart(), end: init.getStart(), text: "withPreflight(" },
        { pos: init.getEnd(), end: init.getEnd(), text: `, ${limitsText(limits)})` },
      ]);
      continue;
    }
    if (sf.getText().match(new RegExp(`export\\s*\\{[^}]*\\bas\\s+${method}\\b`))) return { ok: false, reason: `${method} is re-exported from another name` };
  }
  if (!out.length) return { ok: false, reason: "no exported POST/PUT/PATCH handler found in a form Preflight rewrites" };
  return { ok: true, edits: (comment) => out.flatMap((f) => f(comment)) };
}

function importEdit(sf: SourceFile, spec: string): TextEdit {
  const imports = sf.getImportDeclarations();
  const line = `import { withPreflight } from "${spec}";`;
  if (imports.length) {
    const end = imports[imports.length - 1].getEnd();
    return { pos: end, end, text: `\n${line}` };
  }
  return { pos: 0, end: 0, text: `${line}\n` };
}

/** One edit that adds every property queued for an options argument. */
function propsEdit(call: CallExpression, index: number, items: { prop: string; comment: string }[]): TextEdit | null {
  const args = call.getArguments();
  const arg = args[index];
  const sf = call.getSourceFile();
  const inline = items.map((i) => `${i.prop} /* ${i.comment} */`).join(", ");
  if (!arg) {
    if (index !== args.length) return null;
    const prev = args[index - 1];
    return { pos: prev.getEnd(), end: prev.getEnd(), text: `, { ${inline} }` };
  }
  if (Node.isObjectLiteralExpression(arg)) return appendProps(sf, arg, items);
  if (Node.isIdentifier(arg) && arg.getText() === "undefined") return { pos: arg.getStart(), end: arg.getEnd(), text: `{ ${inline} }` };
  const inner = Node.isIdentifier(arg) || Node.isPropertyAccessExpression(arg) ? arg.getText() : `(${arg.getText()})`;
  return { pos: arg.getStart(), end: arg.getEnd(), text: `{ ...${inner}, ${inline} }` };
}

function appendProps(sf: SourceFile, obj: ObjectLiteralExpression, items: { prop: string; comment: string }[]): TextEdit {
  const text = sf.getFullText();
  const ps = obj.getProperties();
  const close = obj.getEnd() - 1;
  if (!ps.length) return { pos: obj.getStart() + 1, end: close, text: ` ${items.map((i) => `${i.prop} /* ${i.comment} */`).join(", ")} ` };
  const last = ps[ps.length - 1];
  let after = last.getEnd();
  const comma = /^\s*,/.exec(text.slice(after, close));
  if (comma) after += comma[0].length;
  const restOfLine = text.slice(after, text.indexOf("\n", after) === -1 ? close : Math.min(close, text.indexOf("\n", after)));
  const multiline = obj.getText().includes("\n") && /^\s*(\/\/.*)?$/.test(restOfLine) && text.indexOf("\n", after) < close;
  if (multiline) {
    const eol = text.indexOf("\n", after);
    const indent = lineIndent(sf, last.getStart());
    const body = items.map((i) => `\n${indent}${i.prop}, // ${i.comment}`).join("");
    // without a trailing comma, add one after the last property (keeping any comment on that line)
    return comma ? { pos: eol, end: eol, text: body } : { pos: last.getEnd(), end: eol, text: "," + text.slice(last.getEnd(), eol) + body };
  }
  const lead = comma ? " " : ", ";
  return { pos: after, end: after, text: lead + items.map((i) => `${i.prop} /* ${i.comment} */`).join(", ") + (comma ? "," : "") };
}

export function applyEdits(text: string, list: TextEdit[]): string {
  const crlf = text.includes("\r\n");
  const sorted = [...list].map((e, i) => ({ ...e, i })).sort((a, b) => b.pos - a.pos || b.i - a.i);
  let out = text;
  for (const e of sorted) out = out.slice(0, e.pos) + (crlf ? e.text.replace(/\r?\n/g, "\r\n") : e.text) + out.slice(e.end);
  return out;
}

// ---------- syntax helpers ----------

function providerOf(call: CallExpression): "openai" | "responses" | "anthropic" | "vercel" | "gemini" {
  const callee = call.getExpression().getText().replace(/\s+/g, "");
  if (/\.responses\.create$/.test(callee)) return "responses";
  if (/\.messages\.(create|stream)$/.test(callee)) return "anthropic";
  if (/^(streamText|generateText|streamObject|generateObject|streamUI)$/.test(callee)) return "vercel";
  if (/generateContent/.test(callee)) return "gemini";
  return "openai";
}

/** Name of the incoming Request parameter visible at the call, if any. */
function requestParam(call: CallExpression): string | null {
  for (const fn of call.getAncestors()) {
    if (!(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isMethodDeclaration(fn))) continue;
    const p = fn.getParameters()[0];
    if (!p) continue;
    const name = p.getName();
    const typeText = p.getTypeNode()?.getText() ?? "";
    if (/Request\b/.test(typeText) || /^(req|request)$/.test(name)) return name;
  }
  return null;
}

/** True when the loop sits in a function that answers HTTP itself (a route handler). */
function returnsResponse(loop: Node): boolean {
  const fn = loop.getFirstAncestor((a) => Node.isFunctionDeclaration(a) || Node.isArrowFunction(a) || Node.isFunctionExpression(a) || Node.isMethodDeclaration(a));
  if (!fn) return false;
  const p = (fn as unknown as { getParameters(): { getName(): string; getTypeNode(): Node | undefined }[] }).getParameters()[0];
  const looksLikeHandler = p && (/Request\b/.test(p.getTypeNode()?.getText() ?? "") || /^(req|request)$/.test(p.getName()));
  return Boolean(looksLikeHandler && /\bResponse\.json\(|new Response\(|NextResponse\./.test(fn.getText()));
}

function loopAt(sf: SourceFile, line: number): Node | undefined {
  const kinds = [SyntaxKind.WhileStatement, SyntaxKind.DoStatement, SyntaxKind.ForStatement];
  const loops = kinds.flatMap((k) => sf.getDescendantsOfKind(k));
  const direct = loops.find((l) => l.getStartLineNumber() === line);
  if (direct) return direct;
  // a "conditional ceiling" finding points at the if statement inside the loop
  const stmt = sf.getDescendantsOfKind(SyntaxKind.IfStatement).find((s) => s.getStartLineNumber() === line);
  return stmt?.getFirstAncestor((a) => kinds.includes(a.getKind()));
}

function lineIndent(sf: SourceFile, pos: number): string {
  const text = sf.getFullText();
  const start = text.lastIndexOf("\n", pos - 1) + 1;
  return /^[ \t]*/.exec(text.slice(start))![0];
}

function freeName(sf: SourceFile, base: string): string {
  const used = new Set(sf.getDescendantsOfKind(SyntaxKind.Identifier).map((i) => i.getText()));
  let name = base;
  for (let i = 2; used.has(name); i++) name = `${base}${i}`;
  return name;
}

/** "@/lib/preflight-guard" when tsconfig maps @/* to the folder that holds lib/. */
function aliasFor(root: string, libDir: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(root, "tsconfig.json"), "utf8");
    const cfg = ts.parseConfigFileTextToJson("tsconfig.json", raw).config as { compilerOptions?: { paths?: Record<string, string[]> } };
    const target = cfg?.compilerOptions?.paths?.["@/*"]?.[0]?.replace(/\*$/, "").replace(/^\.\//, "").replace(/\/$/, "");
    if (target === undefined) return null;
    const rest = target === "" ? libDir : libDir.startsWith(target + "/") ? libDir.slice(target.length + 1) : null;
    return rest === null ? null : `@/${rest}/preflight-guard`;
  } catch {
    return null;
  }
}

/** The scan's reason, cut to its first clause, for a code comment. */
function shortStatic(f: ScanFinding): string {
  return f.message.split(/[:;]/)[0].replace(/^(.{0,90}).*$/, "$1").trim() + " (static scan)";
}

/** Short, quotable evidence for a code comment. */
export function shortEvidence(p: ProbeResult): string {
  const c = p.counters;
  switch (p.probe) {
    case "flood":
      return `bot flood answered ${c.accepted}/${c.requestsSent}`;
    case "spoof":
      return `forged IPs answered ${c.accepted}/${c.requestsSent}`;
    case "oversize":
      return `${p.title.replace("-character", "-char")} sent ${n(c.promptTokens ?? 0)} tokens to the AI`;
    case "output-cap":
      return `${c.uncappedRequests} AI call${c.uncappedRequests === 1 ? "" : "s"} had no output cap`;
    case "retry-storm":
      return `one request made ${c.upstreamRequests} AI calls during a 429`;
    case "zombie":
      return `${n(c.chunksAfterGrace ?? 0)} chunks generated after the user left`;
    default:
      return p.evidence;
  }
}

/** The plan as the VS Code extension reads it: each change with its own edits, line endings as in the file. */
export function reviewJson(plan: FixPlan, usedCheck: string | null) {
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const crlf = new Map([...plan.files].map(([f, v]) => [f, v.before.includes("\r\n")]));
  return {
    format: "preflight-review/1",
    project: plan.root,
    usedCheck,
    guard: plan.guard,
    files: [...plan.files].map(([file, v]) => ({ file, sha256: sha(v.before) })),
    changes: plan.changes.map((c) => ({
      ...c,
      edits: c.edits.map((e) => ({ pos: e.pos, end: e.end, text: crlf.get(c.file) ? e.text.replace(/\r?\n/g, "\r\n") : e.text })),
    })),
    manual: plan.manual,
    skipped: plan.skipped,
    limits: plan.limits,
  };
}
