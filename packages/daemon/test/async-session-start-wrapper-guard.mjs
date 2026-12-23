import "./_guard.mjs"; // prod-guard: arms the Db backstop (LOOM_TEST=1) — pure source-text scan, no Db used
// Card aa228981 — `SessionService.startNew` / `startManager` / `spawnSessionAsPlatform` are SYNCHRONOUS, so an
// ASYNC caller must first prefetch what the sync spawn window cannot await (the manager deploy-staleness
// notice, the opt-in current-plan block). Re-implementing that prefetch per entry point drifted (the webhook
// ingress forgot both, in turn). The three `*WithPrefetch` methods on SessionService are now the ONLY non-test
// way to start a session through those cores; this guard fails a NEW direct caller.
//
// MECHANISM (pure source-text scan of packages/daemon/src/**/*.ts, comment-stripped, no dist/no Db). A hit is
// any of, outside the allowlist:
//   R1  a member access `.startNew` / `.startManager` / `.spawnSessionAsPlatform` — a call, a `.bind`, or a bare
//       function reference handed to a DI seam (`{ spawn: sessions.startNew }`);
//   R2  a string-literal reference `"startNew"` etc. — the `Pick<SessionService, "startNew">` / indexed-access /
//       bracket-access DI form;
//   R3  a destructuring `const { startNew } = sessions` — including one spread over several lines, a rename
//       (`{ startNew: s } = ...`), and a typed or arrow PARAMETER destructuring (`({ startNew }: SessionService)`).
// ALLOWLIST (exact, nothing else):
//   - sessions/service.ts, `this.<core>(` only, and only inside the methods that legitimately forward to a core:
//     the three `*WithPrefetch` wrappers and `spawnSessionAsPlatform` itself (which calls startManager/startNew);
//   - orchestration/scheduler.ts, `this.deps.startManager` — the Scheduler's OWN injected seam that merely shares
//     the name (prod-wired in index.ts to `startManagerWithPrefetch`; the seam's own wiring is checked below).
//   A bare property KEY named like a core (`startManager: (...) => ...` in a deps object literal / interface) is
//   deliberately NOT a hit: it names a seam, not SessionService's method.
//
// ⚠ HONEST LIMITS: textual, not a type-checker. A SessionService aliased through an untyped intermediate whose
//   method name is built at runtime (`sessions[name]`) is not caught; neither is a caller outside
//   packages/daemon/src. service.ts's "which member am I in" tracking assumes class members sit at EXACTLY 2-space
//   indent (the repo's formatting) and a member opener it cannot read leaves the previous name in force; a
//   destructuring whose braces nest another `{}` (`{ a: { b }, startNew }`) is not matched by R3; a bare
//   untyped parameter destructuring that is not an arrow (`function f({ startNew }) {`) is not matched.
//   R3 matches a TYPED parameter destructuring only when the annotation is literally `SessionService` — one
//   through a type alias (`({ startNew }: Svc) => …`) slips. It is not widened to any `}: Type` because that
//   would flag legitimate DI KEYS naming a seam (e.g. the Scheduler's `{ startManager }: SchedulerDeps`). Comments are stripped (_strip-comments.mjs), so a comment never trips or hides a hit.
//   It does NOT prove a wrapper's prefetch is right — the per-entry-point tests do.
//
// Run: node packages/daemon/test/async-session-start-wrapper-guard.mjs (no build needed)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripComments } from "./_strip-comments.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_DIR = path.resolve(__dirname, "..", "src");

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const CORES = "startNew|startManager|spawnSessionAsPlatform";
const R1 = new RegExp(`\\.(${CORES})\\b`, "g");
const R2 = new RegExp(`["'\`](${CORES})["'\`]`, "g");
// R3 runs over the WHOLE stripped text (a destructuring may span lines): an innermost `{ ... }` naming a core
// that is then ASSIGNED TO (`= x`), annotated as a SessionService parameter (`}: SessionService`), or is an
// arrow's parameter list (`}) =>`). A bare property key in an object literal (`{ startManager: fn }` passed as
// an argument or assigned the other way round) is followed by none of those, so it is not a hit.
const R3 = new RegExp(`\\{[^{}]*\\b(${CORES})\\b[^{}]*\\}\\s*(?:=(?![=>])|:\\s*SessionService\\b|\\)\\s*=>)`, "g");
const SERVICE_ALLOWED_ENCLOSING = new Set(["startNewWithPrefetch", "startManagerWithPrefetch", "spawnSessionAsPlatformWithPrefetch", "spawnSessionAsPlatform"]);
// ANY class member opener at exactly 2-space indent resets the enclosing-member tracker — methods, `static`,
// get/set accessors, and arrow-function properties (`handler = async () => {`) alike; only the four allowlisted
// METHOD names then permit a `this.<core>(`. A member whose opener this does not recognise leaves the previous
// name in force (see the header's limits).
const MEMBER_DECL_RE = /^ {2}(?:(?:private|public|protected|static|readonly|override|abstract|declare|async|get|set)\s+)*([A-Za-z_$][\w$]*)/;

