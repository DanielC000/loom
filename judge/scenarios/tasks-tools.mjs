// The remaining loom-tasks tools: card updates and deferred hand-offs, memory curation, wake cancellation, the Requests
// reads, the decision index, and the three profile-gated tools (vault_write, authenticated_request, ssh_exec). Every call
// is a real MCP call with an asserted effect or refusal; REST or the filesystem confirms it from outside.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const err = (d) => (typeof d === "string" ? d : d?.error ?? "");

async function tasksSession(c, role = "plain") {
  const p = await c.project();
  const a = await c.agent(p.id);
  const sess = await c.session(a.id, role);
  const mcp = c.mcp(sess);
  await mcp.init();
  return { p, a, sess, mcp, call: async (tool, args = {}) => (await mcp.call(tool, args)).data };
}

const rows = (r) => { const t = r.raw?.result?.content?.[0]?.text ?? ""; return t.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); };
const task = async (c, id) => (await c.api.get(`/api/tasks/${id}`)).json;
const gitIn = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, stdio: "ignore" });

export default [
  S("tasks-update-guards-and-versioning", "tasks_update moves fields without a version, demands baseVersion for a title or body write, appends instead of replacing, and refuses a truncating write, a bad title, an unknown lane and an unreasoned deferral", ["tasks_update"], async (c) => {
    const { call, mcp } = await tasksSession(c);
    const a = await call("tasks_create", { title: "feat(judge): alpha", body: "body one" });
    const id = a.id;

    const moved = await call("tasks_update", { id, priority: "p0" });
    c.eq("a priority-only patch needs no baseVersion and returns the trimmed ack", [moved.priority, moved.changed, "body" in moved], ["p0", ["priority"], false]);
    c.eq("REST agrees", (await task(c, id)).priority, "p0");
    c.eq("taskId is an alias for id", (await call("tasks_update", { taskId: id, priority: "p1" })).priority, "p1");
    c.eq("an 8-char id prefix resolves", (await call("tasks_update", { id: id.slice(0, 8), priority: "p2" })).id, id);
    const badPriority = await mcp.call("tasks_update", { id, priority: "p9" });
    c.check("an invalid priority is refused by the schema", badPriority.isError || /invalid|enum/i.test(JSON.stringify(badPriority.data ?? badPriority.raw)), JSON.stringify(badPriority.data));
    c.eq("and the priority is unchanged", (await task(c, id)).priority, "p2");
    c.eq("a patch with no id is refused", err(await call("tasks_update", { priority: "p1" })), "id (or taskId) is required");
    c.eq("an unknown task", err(await call("tasks_update", { id: UNKNOWN, priority: "p1" })), "task not found in this project");

    const held = await call("tasks_update", { id, held: true });
    c.eq("an agent may hold its own card", [held.held, held.heldBy], [true, "agent"]);
    c.eq("and release it again", [(await call("tasks_update", { id, held: false })).held, (await task(c, id)).held], [false, false]);
    c.status("the owner holds the card over REST", await c.api.post(`/api/tasks/${id}`, { held: true }), 200);
    const release = await call("tasks_update", { id, held: false });
    c.check("an agent cannot clear an owner-set hold", /owner/i.test(err(release)), JSON.stringify(release));
    c.eq("the hold stands", (await task(c, id)).held, true);
    c.status("the owner releases it", await c.api.post(`/api/tasks/${id}`, { held: false }), 200);

    const before = await task(c, id);
    const noBase = await call("tasks_update", { id, title: "feat(judge): alpha2" });
    c.check("a title write without baseVersion is a conflict naming the current task", noBase.conflict === true && noBase.current?.version === before.version && /omitted baseVersion/.test(noBase.error), JSON.stringify(noBase).slice(0, 300));
    c.eq("and wrote nothing", (await task(c, id)).title, "feat(judge): alpha");
    const stale = await call("tasks_update", { id, title: "feat(judge): alpha2", baseVersion: before.version - 1 });
    c.check("a stale baseVersion is a conflict too", stale.conflict === true && stale.current?.version === before.version && /changed since baseVersion/.test(stale.error) && !/omitted/.test(stale.error), JSON.stringify(stale).slice(0, 200));
    const titled = await call("tasks_update", { id, title: "feat(judge): alpha2", baseVersion: before.version });
    c.eq("the right baseVersion lands the title and bumps the version", [titled.title, titled.version, titled.changed], ["feat(judge): alpha2", before.version + 1, ["title"]]);
    c.eq("REST agrees", [(await task(c, id)).title, (await task(c, id)).version], ["feat(judge): alpha2", before.version + 1]);

    const appended = await call("tasks_update", { id, appendBody: "triage note text" });
    c.eq("appendBody needs no baseVersion and reports the body changed", appended.changed, ["body"]);
    const afterAppend = await task(c, id);
    c.check("the original body is kept and a dated triage section is added", afterAppend.body.startsWith("body one") && /## Triage note/.test(afterAppend.body) && afterAppend.body.includes("triage note text"), afterAppend.body);
    c.check("body and appendBody together are refused", /appendBody|body/i.test(err(await call("tasks_update", { id, body: "x", appendBody: "y", baseVersion: afterAppend.version }))));

    const full = await call("tasks_update", { id, body: "B".repeat(1500), baseVersion: afterAppend.version });
    c.eq("a body write returns the full task", [full.body.length, "projectId" in full], [1500, true]);
    const cut = await call("tasks_update", { id, body: "tiny", baseVersion: full.version });
    c.check("discarding most of a large body is refused as a truncation", cut.truncation === true && cut.currentLength === 1500 && cut.proposedLength === 4, JSON.stringify(cut).slice(0, 300));
    c.eq("and the body is untouched", (await task(c, id)).body.length, 1500);
    c.eq("allowTruncate makes it deliberate", (await call("tasks_update", { id, body: "tiny", baseVersion: full.version, allowTruncate: true })).body, "tiny");

    const entity = await call("tasks_update", { id, title: "feat(judge): a &lt;b&gt;", baseVersion: (await task(c, id)).version });
    c.check("an HTML-escaped title is refused", /&lt;|decoded|entity/i.test(err(entity)), JSON.stringify(entity));
    const badType = await call("tasks_update", { id, title: "wat(x): y", baseVersion: (await task(c, id)).version });
    c.check("a type-shaped prefix with an unknown type is refused and the allowed set is named", badType.type === "wat" && badType.allowed.includes("feat") && badType.allowed.includes("revert"), JSON.stringify(badType).slice(0, 200));
    c.eq("neither changed the title", (await task(c, id)).title, "feat(judge): alpha2");

    c.check("an unknown lane is refused and the real lanes are named", /unknown column "nope"/.test(err(await call("tasks_update", { id, columnKey: "nope" }))) && /todo/.test(err(await call("tasks_update", { id, columnKey: "nope" }))));
    c.eq("a lane move lands", [(await call("tasks_update", { id, columnKey: "todo" })).columnKey, (await task(c, id)).columnKey], ["todo", "todo"]);

    c.check("a manual deferral without a reason is refused", /needs a reason/.test(err(await call("tasks_update", { id, deferred: true }))));
    const deferred = await call("tasks_update", { id, deferred: true, deferredReason: "waiting on the owner" });
    c.check("with a reason it lands and stamps deferredAt", deferred.deferred === true && deferred.deferredReason === "waiting on the owner" && typeof deferred.deferredAt === "string", JSON.stringify(deferred));
    const released = await call("tasks_update", { id, deferred: false });
    c.eq("releasing clears the reason and the stamp", [released.deferred, released.deferredReason, released.deferredAt], [false, null, null]);
    c.check("and the reason survives as a Previously deferred paragraph in the body", /Previously deferred/.test((await task(c, id)).body) && (await task(c, id)).body.includes("waiting on the owner"), (await task(c, id)).body);
    c.eq("a card cannot wait on itself", err(await call("tasks_update", { id, deferred: true, deferredUntilTaskId: id })), "deferredUntilTaskId cannot reference the task itself");
    c.eq("nor on a card that is not on the board", err(await call("tasks_update", { id, deferred: true, deferredUntilTaskId: UNKNOWN })), "deferredUntilTaskId task not found in this project");
    c.eq("a refused deferral left the card undeferred", (await task(c, id)).deferred, false);
  }),

  S("tasks-defer-items-handoff", "tasks_defer_item records a hand-off that the receiving card sees as incoming until it is acknowledged, declined or reopened", ["tasks_defer_item", "tasks_defer_item_ack"], async (c) => {
    const { call } = await tasksSession(c);
    const a = await call("tasks_create", { title: "feat(judge): donor" });
    const b = await call("tasks_create", { title: "feat(judge): receiver" });
    const item = await call("tasks_defer_item", { id: a.id, toTaskId: b.id.slice(0, 8), text: "write the docs" });
    c.eq("the item starts open and names the full receiving id", [item.status, item.toTaskId, item.text], ["open", b.id, "write the docs"]);
    c.eq("a self-hand-off is refused", err(await call("tasks_defer_item", { id: a.id, toTaskId: a.id, text: "x" })), "toTaskId cannot reference the task itself");
    c.eq("an unknown receiver is refused", err(await call("tasks_defer_item", { id: a.id, toTaskId: UNKNOWN, text: "x" })), "toTaskId task not found in this project");
    c.check("a missing donor is refused", /id \(or taskId\) is required/.test(err(await call("tasks_defer_item", { toTaskId: b.id, text: "x" }))));

    const incoming = (await call("tasks_get", { id: b.id, fields: ["incomingDeferredItems"] })).incomingDeferredItems;
    c.eq("the receiver sees one open incoming item from the donor", [incoming.total, incoming.open, incoming.items[0].itemId, incoming.items[0].fromTaskId, incoming.items[0].status], [1, 1, item.id, a.id, "open"]);
    c.eq("the donor lists it among its own", (await call("tasks_get", { id: a.id, fields: ["deferredItems"] })).deferredItems.map((i) => [i.id, i.status]), [[item.id, "open"]]);

    c.eq("acknowledging flips it", (await call("tasks_defer_item_ack", { id: a.id, itemId: item.id, status: "acknowledged" })).status, "acknowledged");
    const after = (await call("tasks_get", { id: b.id, fields: ["incomingDeferredItems"] })).incomingDeferredItems;
    c.eq("the receiver's counts follow", [after.open, after.acknowledged, after.declined], [0, 1, 0]);
    c.eq("declining is a state of its own", (await call("tasks_defer_item_ack", { taskId: a.id, itemId: item.id, status: "declined" })).status, "declined");
    c.eq("and it can be reopened", (await call("tasks_defer_item_ack", { id: a.id, itemId: item.id, status: "open" })).status, "open");
    c.eq("an item id the donor does not hold is refused", err(await call("tasks_defer_item_ack", { id: a.id, itemId: "nope", status: "declined" })), `no deferred item "nope" on task ${a.id}`);
    const c2 = await call("tasks_create", { title: "feat(judge): third" });
    c.check("asking the wrong donor does not find the item", /no deferred item/.test(err(await call("tasks_defer_item_ack", { id: c2.id, itemId: item.id, status: "declined" }))));
  }),

  S("tasks-memory-curation-and-wakes", "memory_list shows every note with its live annotations, memory_history keeps the prior texts of an edit, memory_forget is idempotent and takes the history with it, and wake_cancel cancels one pending wake", ["memory_list", "memory_history", "memory_forget", "wake_cancel"], async (c) => {
    const { call, mcp } = await tasksSession(c);
    const lines = async () => rows(await mcp.call("memory_list", {}));
    c.eq("a project with no notes lists none", await lines(), []);
    const k1 = c.uniq("n1"), k2 = c.uniq("n2");
    const w1 = await call("memory_write", { key: k1, title: "first", text: `v1 links [[${k2}]] and [[no-such-note]]`, pinned: true, tags: ["judge"] });
    await call("memory_write", { key: k2, title: "second", text: "plain" });
    const listed = await lines();
    c.eq("both notes are listed, the pinned one first", listed.map((n) => n.key), [k1, k2]);
    const first = listed[0];
    c.check("each carries the live annotations", first.pinned === true && first.everDelivered === false && first.expired === false && Array.isArray(first.requestAnnotations) && Array.isArray(first.backlinks), JSON.stringify(first));
    c.eq("a wikilink to a missing note is reported as unresolved", first.unresolvedOutboundLinks, ["no-such-note"]);
    c.eq("and the linked note names its backlink", listed[1].backlinks.length, 1);

    c.eq("a never-edited note has no history", await call("memory_history", { key: k1 }), { entries: [] });
    c.eq("an unknown key has none either, and is no error", await call("memory_history", { key: "zz-unknown" }), { entries: [] });
    await call("memory_write", { key: k1, title: "first", text: "v2", baseVersion: w1.version });
    const meta = await call("memory_write", { key: k1, title: "renamed", text: "v2", baseVersion: 2 });
    c.eq("a metadata-only edit still bumps the version", meta.version, 3);
    const hist = (await call("memory_history", { key: k1 })).entries;
    c.eq("only the text change wrote a history row, with both texts", hist.map((e) => [e.version, e.oldText, e.newText]), [[2, w1.text, "v2"]]);
    await call("memory_write", { key: k1, title: "renamed", text: "v3", baseVersion: 3 });
    c.eq("history is newest first", (await call("memory_history", { key: k1 })).entries.map((e) => e.version), [4, 2]);
    c.eq("limit bounds the read", (await call("memory_history", { key: k1, limit: 1 })).entries.map((e) => e.version), [4]);

    c.eq("forgetting deletes the note", await call("memory_forget", { key: k1 }), { ok: true, deleted: true });
    c.eq("forgetting a missing key is not an error", await call("memory_forget", { key: k1 }), { ok: true, deleted: false });
    c.eq("the forgotten note's history is gone with it", await call("memory_history", { key: k1 }), { entries: [] });
    c.eq("the other note remains and REST agrees", [(await lines()).map((n) => n.key), JSON.stringify((await c.api.get(`/api/projects/${(await c.api.get("/api/projects")).json.find((p) => p.id === first.projectId).id}/memory`)).json).includes(k1)], [[k2], false]);
    c.eq("a re-created key starts a new lineage", [(await call("memory_write", { key: k1, title: "again", text: "fresh" })).version, (await call("memory_history", { key: k1 })).entries], [1, []]);

    const keep = await call("wake_me", { delaySeconds: 3600, note: "keep" });
    const drop = await call("wake_me", { delaySeconds: 7200, note: "drop" });
    c.eq("two wakes are pending", (await call("wake_list")).map((w) => w.note).sort(), ["drop", "keep"]);
    c.eq("cancelling one reports it cancelled", (await call("wake_cancel", { wakeId: drop.wakeId })).cancelled, true);
    c.eq("only the other is left", (await call("wake_list")).map((w) => w.id), [keep.wakeId]);
    c.eq("cancelling it again is a clean false", (await call("wake_cancel", { wakeId: drop.wakeId })).cancelled, false);
    c.eq("an unknown wake id is a clean false", (await call("wake_cancel", { wakeId: "nope" })).cancelled, false);
    c.eq("the survivor is still pending", (await call("wake_list")).length, 1);
  }),

  S("tasks-requests-reads-and-decision-index", "task_requests_list and task_request_get read a card's Requests without consuming them and scope by task and project, and decisions_for indexes the anchors and records in the project's own repo", ["task_requests_list", "task_request_get", "decisions_for"], async (c) => {
    const mgr = await c.manager();
    const t = c.mcp(mgr.sess, "loom-tasks");
    await t.init();
    const call = async (tool, args = {}) => (await t.call(tool, args)).data;
    const a = await call("tasks_create", { title: "feat(judge): asked" });
    const b = await call("tasks_create", { title: "feat(judge): quiet" });
    const q1 = (await mgr.orch.call("question_ask", { type: "decision", title: "pick one", body: "which?", options: ["x", "y"], taskId: a.id })).data.questionId;
    const q2 = (await mgr.orch.call("question_ask", { type: "input", title: "say more", body: "details?", taskId: a.id })).data.questionId;
    const listed = rows(await t.call("task_requests_list", { taskId: a.id }));
    c.eq("the card lists both its requests as light rows", listed.map((r) => [r.id, r.type, r.state]).sort(), [[q1, "decision", "pending"], [q2, "input", "pending"]].sort());
    c.eq("by 8-char task prefix too", rows(await t.call("task_requests_list", { taskId: a.id.slice(0, 8) })).length, 2);
    c.eq("a card with none lists none", await call("task_requests_list", { taskId: b.id }), { rows: [], total: 0, returned: 0 });
    c.eq("tasks_get summarises them", (await call("tasks_get", { id: a.id, fields: ["requests"] })).requests.total, 2);

    const full = await call("task_request_get", { id: q1 });
    c.check("the full read carries the body, options and an empty answer", full.body === "which?" && JSON.stringify(full.options) === '["x","y"]' && full.state === "pending" && full.chosenOption === null && full.taskId === a.id, JSON.stringify(full));
    c.status("the human answers over REST", await c.api.post(`/api/questions/${q1}/answer`, { chosenOption: "y", note: "because" }), 200);
    const answered = await call("task_request_get", { id: q1.slice(0, 8) });
    c.eq("the same read (by prefix) now shows the answer", [answered.state, answered.chosenOption, answered.note], ["answered", "y", "because"]);
    c.eq("reading did not consume it: a second read agrees", (await call("task_request_get", { id: q1 })).state, "answered");
    c.eq("the list follows the state", rows(await t.call("task_requests_list", { taskId: a.id })).find((r) => r.id === q1).state, "answered");
    c.eq("a request not on the named task is refused", err(await call("task_request_get", { id: q1, taskId: b.id })), "request is not connected to that task");
    c.eq("an unknown request", err(await call("task_request_get", { id: UNKNOWN })), "request not found in this project");
    const other = await tasksSession(c);
    const foreign = err(await other.call("task_request_get", { id: q1 }));
    c.check("another project's session cannot read it, and the refusal is worded apart from a missing one", /another project's board/.test(foreign) && foreign !== "request not found in this project", foreign);

    const repo = mgr.p.repoPath;
    c.eq("a repo with no anchors has an empty index", (await call("decisions_for", {})).orphanAnchors, { count: 0, items: [] });
    fs.mkdirSync(path.join(repo, "docs", "decisions"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const anchor = ["@", "decision"].join("");
    fs.writeFileSync(path.join(repo, "src", "a.txt"), `// ${anchor} abcd1234 — keep it\n// ${anchor} 0badf00d — orphan\n`);
    fs.writeFileSync(path.join(repo, "docs", "decisions", "abcd1234-keep.md"), "# Keep the thing\n\nDo not remove it.\n");
    fs.writeFileSync(path.join(repo, "docs", "decisions", "feedc0de-lonely.md"), "# Lonely record\n");
    gitIn(repo, "add", "-A");
    gitIn(repo, "commit", "-q", "-m", "docs(judge): anchors");
    const index = await call("decisions_for", {});
    c.eq("the index counts the records and flags the dangling ends", [index.recordCount, index.orphanAnchors.items.map((i) => i.id), index.orphanRecords.items.map((i) => i.id)].map(String), [2, ["0badf00d"], ["feedc0de"]].map(String));
    c.check("the orphan record is the unanchored one", JSON.stringify(index.orphanRecords).includes("feedc0de") && !JSON.stringify(index.orphanRecords).includes("abcd1234"), JSON.stringify(index.orphanRecords));
    const byId = await call("decisions_for", { query: "abcd1234" });
    c.check("a reverse lookup names the record file and the anchoring line", byId.orphan === false && byId.record?.path === "docs/decisions/abcd1234-keep.md" && byId.anchoredIn.some((x) => x.file.replaceAll("\\", "/").endsWith("src/a.txt") && x.line === 1), JSON.stringify(byId));
    c.eq("an unknown id is an orphan with no record", [(await call("decisions_for", { query: "11112222" })).orphan, (await call("decisions_for", { query: "11112222" })).record], [true, null]);
    const byFile = await call("decisions_for", { query: "src/a.txt" });
    c.check("a path lists every anchor in that file, the dangling one flagged", JSON.stringify(byFile).includes("abcd1234") && JSON.stringify(byFile).includes("0badf00d") && JSON.stringify(byFile).includes("true"), JSON.stringify(byFile).slice(0, 400));
    const vaultOnly = await c.project(c.uniq("vo"), { repoPath: undefined, vaultPath: c.makeRepo() }).catch(() => null);
    c.check("a project's own repo is the only one searched", JSON.stringify(await other.call("decisions_for", { query: "abcd1234" })).includes("\"orphan\":true"));
    void vaultOnly;
  }),

  S("tasks-vault-write-grant", "vault_write appears only under a profile that grants it, writes and commits a note inside the project's vault, and refuses escapes, backslashes, directories and a project with no vault", ["vault_write"], async (c) => {
    const vault = c.makeRepo();
    const p = await c.project(undefined, { vaultPath: vault });
    const plainAgent = await c.agent(p.id);
    const plain = await c.session(plainAgent.id, "worker");
    const pm = c.mcp(plain);
    await pm.init();
    c.check("a session without the grant has no vault_write", !(await pm.listTools()).some((t) => t.name === "vault_write"));

    const prof = await c.api.post("/api/profiles", { name: c.uniq("vw"), role: "worker", vaultWrite: true });
    c.status("a human makes a vaultWrite profile", prof, 201);
    const agent = await c.agent(p.id);
    c.status("and assigns it", await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.json.id }), 200);
    const sess = await c.session(agent.id, "worker");
    const m = c.mcp(sess);
    await m.init();
    c.check("the granted session lists vault_write", (await m.listTools()).some((t) => t.name === "vault_write"));
    const call = async (args) => (await m.call("vault_write", args)).data;

    c.eq("a note is written and committed", await call({ path: "Design/My Note.md", content: "hello vault" }), { ok: true, committed: true });
    c.eq("the file is on disk inside the vault", fs.readFileSync(path.join(vault, "Design", "My Note.md"), "utf8"), "hello vault");
    c.check("and the vault's git log carries a commit touching it", execFileSync("git", ["log", "--name-only", "--format=%s"], { cwd: vault, encoding: "utf8" }).replaceAll("\\", "/").includes("Design/My Note.md"));
    c.eq("an overwrite replaces the content", [(await call({ path: "Design/My Note.md", content: "second" })).ok, fs.readFileSync(path.join(vault, "Design", "My Note.md"), "utf8")], [true, "second"]);
    c.eq("a parent-directory escape is refused", await call({ path: "../escape.md", content: "x" }), { ok: false, reason: "traversal" });
    c.eq("and wrote nothing outside", fs.existsSync(path.join(vault, "..", "escape.md")), false);
    c.eq("a backslash path is refused", (await call({ path: "a\\b.md", content: "x" })).ok, false);
    c.eq("an absolute path is refused", (await call({ path: path.resolve(os.tmpdir(), "abs.md"), content: "x" })).ok, false);
    c.eq("a directory cannot be overwritten", await call({ path: "Design", content: "x" }), { ok: false, reason: "is-dir" });
    c.eq("none of the refusals left a file behind", fs.readdirSync(vault).filter((f) => !f.startsWith(".") && f !== "README.md").sort(), ["Design"]);

    const bare = await c.project(c.uniq("novault"));
    const bareAgent = await c.agent(bare.id);
    await c.api.post(`/api/agents/${bareAgent.id}`, { profileId: prof.json.id });
    const bs = await c.session(bareAgent.id, "worker");
    const bm = c.mcp(bs);
    await bm.init();
    c.eq("a project with no vault path answers an error and writes nothing", (await bm.call("vault_write", { path: "n.md", content: "x" })).data, { error: "no vault path for this project" });
  }),

  S("tasks-authenticated-request", "authenticated_request calls a granted connection with the secret injected server-side, refuses caller auth headers, bad paths, ungranted connections and redirects, and never echoes the secret", ["authenticated_request"], async (c) => {
    const seen = [];
    const srv = http.createServer((req, res) => {
      let body = "";
      req.on("data", (d) => (body += d));
      req.on("end", () => {
        seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, type: req.headers["content-type"], custom: req.headers["x-judge"], body });
        if (req.url.startsWith("/redirect")) { res.writeHead(302, { location: "/final" }); res.end(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hello: "world", echoed: req.url }));
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    try {
      const secret = "tok-judge-secret-123";
      const p = await c.project();
      const conn = await c.api.post("/api/connections", { name: c.uniq("local"), host: `127.0.0.1:${srv.address().port}`, secret, authScheme: "bearer", allowPlainHttp: true });
      c.status("a human creates a loopback connection that opts into plain http", conn, 201);
      const other = await c.api.post("/api/connections", { name: c.uniq("other"), host: "api.example.com", secret: "s", authScheme: "bearer" });
      const agent = await c.agent(p.id);
      c.status("and grants it to an agent", await c.api.post(`/api/agents/${agent.id}`, { connections: [conn.json.id] }), 200);
      const none = await c.session((await c.agent(p.id)).id, "worker");
      const nm = c.mcp(none);
      await nm.init();
      c.check("an agent without a grant has no authenticated_request", !(await nm.listTools()).some((t) => t.name === "authenticated_request"));
      const sess = await c.session(agent.id, "worker");
      const m = c.mcp(sess);
      await m.init();
      const call = async (args) => (await m.call("authenticated_request", args)).data;

      const get = await call({ connection: conn.json.id, path: "/x?y=1" });
      c.eq("a GET by id comes back with the status and the body", [get.ok, get.status, JSON.parse(get.body)], [true, 200, { hello: "world", echoed: "/x?y=1" }]);
      c.eq("the upstream saw the bearer secret that the caller never supplied", [seen[0].method, seen[0].url, seen[0].auth], ["GET", "/x?y=1", `Bearer ${secret}`]);
      const post = await call({ connection: conn.json.name, path: "/post", method: "POST", body: { a: 1 }, headers: { "x-judge": "yes" } });
      c.eq("a POST by connection name sends the JSON body and the extra header", [post.ok, seen[1].method, seen[1].body, seen[1].type, seen[1].custom], [true, "POST", '{"a":1}', "application/json", "yes"]);
      c.check("no response carries the secret", !JSON.stringify([get, post]).includes(secret));
      const red = await call({ connection: conn.json.id, path: "/redirect" });
      c.check("a redirect is reported, not followed", red.status === 302 && /final/.test(JSON.stringify(red)) && !seen.some((s) => s.url === "/final"), JSON.stringify(red).slice(0, 300));
      const hdr = await call({ connection: conn.json.id, path: "/x", headers: { Authorization: "Bearer evil" } });
      c.eq("a caller-set Authorization header is refused", [hdr.ok, hdr.error], [false, "the Authorization header is injected by Loom and may not be set by the caller"]);
      c.eq("a path that is not rooted is refused", [(await call({ connection: conn.json.id, path: "http://evil.example/" })).ok, (await call({ connection: conn.json.id, path: "http://evil.example/" })).error], [false, "path must start with '/'"]);
      const denied = await call({ connection: other.json.id, path: "/x" });
      c.check("a connection that is not granted is refused and the usable ones are named", denied.ok === false && /not permitted/.test(denied.error) && denied.usableConnections.map((u) => u.id).join() === conn.json.id, JSON.stringify(denied));
      c.eq("the refusals never reached the upstream", seen.map((s) => s.url), ["/x?y=1", "/post", "/redirect"]);
    } finally { srv.close(); }
  }),

  S("tasks-ssh-exec-guards", "ssh_exec appears only once an SSH connection is granted, refuses shell syntax, non-read verbs and an ungranted connection before anything is sent, holds a risky command for owner approval, and reports an unreachable host", ["ssh_exec"], async (c) => {
    const dir = tempDir("sk-");
    let key;
    try { execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "k")], { stdio: "ignore" }); key = fs.readFileSync(path.join(dir, "k"), "utf8"); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    const fp = `SHA256:${crypto.createHash("sha256").update("judge-host-key").digest("base64").replace(/=+$/, "")}`;
    const mk = (extra) => c.api.post("/api/connections/ssh", { name: c.uniq("ssh"), host: "127.0.0.1", port: 1, user: "judge", privateKey: key, hostKeyFingerprint: fp, ...extra });
    const ro = await mk({});
    const rw = await mk({ readOnly: false });
    c.eq("a read-only and a read-write connection exist", [ro.status, rw.status, ro.json.readOnly, rw.json.readOnly], [201, 201, true, false]);
    const p = await c.project();
    const bare = await c.session((await c.agent(p.id)).id, "worker");
    const bm = c.mcp(bare);
    await bm.init();
    c.check("a session with no grant has no ssh_exec", !(await bm.listTools()).some((t) => t.name === "ssh_exec"));
    const agent = await c.agent(p.id);
    c.status("a human grants the read-only connection", await c.api.post(`/api/agents/${agent.id}`, { connections: [ro.json.id] }), 200);
    const sess = await c.session(agent.id, "worker");
    const m = c.mcp(sess);
    await m.init();
    c.check("the granted session lists ssh_exec", (await m.listTools()).some((t) => t.name === "ssh_exec"));
    const run = async (connectionId, command) => (await m.call("ssh_exec", { connectionId, command })).data;

    c.eq("shell syntax is refused", await run(ro.json.id, "ls; id"), { ok: false, error: "command refused (shell-metacharacters)", reason: "shell-metacharacters" });
    c.eq("a pipeline is refused on a read-only connection", (await run(ro.json.id, "cat /etc/passwd | grep x")).reason, "shell-metacharacters");
    c.eq("a verb outside the read list is refused", (await run(ro.json.id, "rm -rf /tmp/x")).reason, "not-read-only-verb");
    c.eq("a connection that is not granted is refused", await run(rw.json.id, "uptime"), { ok: false, error: "connection not permitted for this session", reason: "connection-not-permitted" });
    c.eq("an unknown connection id is refused the same way", (await run(UNKNOWN, "uptime")).reason, "connection-not-permitted");
    const down = await run(ro.json.id, "uptime");
    c.eq("a permitted read verb is dialled and an unreachable host is reported as such", [down.ok, down.kind], [false, "unreachable"]);
    const agent2 = await c.agent(p.id);
    c.status("a human grants the read-write connection to a second agent", await c.api.post(`/api/agents/${agent2.id}`, { connections: [rw.json.id] }), 200);
    const m2 = c.mcp(await c.session(agent2.id, "worker"));
    await m2.init();
    const risky = (await m2.call("ssh_exec", { connectionId: rw.json.id, command: "rm -rf /tmp/judge-x" })).data;
    c.check("a risky command is held for owner approval, not run", risky.ok === false && risky.status === "awaiting-owner-approval" && typeof risky.approvalRequestId === "string", JSON.stringify(risky));
    const approval = (await c.api.get(`/api/questions/${risky.approvalRequestId}`)).json;
    c.check("the approval is a pending request that names the exact command", approval.state === "pending" && JSON.stringify(approval).includes("rm -rf /tmp/judge-x"), JSON.stringify(approval).slice(0, 300));
    c.eq("the identical command is still pending, not run, until the owner answers", (await m2.call("ssh_exec", { connectionId: rw.json.id, command: "rm -rf /tmp/judge-x" })).data.ok, false);
    c.check("no refusal answered with the private key", !JSON.stringify(down).includes("PRIVATE KEY"));
  }),
];
