import "./_guard.mjs"; // prod-guard: arms the Db backstop (LOOM_TEST=1) — pure fs text scan below, no Db used
// STANDING GUARD (card dcc09144) — a test that launches the daemon entry (`dist/index.js`), the CLI
// (`bin/loom.mjs`) or the supervisor (`daemon-supervisor*.mjs`) must build the child's env with
// `hermeticSpawnEnv` (test/_hermetic-spawn-env.mjs): an explicit os.tmpdir() LOOM_HOME AND a sandboxed
// HOME/USERPROFILE. WHY: on 2026-11-17 a second daemon booted on the owner's REAL ~/.loom and archived five
// live sessions; a launcher env that only sets LOOM_HOME (or inherits ambient) is one lost key from that.
//
// PER SITE (a spawn/spawnSync/execFile/execFileSync/fork call whose args name a launcher — directly or via
// an in-file identifier assigned from a launcher path): the options object must carry an `env` and must not
// hand-build it from `process.env`. PER FILE with a site: it must import hermeticSpawnEnv and contain no
// hand-built `LOOM_HOME:` object key. NAMED GAPS: a launcher reached through a helper in ANOTHER module
// (e.g. `_daemon-ready.mjs`) or through a shell string (`spawn(cmd, {shell:true})`) is not seen; a
// launcher path held in an identifier the file imports (not assigns) is not seen.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));
const TEST_DIR = __dirname;
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");

// ALLOWLISTS — each entry carries its reason; add only after confirming the same shape.
const KEEP_HOME_ALLOWLIST = new Set([
  // Each intentionally spawns ONE real, authenticated `claude` as its test subject, which needs the owner's
  // ~/.claude credentials; they still pass an explicit tmp LOOM_HOME and use `keepHome:true`.
  "board-consistency.mjs",
  "skills-e2e.mjs",
]);
const FILE_ALLOWLIST = new Map([
  ["first-run-suppress-guard.mjs", "holds daemon-spawn source text only as string SPECIMENS for its own detector; spawns nothing"],
]);

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

function matchingBracket(text, openIdx) {
  const open = text[openIdx];
  const close = open === "{" ? "}" : open === "[" ? "]" : open === "(" ? ")" : null;
  if (!close) return -1;
  let depth = 0, inStr = null;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (inStr) { if (c === "\\") { i++; continue; } if (c === inStr) inStr = null; continue; }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i; }
  }
  return -1;
}

