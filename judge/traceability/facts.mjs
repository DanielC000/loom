// What one scenario reaches: the code it can run (its own text plus every file-level and lib unit it names, transitively) and the routes, tools and fixtures in that code.
import fs from "node:fs";
import path from "node:path";
import { memberRefs, parseModule, referencedNames, tokenize } from "./js-scan.mjs";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const CTX_RECEIVERS = new Set(["c", "ctx"]);
const PATH_SHAPE = /^(?:(?:https?|wss?):\/\/[^/]*|\u0001)?(\/(?:api|internal|ws|mcp[a-z-]*|hooks|oauth)(?:\/[^\s"'`?#]*)?)/;
const CALL_METHODS = new Set(["call", "callSettled"]);
const HTTP_VERBS = new Set(["get", "post", "put", "patch", "del", "req"]);

export class Corpus {
  constructor() { this.modules = new Map(); }

  module(file) {
    if (!this.modules.has(file)) this.modules.set(file, parseModule(fs.readFileSync(file, "utf8")));
    return this.modules.get(file);
  }

  key(file, name) { return `${path.relative(REPO_ROOT, file).replaceAll("\\", "/")}#${name}`; }

  /** The unit a name used inside `file` stands for: a declaration of that file or an import of a relative module. */
  resolve(file, name) {
    const m = this.module(file);
    if (m.units.has(name)) return { file, name };
    const imp = m.imports.get(name);
    if (!imp || !imp.from.startsWith(".")) return null;
    const target = path.resolve(path.dirname(file), imp.from);
    if (imp.name === "*") return { file: target, name: "*" };
    const unit = this.exportedUnit(target, imp.name);
    if (!unit) throw new Error(`${path.relative(REPO_ROOT, file)} imports ${imp.name} from ${imp.from}, which declares no such unit`);
    return unit;
  }

  /** The unit `name` stands for as exported by `file`: its own declaration, or the one an `export { ... }` list re-exports from an import or another module. */
  exportedUnit(file, name) {
    const m = this.module(file);
    if (m.units.has(name)) return { file, name };
    const exp = m.exports.get(name);
    if (!exp) return null;
    if (exp.from) return this.exportedUnit(path.resolve(path.dirname(file), exp.from), exp.local);
    if (m.units.has(exp.local)) return { file, name: exp.local };
    const imp = m.imports.get(exp.local);
    return imp?.from.startsWith(".") && imp.name !== "*" ? this.exportedUnit(path.resolve(path.dirname(file), imp.from), imp.name) : null;
  }

  /**
   * Every unit reachable from `seed` (tokens living in `file`), keyed `<repo path>#<unit>`; the seed itself is not one.
   * Naming a class reaches its constructor only; a method (`Class.method`) is reached when a reached class has it and some reached code accesses `.method`.
   */
  reach(seed, file) {
    const reached = new Map();
    const queue = [{ tokens: seed, file, unit: "" }];
    const accessed = new Set();
    const classes = [];
    const add = (w) => {
      const k = this.key(w.file, w.name);
      if (reached.has(k) || w.name === "default") return;
      const units = this.module(w.file).units;
      reached.set(k, { tokens: units.get(w.name).tokens, file: w.file, name: w.name, key: k });
      queue.push({ tokens: units.get(w.name).tokens, file: w.file, unit: w.name });
      if ([...units.keys()].some((u) => u.startsWith(`${w.name}.`))) classes.push(w);
    };
    const reachMethods = () => {
      for (const cls of classes) for (const name of accessed) if (this.module(cls.file).units.has(`${cls.name}.${name}`)) add({ file: cls.file, name: `${cls.name}.${name}` });
    };
    while (queue.length) {
      const { tokens, file: f, unit } = queue.pop();
      tokens.forEach((t, k) => { if (t.t === "id" && tokens[k - 1]?.v === ".") accessed.add(t.v); });
      const want = [];
      for (const n of referencedNames(tokens)) {
        const r = this.resolve(f, n);
        if (r && r.name !== "*") want.push(r);
      }
      for (const { recv, name } of memberRefs(tokens)) {
        const ns = this.module(f).imports.get(recv);
        if (ns?.name === "*") {
          const target = path.resolve(path.dirname(f), ns.from);
          if (this.module(target).units.has(name)) want.push({ file: target, name });
          continue;
        }
        const ctx = this.ctxMember(name, recv, unit);
        if (ctx) want.push(ctx);
      }
      for (const w of want) add(w);
      reachMethods();
    }
    return reached;
  }

  ctxMember(name, recv, unit) {
    const runner = path.join(REPO_ROOT, "judge/lib/runner.mjs");
    const id = `Ctx.${name}`;
    if (!this.module(runner).units.has(id)) return null;
    const viaThis = recv === "this" && unit.startsWith("Ctx.");
    return CTX_RECEIVERS.has(recv) || viaThis || this.fixtureNames?.has(id) ? { file: runner, name: id } : null;
  }
}

/** The first argument token and the argument count of the call whose `(` is tokens[open]. */
export function callArgs(tokens, open) {
  let depth = 0;
  let count = 0;
  let first = null;
  for (let k = open; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.nested) continue;
    if (t.t === "punct" && "([{".includes(t.v)) { depth++; if (depth === 1) continue; }
    else if (t.t === "punct" && ")]}".includes(t.v)) { depth--; if (depth === 0) return { first, count, next: tokens[k + 1] }; }
    else if (depth === 1 && t.t === "punct" && t.v === ",") { count++; continue; }
    if (depth >= 1 && count === 0 && first === null) { first = t; count = 1; }
  }
  return { first, count, next: null };
}

const HOLE = "\u0001";
/** The name `const NAME = <token k>` or `const NAME = (...) => <token k>` binds, else null. */
function bindingName(tokens, k) {
  let j = k - 1;
  if (tokens[j]?.v === "=>") {
    let depth = 0;
    for (j--; j >= 0; j--) {
      if (tokens[j].t !== "punct") continue;
      if (tokens[j].v === ")") depth++;
      else if (tokens[j].v === "(" && --depth === 0) break;
    }
    j--;
  }
  return tokens[j]?.v === "=" && tokens[j - 1]?.t === "id" && ["const", "let", "var"].includes(tokens[j - 2]?.v) ? tokens[j - 1].v : null;
}

const textOf = (t) => (t.t === "str" ? t.v : t.parts.join(HOLE));

/**
 * Path-shaped string and template literals: `{ text, at }`, each interpolation the placeholder \u0001.
 * A literal bound by `const b = "/api/.../x"` and used as `${b}/y` or `b + "/y"` also yields the composed path, and the binding is marked `composed`.
 */
export function pathLiterals(tokens) {
  const found = [];
  const bound = new Map();
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.t !== "str" && t.t !== "tpl") continue;
    const full = textOf(t);
    const m = PATH_SHAPE.exec(full);
    if (!m || /^[:,;.]?\s/.test(full.slice(m[0].length))) continue;
    const lit = { text: tokens[k + 1]?.v === "+" ? `${m[1]}${HOLE}` : m[1], at: k };
    found.push(lit);
    const name = bindingName(tokens, k);
    if (name) bound.set(name, lit);
  }
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k];
    let base = null;
    let rest = null;
    const head = t.t === "tpl" && t.parts[0] === "" ? /^([A-Za-z_$][\w$]*)(?:\([^()]*\))?$/.exec(t.exprs[0]?.trim() ?? "") : null;
    if (head) {
      base = bound.get(head[1]);
      rest = t.parts.slice(1).join(HOLE);
    } else if (t.t === "str" && t.v.startsWith("/") && tokens[k - 1]?.v === "+" && tokens[k - 2]?.t === "id") {
      base = bound.get(tokens[k - 2].v);
      rest = t.v;
    }
    if (!base || !rest.startsWith("/")) continue;
    base.composed = true;
    found.push({ text: `${base.text}${rest}`.split(/[?#]/)[0], at: k, composedFrom: base.at });
  }
  return found;
}

/** Call sites that send a request or open a socket: `{ at, first }` with the first argument token. */
export function requestSites(tokens) {
  const sites = [];
  for (let k = 0; k + 2 < tokens.length; k++) {
    const t = tokens[k];
    if (t.nested) continue;
    const apiVerb = t.t === "id" && t.v === "api" && tokens[k + 1].v === "." && HTTP_VERBS.has(tokens[k + 2].v) && tokens[k + 3]?.v === "(";
    const dotReq = t.v === "." && tokens[k + 1].t === "id" && tokens[k + 1].v === "req" && tokens[k + 2].v === "(";
    const plain = t.t === "id" && (t.v === "fetch" || t.v === "WebSocket") && tokens[k - 1]?.v !== "." && (tokens[k + 1]?.v === "(");
    const ctorWs = t.t === "id" && t.v === "WebSocket" && tokens[k - 1]?.v === "new";
    let open;
    if (apiVerb) open = k + 3;
    else if (dotReq) open = k + 2;
    else if (plain) open = k + 1;
    else if (ctorWs && tokens[k + 1]?.v === "(") open = k + 1;
    else continue;
    const { first } = callArgs(tokens, open);
    if (first?.t === "id" && first.v === "this") continue;
    sites.push({ at: k, first, method: apiVerb ? tokens[k + 2].v : t.v });
  }
  return sites;
}

/** String literals equal to a known tool name (`direct`: the first argument of a `.call(` / `.callSettled(`), and the `.call(` sites with their first argument. */
export function toolFacts(tokens, toolNames) {
  const sites = [];
  const directTokens = new Set();
  for (let k = 1; k + 1 < tokens.length; k++) {
    const t = tokens[k];
    if (!(t.t === "id" && CALL_METHODS.has(t.v) && tokens[k - 1].v === "." && tokens[k + 1].v === "(")) continue;
    if (tokens[k - 3]?.v === "." && tokens[k - 4]?.v === "prototype") continue;
    const first = callArgs(tokens, k + 1).first;
    sites.push({ at: k, first, delegating: isParameter(tokens, first) });
    if (first) directTokens.add(first);
  }
  const literals = [];
  tokens.forEach((t, k) => {
    if (t.t === "str" && toolNames.has(t.v)) literals.push({ name: t.v, direct: directTokens.has(t), arr: enclosingArrayBinding(tokens, k), ...enclosingCall(tokens, k) });
  });
  return { literals, sites };
}

/** Whether `token` is a name the code takes as a function parameter (`(tool, args) =>`, `function f(tool)`): a call passing it on delegates the name, and its callers supply the literal. */
function isParameter(tokens, token) {
  if (token?.t !== "id") return false;
  const at = tokens.indexOf(token);
  for (let k = 0; k < at; k++) {
    const t = tokens[k];
    if (!(t.t === "id" && t.v === token.v && ["(", ","].includes(tokens[k - 1]?.v) && [",", ")", "="].includes(tokens[k + 1]?.v))) continue;
    let depth = 0;
    for (let j = k - 1; j >= 0; j--) {
      const v = tokens[j];
      if (v.nested || v.t !== "punct") continue;
      if (")]}".includes(v.v)) depth++;
      else if ("([{".includes(v.v) && depth-- === 0) { if (v.v !== "(") break; let d = 1; let e = k; for (; e < tokens.length && d > 0; e++) if (tokens[e].t === "punct" && !tokens[e].nested) d += "([{".includes(tokens[e].v) ? 1 : ")]}".includes(tokens[e].v) ? -1 : 0; if (["=>", "{"].includes(tokens[e]?.v)) return true; break; }
    }
  }
  return false;
}

/** The name of the `const NAME = [...]` literal array a token sits in, at any nesting depth, or null (inside a call or an object it is null). */
function enclosingArrayBinding(tokens, k) {
  let depth = 0;
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens[j];
    if (t.nested || t.t !== "punct") continue;
    if (")]}".includes(t.v)) depth++;
    else if ("([{".includes(t.v)) {
      if (depth > 0) { depth--; continue; }
      if (t.v !== "[") return null;
      if (tokens[j - 1]?.v === "=" && tokens[j - 2]?.t === "id") return tokens[j - 2].v;
    }
  }
  return null;
}

const ITERATORS = new Set(["map", "forEach", "flatMap", "filter", "some", "every", "find", "reduce"]);

/** Names of arrays the code walks: `for (const x of NAME)` and `NAME.map(...)`-style calls. */
export function iteratedNames(tokens) {
  const out = new Set();
  tokens.forEach((t, k) => {
    if (t.t !== "id") return;
    if (tokens[k - 1]?.v === "of" && tokens[k - 1].t === "id" && tokens[k + 1]?.v === ")") out.add(t.v);
    if (tokens[k + 1]?.v === "." && ITERATORS.has(tokens[k + 2]?.v) && tokens[k + 3]?.v === "(" && tokens[k - 1]?.v !== ".") out.add(t.v);
  });
  return out;
}

const FAKE_MCP = /FAKE:MCP (loom-[a-z-]+) ([a-z_]+)/g;

/** Tool calls an engine-driven scenario scripts through the fake engine: `FAKE:MCP <server> <tool>` in a string or template literal. */
export function fakeMcpCalls(tokens) {
  const out = [];
  for (const t of tokens) {
    if (t.t !== "str" && t.t !== "tpl") continue;
    for (const m of textOf(t).matchAll(FAKE_MCP)) out.push({ server: m[1], tool: m[2] });
  }
  return out;
}

/** The call a token is a direct argument of: `{ callee, first }` (`first`: it is the first argument), or `{}` inside an array or object literal. */
function enclosingCall(tokens, k) {
  let depth = 0;
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens[j];
    if (t.nested || t.t !== "punct") continue;
    if (")]}".includes(t.v)) depth++;
    else if ("([{".includes(t.v)) {
      if (depth > 0) { depth--; continue; }
      if (t.v !== "(") return {};
      const callee = tokens[j - 1];
      return callee?.t === "id" ? { callee: callee.v, first: j === k - 1 } : {};
    }
  }
  return {};
}

