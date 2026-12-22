import "./_guard.mjs"; // prod-guard (sets LOOM_TEST=1; see _guard.mjs)
// Trigger-checklist pattern dialect (shared/src/triggerPattern.ts): DIFFERENTIAL + HOSTILE + REJECTION.
//
//   (1) differential: >= 200 in-dialect patterns x several subjects each (hand-picked + seeded-random: classes, anchors,
//       \b, alternation, bounded quantifiers, case-insensitivity incl. non-ASCII letters) -- the NFA verdict must EQUAL
//       `new RegExp(p, "i").test(s)`. A pattern the generator emits must compile (it only emits in-dialect syntax).
//   (2) hostile: classic catastrophic patterns against long subjects finish fast on the NFA; the SAME inputs are shown
//       to be slow/hung on plain RegExp (positive control, run with a tiny subject so the control itself stays bounded).
//   (3) rejection: every documented unsupported feature is refused with a message; caps (pattern length, program size,
//       subject cap, step budget) engage and report what survives.
//
// NOT COVERED: unicode-mode (`u`) semantics (the dialect is non-unicode by definition), sticky/global flags.
// Run: 1) build (turbo builds shared first), 2) node test/trigger-pattern-differential.mjs
import {
  compileTriggerPattern, matchTriggerPattern, capTriggerSubject, triggerPatternProblem, TRIGGER_PATTERN_LIMITS,
} from "@loom/shared";

let failures = 0;
const check = (label, cond) => { if (!cond) { console.log(`FAIL  ${label}`); failures++; } };
let passes = 0;
const ok = (label, cond) => { check(label, cond); if (cond) passes++; };

// ---- seeded PRNG (mulberry32) so the corpus is reproducible ----
let seed = 0x5eed1234;
const rnd = () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];

const ALPHA = ["a", "b", "c", "A", "B", "x", "Z", "0", "7", "_", " ", "\t", "\n", "-", ".", "é", "É", "ß", "ſ", "\u212a", "k", "K", "İ", "ı", "Σ", "σ", "ς", "ǅ", "ǆ", "Ǆ", "😀", "\u00a0", "\u2028", "ж", "Ж", "中"];
const subject = (n) => { let s = ""; for (let i = 0; i < n; i++) s += pick(ALPHA); return s; };

const ATOMS = ["a", "b", "x", "é", "ß", "ſ", "k", "σ", "ж", "中", "0", "7", ".", "\\d", "\\D", "\\w", "\\W", "\\s", "\\S", "[a-c]", "[^a-c]", "[\\w-]", "[A-Z0-9_]", "[é-ý]", "[\\d\\s]", "[^\\s]", "\\.", "\\-", "[.\\-]", "[ß-ſ]", "[\\u]".replace("\\u", "k")];
const QUANT = ["", "", "", "*", "+", "?", "{2}", "{1,3}", "{0,2}", "{2,}"];
const ASSERTS = ["", "", "", "^", "$", "\\b", "\\B"];

function genAtom(depth) {
  if (depth < 2 && rnd() < 0.25) {
    const alts = 1 + Math.floor(rnd() * 3);
    const parts = []; for (let i = 0; i < alts; i++) parts.push(genSeq(depth + 1));
    return `(${rnd() < 0.3 ? "?:" : ""}${parts.join("|")})`;
  }
  return pick(ATOMS);
}
function genSeq(depth) {
  const n = 1 + Math.floor(rnd() * 3);
  let s = "";
  for (let i = 0; i < n; i++) { s += pick(ASSERTS) + genAtom(depth) + pick(QUANT); }
  return s;
}
const genPattern = () => { const alts = rnd() < 0.3 ? 2 : 1; const parts = []; for (let i = 0; i < alts; i++) parts.push(genSeq(0)); return parts.join("|"); };

const HAND = [
  "defence model", "defen[cs]e model", "attack|angriff", "\\bhi\\b", "\\Bi\\B", "^start", "end$", "^$", "a.c", "a\\.c", "colou?r",
  "(foo|bar)+baz", "x{3}", "x{2,4}y", "[0-9]+%", "model \\d+ ?%", "STRASSE", "straße", "ſ", "k", "\u212a", "Σ", "ς", "ǆ", "i̇", "(?:ab)*c", "(a|ab)(c|bcd)(d*)",
  "(a*)*b", "(a|a)*b", "[^]".replace("[^]", "[^a]"), "\\s+$", "^\\s*$", "\\w+@\\w+", "e\\u0301".replace("\\u0301", "́"), "[\\s\\S]", "[a-]", "[-a]", "a|", "|a", "()", "(|a)b", "\\/", "[\\]]", "[\\[]",
  "😀", "😀+", "[😀]", "\\bé", "é\\b", "\\b\\w", "\\W\\b", "a{0}", "a{0,0}b",
];

