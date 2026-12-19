// B1 REST round 2, credentials and what a response may carry: agent credential grants (TS test agent-credential-grant-write) and the inbox attachment projection (attachment-rest-redaction).
import fs from "node:fs";
import path from "node:path";
import { S, own } from "../lib/runner.mjs";

const RESERVED = ["browser-testing", "document-conversion", "playwright", "markitdown", "codescape", "loom-tasks", "loom-orchestration", "loom-platform", "loom-audit", "loom-user-audit", "loom-setup", "loom-run"];
const RESERVED_ERROR = `capabilities may not name a reserved builtin slug (${RESERVED.join(", ")}) — those stay on the Profile's browserTesting/documentConversion fields`;

const walk = (value, visit, trail = "$") => {
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) { visit({ key: k, trail }); walk(v, visit, `${trail}.${k}`); }
  } else visit({ value, trail });
};

export default [
  own("rest-agent-credential-grants-are-validated-at-write-time", "a human's agent write grants a same-project or global connection, refuses a different project's connection (through connections and through a capability binding) naming the id and changing nothing, refuses reserved built-in capability slugs and bad shapes, and refuses a capability grant on a codex-profiled agent in either direction of a profile change", ["POST /api/agents/:id", "POST /api/capabilities", "POST /api/connections", "PUT /api/profiles/:id"], async (c) => {
    const pA = await c.project(c.uniq("ga"));
    const pB = await c.project(c.uniq("gb"));
    const mkConn = async (name, extra) => (await c.api.post("/api/connections", { name: c.uniq(name), host: `${name}.example`, secret: `sek-${name}`, authScheme: "bearer", ...extra })).json;
    const connA = await mkConn("ca", { projectId: pA.id });
    const connB = await mkConn("cb", { projectId: pB.id });
    const connG = await mkConn("cg", { authScheme: "api-key" });
    const oauth = await c.api.post("/api/connections/oauth", { name: c.uniq("co"), host: "oauth.example.com", provider: "custom", clientId: "cid", clientSecret: "csecret", authUrl: "https://o.example/auth", tokenUrl: "https://o.example/token", scopes: ["read"] });
    c.status("an oauth connection to bind", oauth, 201);
    const mkCap = async (slug) => c.api.post("/api/capabilities", { slug, name: slug, description: "judge capability", transport: "stdio", kind: "bundled", provision: { command: process.execPath, args: [] }, toolAllowlist: [], wantsScratchDir: false, requiresConnection: true, secretEnvVar: `${slug.replaceAll("-", "_").toUpperCase()}_TOKEN` });
    const slug1 = c.uniq("gc1");
    const slug2 = c.uniq("gc2");
    c.status("a capability that requires a connection", await mkCap(slug1), 201);
    c.status("and a second one", await mkCap(slug2), 201);

    const agentRow = async (id, pid) => (await c.api.get(`/api/projects/${pid}/agents`)).json.find((a) => a.id === id);
    const post = (id, body) => c.api.post(`/api/agents/${id}`, body);
    const agentA = await c.agent(pA.id, c.uniq("agA"));

    const ok = await post(agentA.id, { connections: [connA.id, connG.id] });
    c.eq("(2a) a same-project plus a global connection is granted", [ok.status, ok.json?.connections], [200, [connA.id, connG.id]]);
    c.eq("(2a) and the grant is what the agent list reads back", (await agentRow(agentA.id, pA.id)).connections, [connA.id, connG.id]);

    const cross = await post(agentA.id, { connections: [connB.id] });
    c.eq("(2b) a connection of another project is refused 400 naming the id", [cross.status, cross.json], [400, { error: `cannot grant connection '${connB.id}': it is scoped to a different project than this agent — an agent may only be granted a connection that is global or scoped to its own project` }]);
    c.eq("(2b) the refused write did not land", (await agentRow(agentA.id, pA.id)).connections, [connA.id, connG.id]);

    const crossCap = await post(agentA.id, { capabilities: [{ slug: slug2, connectionId: connB.id }] });
    c.eq("(2b-2) the same refusal through a capability's connectionId", [crossCap.status, crossCap.json?.error], [400, `cannot grant connection '${connB.id}': it is scoped to a different project than this agent — an agent may only be granted a connection that is global or scoped to its own project`]);
    c.eq("(2b-2) and no capability landed", (await agentRow(agentA.id, pA.id)).capabilities, []);

    for (const slug of RESERVED) {
      const r = await post(agentA.id, { capabilities: [{ slug }] });
      if (!c.eq(`(0/2c) the reserved built-in slug ${slug} is refused 400 with the reserved-slug text`, [r.status, r.json], [400, { error: RESERVED_ERROR }])) break;
    }
    c.eq("(0) a non-string connection id is a 400", [(await post(agentA.id, { connections: ["ok", 5] })).status, (await post(agentA.id, { connections: ["ok", 5] })).json], [400, { error: "connections must be a string[]" }]);
    c.eq("(0) a capability without a slug is a 400", [(await post(agentA.id, { capabilities: [{ connectionId: connA.id }] })).status, (await post(agentA.id, { capabilities: [{ connectionId: connA.id }] })).json], [400, { error: "capabilities must be an array of {slug: string, connectionId?: string}" }]);
    const owner = await post(agentA.id, { capabilities: [{ slug: "some-owner-capability" }] });
    c.eq("(0, negative control) a non-reserved slug is still accepted", [owner.status, owner.json?.capabilities], [200, [{ slug: "some-owner-capability" }]]);
    c.eq("(0) none of the refused writes changed the connections", (await agentRow(agentA.id, pA.id)).connections, [connA.id, connG.id]);

    const bound = await post(agentA.id, { capabilities: [{ slug: slug1, connectionId: oauth.json.id }] });
    c.eq("(2d) an oauth connection bound to a capability that requires a connection is refused 400", bound.status, 400);
    c.check("(2d) and the refusal names the capability or the binding (not a generic error)", typeof bound.json?.error === "string" && bound.json.error.includes(slug1), JSON.stringify(bound.json));
    c.eq("(2d) it did not land: the capability list is still the one control write", (await agentRow(agentA.id, pA.id)).capabilities, [{ slug: "some-owner-capability" }]);

    const codex = (await c.api.post("/api/profiles", { name: c.uniq("codexrig"), role: "worker", harness: "codex" })).json;
    const claude = (await c.api.post("/api/profiles", { name: c.uniq("clauderig"), role: "worker" })).json;
    c.check("two profiles, one codex and one claude", codex?.harness === "codex" && claude?.harness !== "codex", JSON.stringify([codex, claude]));
    const onCodex = await c.agent(pA.id, c.uniq("agCodex"));
    c.status("an agent bound to the codex profile", await post(onCodex.id, { profileId: codex.id }), 200);
    const refusedCodex = await post(onCodex.id, { capabilities: [{ slug: slug1 }] });
    c.eq("(2e) a capability grant on a codex-profiled agent is refused 400 naming codex", [refusedCodex.status, /codex/.test(refusedCodex.json?.error ?? "")], [400, true]);
    c.eq("(2e) and did not land", (await agentRow(onCodex.id, pA.id)).capabilities, []);

    const onClaude = await c.agent(pA.id, c.uniq("agClaude"));
    c.status("an agent bound to the claude profile", await post(onClaude.id, { profileId: claude.id }), 200);
    const landed = await post(onClaude.id, { capabilities: [{ slug: "some-other-slug" }] });
    c.eq("(2e, negative control) the same grant on a claude-profiled agent lands", [landed.status, landed.json?.capabilities], [200, [{ slug: "some-other-slug" }]]);
    const rebind = await post(onClaude.id, { profileId: codex.id });
    c.eq("(2e) rebinding that capability-carrying agent onto the codex profile is refused 400", [rebind.status, (await agentRow(onClaude.id, pA.id)).profileId], [400, claude.id]);
    const flip = await c.api.put(`/api/profiles/${claude.id}`, { harness: "codex" });
    c.eq("(2e) flipping the claude profile to codex under that agent is refused 400 and the profile stays", [flip.status, (await c.api.get(`/api/profiles/${claude.id}`)).json.harness !== "codex"], [400, true]);

    const switchIn = await c.agent(pA.id, c.uniq("agIn"));
    const inRes = await post(switchIn.id, { profileId: codex.id, capabilities: [{ slug: slug1 }] });
    c.eq("(2f) one write moving a profile-less agent onto codex while granting a capability is refused 400", inRes.status, 400);
    c.eq("(2f) and the profile did not move", (await agentRow(switchIn.id, pA.id)).profileId, null);
    const switchOut = await c.agent(pA.id, c.uniq("agOut"));
    c.status("an agent on the codex profile", await post(switchOut.id, { profileId: codex.id }), 200);
    const outRes = await post(switchOut.id, { profileId: null, capabilities: [{ slug: slug1 }] });
    c.eq("(2f, negative control) one write clearing the codex profile while granting the same capability lands", [outRes.status, outRes.json?.profileId, outRes.json?.capabilities], [200, null, [{ slug: slug1 }]]);
  }),

  S("rest-request-attachments-are-listed-without-their-store-names", "an inbox request with attachments reads back, on the list and on the single read, only the public attachment fields: neither the file's original absolute path nor its stored file name appears as a key or a value anywhere in the response", ["GET /api/questions", "GET /api/questions/:id", "question_ask"], async (c) => {
    const p = await c.project();
    const mgr = await c.manager(p);
    const file = path.join(p.repoPath, "secret-looking-name.txt");
    fs.writeFileSync(file, "attachment body\n");
    const asked = (await mgr.orch.call("question_ask", { title: "att", body: "b", type: "input", attachments: [{ path: file, label: "Mockup" }] })).data;
    c.check("an ask with an attachment is filed", typeof asked?.questionId === "string", JSON.stringify(asked));
    const list = (await c.api.get("/api/questions")).json.find((q) => q.id === asked.questionId);
    const one = (await c.api.get(`/api/questions/${asked.questionId}`)).json;
    const publicKeys = (a) => Object.keys(a).sort();
    for (const [label, row] of [["list", list], ["single read", one]]) {
      c.eq(`the ${label} row carries the one attachment with its label and kind`, [row?.attachments?.length, row?.attachments?.[0]?.label, row?.attachments?.[0]?.kind], [1, "Mockup", "text"]);
      const keys = publicKeys(row.attachments[0]);
      c.check(`the ${label} attachment has the public fields and neither internal key (${keys.join(",")})`, !keys.includes("originalPath") && !keys.includes("storedFilename") && keys.includes("id") && keys.includes("label") && keys.includes("kind"), keys.join(","));
      const leaks = [];
      walk(row, ({ key, value, trail }) => {
        if (key === "originalPath" || key === "storedFilename") leaks.push(`${trail}.${key}`);
        if (typeof value === "string" && (value.includes(file) || value.includes(path.basename(file)) || value.includes(p.repoPath))) leaks.push(`${trail}=${value}`);
      });
      c.eq(`nothing in the ${label} row names the original path, the repo path or the stored file name`, leaks, []);
    }
  }),
];
