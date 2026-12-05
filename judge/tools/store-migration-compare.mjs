#!/usr/bin/env node
// Usage: node judge/tools/store-migration-compare.mjs [--rust-boot <path to the loom-store `boot` example>] [--ts-db <path to the built TS db.js>] [--fixtures <dir of *.db>] [--keep]
// The P8-1 exit check: boots TWO copies of each of four synthetic databases (fresh; a few migrations old, with data; the oldest shape, every migration-added
// column dropped plus the structural legacy shapes; the pre-rename `topics` era) and of every `*.db` in --fixtures (the older-release shapes the judge's
// db-legacy-* scenarios write, captured with JUDGE_CAPTURE_LEGACY_DB=<dir> while running them against the TS daemon) through the TS `Db` constructor and the Rust
// `Store::boot`, then compares `sqlite_master` byte for byte and a set of data probes. A second Rust boot of the same home must change nothing. A probe that errors fails the run. Needs the TS daemon built (`pnpm build`) and the example built
// (`cargo build -p loom-store --example boot`). Exit 0 = all equal.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dropColumns } from "../lib/legacy-db.mjs";

const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const arg = (name, dflt) => { const i = process.argv.indexOf(name); return i >= 0 ? process.argv[i + 1] : dflt; };
const rustBoot = arg("--rust-boot", path.join(root, "target/debug/examples/boot" + (process.platform === "win32" ? ".exe" : "")));
const fixturesDir = arg("--fixtures", null);
const tsDb = arg("--ts-db", path.join(root, "packages/daemon/dist/db.js"));
let work;
let Db;

