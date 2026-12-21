// Probe: does JS toLowerCase equality imply NTFS name equality? (card 5f7502a3 step 1)
// usage: node probe.mjs <scratchRoot> [--cs]   (--cs: try per-dir case-sensitive via fsutil)
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
const root = path.resolve(process.argv[2]);
const cs = process.argv.includes("--cs");
fs.mkdirSync(root, { recursive: true });
const hex = (s) => [...s].map((ch) => "U+" + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")).join(" ");
const fold = (s) => s.toLowerCase();
let sub = 0;
function freshDir() {
  const d = path.join(root, "t" + sub++);
  fs.mkdirSync(d);
  if (cs) execFileSync("fsutil.exe", ["file", "setCaseSensitiveInfo", d, "enable"], { stdio: "pipe" });
  return d;
}
function sameEntry(a, b) {
  const d = freshDir();
  try {
    fs.mkdirSync(path.join(d, a));
    try { fs.mkdirSync(path.join(d, b)); } catch (e) { return e.code === "EEXIST" ? "same" : "err:" + e.code; }
    const n = fs.readdirSync(d).length;
    return n === 1 ? "same" : "distinct";
  } catch (e) { return "err:" + e.code; }
}
// BMP, non-surrogate
const cps = [];
for (let c = 0x20; c <= 0xffff; c++) { if (c >= 0xd800 && c <= 0xdfff) continue; cps.push(String.fromCharCode(c)); }
const bad = new Set('<>:"/\\|?*');
// Part A: non-ASCII c whose fold contains an ASCII letter
const A = cps.filter((s) => s.charCodeAt(0) > 127 && /[a-z]/.test(fold(s)));
console.log("== PART A: non-ASCII c with ASCII letter in fold(c) (cs=" + cs + ")");
for (const s of A) {
  const f = fold(s);
  const asciiOnly = /^[\x00-\x7f]+$/.test(f);
  const r = f.length ? sameEntry(f, s) : "n/a";
  console.log(`${hex(s)}\tfold=${JSON.stringify(f)} (${hex(f)})\tasciiOnly=${asciiOnly}\tNTFS(${JSON.stringify(f)} vs c)=${r}`);
}
// Part B: every JS-fold collision group over BMP; flag pairs JS-equal but NTFS-distinct
console.log("== PART B: all BMP groups with equal toLowerCase (a != b), JS says equal");
const groups = new Map();
for (const s of cps) { if ([...s].some((ch) => bad.has(ch))) continue; const f = fold(s); if (!groups.has(f)) groups.set(f, []); groups.get(f).push(s); }
let pairs = 0, same = 0, distinct = 0, other = 0; const distinctList = [];
for (const [f, arr] of groups) {
  if (arr.length < 2) continue;
  const base = arr[0];
  for (const s of arr.slice(1)) {
    pairs++;
    const r = sameEntry(base, s);
    if (r === "same") same++; else if (r === "distinct") { distinct++; distinctList.push(`${hex(base)} vs ${hex(s)}`); } else { other++; distinctList.push(`${hex(base)} vs ${hex(s)} ${r}`); }
  }
}
// Part B2: groups where fold differs from the code point itself but only via a single-cp group (fold(c)=x, x is a distinct cp not in group as itself) — covered since x is in its own group.
console.log(`pairs=${pairs} NTFS-same=${same} NTFS-distinct=${distinct} other=${other}`);
for (const l of distinctList) console.log("JS-equal/NTFS-NOT-same: " + l);
// Part C: reverse — NTFS-same but JS-different, ASCII letters vs non-ASCII (upcase table equivalence)
console.log("== PART C: ASCII letter L vs non-ASCII c where NTFS says same but JS fold differs");
for (const L of "abcdefghijklmnopqrstuvwxyz") for (const s of cps) {
  if (s.charCodeAt(0) < 128 || bad.has(s)) continue;
  if (fold(s) === L) continue;
  // quick filter: only test cps whose upper/lower relates to L
  if (!(s.toUpperCase().toLowerCase() === L || s.toUpperCase() === L.toUpperCase())) continue;
  const r = sameEntry(L, s); if (r !== "distinct") console.log(`${L} vs ${hex(s)} JSfold(c)=${JSON.stringify(fold(s))} NTFS=${r}`);
}
console.log("done");