/** @returns {{line:number, text:string, rule:string}[]} the violations in one file's source text. */
export function scan(relPath, source) {
  const lines = stripComments(source).split(/\r?\n/);
  const orig = source.split(/\r?\n/);
  const norm = relPath.replace(/\\/g, "/");
  const hits = [];
  let enclosing = null;
  // stripComments DROPS comment lines, so a stripped index is not a source line: walk the kept lines forward
  // against the original (a kept line is the original line, or a prefix of it when a trailing comment was cut).
  let j = 0;
  const srcLineOf = [];
  lines.forEach((text, i) => {
    let srcLine = j + 1;
    if (text.trim() !== "") {
      let k = j;
      while (k < orig.length && !orig[k].startsWith(text)) k++;
      if (k < orig.length) { j = k + 1; srcLine = k + 1; }
    } else if (j < orig.length) j++;
    srcLineOf[i] = srcLine;
    const decl = MEMBER_DECL_RE.exec(text);
    if (decl) enclosing = decl[1];
    const add = (rule) => hits.push({ line: srcLine, text: text.trim().slice(0, 140), rule });
    for (const m of text.matchAll(R1)) {
      const before = text.slice(0, m.index);
      if (norm.endsWith("sessions/service.ts") && /\bthis$/.test(before) && SERVICE_ALLOWED_ENCLOSING.has(enclosing)) continue;
      if (norm.endsWith("orchestration/scheduler.ts") && /\bthis\.deps$/.test(before) && m[1] === "startManager") continue;
      add("R1");
    }
    if (R2.test(text)) add("R2");
    R2.lastIndex = 0;
  });
  const joined = lines.join("\n");
  for (const m of joined.matchAll(R3)) {
    const at = m.index + m[0].search(new RegExp(`\\b(?:${CORES})\\b`));
    const lineIdx = joined.slice(0, at).split("\n").length - 1;
    hits.push({ line: srcLineOf[lineIdx], text: (lines[lineIdx] ?? "").trim().slice(0, 140), rule: "R3" });
  }
  return hits;
}

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

