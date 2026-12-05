// B1 MCP round 5: the manager's escalation_status lifecycle (TS test escalation-status).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { waitFor } from "../lib/client.mjs";
import { own } from "../lib/runner.mjs";

const git = (dir, ...args) => execFileSync("git", ["-c", "user.email=judge@loom.test", "-c", "user.name=judge", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
const errOf = (d) => (typeof d?.error === "string" ? d.error : "");

export default [
  own("mcp-escalation-status-follows-the-platform-card-from-pending-to-triaged-to-resolved-and-closed", "a manager's escalation_status reads its filed escalation as pending in the landing lane, in_progress with the refined title once the Lead moves it, triaged (never resolved) in the terminal column with or without a destination link, resolved only once the destination card's own commit is verified merged, and closed with its filed title once the card is deleted, with the list bounded to open items unless includeResolved is passed", ["escalation_status", "platform_escalate", "project_task_create"], async (c) => {
    const pA = await c.project(c.uniq("escA"));
    const mgr = await c.manager(pA);
    const call = async (m, tool, args = {}) => (await m.orch.call(tool, args)).data;
    const status = (args = {}) => call(mgr, "escalation_status", args);
    const home = (await c.api.get("/api/setup/home")).json;
    const lead = c.mcp(await c.session(home.agents[0].id, "platform"), "loom-platform");
    await lead.init();

    const names = (await mgr.orch.listTools()).map((t) => t.name);
    c.check("(1) escalation_status is on the manager surface", names.includes("escalation_status"), names.join());
    const w = await c.worker(mgr, { title: "feat(judge): escalation worker" });
    const wnames = (await (await w.mcp("loom-orchestration")).listTools()).map((t) => t.name);
    c.check("(1) and absent from the worker surface", !wnames.includes("escalation_status"), wnames.join());
    const wcall = await (await w.mcp("loom-orchestration")).call("escalation_status", {});
    c.check("(1) a worker dialling it anyway is refused", wcall.isError || errOf(wcall.data) !== "" || wcall.status !== 200, JSON.stringify(wcall.data).slice(0, 200));

    const esc1 = await call(mgr, "platform_escalate", { title: "worker_merge gate hangs on a slow build", detail: "Three workers stalled 4+ min.", severity: "high" });
    c.check("(setup) the escalation is filed on a Platform card", !!esc1.taskId && !esc1.error, JSON.stringify(esc1));
    const t1 = esc1.taskId;
    const list1 = await status();
    c.check("(2) the list (no taskId) answers found true with exactly the one escalation", list1.found === true && Array.isArray(list1.escalations) && list1.escalations.length === 1 && list1.escalations[0].taskId === t1, JSON.stringify(list1));
    c.check("(2) a fresh escalation reads pending in the landing lane", list1.escalations[0].status === "pending" && list1.escalations[0].columnKey === "backlog", JSON.stringify(list1.escalations[0]));
    const direct = await status({ taskId: t1 });
    c.check("(2) the direct query returns the same card with its filed title", direct.found === true && direct.escalation.taskId === t1 && direct.escalation.status === "pending" && direct.escalation.title === "worker_merge gate hangs on a slow build", JSON.stringify(direct));
    c.eq("(2) and one filed event", direct.escalation.count, 1);

    c.status("(setup) the Lead picks it up: the card moves off the landing lane and its title is refined", await c.api.post(`/api/tasks/${t1}`, { columnKey: "review", title: "Fix: worker_merge gate hangs on slow build (picked up)" }), 200);
    const picked = await status({ taskId: t1 });
    c.check("(3) the card reads in_progress with the refined current title", picked.escalation.status === "in_progress" && picked.escalation.columnKey === "review" && picked.escalation.title === "Fix: worker_merge gate hangs on slow build (picked up)", JSON.stringify(picked.escalation));
    c.status("(setup) the card moves into the terminal column with no destination linked", await c.api.post(`/api/tasks/${t1}`, { columnKey: "done" }), 200);
    const closedCol = await status({ taskId: t1 });
    c.check("(4) a terminal-column card with no destination link reads triaged, never resolved, and carries no triagedTo", closedCol.escalation.status === "triaged" && closedCol.escalation.columnKey === "done" && closedCol.escalation.triagedTo === null, JSON.stringify(closedCol.escalation));

    const dest = (await lead.call("project_task_create", { projectId: pA.id, title: "fix: the actual bug behind T1", resolvesEscalation: t1 })).data;
    c.check("(setup) the Lead files the fix card on the origin project and links the escalation", typeof dest.id === "string" && !dest.error, JSON.stringify(dest).slice(0, 300));
    const linked = await status({ taskId: t1 });
    c.check("(5) linked but the destination not yet merged: still triaged, never resolved", linked.escalation.status === "triaged" && linked.escalation.triagedTo?.taskId === dest.id && linked.escalation.triagedTo?.projectId === pA.id && linked.escalation.triagedTo?.projectName === pA.name && linked.escalation.triagedTo?.merged === null, JSON.stringify(linked.escalation));
    const branch = `loom/${createHash("sha256").update(dest.id).digest("hex").slice(0, 12)}`;
    git(pA.repoPath, "commit", "--allow-empty", "-q", "-m", "fix(x): landed the real fix", "-m", `Loom-Worker-Branch: ${branch}`);
    const resolved = await waitFor(async () => { const s = await status({ taskId: t1 }); return s.escalation?.status === "resolved" ? s : null; }, { what: "the escalation derives to resolved from the destination's landed commit", timeoutMs: 20000 });
    c.check("(6) once the destination's commit is verified landed the status derives to resolved with its short sha", resolved.escalation.status === "resolved" && typeof resolved.escalation.triagedTo?.merged?.sha === "string", JSON.stringify(resolved.escalation));

    const esc2 = await call(mgr, "platform_escalate", { title: "second escalation from project A", detail: "filed later", severity: "low" });
    const t2 = esc2.taskId;
    c.status("(setup) the first card is deleted", await c.api.del(`/api/tasks/${t1}`), 200);
    const gone = await status({ taskId: t1 });
    c.check("(7) a deleted card reads closed with a null columnKey", gone.found === true && gone.escalation.status === "closed" && gone.escalation.columnKey === null, JSON.stringify(gone));
    c.eq("(7) with the ORIGINALLY filed title, no live row left to read a refined one", gone.escalation.title, "worker_merge gate hangs on a slow build");
    const open = await status();
    c.check("(8) the default list holds only the open escalation, the closed one is bounded out", open.escalations.length === 1 && open.escalations[0].taskId === t2 && open.escalations[0].status === "pending", JSON.stringify(open));
    const all = await status({ includeResolved: true });
    c.check("(8) includeResolved restores the history: the closed first escalation and the pending second", all.escalations.length === 2 && all.escalations.some((e) => e.taskId === t1 && e.status === "closed") && all.escalations.some((e) => e.taskId === t2 && e.status === "pending"), JSON.stringify(all));
  }),

  own("mcp-escalation-status-is-scoped-to-the-managers-own-project-resolves-an-id-prefix-and-collapses-a-re-escalated-card-to-one-row", "escalation_status never shows another project's escalation (a real foreign id, an 8-character prefix of it and an unknown id all read found false, with an empty list for a manager that filed nothing), an 8-character prefix of an own card resolves to the same escalation as its full id, and a card re-escalated ten times is one row with a count of 11 in the list, by prefix and by full id", ["escalation_status", "platform_escalate"], async (c) => {
    const mgrA = await c.manager(await c.project(c.uniq("escA")));
    const mgrB = await c.manager(await c.project(c.uniq("escB")));
    const call = async (m, tool, args = {}) => (await m.orch.call(tool, args)).data;
    const t2 = (await call(mgrA, "platform_escalate", { title: "second escalation from project A", detail: "filed under A", severity: "low" })).taskId;
    c.check("(setup) A's escalation is filed", typeof t2 === "string", String(t2));

    const agent2 = await c.agent(mgrA.p.id, c.uniq("mgr-two"));
    const sess2 = await c.session(agent2.id, "manager").catch(() => null);
    c.check("(setup) a second manager session of the same project is started on another agent", !!sess2, "");
    const other = { orch: null };
    if (sess2) { other.orch = c.mcp(sess2, "loom-orchestration"); await other.orch.init(); }
    c.check("(setup) the second manager's orchestration client is up", !!other.orch, "");
    const seen = other.orch ? await call(other, "escalation_status", { taskId: t2 }) : null;
    c.check("(0) a different manager session of the same project sees the escalation filed by the first, pending", seen?.found === true && seen.escalation.taskId === t2 && seen.escalation.status === "pending", JSON.stringify(seen));
    const seenList = other.orch ? await call(other, "escalation_status", {}) : null;
    c.check("(0) and its default list holds that one open escalation", seenList?.escalations?.length === 1 && seenList.escalations[0].taskId === t2 && seenList.escalations[0].status === "pending", JSON.stringify(seenList));
    const bDirect = await call(mgrB, "escalation_status", { taskId: t2 });
    c.check("(1) a manager of another project asking for A's real card id gets found false and no error", bDirect.found === false && bDirect.error === undefined, JSON.stringify(bDirect));
    const bList = await call(mgrB, "escalation_status", {});
    c.check("(1) that manager's own list is empty, it filed nothing", bList.found === true && bList.escalations.length === 0, JSON.stringify(bList));
    const ghost = await call(mgrB, "escalation_status", { taskId: "not-a-real-task-id" });
    c.eq("(1) an unknown id reads found false, indistinguishable from another project's real id", ghost.found, false);
    const prefix = t2.slice(0, 8);
    const own8 = await call(mgrA, "escalation_status", { taskId: prefix });
    c.check("(2) an 8-character prefix of an own card resolves to the same escalation as the full id", own8.found === true && own8.escalation.taskId === t2 && own8.escalation.status === "pending", JSON.stringify(own8));
    const foreign8 = await call(mgrB, "escalation_status", { taskId: prefix });
    c.check("(2) the same prefix from the other project's manager still reads found false", foreign8.found === false && foreign8.error === undefined, JSON.stringify(foreign8));

    const t3 = (await call(mgrA, "platform_escalate", { title: "third escalation re-escalated repeatedly", detail: "initial file", severity: "low" })).taskId;
    for (let i = 0; i < 10; i++) {
      const f = await call(mgrA, "platform_escalate", { title: `re-escalation update ${i}`, detail: `update ${i}`, severity: "low", followUpOn: t3 });
      if (f.taskId !== t3 || f.error) c.check(`(setup) follow-up ${i} appends onto the same card`, false, JSON.stringify(f));
    }
    const byPrefix = await call(mgrA, "escalation_status", { taskId: t3.slice(0, 8) });
    c.check("(3) a prefix of a card with eleven escalation rows resolves, never ambiguous against itself", byPrefix.found === true && byPrefix.escalation.taskId === t3 && byPrefix.error === undefined, JSON.stringify(byPrefix));
    const full = await call(mgrA, "escalation_status", { taskId: t3 });
    c.check("(3) the full id resolves too, reporting the eleven rows as its count", full.found === true && full.escalation.taskId === t3 && full.escalation.count === 11, JSON.stringify(full));
    const list = await call(mgrA, "escalation_status", { includeResolved: true });
    const rows3 = list.escalations.filter((e) => e.taskId === t3);
    c.check("(4) list mode returns exactly one row for the re-escalated card, counting its eleven events", rows3.length === 1 && rows3[0].count === 11, JSON.stringify(rows3));
    c.check("(4) the once-filed card stays one row with count 1, and the list holds two distinct cards, not twelve events", list.escalations.length === 2 && list.escalations.find((e) => e.taskId === t2)?.count === 1, JSON.stringify(list.escalations.map((e) => [e.taskId.slice(0, 8), e.count])));
  }),
];