const blankComments = (text) => text.split("\n").map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? "" : l)).join("\n");
// A launcher is named by: the entry file, the CLI, the supervisor, or a pnpm script that runs one
// (`pnpm daemon:stable`, `pnpm --filter @loom/daemon start`; a bare `pnpm daemon` is a NAMED GAP — "daemon" is
// also a path segment). `shared/dist/index.js` is NOT one.
const LAUNCHER_RE = /(?<!shared["'`,\s\\/]*)dist["'`,\s\\/]*index\.js|loom\.mjs|daemon-supervisor|["'`]daemon:[\w:-]+["'`]|@loom\/daemon["'`,\s]+start\b/;
// In-process `import()`: ONLY the daemon entry counts (importing loom.mjs for its pure exports is fine).
const DAEMON_ENTRY_RE = /(?<!shared["'`,\s\\/]*)dist["'`,\s\\/]*index\.js/;

/** Identifiers assigned (const/let/var) from an expression naming a launcher path. */
function launcherIdentifiers(text, re0 = LAUNCHER_RE) {
  const ids = new Set();
  const re = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*);/g;
  let m;
  // Only a plain path expression counts (path.join/resolve, a string, fileURLToPath) — an identifier assigned
  // from an `await`/function call that merely mentions the entry path is a value, not a launcher path.
  while ((m = re.exec(text)) !== null) if (re0.test(m[2]) && /^\s*(?:path\.(?:join|resolve)\(|fileURLToPath\(|pathToFileURL\(|new\s+URL\(|["'`])/.test(m[2]) && !/\bawait\b/.test(m[2])) ids.add(m[1]);
  return ids;
}

/** Every launcher-launching call in `text`: { lineNo, optsText }. */
export function findLauncherSpawnSites(raw) {
  const text = blankComments(raw);
  const ids = launcherIdentifiers(text);
  const entryIds = launcherIdentifiers(text, DAEMON_ENTRY_RE);
  const sites = [];
  const callRe = /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\(/g;
  let m;
  while ((m = callRe.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    const close = matchingBracket(text, open);
    if (close === -1) continue;
    const args = text.slice(open, close + 1);
    const named = LAUNCHER_RE.test(args) || [...ids].some((id) => new RegExp(`(?<![\\w$.])${id.replace(/\$/g, "\\$")}(?![\\w$])`).test(args));
    if (!named) continue;
    // the options object: the last top-level `{...}` argument
    let optsText = "";
    for (let i = open + 1; i < close; i++) {
      const c = text[i];
      if (c === "{") { const e = matchingBracket(text, i); if (e === -1) break; optsText = text.slice(i, e + 1); i = e; }
      else if (c === "[" || c === "(") { const e = matchingBracket(text, i); if (e === -1) break; i = e; }
      else if (c === '"' || c === "'" || c === "`") { const q = c; i++; while (i < close && text[i] !== q) { if (text[i] === "\\") i++; i++; } }
    }
    const lineNo = text.slice(0, m.index).split("\n").length;
    const rawLines = raw.split("\n");
    const exempt = rawLines.slice(Math.max(0, lineNo - 3), lineNo).some((l) => /LAUNCHER-GUARD-EXEMPT:\s*\S.{9,}/.test(l));
    sites.push({ lineNo, optsText, exempt });
  }
  // An IN-PROCESS `import("…dist/index.js")` boots the daemon in the test process itself, on whatever
  // LOOM_HOME that process holds: a site with no env to inspect, so it is always a violation unless exempt.
  const impRe = /\bimport\(\s*([^)]*)\)/g;
  while ((m = impRe.exec(text)) !== null) {
    const arg = m[1];
    const named = DAEMON_ENTRY_RE.test(arg) || [...entryIds].some((id) => new RegExp(`(?<![\\w$.])${id.replace(/\$/g, "\\$")}(?![\\w$])`).test(arg));
    if (!named) continue;
    const lineNo = text.slice(0, m.index).split("\n").length;
    const exempt = raw.split("\n").slice(Math.max(0, lineNo - 3), lineNo).some((l) => /LAUNCHER-GUARD-EXEMPT:\s*\S.{9,}/.test(l));
    sites.push({ lineNo, optsText: "", exempt, inProcess: true });
  }
  return sites;
}

/** Violations for one file's text. */
export function auditFile(file, raw, { keepHomeAllowed }) {
  const text = blankComments(raw);
  const allSites = findLauncherSpawnSites(raw);
  // A site carrying `// LAUNCHER-GUARD-EXEMPT: <reason, >=10 chars>` on one of the 2 lines above it runs a
  // stand-in script (never the real daemon/CLI/supervisor); the reason must name why.
  const sites = allSites.filter((s) => !s.exempt);
  const out = [];
  if (sites.length === 0) return { sites: allSites, out };
  if (!/import\s*\{[^}]*\bhermeticSpawnEnv\b[^}]*\}\s*from\s*["']\.\/_hermetic-spawn-env\.mjs["']/.test(text)) out.push({ file, lineNo: sites[0].lineNo, why: "file launches the daemon/CLI/supervisor but does not import hermeticSpawnEnv" });
  const hand = /\bLOOM_HOME\s*:/.exec(text);
  if (hand) out.push({ file, lineNo: text.slice(0, hand.index).split("\n").length, why: "hand-built `LOOM_HOME:` env key (use hermeticSpawnEnv)" });
  // LOOM_HOME assigned onto some object by hand (`env.LOOM_HOME = h`) — only hermeticSpawnEnv builds a launcher env.
  const handAssign = /(?<![\w$.])([A-Za-z_$][\w$]*)(?:\.LOOM_HOME|\[["'`]LOOM_HOME["'`]\])\s*=(?!=)/.exec(text);
  if (handAssign) out.push({ file, lineNo: text.slice(0, handAssign.index).split("\n").length, why: `LOOM_HOME assigned onto \`${handAssign[1]}\` by hand (build the env via hermeticSpawnEnv)` });
  for (const s of sites) {
    if (s.inProcess) { out.push({ file, lineNo: s.lineNo, why: "in-process import of the daemon entry (boots a daemon on this process's own LOOM_HOME; spawn it via hermeticSpawnEnv instead)" }); continue; }
    // an `env` identifier handed to the site must not have been built from process.env by hand.
    const idm = /\benv\s*(?::\s*([A-Za-z_$][\w$]*)\s*[,}]|[,}])/.exec(s.optsText);
    const envId = idm ? (idm[1] || "env") : null;
    if (envId) {
      const decl = new RegExp(`\\b(?:const|let|var)\\s+${envId.replace(/\$/g, "\\$")}\\s*=\\s*([^;]*);`).exec(text);
      if (decl && /\bprocess\.env\b/.test(decl[1]) && !/\bhermeticSpawnEnv\b/.test(decl[1])) out.push({ file, lineNo: s.lineNo, why: `launcher env \`${envId}\` is built from process.env by hand (use hermeticSpawnEnv)` });
    }
    if (!/\benv\b/.test(s.optsText)) out.push({ file, lineNo: s.lineNo, why: "launcher spawn has no explicit env (inherits the ambient one)" });
    else if (/\bprocess\.env\b/.test(s.optsText)) out.push({ file, lineNo: s.lineNo, why: "launcher spawn builds env inline from process.env (use hermeticSpawnEnv)" });
  }
  if (!keepHomeAllowed && /\bkeepHome\s*:\s*true/.test(text)) out.push({ file, lineNo: 1, why: "keepHome:true outside KEEP_HOME_ALLOWLIST" });
  return { sites: allSites, out };
}

// ── Negative controls: the detector must FAIL on known-bad shapes and pass the good one. ──
const BAD_INHERIT = 'import { spawn } from "node:child_process";\nconst child = spawn(NODE, [path.join(__dirname, "..", "dist", "index.js")], { stdio: "ignore" });';
const BAD_HANDBUILT = 'import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";\nconst child = spawn(NODE, [path.join(__dirname, "..", "dist", "index.js")], { env: { ...process.env, LOOM_HOME: h }, stdio: "ignore" });';
const BAD_IDENT = 'const BIN = path.join(R, "bin", "loom.mjs");\nconst c = spawnSync(NODE, [BIN, "stop"], { env: { ...process.env, LOOM_HOME: h } });';
const IMP = 'import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";\n';
const BAD_PNPM_STABLE = IMP + 'const c = spawn("pnpm", ["daemon:stable"], { stdio: "ignore" });';
const BAD_PNPM_FILTER = IMP + 'const c = spawn("pnpm", ["--filter", "@loom/daemon", "start"], { stdio: "ignore" });';
const BAD_INPROC = IMP + 'await import("../dist/index.js");';
const BAD_URL = IMP + 'const ENTRY = new URL("../dist/index.js", import.meta.url);\nconst c = spawn(NODE, [fileURLToPath(ENTRY)], { stdio: "ignore" });';
const BAD_ENV_MUTATED = IMP + 'const env = { ...process.env };\nenv.LOOM_HOME = h;\nconst c = spawn(NODE, [path.join(__dirname, "..", "dist", "index.js")], { env, stdio: "ignore" });';
const BAD_ENV_SPREAD = IMP + 'const env = { ...process.env, LOOM_PORT: "1" };\nconst c = spawn(NODE, [path.join(__dirname, "..", "dist", "index.js")], { env, stdio: "ignore" });';
const SHARED_IMPORT = 'const { x } = await import("../../shared/dist/index.js");';
const GOOD ='import { hermeticSpawnEnv } from "./_hermetic-spawn-env.mjs";\nconst BIN = path.join(R, "bin", "loom.mjs");\nconst env = hermeticSpawnEnv({ loomHome: h });\nconst c = spawn(NODE, [BIN, "stop"], { env, stdio: "ignore" });';
const UNRELATED = 'const c = spawn(NODE, ["-e", "setInterval(()=>{},9)"], { env: { ...process.env }, stdio: "ignore" });';
const a = (t) => auditFile("x.mjs", t, { keepHomeAllowed: false });
check("negative control: a launcher spawn with NO env is flagged", a(BAD_INHERIT).out.length >= 1);
check("negative control: a hand-built LOOM_HOME env from process.env is flagged", a(BAD_HANDBUILT).out.length >= 1);
check("negative control: a launcher reached via an assigned identifier (BIN = ...loom.mjs) is detected and flagged", a(BAD_IDENT).sites.length === 1 && a(BAD_IDENT).out.length >= 1);
for (const [n, t] of [["spawn(pnpm, [daemon:stable])", BAD_PNPM_STABLE], ["spawn(pnpm, [--filter @loom/daemon start])", BAD_PNPM_FILTER], ["in-process await import(dist/index.js)", BAD_INPROC], ["new URL(dist/index.js) held in an identifier", BAD_URL], ["env = {...process.env}; env.LOOM_HOME = h", BAD_ENV_MUTATED], ["env = {...process.env, …} handed to the spawn", BAD_ENV_SPREAD]]) {
  check(`negative control: ${n} is detected and flagged`, a(t).sites.length >= 1 && a(t).out.length >= 1);
}
check("negative control: importing shared/dist/index.js is NOT a daemon launcher", a(SHARED_IMPORT).sites.length === 0);
check("positive control: the helper-built env passes", a(GOOD).sites.length === 1 && a(GOOD).out.length === 0);
check("negative control: an unrelated process.execPath spawn is never mistaken for a launcher", a(UNRELATED).sites.length === 0);
check("negative control: keepHome:true outside the allowlist is flagged", auditFile("x.mjs", GOOD.replace("{ loomHome: h }", "{ loomHome: h, keepHome: true }"), { keepHomeAllowed: false }).out.length === 1);

// ── Real corpus ──
let sitesSeen = 0;
const violations = [];
for (const f of fs.readdirSync(TEST_DIR).filter((n) => n.endsWith(".mjs") && n !== SELF && n !== "_hermetic-spawn-env.mjs")) {
  if (FILE_ALLOWLIST.has(f)) continue;
  const { sites, out } = auditFile(f, fs.readFileSync(path.join(TEST_DIR, f), "utf8"), { keepHomeAllowed: KEEP_HOME_ALLOWLIST.has(f) });
  sitesSeen += sites.length;
  violations.push(...out);
}
check(`sanity: the real corpus has launcher spawn sites (found ${sitesSeen}; zero would mean the scan matches nothing real)`, sitesSeen > 0);
check(`every launcher spawn in test/*.mjs builds its env via hermeticSpawnEnv (found ${violations.length} violation(s))`, violations.length === 0);
for (const v of violations) console.log(`  ${v.file}:${v.lineNo}  ${v.why}`);

// The web e2e fixture daemon (TypeScript, cannot import the .mjs helper): its env must name HOME + USERPROFILE.
{
  const e2e = fs.readFileSync(path.join(REPO_ROOT, "packages", "web", "e2e", "fixtures", "daemon.ts"), "utf8");
  const start = e2e.indexOf("spawn(process.execPath, [DAEMON_INDEX]");
  const env = start === -1 ? "" : e2e.slice(start, e2e.indexOf("stdio:", start));
  check("web e2e fixture daemon spawn sandboxes HOME and USERPROFILE alongside its tmp LOOM_HOME", /LOOM_HOME:\s*loomHome/.test(env) && /\bUSERPROFILE:/.test(env) && /\bHOME:/.test(env));
  check("negative control: an e2e-style spawn text without HOME/USERPROFILE would be flagged", !(/\bUSERPROFILE:/.test("env: { ...process.env, LOOM_HOME: loomHome }") && /\bHOME:/.test("env: { ...process.env, LOOM_HOME: loomHome }")));
}

console.log(failures === 0 ? "\n✅ ALL PASS — every daemon/CLI/supervisor launcher in the test corpus gets an explicit tmp LOOM_HOME and a sandboxed home." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
