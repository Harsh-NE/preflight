import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAll, applyOffsets, blockState, changeEdited, findLine, removedHint, revertEdits, scmLabel, shift } from "./model.ts";

const original = "export async function POST(req) {\n  call({ a });\n}\n";
const edits = [
  { changeId: "C1", pos: 0, end: 26, text: "async function postHandler" },
  { changeId: "C2", pos: 44, end: 44, text: ", max_tokens: 500" },
  { changeId: "C1", pos: original.length, end: original.length, text: "\nexport const POST = withPreflight(postHandler);\n" },
];

test("blocks land where the edits put them", () => {
  const { text, segments } = applyAll(original, edits);
  for (const s of segments) assert.equal(text.slice(s.start, s.end), edits.find((e) => e.changeId === s.changeId && e.text === text.slice(s.start, s.end))?.text);
  assert.match(text, /call\(\{ a, max_tokens: 500 \}\)/);
});

test("declining every change gives back the original byte for byte, in any order", () => {
  for (const order of [["C1", "C2"], ["C2", "C1"]]) {
    let { text, segments } = applyAll(original, edits);
    for (const id of order) {
      const rev = revertEdits(segments, id);
      segments = segments.filter((s) => s.changeId !== id);
      for (const r of rev) {
        text = applyOffsets(text, [r]);
        shift(segments, r.start, r.end - r.start, r.text.length);
      }
    }
    assert.equal(text, original);
  }
});

test("an edit inside a block is kept on accept and removed on decline; typing elsewhere never leaks in", () => {
  let { text, segments } = applyAll(original, edits);
  const c2 = segments.find((s) => s.changeId === "C2")!;
  // the person changes 500 to 800 inside the block
  const at = text.indexOf("500");
  text = applyOffsets(text, [{ start: at, end: at + 3, text: "800" }]);
  shift(segments, at, 3, 3);
  assert.equal(text.slice(c2.start, c2.end), ", max_tokens: 800");
  // and types a comment at the top of the file, before every block
  text = "// mine\n" + text;
  shift(segments, 0, 0, 8);
  assert.equal(text.slice(c2.start, c2.end), ", max_tokens: 800");
  // declining C1 removes only C1's blocks; C2 (with the person's edit) and their comment stay
  const rev = revertEdits(segments, "C1");
  segments = segments.filter((s) => s.changeId !== "C1");
  for (const r of rev) {
    text = applyOffsets(text, [r]);
    shift(segments, r.start, r.end - r.start, r.text.length);
  }
  assert.equal(text, "// mine\nexport async function POST(req) {\n  call({ a, max_tokens: 800 });\n}\n");
});

test("CRLF files keep their line endings", () => {
  const crlf = original.replace(/\n/g, "\r\n");
  const e = [{ changeId: "C1", pos: crlf.length, end: crlf.length, text: "\r\nexport const X = 1;\r\n" }];
  const { text, segments } = applyAll(crlf, e);
  assert.equal(applyOffsets(text, revertEdits(segments, "C1")), crlf);
  assert.ok(!/[^\r]\n/.test(text));
});

test("the struck-through hint shows the first replaced line", () => {
  assert.equal(removedHint("export async function POST"), "export async function POST");
  assert.equal(removedHint("\n  requestOptions,\n"), "requestOptions,");
});

test("a block reads as edited (yellow) once you type in it, and as proposed (green) again if you undo", () => {
  const { text, segments } = applyAll(original, edits);
  const cap = segments.find((s) => s.changeId === "C2")!;
  assert.equal(blockState(cap, text), "proposed");
  const typed = applyOffsets(text, [{ start: cap.start + 14, end: cap.start + 17, text: "800" }]);
  shift(segments, cap.start + 14, 3, 3);
  assert.equal(blockState(cap, typed), "edited");
  assert.equal(changeEdited(segments, "C2", typed), true);
  assert.equal(changeEdited(segments, "C1", typed), false);
  assert.equal(blockState(cap, text), "proposed");
});

test("a manual step's line is found again after blocks were inserted above it", () => {
  const lines = ["import x;", "// added", "// added", "export const KEY = process.env.NEXT_PUBLIC_OPENAI_KEY;", "", "export const KEY = 1;"];
  assert.equal(findLine(lines, "  export const KEY = process.env.NEXT_PUBLIC_OPENAI_KEY;", 1), 3);
  assert.equal(findLine(lines, "gone", 1), -1);
  assert.equal(scmLabel("rate limit 20/min per client"), "rate limit 20\u2215min per client");
});
