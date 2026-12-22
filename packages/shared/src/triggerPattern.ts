/**
 * The restricted, linear-time pattern dialect behind `orchestration.triggerChecklists[].pattern`.
 *
 * WHY NOT `RegExp`: a pattern is human-authored but is matched against AGENT text (a worker's report), and a
 * catastrophic-backtracking pattern run synchronously on the daemon's event loop freezes the whole daemon. There is no
 * linear engine in the dependency set, so this module parses a small dialect and runs it as a Thompson/Pike NFA
 * simulation: O(subject length × program size), no backtracking, plus a hard step budget. It never calls `RegExp`.
 *
 * SEMANTICS = `new RegExp(pattern, "i").test(subject)` (no `u`/`m`/`s` flag), proven by the differential corpus in
 * `packages/daemon/test/trigger-pattern-differential.mjs`: matching is over UTF-16 code units; `i` uses the engine's own
 * non-unicode Canonicalize (`toUpperCase`, single-unit result, never mapping a non-ASCII unit into ASCII); `\w \d \s \b`
 * are the ASCII / JS-whitespace definitions; `.` is anything but a line terminator (\n \r U+2028 U+2029); the search is
 * unanchored; `^`/`$` anchor the whole subject only.
 *
 * ACCEPTED: literals, `.`, `[...]` / `[^...]` with ranges and `\d\D\w\W\s\S`, groups `( )` and `(?: )`, alternation `|`,
 * quantifiers `* + ? {m} {m,} {m,n}` (n <= 32) on an atom or group, anchors `^ $`, `\b \B`, escaped syntax characters,
 * `\t \n \r \f \v`.
 * REJECTED (with a message naming it): backreferences (`\1`, `\k`), lookahead/lookbehind and every other `(?` form except
 * `(?:`, named groups, lazy quantifiers (`*?` `+?` `??` `{m,n}?`), a quantifier on an assertion or on a quantifier, unicode /
 * hex / property escapes (`\u \x \p \P \c`), any other letter or digit escape, a bare `{` `}` `]`, empty classes (`[]`
 * `[^]`), a class range with a class-escape endpoint or out of order, `\b`/`\B` inside a class, and flags (there is no
 * `/.../flags` syntax — matching is always case-insensitive). Over-long patterns and programs are rejected too.
 *
 * @decision bf484ea2 — never run a configured pattern through `RegExp`; extend the differential corpus before widening the dialect.
 */

export const TRIGGER_PATTERN_LIMITS = {
  /** Max pattern length (UTF-16 units). */
  maxPatternLen: 200,
  /** Max subject length matched; a longer subject is reduced to its head + tail halves by {@link capTriggerSubject}. */
  maxSubjectLen: 8000,
  /** Max compiled program size (instructions) — bounds `{m,n}` expansion of a group. */
  maxProgram: 512,
  /** Max `m`/`n` in `{m,n}`. */
  maxRepeat: 32,
  /** Hard cap on NFA instruction visits per match; exceeding it ends the match as "no match, budgetExceeded". */
  stepBudget: 1_000_000,
  /** Aggregate NFA step budget across ALL triggers matched against ONE report (a skipped trigger is recorded, never silent).
   *  Sized from measurement: cost ≈ subject length × live states, so a benign 10-word alternation on an 8000-char report is ~240k
   *  steps (≈30/char) and the unbounded worst case ~6M (~255 ms); 1M ≈ 125 steps/char, 4M ≈ 150-250 ms worst case per report. */
  reportStepBudget: 4_000_000,
  /** Hard cap on compile WORK (AST nodes visited while emitting, counting repeats' re-emission). Bounds a nested counted repeat
   *  of empty operands (`(?:(?:){32}){32}…`), which emits no instructions and so never reaches `maxProgram`. */
  maxCompileVisits: 4096,
} as const;

type SetItem = readonly [number, number] | "d" | "D" | "w" | "W" | "s" | "S";
interface CharSet { readonly neg: boolean; readonly items: readonly SetItem[] }
type Node =
  | { t: "empty" }
  | { t: "set"; set: CharSet | "dot" }
  | { t: "cat"; parts: Node[] }
  | { t: "alt"; parts: Node[] }
  | { t: "rep"; node: Node; min: number; max: number } // max -1 = unbounded
  | { t: "assert"; kind: "bol" | "eol" | "wb" | "nwb" };

class PatternError extends Error {}

