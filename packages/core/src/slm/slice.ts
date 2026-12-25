// The slice a small model reads for one route: the handler, its wrappers, the project functions it
// reaches (two calls deep) and the module-level values they use, each line numbered as in its file.
// Rendering follows spec.json exactly; training rows (6a) and live inference (6c) both come from here.
import fs from "node:fs";
import path from "node:path";
import { Node, SyntaxKind, type SourceFile } from "ts-morph";
import { exportedHandler, functionBodyOf, listSourceFiles, openProject, rel, scanProject } from "../discover/scan.ts";
import type { DiscoveredRoute, ScanResult } from "../discover/types.ts";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
export const SPEC_PATH = path.join(here, "spec.json");
export const SPEC_TEXT = fs.readFileSync(SPEC_PATH, "utf8");
export const SPEC = JSON.parse(SPEC_TEXT) as Spec;

export interface Spec {
  format: string;
  system_prompt: string;
  user_template: string;
  render: { sink_line: string; sink_stream_suffix: string; file_header: string; code_line: string; gap_line: string; files_separator: string; max_slice_chars: number };
  response_schema: Record<string, unknown>;
  numeric_kinds: string[];
  inference: { options: Record<string, unknown> };
  ollama_modelfile: { template: string; parameters: { stop: string[]; temperature: number; num_ctx: number } };
}

export interface SliceFile {
  file: string;
  /** 1-based inclusive line ranges, sorted and merged. */
  ranges: [number, number][];
}

export interface RouteSlice {
  route: string;
  method: string;
  sinks: { file: string; line: number; callee: string; stream: boolean }[];
  files: SliceFile[];
  /** The rendered slice (between <slice> tags). */
  text: string;
  /** The user message, rendered from spec.user_template. */
  user: string;
  /** True when pieces were left out to stay within max_slice_chars. */
  trimmed: boolean;
}

const MAX_DEPTH = 2;
/** Module-level statements longer than this are not pulled in as "values the code uses". */
const MAX_VALUE_LINES = 25;
/** Lines kept either side of a paid call when a handler is too long to show whole. */
const SINK_WINDOW = 8;

interface Piece {
  sf: SourceFile;
  start: number;
  end: number;
  /** Lower is kept first when trimming. */
  priority: number;
}

/** Slices every route that reaches a paid AI call. Pass a scan to reuse it. */
export function sliceProject(rootDir: string, opts: { scan?: ScanResult; routes?: string[] } = {}): { slices: RouteSlice[]; scan: ScanResult } {
  const root = path.resolve(rootDir);
  const scan = opts.scan ?? scanProject(root);
  const project = openProject(root);
  for (const f of listSourceFiles(root)) {
    try {
      project.addSourceFileAtPath(f);
    } catch {}
  }
  const slices: RouteSlice[] = [];
  for (const route of scan.routes) {
    if (route.kind !== "route") continue;
    if (opts.routes && !opts.routes.includes(route.path)) continue;
    const sinks = route.sinks.filter((s) => s.kind === "ai" || s.kind === "ai-fetch");
    if (!sinks.length) continue;
    const sf = project.getSourceFile(path.join(root, route.file));
    if (!sf) continue;
    const s = sliceRoute(root, sf, route, sinks);
    if (s) slices.push(s);
  }
  return { slices, scan };
}

