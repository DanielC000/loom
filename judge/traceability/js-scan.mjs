// A small JavaScript scanner for the scenario-step classifier: tokens (comments dropped, templates kept whole), top-level units, imports.
// It reads the judge's own plain ESM, not arbitrary JavaScript; anything it cannot close or resolve throws.

const KEYWORD_BEFORE_REGEX = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await"]);
const PUNCT_BEFORE_REGEX = new Set(["(", ",", "=", ":", "[", "!", "&", "|", "?", "{", "}", ";", "+", "-", "*", "%", "<", ">", "~", "^", "=>"]);
const ID_START = /[A-Za-z_$]/;
const ID_PART = /[A-Za-z0-9_$]/;

/** Tokens of `src`: id, str, tpl (parts + exprs), num, regex, punct. A token spliced from inside a template expression has `nested: true`. */
export function tokenize(src) {
  const out = [];
  scan(src, 0, src.length, out, false);
  return out;
}

function scan(src, from, to, out, nested) {
  let i = from;
  let last = null;
  const push = (tok) => { last = tok; out.push(nested ? { ...tok, nested: true } : tok); };
  const regexAllowed = () => {
    if (!last) return true;
    if (last.t === "punct") return PUNCT_BEFORE_REGEX.has(last.v);
    if (last.t === "id") return KEYWORD_BEFORE_REGEX.has(last.v);
    return false;
  };
  while (i < to) {
    const ch = src[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "/" && src[i + 1] === "/") { while (i < to && src[i] !== "\n") i++; continue; }
    if (ch === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      if (end < 0 || end >= to) throw new Error("unterminated block comment");
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let text = "";
      while (j < to && src[j] !== ch) {
        if (src[j] === "\\") { text += src[j + 1]; j += 2; continue; }
        if (src[j] === "\n") throw new Error(`unterminated string near: ${src.slice(i, i + 40)}`);
        text += src[j++];
      }
      if (j >= to) throw new Error(`unterminated string near: ${src.slice(i, i + 40)}`);
      push({ t: "str", v: text });
      i = j + 1;
      continue;
    }
    if (ch === "`") {
      const parts = [""];
      const exprs = [];
      let j = i + 1;
      while (j < to && src[j] !== "`") {
        if (src[j] === "\\") { parts[parts.length - 1] += src[j + 1]; j += 2; continue; }
        if (src[j] === "$" && src[j + 1] === "{") {
          const end = closeBrace(src, j + 1, to);
          exprs.push(src.slice(j + 2, end));
          parts.push("");
          j = end + 1;
          continue;
        }
        parts[parts.length - 1] += src[j++];
      }
      if (j >= to) throw new Error(`unterminated template near: ${src.slice(i, i + 40)}`);
      push({ t: "tpl", parts, exprs });
      for (const e of exprs) scan(e, 0, e.length, out, true);
      i = j + 1;
      continue;
    }
    if (ch === "/" && regexAllowed()) {
      let j = i + 1;
      let inClass = false;
      while (j < to && (inClass || src[j] !== "/")) {
        if (src[j] === "\\") { j += 2; continue; }
        if (src[j] === "[") inClass = true;
        else if (src[j] === "]") inClass = false;
        else if (src[j] === "\n") throw new Error(`unterminated regex near: ${src.slice(i, i + 40)}`);
        j++;
      }
      if (j >= to) throw new Error(`unterminated regex near: ${src.slice(i, i + 40)}`);
      j++;
      while (j < to && ID_PART.test(src[j])) j++;
      push({ t: "regex", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (ID_START.test(ch)) {
      let j = i + 1;
      while (j < to && ID_PART.test(src[j])) j++;
      push({ t: "id", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < to && /[0-9A-Za-z_.]/.test(src[j])) j++;
      push({ t: "num", v: src.slice(i, j) });
      i = j;
      continue;
    }
    if (ch === "=" && src[i + 1] === ">") { push({ t: "punct", v: "=>" }); i += 2; continue; }
    if (ch === "." && src[i + 1] === "." && src[i + 2] === ".") { push({ t: "punct", v: "..." }); i += 3; continue; }
    if (ch === "?" && src[i + 1] === ".") { push({ t: "punct", v: "." }); i += 2; continue; }
    push({ t: "punct", v: ch });
    i++;
  }
}

/** Index of the `}` that closes the `{` at `open`, skipping strings, templates and comments inside. */
function closeBrace(src, open, to) {
  let depth = 0;
  let i = open;
  while (i < to) {
    const ch = src[i];
    if (ch === "{") depth++;
    else if (ch === "}") { depth--; if (depth === 0) return i; }
    else if (ch === '"' || ch === "'") {
      i++;
      while (i < to && src[i] !== ch) i += src[i] === "\\" ? 2 : 1;
    } else if (ch === "`") {
      i++;
      while (i < to && src[i] !== "`") {
        if (src[i] === "\\") i += 2;
        else if (src[i] === "$" && src[i + 1] === "{") { i = closeBrace(src, i + 1, to) + 1; }
        else i++;
      }
    } else if (ch === "/" && src[i + 1] === "/") { while (i < to && src[i] !== "\n") i++; }
    else if (ch === "/" && src[i + 1] === "*") { i = src.indexOf("*/", i + 2) + 1; }
    i++;
  }
  throw new Error("unbalanced template expression");
}

const OPEN = new Set(["(", "[", "{"]);
const CLOSE = new Set([")", "]", "}"]);
const DECL_KEYWORDS = new Set(["function", "async", "const", "let", "var", "class", "export", "import"]);

/**
 * The module's top-level declarations as units: `{ name, tokens }`, keyed by name. A class also yields one unit per method, named `Class.method`; the class unit itself keeps only what is not a method body (its constructor and fields), so naming the class reaches no method.
 * `imports` maps a local name to `{ from, name }` (`name` is "default" or "*" for those forms); `exports` maps a name exported by an `export { ... }` list to `{ local, from }`.
 */
export function parseModule(src) {
  const all = tokenize(src);
  const top = all.map((t, idx) => ({ ...t, idx })).filter((t) => !t.nested);
  const sliceOf = (fromTop, toTop) => all.slice(top[fromTop].idx, toTop < top.length ? top[toTop].idx : all.length);
  const units = new Map();
  const imports = new Map();
  const exports = new Map();
  let i = 0;
  while (i < top.length) {
    const start = i;
    const end = statementEnd(top, i);
    i = end;
    const stmt = top.slice(start, end);
    if (stmt[0]?.v === "import") { readImport(stmt, imports); continue; }
    if (stmt[0]?.v === "export" && stmt[1]?.v === "{") { readExportList(stmt, exports); continue; }
    const decl = declaration(stmt);
    if (!decl) continue;
    const methods = decl.kind === "class" ? classMethods(stmt) : [];
    const bodies = methods.filter((m) => m.name !== "constructor");
    const from = top[start].idx;
    const own = sliceOf(start, end).filter((_, k) => !bodies.some((m) => from + k >= m.from && from + k < m.to));
    units.set(decl.name, { name: decl.name, tokens: own });
    for (const m of methods) units.set(`${decl.name}.${m.name}`, { name: `${decl.name}.${m.name}`, tokens: all.slice(m.from, m.to) });
  }
  return { units, imports, exports, tokens: all };
}

/** `export { a, b as c }` and `export { a } from "./m.mjs"`: each exported name maps to `{ local, from }` (`from` is null when the list names a binding of this module). */
function readExportList(stmt, exports) {
  const close = stmt.findIndex((t) => t.v === "}");
  const fromAt = stmt.findIndex((t, k) => k > close && t.t === "id" && t.v === "from");
  const from = fromAt >= 0 ? stmt[fromAt + 1]?.v : null;
  const names = stmt.slice(2, close).filter((t) => t.t === "id");
  for (let k = 0; k < names.length; k++) {
    const as = names[k + 1]?.v === "as";
    exports.set(as ? names[k + 2].v : names[k].v, { local: names[k].v, from });
    if (as) k += 2;
  }
}

function statementEnd(toks, from) {
  let depth = 0;
  let i = from;
  while (i < toks.length) {
    const t = toks[i];
    if (t.t === "punct") {
      if (OPEN.has(t.v)) depth++;
      else if (CLOSE.has(t.v)) {
        depth--;
        if (depth === 0 && t.v === "}" && boundaryAfter(toks, i + 1)) return i + 1;
      } else if (t.v === ";" && depth === 0) return i + 1;
    }
    i++;
  }
  return toks.length;
}

function boundaryAfter(toks, i) {
  const n = toks[i];
  if (!n) return true;
  if (n.t === "punct" && n.v === ";") return false;
  return n.t === "id" && DECL_KEYWORDS.has(n.v);
}

function declaration(stmt) {
  let k = 0;
  if (stmt[k]?.v === "export") k++;
  if (stmt[k]?.v === "default") return { name: "default", kind: "default" };
  if (stmt[k]?.v === "async" && stmt[k + 1]?.v === "function") k++;
  const kw = stmt[k]?.v;
  if (kw === "function") return { name: stmt[k + 1]?.v === "*" ? stmt[k + 2].v : stmt[k + 1].v, kind: "function" };
  if (kw === "class") return { name: stmt[k + 1].v, kind: "class" };
  if (kw === "const" || kw === "let" || kw === "var") {
    if (stmt[k + 1]?.t === "id") return { name: stmt[k + 1].v, kind: "binding" };
    return null;
  }
  return null;
}

function readImport(stmt, imports) {
  const fromAt = stmt.findIndex((t) => t.t === "id" && t.v === "from");
  const from = stmt[fromAt + 1]?.v;
  const head = stmt.slice(1, fromAt);
  for (let k = 0; k < head.length; k++) {
    const t = head[k];
    if (t.t !== "id") continue;
    if (head[k - 1]?.v === "as") continue;
    if (head[k + 1]?.v === "as") { imports.set(head[k + 2].v, { from, name: t.v }); k += 2; continue; }
    if (t.v === "as") continue;
    const braced = head.slice(0, k).some((x) => x.v === "{") && !head.slice(0, k).some((x) => x.v === "}");
    imports.set(t.v, { from, name: braced ? t.v : "default" });
  }
  const star = head.findIndex((t) => t.v === "*");
  if (star >= 0) imports.set(head[star + 2].v, { from, name: "*" });
}

function classMethods(stmt) {
  const open = stmt.findIndex((t) => t.v === "{");
  const methods = [];
  let depth = 0;
  let i = open;
  let memberStart = -1;
  while (i < stmt.length) {
    const t = stmt[i];
    if (t.t === "punct" && OPEN.has(t.v)) {
      depth++;
    } else if (t.t === "punct" && CLOSE.has(t.v)) {
      depth--;
      if (depth === 1 && t.v === "}" && memberStart >= 0) {
        const mt = stmt.slice(memberStart, i + 1);
        const nameTok = mt.find((x, k) => x.t === "id" && mt[k + 1]?.v === "(" && !["async", "static", "get", "set"].includes(x.v));
        const next = stmt[i + 1];
        if (nameTok) methods.push({ name: nameTok.v, from: mt[0].idx, to: next ? next.idx : mt[mt.length - 1].idx + 1 });
        memberStart = -1;
      }
    } else if (depth === 1 && memberStart < 0 && !(t.t === "punct" && t.v === ";")) {
      memberStart = i;
    }
    i++;
  }
  return methods;
}

/** Identifier tokens that name a binding (not a property after `.`, not an object key before `:`). */
export function referencedNames(tokens) {
  const names = new Set();
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.t !== "id") continue;
    if (tokens[k - 1]?.v === ".") continue;
    names.add(t.v);
  }
  return names;
}

/** `{ recv, name }` for every `recv.name` chain whose first link is a plain identifier, e.g. `c.session`, `this.api`, `mgr.orch`. */
export function memberRefs(tokens) {
  const refs = [];
  for (let k = 0; k + 2 < tokens.length; k++) {
    if (tokens[k].t === "id" && tokens[k + 1].v === "." && tokens[k + 2].t === "id" && tokens[k - 1]?.v !== ".") refs.push({ recv: tokens[k].v, name: tokens[k + 2].v, at: k });
  }
  return refs;
}
