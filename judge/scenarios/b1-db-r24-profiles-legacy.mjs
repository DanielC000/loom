// B1 DB round 24, the pre-rename database and the bundled profiles (TS test profiles, sections (a) and (c)): a database that still has the `topics` table and a `profiles` table with a `startup_prompt` column opens in place (topics become agents, the prompt column becomes description, the agent gets a null profile), a second boot changes nothing, and the bundled profiles are seeded once with their roles and opt-in flags.
// HAND-WRITTEN legacy fixture (the TS test's own shape, nothing else): the judge deletes the stopped daemon's database and writes a new file holding only those two tables with one synthetic row each, so every other table is created by the daemon's own boot. Provenance: the CREATE statements are the TS test's own.
// Not asserted: the profile resolver (sections (b) and (d), pure functions of the shared crate), the validator (section bonus) and the capability and connection grants.
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { columnsOf, openRead } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";

const sqlite = createRequire(import.meta.url)("node:sqlite");
const tablesOf = (db) => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name));
const named = (list, flag) => list.filter((p) => p[flag] === true).map((p) => p.name).sort();

export default [
  own("db-a-database-with-the-old-topics-table-and-startup-prompt-column-opens-in-place-and-the-bundled-profiles-seed-once", "a database holding only an old topics table and a profiles table with a startup_prompt column opens in place with the topic as an agent, the prompt as the profile's description and a null profile on the agent, a second boot changes nothing, and the bundled profiles carry their roles and opt-in flags without duplicates", ["GET /api/profiles"], async (c) => {
    await c.daemon.stop({ keep: true });
    const file = path.join(c.daemon.loomHome, "loom.db");
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${file}${suffix}`, { force: true });
    const old = new sqlite.DatabaseSync(file);
    try {
      old.exec("CREATE TABLE topics (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, startup_prompt TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);");
      old.prepare("INSERT INTO topics (id,project_id,name,startup_prompt,position) VALUES (?,?,?,?,?)").run("legacyAgent", "pLegacy", "Legacy", "legacy prompt", 0);
      old.exec("CREATE TABLE profiles (id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT, startup_prompt TEXT NOT NULL DEFAULT '', allow_delta TEXT NOT NULL DEFAULT '[]', skills TEXT, model TEXT, icon TEXT);");
      old.prepare("INSERT INTO profiles (id,name,role,startup_prompt) VALUES (?,?,?,?)").run("legacyProf", "LegacyRig", "worker", "old prompt text");
      const names = tablesOf(old);
      c.eq("setup (PLANTED): the new database file holds topics and no agents table (TS L45)", [names.has("topics"), names.has("agents")], [true, false]);
    } finally { old.close(); }
    await c.daemon.start();

    const read = () => { const db = openRead(c.daemon.loomHome); try { return { tables: tablesOf(db), agentCols: columnsOf(db, "agents"), profileCols: columnsOf(db, "profiles"), agents: db.prepare("SELECT id, name, startup_prompt AS prompt, profile_id AS profileId FROM agents WHERE id = ?").all("legacyAgent").map((r) => ({ ...r })), profile: db.prepare("SELECT description FROM profiles WHERE id = ?").get("legacyProf")?.description ?? null }; } finally { db.close(); } };
    const first = read();
    c.eq("(a) the topics table became agents and the profiles table is still there (TS L63 and L64)", [first.tables.has("agents"), first.tables.has("topics"), first.tables.has("profiles")], [true, false, true]);
    c.eq("(a) agents gained profile_id and profiles renamed startup_prompt to description (TS L66 to L69)", [first.agentCols.includes("profile_id"), first.profileCols.includes("description"), first.profileCols.includes("startup_prompt")], [true, true, false]);
    c.eq("(a) the legacy profile's prompt moved into description and the legacy topic survived as an agent with a null profile (TS L71, L75 and L77)", [first.profile, first.agents], ["old prompt text", [{ id: "legacyAgent", name: "Legacy", prompt: "legacy prompt", profileId: null }]]);

    const profiles = async () => (await c.api.get("/api/profiles")).json;
    const list = await profiles();
    const byName = new Map(list.map((p) => [p.name, p]));
    c.eq("(c) the bundled roles, the browser rigs and the no-commit rigs being workers (TS L184, L197, L207 and L209)", ["Orchestrator", "Dev", "Bugfix", "Planning & Triage", "Content Strategy", "Platform-lead", "QA Tester", "Web Designer", "Code Reviewer", "Docs & Vault"].map((n) => byName.get(n)?.role ?? null), ["manager", "worker", "worker", null, null, "platform", "worker", "worker", "worker", "worker"]);
    c.eq("(c) only QA Tester and Web Designer are browser rigs and only Code Reviewer and Docs & Vault are no-commit rigs (TS L197 to L211)", [named(list, "browserTesting"), named(list, "noCommit")], [["QA Tester", "Web Designer"], ["Code Reviewer", "Docs & Vault"]]);
    c.eq("(c) the legacy profile is listed with its description", byName.get("LegacyRig")?.description, "old prompt text");

    await c.daemon.restart();
    const again = await profiles();
    const second = read();
    c.eq("(a) a second boot keeps the one agent row and (c) seeds no duplicate profile (TS L81 and L228)", [second.agents.length, again.length, new Set(again.map((p) => p.name)).size], [1, list.length, list.length]);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
