// B1 DB round 4, a renamed reserved home (TS test reserved-home-rename-service-paths): the escalation and the audit hand-off still find their home by its stable marker.
import { waitFor } from "../lib/client.mjs";
import { S, own } from "../lib/runner.mjs";

export default [
  S("db-escalation-still-reaches-the-platform-home-after-the-owner-renames-it", "on a dev install a manager's platform_escalate files its card on the reserved Loom Platform home, and after the owner renames that home a second escalation with a different title lands on the same home as a separate card", ["platform_escalate", "PATCH /api/projects/:id", "GET /api/tasks/:id"], async (c) => {
    const mgr = await c.manager();
    const first = (await mgr.orch.call("platform_escalate", { title: "First escalation", detail: "before rename" })).data;
    const card = (await c.api.get(`/api/tasks/${first.taskId}`)).json;
    c.check("the first escalation files a card on a project other than the manager's own", !!card.projectId && card.projectId !== mgr.p.id, JSON.stringify(first));
    c.status("the owner renames the reserved home", await c.api.patch(`/api/projects/${card.projectId}`, { name: "My Renamed Loom Platform" }), 200);
    const second = (await mgr.orch.call("platform_escalate", { title: "Second, distinct escalation", detail: "after rename" })).data;
    c.check("the second escalation is accepted", !second.error && !!second.taskId, JSON.stringify(second));
    const card2 = (await c.api.get(`/api/tasks/${second.taskId}`)).json;
    c.eq("it lands on the same home as its own card", [card2.projectId, second.taskId !== first.taskId], [card.projectId, true]);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-audit-hand-off-still-reaches-the-live-home-operator-after-the-owner-renames-the-home", "the Workspace Auditor's audit_handoff reaches the one live home operator as delivered-live and nothing else, before the owner renames the setup home and after it", ["audit_handoff", "PATCH /api/projects/:id"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const operator = home.agents.find((a) => a.name === "Platform");
    const auditorAgent = home.agents.find((a) => a.name === "Workspace Auditor");
    const lead = await c.session(operator.id, "platform");
    const auditor = await c.session(auditorAgent.id, "workspace-auditor");
    const audit = c.mcp(auditor, "loom-user-audit");
    await audit.init();
    const bystander = await c.session((await c.agent((await c.project()).id)).id, "plain");
    await c.idle(lead.id);
    const base = { lead: c.promptsOf(lead.id).length, other: c.promptsOf(bystander.id).length };
    const turnTaken = async (n) => waitFor(async () => c.promptsOf(lead.id).length >= base.lead + n && (await c.sessionRow(lead.id))?.busy === false, { what: `the operator took hand-off ${n}` });
    const before = (await audit.call("audit_handoff", { count: 1 })).data;
    c.eq("before the rename the hand-off reaches the live operator", before.deliveryStatus, "delivered-live");
    await turnTaken(1);
    c.status("the owner renames the setup home", await c.api.patch(`/api/projects/${home.project.id}`, { name: "My Renamed Setup Home" }), 200);
    const after = (await audit.call("audit_handoff", { count: 2 })).data;
    c.eq("after the rename it still reaches the live operator", after.deliveryStatus, "delivered-live");
    await turnTaken(2);
    c.eq("only the operator took a turn for each hand-off, and the bystander session took none", [c.promptsOf(lead.id).length - base.lead, c.promptsOf(bystander.id).length - base.other], [2, 0]);
  }),
];