function sliceRoute(root: string, sf: SourceFile, route: DiscoveredRoute, sinks: DiscoveredRoute["sinks"]): RouteSlice | null {
  const method = route.methods.includes("POST") ? "POST" : route.methods[0];
  const h = exportedHandler(sf, method);
  if (!h) return null;
  const pieces: Piece[] = [];
  const seen = new Set<Node>();
  const order: SourceFile[] = [sf];

  const add = (node: Node, priority: number) => {
    const stmt = statementOf(node);
    if (seen.has(stmt)) return false;
    seen.add(stmt);
    const file = stmt.getSourceFile();
    if (!order.includes(file)) order.push(file);
    pieces.push({ sf: file, start: stmt.getStartLineNumber(), end: stmt.getEndLineNumber(), priority });
    return true;
  };

  // the exported handler statement (and the function it wraps), then the wrappers' own code
  const exported = sf.getFunction(method) ?? sf.getVariableStatement(method);
  if (exported) add(exported, 0);
  if (h.node && !Node.isSourceFile(h.node)) add(h.node, 0);
  const v = sf.getVariableDeclaration(method);
  let call: Node | undefined = v?.getInitializer();
  const queue: { node: Node; depth: number }[] = [{ node: h.node, depth: 0 }];
  while (call && Node.isCallExpression(call)) {
    const w = functionBodyOf(call.getExpression());
    if (w && add(w, 1)) queue.push({ node: w, depth: 1 });
    call = call.getArguments()[0];
  }

  // functions reached from there, and the module-level values every included piece reads
  const values: Node[] = [];
  while (queue.length) {
    const { node, depth } = queue.shift()!;
    for (const c of node.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      if (depth >= MAX_DEPTH) break;
      const expr = c.getExpression();
      if (!Node.isIdentifier(expr) && !Node.isPropertyAccessExpression(expr)) continue;
      const target = functionBodyOf(expr);
      if (target && add(target, 1 + depth)) queue.push({ node: target, depth: depth + 1 });
    }
    values.push(node);
  }
  for (const node of values) for (const d of moduleValues(node)) add(d, 3);
  // imports in the route file that the slice uses (where helpers come from)
  for (const imp of sf.getImportDeclarations()) {
    const names = imp.getNamedImports().map((n) => n.getAliasNode()?.getText() ?? n.getName());
    const def = imp.getDefaultImport()?.getText();
    if (def) names.push(def);
    const used = pieces.some((p) => p.sf === sf && names.some((n) => new RegExp(`\\b${n}\\b`).test(linesOf(sf).slice(p.start - 1, p.end).join("\n"))));
    if (used) pieces.push({ sf, start: imp.getStartLineNumber(), end: imp.getEndLineNumber(), priority: 4 });
  }

  // render within the budget: drop the least important pieces first
  const max = SPEC.render.max_slice_chars;
  let kept = [...pieces];
  let text = render(root, order, kept);
  let trimmed = false;
  for (const p of [...pieces].sort((a, b) => b.priority - a.priority || b.end - b.start - (a.end - a.start))) {
    if (text.length <= max) break;
    if (p.priority === 0) break;
    kept = kept.filter((k) => k !== p);
    text = render(root, order, kept);
    trimmed = true;
  }
  if (text.length > max) {
    // a long handler: keep its head and a window around each paid call in it
    const big = kept.filter((p) => p.priority === 0).sort((a, b) => b.end - b.start - (a.end - a.start))[0];
    const sinkLines = sinks.filter((x) => big && rel(root, big.sf.getFilePath()) === x.file && x.line >= big.start && x.line <= big.end).map((x) => x.line);
    if (big && sinkLines.length) {
      const callEnd = (l: number) =>
        Math.max(l, ...big.sf.getDescendantsOfKind(SyntaxKind.CallExpression).filter((c) => c.getStartLineNumber() === l).map((c) => Math.min(c.getEndLineNumber(), l + 40)));
      const windows = sinkLines.map((l): Piece => ({ sf: big.sf, start: Math.max(big.start, l - SINK_WINDOW), end: Math.min(big.end, callEnd(l) + 2), priority: 0 }));
      const rest = kept.filter((k) => k !== big);
      for (let head = big.end - big.start; head >= 5; head = Math.floor(head * 0.85)) {
        const candidate = [...rest, ...windows, { ...big, end: big.start + head }];
        text = render(root, order, candidate);
        kept = candidate;
        if (text.length <= max) break;
      }
    }
    if (text.length > max) text = text.slice(0, text.lastIndexOf("\n", max)) + "\n" + SPEC.render.gap_line;
    trimmed = true;
  }

  const r = SPEC.render;
  const sinkLines = sinks
    .map((s) => r.sink_line.replace("{file}", s.file).replace("{line}", String(s.line)).replace("{callee}", s.callee).replace("{stream}", s.stream ? r.sink_stream_suffix : ""))
    .join("\n");
  const user = SPEC.user_template.replace("{method}", method).replace("{route}", route.path).replace("{sinks}", sinkLines).replace("{slice}", text);
  const files = order
    .map((f) => ({ file: rel(root, f.getFilePath()), ranges: merge(kept.filter((p) => p.sf === f).map((p) => [p.start, p.end] as [number, number]), linesOf(f)) }))
    .filter((f) => f.ranges.length);
  return { route: route.path, method, sinks: sinks.map((s) => ({ file: s.file, line: s.line, callee: s.callee, stream: s.stream })), files, text, user, trimmed };
}

