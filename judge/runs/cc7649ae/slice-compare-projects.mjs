// Card cc7649ae: POST /api/projects and PATCH /api/projects/:id driven against the reference TS daemon and a candidate over the same slice fixture and
// REAL git repositories (each daemon gets its own, built under its temp root), compared on the raw response text (key order, formatting). Folded: the daemon's
// own root, the ids and `createdAt` of the projects a row created, and nothing else.
// Usage: node judge/runs/cc7649ae/slice-compare-projects.mjs --candidate "<JUDGE_DAEMON_CMD form>" [--perturb-body]
// NOT compared, by design (cutover-notes, DEVIATIONS): a create whose repoPath, vaultPath or name is not text (the reference throws and answers 500, Rust refuses with 400).
// The reference always runs `defaultDaemonCommand()` (the frozen TS daemon), never `daemonCommand()`. `--perturb-body` changes ONE candidate row and must exit 1.
// Exit 0: every row RAW-EQUAL; 1: a difference; 2: harness error.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { DaemonProcess, JUDGE_ROOT, defaultDaemonCommand, parseCommand, tempDir } from "../../lib/daemon.mjs";
import { Api } from "../../lib/client.mjs";
import { compareRaw, rawText } from "../../lib/raw-compare.mjs";

const i = process.argv.indexOf("--candidate");
if (i < 0 || !process.argv[i + 1]) { console.error("--candidate is required"); process.exit(2); }
const candidateCmd = parseCommand(process.argv[i + 1]);
const fixtureDir = path.join(JUDGE_ROOT, "fixtures", "slice");
const ids = JSON.parse(fs.readFileSync(path.join(fixtureDir, "ids.json"), "utf8"));
const { alphaProjectId: ALPHA, betaProjectId: BETA } = ids;
const GHOST = "00000000-0000-4000-8000-000000000000";

function gitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir, stdio: "ignore" });
  return dir;
}

