// REST scenarios. Each is black-box: HTTP in, HTTP out. Goldens pin normalised, contract-shaped bodies.
import { pick } from "../lib/normalize.mjs";
import { S, own } from "../lib/runner.mjs";

export default [
  S("rest-version", "GET /api/version reports a semver string", ["GET /api/version"], async (c) => {
    const r = await c.api.get("/api/version");
    c.status("version", r, 200);
    c.check("version is semver", /^\d+\.\d+\.\d+/.test(r.json?.version), JSON.stringify(r.json));
    c.eq("only the version key", Object.keys(r.json), ["version"]);
  }),

  S("rest-unknown-route-404", "unknown route returns 404 JSON error", ["404 fallthrough"], async (c) => {
    const r = await c.api.get("/api/definitely-not-a-route");
    c.status("unknown GET", r, 404);
    c.golden("body", r.json);
  }),

  S("rest-loopback-write-guard", "writes need the loopback bearer secret; reads do not", ["loopback write guard"], async (c) => {
    const noAuth = await c.api.post("/api/projects", { name: "x" }, { auth: false });
    c.status("write without bearer", noAuth, 401);
    const bad = await c.api.post("/api/projects", { name: "x" }, { auth: false, headers: { authorization: "Bearer wrong" } });
    c.status("write with wrong bearer", bad, 401);
    c.status("read without bearer", await c.api.get("/api/projects"), 200);
    const bogusDelete = await c.api.del("/api/schedules/00000000-0000-4000-8000-000000000000");
    c.status("authenticated write passes the guard", bogusDelete, 200);
  }),

  S("rest-project-create-validation", "project create rejects missing name, non-git and missing repo", ["POST /api/projects (validation)"], async (c) => {
    const noName = await c.api.post("/api/projects", { repoPath: c.makeRepo() });
    c.status("no name", noName, 400);
    const noRepo = await c.api.post("/api/projects", { name: "only-name" });
    c.status("no repoPath/vaultPath", noRepo, 400);
    const notGit = await c.api.post("/api/projects", { name: "n", repoPath: c.daemon.sandboxHome });
    c.status("not a git repo", notGit, 400);
    c.check("error text names the git requirement", /git repo/i.test(notGit.json?.error ?? ""), notGit.text);
  }),

  S("rest-project-lifecycle", "project create/list/archive/restore/delete lifecycle", ["POST /api/projects", "GET /api/projects", "DELETE /api/projects/:id", "GET /api/projects/archived"], async (c) => {
    const p = await c.project("lifecycle-project");
    c.golden("created", pick(p, ["name", "vaultPath", "config", "archivedAt", "reserved", "referenceRepos", "noGateByDesign", "denyGlobs"]));
    c.check("listed", (await c.api.get("/api/projects")).json.some((x) => x.id === p.id));
    c.status("archive", await c.api.del(`/api/projects/${p.id}`), 200);
    c.check("gone from active list", !(await c.api.get("/api/projects")).json.some((x) => x.id === p.id));
    c.check("in archived list", (await c.api.get("/api/projects/archived")).json.some((x) => x.id === p.id));
    c.status("permanent delete", await c.api.del(`/api/projects/${p.id}/permanent`), 200);
    c.check("gone from archived list", !(await c.api.get("/api/projects/archived")).json.some((x) => x.id === p.id));
  }),

  S("rest-agent-crud", "agent create/rename/duplicate-name/delete", ["POST /api/projects/:id/agents", "POST /api/agents/:id", "DELETE /api/agents/:id"], async (c) => {
    const p = await c.project();
    const a = await c.api.post(`/api/projects/${p.id}/agents`, { name: "Alpha", startupPrompt: "hi" });
    c.status("create", a, 201);
    c.golden("created", pick(a.json, ["name", "startupPrompt", "position", "profileId", "endpoint", "ioSchema"]));
    c.status("duplicate name refused", await c.api.post(`/api/projects/${p.id}/agents`, { name: "Alpha" }), 400);
    c.status("missing name refused", await c.api.post(`/api/projects/${p.id}/agents`, {}), 400);
    c.status("unknown project", await c.api.post("/api/projects/00000000-0000-4000-8000-000000000000/agents", { name: "z" }), 404);
    const upd = await c.api.post(`/api/agents/${a.json.id}`, { name: "Beta", startupPrompt: "yo" });
    c.status("update", upd, 200);
    const listed = (await c.api.get(`/api/projects/${p.id}/agents`)).json.find((x) => x.id === a.json.id);
    c.eq("rename+prompt persisted", pick(listed, ["name", "startupPrompt"]), { name: "Beta", startupPrompt: "yo" });
    c.status("delete", await c.api.del(`/api/agents/${a.json.id}`), 200);
    c.check("deleted", !(await c.api.get(`/api/projects/${p.id}/agents`)).json.some((x) => x.id === a.json.id));
  }),

  S("rest-board-defaults", "a fresh project's board has the default columns and roles", ["GET /api/projects/:id/board"], async (c) => {
    const p = await c.project();
    const b = await c.api.get(`/api/projects/${p.id}/board`);
    c.status("board", b, 200);
    c.golden("columns", b.json.columns);
  }),

  S("rest-task-crud", "task create/get/move/validation/delete", ["POST /api/projects/:id/tasks", "GET /api/projects/:id/tasks", "GET /api/tasks/:id", "DELETE /api/tasks/:id"], async (c) => {
    const p = await c.project();
    const t = await c.api.post(`/api/projects/${p.id}/tasks`, { title: "T1", body: "body", priority: "p1" });
    c.status("create", t, 201);
    c.golden("created", pick(t.json, ["title", "body", "columnKey", "priority", "held", "deferred", "parentId", "repoKey", "mergedSha"]));
    c.status("title required", await c.api.post(`/api/projects/${p.id}/tasks`, { body: "x" }), 400);
    c.status("bad priority", await c.api.post(`/api/projects/${p.id}/tasks`, { title: "x", priority: "p9" }), 400);
    const fallback = await c.api.post(`/api/projects/${p.id}/tasks`, { title: "bogus-col", columnKey: "nope" });
    c.eq("unknown column falls back to the landing lane", fallback.json?.columnKey, "backlog");
    const moved = await c.api.post(`/api/tasks/${t.json.id}`, { columnKey: "in_progress" });
    c.status("move", moved, 200);
    c.eq("get shows moved column", (await c.api.get(`/api/tasks/${t.json.id}`)).json?.columnKey, "in_progress");
    const board = (await c.api.get(`/api/projects/${p.id}/tasks`)).json;
    c.check("task list contains both tasks", Array.isArray(board) && board.length === 2, JSON.stringify(board)?.slice(0, 200));
    c.status("delete", await c.api.del(`/api/tasks/${t.json.id}`), 200);
    c.status("get after delete", await c.api.get(`/api/tasks/${t.json.id}`), 404);
  }),

  S("rest-task-relations", "task parent/blockedBy relations are validated and reported", ["task structure"], async (c) => {
    const p = await c.project();
    const parent = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "parent" })).json;
    const child = await c.api.post(`/api/projects/${p.id}/tasks`, { title: "child", parentId: parent.id, blockedBy: [parent.id] });
    c.status("child with parent+blockedBy", child, 201);
    const got = (await c.api.get(`/api/tasks/${child.json.id}`)).json;
    c.eq("parent id reported", got.parent?.id ?? got.parentId, parent.id);
    c.status("dangling parent refused", await c.api.post(`/api/projects/${p.id}/tasks`, { title: "orphan", parentId: "00000000-0000-4000-8000-000000000000" }), 400);
  }),

  own("rest-profiles-seeded","bundled profiles are seeded with stable names and roles", ["GET /api/profiles"], async (c) => {
    const r = await c.api.get("/api/profiles");
    c.status("profiles", r, 200);
    const rows = r.json.map((p) => pick(p, ["name", "role"])).sort((a, b) => a.name.localeCompare(b.name));
    c.golden("name-role", rows);
  }),

  S("rest-profile-crud", "profile create/get/delete round-trip", ["POST /api/profiles", "GET /api/profiles/:id", "DELETE /api/profiles/:id"], async (c) => {
    const name = c.uniq("prof");
    const created = await c.api.post("/api/profiles", { name, role: "worker", description: "judge profile" });
    c.status("create", created, 201);
    c.eq("get returns it", (await c.api.get(`/api/profiles/${created.json.id}`)).json?.name, name);
    c.status("delete", await c.api.del(`/api/profiles/${created.json.id}`), 200);
    c.status("get after delete", await c.api.get(`/api/profiles/${created.json.id}`), 404);
  }),

  S("rest-skills-seeded", "bundled skills are seeded and readable by name", ["GET /api/skills", "GET /api/skills/:name"], async (c) => {
    const r = await c.api.get("/api/skills");
    c.status("skills", r, 200);
    const names = r.json.map((s) => s.name).sort();
    for (const need of ["worker", "orchestrate", "codescape"]) c.check(`bundled skill ${need} present`, names.includes(need), names.join(","));
    const one = await c.api.get("/api/skills/worker");
    c.status("skill by name", one, 200);
    c.check("skill body present", JSON.stringify(one.json).length > 200);
    c.status("unknown skill", await c.api.get("/api/skills/no-such-skill-xyz"), 404);
  }),

  own("rest-platform-config", "platform config resolves defaults and records overrides with history", ["GET/PATCH /api/platform/config", "GET /api/platform/config/history"], async (c) => {
    const before = (await c.api.get("/api/platform/config")).json;
    c.golden("override-empty", before.override);
    c.check("resolved defaults present", before.resolved && typeof before.resolved === "object");
    const bad = await c.api.patch("/api/platform/config", { rateLimit: { defaultBackoffMs: "nope" } });
    c.check("invalid override rejected", bad.status === 400, `${bad.status} ${bad.text.slice(0, 200)}`);
    const hist = await c.api.get("/api/platform/config/history");
    c.status("history", hist, 200);
  }),

  S("rest-project-config-override", "project config PATCH deep-merges, unsets, validates and is history-tracked", ["PATCH /api/projects/:id/config", "GET /api/projects/:id/config/history"], async (c) => {
    const p = await c.project();
    const cfg = async () => (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config;
    const first = await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { commitLogBody: "off" } } });
    c.status("write one key", first, 200);
    c.eq("override stored", (await cfg()).orchestration?.commitLogBody, "off");
    const second = await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { commitTrailers: "off" } } });
    c.status("write a sibling key", second, 200);
    c.eq("deep merge kept the first key", pick((await cfg()).orchestration ?? {}, ["commitLogBody", "commitTrailers"]), { commitLogBody: "off", commitTrailers: "off" });
    c.status("unset removes one path", await c.api.patch(`/api/projects/${p.id}/config`, { unset: ["orchestration.commitLogBody"] }), 200);
    c.eq("unset key gone, sibling kept", pick((await cfg()).orchestration ?? {}, ["commitLogBody", "commitTrailers"]), { commitTrailers: "off" });
    const clash = await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { commitLogBody: "on" } }, unset: ["orchestration.commitLogBody"] });
    c.status("write+unset of the same path is refused", clash, 400);
    c.status("invalid value refused", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { commitLogBody: "banana" } } }), 400);
    c.status("unknown project", await c.api.patch("/api/projects/00000000-0000-4000-8000-000000000000/config", { config: {} }), 404);
    const hist = await c.api.get(`/api/projects/${p.id}/config/history`);
    c.status("history", hist, 200);
    const rows = Array.isArray(hist.json) ? hist.json : hist.json?.entries ?? [];
    c.check("history recorded the writes", rows.length >= 2, JSON.stringify(hist.json)?.slice(0, 200));
  }),

  S("rest-preset-prompts-crud", "preset prompt create/list/delete", ["POST/GET/DELETE /api/preset-prompts"], async (c) => {
    const r = await c.api.post("/api/preset-prompts", { label: c.uniq("preset"), prompt: "say hi" });
    c.status("create", r, 201);
    c.status("blank label refused", await c.api.post("/api/preset-prompts", { label: "", prompt: "x" }), 400);
    const id = r.json?.id;
    c.check("created id", typeof id === "string");
    c.check("listed", (await c.api.get("/api/preset-prompts")).json.some((x) => x.id === id));
    c.status("delete", await c.api.del(`/api/preset-prompts/${id}`), 200);
    c.check("gone", !(await c.api.get("/api/preset-prompts")).json.some((x) => x.id === id));
  }),

  S("rest-schedules-crud", "schedule create/list/delete and unknown-delete is idempotent", ["/api/schedules"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const name = "judge-nightly";
    const r = await c.api.post("/api/schedules", { agentId: a.id, name, cron: "0 3 * * *", prompt: "nightly" });
    c.status("create", r, 201);
    c.golden("created", pick(r.json, ["name", "cron", "enabled", "kind", "prompt", "lastFiredAt", "createdBy"]));
    c.status("invalid cron refused", await c.api.post("/api/schedules", { agentId: a.id, name: "bad", cron: "not a cron" }), 400);
    c.status("missing name refused", await c.api.post("/api/schedules", { agentId: a.id, cron: "0 3 * * *" }), 400);
    c.status("unknown agent", await c.api.post("/api/schedules", { agentId: "00000000-0000-4000-8000-000000000000", name: "z", cron: "0 3 * * *" }), 404);
    c.status("disable", await c.api.post(`/api/schedules/${r.json.id}`, { enabled: false }), 200);
    c.eq("disabled persisted", (await c.api.get("/api/schedules")).json.find((x) => x.id === r.json.id)?.enabled, false);
    c.status("delete", await c.api.del(`/api/schedules/${r.json.id}`), 200);
    c.status("delete unknown id is a no-op", await c.api.del("/api/schedules/00000000-0000-4000-8000-000000000000"), 200);
  }),

  S("rest-git-readonly", "git log/branches read-only views reflect the repo", ["GET /api/projects/:id/git/log", "GET /api/projects/:id/git/branches"], async (c) => {
    const p = await c.project();
    const log = await c.api.get(`/api/projects/${p.id}/git/log`);
    c.status("log", log, 200);
    c.eq("one commit named init", log.json.map((x) => x.message), ["init"]);
    c.golden("log-shape", log.json.map((x) => Object.keys(x).sort()));
    const br = await c.api.get(`/api/projects/${p.id}/git/branches`);
    c.status("branches", br, 200);
    c.eq("no worker branches", br.json.worker, []);
    c.check("current branch reported", typeof br.json.current === "string" && br.json.all.includes(br.json.current));
  }),

  own("rest-orchestration-status", "orchestration status and gate queue report an idle fresh daemon", ["GET /api/orchestration/status", "GET /api/gates/active"], async (c) => {
    c.golden("status", (await c.api.get("/api/orchestration/status")).json);
    const g = (await c.api.get("/api/gates/active")).json;
    c.eq("gate queue empty", pick(g, ["activeCount", "queuedCount", "gates"]), { activeCount: 0, queuedCount: 0, gates: [] });
    c.check("gate cap is a positive int", Number.isInteger(g.cap) && g.cap > 0);
  }),

  S("rest-vault-write-read", "vault file write/read/list round trip within the project vault", ["GET/POST/DELETE /api/projects/:id/vault*"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(c.uniq("vault"), { repoPath: c.makeRepo(), vaultPath: vault });
    const w = await c.api.post(`/api/projects/${p.id}/vault/file`, { path: "notes/hello.md", content: "# hello\n" });
    c.eq("write accepted and committed to the vault", [w.status, w.json], [200, { ok: true, path: "notes/hello.md", committed: true }]);
    const rd = await c.api.get(`/api/projects/${p.id}/vault/file?path=${encodeURIComponent("notes/hello.md")}`);
    c.status("read back", rd, 200);
    c.check("content round-trips", JSON.stringify(rd.json).includes("# hello"), rd.text.slice(0, 200));
    const esc = await c.api.post(`/api/projects/${p.id}/vault/file`, { path: "../escape.md", content: "x" });
    c.check("path traversal refused", esc.status >= 400 && esc.status < 500, `${esc.status}`);
  }),
];
