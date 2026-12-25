import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { gitPatch } from "../report/fix.ts";

test("gitPatch: git apply accepts it for LF, CRLF, no final newline and a new file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pf-patch-"));
  try {
    const files: Record<string, [string | null, string]> = {
      "a.ts": ["one\ntwo\nthree\nfour\nfive\nsix\nseven\n", "one\ntwo\nthree\nTHREE-AND-A-HALF\nfour\nfive\nsix\nseven\n"],
      "crlf.ts": ["x\r\ny\r\nz\r\n", "x\r\ny\r\nadded\r\nz\r\n"],
      "noeol.ts": ["first\nlast", "first\nlast\nmore"],
      "lib/new-guard.ts": [null, "export const LIMIT = 20;\n"],
    };
    for (const [f, [before]] of Object.entries(files)) if (before !== null) fs.writeFileSync(path.join(dir, f), before);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const patch = Object.entries(files).map(([f, [before, after]]) => gitPatch(f, before, after)).join("");
    fs.writeFileSync(path.join(dir, "p.patch"), patch);
    execFileSync("git", ["apply", "p.patch"], { cwd: dir });
    for (const [f, [, after]] of Object.entries(files)) assert.equal(fs.readFileSync(path.join(dir, f), "utf8"), after, f);
    assert.equal(gitPatch("same.ts", "x\n", "x\n"), "");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
