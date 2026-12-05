// B1 DB round 1: the schedules and usage-sample tables opened in place after older releases (TS tests schedule-created-by-migration, usage-samples-task-id-migration).
// Pre-migration shape = the daemon's own schema minus the migrated columns (lib/legacy-db.mjs).
import { columnsOf, dropColumns, downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { waitFor } from "../lib/client.mjs";
import { own as S } from "../lib/runner.mjs";

const T = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;
const cols = async (c, p) => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.config.kanbanColumns;
const schedules = async (c) => (await c.api.get("/api/schedules")).json;

export default [
  S("db-legacy-card-policy-waivers-created-at-boot", "method: drop-table. A DB with none of the four card-policy tables gets them at boot with the project-scoped shapes, a waiver can be set, re-set with a new reason, revoked and set again, a retitle records the old title's match, and a further boot keeps the waiver and the match", ["POST /api/tasks/:id/policy-waivers", "DELETE /api/tasks/:id/policy-waivers", "GET /api/tasks/:id/policy"], async (c) => {
    const p = await c.project();
    const target = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(x): policy target" })).json;
    const rule = { id: "p1", name: "p1", match: { types: ["feat"] }, require: [{ kind: "approved-request" }] };
    c.status("(setup) the rule is stored", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: [rule] } } }), 200);
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE card_policy_waivers; DROP TABLE card_policy_matches; DROP TABLE card_policy_waivers_v2; DROP TABLE card_policy_matches_v2");
      db.exec("DELETE FROM app_meta WHERE key IN ('card_policy_matches_v2_backfill_done', 'card_policy_waivers_v2_backfill_done')");
    });
    const shape = (table) => { const db = openRead(c.daemon.loomHome); try { const cols = db.prepare(`PRAGMA table_info(${table})`).all(); return { names: cols.map((x) => x.name).sort(), pk: cols.filter((x) => x.pk > 0).sort((a, b) => a.pk - b.pk).map((x) => x.name), indexes: db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(table).length }; } finally { db.close(); } };
    c.eq("the waivers table exists with its six columns", shape("card_policy_waivers").names, ["created_at", "policy_id", "reason", "requirement_kind", "task_id", "waived_by"]);
    c.eq("the project-scoped waivers table has its seven columns and its key", [shape("card_policy_waivers_v2").names, shape("card_policy_waivers_v2").pk], [["created_at", "policy_id", "project_id", "reason", "requirement_kind", "task_id", "waived_by"], ["task_id", "project_id", "policy_id", "requirement_kind"]]);
    c.eq("the project-scoped matches table has its four columns, its key and no index of its own", [shape("card_policy_matches_v2").names, shape("card_policy_matches_v2").pk, shape("card_policy_matches_v2").indexes], [["policy_id", "project_id", "recorded_at", "task_id"], ["task_id", "project_id", "policy_id"], 0]);
    const policy = async () => (await c.api.get(`/api/tasks/${target.id}/policy`)).json.policy.map((r) => [r.policyId, r.requirement, r.status]);
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { w: db.prepare("SELECT policy_id, requirement_kind, reason FROM card_policy_waivers_v2 WHERE task_id = ?").all(target.id).map((r) => [r.policy_id, r.requirement_kind, r.reason]), m: db.prepare("SELECT policy_id FROM card_policy_matches_v2 WHERE task_id = ? AND project_id = ?").all(target.id, p.id).map((r) => r.policy_id) }; } finally { db.close(); } };
    c.eq("the rule marks the card unmet", await policy(), [["p1", "approved-request", "unmet"]]);
    const waive = (reason) => c.api.post(`/api/tasks/${target.id}/policy-waivers`, { policyId: "p1", requirement: "approved-request", reason });
    c.eq("a waiver is accepted and reads waived", [(await waive("first reason")).status, await policy()], [200, [["p1", "approved-request", "waived"]]]);
    await waive("second reason");
    c.eq("waiving again keeps one row and updates its reason", stored().w, [["p1", "approved-request", "second reason"]]);
    const gone = await c.api.req("DELETE", `/api/tasks/${target.id}/policy-waivers`, { policyId: "p1", requirement: "approved-request" });
    c.eq("revoking removes it and the requirement is unmet again", [gone.json, await policy(), stored().w], [{ ok: true, removed: true }, [["p1", "approved-request", "unmet"]], []]);
    await waive("third reason");
    const ren = await c.api.post(`/api/tasks/${target.id}`, { title: "chore(x): renamed away" });
    c.eq("a retitle is accepted, records the old title's match and the card keeps its policy, waived", [ren.status, stored().m, await policy()], [200, ["p1"], [["p1", "approved-request", "waived"]]]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot keeps the waiver, its reason and the match", [await policy(), stored()], [[["p1", "approved-request", "waived"]], { w: [["p1", "approved-request", "third reason"]], m: ["p1"] }]);
  }),


  S("db-legacy-schedules-created-by-reads-null-not-human", "a schedules table without created_by opens in place: the old schedule keeps its name, cron, kind and enabled flag, its author reads null and is never invented, and a schedule created afterwards records its author", ["GET /api/schedules", "POST /api/schedules"], async (c) => {
    const p = await c.project();
    const agent = await c.agent(p.id);
    const made = await c.api.post("/api/schedules", { agentId: agent.id, cron: "0 2 * * *", name: "Nightly sweep", kind: "manager" });
    c.status("(setup) the schedule is created", made, 201);
    const id = made.json.id;
    c.eq("(setup) a schedule created over REST is authored by a human", (await schedules(c)).find((s) => s.id === id)?.createdBy, "human");
    await downgradeAndBoot(c, (db) => { dropColumns(db, "schedules", ["created_by"]); });
    const old = (await schedules(c)).find((s) => s.id === id);
    c.check("the old schedule is still listed", !!old, JSON.stringify((await schedules(c)).map((s) => s.id)));
    c.eq("its author reads null, never an invented human or agent", old.createdBy, null);
    c.eq("its other fields survive untouched", [old.name, old.agentId, old.cron, old.kind, old.enabled], ["Nightly sweep", agent.id, "0 2 * * *", "manager", true]);
    const again = await c.api.post("/api/schedules", { agentId: agent.id, cron: "30 3 * * *", name: "After" });
    c.eq("a schedule created afterwards records its author", [again.status, (await schedules(c)).find((s) => s.id === again.json.id)?.createdBy], [201, "human"]);
    await downgradeAndBoot(c, () => {});
    const cols = (() => { const db = openRead(c.daemon.loomHome); try { return columnsOf(db, "schedules"); } finally { db.close(); } })();
    c.eq("a further boot keeps created_by once and the legacy author still null", [cols.filter((n) => n === "created_by").length, (await schedules(c)).find((s) => s.id === id)?.createdBy], [1, null]);
  }),

  S("db-legacy-usage-samples-task-id-column-and-index", "a usage-samples table without task_id opens in place: the old sample keeps its numbers with a null task, the task index exists once on the right table, and a further boot adds neither twice", ["usage samples"], async (c) => {
    const p = await c.project();
    const sid = c.uniq("usage-session");
    const fresh = (() => { const db = openRead(c.daemon.loomHome); try { return [columnsOf(db, "session_usage_samples").includes("task_id"), db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_samples_task'").all().map((r) => r.tbl_name)]; } finally { db.close(); } })();
    c.eq("a fresh install already has the task column and its index on the samples table", fresh, [true, ["session_usage_samples"]]);
    await downgradeAndBoot(c, (db) => {
      db.prepare("INSERT INTO session_usage_samples (id, session_id, project_id, agent_id, model, ts, input_tokens, output_tokens, cost_usd, task_id) VALUES (?,?,?,?,?,?,?,?,?,?)").run("legacy-sample", sid, p.id, null, "claude-sonnet-5", "2026-03-01T00:00:00.000Z", 100, 50, 0.5, "will-be-dropped");
      dropColumns(db, "session_usage_samples", ["task_id"]);
    });
    const read = () => {
      const db = openRead(c.daemon.loomHome);
      try {
        return {
          sample: db.prepare("SELECT * FROM session_usage_samples WHERE id = 'legacy-sample'").get(),
          cols: columnsOf(db, "session_usage_samples").filter((n) => n === "task_id").length,
          idx: db.prepare("SELECT name, tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_usage_samples_task'").all(),
        };
      } finally { db.close(); }
    };
    const r1 = read();
    c.eq("the old sample survived with its numbers and a null task", [r1.sample?.input_tokens, r1.sample?.output_tokens, r1.sample?.cost_usd, r1.sample?.task_id], [100, 50, 0.5, null]);
    c.eq("the task index exists exactly once, on the samples table", r1.idx.map((i) => i.tbl_name), ["session_usage_samples"]);
    c.eq("the column was added back exactly once", r1.cols, 1);
    await downgradeAndBoot(c, () => {});
    const r2 = read();
    c.eq("a further boot adds neither the column nor the index twice and keeps the sample", [r2.cols, r2.idx.length, r2.sample?.input_tokens, r2.sample?.task_id], [1, 1, 100, null]);
  }),

  S("db-legacy-human-hold-column-migrates-to-held-once", "a board with a humanHold or roleless blocked column is migrated at the first boot over it: its cards become held by a human in the ready lane, the column leaves the stored layout, an untouched board is not rewritten, and the one-shot marker stops a later boot from moving more", ["GET /api/projects", "GET /api/tasks/:id"], async (c) => {
    const L = (extra) => [{ key: "backlog", label: "Backlog", role: "defaultLanding" }, ...extra, { key: "todo", label: "To Do", role: "workReady" }, { key: "done", label: "Done", role: "terminal" }];
    const override = await c.project(c.uniq("ov"));
    const legacy = await c.project(c.uniq("lg"));
    const clean = await c.project(c.uniq("cl"));
    const empty = await c.project(c.uniq("em"));
    const roleless = await c.project(c.uniq("rl"));
    const card = async (p, title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, body: "" })).json;
    const gated = await card(override, "gated card");
    const blockedLegacy = await card(legacy, "legacy blocked card");
    const ordinary = await card(clean, "ordinary card");
    const blockedRoleless = await card(roleless, "roleless blocked card");
    await downgradeAndBoot(c, (db) => {
      const cfg = db.prepare("UPDATE projects SET config_json = ? WHERE id = ?");
      cfg.run(JSON.stringify({ kanbanColumns: L([{ key: "gated", label: "Gated (Human)", role: "humanHold" }]) }), override.id);
      cfg.run(JSON.stringify({ kanbanColumns: L([{ key: "gated", label: "Gated (Human)", role: "humanHold" }]) }), empty.id);
      cfg.run(JSON.stringify({ kanbanColumns: L([{ key: "blocked", label: "Blocked" }]) }), roleless.id);
      const mv = db.prepare("UPDATE tasks SET column_key = ? WHERE id = ?");
      mv.run("gated", gated.id);
      mv.run("blocked", blockedLegacy.id);
      mv.run("blocked", blockedRoleless.id);
      db.prepare("DELETE FROM app_meta WHERE key = 'tasks.humanHoldToHeldMigration'").run();
    });
    const g = await T(c, gated.id);
    c.eq("a card on a humanHold column is held by a human and moved to the ready lane", [g.held, g.heldBy, g.columnKey], [true, "human", "todo"]);
    c.eq("that column leaves the stored layout and the others stay", (await cols(c, override)).map((x) => x.key), ["backlog", "todo", "done"]);
    const lg = await T(c, blockedLegacy.id);
    c.eq("a card on the legacy blocked key of a board with no stored layout is held and moved to the ready lane", [lg.held, lg.heldBy, lg.columnKey], [true, "human", "todo"]);
    c.eq("and no layout was written for that board", await cols(c, legacy), undefined);
    const o = await T(c, ordinary.id);
    c.eq("an untouched card stays as it was and its board gets no layout", [o.held, o.columnKey, await cols(c, clean)], [false, "backlog", undefined]);
    c.eq("a humanHold column with no cards is still dropped", (await cols(c, empty)).map((x) => x.key), ["backlog", "todo", "done"]);
    const rl = await T(c, blockedRoleless.id);
    c.eq("a roleless blocked column is matched by its key: its card is held and moved, and the column is dropped", [rl.held, rl.columnKey, (await cols(c, roleless)).map((x) => x.key)], [true, "todo", ["backlog", "todo", "done"]]);

    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE tasks SET column_key = 'blocked', held = 0, held_by = NULL WHERE id = ?").run(blockedLegacy.id); });
    const again = await T(c, blockedLegacy.id);
    c.eq("a later boot with the marker present moves nothing: the card put back on blocked stays there", [again.columnKey, again.held], ["blocked", false]);
  }),

  S("db-legacy-card-policy-sticky-matches-and-waivers-carry-over", "card-policy matches and waivers recorded in the pre-project-scope tables are carried once into the project-scoped ones: a retitled card keeps its sticky policy and its waiver, a row with no card is not carried, a retitle after the upgrade records its own match, and a further boot keeps everything", ["GET /api/tasks/:id/policy", "PATCH /api/projects/:id/config"], async (c) => {
    const p = await c.project();
    const mk = async (title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title })).json;
    const rule = (id, type) => ({ id, name: id, match: { types: [type] }, require: [{ kind: "approved-request" }] });
    c.status("(setup) two rules are stored", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: [rule("p1", "feat"), rule("p2", "docs")] } } }), 200);
    const sticky = await mk("chore(x): retitled long ago");
    const waived = await mk("chore(x): retitled and waived");
    const live = await mk("docs(x): matches p2 now");
    const policy = async (id) => (await c.api.get(`/api/tasks/${id}`)).status === 200 ? (await c.api.get(`/api/tasks/${id}/policy`)).json.policy.map((r) => [r.policyId, r.requirement, r.status]) : null;
    c.eq("(setup) a chore card has no policy rows before the legacy rows exist", await policy(sticky.id), []);
    const when = "2026-03-01T00:00:00.000Z";
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE card_policy_matches_v2; DROP TABLE card_policy_waivers_v2; DELETE FROM card_policy_matches; DELETE FROM card_policy_waivers; DELETE FROM app_meta WHERE key IN ('card_policy_matches_v2_backfill_done', 'card_policy_waivers_v2_backfill_done')");
      const m = db.prepare("INSERT INTO card_policy_matches (task_id, policy_id, recorded_at) VALUES (?,?,?)");
      m.run(sticky.id, "p1", when);
      m.run(waived.id, "p1", when);
      m.run("orphan-task", "p1", when);
      db.prepare("INSERT INTO card_policy_waivers (task_id, policy_id, requirement_kind, reason, waived_by, created_at) VALUES (?,?,?,?,?,?)").run(waived.id, "p1", "approved-request", "owner approved long ago", "human", when);
    });
    c.eq("a card retitled before the upgrade keeps its sticky policy, unmet", await policy(sticky.id), [["p1", "approved-request", "unmet"]]);
    c.eq("a legacy waiver carries over and the requirement reads waived", await policy(waived.id), [["p1", "approved-request", "waived"]]);
    c.eq("a card that never had a sticky match gets none from the migration", await policy(live.id), [["p2", "approved-request", "unmet"]]);
    const stored = () => { const db = openRead(c.daemon.loomHome); try { return { m: db.prepare("SELECT task_id, project_id, policy_id FROM card_policy_matches_v2 ORDER BY task_id").all().map((r) => [r.task_id, r.project_id, r.policy_id]), w: db.prepare("SELECT task_id, project_id, policy_id, requirement_kind, reason FROM card_policy_waivers_v2").all().map((r) => [r.task_id, r.project_id, r.policy_id, r.requirement_kind, r.reason]) }; } finally { db.close(); } };
    const s1 = stored();
    c.eq("the project-scoped rows are exactly the carried ones, under the card's own project, and the row with no card was dropped", [s1.m, s1.w], [[[sticky.id, p.id, "p1"], [waived.id, p.id, "p1"]].sort(), [[waived.id, p.id, "p1", "approved-request", "owner approved long ago"]]]);
    const ren = await c.api.post(`/api/tasks/${live.id}`, { title: "chore(x): renamed away from docs" });
    c.eq("a retitle after the upgrade is accepted and the card keeps the policy of its old title", [ren.status, await policy(live.id)], [200, [["p2", "approved-request", "unmet"]]]);
    await downgradeAndBoot(c, () => {});
    c.eq("a further boot keeps the carried rows and the new one", [await policy(sticky.id), await policy(waived.id), await policy(live.id)], [[["p1", "approved-request", "unmet"]], [["p1", "approved-request", "waived"]], [["p2", "approved-request", "unmet"]]]);
    c.eq("and does not carry the legacy rows a second time", stored().m.filter((r) => r[0] === sticky.id).length, 1);
  }),

  S("db-legacy-companion-messages-gain-conversations-at-boot", "companion messages written before conversations existed get conversation 1 at boot: the column and its index are added back, every old row reads 1, and one open conversation per session starts at that session's earliest message", ["companion tables"], async (c) => {
    const p = await c.project();
    const s1 = await c.session((await c.agent(p.id)).id);
    const s2 = await c.session((await c.agent(p.id)).id);
    const rows = [[s1.id, "2026-02-02T10:00:00.000Z", "second"], [s1.id, "2026-02-01T09:00:00.000Z", "first"], [s2.id, "2026-02-03T08:00:00.000Z", "only"]];
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP INDEX idx_companion_messages_conversation; DROP TABLE companion_conversations");
      db.exec("DELETE FROM companion_messages");
      dropColumns(db, "companion_messages", ["conversation_seq"]);
      const ins = db.prepare("INSERT INTO companion_messages (id, session_id, channel, chat_id, author, text, created_at) VALUES (?,?,?,?,?,?,?)");
      rows.forEach(([sid, at, text], i) => ins.run(`legacy-${i}`, sid, "telegram", "1", i === 0 ? "companion" : "user", text, at));
    });
    const db = openRead(c.daemon.loomHome);
    try {
      c.eq("the column is back and every legacy row reads conversation 1", [columnsOf(db, "companion_messages").filter((n) => n === "conversation_seq").length, db.prepare("SELECT conversation_seq AS s FROM companion_messages ORDER BY id").all().map((r) => r.s)], [1, [1, 1, 1]]);
      c.eq("its index exists again", db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = 'idx_companion_messages_conversation'").all().map((r) => r.tbl_name), ["companion_messages"]);
      const conv = db.prepare("SELECT session_id, seq, started_at, ended_at FROM companion_conversations ORDER BY session_id").all().map((r) => [r.session_id, r.seq, r.started_at, r.ended_at]);
      c.eq("one open conversation 1 per session with messages, started at that session's earliest message", conv, [[s1.id, 1, "2026-02-01T09:00:00.000Z", null], [s2.id, 1, "2026-02-03T08:00:00.000Z", null]].sort());
      c.eq("the old messages kept their text, author and time", db.prepare("SELECT text, author, created_at FROM companion_messages ORDER BY id").all().map((r) => [r.text, r.author, r.created_at]), [["second", "companion", "2026-02-02T10:00:00.000Z"], ["first", "user", "2026-02-01T09:00:00.000Z"], ["only", "user", "2026-02-03T08:00:00.000Z"]]);
    } finally { db.close(); }
  }),

  S("db-legacy-event-log-indexes-return-at-boot", "an event log whose worker and kind indexes are missing gets them back at boot, exactly once, over the same rows", ["orchestration events"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    const count = () => { const db = openRead(c.daemon.loomHome); try { return { rows: db.prepare("SELECT count(*) AS n FROM orchestration_events").get().n, idx: db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'orchestration_events' AND name IN ('idx_orch_events_worker', 'idx_orch_events_kind', 'idx_orch_events_mgr') ORDER BY name").all().map((r) => r.name) }; } finally { db.close(); } };
    await downgradeAndBoot(c, () => {});
    const before = count();
    c.eq("(control) all three indexes exist on a normal boot and the log has rows", [before.idx, before.rows > 0], [["idx_orch_events_kind", "idx_orch_events_mgr", "idx_orch_events_worker"], true]);
    await downgradeAndBoot(c, (db) => { db.exec("DROP INDEX idx_orch_events_worker; DROP INDEX idx_orch_events_kind"); });
    const after = count();
    c.eq("the two dropped indexes are back and the third was never touched", after.idx, before.idx);
    c.eq("and the log kept every row it had (the boot only appends its own)", after.rows >= before.rows, true);
    void w;
  }),

  S("db-legacy-capability-rows-are-rewritten-only-when-pristine", "at boot a github capability row still on the old npx shape moves to the managed binary, an image-gen row on the old npx shape moves to the pinned npm install, a hand-customised or differently-kinded row is left byte for byte as it was, and a second boot changes nothing", ["GET /api/capabilities"], async (c) => {
    const rows = () => { const db = openRead(c.daemon.loomHome); try { return Object.fromEntries(db.prepare("SELECT slug, kind, provision_json, name, requires_connection, secret_env_var, tool_allowlist_json FROM capability_defs WHERE slug IN ('github','image-gen')").all().map((r) => [r.slug, { ...r }])); } finally { db.close(); } };
    const seeded = rows();
    c.eq("(control) a fresh boot seeds both rows on their current kinds", [seeded.github?.kind, seeded["image-gen"]?.kind], ["github-binary", "npm-pinned"]);
    const legacyGh = JSON.stringify({ kind: "bundled", command: "npx", args: ["-y", "@modelcontextprotocol/server-github"] });
    const legacyImg = JSON.stringify({ kind: "bundled", command: "npx", args: ["-y", "mcp-imagenate@0.2.1"], outputDirEnvVar: "NANO_BANANA_OUTPUT_DIR" });
    await downgradeAndBoot(c, (db) => {
      const set = db.prepare("UPDATE capability_defs SET kind = ?, provision_json = ? WHERE slug = ?");
      set.run("bundled", legacyGh, "github");
      set.run("bundled", legacyImg, "image-gen");
    });
    const migrated = rows();
    const gh = JSON.parse(migrated.github.provision_json);
    const img = JSON.parse(migrated["image-gen"].provision_json);
    c.eq("the github row is on the managed binary kind, pinned to the current version", [migrated.github.kind, gh.kind, gh.version], ["github-binary", "github-binary", JSON.parse(seeded.github.provision_json).version]);
    c.eq("and its other fields are unchanged", [migrated.github.name, migrated.github.requires_connection, migrated.github.secret_env_var, migrated.github.tool_allowlist_json], [seeded.github.name, seeded.github.requires_connection, seeded.github.secret_env_var, seeded.github.tool_allowlist_json]);
    c.eq("the image-gen row is on the pinned npm kind with the current pin and keeps its output-dir variable", [migrated["image-gen"].kind, img.kind, img.package, img.version, img.outputDirEnvVar], ["npm-pinned", "npm-pinned", "mcp-imagenate", JSON.parse(seeded["image-gen"].provision_json).version, "NANO_BANANA_OUTPUT_DIR"]);
    c.eq("a migrated row is byte for byte what a fresh seed writes", [migrated.github.provision_json, migrated["image-gen"].provision_json], [seeded.github.provision_json, seeded["image-gen"].provision_json]);

    const custom = JSON.stringify({ kind: "bundled", command: "/usr/local/bin/my-custom-mcp", args: [] });
    const asCommand = JSON.stringify({ kind: "command", command: "/opt/tools/github-mcp-server", args: ["stdio"] });
    await downgradeAndBoot(c, (db) => {
      const set = db.prepare("UPDATE capability_defs SET kind = ?, provision_json = ? WHERE slug = ?");
      set.run("command", asCommand, "github");
      set.run("bundled", custom, "image-gen");
    });
    const kept = rows();
    c.eq("a github row on another kind and a hand-customised bundled image-gen row are left exactly as the owner had them", [[kept.github.kind, kept.github.provision_json], [kept["image-gen"].kind, kept["image-gen"].provision_json]], [["command", asCommand], ["bundled", custom]]);
    await downgradeAndBoot(c, () => {});
    c.eq("a second boot over them changes nothing", rows(), kept);
  }),

  S("db-legacy-pending-gate-ops-table-and-columns", "a DB with no pending-gate-ops table gets one at boot, a table in its original seven-column shape gains state, project, surfaced and verdict columns with legacy rows read as surfaced and pending, and a row settled before the verdict columns existed keeps its state and reads no verdict", ["boot reconcile"], async (c) => {
    const mgr = await c.manager();
    const dump = () => { const db = openRead(c.daemon.loomHome); try { return { cols: columnsOf(db, "pending_gate_ops"), rows: db.prepare("SELECT op_id, kind, owner_session_id, state, surfaced_pending, project_id, verdict, verdict_payload_json FROM pending_gate_ops ORDER BY op_id").all().map((r) => ({ ...r })) }; } finally { db.close(); } };
    await downgradeAndBoot(c, (db) => { db.exec("DROP TABLE pending_gate_ops"); });
    c.eq("a DB without the table gets it with every column and no rows", [dump().cols.sort(), dump().rows], [["branch", "key", "kind", "op_id", "owner_session_id", "project_id", "started_at", "state", "surfaced_pending", "task_id", "verdict", "verdict_payload_json"], []]);
    const at = "2026-03-01T00:00:00.000Z";
    await downgradeAndBoot(c, (db) => {
      db.exec("DROP TABLE pending_gate_ops");
      db.exec("CREATE TABLE pending_gate_ops (op_id TEXT PRIMARY KEY, kind TEXT NOT NULL, key TEXT NOT NULL, owner_session_id TEXT NOT NULL, task_id TEXT, branch TEXT, started_at TEXT NOT NULL)");
      db.prepare("INSERT INTO pending_gate_ops (op_id, kind, key, owner_session_id, task_id, branch, started_at) VALUES (?,?,?,?,?,?,?)").run("legacy-op", "merge", "merge:legacy-worker", mgr.sess.id, null, "loom/legacy", at);
    });
    // the restart sweep runs after the daemon is already answering, so wait for its outcome instead of reading the row mid-boot
    await waitFor(() => dump().rows.find((r) => r.op_id === "legacy-op")?.state !== "pending", { what: "the restart sweep to settle the legacy op", timeoutMs: 30000 }).catch(() => null);
    const d1 = dump();
    const legacy = d1.rows.find((r) => r.op_id === "legacy-op");
    c.eq("the seven-column table gained all five columns", d1.cols.filter((n) => ["project_id", "state", "surfaced_pending", "verdict", "verdict_payload_json"].includes(n)).sort(), ["project_id", "state", "surfaced_pending", "verdict", "verdict_payload_json"]);
    c.eq("the legacy row was read as surfaced and pending, so the restart sweep orphaned it (kept, not deleted), with no project and no verdict", [legacy?.state, legacy?.surfaced_pending, legacy?.project_id, legacy?.verdict, legacy?.verdict_payload_json], ["orphaned-by-restart", 1, null, null, null]);
    await downgradeAndBoot(c, (db) => {
      db.prepare("UPDATE pending_gate_ops SET state = 'settled', verdict = 'pass', verdict_payload_json = '{}' WHERE op_id = 'legacy-op'").run();
      db.prepare("INSERT INTO pending_gate_ops (op_id, kind, key, owner_session_id, task_id, branch, started_at, state, surfaced_pending, project_id) VALUES (?,?,?,?,?,?,?,?,?,?)").run("settled-op", "gate", "gate:legacy-worker", mgr.sess.id, null, "loom/legacy", at, "settled", 1, null);
      db.exec("ALTER TABLE pending_gate_ops DROP COLUMN verdict; ALTER TABLE pending_gate_ops DROP COLUMN verdict_payload_json");
    });
    const d2 = dump();
    const settled = d2.rows.find((r) => r.op_id === "settled-op");
    c.eq("a row settled before the verdict columns existed keeps its state and reads no verdict, and its sibling's too", [settled?.state, settled?.verdict, settled?.verdict_payload_json, d2.rows.find((r) => r.op_id === "legacy-op")?.verdict], ["settled", null, null, null]);
    c.eq("the verdict columns are back once each", ["verdict", "verdict_payload_json"].map((n) => d2.cols.filter((x) => x === n).length), [1, 1]);
  }),
];