const addedColumns = () => {
  const src = fs.readFileSync(path.join(root, "packages/daemon/src/db.ts"), "utf8").replace(/\r\n/g, "\n");
  const tables = { SESSION: "sessions", PROJECT: "projects", AGENT: "agents", PROFILE: "profiles", SCHEDULE: "schedules", RUN: "runs", TASK: "tasks",
    PROJECT_MEMORY: "project_memory", COMPANION_CONFIG: "companion_config", WAKE: "wakes", PENDING_GATE_OPS: "pending_gate_ops",
    COMPANION_MESSAGES: "companion_messages", COMPANION_BINDINGS: "companion_bindings", QUESTION: "questions", CONNECTION: "connections",
    DELIVERED_CREDENTIALS: "delivered_credentials" };
  const out = {};
  for (const [prefix, table] of Object.entries(tables)) {
    const m = new RegExp(`const ${prefix}_ADDED_COLUMNS: Record<string, string> = \\{\\n([\\s\\S]*?)\\n\\};`).exec(src);
    out[table] = [...m[1].matchAll(/^ {2}([a-z_0-9]+): "/gm)].map((x) => x[1]);
  }
  out.orchestration_events = ["seq"];
  out.mcp_call_log = ["attribution", "agent_id", "agent_type"];
  out.capability_defs = ["pass_env_json"];
  out.session_usage_samples = ["task_id"];
  out.mainline_landed_commits = ["worker_landed_tip", "worker_branch"];
  return out;
};

const seed = (db) => db.exec(`
  PRAGMA foreign_keys = OFF;
  INSERT INTO projects (id, name, repo_path, vault_path, created_at) VALUES ('p1','same','/x','/x','t'), ('p2','apart','/r','/v','t');
  INSERT INTO tasks (id, project_id, title, column_key, created_at, updated_at, held, deferred_until_task_id) VALUES
    ('t1','p1','one','todo','t','t',1,'t2'), ('t2','p1','two','todo','t','t',0,'["t3","t4"]'), ('t3','p1','three','todo','t','t',0,NULL);
  INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at, project_id) VALUES ('c-global','g','h','bearer','b','t',NULL), ('c-other','o','h','bearer','b','t','p2');
  INSERT INTO profiles (id, name, connections, capabilities) VALUES ('pr1','prof','["c-global","c-other"]','[{"slug":"s1"},{"slug":"s2","connectionId":"c-other"}]');
  INSERT INTO agents (id, project_id, name, profile_id, connections) VALUES ('a1','p1','agent','pr1','["c-own"]');
  INSERT INTO sessions (id, project_id, agent_id, cwd, created_at, last_activity) VALUES ('s1','p1','a1','/x','t','t');
  INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at) VALUES
    ('h1','p1','["sessionEnv"]','{"sessionEnv":{"K":"secret"}}','{"sessionEnv":{"K":"secret2"}}','human','t');
  INSERT INTO app_meta (key, value, updated_at) VALUES ('companion_home','{"channel":"telegram","chatId":"9"}','t');
  INSERT INTO project_config_history (id, project_id, changed_keys, prior_json, next_json, actor, created_at) VALUES
    ('h2','p1','["orchestration"]','{"orchestration":{"alertWebhook":{"url":" https://hooks.example/x?k=1"}}}','{"orchestration":{"alertWebhook":{"url":"http://host:99999/x"}}}','human','t'),
    ('h3','p1','["sessionEnv"]','"x"','{"sessionEnv":{"K":"abc"}}','human','t');
  INSERT INTO companion_config (session_id, bot_token_blob, allowed_chat_id, channel, chat_scope) VALUES ('s1','b','@chan','telegram','dm');
  INSERT INTO questions (id, session_id, project_id, type, title, state, credential_env_var, secret_blob, answered_at, created_at) VALUES
    ('q1','s1','p1','credential','t','answered','TOKEN','blob','2026-01-03T00:00:00.000Z','c'),
    ('q2','s1','p1','credential','t','pending','TOKEN','blob',NULL,'c'),
    ('q3','s1','p1','notice','t','notice',NULL,NULL,NULL,'c');
  UPDATE questions SET read_at = 'r' WHERE id = 'q3';
  INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at) VALUES
    ('m1','s1','telegram','1','user','a','2026-01-02T00:00:00.000Z'), ('m2','s1','telegram','1','companion','b','2026-01-01T00:00:00.000Z');
  INSERT INTO card_policy_matches (task_id, policy_id, recorded_at) VALUES ('t1','pol','r1'), ('gone','pol','r2');
  INSERT INTO card_policy_waivers (task_id, policy_id, requirement_kind, reason, waived_by, created_at) VALUES ('t1','pol','review','why','human','w');
  INSERT INTO orchestration_events (id, ts, manager_session_id, kind) VALUES ('e1','t','m','k'), ('e2','t','m','k'), ('e3','t','m','k');
  UPDATE orchestration_events SET seq = NULL;`);

const MARKERS = ["task_deferral_edges_backfill_done", "profile_credential_grants_fanout_done", "card_policy_matches_v2_backfill_done", "card_policy_waivers_v2_backfill_done"];
const OLD_COLUMNS = { sessions: ["context_exhausted_at", "forced_plain"], tasks: ["parent_id", "deferred_items"], questions: ["dismissed_at", "attachments_json"], connections: ["api_key_header"], projects: ["vault_only"] };

function makeInputs() {
  const base = path.join(work, "base.db");
  const ts = new Db(base);
  ts.close();
  const inputs = { fresh: null };
  const withData = (name, edit) => {
    const file = path.join(work, `${name}.db`);
    fs.copyFileSync(base, file);
    const db = new DatabaseSync(file);
    try { db.exec("PRAGMA journal_mode = WAL"); seed(db); edit(db); } finally { db.close(); }
    inputs[name] = file;
  };
  withData("few-migrations-old", (db) => {
    for (const [table, cols] of Object.entries(OLD_COLUMNS)) dropColumns(db, table, cols);
    db.exec(`DELETE FROM app_meta WHERE key IN (${MARKERS.map((m) => `'${m}'`).join(",")})`);
  });
  withData("oldest-shape", (db) => {
    db.exec(`DELETE FROM app_meta WHERE key IN (${MARKERS.map((m) => `'${m}'`).join(",")})`);
    db.exec("DROP INDEX IF EXISTS idx_questions_pending_unescalated");
    for (const [table, cols] of Object.entries(addedColumns())) dropColumns(db, table, cols);
    db.exec(`DROP TABLE companion_bindings;
      CREATE TABLE companion_bindings (session_id TEXT PRIMARY KEY, channel TEXT NOT NULL, chat_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT 'dm', created_at TEXT);
      INSERT INTO companion_bindings VALUES ('s9','telegram','42','dm','t');
      DROP INDEX IF EXISTS idx_runs_idempotency;
      CREATE UNIQUE INDEX idx_runs_idempotency ON runs(key_id) WHERE key_id IS NOT NULL;`);
  });
  withData("topics-era", (db) => {
    db.exec(`DROP INDEX IF EXISTS idx_agents_project; DROP INDEX IF EXISTS idx_sessions_agent;
      ALTER TABLE agents RENAME TO topics;
      ALTER TABLE sessions RENAME COLUMN agent_id TO topic_id;
      ALTER TABLE schedules RENAME COLUMN agent_id TO topic_id;
      ALTER TABLE profiles RENAME COLUMN description TO startup_prompt;
      CREATE INDEX idx_topics_project ON topics(project_id);
      CREATE INDEX idx_sessions_topic ON sessions(topic_id);`);
  });
  return inputs;
}

const PROBES = {
  agents: "SELECT id, connections, capabilities FROM agents ORDER BY id",
  tasks: "SELECT id, held, held_by FROM tasks ORDER BY id",
  edges: "SELECT from_task_id, to_task_id, type, gates_deferral FROM task_relations ORDER BY from_task_id, to_task_id",
  projects: "SELECT id, repo_path, vault_path, vault_only FROM projects ORDER BY id",
  history: "SELECT id, prior_json, next_json FROM project_config_history ORDER BY id",
  companionConfig: "SELECT session_id, allowed_chat_id, bindings_seeded FROM companion_config ORDER BY session_id",
  bindings: "SELECT session_id, channel, chat_id FROM companion_bindings ORDER BY session_id",
  questions: "SELECT id, state, dismissed_at FROM questions ORDER BY id",
  deliveredCredentials: "SELECT credential_env_var, secret_blob, source_question_id, delivered_at FROM delivered_credentials ORDER BY source_question_id",
  conversations: "SELECT session_id, seq, started_at, ended_at FROM companion_conversations ORDER BY session_id, seq",
  policyMatches: "SELECT task_id, project_id, policy_id, recorded_at FROM card_policy_matches_v2 ORDER BY task_id, policy_id",
  policyWaivers: "SELECT task_id, project_id, policy_id, requirement_kind, reason, waived_by, created_at FROM card_policy_waivers_v2 ORDER BY task_id, policy_id",
  events: "SELECT id, seq FROM orchestration_events ORDER BY id",
  sequences: "SELECT name, seq FROM sqlite_sequence ORDER BY name",
};
// app_meta VALUES, with the two non-deterministic values masked by KEY NAME only: a marker's stamp, and the `at` field of the fan-out summary.
const SUMMARY_KEY = "profile_credential_grants_fanout_summary";
const metaValue = (key, raw) => {
  if (MARKERS.includes(key)) return "<timestamp>";
  if (key !== SUMMARY_KEY) return raw;
  const { at: _at, ...rest } = JSON.parse(raw);
  return JSON.stringify(rest);
};
const tables = (db) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((t) => t.name);

function dump(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const master = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name").all().map((r) => ({ ...r }));
    const counts = Object.fromEntries(tables(db).map((t) => [t, db.prepare(`SELECT count(*) AS n FROM "${t}"`).get().n]));
    const probes = Object.fromEntries(Object.entries(PROBES).map(([k, q]) => {
      try { return [k, db.prepare(q).all().map((r) => ({ ...r }))]; } catch (e) { throw new Error(`probe ${k} failed on ${path.basename(file)}: ${e.message}`); }
    }));
    probes.appMeta = db.prepare("SELECT key, value FROM app_meta ORDER BY key").all().map((r) => ({ key: r.key, value: metaValue(r.key, r.value) }));
    return { master, counts, probes };
  } finally { db.close(); }
}

const diff = (a, b, label) => {
  const lines = [];
  const walk = (x, y, at) => {
    if (JSON.stringify(x) === JSON.stringify(y)) return;
    if (x && y && typeof x === "object" && typeof y === "object") { for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) walk(x[k], y[k], `${at}.${k}`); return; }
    lines.push(`  ${label} ${at}\n    ts:   ${JSON.stringify(x)}\n    rust: ${JSON.stringify(y)}`);
  };
  walk(a, b, "");
  return lines;
};