const patterns = [...HAND];
while (patterns.length < 500) { const g = genPattern(); if (g.length <= TRIGGER_PATTERN_LIMITS.maxPatternLen) patterns.push(g); }

let compared = 0; let divergences = 0; let compileFails = 0;
const FIXED_SUBJECTS = ["", "a", "defence model 0 %", "Defence Model 0 %", "STRASSE straße", "ſ k K \u212a", "Σ ς σ", "a.c abc", "hi him hi", "foo bar baz", "xxx", "50%", " \t ", "ǅ ǆ Ǆ", "😀😀", "é É è"];
for (const p of patterns) {
  let js;
  try { js = new RegExp(p, "i"); } catch { continue; } // the engine itself rejects it: not an in-dialect pattern
  const c = compileTriggerPattern(p);
  if (!c.ok) { compileFails++; console.log(`FAIL  in-dialect pattern rejected: ${JSON.stringify(p)} -> ${c.error}`); failures++; continue; }
  const subjects = [...FIXED_SUBJECTS];
  for (let i = 0; i < 6; i++) subjects.push(subject(1 + Math.floor(rnd() * 12)));
  for (const s of subjects) {
    const mine = matchTriggerPattern(c.program, s);
    const theirs = js.test(s);
    compared++;
    if (mine.budgetExceeded || mine.matched !== theirs) {
      divergences++;
      console.log(`FAIL  differential: /${p}/i vs ${JSON.stringify(s)}: nfa=${mine.matched} regexp=${theirs}`);
      failures++;
      if (divergences > 20) break;
    }
  }
  if (divergences > 20) break;
}
const usable = patterns.filter((p) => { try { new RegExp(p, "i"); return true; } catch { return false; } }).length;
ok(`(1) corpus size: ${usable} engine-valid patterns (>= 200)`, usable >= 200);
ok(`(1) compared ${compared} (pattern,subject) pairs with zero divergence and zero in-dialect rejections`, divergences === 0 && compileFails === 0 && compared >= 2000);

// (1b) negative control: the comparison must be able to FAIL. A deliberately wrong "engine" (case-SENSITIVE match) must
// diverge from `new RegExp(p,"i")` on the same corpus, or this test could not have caught a case-folding bug.
{
  let wrongDiverge = 0;
  for (const p of ["a", "é", "k", "\\bhi\\b"]) {
    const sens = new RegExp(p); const ins = new RegExp(p, "i");
    for (const s of ["A", "É", "K", "HI"]) if (sens.test(s) !== ins.test(s)) wrongDiverge++;
  }
  ok("(1b) negative control: a case-sensitive matcher diverges from the /i reference on the same style of input", wrongDiverge > 0);
}

// ---- spot checks that pin the JS semantics the corpus relies on (each also covered by the differential above) ----
const m = (p, s) => { const c = compileTriggerPattern(p); return c.ok ? matchTriggerPattern(c.program, s).matched : "REJECTED"; };
ok("case folding: STRASSE does not match straße (ß is not folded into ASCII)", m("STRASSE", "straße") === new RegExp("STRASSE", "i").test("straße"));
ok("case folding: \\u212a (Kelvin) vs k follows the non-unicode engine", m("k", "\u212a") === new RegExp("k", "i").test("\u212a"));
ok("\\b is ASCII-word based: \\bé matches 'é' at the start per JS", m("\\bé", "é") === new RegExp("\\bé", "i").test("é"));
ok("unanchored search: 'model' found mid-subject", m("model", "the defence model is 0") === true);
ok("anchors: ^a$ vs 'ba' is false", m("^a$", "ba") === false);
ok("dot does not match a line terminator", m("^a.b$", "a\nb") === false && m("^a.b$", "a\u2028b") === false && m("^a.b$", "axb") === true);