const isDigit = (u: number) => u >= 48 && u <= 57;
const isWord = (u: number) => isDigit(u) || (u >= 65 && u <= 90) || (u >= 97 && u <= 122) || u === 95;
const WS = new Set([9, 10, 11, 12, 13, 32, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]);
const isSpace = (u: number) => WS.has(u) || (u >= 0x2000 && u <= 0x200a);
const isLineTerminator = (u: number) => u === 10 || u === 13 || u === 0x2028 || u === 0x2029;

function itemMatches(it: SetItem, u: number): boolean {
  if (typeof it !== "string") return u >= it[0] && u <= it[1];
  switch (it) {
    case "d": return isDigit(u);
    case "D": return !isDigit(u);
    case "w": return isWord(u);
    case "W": return !isWord(u);
    case "s": return isSpace(u);
    default: return !isSpace(u);
  }
}

/** The engine's own non-unicode `Canonicalize` (ECMA-262 22.2.2.7.3, `i` without `u`). */
function canonicalize(u: number): number {
  const up = String.fromCharCode(u).toUpperCase();
  if (up.length !== 1) return u;
  const c = up.charCodeAt(0);
  return u >= 128 && c < 128 ? u : c;
}

let canonGroups: Map<number, number[]> | null = null;
/** Every code unit sharing `u`'s canonical form (including `u`). Built once, lazily (65536 cheap calls). */
function canonGroup(u: number): readonly number[] {
  if (canonGroups === null) {
    canonGroups = new Map();
    for (let c = 0; c < 0x10000; c++) {
      // Every unit joins the group of its OWN canonical form, whatever order the loop meets them in (a unit that canonicalises to a
      // LATER unit k must not stop k from joining its own group — that dropped ~170 uppercase units from matching themselves).
      const k = canonicalize(c);
      const g = canonGroups.get(k);
      if (g) g.push(c); else canonGroups.set(k, [c]);
    }
  }
  return canonGroups.get(canonicalize(u)) ?? [u];
}

function setMatches(set: CharSet, u: number): boolean {
  let found = false;
  outer: for (const c of canonGroup(u)) {
    for (const it of set.items) if (itemMatches(it, c)) { found = true; break outer; }
  }
  return found !== set.neg;
}

// ---------------------------------------------------------------------------------------------- parser

const SYNTAX = "^$\\.*+?()[]{}|";
const IDENTITY_ESCAPES = "^$\\.*+?()[]{}|/-";

class Parser {
  private i = 0;
  constructor(private readonly p: string) {}

  parse(): Node {
    const n = this.alt();
    if (this.i < this.p.length) throw new PatternError(this.p[this.i] === ")" ? "unmatched `)`" : `unexpected \`${this.p[this.i]}\` at ${this.i}`);
    return n;
  }

  private alt(): Node {
    const parts: Node[] = [this.cat()];
    while (this.p[this.i] === "|") { this.i++; parts.push(this.cat()); }
    return parts.length === 1 ? parts[0]! : { t: "alt", parts };
  }

  private cat(): Node {
    const parts: Node[] = [];
    while (this.i < this.p.length && this.p[this.i] !== "|" && this.p[this.i] !== ")") parts.push(this.term());
    return parts.length === 0 ? { t: "empty" } : parts.length === 1 ? parts[0]! : { t: "cat", parts };
  }

  private term(): Node {
    const c = this.p[this.i]!;
    if (c === "^") { this.i++; this.noQuantifier("an assertion"); return { t: "assert", kind: "bol" }; }
    if (c === "$") { this.i++; this.noQuantifier("an assertion"); return { t: "assert", kind: "eol" }; }
    if (c === "\\" && (this.p[this.i + 1] === "b" || this.p[this.i + 1] === "B")) {
      const kind = this.p[this.i + 1] === "b" ? "wb" : "nwb";
      this.i += 2; this.noQuantifier("an assertion");
      return { t: "assert", kind };
    }
    const atom = this.atom();
    return this.quantify(atom);
  }

  private noQuantifier(what: string): void {
    const c = this.p[this.i];
    if (c === "*" || c === "+" || c === "?" || (c === "{" && this.tryBraces() !== null)) throw new PatternError(`a quantifier cannot follow ${what}`);
  }

  private atom(): Node {
    const c = this.p[this.i]!;
    switch (c) {
      case ".": this.i++; return { t: "set", set: "dot" };
      case "(": return this.group();
      case "[": return this.klass();
      case "\\": return this.escapeAtom();
      case "*": case "+": case "?": throw new PatternError(`nothing to repeat before \`${c}\``);
      case "{": throw new PatternError("a bare `{` must be escaped (`\\{`) or form a valid {m}, {m,} or {m,n} quantifier after an atom");
      case "}": case "]": throw new PatternError(`a bare \`${c}\` must be escaped (\`\\${c}\`)`);
      default:
        this.i++;
        return { t: "set", set: { neg: false, items: [[c.charCodeAt(0), c.charCodeAt(0)]] } };
    }
  }

