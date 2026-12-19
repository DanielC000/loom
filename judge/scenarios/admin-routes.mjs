// Human-only REST admin surface: project lifecycle and board order, project links, setup, capability catalog, gateway tokens,
// event triggers, schedule preview, platform housekeeping, merge-gate status, merge quarantine, policy and credential views.
// Everything here is loopback REST against a hermetic LOOM_HOME; nothing dials out.
import fs from "node:fs";
import path from "node:path";
import { waitFor } from "../lib/client.mjs";
import { git } from "../lib/fsgit.mjs";
import { S } from "../lib/runner.mjs";
import { alive, ENGINE_EXIT_BOUND_MS } from "../lib/teardown.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";

export default [
  S("project-rename-archive-restore", "PATCH renames a project, archive hides it into the archived list, restore brings it back, and unknown ids are 404", ["PATCH /api/projects/:id", "POST /api/projects/:id/restore", "DELETE /api/projects/:id", "GET /api/projects/archived"], async (c) => {
    const p = await c.project(c.uniq("pr"));
    const same = await c.api.patch(`/api/projects/${p.id}`, {});
    c.status("an empty patch is accepted", same, 200);
    c.eq("and changes nothing", [same.json.id, same.json.name], [p.id, p.name]);
    const renamed = await c.api.patch(`/api/projects/${p.id}`, { name: "renamed-by-judge" });
    c.status("rename", renamed, 200);
    c.eq("the answer carries the new name", renamed.json.name, "renamed-by-judge");
    c.eq("the project list shows it", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.name, "renamed-by-judge");
    const empty = await c.api.patch(`/api/projects/${p.id}`, { name: "" });
    c.status("an empty name is refused", empty, 400);
    c.eq("with the reason", empty.json, { error: "name must be a non-empty string" });
    c.eq("the refused rename changed nothing", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id)?.name, "renamed-by-judge");
    c.status("patch of an unknown project", await c.api.patch(`/api/projects/${UNKNOWN}`, { name: "x" }), 404);

    c.status("archive", await c.api.del(`/api/projects/${p.id}`), 200);
    c.eq("an archived project leaves the active list", (await c.api.get("/api/projects")).json.some((x) => x.id === p.id), false);
    const archived = (await c.api.get("/api/projects/archived")).json.find((x) => x.id === p.id);
    c.check("and shows in the archived list with a timestamp", typeof archived?.archivedAt === "string", JSON.stringify(archived));
    const back = await c.api.post(`/api/projects/${p.id}/restore`, {});
    c.status("restore", back, 200);
    c.eq("a restored project is no longer archived", back.json.archivedAt, null);
    c.eq("and is back in the active list", (await c.api.get("/api/projects")).json.some((x) => x.id === p.id), true);
    c.status("restore of an unknown project", await c.api.post(`/api/projects/${UNKNOWN}/restore`, {}), 404);
  }),

  S("board-column-order", "PUT columns/order reorders the columns by key, refuses a stale or malformed list, and an unknown project is 404", ["PUT /api/projects/:id/columns/order"], async (c) => {
    const p = await c.project();
    const cols = (await c.api.get(`/api/projects/${p.id}/board`)).json.columns;
    const keys = cols.map((x) => x.key);
    const reversed = [...keys].reverse();
    const ok = await c.api.put(`/api/projects/${p.id}/columns/order`, { keys: reversed });
    c.status("reorder", ok, 200);
    c.eq("the answer lists the columns in the new order", ok.json.columns.map((x) => x.key), reversed);
    c.eq("the board shows the new order", (await c.api.get(`/api/projects/${p.id}/board`)).json.columns.map((x) => x.key), reversed);
    const stale = await c.api.put(`/api/projects/${p.id}/columns/order`, { keys: [keys[0]] });
    c.status("a list that omits columns is a conflict", stale, 409);
    c.check("naming what it omitted", /the board changed since it was loaded: the order omits/.test(stale.json?.error ?? ""), stale.text);
    const malformed = await c.api.put(`/api/projects/${p.id}/columns/order`, {});
    c.status("a body without keys is refused", malformed, 400);
    c.check("as an invalid column order", (malformed.json?.error ?? "").startsWith("invalid column order:"), malformed.text);
    c.eq("the refused writes changed nothing", (await c.api.get(`/api/projects/${p.id}/board`)).json.columns.map((x) => x.key), reversed);
    c.status("an unknown project is 404", await c.api.put(`/api/projects/${UNKNOWN}/columns/order`, { keys }), 404);
  }),

  S("project-links-lifecycle", "a link joins two distinct existing projects once, is listed, and deleting it is idempotent", ["POST /api/project-links", "DELETE /api/project-links/:id", "GET /api/project-links"], async (c) => {
    const a = await c.project();
    const b = await c.project();
    c.eq("a self link is refused", (await c.api.post("/api/project-links", { projectA: a.id, projectB: a.id })).json, { error: "cannot link a project to itself" });
    c.eq("non-string ids are refused", (await c.api.post("/api/project-links", { projectA: 1 })).json, { error: "projectA and projectB must be strings" });
    c.eq("an unknown project is refused", (await c.api.post("/api/project-links", { projectA: a.id, projectB: UNKNOWN })).json, { error: `project not found: ${UNKNOWN}` });
    const link = await c.api.post("/api/project-links", { projectA: a.id, projectB: b.id });
    c.status("link", link, 201);
    c.eq("the link names both ends, in a canonical order", [link.json.projectAId, link.json.projectBId], [a.id, b.id].sort());
    c.eq("a duplicate is refused, whichever way round", (await c.api.post("/api/project-links", { projectA: b.id, projectB: a.id })).json, { error: "these projects are already linked" });
    c.eq("the link is listed", (await c.api.get("/api/project-links")).json.filter((l) => l.id === link.json.id).length, 1);
    c.status("delete", await c.api.del(`/api/project-links/${link.json.id}`), 200);
    c.eq("the link is gone", (await c.api.get("/api/project-links")).json.some((l) => l.id === link.json.id), false);
    c.status("delete is idempotent", await c.api.del(`/api/project-links/${link.json.id}`), 200);
    c.status("and the pair can be linked again", await c.api.post("/api/project-links", { projectA: a.id, projectB: b.id }), 201);
  }),

  S("setup-home-templates-and-init", "the setup home is the reserved project, templates list their agents and board seed, init creates a project under the workspace, and apply seeds a project", ["GET /api/setup/home", "GET /api/setup/templates", "POST /api/setup/project-init", "POST /api/setup/templates/apply"], async (c) => {
    const home = await c.api.get("/api/setup/home");
    c.status("setup home", home, 200);
    c.eq("it is the reserved system project", home.json.project.reserved, true);
    c.check("with its agents and a resolved lead", home.json.agents.length > 0 && "resolvedLead" in home.json && "seededAgentIds" in home.json, Object.keys(home.json).join(","));

    const tpls = (await c.api.get("/api/setup/templates")).json;
    c.check("templates are listed", tpls.length >= 2, `${tpls.length}`);
    c.check("each names its agents and its board seed", tpls.every((t) => t.name && t.description && t.agents.length > 0 && t.boardSeed.count === t.boardSeed.titles.length), JSON.stringify(tpls[0]).slice(0, 200));

    c.eq("init needs a name", (await c.api.post("/api/setup/project-init", {})).json, { error: "name required" });
    const escape = await c.api.post("/api/setup/project-init", { name: "x", dirName: "../evil" });
    c.status("a dirName that escapes the workspace is refused", escape, 400);
    c.check("naming the directory rule", /must be a single path segment/.test(escape.json?.error ?? ""), escape.text);
    const gitName = c.uniq("init");
    const git = await c.api.post("/api/setup/project-init", { name: gitName });
    c.status("init a git project", git, 201);
    c.check("it has a repo directory with a .git", fs.existsSync(path.join(git.json.repoPath, ".git")), git.json.repoPath);
    c.eq("and is not vault-only", [git.json.vaultOnly, git.json.reserved, git.json.vaultPath], [false, false, ""]);
    c.check("it is listed", (await c.api.get("/api/projects")).json.some((x) => x.id === git.json.id));
    const vault = await c.api.post("/api/setup/project-init", { name: `${gitName}-v`, kind: "vault" });
    c.status("init a vault project", vault, 201);
    c.eq("the directory is both repo and vault", [vault.json.vaultOnly, vault.json.vaultPath === vault.json.repoPath], [true, true]);

    c.eq("apply needs both fields", (await c.api.post("/api/setup/templates/apply", {})).json, { error: "projectId and templateName required" });
    c.status("apply to an unknown project", await c.api.post("/api/setup/templates/apply", { projectId: UNKNOWN, templateName: tpls[0].name }), 404);
    const bad = await c.api.post("/api/setup/templates/apply", { projectId: git.json.id, templateName: "no such template" });
    c.status("an unknown template is refused", bad, 400);
    c.eq("by name", bad.json, { error: 'unknown workflow template: "no such template"' });
    const applied = await c.api.post("/api/setup/templates/apply", { projectId: git.json.id, templateName: tpls[0].name });
    c.status("apply", applied, 201);
    const names = (await c.api.get(`/api/projects/${git.json.id}/agents`)).json.map((a) => a.name).sort();
    c.eq("the project now has the template's agents", names, tpls[0].agents.map((a) => a.name).sort());
  }),

  S("capability-catalog-crud", "an owner capability is created, validated, edited for passEnv only, listed after the builtins and deleted idempotently", ["POST /api/capabilities", "PATCH /api/capabilities/:id", "DELETE /api/capabilities/:id", "GET /api/capabilities", "GET /api/capabilities/:slug/provisioning", "POST /api/capabilities/:slug/provisioning/retry"], async (c) => {
    const slug = c.uniq("jcap").toLowerCase();
    const body = { slug, name: "Judge cap", description: "d", transport: "stdio", kind: "bundled", provision: { command: "node", args: ["x.js"] }, toolAllowlist: ["t"], passEnv: ["JUDGE_FOO"] };
    const bad = await c.api.post("/api/capabilities", { ...body, slug: "Not Kebab" });
    c.status("a bad slug is refused", bad, 400);
    c.eq("with the rule", bad.json, { error: "slug must be lowercase kebab-case (a-z0-9-, starting with a letter/digit)" });
    c.eq("a builtin slug is reserved", (await c.api.post("/api/capabilities", { ...body, slug: "playwright" })).json, { error: "slug 'playwright' is reserved for a builtin capability" });
    c.status("an http transport is refused", await c.api.post("/api/capabilities", { ...body, transport: "http" }), 400);
    const made = await c.api.post("/api/capabilities", body);
    c.status("create", made, 201);
    c.eq("the summary is not builtin and carries passEnv", [made.json.slug, made.json.builtin, made.json.passEnv], [slug, false, ["JUDGE_FOO"]]);
    c.eq("the same slug again is refused", (await c.api.post("/api/capabilities", body)).json, { error: `a capability with slug '${slug}' already exists` });
    const list = (await c.api.get("/api/capabilities")).json;
    c.eq("the builtins come first", list.slice(0, 2).map((x) => x.slug), ["browser-testing", "document-conversion"]);
    c.check("and the new row is in the list", list.some((x) => x.id === made.json.id));

    const patched = await c.api.patch(`/api/capabilities/${made.json.id}`, { passEnv: ["JUDGE_BAR"] });
    c.status("passEnv is editable", patched, 200);
    c.eq("and replaced", patched.json.passEnv, ["JUDGE_BAR"]);
    c.eq("a reserved env prefix is refused", (await c.api.patch(`/api/capabilities/${made.json.id}`, { passEnv: ["LOOM_X"] })).json, { error: "passEnv entry rejected: 'LOOM_X' matches the reserved 'LOOM_*' prefix" });
    c.eq("a patch without passEnv is refused", (await c.api.patch(`/api/capabilities/${made.json.id}`, {})).json, { error: "passEnv is required (pass [] explicitly to clear it)" });
    c.eq("a non-object body is refused", (await c.api.req("PATCH", `/api/capabilities/${made.json.id}`, [1])).json, { error: "request body must be a JSON object" });
    c.status("an unknown id is refused", await c.api.patch(`/api/capabilities/${UNKNOWN}`, { passEnv: [] }), 400);
    c.eq("the refused edits left passEnv alone", (await c.api.get("/api/capabilities")).json.find((x) => x.id === made.json.id).passEnv, ["JUDGE_BAR"]);

    c.eq("provisioning of a never-provisioned slug is idle", (await c.api.get(`/api/capabilities/${slug}/provisioning`)).json, { state: "idle" });
    c.eq("retry of an unknown slug stays idle", (await c.api.post("/api/capabilities/no-such-capability/provisioning/retry", {})).json, { state: "idle" });
    c.status("delete", await c.api.del(`/api/capabilities/${made.json.id}`), 200);
    c.eq("the row is gone", (await c.api.get("/api/capabilities")).json.some((x) => x.id === made.json.id), false);
    c.status("delete is idempotent", await c.api.del(`/api/capabilities/${made.json.id}`), 200);
  }),

  S("gateway-tokens-lifecycle", "a gateway token is minted with its plaintext once, listed without a secret, paused, rotated and hard-deleted", ["POST /api/gateway-tokens", "POST /api/gateway-tokens/:tokenId", "POST /api/gateway-tokens/:tokenId/rotate", "DELETE /api/gateway-tokens/:tokenId", "GET /api/gateway-tokens"], async (c) => {
    c.eq("a non-string name is refused", (await c.api.post("/api/gateway-tokens", { name: 5 })).json, { error: "name must be a string" });
    const made = await c.api.post("/api/gateway-tokens", { name: "judge-token" });
    c.status("mint", made, 201);
    const id = made.json.token.id;
    c.eq("it starts active and never rotated", [made.json.token.name, made.json.token.status, made.json.token.rotatedAt], ["judge-token", "active", null]);
    c.check("the plaintext names its token id", made.json.plaintext.startsWith(`lgw_${id}.`), "plaintext shape");
    const listed = (await c.api.get("/api/gateway-tokens")).json.find((t) => t.id === id);
    c.eq("the list shows metadata only", Object.keys(listed).sort(), ["createdAt", "id", "name", "rotatedAt", "status"]);
    c.check("and never the secret", !JSON.stringify(listed).includes(made.json.plaintext.split(".")[1]));

    const paused = await c.api.post(`/api/gateway-tokens/${id}`, { status: "paused", name: "renamed-token" });
    c.status("pause and rename", paused, 200);
    c.eq("both apply", [paused.json.status, paused.json.name], ["paused", "renamed-token"]);
    c.eq("an unknown status is refused", (await c.api.post(`/api/gateway-tokens/${id}`, { status: "weird" })).json, { error: "status must be active|paused|revoked" });
    c.status("editing an unknown token", await c.api.post(`/api/gateway-tokens/${UNKNOWN}`, {}), 404);
    const rotated = await c.api.post(`/api/gateway-tokens/${id}/rotate`, {});
    c.status("rotate", rotated, 200);
    c.check("rotation mints a new plaintext and stamps rotatedAt", rotated.json.plaintext !== made.json.plaintext && typeof rotated.json.token.rotatedAt === "string", rotated.text);
    c.eq("rotation keeps the paused status", rotated.json.token.status, "paused");
    c.status("rotating an unknown token", await c.api.post(`/api/gateway-tokens/${UNKNOWN}/rotate`, {}), 404);
    c.status("delete", await c.api.del(`/api/gateway-tokens/${id}`), 200);
    c.eq("the token is gone", (await c.api.get("/api/gateway-tokens")).json.some((t) => t.id === id), false);
    c.status("a second delete is a 404", await c.api.del(`/api/gateway-tokens/${id}`), 404);
  }),

  S("event-triggers-crud", "an event trigger needs a known event kind, a mode and its matching target, can be edited and disabled, and is deleted idempotently", ["POST /api/event-triggers", "POST /api/event-triggers/:id", "DELETE /api/event-triggers/:id", "GET /api/event-triggers"], async (c) => {
    const p = await c.project();
    const a = await c.agent(p.id);
    const s = await c.session(a.id);
    const kind = (await c.api.post("/api/event-triggers", { eventKind: "no_such_event", mode: "wake" }));
    c.status("an unknown event kind is refused", kind, 400);
    c.check("listing the valid kinds", /^eventKind must be one of: merge_rejected, /.test(kind.json?.error ?? ""), kind.text);
    c.eq("a bad mode is refused", (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "x" })).json, { error: "mode must be 'wake' or 'spawn'" });
    c.eq("wake needs a target session", (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake" })).json, { error: "mode 'wake' requires an existing targetSessionId" });
    c.eq("spawn needs an agent", (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "spawn" })).json, { error: "mode 'spawn' requires an existing agentId" });
    c.eq("an unknown project is refused", (await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", projectId: UNKNOWN, targetSessionId: s.id })).json, { error: "project not found" });

    const made = await c.api.post("/api/event-triggers", { eventKind: "worker_report", mode: "wake", targetSessionId: s.id, projectId: p.id });
    c.status("create", made, 201);
    c.eq("it starts enabled and unfired", [made.json.enabled, made.json.lastFiredAt, made.json.agentId, made.json.targetSessionId], [true, null, null, s.id]);
    const off = await c.api.post(`/api/event-triggers/${made.json.id}`, { enabled: false });
    c.status("disable", off, 200);
    c.eq("it is disabled and otherwise unchanged", [off.json.enabled, off.json.eventKind, off.json.mode], [false, "worker_report", "wake"]);
    c.eq("a bad kind on edit is refused", (await c.api.post(`/api/event-triggers/${made.json.id}`, { eventKind: "nope" })).status, 400);
    c.eq("switching to spawn without an agent is refused", (await c.api.post(`/api/event-triggers/${made.json.id}`, { mode: "spawn" })).json, { error: "mode 'spawn' requires an existing agentId" });
    const spawn = await c.api.post(`/api/event-triggers/${made.json.id}`, { mode: "spawn", agentId: a.id });
    c.status("switching to spawn with an agent", spawn, 200);
    c.eq("the mode and agent apply", [spawn.json.mode, spawn.json.agentId], ["spawn", a.id]);
    c.status("editing an unknown trigger", await c.api.post(`/api/event-triggers/${UNKNOWN}`, {}), 404);
    c.eq("the list holds the edited trigger", (await c.api.get("/api/event-triggers")).json.find((t) => t.id === made.json.id)?.mode, "spawn");
    c.status("delete", await c.api.del(`/api/event-triggers/${made.json.id}`), 200);
    c.eq("the trigger is gone", (await c.api.get("/api/event-triggers")).json.some((t) => t.id === made.json.id), false);
    c.status("delete is idempotent", await c.api.del(`/api/event-triggers/${made.json.id}`), 200);
  }),

  S("schedule-cron-preview", "preview answers valid with a summary and the next three fire times for a good cron, and valid:false (not an error) for an empty or bad one", ["POST /api/schedules/preview"], async (c) => {
    const empty = await c.api.post("/api/schedules/preview", {});
    c.status("no cron", empty, 200);
    c.eq("is not valid", empty.json, { valid: false, summary: "", next: [] });
    c.eq("a malformed cron is not valid", (await c.api.post("/api/schedules/preview", { cron: "not a cron" })).json, { valid: false, summary: "", next: [] });
    const ok = (await c.api.post("/api/schedules/preview", { cron: "0 9 * * 1" })).json;
    c.eq("a weekly cron is valid", ok.valid, true);
    c.eq("with a summary", ok.summary, "Every Mon at 9:00 AM");
    c.eq("and three fire times", ok.next.length, 3);
    const t = ok.next.map((x) => Date.parse(x));
    c.check("strictly increasing, a week apart, in the future", t.every((x, i) => Number.isFinite(x) && (i === 0 ? x > Date.now() : x - t[i - 1] === 7 * 24 * 3600 * 1000)), ok.next.join(","));
  }),

  S("platform-housekeeping-routes", "clearing the usage hold, the provisioning retries and the worktree reclaimers answer their documented shapes on an empty host", ["POST /api/usage/clear-hold", "POST /api/python/provisioning/retry", "POST /api/github-mcp/provisioning/retry", "POST /api/worktrees/reclaim-node-modules", "POST /api/worktrees/reclaim-stale-leftover", "GET /api/worktrees/stale-leftovers"], async (c) => {
    c.eq("clear-hold with nothing held", (await c.api.post("/api/usage/clear-hold", {})).json, { cleared: true, resumed: 0 });
    const py = await c.api.post("/api/python/provisioning/retry", {});
    c.status("python provisioning retry", py, 200);
    c.check("answers a provisioning state", typeof py.json.state === "string", py.text);
    const gh = await c.api.post("/api/github-mcp/provisioning/retry", {});
    c.status("github-mcp provisioning retry", gh, 200);
    c.check("answers a provisioning state", typeof gh.json.state === "string", gh.text);
    c.eq("reclaim-node-modules finds nothing", (await c.api.post("/api/worktrees/reclaim-node-modules", {})).json, { candidatesConsidered: 0, removed: 0, bytesReclaimed: 0, sizeTruncatedCount: 0, noLongerEligible: 0, missing: 0, wedged: 0, leftOnDisk: 0, rejected: 0, results: [] });
    c.eq("no stale leftovers", (await c.api.get("/api/worktrees/stale-leftovers")).json, { count: 0, totalBytes: 0, truncated: false, entries: [] });
    c.eq("reclaim-stale-leftover needs a path", (await c.api.post("/api/worktrees/reclaim-stale-leftover", {})).json, { error: "path is required" });
    const gone = (await c.api.post("/api/worktrees/reclaim-stale-leftover", { path: path.join(c.daemon.loomHome, "no-such-leftover") })).json;
    c.eq("a path that is not a stale leftover is refused, not deleted", [gone.outcome, gone.bytesReclaimed], ["refused", null]);
    c.check("with a not-found reason", String(gone.reason).startsWith("not-found"), gone.reason);
  }),

  S("merge-gate-status-and-gate-next", "the merge-gate status reports cadence and counters, gate-next marks the next landing as gated, and unknown projects or repos are 404", ["GET /api/projects/:id/merge-gate/status", "POST /api/projects/:id/merge-gate/gate-next"], async (c) => {
    const p = await c.project();
    const before = await c.api.get(`/api/projects/${p.id}/merge-gate/status`);
    c.status("status", before, 200);
    c.eq("a fresh project gates every landing and owes nothing", before.json, { repoKey: "primary", cadence: "every", interval: null, ungatedSinceLastPass: 0, nextLandingGated: true, gateOwed: false, lastPassAt: null, lastFailure: null, recent: [] });
    const next = await c.api.post(`/api/projects/${p.id}/merge-gate/gate-next`, {});
    c.status("gate-next", next, 200);
    c.eq("it records that a gate is owed", [next.json.gateOwed, next.json.nextLandingGated], [true, true]);
    c.eq("and the status reads the same afterwards", (await c.api.get(`/api/projects/${p.id}/merge-gate/status`)).json.gateOwed, true);
    c.eq("a status for an unknown project is 404", (await c.api.get(`/api/projects/${UNKNOWN}/merge-gate/status`)).json, { error: "project or repo not found" });
    c.status("a status for an unknown repo is 404", await c.api.get(`/api/projects/${p.id}/merge-gate/status?repoKey=nope`), 404);
    c.status("gate-next for an unknown project is 404", await c.api.post(`/api/projects/${UNKNOWN}/merge-gate/gate-next`, {}), 404);
    c.status("gate-next for an unknown repo is 404", await c.api.post(`/api/projects/${p.id}/merge-gate/gate-next?repoKey=nope`, {}), 404);
  }),

  S("merge-quarantine-internal-routes", "the loopback quarantine routes validate their bodies, report nothing quarantined on a clean repo, and list no entries", ["POST /internal/merge-quarantine/clear", "POST /internal/merge-quarantine/clear-by-path", "POST /internal/merge-quarantine/clear-broad-union", "GET /internal/merge-quarantine/list"], async (c) => {
    const p = await c.project();
    c.eq("clear needs a projectId", (await c.api.post("/internal/merge-quarantine/clear", {})).json, { error: "projectId required" });
    c.status("clear for an unknown project", await c.api.post("/internal/merge-quarantine/clear", { projectId: UNKNOWN }), 404);
    c.eq("clear for an unknown repoKey", (await c.api.post("/internal/merge-quarantine/clear", { projectId: p.id, repoKey: "nope" })).json, { error: "unknown repoKey: nope" });
    const clear = (await c.api.post("/internal/merge-quarantine/clear", { projectId: p.id })).json;
    c.eq("clearing a clean repo reports nothing was quarantined", [clear.ok, clear.wasQuarantined, clear.liftedRepoPaths, clear.stillBlockedCoOccupants], [true, false, [], []]);

    const exactlyOne = { error: "provide exactly one of repoPath or id" };
    c.eq("by-path with neither is refused", (await c.api.post("/internal/merge-quarantine/clear-by-path", {})).json, exactlyOne);
    c.eq("by-path with both is refused", (await c.api.post("/internal/merge-quarantine/clear-by-path", { repoPath: "x", id: "y" })).json, exactlyOne);
    const byPath = (await c.api.post("/internal/merge-quarantine/clear-by-path", { repoPath: p.repoPath })).json;
    c.eq("by-path on a clean repo reports nothing quarantined", [byPath.ok, byPath.wasQuarantined, byPath.liftedRepoPaths], [true, false, []]);
    c.check("pointing at the list route for the exact key", /GET \/internal\/merge-quarantine\/list/.test(byPath.reason ?? ""), byPath.reason);

    c.eq("broad-union needs a repoPath", (await c.api.post("/internal/merge-quarantine/clear-broad-union", {})).json, { error: "repoPath required" });
    c.eq("a real run needs confirmPaths", (await c.api.post("/internal/merge-quarantine/clear-broad-union", { repoPath: p.repoPath })).json, { error: "confirmPaths (string[]) required unless dryRun is true" });
    c.eq("confirmPaths entries must be non-empty strings", (await c.api.post("/internal/merge-quarantine/clear-broad-union", { repoPath: p.repoPath, confirmPaths: [""] })).json, { error: "every confirmPaths element must be a non-empty string" });
    const dry = (await c.api.post("/internal/merge-quarantine/clear-broad-union", { repoPath: p.repoPath, dryRun: true })).json;
    c.eq("a dry run on a repo with no refused union is ok:false with a reason", [dry.ok, typeof dry.reason], [false, "string"]);
    c.eq("the quarantine list is empty and ok", (await c.api.get("/internal/merge-quarantine/list", { headers: { authorization: `Bearer ${c.daemon.token}` } })).json, { ok: true, items: [] });
  }),

  S("audit-and-card-policy-reads", "audit timelines and card-policy views answer 404 for unknown ids and an empty shape for a card with no policy, and waivers validate their body", ["GET /api/audit/session/:id", "GET /api/audit/wave/:managerId", "GET /api/tasks/:id/policy", "GET /api/projects/:id/card-policy-status", "POST /api/tasks/:id/policy-waivers", "DELETE /api/tasks/:id/policy-waivers"], async (c) => {
    c.eq("an audit of an unknown session is 404", (await c.api.get(`/api/audit/session/${UNKNOWN}`)).json, { error: "session not found" });
    c.eq("an audit wave of an unknown manager is 404", (await c.api.get(`/api/audit/wave/${UNKNOWN}`)).json, { error: "session not found" });
    const p = await c.project();
    const t = (await c.api.post(`/api/projects/${p.id}/tasks`, { title: "feat(judge): policy card" })).json;
    c.eq("a card with no policy lists none", (await c.api.get(`/api/tasks/${t.id}/policy`)).json, { policy: [] });
    c.status("the policy of an unknown card is 404", await c.api.get(`/api/tasks/${UNKNOWN}/policy`), 404);
    c.eq("a project with no policy has an empty status", (await c.api.get(`/api/projects/${p.id}/card-policy-status`)).json, { tasks: {} });
    c.status("the policy status of an unknown project is 404", await c.api.get(`/api/projects/${UNKNOWN}/card-policy-status`), 404);

    c.status("a waiver on an unknown card is 404", await c.api.post(`/api/tasks/${UNKNOWN}/policy-waivers`, {}), 404);
    c.eq("a waiver needs a policy id", (await c.api.post(`/api/tasks/${t.id}/policy-waivers`, {})).json, { error: "policyId is required ([A-Za-z0-9._-]+, max 64 chars)" });
    c.eq("a waiver needs a known requirement", (await c.api.post(`/api/tasks/${t.id}/policy-waivers`, { policyId: "p", requirement: "r", reason: "because" })).json, { error: "requirement must be one of code-review-report, approved-request, investigate-checkpoint" });
    const unconfigured = await c.api.post(`/api/tasks/${t.id}/policy-waivers`, { policyId: "judge-policy", requirement: "code-review-report", reason: "because" });
    c.status("a waiver for a policy the project does not configure is refused", unconfigured, 400);
    c.eq("naming the policy", unconfigured.json, { error: "policyId 'judge-policy' matches no configured card policy on this project" });
    c.eq("revoking needs a policy id too", (await c.api.del(`/api/tasks/${t.id}/policy-waivers`)).json, { error: "policyId is required ([A-Za-z0-9._-]+, max 64 chars)" });
    c.status("revoking on an unknown card is 404", await c.api.del(`/api/tasks/${UNKNOWN}/policy-waivers`), 404);
  }),

  S("delivered-credentials-views", "delivered credentials list empty for a project, an unknown project is 404, and revoking validates the reason and the id", ["GET /api/projects/:id/delivered-credentials", "POST /api/credentials/:id/revoke"], async (c) => {
    const p = await c.project();
    c.eq("no credentials are delivered yet", (await c.api.get(`/api/projects/${p.id}/delivered-credentials`)).json, []);
    c.status("an unknown project is 404", await c.api.get(`/api/projects/${UNKNOWN}/delivered-credentials`), 404);
    c.eq("revoking an unknown credential is 404", (await c.api.post(`/api/credentials/${UNKNOWN}/revoke`, {})).json, { error: "delivered credential not found" });
    c.eq("a reason over 500 characters is refused before the lookup", (await c.api.post(`/api/credentials/${UNKNOWN}/revoke`, { reason: "x".repeat(501) })).json, { error: "reason must be at most 500 characters" });
  }),

  S("released-skills-views", "a project with no released skills lists none, a diff or readopt for a skill that is not released is refused, and an unknown project is 404", ["GET /api/projects/:id/skills/released", "GET /api/projects/:id/skills/:name/released-diff", "POST /api/projects/:id/skills/:name/readopt"], async (c) => {
    const p = await c.project();
    c.eq("none released", (await c.api.get(`/api/projects/${p.id}/skills/released`)).json, { released: [] });
    c.status("an unknown project is 404", await c.api.get(`/api/projects/${UNKNOWN}/skills/released`), 404);
    const diff = await c.api.get(`/api/projects/${p.id}/skills/worker/released-diff`);
    c.status("a diff for a skill that is not released", diff, 404);
    c.eq("says so", diff.json, { error: "this skill is not currently released at this project" });
    const readopt = await c.api.post(`/api/projects/${p.id}/skills/worker/readopt`, {});
    c.status("readopt without a fingerprint", readopt, 400);
    c.eq("asks for one", readopt.json, { error: "fingerprint required (re-open the diff to get one)" });
  }),

  S("project-git-log-routes", "the repos and reference-repos log routes answer 404 for an index with no registered repo, and a reference repo's log lists its commits", ["GET /api/projects/:id/git/repos/:index/log", "GET /api/projects/:id/git/reference-repos/:index/log"], async (c) => {
    const ref = c.makeRepo();
    const p = await c.project(c.uniq("refp"), { referenceRepos: [ref] });
    const log = await c.api.get(`/api/projects/${p.id}/git/reference-repos/0/log`);
    c.status("a reference repo's log", log, 200);
    c.eq("it lists the one commit with hash, message and author", log.json.map((e) => [/^[0-9a-f]{40}$/.test(e.hash), e.message, e.author, typeof e.date]), [[true, "init", "judge", "string"]]);
    c.eq("a reference index past the end is 404", (await c.api.get(`/api/projects/${p.id}/git/reference-repos/5/log`)).json, { error: "reference repo not found at that index" });
    c.eq("a negative reference index is 404", (await c.api.get(`/api/projects/${p.id}/git/reference-repos/-1/log`)).json, { error: "reference repo not found at that index" });
    c.eq("a registered-repo index with none registered is 404", (await c.api.get(`/api/projects/${p.id}/git/repos/0/log`)).json, { error: "registered repo not found at that index" });
    c.status("an unknown project is 404", await c.api.get(`/api/projects/${UNKNOWN}/git/repos/0/log`), 404);
    c.status("an unknown project is 404 for reference repos too", await c.api.get(`/api/projects/${UNKNOWN}/git/reference-repos/0/log`), 404);
  }),

  S("mainline-watermark-reset-and-commondir-repin", "the watermark reset answers reset:true and the head it adopted, repin refuses a toplevel that is not the live one by naming it, and accepts the live one", ["POST /api/projects/:id/mainline-watermark/reset", "POST /api/projects/:id/commondir-trust-pin/repin"], async (c) => {
    const p = await c.project();
    c.eq("reset answers reset true and names the checked-out head it adopted", (await c.api.post(`/api/projects/${p.id}/mainline-watermark/reset`, {})).json, { reset: true, adopted: { branch: git(p.repoPath, "rev-parse", "--abbrev-ref", "HEAD"), sha: git(p.repoPath, "rev-parse", "HEAD") } });
    c.status("reset of an unknown project is 404", await c.api.post(`/api/projects/${UNKNOWN}/mainline-watermark/reset`, {}), 404);
    c.eq("reset of an unknown repo is 404", (await c.api.post(`/api/projects/${p.id}/mainline-watermark/reset`, { repoKey: "nope" })).json, { error: "repo not found" });

    c.eq("repin needs the expected toplevel", (await c.api.post(`/api/projects/${p.id}/commondir-trust-pin/repin`, {})).json, { error: "expectedToplevel (string) is required — pass the live toplevel a prior refusal named" });
    c.status("repin of an unknown project is 404", await c.api.post(`/api/projects/${UNKNOWN}/commondir-trust-pin/repin`, { expectedToplevel: "x" }), 404);
    c.eq("repin of an unknown repo is 404", (await c.api.post(`/api/projects/${p.id}/commondir-trust-pin/repin`, { repoKey: "nope", expectedToplevel: "x" })).json, { error: "repo not found" });
    const refused = await c.api.post(`/api/projects/${p.id}/commondir-trust-pin/repin`, { expectedToplevel: path.join(c.daemon.loomHome, "not-the-toplevel") });
    c.status("a toplevel that is not the live one is a conflict", refused, 409);
    const live = /live toplevel right now is "([^"]+)"/.exec(refused.json?.error ?? "")?.[1];
    c.check("the refusal names the live toplevel", !!live, refused.text);
    const ok = await c.api.post(`/api/projects/${p.id}/commondir-trust-pin/repin`, { expectedToplevel: live });
    c.status("repin with the live toplevel", ok, 200);
    c.eq("it says it is ok", ok.json.ok, true);
  }),

  S("shell-terminals-lifecycle", "a plain shell terminal needs a project, is listed alive, and deleting it removes it from the list; the default shell is reported", ["POST /api/terminals", "DELETE /api/terminals/:id", "GET /api/terminals", "GET /api/terminals/default-shell"], async (c) => {
    const p = await c.project();
    c.eq("a terminal needs a projectId", (await c.api.post("/api/terminals", {})).json, { error: "projectId required" });
    c.status("an unknown project is 404", await c.api.post("/api/terminals", { projectId: UNKNOWN }), 404);
    const made = await c.api.post("/api/terminals", { projectId: p.id, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], label: "judge shell" });
    c.status("create", made, 201);
    c.eq("the terminal is alive, labelled and rooted in the project", [made.json.alive, made.json.label, made.json.cwd === p.repoPath], [true, "judge shell", true]);
    c.eq("it is listed", (await c.api.get("/api/terminals")).json.filter((t) => t.id === made.json.id).map((t) => t.alive), [true]);
    c.status("delete", await c.api.del(`/api/terminals/${made.json.id}`), 200);
    await waitFor(async () => !(await c.api.get("/api/terminals")).json.some((t) => t.id === made.json.id), { what: "terminal removed from the list" });
    c.eq("a deleted terminal leaves the list", (await c.api.get("/api/terminals")).json.some((t) => t.id === made.json.id), false);
    c.status("deleting an unknown terminal is ok", await c.api.del(`/api/terminals/${UNKNOWN}`), 200);
    const shell = (await c.api.get("/api/terminals/default-shell")).json;
    c.check("the default shell is a non-empty command", typeof shell.command === "string" && shell.command.length > 0, JSON.stringify(shell));
  }),

  S("oauth-callback-refuses-bad-requests", "the OAuth callback is open (no bearer) and answers an HTML 400 for a missing code or state and for an unknown or used state", ["GET /oauth/callback"], async (c) => {
    const get = async (qs) => { const r = await fetch(`${c.daemon.base}/oauth/callback${qs}`); return { status: r.status, type: r.headers.get("content-type") ?? "", text: await r.text() }; };
    const missing = await get("");
    c.eq("no query is a 400", missing.status, 400);
    c.check("rendered as HTML saying it is malformed", missing.type.includes("html") && missing.text.includes("Malformed OAuth callback (missing code or state)."), missing.text.slice(0, 200));
    const noState = await get("?code=abc");
    c.eq("a code without a state is a 400", noState.status, 400);
    const unknown = await get("?code=abc&state=never-minted");
    c.eq("an unknown state is a 400", unknown.status, 400);
    c.check("saying the link expired or was used", unknown.text.includes("This consent link has expired or was already used."), unknown.text.slice(0, 200));
  }),

  // Pinned to primary 741e5652 (purge) and 32910108 (adopt-orphaned-workers).
  S("project-purge-archived-only-and-confirmed", "an archived project can be purged only with its exact name, after a preview, and an active or unknown one is refused", ["GET /api/projects/:id/purge-preview", "POST /api/projects/:id/purge"], async (c) => {
    const p = await c.project(c.uniq("pg"));
    c.eq("an unknown project is 404", [(await c.api.get(`/api/projects/${UNKNOWN}/purge-preview`)).status, (await c.api.post(`/api/projects/${UNKNOWN}/purge`, {})).status], [404, 404]);
    const active = await c.api.get(`/api/projects/${p.id}/purge-preview`);
    c.eq("an active project is refused", [active.status, active.json], [400, { error: "only an ARCHIVED project can be purged — archive it first" }]);
    c.eq("and so is a purge of it", (await c.api.post(`/api/projects/${p.id}/purge`, { confirmName: p.name })).status, 400);
    c.status("archive", await c.api.del(`/api/projects/${p.id}`), 200);
    const preview = await c.api.get(`/api/projects/${p.id}/purge-preview`);
    c.eq("the preview names the project and carries the counts and the backup dir", [preview.status, preview.json.project, typeof preview.json.items, typeof preview.json.backupDir], [200, { id: p.id, name: p.name }, "object", "string"]);
    const wrong = await c.api.post(`/api/projects/${p.id}/purge`, { confirmName: "not-the-name" });
    c.eq("a wrong confirmName is refused", [wrong.status, wrong.json], [400, { error: "confirmName must equal the project name exactly" }]);
    c.check("and the project is still archived", (await c.api.get("/api/projects/archived")).json.some((x) => x.id === p.id));
    const purged = await c.api.post(`/api/projects/${p.id}/purge`, { confirmName: p.name });
    c.eq("the exact name purges it", [purged.status, purged.json.ok, purged.json.removed?.project, typeof purged.json.backup], [200, true, p.id, "string"]);
    c.check("it is gone from the archived list", !(await c.api.get("/api/projects/archived")).json.some((x) => x.id === p.id));
    c.eq("and a second purge is 404", (await c.api.post(`/api/projects/${p.id}/purge`, { confirmName: p.name })).status, 404);
  }),

  S("session-adopt-orphaned-workers-refusals", "the human adopt route needs a newManagerId and refuses unknown sessions and the same session", ["POST /api/sessions/:id/adopt-orphaned-workers"], async (c) => {
    const a = await c.session((await c.agent((await c.project(c.uniq("ao"))).id)).id);
    c.eq("a missing newManagerId is 400", (await c.api.post(`/api/sessions/${a.id}/adopt-orphaned-workers`, {})).json, { error: "newManagerId (string) is required" });
    c.eq("an unknown session is 404", (await c.api.post(`/api/sessions/${UNKNOWN}/adopt-orphaned-workers`, { newManagerId: a.id })).json, { error: "session not found" });
    c.eq("an unknown new manager is 404", (await c.api.post(`/api/sessions/${a.id}/adopt-orphaned-workers`, { newManagerId: UNKNOWN })).json, { error: "new manager session not found" });
    const same = await c.api.post(`/api/sessions/${a.id}/adopt-orphaned-workers`, { newManagerId: a.id });
    c.eq("the same session is a 409", [same.status, same.json], [409, { error: "the old and new manager are the same session" }]);
  }),

  S("rest-hard-stop-kills-the-engine", "a hard stop of a live session ends its engine process within the bound, so the runner's teardown never has to be the thing that notices a daemon that leaves the engine running", ["POST /api/sessions/:id/stop"], async (c) => {
    const s = await c.session((await c.agent((await c.project()).id)).id);
    const pid = s.boot().pid;
    c.check("(control) the engine is a running process before the stop", alive(pid), `pid ${pid}`);
    c.status("the hard stop is accepted", await c.api.post(`/api/sessions/${s.id}/stop`, { mode: "hard" }), 200);
    const gone = await waitFor(async () => (await c.sessionRow(s.id))?.processState !== "live" && !alive(pid), { what: `engine ${pid} gone and session not live`, timeoutMs: ENGINE_EXIT_BOUND_MS }).catch(() => false);
    c.check(`the engine process is gone and the daemon reports the session not live within ${ENGINE_EXIT_BOUND_MS}ms of the hard stop`, gone === true, `pid ${pid} running: ${alive(pid)}`);
  }),
];