/** The statement a node belongs to at module level (a function, a `const x = ...`, a class method's class). */
function statementOf(node: Node): Node {
  let n: Node = node;
  while (n.getParent() && !Node.isSourceFile(n.getParent()!)) n = n.getParent()!;
  return n;
}

/** Module-level variable statements (in project files) that identifiers in `node` refer to. */
function moduleValues(node: Node): Node[] {
  const out: Node[] = [];
  for (const id of node.getDescendantsOfKind(SyntaxKind.Identifier)) {
    let sym = id.getSymbol();
    if (!sym) continue;
    if (sym.isAlias()) sym = sym.getAliasedSymbol() ?? sym;
    for (const d of sym.getDeclarations()) {
      if (!Node.isVariableDeclaration(d)) continue;
      const file = d.getSourceFile();
      if (file.isInNodeModules() || file.isDeclarationFile()) continue;
      const stmt = d.getVariableStatement();
      if (!stmt || !Node.isSourceFile(stmt.getParent())) continue;
      const init = d.getInitializer();
      if (init && (Node.isArrowFunction(init) || Node.isFunctionExpression(init))) continue; // functions are reached by calls
      if (stmt.getEndLineNumber() - stmt.getStartLineNumber() + 1 > MAX_VALUE_LINES) continue;
      out.push(stmt);
    }
  }
  return out;
}

const lineCache = new WeakMap<SourceFile, string[]>();
function linesOf(sf: SourceFile): string[] {
  let l = lineCache.get(sf);
  if (!l) lineCache.set(sf, (l = sf.getFullText().replace(/\r/g, "").split("\n")));
  return l;
}

/** Sorts and merges ranges; a gap of only blank lines is closed. */
function merge(ranges: [number, number][], lines: string[]): [number, number][] {
  const out: [number, number][] = [];
  for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
    const last = out[out.length - 1];
    if (last && (a <= last[1] + 1 || lines.slice(last[1], a - 1).every((t) => !t.trim()))) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

function render(root: string, order: SourceFile[], pieces: Piece[]): string {
  const r = SPEC.render;
  const blocks: string[] = [];
  for (const sf of order) {
    const ranges = merge(pieces.filter((p) => p.sf === sf).map((p) => [p.start, p.end] as [number, number]), linesOf(sf));
    if (!ranges.length) continue;
    const lines = linesOf(sf);
    const out = [r.file_header.replace("{file}", rel(root, sf.getFilePath()))];
    ranges.forEach(([a, b], i) => {
      if (i > 0) out.push(r.gap_line);
      for (let n = a; n <= b; n++) out.push(r.code_line.replace("{n}", String(n)).replace("{text}", lines[n - 1] ?? ""));
    });
    blocks.push(out.join("\n"));
  }
  return blocks.join(r.files_separator);
}

/** The chat messages for one slice, exactly as training and inference send them. */
export function messagesFor(slice: RouteSlice, assistant?: string) {
  const m = [
    { role: "system", content: SPEC.system_prompt },
    { role: "user", content: slice.user },
  ];
  if (assistant !== undefined) m.push({ role: "assistant", content: assistant });
  return m;
}
