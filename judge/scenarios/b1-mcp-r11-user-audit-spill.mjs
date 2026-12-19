// B1 MCP round 11: the workspace auditor's two single-value reads hand an oversized value back as a file in its own scratch directory (TS test user-audit-read-spill).
import fs from "node:fs";
import path from "node:path";
import { S } from "../lib/runner.mjs";

/** The inline budget in characters (the TS spill's own constant); every oversized fixture here is past it by 5000. */
const BUDGET = 48000;
const scratchOf = (c, sess) => path.resolve(c.daemon.loomHome, "tmp", "scratch", sess.id) + path.sep;
const read = (f) => (typeof f === "string" && fs.existsSync(f) ? fs.readFileSync(f, "utf8") : null);

async function auditorOf(c, project) {
  const sess = await c.session((await c.agent(project.id)).id, "workspace-auditor");
  const mcp = c.mcp(sess, "loom-user-audit");
  await mcp.init();
  return { sess, call: async (tool, args = {}) => (await mcp.call(tool, args)).data };
}

export default [
  S("mcp-workspace-auditor-agent-prompt-read-and-skill-read-spill-an-oversized-value-to-its-own-scratch-and-keep-a-small-one-inline", "the workspace auditor's agent_prompt_read of an agent whose startup prompt is past the inline budget answers a pointer to a file in its own scratch directory holding the prompt exactly, and skill_read does the same for an oversized skill, while a small prompt and a small skill stay inline with no file and an unknown agent or skill still answers its plain error", ["agent_prompt_read", "skill_read", "POST /api/agents/:id", "POST /api/skills", "PUT /api/skills/:name"], async (c) => {
    const p = await c.project(c.uniq("audspill"));
    const { sess, call } = await auditorOf(c, p);

    const bigPrompt = "A".repeat(BUDGET + 5000);
    const big = await c.agent(p.id);
    const small = await c.agent(p.id);
    c.status("(setup) the oversized prompt is set", await c.api.post(`/api/agents/${big.id}`, { startupPrompt: bigPrompt }), 200);
    c.status("(setup) the small prompt is set", await c.api.post(`/api/agents/${small.id}`, { startupPrompt: "small prompt" }), 200);
    const spilled = await call("agent_prompt_read", { agentId: big.id });
    c.eq("(A) an oversized prompt read is a pointer, not the inline prompt: the id, project and name, a file, its length and a note", [Object.keys(spilled).sort(), spilled.id, spilled.projectId, spilled.name, spilled.startupPromptChars], [["id", "name", "note", "projectId", "startupPromptChars", "startupPromptFile"], big.id, p.id, big.name, bigPrompt.length]);
    c.check("(A) the file is inside this auditor session's own scratch directory", typeof spilled.startupPromptFile === "string" && path.resolve(spilled.startupPromptFile).startsWith(scratchOf(c, sess)), String(spilled.startupPromptFile));
    c.eq("(A) the file holds the prompt exactly", read(spilled.startupPromptFile) === bigPrompt, true);
    const inline = await call("agent_prompt_read", { agentId: small.id });
    c.eq("(A) a small prompt stays inline: the id, project, name and prompt, and no file", [Object.keys(inline).sort(), inline.startupPrompt], [["id", "name", "projectId", "startupPrompt"], "small prompt"]);
    c.eq("(A) an unknown agent answers its plain error", await call("agent_prompt_read", { agentId: "no-such-agent" }), { error: "agent not found" });

    const skillName = (label) => c.uniq(label).toLowerCase().replace(/[^a-z0-9-]/g, "-");
    const bigName = skillName("audbig");
    const smallName = skillName("audsmall");
    const bigBody = "S".repeat(BUDGET + 5000);
    const bigText = `---\nname: ${bigName}\ndescription: oversized\n---\n${bigBody}`;
    for (const [name, text] of [[bigName, bigText], [smallName, `---\nname: ${smallName}\ndescription: tiny\n---\nsmall body`]]) {
      c.status(`(setup) skill ${name} is created`, await c.api.post("/api/skills", { name }), 201);
      c.onDone(() => c.api.del(`/api/skills/${name}`));
      c.status(`(setup) skill ${name} gets its text`, await c.api.put(`/api/skills/${name}`, { content: text }), 200);
    }
    const bigSkill = await call("skill_read", { name: bigName });
    c.eq("(B) an oversized skill read is a pointer: the name, a file, its length and a note, and no inline content", [Object.keys(bigSkill).sort(), bigSkill.name, bigSkill.contentChars], [["contentChars", "contentFile", "name", "note"], bigName, bigText.length]);
    c.check("(B) the file is inside this auditor session's own scratch directory", typeof bigSkill.contentFile === "string" && path.resolve(bigSkill.contentFile).startsWith(scratchOf(c, sess)), String(bigSkill.contentFile));
    c.eq("(B) the file holds the skill text exactly", read(bigSkill.contentFile) === bigText, true);
    const smallSkill = await call("skill_read", { name: smallName });
    c.eq("(B) a small skill stays inline: its name and content, and no file", [Object.keys(smallSkill).sort(), smallSkill.content?.includes("small body")], [["content", "name"], true]);
    c.eq("(B) an unknown skill answers its plain error", await call("skill_read", { name: "no-such-skill" }), { error: "skill not found" });
  }),
];