  private group(): Node {
    this.i++; // (
    if (this.p[this.i] === "?") {
      if (this.p[this.i + 1] === ":") this.i += 2;
      else {
        const f = this.p.slice(this.i, this.i + 3);
        throw new PatternError(/^\?<[^=!]/.test(f) ? "named groups are not supported" : "lookahead, lookbehind and other `(?` groups are not supported (only `(?:`)");
      }
    }
    const n = this.alt();
    if (this.p[this.i] !== ")") throw new PatternError("unterminated group");
    this.i++;
    return n;
  }

  private escapeChar(inClass: boolean): number | SetItem {
    const e = this.p[this.i + 1];
    if (e === undefined) throw new PatternError("a pattern cannot end with a lone `\\`");
    this.i += 2;
    if ("dDwWsS".includes(e)) return e as SetItem;
    if (e === "t") return 9;
    if (e === "n") return 10;
    if (e === "r") return 13;
    if (e === "f") return 12;
    if (e === "v") return 11;
    if (IDENTITY_ESCAPES.includes(e)) return e.charCodeAt(0);
    if (e === "b" || e === "B") throw new PatternError(inClass ? `\`\\${e}\` inside a class is not supported` : `\`\\${e}\` is not supported here`);
    if (/[0-9]/.test(e)) throw new PatternError("backreferences and numeric escapes are not supported");
    if (e === "k") throw new PatternError("named backreferences are not supported");
    if (e === "u" || e === "x" || e === "p" || e === "P" || e === "c") throw new PatternError(`the \`\\${e}\` escape is not supported (write the character itself)`);
    throw new PatternError(`the escape \`\\${e}\` is not supported`);
  }

  private escapeAtom(): Node {
    const r = this.escapeChar(false);
    if (typeof r === "number") return { t: "set", set: { neg: false, items: [[r, r]] } };
    return { t: "set", set: { neg: false, items: [r] } };
  }

  private klass(): Node {
    this.i++; // [
    let neg = false;
    if (this.p[this.i] === "^") { neg = true; this.i++; }
    const items: SetItem[] = [];
    const readOne = (): number | SetItem => {
      const ch = this.p[this.i];
      if (ch === undefined) throw new PatternError("unterminated class");
      if (ch === "\\") return this.escapeChar(true);
      this.i++;
      return ch.charCodeAt(0);
    };
    for (;;) {
      const ch = this.p[this.i];
      if (ch === undefined) throw new PatternError("unterminated class");
      if (ch === "]") break;
      const lo = readOne();
      if (this.p[this.i] === "-" && this.p[this.i + 1] !== undefined && this.p[this.i + 1] !== "]") {
        this.i++; // -
        const hi = readOne();
        if (typeof lo !== "number" || typeof hi !== "number") throw new PatternError("a class range cannot have a class escape (\\d \\w \\s ...) as an endpoint");
        if (lo > hi) throw new PatternError("a class range is out of order");
        items.push([lo, hi]);
      } else items.push(typeof lo === "number" ? [lo, lo] : lo);
    }
    this.i++; // ]
    if (items.length === 0) throw new PatternError("an empty class (`[]` / `[^]`) is not supported");
    return { t: "set", set: { neg, items } };
  }

  /** `{m}` / `{m,}` / `{m,n}` at the cursor → bounds and its length, else null (the `{` is then a bare brace). */
  private tryBraces(): { min: number; max: number; len: number } | null {
    const m = /^\{(\d{1,4})(,(\d{0,4}))?\}/.exec(this.p.slice(this.i, this.i + 14));
    if (!m) return null;
    const min = Number(m[1]);
    const max = m[2] === undefined ? min : m[3] === "" ? -1 : Number(m[3]);
    return { min, max, len: m[0].length };
  }

