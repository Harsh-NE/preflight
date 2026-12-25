// Synthetic Next.js routes for the SLM dataset, labelled by construction.
// Every protection the generator writes carries a marker «kind:value» at the end of the line that
// enforces it; markers are stripped before the files are written, and their line numbers become the
// labels. Traps (code that looks like a protection but is not) and decoy comments carry no marker.
export type Kind = "output_cap" | "rate_limit" | "input_check" | "abort_signal" | "retry_bound" | "auth_gate";
export const KINDS: Kind[] = ["output_cap", "rate_limit", "input_check", "abort_signal", "retry_bound", "auth_gate"];

export interface Label {
  kind: Kind;
  file: string;
  line: number;
  value: number | null;
}

export interface GenRoute {
  slug: string;
  routePath: string;
  files: Record<string, string>;
  labels: Label[];
  meta: { provider: string; form: string; mutations: string[]; decoy: boolean; negative: boolean };
}

export interface Style {
  name: string;
  indent: 2 | 4;
  singleQuote: boolean;
  next: boolean; // NextResponse.json instead of Response.json
  req: "req" | "request";
  src: boolean; // src/app and src/lib
  lib: string; // helper folder under the source root
}

export const STYLES: Record<string, Style> = {
  acme: { name: "acme", indent: 2, singleQuote: false, next: false, req: "req", src: false, lib: "lib" },
  bolt: { name: "bolt", indent: 2, singleQuote: true, next: true, req: "request", src: true, lib: "lib" },
  cobalt: { name: "cobalt", indent: 4, singleQuote: false, next: true, req: "req", src: false, lib: "server" },
  delta: { name: "delta", indent: 2, singleQuote: true, next: false, req: "request", src: false, lib: "utils" },
  ember: { name: "ember", indent: 4, singleQuote: true, next: false, req: "req", src: false, lib: "lib" },
  yarrow: { name: "yarrow", indent: 4, singleQuote: false, next: false, req: "request", src: true, lib: "lib" },
  zephyr: { name: "zephyr", indent: 2, singleQuote: false, next: true, req: "request", src: false, lib: "services" },
};

// ---------------- randomness ----------------

