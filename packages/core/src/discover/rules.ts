// What the scanner knows, as data. A new SDK or call style is a new entry here, not new
// scanner code. And the "PASS only with proof" value evaluator used by every verdict.
import { Node, SyntaxKind, type CallExpression, type ObjectLiteralExpression } from "ts-morph";

export interface ProviderRule {
  id: string;
  provider: string;
  /** Matched against the call's callee text, whitespace removed. */
  callee: RegExp;
  /** The file must import one of these packages (for method names other code also uses). */
  requiresImport?: RegExp;
  /** How to tell a streaming call: a `stream: true` option, the method name, or never. */
  stream: "flag" | "name" | "never";
  /** Argument holding the request options. */
  optionsArg: number;
  /** Output-cap property names; `nested` also looks inside config objects (Gemini). */
  cap: { props: string[]; nested?: boolean } | null;
  /** Where an abort signal goes: argument index and property name. */
  signal: { arg: number; props: string[] } | null;
  /** Where the cap usually lives when it is not on this call (shown with a REVIEW). */
  capElsewhere?: string;
}

const GOOGLE = /^(@google\/genai|@google\/generative-ai|firebase\/ai|firebase\/vertexai|@firebase\/ai)/;

export const PROVIDER_RULES: ProviderRule[] = [
  { id: "openai-chat", provider: "openai", callee: /\.chat\.completions\.create$|\.completions\.create$/, stream: "flag", optionsArg: 0, cap: { props: ["max_tokens", "max_completion_tokens"] }, signal: { arg: 1, props: ["signal"] } },
  { id: "openai-responses", provider: "openai-responses", callee: /\.responses\.create$/, stream: "flag", optionsArg: 0, cap: { props: ["max_output_tokens"] }, signal: { arg: 1, props: ["signal"] } },
  { id: "anthropic", provider: "anthropic", callee: /\.messages\.(create|stream)$/, stream: "flag", optionsArg: 0, cap: { props: ["max_tokens"] }, signal: { arg: 1, props: ["signal"] } },
  { id: "vercel-ai", provider: "vercel-ai-sdk", callee: /^(streamText|generateText|streamObject|generateObject|streamUI)$/, stream: "name", optionsArg: 0, cap: { props: ["maxOutputTokens", "maxTokens"] }, signal: { arg: 0, props: ["abortSignal"] } },
  // Gemini: model.generateContent(...) (legacy SDK) and ai.models.generateContent(...) (@google/genai)
  { id: "gemini-generate", provider: "gemini", callee: /(^|\.)generateContent(Stream)?$/, stream: "name", optionsArg: 0, cap: { props: ["maxOutputTokens"], nested: true }, signal: { arg: 0, props: ["abortSignal"] } },
  // Gemini chats: model.startChat(...) / ai.chats.create(...) then chat.sendMessage(Stream)(...)
  { id: "gemini-chat", provider: "gemini", callee: /\.sendMessage(Stream)?$/, requiresImport: GOOGLE, stream: "name", optionsArg: 0, cap: { props: ["maxOutputTokens"], nested: true }, signal: { arg: 0, props: ["abortSignal"] }, capElsewhere: "where the chat is created (startChat / ai.chats.create: generationConfig or config.maxOutputTokens)" },
  // Gemini Interactions API (@google/genai)
  { id: "gemini-interactions", provider: "gemini", callee: /\.interactions\.create$/, requiresImport: GOOGLE, stream: "flag", optionsArg: 0, cap: { props: ["maxOutputTokens", "max_output_tokens"], nested: true }, signal: null },
];