/** Routers named by the string arguments of calls to `fn`: `operator(c, "platform")` mounts loom-platform. */
export function argMounts(tokens, fn, servers) {
  const out = new Set();
  for (let k = 0; k + 1 < tokens.length; k++) {
    if (!(tokens[k].t === "id" && tokens[k].v === fn && tokens[k + 1].v === "(" && tokens[k - 1]?.v !== ".")) continue;
    let depth = 0;
    for (let j = k + 1; j < tokens.length; j++) {
      const t = tokens[j];
      if (t.nested) continue;
      if (t.t === "punct" && "([{".includes(t.v)) depth++;
      else if (t.t === "punct" && ")]}".includes(t.v)) { depth--; if (depth === 0) break; }
      else if (depth === 1 && t.t === "str" && servers.has(`loom-${t.v}`)) out.add(`loom-${t.v}`);
    }
  }
  return out;
}

/** `c.mcp(x)` with one argument mounts loom-tasks; any other receiver's `.mcp()` is a worker's, whose default is loom-orchestration. */
export function implicitMounts(tokens) {
  const out = new Set();
  for (let k = 1; k + 2 < tokens.length; k++) {
    if (!(tokens[k].v === "mcp" && tokens[k - 1].v === "." && tokens[k + 1].v === "(")) continue;
    const recv = tokens[k - 2];
    const { count } = callArgs(tokens, k + 1);
    if (recv.t === "id" && CTX_RECEIVERS.has(recv.v)) { if (count === 1) out.add("loom-tasks"); }
    else if (count === 0) out.add("loom-orchestration");
  }
  return out;
}

export const tokensOf = (src) => tokenize(src);

const TUPLE_MAP = /\[\s*\[[^\]]*\](?:\s*,\s*\[[^\]]*\])*\s*,?\s*\]\s*\.map\(/g;

/** The tokens of the literal array of tuples `[[a, b], ...]` whose `.map(` callback encloses the code `run` in `file`, else none: its strings are the literals the scenario's own parameters stand for. */
export function enclosingTupleTokens(file, run) {
  const eol = (t) => t.replace(/\r\n/g, "\n");
  const src = eol(fs.readFileSync(file, "utf8"));
  const at = src.indexOf(eol(run));
  if (at < 0) return [];
  const found = [...src.slice(0, at).matchAll(TUPLE_MAP)].pop();
  return found ? tokenize(found[0].slice(0, found[0].lastIndexOf("]") + 1)) : [];
}