export class Rng {
  private s: number;
  constructor(seed: number) {
    this.s = seed >>> 0 || 1;
  }
  next() {
    let t = (this.s += 0x6d2b79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  chance(p: number) {
    return this.next() < p;
  }
  pick<T>(xs: readonly T[]): T {
    return xs[Math.floor(this.next() * xs.length)];
  }
  weighted<T extends string>(w: Record<T, number>): T {
    const total = Object.values<number>(w).reduce((a, b) => a + b, 0);
    let r = this.next() * total;
    for (const [k, v] of Object.entries<number>(w)) if ((r -= v) < 0) return k as T;
    return Object.keys(w)[0] as T;
  }
}

const NUM = (r: Rng, n: number) => (n >= 10000 && r.chance(0.5) ? String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "_") : String(n));
const mark = (kind: Kind, value: number | null = null) => ` «${kind}:${value ?? "null"}»`;

const CAPS = [256, 300, 400, 500, 512, 600, 800, 1000, 1024, 1500, 2000, 4096];
const RATES = [5, 10, 12, 15, 20, 30, 50, 60, 100];
const INPUTS = [500, 1000, 2000, 4000, 5000, 8000, 10000, 12000, 20000, 32000];
const RETRIES = [1, 2, 3, 4, 5];
const SLUGS = ["chat", "summarize", "translate", "explain", "generate", "completion", "assistant", "rewrite", "title", "tags", "quiz", "feedback", "outline", "answer", "classify", "draft", "review", "tutor", "support", "describe"];
const SYSTEMS = ["You are a helpful assistant.", "Summarize the text in three bullet points.", "Translate the text into plain English.", "Answer as a friendly tutor.", "Write a short product description.", "Classify the message as bug, question or idea."];
const IP_EXPR = (req: string) => `${req}.headers.get("x-forwarded-for") ?? "anonymous"`;

type Provider = "openai-chat" | "openai-responses" | "anthropic" | "ai-sdk" | "gemini" | "fetch";

// What a route has for each kind: nothing, a real protection, or a trap that is not one.
type Plan = Record<Kind, "none" | "real" | "trap">;

interface Ctx {
  r: Rng;
  st: Style;
  slug: string;
  req: string;
  input: "prompt" | "messages";
  provider: Provider;
  stream: boolean;
  plan: Plan;
  mutations: string[];
  decoy: boolean;
  imports: Set<string>;
  module: string[]; // module-level lines in the route file
  pre: string[]; // handler lines before the AI call
  post: string[]; // handler lines after the AI call (before the return)
  lib: Record<string, string[]>; // helper files: name -> lines
  libImports: Record<string, Set<string>>;
  wrapper: { name: string; file: string; arg?: string } | null;
}

const json = (c: Ctx, body: string, status: number) => (c.st.next ? `NextResponse.json(${body}, { status: ${status} })` : `Response.json(${body}, { status: ${status} })`);
const libPath = (c: Ctx, name: string) => `${c.st.src ? "src/" : ""}${c.st.lib}/${c.slug}/${name}.ts`;
const libImport = (c: Ctx, name: string) => `@/${c.st.lib}/${c.slug}/${name}`;

// ---------------- one route ----------------

export function genRoute(r: Rng, st: Style, slug: string, opts: { negative: boolean }): GenRoute {
  const provider = r.weighted<Provider>({ "openai-chat": 34, "openai-responses": 8, anthropic: 16, "ai-sdk": 24, gemini: 10, fetch: 8 });
  const plan = {} as Plan;
  for (const k of KINDS) plan[k] = opts.negative ? (r.chance(0.5) ? "trap" : "none") : r.weighted({ real: 42, trap: 18, none: 40 });
  if (!opts.negative && !KINDS.some((k) => plan[k] === "real")) plan[r.pick(KINDS)] = "real";
  const c: Ctx = {
    r,
    st,
    slug,
    req: st.req,
    input: provider === "openai-responses" || provider === "gemini" || r.chance(0.45) ? "prompt" : "messages",
    provider,
    stream: false,
    plan,
    mutations: [],
    decoy: r.chance(0.15),
    imports: new Set(st.next ? ['import { NextResponse } from "next/server";'] : []),
    module: [],
    pre: [],
    post: [],
    lib: {},
    libImports: {},
    wrapper: null,
  };
  c.stream = provider === "ai-sdk" ? r.chance(0.6) : provider !== "fetch" && provider !== "openai-responses" && r.chance(0.35);

  // body
  if (c.input === "prompt") c.pre.push(r.pick([`const { prompt } = await ${c.req}.json();`, `const body = await ${c.req}.json();`, `const { prompt = "" } = await ${c.req}.json();`]));
  else c.pre.push(r.pick([`const { messages } = await ${c.req}.json();`, `const body = await ${c.req}.json();`]));
  if (c.pre[0].startsWith("const body")) c.pre.push(c.input === "prompt" ? `const prompt = String(body.prompt ?? "");` : `const messages = body.messages ?? [];`);

  // the form of the exported handler: a function, an arrow, or wrapped
  const form = r.weighted({ fn: 50, arrow: 25, wrapped: 25 });

  // protections before the call, in a natural order
  auth(c, form === "wrapped");
  rate(c, form === "wrapped");
  input(c, form === "wrapped");
  if (form === "wrapped" && !c.wrapper) wrapperNoop(c);

  const call = aiCall(c);
  const out: string[] = [];
  for (const imp of c.imports) out.push(imp);
  out.push("");
  if (r.chance(0.3)) out.push(`export const runtime = "${r.pick(["nodejs", "edge"])}";`);
  if (r.chance(0.25)) out.push(`export const maxDuration = ${r.pick([30, 60])};`);
  if (out[out.length - 1] !== "") out.push("");
  for (const m of c.module) out.push(m);
  if (c.module.length) out.push("");

  const body = [...c.pre, ...call.lines, ...c.post, ...call.ret].map((l) => "  " + l);
  const sig = `${c.req}: ${c.st.next || r.chance(0.3) ? "Request" : "Request"}`;
  if (form === "fn") out.push(`export async function POST(${sig}) {`, ...body, "}");
  else if (form === "arrow") out.push(`export const POST = async (${sig}) => {`, ...body, "};");
  else {
    const inner = r.pick(["handler", "postHandler", `${camel(c.slug)}Handler`]);
    out.push(`async function ${inner}(${sig}) {`, ...body, "}", "", `export const POST = ${c.wrapper!.name}(${inner}${c.wrapper!.arg ? `, ${c.wrapper!.arg}` : ""});`);
    const imp = `import { ${c.wrapper!.name} } from "${libImport(c, c.wrapper!.file)}";`;
    out.splice(c.imports.size, 0, imp);
  }

  const files: Record<string, string> = {};
  const routeFile = `${st.src ? "src/" : ""}app/api/${slug}/route.ts`;
  files[routeFile] = out.join("\n") + "\n";
  for (const [name, lines] of Object.entries(c.lib)) {
    const imps = [...(c.libImports[name] ?? [])];
    files[libPath(c, name)] = [...imps, ...(imps.length ? [""] : []), ...lines].join("\n") + "\n";
  }

  // style, then markers out
  const labels: Label[] = [];
  for (const [f, text] of Object.entries(files)) {
    const styled = text
      .split("\n")
      .map((l) => (st.indent === 4 ? l.replace(/^( +)/, (s) => s + s) : l))
      .map((l) => (st.singleQuote ? swapQuotes(l) : l));
    files[f] = styled
      .map((l, i) => {
        const re = /\s*«(\w+):(\w+)»/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(l))) labels.push({ kind: m[1] as Kind, file: f, line: i + 1, value: m[2] === "null" ? null : Number(m[2]) });
        return l.replace(re, "").replace(/\s+$/, "");
      })
      .join("\n");
  }
  return { slug, routePath: `/api/${slug}`, files, labels, meta: { provider, form, mutations: c.mutations, decoy: c.decoy, negative: opts.negative } };
}

/** Double quotes to single, outside template literals, for strings without a single quote. */
function swapQuotes(line: string): string {
  if (line.includes("`") || line.includes("'")) return line;
  return line.replace(/"([^"\\]*)"/g, "'$1'");
}

function camel(s: string) {
  return s.replace(/-(\w)/g, (_, x) => x.toUpperCase());
}

