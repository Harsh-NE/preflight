// Prints the slice lines of one selected route that match a pattern (for settling a label).
//   tsx src/slm/study/peek.ts /tmp/study/selected.json <repo index> <route> <regex>
import fs from "node:fs";
import { sliceProject } from "../slice.ts";
const [file, idx, route, re] = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(file, "utf8"))[Number(idx)];
const sl = sliceProject(s.dir, { routes: [route] }).slices[0];
const rx = new RegExp(re, "i");
let cur = "";
for (const l of sl.text.split("\n")) {
  if (l.startsWith("=== ")) cur = l;
  else if (rx.test(l)) process.stdout.write(`${cur.slice(4, -4)}  ${l.slice(0, 200)}\n`);
}