async function drive(cmd) {
  const d = new DaemonProcess();
  d.cmd = cmd;
  d.root = tempDir("lj-");
  fs.mkdirSync(path.join(d.root, "h"), { recursive: true });
  fs.copyFileSync(path.join(fixtureDir, "loom.db"), path.join(d.root, "h", "loom.db"));
  const R = (...p) => path.join(d.root, ...p);
  for (const name of ["a", "b", "c", "d", "e", "ref1", "web", "api", "moved", "pinned", "alias", "arc", "arcv"]) gitRepo(R("repos", name));
  fs.mkdirSync(R("outside", "plain"), { recursive: true }); // outside every repository, so a later `git init` of repos/ never makes it one
  fs.mkdirSync(R("repos", "a", "notes"), { recursive: true });
  for (const name of ["v1", "v2", "v3", "vp"]) fs.mkdirSync(R("notes", name), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(R("h", "loom.db"));
  const reservedId = db.prepare("SELECT id FROM projects WHERE reserved = 1").get()?.id;
  if (!reservedId) throw new Error("the fixture has no reserved project");
  db.close();
  await d.start();
  const started = new Date().toISOString();
  const created = [];
  const rows = [];
  const fold = (text) => {
    let out = text.split(d.root).join("<root>").split(JSON.stringify(d.root).slice(1, -1)).join("<root>");
    created.forEach((id, n) => { out = out.split(id).join(`<new${n}>`); });
    return out.replace(/"createdAt":"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)"/g, (m, t) => (t >= started ? '"createdAt":"<now>"' : m));
  };
  try {
    const api = new Api(d);
    const row = (name, r) => {
      if (r.status === 201 && r.json?.id) created.push(r.json.id);
      rows.push([`${name} -> ${r.status}`, fold(r.text)]);
    };
    const as = (headers) => ({ headers, auth: false });
    const json = { "content-type": "application/json" };
    const rawRow = async (name, method, p, { headers = {}, body } = {}) => {
      const res = await fetch(`${d.base}${p}`, { method, headers: { authorization: `Bearer ${d.token}`, ...headers }, body });
      rows.push([`${name} -> ${res.status}`, fold(await res.text())]);
    };
    const post = (body) => api.post("/api/projects", body);
    const idOf = (n) => created[n] ?? GHOST;

    // create: the happy shapes
    row("POST code project", await post({ name: "code a", repoPath: R("repos", "a") }));
    row("POST vault-only project", await post({ name: "vault only", vaultPath: R("notes", "v1") }));
    row("POST code project with a vault", await post({ name: "code b", repoPath: R("repos", "b"), vaultPath: R("notes", "v2") }));
    row("POST with every human field", await post({ name: "code c", repoPath: R("repos", "c"), referenceRepos: [R("repos", "ref1")], noGateByDesign: true, denyGlobs: ["a/**", "b"], repos: [{ key: "web", path: R("repos", "web"), gateCommand: "cd web && npm test" }], config: { docLint: true } }));
    row("POST untrimmed name", await post({ name: "  spaced  ", repoPath: R("repos", "d") }));
    row("POST blank repoPath with a vault", await post({ name: "blank repo", repoPath: "   ", vaultPath: R("notes", "v3") }));
    // create: refusals
    row("POST no name", await post({ repoPath: R("repos", "e") }));
    row("POST empty name", await post({ name: "", repoPath: R("repos", "e") }));
    row("POST name zero", await post({ name: 0, repoPath: R("repos", "e") }));
    row("POST neither path", await post({ name: "x" }));
    row("POST null paths", await post({ name: "x", repoPath: null, vaultPath: null }));
    row("POST relative vault", await post({ name: "x", vaultPath: "rel/dir" }));
    row("POST repo not a git repository", await post({ name: "x", repoPath: R("outside", "plain") }));
    row("POST repo does not exist", await post({ name: "x", repoPath: R("repos", "nowhere") }));
    row("POST vault-only dir missing", await post({ name: "x", vaultPath: R("notes", "nowhere") }));
    row("POST referenceRepos not an array", await post({ name: "x", repoPath: R("repos", "e"), referenceRepos: "y" }));
    row("POST referenceRepos relative", await post({ name: "x", repoPath: R("repos", "e"), referenceRepos: ["rel"] }));
    row("POST referenceRepos not a repo", await post({ name: "x", repoPath: R("repos", "e"), referenceRepos: [R("outside", "plain")] }));
    row("POST denyGlobs blank", await post({ name: "x", repoPath: R("repos", "e"), denyGlobs: [" "] }));
    row("POST denyGlobs not an array", await post({ name: "x", repoPath: R("repos", "e"), denyGlobs: {} }));
    row("POST repos not an array", await post({ name: "x", repoPath: R("repos", "e"), repos: "y" }));
    row("POST repos entry missing its key", await post({ name: "x", repoPath: R("repos", "e"), repos: [{ path: R("repos", "web") }] }));
    row("POST repos entry aliasing the primary", await post({ name: "x", repoPath: R("repos", "e"), repos: [{ key: "k", path: R("repos", "e") }] }));
    row("POST repos duplicate key", await post({ name: "x", repoPath: R("repos", "e"), repos: [{ key: "k", path: R("repos", "web") }, { key: "k", path: R("repos", "api") }] }));
    row("POST config a string", await post({ name: "x", repoPath: R("repos", "e"), config: "y" }));
    row("POST config unknown key", await post({ name: "x", repoPath: R("repos", "e"), config: { nope: 1 } }));
    row("POST vault inside the repo", await post({ name: "x", repoPath: R("repos", "a"), vaultPath: R("repos", "a", "notes") }));
    row("POST vault is another project's repo", await post({ name: "x", vaultPath: R("repos", "a") }));
    row("POST repo is another project's vault", await post({ name: "x", repoPath: R("repos", "e"), vaultPath: R("repos", "e") }));
    row("POST a repo given as its own vault", await post({ name: "alias", repoPath: R("repos", "alias"), vaultPath: R("repos", "alias") }));
    row("POST vault-only project whose vault is a git repository", await post({ name: "vault repo", vaultPath: R("repos", "ref1") }));
    row("POST no secret", await api.req("POST", "/api/projects", { name: "x", repoPath: R("repos", "e") }, as({})));
    for (const [label, body] of [["[1]", "[1]"], ['"x"', '"x"'], ["null", "null"], ["an empty body", ""], ["malformed JSON", "{nope"]]) await rawRow(`POST project, body ${label}`, "POST", "/api/projects", { headers: json, body });
    await rawRow("POST project, text/plain", "POST", "/api/projects", { headers: { "content-type": "text/plain" }, body: "x" });
    row("GET projects (after creates)", await api.get("/api/projects"));

    // a pin another project holds: the same path again, once its toplevel has moved
    row("POST second project on a pinned path", await post({ name: "twin", repoPath: R("repos", "a") }));
    fs.mkdirSync(R("repos", "pinned", "inner"), { recursive: true });
    row("POST project on a nested path", await post({ name: "nested", repoPath: R("repos", "pinned") }));
    fs.rmSync(R("repos", "pinned", ".git"), { recursive: true, force: true });
    gitRepo(R("repos"));
    row("POST on the pinned path after its toplevel moved", await post({ name: "moved top", repoPath: R("repos", "pinned") }));

    // patch: refusals and the plain edits
    const P = (id, body) => api.patch(`/api/projects/${id}`, body);
    row("PATCH unknown", await P(GHOST, { name: "x" }));
    row("PATCH no secret", await api.req("PATCH", `/api/projects/${idOf(0)}`, { name: "x" }, as({})));
    for (const [label, body] of [["name blank", { name: "  " }], ["name number", { name: 5 }], ["name null", { name: null }], ["vaultPath number", { vaultPath: 5 }], ["vaultPath null", { vaultPath: null }], ["repoPath blank", { repoPath: " " }], ["repoPath number", { repoPath: 5 }], ["noGateByDesign string", { noGateByDesign: "yes" }], ["noGateByDesign null", { noGateByDesign: null }], ["referenceRepos string", { referenceRepos: "x" }], ["denyGlobs string", { denyGlobs: "x" }], ["denyGlobs blank entry", { denyGlobs: [""] }], ["repos number", { repos: 5 }]]) row(`PATCH ${label}`, await P(idOf(0), body));
    row("PATCH empty body", await P(idOf(0), {}));
    row("PATCH rename", await P(idOf(0), { name: "  renamed a  " }));
    row("PATCH rename the fixture project", await P(ALPHA, { name: "alpha renamed" }));
    row("PATCH human fields", await P(idOf(0), { referenceRepos: [R("repos", "ref1")], noGateByDesign: true, denyGlobs: ["x/**"] }));
    row("PATCH human fields cleared", await P(idOf(0), { referenceRepos: [], noGateByDesign: false, denyGlobs: [] }));
    row("PATCH referenceRepos not a repo", await P(idOf(0), { referenceRepos: [R("outside", "plain")] }));
    for (const [label, body] of [["vault set to a notes dir (refused)", { vaultPath: R("notes", "v1") }], ["vault relative", { vaultPath: "rel" }], ["vault inside the repo", { vaultPath: R("repos", "a", "notes") }], ["vault another project's repo", { vaultPath: R("repos", "b") }], ["vault blank (unbind)", { vaultPath: "  " }]]) row(`PATCH ${label}`, await P(idOf(0), body));
    // vault-only project
    row("PATCH vault-only unbind", await P(idOf(1), { vaultPath: "" }));
    row("PATCH vault-only move the vault alone", await P(idOf(1), { vaultPath: R("notes", "vp") }));
    row("PATCH vault-only rebind to a non-repo", await P(idOf(1), { repoPath: R("outside", "plain") }));
    row("PATCH vault-only rebind to a repo (unpairs)", await P(idOf(1), { repoPath: R("repos", "e") }));
    // rebind
    row("PATCH rebind to a non-repo", await P(idOf(2), { repoPath: R("outside", "plain") }));
    row("PATCH rebind a reserved project", await P(reservedId, { repoPath: R("repos", "moved") }));
    row("PATCH rename a reserved project", await P(reservedId, { name: "Platform Home" }));
    row("PATCH rebind with fixture sessions that hold no live worktree (allowed)",await P(ALPHA, { repoPath: R("repos", "moved") }));
    row("PATCH rebind", await P(idOf(2), { repoPath: R("repos", "moved") }));
    row("POST on the repo just left", await post({ name: "takes the old path", repoPath: R("repos", "b") }));
    row("PATCH rebind onto a path another project holds (same toplevel: allowed)", await P(idOf(2), { repoPath: R("repos", "a") }));
    row("PATCH rebind onto the pinned path whose toplevel moved", await P(idOf(2), { repoPath: R("repos", "pinned"), name: "never stored" }));
    row("GET projects (after the refused rebind)", await api.get("/api/projects"));
    // registry
    const reg = (...keys) => keys.map((k) => ({ key: k, path: R("repos", k) }));
    row("PATCH repos set", await P(idOf(3), { repos: reg("web", "api") }));
    row("PATCH repos echoed (no-op)", await P(idOf(3), { repos: reg("web", "api") }));
    row("PATCH repos with a gate warning", await P(idOf(3), { repos: [{ key: "web", path: R("repos", "web"), gateCommand: "cd web && npm test" }, ...reg("api")] }));
    row("PATCH repos aliasing the primary", await P(idOf(3), { repos: [{ key: "web", path: R("repos", "c") }] }));
    row("PATCH rebind creating an alias with the registry", await P(idOf(3), { repoPath: R("repos", "web") }));
    row("PATCH vault inside a registered repo", await P(idOf(3), { vaultPath: path.join(R("repos", "web"), "docs") }));
    row("PATCH repos emptied", await P(idOf(3), { repos: [] }));
    // an archived project still owns its repo and vault
    const toArchive = await post({ name: "to archive", repoPath: R("repos", "arc"), vaultPath: R("repos", "arcv") });
    row("POST a project to archive", toArchive);
    if (toArchive.status !== 201) throw new Error("the project to archive was not created");
    const archived = await api.del(`/api/projects/${toArchive.json.id}`);
    rows.push([`DELETE archive it -> ${archived.status}`, ""]);
    row("POST vault is an archived project's repo", await post({ name: "x", vaultPath: R("repos", "arc") }));
    row("POST repo is an archived project's vault", await post({ name: "x", repoPath: R("repos", "arcv") }));
    row("PATCH vault is an archived project's repo", await P(idOf(0), { vaultPath: R("repos", "arc") }));
    row("GET projects (end)", await api.get("/api/projects"));
  } finally {
    await d.stop();
  }
  return rows;
}

const referenceCmd = defaultDaemonCommand();
console.log(`reference argv: ${JSON.stringify(referenceCmd.map((a) => path.basename(a)))}
candidate argv: ${JSON.stringify(candidateCmd.map((a) => path.basename(a)))}`);
const reference = await drive(referenceCmd);
const candidate = await drive(candidateCmd);
if (process.argv.includes("--perturb-body")) candidate[3][1] += " perturbed";
const result = compareRaw(reference, candidate);
console.log(result.report.join("\n"));
console.log(`compared ${result.total} rows (reference TS daemon vs candidate, same fixture DB, real git repositories): ${result.ok ? "all equal" : "a difference"}`);
if (!result.ok) {
  console.log(result.diff);
  console.log("--- reference rows\n" + rawText(reference));
  console.log("--- candidate rows\n" + rawText(candidate));
  process.exit(1);
}