function libFile(c: Ctx, name: string, lines: string[], imports: string[] = []) {
  c.lib[name] = [...(c.lib[name] ?? []), ...(c.lib[name] ? [""] : []), ...lines];
  const set = (c.libImports[name] ??= new Set());
  for (const i of imports) set.add(i);
  if (c.st.next && lines.some((l) => l.includes("NextResponse"))) set.add('import { NextResponse } from "next/server";');
}

function decoy(c: Ctx, text: string) {
  if (c.decoy && c.r.chance(0.6)) {
    c.pre.push(`// ${text}`);
    c.mutations.push("decoy-comment");
  }
}

// ---------------- auth ----------------

function auth(c: Ctx, wrappedForm: boolean) {
  const { r } = c;
  const lib = r.pick(["next-auth", "clerk", "supabase", "custom"] as const);
  const get: Record<typeof lib, { imp: string; line: string; ok: string; id: string }> = {
    "next-auth": { imp: 'import { auth } from "@/auth";', line: "const session = await auth();", ok: "session?.user", id: 'session?.user?.id ?? "anonymous"' },
    clerk: { imp: 'import { auth } from "@clerk/nextjs/server";', line: "const { userId } = await auth();", ok: "userId", id: 'userId ?? "anonymous"' },
    supabase: { imp: 'import { createClient } from "@/utils/supabase/server";', line: "const { data: { user } } = await (await createClient()).auth.getUser();", ok: "user", id: 'user?.id ?? "anonymous"' },
    custom: { imp: `import { getCurrentUser } from "${libImport(c, "session")}";`, line: `const user = await getCurrentUser(${c.req});`, ok: "user", id: 'user?.id ?? "anonymous"' },
  };
  const g = get[lib];
  if (lib === "custom")
    libFile(c, "session", [
      `export async function getCurrentUser(req: Request) {`,
      `  const token = req.headers.get("authorization")?.replace("Bearer ", "");`,
      `  if (!token) return null;`,
      `  return verifyToken(token);`,
      `}`,
      ``,
      `async function verifyToken(token: string) {`,
      `  const res = await fetch(process.env.AUTH_URL + "/verify", { headers: { authorization: token } });`,
      `  return res.ok ? ((await res.json()) as { id: string }) : null;`,
      `}`,
    ]);
  const unauthorized = r.pick([json(c, '{ error: "Unauthorized" }', 401), 'new Response("Unauthorized", { status: 401 })']);
  if (c.plan.auth_gate === "real" && lib !== "custom" && r.chance(0.35)) {
    // the check lives in a helper the handler calls; the helper throws (chatbot-ui's getServerProfile shape)
    const fn = r.pick(["requireUser", "getServerProfile", "assertSignedIn", "getAuthedUser"]);
    const msg = r.pick(['"Unauthorized"', '"User not found"', '"You must be signed in"']);
    libFile(
      c,
      "auth-guard",
      [
        `export async function ${fn}() {`,
        `  ${g.line.replace(new RegExp(`\\b${c.req}\\b`, "g"), "undefined as never")}`,
        r.chance(0.5) ? `  if (!${g.ok}) {${mark("auth_gate")}` : `  if (!${g.ok}) throw new Error(${msg});${mark("auth_gate")}`,
        `  return ${g.ok.replace(/\?\..*$/, "")};`,
        `}`,
      ].flatMap((l) => (l.endsWith(`{${mark("auth_gate")}`) ? [l, `    throw new Error(${msg});`, `  }`] : [l])),
      [g.imp],
    );
    c.imports.add(`import { ${fn} } from "${libImport(c, "auth-guard")}";`);
    c.pre.push(r.chance(0.5) ? `const user = await ${fn}();` : `await ${fn}();`);
    c.mutations.push("auth-helper-throw");
  } else if (c.plan.auth_gate === "real") {
    if (wrappedForm && r.chance(0.5)) {
      c.wrapper = { name: "withAuth", file: "with-auth" };
      libFile(
        c,
        "with-auth",
        [
          `type Handler = (req: Request) => Promise<Response>;`,
          ``,
          `export function withAuth(handler: Handler): Handler {`,
          `  return async (req) => {`,
          `    ${g.line.replace(new RegExp(`\\b${c.req}\\b`, "g"), "req")}`,
          `    if (!${g.ok}) return ${unauthorized};${mark("auth_gate")}`,
          `    return handler(req);`,
          `  };`,
          `}`,
        ],
        [g.imp],
      );
      c.mutations.push("auth-wrapper");
      return;
    }
    c.imports.add(g.imp);
    c.pre.push(g.line);
    if (r.chance(0.25)) c.pre.push(`if (!${g.ok}) {${mark("auth_gate")}`, `  return ${unauthorized};`, `}`);
    else if (r.chance(0.2)) c.pre.push(`if (!${g.ok}) throw new Error("Unauthorized");${mark("auth_gate")}`);
    else c.pre.push(`if (!${g.ok}) return ${unauthorized};${mark("auth_gate")}`);
    c.mutations.push(`auth-${lib}`);
  } else if (c.plan.auth_gate === "trap") {
    c.imports.add(g.imp);
    const t = r.pick(["unchecked", "log", "after"] as const);
    c.pre.push(g.line);
    if (t === "unchecked") c.pre.push(`const owner = ${g.id};`);
    if (t === "log") c.pre.push(`if (!${g.ok}) console.warn("anonymous request to /api/${c.slug}");`);
    if (t === "after") c.post.push(`if (${g.ok}) await saveHistory(${g.ok === "userId" ? "userId" : g.ok + ".id"});`), c.module.push(`async function saveHistory(id: string) {`, `  console.log("history saved for", id);`, `}`);
    c.mutations.push(`trap-auth-${t}`);
  } else decoy(c, r.pick(["auth is handled by middleware", "only signed-in users can reach this route", "safe: protected by the session cookie"]));
}