// ---- negative controls on the scanner itself (synthetic text; each MUST be flagged / MUST be clean) ----
check("control: a direct `.startNew(` call is flagged", scan("x/poll.ts", "const a = sessions.startNew(id, {});").length === 1);
check("control: a direct `.startManager(` call is flagged", scan("x/a.ts", "return deps.sessions.startManager(id);").length === 1);
check("control: a direct `.spawnSessionAsPlatform(` call is flagged", scan("x/a.ts", "ok(sessions.spawnSessionAsPlatform(p, a, r));").length === 1);
check("control: a bound/bare member reference is flagged", scan("x/a.ts", "const spawn = sessions.startNew.bind(sessions);").length === 1 && scan("x/a.ts", "const d = { spawn: sessions.startNew };").length === 1);
check("control: the Pick<SessionService, \"startNew\"> DI form is flagged", scan("x/a.ts", 'sessions: Pick<SessionService, "startNew" | "resume">;').length === 1);
check("control: a destructuring is flagged", scan("x/a.ts", "const { startManager } = sessions;").length === 1);
check("control: a MULTI-LINE destructuring is flagged, at the line naming the core", (() => { const h = scan("x/a.ts", "const {\n  other,\n  startNew,\n} = svc;\n"); return h.length === 1 && h[0].rule === "R3" && h[0].line === 3; })());
check("control: a renaming destructuring is flagged", scan("x/a.ts", "const { startManager: sm } = sessions;").length === 1);
check("control: a typed PARAMETER destructuring is flagged", scan("x/a.ts", "const f = ({ startNew }: SessionService) => 1;").length === 1);
check("control: an arrow PARAMETER destructuring is flagged", scan("x/a.ts", "run(({ startManager }) => startManager(1));").length >= 1);
check("control: an object-literal KEY (argument or assignment) is NOT a destructuring hit", scan("x/a.ts", "make({ startManager: (a) => w(a) });\nconst d = {\n  startNew: fn,\n};\n").length === 0);
const bodyIn = (header) => `class S {\n  async startNewWithPrefetch() {}\n${header}\n    return this.startNew(a);\n  }\n}`;
check("control: `this.startNew(` in a STATIC member after a wrapper is flagged", scan("sessions/service.ts", bodyIn("  static helper(s) {")).length === 1);
check("control: ...in a GETTER after a wrapper is flagged", scan("sessions/service.ts", bodyIn("  get thing() {")).length === 1);
check("control: ...in an ARROW-PROPERTY after a wrapper is flagged", scan("sessions/service.ts", bodyIn("  handler = async () => {")).length === 1);
check("control: CONTROL for the three above — the same body under the real wrapper name is clean", scan("sessions/service.ts", bodyIn("  async startManagerWithPrefetch() {").replace("startNew(a)", "startManager(a)")).length === 0);
check("control: a hit reports its SOURCE line even after dropped comment lines", (() => { const h = scan("x/a.ts", "// c1\n/* c2\n   c3 */\n\nconst a = 1; // tail\nconst b = sessions.startNew(1);\n"); return h.length === 1 && h[0].line === 6; })());
check("control: a call inside a comment is NOT flagged", scan("x/a.ts", "// sessions.startNew(id)\n/* sessions.startManager(id) */").length === 0);
check("control: the wrapper call is clean", scan("x/a.ts", "await sessions.startNewWithPrefetch(id, {}); await s.startManagerWithPrefetch(id); await s.spawnSessionAsPlatformWithPrefetch(p, a, r);").length === 0);
check("control: a bare property KEY naming a seam is clean", scan("x/a.ts", "const scheduler = new Scheduler({ startManager: (a) => w(a) });").length === 0);
const svcOk = "class S {\n  async startNewWithPrefetch() {\n    return this.startNew(a, o);\n  }\n}";
check("control: service.ts `this.startNew(` inside a wrapper is clean", scan("sessions/service.ts", svcOk).length === 0);
const svcBad = "class S {\n  async someOtherMethod() {\n    return this.startNew(a, o);\n  }\n}";
check("control: service.ts `this.startNew(` inside any OTHER method is flagged", scan("sessions/service.ts", svcBad).length === 1);
check("control: service.ts `svc.startNew(` (non-this receiver) is flagged even inside a wrapper", scan("sessions/service.ts", "class S {\n  async startNewWithPrefetch() {\n    return svc.startNew(a);\n  }\n}").length === 1);
check("control: scheduler.ts `this.deps.startManager` is clean, `this.deps.startNew` is not", scan("orchestration/scheduler.ts", "const f = this.deps.startManager;").length === 0 && scan("orchestration/scheduler.ts", "const f = this.deps.startNew;").length === 1);

// ---- the real tree ----
const files = walk(SRC_DIR);
check(`the scan reads the real source tree (${files.length} .ts files)`, files.length > 100);
const violations = [];
let serviceAllowedSites = 0;
for (const f of files) {
  const rel = path.relative(SRC_DIR, f);
  const src = fs.readFileSync(f, "utf8");
  for (const h of scan(rel, src)) violations.push(`${rel}:${h.line} [${h.rule}] ${h.text}`);
  if (rel.replace(/\\/g, "/") === "sessions/service.ts") serviceAllowedSites = (stripComments(src).match(new RegExp(`\\bthis\\.(${CORES})\\(`, "g")) ?? []).length;
}
check("no non-test caller reaches the sync core outside the *WithPrefetch wrappers" + (violations.length ? `\n  ${violations.join("\n  ")}` : ""), violations.length === 0);
check(`service.ts's allowlisted self-calls exist (positive control, ${serviceAllowedSites} found, expected 6: two in startNewWithPrefetch, one each in startManagerWithPrefetch / spawnSessionAsPlatformWithPrefetch, two in spawnSessionAsPlatform)`, serviceAllowedSites === 6);

// ---- the production wiring of the seams that merely share a name must go through the wrapper ----
const idx = stripComments(fs.readFileSync(path.join(SRC_DIR, "index.ts"), "utf8"));
check("index.ts: the Scheduler's startManager seam is wired to startManagerWithPrefetch and forwards beforeStart", /startManager:\s*\([^)]*\)\s*=>\s*sessions\.startManagerWithPrefetch\([^}]*beforeStart:\s*opts\?\.beforeStart\s*\}/.test(idx));
check("index.ts: both the poll and event-trigger spawn seams are wired to startNewWithPrefetch and forward beforeStart", (idx.match(/spawn:\s*\(agentId,\s*kickoffPrompt,\s*opts\)\s*=>\s*sessions\.startNewWithPrefetch\(agentId,\s*\{\s*kickoffPrompt,\s*beforeStart:\s*opts\?\.beforeStart\s*\}\)/g) ?? []).length === 2);

console.log(failures === 0 ? "\n✅ ALL PASS — every async session start goes through a *WithPrefetch wrapper." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