  private quantify(atom: Node): Node {
    const c = this.p[this.i];
    let min: number; let max: number;
    if (c === "*") { min = 0; max = -1; this.i++; }
    else if (c === "+") { min = 1; max = -1; this.i++; }
    else if (c === "?") { min = 0; max = 1; this.i++; }
    else if (c === "{") {
      const b = this.tryBraces();
      if (!b) throw new PatternError("a bare `{` must be escaped (`\\{`) or form a valid {m}, {m,} or {m,n} quantifier");
      if (b.min > TRIGGER_PATTERN_LIMITS.maxRepeat || b.max > TRIGGER_PATTERN_LIMITS.maxRepeat) throw new PatternError(`a {m,n} bound is limited to ${TRIGGER_PATTERN_LIMITS.maxRepeat}`);
      if (b.max !== -1 && b.max < b.min) throw new PatternError("a {m,n} quantifier is out of order");
      min = b.min; max = b.max; this.i += b.len;
    } else return atom;
    const nx = this.p[this.i];
    if (nx === "?") throw new PatternError("lazy quantifiers (`*?` `+?` `??` `{m,n}?`) are not supported");
    if (nx === "*" || nx === "+" || (nx === "{" && this.tryBraces() !== null)) throw new PatternError("a quantifier cannot follow a quantifier");
    return { t: "rep", node: atom, min, max };
  }
}

// ---------------------------------------------------------------------------------------------- compiler

// A plain const object, never a `const enum`: the deploy emit-compare soundness guard forbids `const enum` under packages/shared/src.
const Op = { Char: 0, Dot: 1, Split: 2, Jmp: 3, Assert: 4, Match: 5 } as const;
const AK = { bol: 0, eol: 1, wb: 2, nwb: 3 } as const;

export interface TriggerProgram {
  readonly ops: Int8Array;
  readonly a: Int32Array;
  readonly b: Int32Array;
  readonly sets: readonly CharSet[];
}

function compile(root: Node): TriggerProgram {
  const ops: number[] = []; const a: number[] = []; const b: number[] = []; const sets: CharSet[] = [];
  const emit = (op: number, x = 0, y = 0): number => {
    if (ops.length >= TRIGGER_PATTERN_LIMITS.maxProgram) throw new PatternError(`the pattern is too complex (compiled program over ${TRIGGER_PATTERN_LIMITS.maxProgram} steps)`);
    ops.push(op); a.push(x); b.push(y);
    return ops.length - 1;
  };
  let visits = 0;
  const gen = (n: Node): void => {
    // Bound the compile WORK itself: an empty operand under nested counted repeats emits nothing (so `maxProgram` never fires) yet
    // is re-visited min× per level — 32^depth. Every visit counts, empty or not.
    if (++visits > TRIGGER_PATTERN_LIMITS.maxCompileVisits) throw new PatternError(`the pattern is too complex (nested repeats expand past ${TRIGGER_PATTERN_LIMITS.maxCompileVisits} compile steps)`);
    switch (n.t) {
      case "empty": return;
      case "set":
        if (n.set === "dot") emit(Op.Dot);
        else { sets.push(n.set); emit(Op.Char, sets.length - 1); }
        return;
      case "assert": emit(Op.Assert, AK[n.kind]); return;
      case "cat": for (const p of n.parts) gen(p); return;
      case "alt": {
        const jmps: number[] = [];
        for (let k = 0; k < n.parts.length; k++) {
          if (k < n.parts.length - 1) {
            const split = emit(Op.Split);
            a[split] = ops.length;
            gen(n.parts[k]!);
            jmps.push(emit(Op.Jmp));
            b[split] = ops.length;
          } else gen(n.parts[k]!);
        }
        for (const j of jmps) a[j] = ops.length;
        return;
      }
      case "rep": {
        for (let k = 0; k < n.min; k++) gen(n.node);
        if (n.max === -1) {
          const split = emit(Op.Split);
          a[split] = ops.length;
          gen(n.node);
          emit(Op.Jmp, split);
          b[split] = ops.length;
        } else {
          const splits: number[] = [];
          for (let k = n.min; k < n.max; k++) {
            const split = emit(Op.Split);
            a[split] = ops.length;
            splits.push(split);
            gen(n.node);
          }
          for (const s of splits) b[s] = ops.length;
        }
        return;
      }
    }
  };
  gen(root);
  emit(Op.Match);
  return { ops: Int8Array.from(ops), a: Int32Array.from(a), b: Int32Array.from(b), sets };
}

export type TriggerPatternCompile = { ok: true; program: TriggerProgram } | { ok: false; error: string };

const compileMemo = new Map<string, TriggerPatternCompile>();
const COMPILE_MEMO_MAX = 256;

/** Parse + compile `pattern` in the restricted dialect. Never throws. MEMOISED by pattern text: `resolveConfig` validates every
 *  configured pattern on every call (137+ call sites), so a repeat must be a map hit, not a parse. */