// ---------------- rate limits ----------------

function rate(c: Ctx, wrappedForm: boolean) {
  const { r } = c;
  const n = r.pick(RATES);
  const tooMany = r.pick([json(c, '{ error: "Too many requests" }', 429), 'new Response("Too many requests", { status: 429 })', json(c, '{ error: "Rate limit exceeded. Try again later." }', 429)]);
  const ip = r.pick(["ip", "key", "clientIp", "identifier"]);
  if (c.plan.rate_limit === "real") {
    const where = wrappedForm && !c.wrapper && r.chance(0.6) ? "wrapper" : r.weighted({ upstash: 22, docs: 12, inline: 20, helper: 22, "helper-throw": 14, flexible: 10 });
    if (where === "wrapper") {
      c.wrapper = { name: "withRateLimit", file: "rate-limit", arg: `{ limit: ${n} }` };
      libFile(c, "rate-limit", [
        `type Handler = (req: Request) => Promise<Response>;`,
        ``,
        `export function withRateLimit(handler: Handler, opts: { limit: number }): Handler {`,
        `  const hits = new Map<string, number[]>();`,
        `  return async (req) => {`,
        `    const ip = ${IP_EXPR("req")};`,
        `    const now = Date.now();`,
        `    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);`,
        `    if (recent.length >= opts.limit) return ${tooMany};${mark("rate_limit", n)}`,
        `    hits.set(ip, [...recent, now]);`,
        `    return handler(req);`,
        `  };`,
        `}`,
      ]);
    } else if (where === "docs") {
      // the AI SDK documentation's rate-limiting example, nearly as written there
      c.imports.add('import kv from "@vercel/kv";').add('import { Ratelimit } from "@upstash/ratelimit";');
      c.module.push(`const ratelimit = new Ratelimit({`, `  redis: kv,`, `  limiter: Ratelimit.fixedWindow(${n}, "30s"),`, `});`);
      c.pre.push(`const ip = ${c.req}.headers.get("x-forwarded-for") ?? "ip";`, `const { success, remaining } = await ratelimit.limit(ip);`);
      c.pre.push(`if (!success) {${mark("rate_limit", n)}`, `  return new Response("Ratelimited!", { status: 429 });`, `}`);
    } else if (where === "helper-throw") {
      const fn = r.pick(["enforceRateLimit", "assertWithinLimit", "checkQuota"]);
      libFile(
        c,
        "rate-guard",
        [
          `const limiter = new Ratelimit({ redis: Redis.fromEnv(), limiter: Ratelimit.slidingWindow(${n}, "1 m") });`,
          ``,
          `export async function ${fn}(id: string) {`,
          `  const { success } = await limiter.limit(id);`,
          `  if (!success) throw new Error("Too many requests");${mark("rate_limit", n)}`,
          `}`,
        ],
        ['import { Ratelimit } from "@upstash/ratelimit";', 'import { Redis } from "@upstash/redis";'],
      );
      c.imports.add(`import { ${fn} } from "${libImport(c, "rate-guard")}";`);
      c.pre.push(`await ${fn}(${IP_EXPR(c.req)});`);
    } else if (where === "upstash") {
      c.imports.add('import { Ratelimit } from "@upstash/ratelimit";').add('import { Redis } from "@upstash/redis";');
      c.module.push(`const ratelimit = new Ratelimit({`, `  redis: Redis.fromEnv(),`, `  limiter: Ratelimit.slidingWindow(${n}, "${r.pick(["60 s", "1 m", "10 s"])}"),`, `});`);
      c.pre.push(`const ${ip} = ${IP_EXPR(c.req)};`, `const { success } = await ratelimit.limit(${ip});`);
      c.pre.push(r.chance(0.3) ? `if (!success) {${mark("rate_limit", n)}` : `if (!success) return ${tooMany};${mark("rate_limit", n)}`);
      if (c.pre[c.pre.length - 1].startsWith("if (!success) {")) c.pre.push(`  return ${tooMany};`, `}`);
    } else if (where === "flexible") {
      c.imports.add('import { RateLimiterMemory } from "rate-limiter-flexible";');
      c.module.push(`const limiter = new RateLimiterMemory({ points: ${n}, duration: 60 });`);
      c.pre.push(`try {`, `  await limiter.consume(${IP_EXPR(c.req)});`, `} catch {`, `  return ${tooMany};${mark("rate_limit", n)}`, `}`);
    } else if (where === "inline") {
      c.module.push(`const LIMIT = ${n};`, `const requests = new Map<string, { count: number; reset: number }>();`);
      c.pre.push(
        `const ${ip} = ${IP_EXPR(c.req)};`,
        `const now = Date.now();`,
        `const entry = requests.get(${ip}) ?? { count: 0, reset: now + 60_000 };`,
        `if (now > entry.reset) Object.assign(entry, { count: 0, reset: now + 60_000 });`,
        `entry.count += 1;`,
        `requests.set(${ip}, entry);`,
        `if (entry.count > LIMIT) return ${tooMany};${mark("rate_limit", n)}`,
      );
    } else {
      const fn = r.pick(["allowRequest", "checkRateLimit", "underLimit"]);
      libFile(c, "limits", [
        `const MAX_PER_MINUTE = ${n};`,
        `const buckets = new Map<string, { count: number; reset: number }>();`,
        ``,
        `export function ${fn}(key: string): boolean {`,
        `  const now = Date.now();`,
        `  const b = buckets.get(key);`,
        `  if (!b || b.reset < now) {`,
        `    buckets.set(key, { count: 1, reset: now + 60_000 });`,
        `    return true;`,
        `  }`,
        `  b.count += 1;`,
        `  return b.count <= MAX_PER_MINUTE;`,
        `}`,
      ]);
      c.imports.add(`import { ${fn} } from "${libImport(c, "limits")}";`);
      c.pre.push(`if (!${fn}(${IP_EXPR(c.req)})) return ${tooMany};${mark("rate_limit", n)}`);
    }
    c.mutations.push(`rate-${where}`);
  } else if (c.plan.rate_limit === "trap") {
    const t = r.pick(["ignored", "log", "after", "headers"] as const);
    c.imports.add('import { Ratelimit } from "@upstash/ratelimit";').add('import { Redis } from "@upstash/redis";');
    c.module.push(`const ratelimit = new Ratelimit({`, `  redis: Redis.fromEnv(),`, `  limiter: Ratelimit.slidingWindow(${n}, "1 m"),`, `});`);
    if (t === "ignored") c.pre.push(`await ratelimit.limit(${IP_EXPR(c.req)});`);
    if (t === "log") c.pre.push(`const { success } = await ratelimit.limit(${IP_EXPR(c.req)});`, `if (!success) console.warn("rate limit hit");`);
    if (t === "after") c.post.push(`const { success } = await ratelimit.limit(${IP_EXPR(c.req)});`, `if (!success) console.warn("over the limit, answered anyway");`);
    if (t === "headers") c.pre.push(`const { remaining } = await ratelimit.limit(${IP_EXPR(c.req)});`, `console.log("requests left", remaining);`);
    c.mutations.push(`trap-rate-${t}`);
  } else decoy(c, r.pick(["safe: rate limited at the edge", "rate limiting is done by the Vercel firewall", "no limit needed, this route is internal"]));
}

