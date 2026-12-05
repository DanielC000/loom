// Order-preserving comparison of RAW response text: the bytes a client reads, with only ids, timestamps, shas, ports and 12-hex ids folded.
// Keys are not sorted and backslashes are kept, so key order, number formatting and escapes all count (parsed JSON cannot see them).
import { makeNormalizer } from "./normalize.mjs";
import { diffText } from "./golden.mjs";

/** Fold `rows` of `[name, rawText]` with one normaliser, so an id keeps its ordinal across the rows of one daemon run. */
export function foldRaw(rows) {
  const { str } = makeNormalizer({ volatileKeys: false, epochs: false, keepBackslashes: true });
  return rows.map(([name, text]) => [name, str(text)]);
}

const withName = (row) => (row ? `${row[0]}\n${row[1]}` : "");

/**
 * Compare the folded raw rows of a reference and a candidate, row by row: `{ ok, total, equal, differ, report, diff }`.
 * A row is RAW-EQUAL only when name and text both match; a different name or text is RAW-DIFFER (both names shown), a candidate row missing at that
 * position is RAW-MISSING, and candidate rows beyond the reference's are RAW-EXTRA. `diff` is the line diff (name line included) of the first problem row.
 */
export function compareRaw(refRows, candRows) {
  const ref = foldRaw(refRows), cand = foldRaw(candRows);
  const report = [];
  let first = -1;
  const problem = (i) => { if (first < 0) first = i; };
  ref.forEach((row, i) => {
    const got = cand[i];
    if (!got) { report.push(`RAW-MISSING ${row[0]}`); problem(i); }
    else if (got[0] !== row[0]) { report.push(`RAW-DIFFER  ${row[0]} (candidate row is named ${got[0]})`); problem(i); }
    else if (got[1] !== row[1]) { report.push(`RAW-DIFFER  ${row[0]}`); problem(i); }
    else report.push(`RAW-EQUAL   ${row[0]}`);
  });
  cand.slice(ref.length).forEach((row, k) => { report.push(`RAW-EXTRA   ${row[0]}`); problem(ref.length + k); });
  const differ = report.filter((l) => !l.startsWith("RAW-EQUAL"));
  return {
    ok: differ.length === 0,
    total: ref.length, equal: report.length - differ.length, differ, report, ref, cand,
    diff: first >= 0 ? diffText(withName(ref[first]), withName(cand[first])) : "",
  };
}

/** The folded rows as the text a run writes to disk. */
export const rawText = (rows) => rows.map(([n, t]) => `### ${n}\n${t}\n`).join("\n");
