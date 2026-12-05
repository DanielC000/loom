// B1 MCP round 12: the full session lists project an unset harness as an explicit null (TS test session-list-harness-read), on the Lead's list_all_sessions and the auditor's list_sessions.
import { editLive } from "../lib/legacy-db.mjs";
import { lead } from "../lib/surfaces.mjs";
import { own } from "../lib/runner.mjs";

const rowsOf = (d) => (Array.isArray(d) ? d : d?.sessions);

export default [
  own("mcp-the-full-session-lists-read-an-unset-harness-as-null-and-a-set-one-as-stored-and-the-summary-omits-it", "list_all_sessions on the Lead and list_sessions on the auditor, with full:true, carry a harness key on every row, null for a session that never set one and the stored value for one set to codex, and list_all_sessions without full carries no harness key on either row", ["list_all_sessions", "list_sessions", "POST /api/sessions"], async (c) => {
    const p = await c.project(c.uniq("hr"));
    const agent = await c.agent(p.id);
    const unset = await c.session(agent.id);
    const codex = await c.session(agent.id);
    editLive(c, (db) => db.prepare("UPDATE sessions SET harness = 'codex' WHERE id = ?").run(codex.id));
    const L = await lead(c);
    const auditSess = await c.session(agent.id, "auditor");
    const A = c.mcp(auditSess, "loom-audit");
    await A.init();

    const full = rowsOf(await L.call("list_all_sessions", { projectId: p.id, full: true }));
    const fu = full.find((s) => s.id === unset.id);
    const fc = full.find((s) => s.id === codex.id);
    c.eq("list_all_sessions full:true: the set harness reads as stored and the unset one reads null", [fc?.harness, fu?.harness], ["codex", null]);
    c.eq("list_all_sessions full:true: the harness key is present on both rows", [fc && "harness" in fc, fu && "harness" in fu], [true, true]);

    const summary = rowsOf(await L.call("list_all_sessions", { projectId: p.id }));
    c.eq("list_all_sessions without full lists both sessions and no row carries a harness key", [summary.some((s) => s.id === unset.id) && summary.some((s) => s.id === codex.id), summary.filter((s) => "harness" in s).length], [true, 0]);

    const audit = rowsOf((await A.call("list_sessions", { scope: "live", projectId: p.id, full: true })).data);
    const au = audit.find((s) => s.id === unset.id);
    const ac = audit.find((s) => s.id === codex.id);
    c.eq("audit list_sessions full:true: the set harness reads as stored and the unset one reads null", [ac?.harness, au?.harness], ["codex", null]);
    c.eq("audit list_sessions full:true: the harness key is present on both rows", [ac && "harness" in ac, au && "harness" in au], [true, true]);
  }),
];