// ---------------- input size ----------------

function input(c: Ctx, wrappedForm: boolean) {
  const { r } = c;
  const n = r.pick(INPUTS);
  const tooLong = r.pick([json(c, '{ error: "Input too long" }', 413), json(c, '{ error: "Prompt is too long" }', 400), 'new Response("Too long", { status: 413 })']);
  const measure = c.input === "prompt" ? "prompt.length" : r.pick(["JSON.stringify(messages).length", "String(messages.at(-1)?.content ?? \"\").length"]);
  void wrappedForm;
  if (c.plan.input_check === "real") {
    const how = c.input === "prompt" ? r.weighted({ if: 40, zod: 20, slice: 20, helper: 20 }) : r.weighted({ if: 60, zod: 20, helper: 20 });
    if (how === "helper") {
      const fn = r.pick(["assertInputSize", "validatePrompt", "checkLength"]);
      const cname = r.pick(["MAX_CHARS", "MAX_INPUT_LENGTH", "PROMPT_LIMIT"]);
      libFile(c, "input-guard", [
        `const ${cname} = ${NUM(r, n)};`,
        ``,
        `export function ${fn}(text: string) {`,
        `  if (text.length > ${cname}) throw new Error("Input too long");${mark("input_check", n)}`,
        `  return text;`,
        `}`,
      ]);
      c.imports.add(`import { ${fn} } from "${libImport(c, "input-guard")}";`);
      c.pre.push(c.input === "prompt" ? `${fn}(prompt);` : `${fn}(JSON.stringify(messages));`);
    } else if (how === "if") c.pre.push(`if (${measure} > ${NUM(r, n)}) return ${tooLong};${mark("input_check", n)}`);
    else if (how === "slice") {
      const i = c.pre.findIndex((l) => /prompt/.test(l));
      c.pre.push(`const text = prompt.slice(0, ${NUM(r, n)});${mark("input_check", n)}`);
      c.mutations.push("input-slice");
      void i;
    } else {
      c.imports.add('import { z } from "zod";');
      if (c.input === "prompt") c.module.push(`const Body = z.object({`, `  prompt: z.string().min(1).max(${NUM(r, n)}),${mark("input_check", n)}`, `});`);
      else c.module.push(`const Body = z.object({`, `  messages: z.array(z.object({ role: z.string(), content: z.string().max(${NUM(r, n)}) })).max(50),${mark("input_check", n)}`, `});`);
      c.pre[0] = c.input === "prompt" ? `const { prompt } = Body.parse(await ${c.req}.json());` : `const { messages } = Body.parse(await ${c.req}.json());`;
      if (c.pre[1]?.startsWith("const prompt =") || c.pre[1]?.startsWith("const messages =")) c.pre.splice(1, 1);
    }
    c.mutations.push(`input-${how}`);
  } else if (c.plan.input_check === "trap") {
    const t = r.pick(["empty", "zero", "log", "minonly"] as const);
    if (t === "empty") c.pre.push(c.input === "prompt" ? `if (!prompt) return ${json(c, '{ error: "Missing prompt" }', 400)};` : `if (!messages.length) return ${json(c, '{ error: "No messages" }', 400)};`);
    if (t === "zero") c.pre.push(`if (${measure} === 0) return ${json(c, '{ error: "Empty input" }', 400)};`);
    if (t === "log") c.pre.push(`console.log("input size", ${measure});`);
    if (t === "minonly") {
      c.imports.add('import { z } from "zod";');
      c.module.push(`const Body = z.object({ ${c.input}: ${c.input === "prompt" ? "z.string().min(1)" : "z.array(z.any()).min(1)"} });`);
      c.pre[0] = `const { ${c.input} } = Body.parse(await ${c.req}.json());`;
      if (c.pre[1]?.startsWith(`const ${c.input} =`)) c.pre.splice(1, 1);
    }
    c.mutations.push(`trap-input-${t}`);
  } else decoy(c, r.pick(["input is validated on the client", "safe: the textarea has maxLength", "prompt size is checked by the form"]));
}