export function compileTriggerPattern(pattern: unknown): TriggerPatternCompile {
  if (typeof pattern !== "string") return { ok: false, error: "pattern must be a string" };
  if (pattern.trim() === "") return { ok: false, error: "pattern must not be blank" };
  if (pattern.length > TRIGGER_PATTERN_LIMITS.maxPatternLen) return { ok: false, error: `pattern is longer than ${TRIGGER_PATTERN_LIMITS.maxPatternLen} characters` };
  const hit = compileMemo.get(pattern);
  if (hit) return hit;
  let r: TriggerPatternCompile;
  try {
    r = { ok: true, program: compile(new Parser(pattern).parse()) };
  } catch (e) {
    r = { ok: false, error: e instanceof PatternError ? e.message : "pattern could not be compiled" };
  }
  if (compileMemo.size >= COMPILE_MEMO_MAX) compileMemo.delete(compileMemo.keys().next().value as string);
  compileMemo.set(pattern, r);
  return r;
}

/** The validator's one-liner: why `pattern` is not acceptable, or `null`. */
export function triggerPatternProblem(pattern: unknown): string | null {
  const r = compileTriggerPattern(pattern);
  return r.ok ? null : r.error;
}

/** Bound a subject to {@link TRIGGER_PATTERN_LIMITS.maxSubjectLen}: the head and tail halves, joined by a newline
 *  (a line break, so `^`/`$`-anchored patterns cannot be satisfied across the join by accident of adjacency). */
export function capTriggerSubject(subject: string): string {
  const max = TRIGGER_PATTERN_LIMITS.maxSubjectLen;
  if (subject.length <= max) return subject;
  const half = Math.floor(max / 2);
  return `${subject.slice(0, half)}\n${subject.slice(subject.length - half)}`;
}

/** `steps` = NFA instruction visits spent (the caller's aggregate-budget accounting). */
export interface TriggerMatchResult { matched: boolean; budgetExceeded: boolean; steps: number }

/** Unanchored search of `subject` (already capped by the caller or not — this does NOT cap) with a step budget. */
export function matchTriggerPattern(program: TriggerProgram, subject: string, stepBudget: number = TRIGGER_PATTERN_LIMITS.stepBudget): TriggerMatchResult {
  const { ops, a, b, sets } = program;
  const n = ops.length;
  const mark = new Int32Array(n).fill(-1);
  let stamp = 0;
  let steps = 0;
  let matched = false;
  const len = subject.length;
  const stack = new Int32Array(n * 2 + 4);

  const assertHolds = (kind: number, pos: number): boolean => {
    const prevW = pos > 0 && isWord(subject.charCodeAt(pos - 1));
    const nextW = pos < len && isWord(subject.charCodeAt(pos));
    switch (kind) {
      case AK.bol: return pos === 0;
      case AK.eol: return pos === len;
      case AK.wb: return prevW !== nextW;
      default: return prevW === nextW;
    }
  };

  /** Epsilon closure from `pc` at `pos`, adding consuming states to `list`. */
  const closure = (pc0: number, pos: number, list: number[]): void => {
    let sp = 0;
    stack[sp++] = pc0;
    while (sp > 0) {
      const pc = stack[--sp]!;
      if (mark[pc] === stamp) continue;
      mark[pc] = stamp;
      steps++;
      switch (ops[pc]) {
        case Op.Jmp: stack[sp++] = a[pc]!; break;
        case Op.Split: stack[sp++] = b[pc]!; stack[sp++] = a[pc]!; break;
        case Op.Assert: if (assertHolds(a[pc]!, pos)) stack[sp++] = pc + 1; break;
        case Op.Match: matched = true; return;
        default: list.push(pc);
      }
    }
  };

  let clist: number[] = [];
  stamp++;
  closure(0, 0, clist);
  for (let i = 0; ; i++) {
    if (matched) return { matched: true, budgetExceeded: false, steps };
    if (i >= len) return { matched: false, budgetExceeded: false, steps };
    if (steps > stepBudget) return { matched: false, budgetExceeded: true, steps };
    const u = subject.charCodeAt(i);
    const next: number[] = [];
    stamp++;
    for (const pc of clist) {
      steps++;
      const ok = ops[pc] === Op.Dot ? !isLineTerminator(u) : setMatches(sets[a[pc]!]!, u);
      if (ok) closure(pc + 1, i + 1, next);
    }
    closure(0, i + 1, next); // the unanchored search: a fresh thread starts at every position
    clist = next;
  }
}