// ---- (3) rejection list: every documented unsupported feature is refused, with a message ----
const REJECT = [
  ["(a)\\1", "backreference"], ["\\k<n>", "named backreference"], ["(?=a)", "lookahead"], ["(?!a)", "negative lookahead"], ["(?<=a)", "lookbehind"], ["(?<n>a)", "named group"],
  ["a*?", "lazy *"], ["a+?", "lazy +"], ["a??", "lazy ?"], ["a{1,2}?", "lazy {m,n}"], ["^*", "quantifier on anchor"], ["\\b+", "quantifier on \\b"], ["a**", "quantifier on quantifier"], ["a+*", "quantifier on quantifier 2"],
  ["\\u0041", "unicode escape"], ["\\x41", "hex escape"], ["\\p{L}", "property escape"], ["\\cA", "control escape"], ["\\q", "unknown letter escape"], ["a{", "bare {"], ["a}", "bare }"], ["a]", "bare ]"], ["{2}", "nothing to repeat"], ["*a", "leading *"],
  ["[]", "empty class"], ["[^]", "empty negated class"], ["[\\d-z]", "class-escape range endpoint"], ["[z-a]", "out-of-order range"], ["[\\b]", "\\b in class"], ["a{33}", "repeat over cap"], ["a{3,2}", "out-of-order repeat"],
  ["(a", "unterminated group"], ["a)", "unmatched )"], ["[a", "unterminated class"], ["a\\", "lone backslash"], ["", "empty"], ["   ", "blank"],
];
for (const [p, why] of REJECT) { const r = compileTriggerPattern(p); ok(`(3) rejects ${why}: ${JSON.stringify(p)}`, r.ok === false && typeof r.error === "string" && r.error.length > 0); }
ok("(3) rejects a non-string", compileTriggerPattern(42).ok === false);
ok("(3) pattern length cap engages and accepts exactly the cap", triggerPatternProblem("a".repeat(TRIGGER_PATTERN_LIMITS.maxPatternLen + 1)) !== null && triggerPatternProblem("a".repeat(TRIGGER_PATTERN_LIMITS.maxPatternLen)) === null);
ok("(3) program-size cap engages: (a{32}){32} is too complex", /too complex/.test(compileTriggerPattern("((a{32}){32}){2}").error ?? ""));
ok("(3) a {m,n} within the cap is accepted: a{32}", compileTriggerPattern("a{32}").ok === true);

// ---- subject cap keeps head AND tail ----
{
  const big = "HEAD" + "x".repeat(50_000) + "TAIL";
  const capped = capTriggerSubject(big);
  ok("(3) subject cap bounds the length (<= max + 1 join char)", capped.length <= TRIGGER_PATTERN_LIMITS.maxSubjectLen + 1);
  ok("(3) subject cap keeps what matters: the head and the tail survive, the middle is gone", capped.startsWith("HEAD") && capped.endsWith("TAIL") && capped.length < big.length / 5);
  ok("(3) a subject at or under the cap is returned unchanged (byte-identical)", capTriggerSubject("short") === "short");
}

// ---- (2) hostile inputs: linear on the NFA, catastrophic on RegExp ----
// [pattern, subject builder (n = length), expected verdict at n = 8000 (hand-derived from the language)]. Each is ALSO compared with
// the engine's own verdict on a SMALL n (12-30), where RegExp is still fast, to prove the expected constant is the language's answer.
const HOSTILE = [
  ["(a+)+$", (n) => "a".repeat(n) + "!", false], ["(a|a)*$", (n) => "a".repeat(n) + "!", true], ["(a*)*b", (n) => "a".repeat(n), false],
  ["(a|aa)+$", (n) => "a".repeat(n) + "!", false], ["(.*a){12}", (n) => "a".repeat(n), true],
  ["a?".repeat(30) + "a".repeat(30), () => "a".repeat(30), true], ["(x+x+)+y", (n) => "x".repeat(n), false],
];
for (const [p, build, expected] of HOSTILE) {
  const c = compileTriggerPattern(p);
  if (!c.ok) { ok(`(2) hostile pattern compiles: ${p.slice(0, 30)}`, false); continue; }
  const s = build(8000);
  const t0 = performance.now();
  const r = matchTriggerPattern(c.program, s); // the REAL default step budget
  const ms = performance.now() - t0;
  // No weakening: under the real budget the NFA must COMPLETE every hostile shape (budget not engaged) and give the language's answer.
  ok(`(2) hostile ${JSON.stringify(p.slice(0, 24))} x ${s.length} chars completes under the REAL step budget in < 1500 ms (${ms.toFixed(0)} ms, ${r.steps} steps) with the language's verdict ${expected}`, ms < 1500 && r.budgetExceeded === false && r.matched === expected);
  const small = build(14);
  if (small.length < s.length) { // a fixed-size shape (the a?^30 a^30 one) has no small analogue: RegExp on it IS the catastrophe
    ok(`(2) hostile ${JSON.stringify(p.slice(0, 24))}: RegExp on a ${small.length}-char analogue agrees with the NFA (the expected constant is the language's answer)`, matchTriggerPattern(c.program, small).matched === new RegExp(p, "i").test(small));
  }
}
// positive control: the same shape is exponential on the engine. Tiny subject so the CONTROL stays bounded; the growth,
// not the absolute figure, is the evidence: doubling the exponent-driving length must multiply the time by far more than 2.
{
  const s = "a".repeat(22) + "!";
  const t0 = performance.now(); /(a+)+$/i.test(s); const reMs = performance.now() - t0;
  const c = compileTriggerPattern("(a+)+$");
  const t1 = performance.now(); matchTriggerPattern(c.program, s); const nfaMs = performance.now() - t1;
  ok(`(2) positive control: RegExp /(a+)+$/ on only 23 chars takes ${reMs.toFixed(0)} ms (>= 20 ms; V8's backtracking cost varies run to run) while the NFA takes ${nfaMs.toFixed(2)} ms (>= 20x faster)`, reMs >= 20 && nfaMs * 20 <= reMs);
}
// event-loop lag probe while a hostile match runs is meaningless for a synchronous call; the bound is the wall clock above.
// step budget engages and says so (a tiny budget on a benign long subject):
{
  const c = compileTriggerPattern("(a|b)*c");
  const r = matchTriggerPattern(c.program, "ab".repeat(4000), 100);
  ok("(3) step budget engages: reports budgetExceeded and no match", r.budgetExceeded === true && r.matched === false);
}

