// fs-git B1 round 35 item 1: a boot-filed first-sight defer notice reaches a manager through the manager's FIRST orchestration-MCP call, once (TS test mainline-watch-race-guards, the (defer-deliver) block L448-L460: L456 "below threshold: no nudge", L458 "the boot-sourced notice reaches the live manager").
// Reference: deliverPendingBootAlerts (service.ts:27358) returns 0 while the project has no live manager and otherwise claims each undelivered marker (compare-and-set of nudgedAt) and enqueues the nudge to every live manager; onOrchestrationMcpFirstSeen (service.ts:27466-27473) calls it on a manager session's first orchestration-MCP request.
// The TS test boots with a live manager, so the third boot delivers at once. A judge restart leaves no live manager when the third deferred boot files its marker, so the reachable delivery is this one: a manager started AFTER the boot delivers on its first MCP call.
// Anchors (never a sleep): the streak row for boots one and two, the marker row (parsed, source and nudgedAt) for boot three, the manager's own initialised MCP session (the real first request) for the delivery, and a second manager's initialised MCP session for the once-only reads.
// PLANTED: the origin/HEAD file in the canonical repo's git directory (garbage, a failed read).
import fs from "node:fs";
import path from "node:path";
import { own } from "../lib/runner.mjs";
import { waitFor } from "../lib/client.mjs";
import { openRead } from "../lib/legacy-db.mjs";

const TEXT = "first-sight-resolve-deferred";
const meta = (c, key) => {
  const db = openRead(c.daemon.loomHome);
  try { return db.prepare("SELECT value FROM app_meta WHERE key = ?").get(key)?.value ?? null; } finally { db.close(); }
};
const until = async (cond, what) => { try { await waitFor(cond, { what, timeoutMs: 60000 }); } catch { /* read by the checks */ } };

export default [
  own("boot-filed-first-sight-defer-notice-is-delivered-to-a-manager-on-its-first-mcp-call-and-only-once", "a defer notice filed at the third deferred boot with no manager live stays undelivered until a manager's first orchestration-MCP call, which delivers it once; a second manager's first call gets no copy", [], async (c) => {
    const repo = c.makeRepo();
    const head = path.join(repo, ".git", "refs", "remotes", "origin", "HEAD");
    fs.mkdirSync(path.dirname(head), { recursive: true });
    fs.writeFileSync(head, "garbage not a ref\n");
    const p = await c.project(undefined, { repoPath: repo });
    const streak = () => meta(c, `mainline-defer-streak:${p.id}:primary`);
    const marker = () => { const v = meta(c, `mainline-boot-alerted:${p.id}:primary`); return v === null ? null : JSON.parse(v); };
    const copies = (id) => c.promptsOf(id).reduce((n, t) => n + t.split(TEXT).length - 1, 0);
    const boot = async (n, cond, what) => { await c.daemon.restart(); await until(cond, `${what} (boot ${n})`); };

    await boot(1, () => streak() === "1", "the first deferred boot");
    await boot(2, () => streak() === "2", "the second deferred boot");
    c.eq("setup (PLANTED): after two deferred boots the streak row reads 2 and no marker exists", [streak(), marker()], ["2", null]);
    await boot(3, () => marker() !== null, "the third deferred boot filing its marker");
    const filed = marker();
    c.eq("the third deferred boot files one marker for this notice, boot-sourced and undelivered", [streak(), filed?.evidence, filed?.source, filed?.nudgedAt], ["3", [TEXT], "boot", null]);

    const first = await c.manager(p);
    await until(() => copies(first.sess.id) > 0, "the first manager receiving the notice");
    const got = c.promptsOf(first.sess.id).filter((t) => t.includes(TEXT));
    c.eq("the first manager's first MCP call delivers exactly one notice, with its own wording and not the bypass framing", [copies(first.sess.id), got.length, /bypass of the merge gate/.test(got[0] ?? ""), /git remote set-head origin -a/.test(got[0] ?? "")], [1, 1, false, true]);
    const claimed = marker();
    c.eq("the marker is claimed by that delivery and otherwise unchanged", [typeof claimed?.nudgedAt, claimed?.evidence, claimed?.source, claimed?.branch], ["string", filed?.evidence, filed?.source, filed?.branch]);

    const secondAgent = await c.agent(p.id, "mgr-second");
    const second = { sess: await c.session(secondAgent.id, "manager") };
    await c.mcp(second.sess, "loom-orchestration").init();
    await c.idle(second.sess.id);
    c.eq("a second manager, whose own first MCP session is initialised, gets no copy, the first still holds exactly one, and the marker is unchanged", [copies(second.sess.id), copies(first.sess.id), marker()?.nudgedAt], [0, 1, claimed?.nudgedAt]);

    for (const m of [first, second]) c.status("a manager is stopped", await c.api.post(`/api/sessions/${m.sess.id}/stop`, { mode: "hard" }), 200);
  }),
];