/** Rate limiters that prove a limit (libraries and Preflight's own guard): PASS. */
export const RATE_LIBRARY_RE = /\bpreflightTakeLimit\s*\(|\bnew\s+Ratelimit\s*\(|@upstash\/ratelimit|\bwithPreflight\b|\bRateLimiter(Memory|Redis|Postgres|Mongo)\b|rate-limiter-flexible|Ratelimit\.(slidingWindow|fixedWindow|tokenBucket)|\b\w*(limiter|[Rr]atelimit)\w*\.(limit|consume|check)\s*\(/;
/** Things that look like a limit but are not proven: a custom limiter function or a usage quota. REVIEW. */
export const RATE_CUSTOM_RE = /\b\w*[Rr]ate_?[Ll]imit\w*\s*\(|\b\w*[Tt]hrottle\w*\s*\(|\b\w*(count|usage|used)\w*\s*>=?\s*[\w.[\]"']*(max|limit|quota)\w*/i;

/** Producers that keep generating after a disconnect on purpose, so the user can reconnect. */
export const RESUMABLE_RE = /createResumableStreamContext|resumableStream|createNewResumableStream|consumeSseStream|from\s+["']resumable-stream/;
/** The caller's own key pays (bring your own key). */
export const BYOK_RE = /apiKey\s*:\s*[\w.?]*\b(profile|user|settings|workspace|account|body|json|payload)\w*(\.|\?\.)\w*(api_?key|key)\b/i;

export function ruleFor(call: CallExpression): ProviderRule | null {
  const callee = call.getExpression().getText().replace(/\s+/g, "");
  for (const r of PROVIDER_RULES) {
    if (!r.callee.test(callee)) continue;
    if (r.requiresImport && !call.getSourceFile().getImportDeclarations().some((i) => r.requiresImport!.test(i.getModuleSpecifierValue()))) continue;
    return r;
  }
  return null;
}

export function isStreaming(rule: ProviderRule, call: CallExpression): boolean {
  const callee = call.getExpression().getText().replace(/\s+/g, "");
  if (rule.stream === "name") return /Stream$/.test(callee) || /^stream/.test(callee) || /\.stream$/.test(callee);
  if (rule.stream === "flag") return /\bstream\s*:\s*true\b/.test(call.getArguments()[rule.optionsArg]?.getText() ?? "") || /\.stream$/.test(callee);
  return false;
}

// ---------- the value evaluator ----------

export type Value =
  | { kind: "number"; value: number }
  | { kind: "none"; text: string } // undefined / null: no limit
  | { kind: "signal"; text: string } // an AbortSignal-like expression (x.signal)
  | { kind: "sometimes"; text: string } // a limit on one branch only
  | { kind: "unknown"; text: string; why: string };

/**
 * What a value really is, within the same file: literals, `const` bindings, simple
 * conditionals, `a ?? 500`, Math.min(…, 500). Anything else is unknown (REVIEW).
 */
export function evalValue(node: Node | undefined, depth = 0): Value {
  if (!node) return { kind: "none", text: "(missing)" };
  const text = node.getText();
  if (depth > 4) return { kind: "unknown", text, why: "too indirect" };
  if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isNonNullExpression(node) || Node.isSatisfiesExpression(node)) return evalValue(node.getExpression(), depth + 1);
  if (Node.isNumericLiteral(node)) return { kind: "number", value: Number(node.getLiteralValue()) };
  if (node.getKind() === SyntaxKind.NullKeyword || text === "undefined" || Node.isVoidExpression(node)) return { kind: "none", text };
  if (Node.isPropertyAccessExpression(node) && node.getName() === "signal") return { kind: "signal", text };
  if (Node.isConditionalExpression(node)) {
    const a = evalValue(node.getWhenTrue(), depth + 1);
    const b = evalValue(node.getWhenFalse(), depth + 1);
    const limited = (v: Value) => v.kind === "number" || v.kind === "signal";
    if (limited(a) && limited(b)) return a.kind === "number" && b.kind === "number" ? { kind: "number", value: Math.max(a.value, b.value) } : a;
    if (a.kind === "none" || b.kind === "none") return { kind: "sometimes", text };
    return { kind: "unknown", text, why: "a condition with values it cannot work out" };
  }
  if (Node.isBinaryExpression(node)) {
    const op = node.getOperatorToken().getText();
    if (op === "??" || op === "||") {
      const right = evalValue(node.getRight(), depth + 1);
      const left = evalValue(node.getLeft(), depth + 1);
      if (left.kind === "number") return left;
      if (right.kind === "number" && left.kind === "none") return right;
      return { kind: "unknown", text, why: "a fallback whose first value is not known" };
    }
  }
  if (Node.isCallExpression(node) && /^Math\.min$/.test(node.getExpression().getText())) {
    const nums = node.getArguments().map((a) => evalValue(a, depth + 1)).filter((v) => v.kind === "number") as { value: number }[];
    if (nums.length) return { kind: "number", value: Math.min(...nums.map((n) => n.value)) };
  }
  if (Node.isIdentifier(node)) {
    const d = node.getSymbol()?.getDeclarations()[0];
    if (d && Node.isVariableDeclaration(d) && d.getSourceFile() === node.getSourceFile() && d.getVariableStatement()?.getDeclarationKind() === "const")
      return evalValue(d.getInitializer(), depth + 1);
    return { kind: "unknown", text, why: "defined elsewhere" };
  }
  if (Node.isElementAccessExpression(node) || Node.isPropertyAccessExpression(node)) return { kind: "unknown", text, why: "read from a lookup table or object" };
  return { kind: "unknown", text, why: "computed at run time" };
}

/**
 * Finds a property in an options object. First the ones written after every spread (they
 * always apply); with `nested`, also inside sub-objects such as config / generationConfig.
 */
export function findProp(obj: Node | undefined, names: string[], nested = false): { name: string; value: Node | undefined; node: Node } | null {
  if (!obj || !Node.isObjectLiteralExpression(obj)) return null;
  const direct = afterSpreads(obj).find((p) => names.includes(propName(p)));
  if (direct) return { name: propName(direct), value: Node.isPropertyAssignment(direct) ? direct.getInitializer() : direct, node: direct };
  if (nested)
    for (const p of obj.getDescendantsOfKind(SyntaxKind.PropertyAssignment))
      if (names.includes(p.getName())) return { name: p.getName(), value: p.getInitializer(), node: p };
  return null;
}

function afterSpreads(obj: ObjectLiteralExpression): Node[] {
  const ps = obj.getProperties();
  const last = ps.reduce((i, p, k) => (Node.isSpreadAssignment(p) ? k : i), -1);
  return ps.slice(last + 1).filter((p) => Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p));
}

function propName(p: Node): string {
  return Node.isPropertyAssignment(p) || Node.isShorthandPropertyAssignment(p) ? p.getName().replace(/^["']|["']$/g, "") : "";
}

/** Input checks count only with a real size threshold (not `.length > 0`). */
export function hasInputCheck(text: string): boolean {
  for (const m of text.matchAll(/\.length\s*(>|>=|<|<=)\s*([A-Za-z_$][\w$.]*|\d+)/g)) if (sizeLike(m[2])) return true;
  for (const m of text.matchAll(/\.(slice|substring)\(\s*0\s*,\s*([A-Za-z_$][\w$.]*|\d+)\s*\)/g)) if (sizeLike(m[2])) return true;
  return /\.max\(\s*\d+|maxInputChars|preflightTooBig\(|content-length|\bmaxLength\b|truncate\w*\(/i.test(text);
}

function sizeLike(v: string): boolean {
  if (/^\d+$/.test(v)) return Number(v) >= 100;
  return /^[A-Z][A-Z0-9_]*$/.test(v) || /max|limit|cap/i.test(v);
}