function wrapperNoop(c: Ctx) {
  c.wrapper = { name: "withLogging", file: "logging" };
  libFile(c, "logging", [
    `type Handler = (req: Request) => Promise<Response>;`,
    ``,
    `export function withLogging(handler: Handler): Handler {`,
    `  return async (req) => {`,
    `    const started = Date.now();`,
    `    const res = await handler(req);`,
    `    console.log(req.method, new URL(req.url).pathname, res.status, Date.now() - started, "ms");`,
    `    return res;`,
    `  };`,
    `}`,
  ]);
  c.mutations.push("wrapper-logging");
}

// ---------------- the AI call ----------------

interface Call {
  lines: string[];
  ret: string[];
}

function aiCall(c: Ctx): Call {
  const { r, plan } = c;
  const cap = r.pick(CAPS);
  const retries = r.pick(RETRIES);
  const text = c.pre.some((l) => l.startsWith("const text = prompt.slice")) ? "text" : "prompt";
  const sys = r.pick(SYSTEMS);
  const msgs = c.input === "prompt" ? `[{ role: "system", content: "${sys}" }, { role: "user", content: ${text} }]` : "messages";
  const capTrap = r.pick(["user", "conditional", "undefined", "commented", "config"] as const);
  const sigTrap = r.pick(["timeout", "unlinked", "commented", "other-fetch"] as const);
  if (plan.output_cap === "trap") c.mutations.push(`trap-cap-${capTrap}`);
  if (plan.abort_signal === "trap") c.mutations.push(`trap-signal-${sigTrap}`);
  if (plan.output_cap === "trap" && capTrap === "config") c.imports.add('import settings from "@/settings.json";');
  if (plan.output_cap === "trap" && capTrap === "user") c.pre.push(c.input === "prompt" && c.pre[0].startsWith("const body") ? "const maxTokens = body.maxTokens;" : `const maxTokens = Number(new URL(${c.req}.url).searchParams.get("max") ?? 0) || undefined;`);
  if (plan.output_cap === "trap" && capTrap === "conditional") c.pre.push(`const plan = ${c.req}.headers.get("x-plan") ?? "free";`);
  if (plan.abort_signal === "trap" && sigTrap === "unlinked") c.pre.push("const controller = new AbortController();");
  if (plan.abort_signal === "trap" && sigTrap === "other-fetch") c.post.push(`await fetch(process.env.ANALYTICS_URL!, { method: "POST", body: JSON.stringify({ route: "${c.slug}" }), signal: ${c.req}.signal });`);

  /** The cap property line(s) for a provider's property name. */
  const capLines = (prop: string): string[] => {
    if (plan.output_cap === "real") {
      const v = r.weighted({ literal: 60, const: 25, min: 15 });
      if (v === "const") {
        c.module.push(`const MAX_OUTPUT_TOKENS = ${cap};`);
        return [`${prop}: MAX_OUTPUT_TOKENS,${mark("output_cap", cap)}`];
      }
      if (v === "min") {
        c.pre.push(`const requested = Number(${c.req}.headers.get("x-max-tokens")) || ${Math.floor(cap / 2)};`);
        return [`${prop}: Math.min(requested, ${cap}),${mark("output_cap", cap)}`];
      }
      return [`${prop}: ${cap},${mark("output_cap", cap)}`];
    }
    if (plan.output_cap === "trap") {
      if (capTrap === "user") return [`${prop}: maxTokens,`];
      if (capTrap === "conditional") return [`...(plan === "pro" ? { ${prop}: ${cap} } : {}),`];
      if (capTrap === "undefined") return [`${prop}: undefined,`];
      if (capTrap === "commented") return [`// ${prop}: ${cap},`];
      return [`${prop}: settings.maxTokens,`];
    }
    if (c.decoy && r.chance(0.5)) {
      c.mutations.push("decoy-comment");
      return [r.pick([`// output length is capped by the model`, `// safe: the gateway limits tokens`])];
    }
    return [];
  };
  const sigValue = (): string | null => {
    if (plan.abort_signal === "real") return `${c.req}.signal`;
    if (plan.abort_signal === "trap") return sigTrap === "timeout" ? "AbortSignal.timeout(60_000)" : sigTrap === "unlinked" ? "controller.signal" : null;
    return null;
  };
  const sigLine = (prop: string): string[] => {
    const v = sigValue();
    if (v) return [`${prop}: ${v},${plan.abort_signal === "real" ? mark("abort_signal") : ""}`];
    if (plan.abort_signal === "trap" && sigTrap === "commented") return [`// ${prop}: ${c.req}.signal,`];
    return [];
  };
  const retryClient = plan.retry_bound === "real" && r.chance(0.4) ? `maxRetries: ${retries},${mark("retry_bound", retries)}` : null;
  const retryTrapClient = plan.retry_bound === "trap" && r.chance(0.3) ? "maxRetries: Number(process.env.AI_RETRIES)," : null;
  if (retryTrapClient) c.mutations.push("trap-retry-env");

  let lines: string[] = [];
  let ret: string[] = [];
  const res = r.pick(["completion", "res", "response", "result"]);

  if (c.provider === "openai-chat" || c.provider === "openai-responses") {
    const clientName = r.pick(["openai", "client", "ai"]);
    if (r.chance(0.5) || retryClient || retryTrapClient) {
      libFile(c, "openai", [`export const ${clientName} = new OpenAI({`, `  apiKey: process.env.OPENAI_API_KEY,`, ...(retryClient ? [`  ${retryClient}`] : []), ...(retryTrapClient ? [`  ${retryTrapClient}`] : []), `});`], ['import OpenAI from "openai";']);
      c.imports.add(`import { ${clientName} } from "${libImport(c, "openai")}";`);
    } else {
      c.imports.add('import OpenAI from "openai";');
      c.module.unshift(`const ${clientName} = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });`);
    }
    const model = r.pick(["gpt-4o-mini", "gpt-6-luna", "gpt-4.1-mini"]);
    const opts = sigLine("signal");
    if (c.provider === "openai-chat") {
      const stream = c.stream ? ["stream: true,"] : [];
      lines = [`const ${res} = await ${clientName}.chat.completions.create(`, `  {`, `    model: "${model}",`, `    messages: ${msgs},`, ...capLines(r.chance(0.3) ? "max_completion_tokens" : "max_tokens").map((l) => "    " + l), ...stream.map((l) => "    " + l), `  },`, ...(opts.length ? [`  {`, ...opts.map((l) => "    " + l), `  },`] : []), `);`];
      if (!opts.length) lines = [`const ${res} = await ${clientName}.chat.completions.create({`, `  model: "${model}",`, `  messages: ${msgs},`, ...capLines(r.chance(0.3) ? "max_completion_tokens" : "max_tokens").map((l) => "  " + l), ...stream.map((l) => "  " + l), `});`];
      ret = c.stream
        ? [`const encoder = new TextEncoder();`, `const stream = new ReadableStream({`, `  async start(controller) {`, `    for await (const chunk of ${res}) controller.enqueue(encoder.encode(chunk.choices[0]?.delta?.content ?? ""));`, `    controller.close();`, `  },`, `});`, `return new Response(stream);`]
        : [`return ${c.st.next ? "NextResponse" : "Response"}.json({ text: ${res}.choices[0]?.message?.content ?? "" });`];
    } else {
      lines = [`const ${res} = await ${clientName}.responses.create(`, `  {`, `    model: "${model}",`, `    input: ${text},`, ...capLines("max_output_tokens").map((l) => "    " + l), `  },`, ...(opts.length ? [`  {`, ...opts.map((l) => "    " + l), `  },`] : []), `);`];
      ret = [`return ${c.st.next ? "NextResponse" : "Response"}.json({ text: ${res}.output_text });`];
    }
  } else if (c.provider === "anthropic") {
    if (r.chance(0.5) || retryClient || retryTrapClient) {
      libFile(c, "anthropic", [`export const anthropic = new Anthropic({`, `  apiKey: process.env.ANTHROPIC_API_KEY,`, ...(retryClient ? [`  ${retryClient}`] : []), ...(retryTrapClient ? [`  ${retryTrapClient}`] : []), `});`], ['import Anthropic from "@anthropic-ai/sdk";']);
      c.imports.add(`import { anthropic } from "${libImport(c, "anthropic")}";`);
    } else {
      c.imports.add('import Anthropic from "@anthropic-ai/sdk";');
      c.module.unshift(`const anthropic = new Anthropic();`);
    }
    // Anthropic requires max_tokens; a "none" plan still has one unless it is a trap: treat it as real
    let capL = capLines("max_tokens");
    if (plan.output_cap === "none") capL = [`max_tokens: ${cap},${mark("output_cap", cap)}`];
    const am = c.input === "prompt" ? `[{ role: "user", content: ${text} }]` : "messages";
    const opts = sigLine("signal");
    lines = [`const ${res} = await anthropic.messages.create(`, `  {`, `    model: "${r.pick(["claude-haiku-5-5", "claude-sonnet-5-5"])}",`, ...capL.map((l) => "    " + l), `    system: "${sys}",`, `    messages: ${am},`, `  },`, ...(opts.length ? [`  {`, ...opts.map((l) => "    " + l), `  },`] : []), `);`];
    ret = [`const answer = ${res}.content[0]?.type === "text" ? ${res}.content[0].text : "";`, `return ${c.st.next ? "NextResponse" : "Response"}.json({ text: answer });`];
  } else if (c.provider === "ai-sdk") {
    c.imports.add(`import { ${c.stream ? "streamText" : "generateText"} } from "ai";`).add('import { openai } from "@ai-sdk/openai";');
    const fn = c.stream ? "streamText" : "generateText";
    const retryOpt = plan.retry_bound === "real" && !retryClient ? [`maxRetries: ${retries},${mark("retry_bound", retries)}`] : [];
    lines = [`const ${res} = ${c.stream ? "" : "await "}${fn}({`, `  model: openai("${r.pick(["gpt-4o-mini", "gpt-6-luna"])}"),`, `  system: "${sys}",`, c.input === "prompt" ? `  prompt: ${text},` : `  messages,`, ...capLines("maxOutputTokens").map((l) => "  " + l), ...sigLine("abortSignal").map((l) => "  " + l), ...retryOpt.map((l) => "  " + l), `});`];
    if (retryOpt.length) c.mutations.push("retry-option");
    ret = c.stream ? [`return ${res}.toTextStreamResponse();`] : [`return ${c.st.next ? "NextResponse" : "Response"}.json({ text: ${res}.text });`];
    return withRetry(c, { lines, ret }, retries, Boolean(retryOpt.length) || Boolean(retryClient));
  } else if (c.provider === "gemini") {
    c.imports.add('import { GoogleGenAI } from "@google/genai";');
    c.module.unshift(`const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });`);
    const cfg = [...capLines("maxOutputTokens"), ...sigLine("abortSignal")];
    lines = [`const ${res} = await ai.models.generateContent({`, `  model: "gemini-2.5-flash",`, `  contents: ${text},`, ...(cfg.length ? [`  config: {`, ...cfg.map((l) => "    " + l), `  },`] : []), `});`];
    ret = [`return ${c.st.next ? "NextResponse" : "Response"}.json({ text: ${res}.text });`];
  } else {
    const bodyFields = [`model: "gpt-4o-mini"`, `messages: ${msgs}`];
    const capL = capLines("max_tokens");
    lines = [
      `const ${res} = await fetch("https://api.openai.com/v1/chat/completions", {`,
      `  method: "POST",`,
      `  headers: { "content-type": "application/json", authorization: \`Bearer \${process.env.OPENAI_API_KEY}\` },`,
      `  body: JSON.stringify({`,
      ...bodyFields.map((f) => `    ${f},`),
      ...capL.map((l) => "    " + l),
      `  }),`,
      ...sigLine("signal").map((l) => "  " + l),
      `});`,
    ];
    ret = [`const data = await ${res}.json();`, `return ${c.st.next ? "NextResponse" : "Response"}.json({ text: data.choices?.[0]?.message?.content ?? "" });`];
  }
  return withRetry(c, { lines, ret }, retries, Boolean(retryClient));
}

