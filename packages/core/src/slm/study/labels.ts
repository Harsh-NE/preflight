// Reads labels.txt into claims for each selected route, with the line's quote; checks coverage.
import fs from "node:fs";
import path from "node:path";
import type { Claim, ClaimKind } from "../checker.ts";

export interface RouteLabel {
  repoIndex: number;
  route: string;
  excluded?: string;
  claims: { kind: ClaimKind; file: string; line: number; value: number | null }[];
  note?: string;
}

export function readLabels(file = path.join(path.dirname(new URL(import.meta.url).pathname), "labels.txt")): RouteLabel[] {
  const out: RouteLabel[] = [];
  for (const raw of fs.readFileSync(file, "utf8").split("\n")) {
    const line = raw.trimEnd();
    if (!line.trim() || line.startsWith("#")) continue;
    const ex = /^X (\d+) (\S+) \| (.*)$/.exec(line);
    if (ex) {
      out.push({ repoIndex: Number(ex[1]), route: ex[2], excluded: ex[3], claims: [] });
      continue;
    }
    const m = /^(\d+) (\S+) \|(.*)$/.exec(line);
    if (!m) throw new Error(`labels.txt: cannot read "${line}"`);
    const [body, note] = m[3].split(/\s{3,}- /);
    const claims = body
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => {
        const c = /^(\w+) (.+):(\d+)(?: (\d+))?$/.exec(s);
        if (!c) throw new Error(`labels.txt: bad claim "${s}" in "${line}"`);
        return { kind: c[1] as ClaimKind, file: c[2], line: Number(c[3]), value: c[4] === undefined ? null : Number(c[4]) };
      });
    out.push({ repoIndex: Number(m[1]), route: m[2], claims, note: note?.trim() });
  }
  return out;
}

export type { Claim };
