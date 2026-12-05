// Builds the P2(b) slice fixture: a loom.db written by the reference TS daemon in a hermetic LOOM_HOME.
// Usage: node judge/tools/slice-fixture.mjs [outDir]   (default judge/fixtures/slice)
// Never touches a real ~/.loom: the daemon runs in a temp LOOM_HOME with the fake claude, and only that DB is copied out.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { DaemonProcess, JUDGE_ROOT } from "../lib/daemon.mjs";
import { Api, McpClient, waitFor } from "../lib/client.mjs";
import { gitRepo, must, startSession } from "./slice-lib.mjs";
import { refuseUnknownFlags } from "../mutants/script-args.mjs";

refuseUnknownFlags(process.argv.slice(2), { positional: true, usage: "usage: node judge/tools/slice-fixture.mjs [outDir] [--help]" });

const outDir = path.resolve(process.argv[2] ?? path.join(JUDGE_ROOT, "fixtures", "slice"));

const repos = [];
const d = await new DaemonProcess().start();
try {
  const api = new Api(d);
  const mk = async (name, extra = {}) => {
    const repoPath = gitRepo(); repos.push(repoPath);
    return must(await api.post("/api/projects", { name, repoPath, ...extra }), 201, `project ${name}`);
  };
  const alpha = await mk("slice-alpha");
  const beta = await mk("slice-beta");
  // beta's layout is stored with a renamed column, three optional column keys and a column with no role, so the board route's config resolution is exercised beyond the platform default
  const cols = (await api.get(`/api/projects/${beta.id}/board`)).json.columns;
  const layout = cols.map((c) => (c.key === "review" ? { ...c, label: "Needs Review" } : c.key === "todo" ? { ...c, accentColor: "#3b82f6", wipLimit: 5, excludeFromIdleWatchdog: true } : c));
  layout.splice(5, 0, { key: "qa", label: "QA" }); // a column with no role
  must(await api.put(`/api/projects/${beta.id}/columns`, { columns: layout, baseKeys: cols.map((c) => c.key) }), 200, "columns");

  const agentA = must(await api.post(`/api/projects/${alpha.id}/agents`, { name: "slice-agent-a" }), 201, "agent a");
  const agentB = must(await api.post(`/api/projects/${beta.id}/agents`, { name: "slice-agent-b" }), 201, "agent b");
  const sessA = await startSession(d, api, agentA.id);
  const sessB = await startSession(d, api, agentB.id);

  const mcp = new McpClient(sessA.boot.mcpServers["loom-tasks"], sessA.boot.mcpToken);
  await mcp.init();
  const create = async (args) => { const r = await mcp.call("tasks_create", args); if (r.isError || !r.data?.id) throw new Error(`tasks_create: ${JSON.stringify(r.data)}`); return r.data; };
  const epic = await create({ title: "feat(slice): epic card", body: "Epic body.\nSecond line with unicode: café ✓", priority: "p1" });
  const child1 = await create({ title: "feat(slice): child one", body: "Child one body.", parentId: epic.id, priority: "p2" });
  await create({ title: "fix(slice): child two", body: "", parentId: epic.id, priority: "p3" });
  const blocker = await create({ title: "chore(slice): blocker", body: "Blocks the dependent.", priority: "p0" });
  const dependent = await create({ title: "docs(slice): dependent", body: "Waits on the blocker.", blockedBy: [blocker.id], priority: "p2" });
  const related = await create({ title: "test(slice): related", body: "Related to child one.", relatedTo: [child1.id] });
  for (const t of [blocker, dependent, related]) must(await api.post(`/api/tasks/${t.id}`, { columnKey: "todo" }), 200, "move to todo");
  const finished = await create({ title: "feat(slice): finished card", body: "A done card keeps its body off the board route.", priority: "p2" });
  must(await api.post(`/api/tasks/${finished.id}`, { columnKey: "done" }), 200, "move to done");
  must(await api.post(`/api/tasks/${child1.id}`, { columnKey: "in_progress", held: true }), 200, "hold child one");
  // a card on the other project, to prove scoping
  must(await api.post(`/api/projects/${beta.id}/tasks`, { title: "feat(slice): beta card", body: "Beta body." }), 201, "beta task");

  // let both engines exit on their own: a session still live at shutdown is resumed (or archived) by the reference daemon's boot reconcile,
  // and a stop through the API archives it; either would rewrite the rows the comparison reads
  for (const s of [sessA, sessB]) must(await api.post(`/api/sessions/${s.id}/input`, { text: "FAKE:EXIT 0" }), 200, "exit the engine");
  await waitFor(async () => (await api.get("/api/sessions")).json.every((s) => s.processState === "exited"), { what: "sessions exited" });

  fs.mkdirSync(outDir, { recursive: true });
  const ids = { alphaProjectId: alpha.id, betaProjectId: beta.id, alphaSessionId: sessA.id, alphaAgentId: agentA.id, epicTaskId: epic.id, childTaskId: child1.id, finishedTaskId: finished.id, blockedTaskTitle: "docs(slice): dependent" };
  fs.writeFileSync(path.join(outDir, "ids.json"), JSON.stringify(ids, null, 2) + "\n");
} finally {
  await d.stop({ keep: true });
}
// fold the WAL into the main file and leave a single self-contained DB, then copy only that file out of the hermetic home
const src = path.join(d.loomHome, "loom.db");
const Database = createRequire(path.join(JUDGE_ROOT, "..", "packages", "daemon", "package.json"))("better-sqlite3");
const db = new Database(src);
// the daemon archives a plain session once its engine exits; the list route reads only unarchived rows, so the two sessions are un-archived
// here (the one post-processing step: every other row is exactly what the reference daemon wrote)
// and marked dead, which is the state the reference daemon's boot reconcile writes for them anyway (no transcript exists in the sandbox)
db.prepare("UPDATE sessions SET archived_at = NULL, resumability = 'dead' WHERE process_state = 'exited'").run();
// the daemon recorded absolute temp paths under the host user's profile: rewrite that prefix (raw, JSON-escaped, any case) to a path that exists on no host, so no host identity ships
const tmp = os.tmpdir();
const prefixes = [...new Set([tmp, tmp.replaceAll("\\", "\\\\")].flatMap((p) => [p, p.toLowerCase()]))];
for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' AND name NOT GLOB '*_fts*'").all()) {
  for (const col of db.prepare(`PRAGMA table_info("${name}")`).all().filter((c) => /TEXT|CHAR|CLOB|^$/i.test(c.type))) {
    for (const p of prefixes) db.prepare(`UPDATE "${name}" SET "${col.name}" = replace("${col.name}", ?, '/nonexistent/loom-fixture') WHERE typeof("${col.name}") = 'text' AND "${col.name}" LIKE ? ESCAPE '!'`).run(p, `%${p.replace(/[!%_]/g, "!$&")}%`);
  }
}
db.pragma("wal_checkpoint(TRUNCATE)");
db.pragma("journal_mode = DELETE");
db.exec("VACUUM"); // drop freed pages that still hold the old paths
fs.writeFileSync(path.join(outDir, "schema.sql"), db.prepare("SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' AND name NOT GLOB '*_fts_*' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END, rowid").all().map((r) => r.sql + ";").join("\n") + "\n");
db.close();
fs.copyFileSync(src, path.join(outDir, "loom.db"));
// a build that leaves the host user name in any shipped byte fails here
const user = os.userInfo().username;
for (const f of ["loom.db", "schema.sql", "ids.json"]) {
  const bytes = fs.readFileSync(path.join(outDir, f));
  for (const needle of [user, "/home/", "Users\\"]) if (bytes.includes(Buffer.from(needle, "utf8")) || bytes.includes(Buffer.from(needle, "utf16le"))) throw new Error(`${f} still contains ${needle === user ? "the host user name" : needle}`);
}
fs.rmSync(d.root, { recursive: true, force: true });
for (const r of repos) fs.rmSync(r, { recursive: true, force: true });
console.log(`fixture written to ${outDir}`);
