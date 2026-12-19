// Lists the assertion sites (line, label) of the round-15 TS tests, as judge/tools/check-row-notes.mjs extracts them. Run from the repo root:
//   node judge/runs/6e5ffcfe/list-sites.mjs [test-name.mjs ...]
import fs from "node:fs";
import path from "node:path";
import { extractAssertions } from "../../tools/check-row-notes.mjs";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "..", "..");
const rows = fs.readFileSync(path.join(root, "judge", "traceability", "b1-fsgit-round15.tsv"), "utf8").replaceAll("\r\n", "\n").split("\n").slice(1).filter(Boolean);
const wanted = process.argv.slice(2);
for (const r of rows) {
  const name = r.split("\t")[0];
  if (wanted.length && !wanted.includes(name)) continue;
  const src = fs.readFileSync(path.join(root, "packages", "daemon", "test", name), "utf8");
  const sites = extractAssertions(src);
  console.log(`== ${name} (${sites.length} sites)`);
  for (const s of sites) console.log(`  L${s.line}  ${s.label ?? "(no label)"}`);
}