const tsBoot = (file) => { new Db(file).close(); };
const rustBootRun = (home) => {
  const r = spawnSync(rustBoot, [home], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`rust boot failed on ${path.basename(home)}: ${r.stderr || r.error}`);
};

let failed = 0;
try {
  work = fs.mkdtempSync(path.join(os.tmpdir(), "store-cmp-"));
  process.env.LOOM_HOME = work;
  process.env.LOOM_TEST = "1";
  ({ Db } = await import(pathToFileURL(tsDb).href));
  const inputs = makeInputs();
  if (fixturesDir) for (const f of fs.readdirSync(fixturesDir).filter((n) => n.endsWith(".db")).sort()) inputs[`fixture ${f}`] = path.join(fixturesDir, f);
  if (fixturesDir && Object.keys(inputs).length === 4) throw new Error(`no *.db fixtures in ${fixturesDir}`);
  let index = 0;
  for (const [name, input] of Object.entries(inputs)) {
    const tsFile = path.join(work, `${index}.ts.db`);
    const rustHome = path.join(work, `${index++}.rust`);
    const rustFile = path.join(rustHome, "loom.db");
    fs.mkdirSync(rustHome);
    for (const f of [tsFile, rustFile]) if (input) fs.copyFileSync(input, f);
    tsBoot(tsFile);
    rustBootRun(rustHome);
    const [expected, actual] = [dump(tsFile), dump(rustFile)];
    rustBootRun(rustHome);
    const [again] = [dump(rustFile)];
    const problems = [...diff(expected, actual, "ts-vs-rust"), ...diff(actual, again, "rust-second-boot")];
    const n = expected.master.length;
    console.log(`${problems.length ? "FAIL" : "PASS"} ${name}: ${n} sqlite_master rows, ${Object.keys(expected.counts).length} tables, ${Object.keys(expected.probes).length} probes, ${problems.length} differences`);
    if (problems.length) { failed++; console.log(problems.slice(0, 40).join("\n")); }
  }
} finally {
  if (work && !process.argv.includes("--keep")) fs.rmSync(work, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