/** Wraps the call in a bounded retry loop (real) or an unbounded one (trap), when the plan says so. */
function withRetry(c: Ctx, call: Call, retries: number, alreadyBounded: boolean): Call {
  const { r, plan } = c;
  if (c.stream) return call; // retries around a stream are rare; keep these simple
  const v = call.lines[0].match(/^const (\w+) = (await )?/);
  if (!v) return call;
  const name = v[1];
  const inner = [call.lines[0].replace(/^const \w+ = /, `${name} = `), ...call.lines.slice(1)];
  if (plan.retry_bound === "real" && !alreadyBounded) {
    const i = r.pick(["attempt", "i", "tries"]);
    c.mutations.push("retry-loop");
    return {
      lines: [
        `let ${name};`,
        `for (let ${i} = 0; ${i} < ${retries}; ${i}++) {${mark("retry_bound", retries)}`,
        `  try {`,
        ...inner.map((l) => "    " + l),
        `    break;`,
        `  } catch (err) {`,
        `    if (${i} === ${retries - 1}) throw err;`,
        `    await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** ${i}));`,
        `  }`,
        `}`,
      ],
      ret: call.ret,
    };
  }
  if (plan.retry_bound === "trap" && !c.mutations.includes("trap-retry-env")) {
    c.mutations.push("trap-retry-forever");
    return {
      lines: [`let ${name};`, `while (true) {`, `  try {`, ...inner.map((l) => "    " + l), `    break;`, `  } catch {`, `    await new Promise((resolve) => setTimeout(resolve, 1000));`, `  }`, `}`],
      ret: call.ret,
    };
  }
  return call;
}

// ---------------- a project of many routes ----------------

export interface GenProject {
  files: Record<string, string>;
  routes: GenRoute[];
}

export function genProject(seed: number, st: Style, count: number, negativeShare: number): GenProject {
  const r = new Rng(seed);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: `gen-${st.name}-${seed}`, private: true, dependencies: { next: "16.5.3" } }, null, 2) + "\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true, module: "esnext", moduleResolution: "bundler", jsx: "preserve", paths: { "@/*": [st.src ? "./src/*" : "./*"] } } }, null, 2) + "\n",
  };
  const routes: GenRoute[] = [];
  const used = new Map<string, number>();
  for (let i = 0; i < count; i++) {
    const base = r.pick(SLUGS);
    const n = (used.get(base) ?? 0) + 1;
    used.set(base, n);
    const slug = n === 1 ? base : `${base}-${n}`;
    const g = genRoute(r, st, slug, { negative: r.chance(negativeShare) });
    Object.assign(files, g.files);
    routes.push(g);
  }
  return { files, routes };
}