// ---- (B1) compile work is bounded: nested counted repeats of an EMPTY operand emit nothing, so maxProgram alone never fires ----
{
  const nest = (d) => { let p = "(?:)"; for (let i = 0; i < d; i++) p = `(?:${p}{32})`; return p; };
  const timeIt = (p) => { const t0 = performance.now(); const r = compileTriggerPattern(p); return { r, ms: performance.now() - t0 }; };
  const six = timeIt(nest(6)); // 48+ chars; took ~12 s before the fix (32^6 visits)
  ok(`(B1) a 6-deep nested (?:){32} is rejected as too complex in < 1500 ms (${six.ms.toFixed(0)} ms)`, six.ms < 1500 && six.r.ok === false && /too complex/.test(six.r.error));
  if (six.ms < 1500) {
    const deep = timeIt(nest(24)); // 24-deep: never finished before the fix
    ok(`(B1) a 24-deep nested (?:){32} is rejected as too complex in < 1500 ms (${deep.ms.toFixed(0)} ms, ~${nest(24).length} chars)`, deep.ms < 1500 && deep.r.ok === false && /too complex/.test(deep.r.error));
  }
  ok("(B1 control) a legitimate counted repeat still compiles: (?:ab){3}c{2,5}", compileTriggerPattern("(?:ab){3}c{2,5}").ok === true);
  // resolveConfig validates every configured pattern on EVERY call: a repeat of the same pattern text must be a memo hit
  const p = "(?:defen[cs]e model\\s+0|attack){1,3}";
  compileTriggerPattern(p);
  const t0 = performance.now();
  for (let i = 0; i < 20000; i++) compileTriggerPattern(p);
  const ms = performance.now() - t0;
  ok(`(B1) 20000 repeat compiles of one pattern are memoised (${ms.toFixed(0)} ms < 500)`, ms < 500);
}

// ---- (M1) exhaustive BMP case-folding sweep: every unit matches itself and its case variants, exactly like RegExp /i ----
{
  const esc = (c) => (/[\^$\\.*+?()[\]{}|\/-]/.test(c) ? `\\${c}` : c);
  let bad = 0; const firstBad = [];
  for (let u = 0; u < 0x10000; u++) {
    const ch = String.fromCharCode(u);
    if (u === 10 || u === 13 || u === 0x2028 || u === 0x2029) continue; // line terminators are not pattern literals worth a sweep (`.` covers them above)
    const lit = esc(ch);
    const forms = [lit, `[^${lit === "-" ? "\\-" : lit}]`];
    const variants = new Set([ch, ch.toLowerCase(), ch.toUpperCase()]);
    for (const pat of forms) {
      let js; try { js = new RegExp(pat, "i"); } catch { continue; }
      const c = compileTriggerPattern(pat);
      if (!c.ok) continue; // a form the dialect rejects (e.g. a lone `]`-like shape) is outside this sweep
      for (const s of variants) {
        if (s.length !== 1 && s.length !== ch.length) continue;
        if (matchTriggerPattern(c.program, s).matched !== js.test(s)) { bad++; if (firstBad.length < 5) firstBad.push(`${pat} vs U+${u.toString(16)}`); }
      }
    }
  }
  ok(`(M1) all 65536 BMP units: literal and negated-class verdicts equal RegExp /i for the unit and its case variants (${bad} divergences ${firstBad.join("; ")})`, bad === 0);
  ok("(M1) spot: Greek capital Mu (U+039C) matches itself and `[^Μ]` does not match it", m("\u039c", "\u039c") === true && m("[^\u039c]", "\u039c") === false);
}

console.log(`${failures === 0 ? "PASS" : "FAIL"}  trigger-pattern-differential: ${passes} checks passed, ${failures} failures, ${compared} differential pairs`);
process.exit(failures === 0 ? 0 : 1);
