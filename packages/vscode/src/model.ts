// Pure bookkeeping for an inline review: where each proposed block sits in the edited document,
// and what it replaced. No VS Code imports, so it can be unit-tested with node:test.

export interface PlanEdit {
  pos: number;
  end: number;
  text: string;
}

export interface PlanChange {
  id: string;
  route: string;
  file: string;
  line: number;
  failureId: string;
  title: string;
  evidence: string;
  needsGuard?: boolean;
  edits: PlanEdit[];
}

export interface ReviewPlan {
  format: "preflight-review/1";
  project: string;
  usedCheck: string | null;
  guard: { file: string; create: boolean; content: string } | null;
  files: { file: string; sha256: string }[];
  changes: PlanChange[];
  manual: { route?: string; file: string; line: number; failureId: string; message: string }[];
  skipped: { route: string; failureId: string; reason: string }[];
  limits: Record<string, number>;
}

/** A proposed block in the current document: [start, end) holds the new text; `original` is what it replaced. */
export interface Segment {
  changeId: string;
  start: number;
  end: number;
  original: string;
  /** What Preflight proposed for this block, to tell a block you edited from an untouched one. */
  proposed: string;
}

/** Applies every edit of a file at once; returns the new text and where each block landed. */
export function applyAll(text: string, edits: (PlanEdit & { changeId: string })[]): { text: string; segments: Segment[] } {
  const sorted = [...edits].sort((a, b) => a.pos - b.pos || a.end - b.end);
  let out = "";
  let cursor = 0;
  const segments: Segment[] = [];
  for (const e of sorted) {
    if (e.pos < cursor) throw new Error(`overlapping edits at offset ${e.pos}`);
    out += text.slice(cursor, e.pos);
    segments.push({ changeId: e.changeId, start: out.length, end: out.length + e.text.length, original: text.slice(e.pos, e.end), proposed: e.text });
    out += e.text;
    cursor = e.end;
  }
  out += text.slice(cursor);
  return { text: out, segments };
}

/**
 * Moves the segments for one change to the document: `length` characters at `offset` replaced by
 * `insertedLength` characters. Typing inside a block grows the block (that is how a person edits a
 * proposal before accepting it); text before a block moves it.
 */
export function shift(segments: Segment[], offset: number, length: number, insertedLength: number): void {
  const a = offset;
  const b = offset + length;
  const delta = insertedLength - length;
  for (const s of segments) {
    if (b < s.start || (b === s.start && !(a === b && s.start === s.end))) {
      // entirely before the block (an insertion right at its start moves it)
      s.start += delta;
      s.end += delta;
    } else if (a > s.end || (a === s.end && s.end > s.start)) {
      // entirely after: nothing to do
    } else if (a >= s.start && b <= s.end) {
      s.end += delta; // inside the block
    } else {
      // overlaps an edge: the block now covers everything the change touched
      const newStart = Math.min(s.start, a);
      const newEnd = Math.max(s.end + delta, a + insertedLength);
      s.start = newStart;
      s.end = Math.max(newStart, newEnd);
    }
  }
}

/** Edits (in current-document offsets) that put the original text back for one change. */
export function revertEdits(segments: Segment[], changeId: string): { start: number; end: number; text: string }[] {
  return segments
    .filter((s) => s.changeId === changeId)
    .sort((x, y) => y.start - x.start)
    .map((s) => ({ start: s.start, end: s.end, text: s.original }));
}

/** Applies offset edits to a string (descending order), for tests and previews. */
export function applyOffsets(text: string, edits: { start: number; end: number; text: string }[]): string {
  let out = text;
  for (const e of [...edits].sort((x, y) => y.start - x.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/** The first line of a replaced text, shortened, for the struck-through hint beside a block. */
export function removedHint(original: string, max = 60): string {
  const first = original.split(/\r?\n/).find((l) => l.trim()) ?? "";
  const t = first.trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
}

/** Review state of one block in the current text: as proposed (green) or edited by you (yellow). */
export function blockState(seg: Segment, docText: string): "proposed" | "edited" {
  return docText.slice(seg.start, seg.end) === seg.proposed ? "proposed" : "edited";
}

/** A change counts as edited when any of its blocks is. */
export function changeEdited(segments: Segment[], changeId: string, docText: string): boolean {
  return segments.some((s) => s.changeId === changeId && blockState(s, docText) === "edited");
}

/**
 * The 0-based line holding `anchor` (a manual step's line as it read before the review), nearest to
 * `hint`, or -1 when it no longer exists: lines move while proposed blocks are inserted above them.
 */
export function findLine(lines: string[], anchor: string, hint: number): number {
  const want = anchor.trim();
  if (!want) return -1;
  let best = -1;
  for (let i = 0; i < lines.length; i++) if (lines[i].trim() === want && (best < 0 || Math.abs(i - hint) < Math.abs(best - hint))) best = i;
  return best;
}

/** Title shown as a Source Control entry's name. A slash would split it into folders there. */
export function scmLabel(title: string): string {
  return title.replace(/\//g, "\u2215");
}
