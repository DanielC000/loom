// Card-policy REST the web e2e suite leans on: a stored rule matches by conventional-commit type/scope, reports unmet per card, can be waived with a reason and revoked, and card ids are stored in full.
import { S } from "../lib/runner.mjs";

export default [
  S("e2e-card-policies-match-unmet-waive", "a stored policy marks only matching cards unmet, a waiver needs a reason and flips the verdict, revoking restores it, and card ids are resolved to full ids or refused", ["PATCH /api/projects/:id/config", "GET /api/tasks/:id/policy", "GET /api/projects/:id/card-policy-status", "POST /api/tasks/:id/policy-waivers"], async (c) => {
    const p = await c.project();
    const mk = async (title) => (await c.api.post(`/api/projects/${p.id}/tasks`, { title, columnKey: "in_progress" })).json;
    const target = await mk("feat(web): policy target");
    const other = await mk("docs(web): policy bystander");
    const rule = { id: "approved-web", name: "Approved web", match: { types: ["feat"], scopes: ["web"] }, require: [{ kind: "approved-request" }] };
    c.status("store the rule", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: [rule] } } }), 200);
    c.eq("it is stored verbatim", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config.orchestration.cardPolicies, [rule]);
    c.eq("the matching card is unmet", (await c.api.get(`/api/tasks/${target.id}/policy`)).json.policy.map((r) => [r.policyId, r.requirement, r.status]), [["approved-web", "approved-request", "unmet"]]);
    c.eq("the bystander has no policy rows", (await c.api.get(`/api/tasks/${other.id}/policy`)).json.policy, []);
    c.eq("the project status counts only the matching card as blocking", (await c.api.get(`/api/projects/${p.id}/card-policy-status`)).json.tasks, { [target.id]: { blocking: 1, total: 1 } });

    const noReason = await c.api.post(`/api/tasks/${target.id}/policy-waivers`, { policyId: "approved-web", requirement: "approved-request" });
    c.eq("a waiver always carries a reason", [noReason.status, noReason.json?.error], [400, "reason is required (1..500 chars)"]);
    c.eq("and the refusal changed nothing", (await c.api.get(`/api/tasks/${target.id}/policy`)).json.policy[0].status, "unmet");
    c.status("waive with a reason", await c.api.post(`/api/tasks/${target.id}/policy-waivers`, { policyId: "approved-web", requirement: "approved-request", reason: "owner approved in chat" }), 200);
    const waived = (await c.api.get(`/api/tasks/${target.id}/policy`)).json.policy[0];
    c.eq("the requirement reads waived", [waived.status, waived.detail], ["waived", "waived by the owner"]);
    c.eq("the card no longer blocks (total still counts it)", (await c.api.get(`/api/projects/${p.id}/card-policy-status`)).json.tasks, { [target.id]: { blocking: 0, total: 1 } });
    const revoked = await c.api.req("DELETE", `/api/tasks/${target.id}/policy-waivers`, { policyId: "approved-web", requirement: "approved-request" });
    c.eq("revoking removes the waiver", [revoked.status, revoked.json], [200, { ok: true, removed: true }]);
    c.eq("and the requirement is unmet again", (await c.api.get(`/api/tasks/${target.id}/policy`)).json.policy[0].status, "unmet");

    c.status("store a rule by card id prefix", await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: [{ id: "listed", name: "Listed", match: { cardIds: [other.id.slice(0, 8)] }, require: [{ kind: "approved-request" }] }] } } }), 200);
    c.eq("the stored rule carries the FULL id", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config.orchestration.cardPolicies[0].match.cardIds, [other.id]);
    const unknown = await c.api.patch(`/api/projects/${p.id}/config`, { config: { orchestration: { cardPolicies: [{ id: "bad", name: "Bad", match: { cardIds: ["deadbeef"] }, require: [{ kind: "approved-request" }] }] } } });
    c.status("an unknown card id", unknown, 400);
    c.eq("is refused naming the policy and the id", unknown.json?.error, "invalid config: card policy 'bad': card id 'deadbeef' matches no card on this project");
    c.eq("the refused write left the earlier rule in place", (await c.api.get("/api/projects")).json.find((x) => x.id === p.id).config.orchestration.cardPolicies.map((r) => r.id), ["listed"]);
    c.status("unset clears all policies", await c.api.patch(`/api/projects/${p.id}/config`, { unset: ["orchestration.cardPolicies"] }), 200);
    c.eq("and the status is empty again", (await c.api.get(`/api/projects/${p.id}/card-policy-status`)).json, { tasks: {} });
  }),
];
