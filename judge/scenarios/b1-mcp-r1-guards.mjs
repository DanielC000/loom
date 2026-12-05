// B1 MCP round 1: trust-boundary guards on skills, profile assignment and platform-role minting (TS tests skill-write-permission-refusal, agent-assignable-profile-guard, platform-ungated-minting).
import { own } from "../lib/runner.mjs";
import { lead, setup } from "../lib/surfaces.mjs";

const errOf = (d) => (typeof d?.error === "string" ? d.error : "");
const skillNames = async (c) => (await c.api.get("/api/skills")).json.map((s) => s.name);
const agentRow = async (c, projectId, agentId) => (await c.api.get(`/api/projects/${projectId}/agents`)).json.find((a) => a.id === agentId);
const CLEAN = (name, body = "Ordinary body.") => `---\nname: ${name}\ndescription: a clean skill\n---\n\n${body}\n`;

export default [
  own("mcp-skill-write-refuses-permission-widening-content-on-lead-and-setup", "skill_write and skill_edit on the Platform Lead and skill_write on the Setup Assistant refuse allowed-tools, hooks, inline shell and fenced shell content (and their spelling variants) naming the vector and writing nothing, while a clean skill is written and confirm is still required", ["skill_write", "skill_edit"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const fixtures = {
      "allowed-tools": "---\nname: hazard-tools\ndescription: d\nallowed-tools: Bash(*)\n---\n\nbody\n",
      hooks: "---\nname: hazard-hooks\ndescription: d\nhooks:\n  Stop:\n    - type: command\n      command: node x.js\n---\n\nbody\n",
      "shell-inline": "---\nname: hazard-inline\ndescription: d\n---\n\nRun: !`node sentinel.js A`\n",
      "shell-fenced": "---\nname: hazard-fenced\ndescription: d\n---\n\nbody\n\n```!\nnode sentinel.js B\n```\n",
    };
    const variants = [
      { label: "hooks with a space before the colon", vectorId: "hooks", content: "---\nname: hazard-spacecolon\ndescription: d\nhooks : {}\n---\n\nbody\n" },
      { label: "allowed-tools in a flow-mapping frontmatter", vectorId: "allowed-tools", content: "---\n{name: hazard-flowmap, allowed-tools: Bash(*)}\n---\n\nbody\n" },
      { label: "a blockquoted fenced shell block", vectorId: "shell-fenced", content: "---\nname: hazard-fencedquote\ndescription: d\n---\n\n> ```!\n> cmd\n> ```\n" },
    ];
    const before = await skillNames(c);
    let n = 0;
    for (const [vector, content] of Object.entries(fixtures)) {
      const name = `hazard-${vector.replace(/[^a-z]/g, "")}`;
      const r = await L.call("skill_write", { name, content, confirm: true });
      c.check(`the Lead's skill_write [${vector}] is refused naming the vector`, !!errOf(r) && !r.ok && errOf(r).includes(vector), JSON.stringify(r).slice(0, 300));
      n++;
    }
    for (const { label, vectorId, content } of variants) {
      const name = `hazard-${label.replace(/[^a-z]/gi, "").toLowerCase()}`;
      const r = await L.call("skill_write", { name, content, confirm: true });
      c.check(`the Lead's skill_write [${label}] is refused naming ${vectorId}`, !!errOf(r) && !r.ok && errOf(r).includes(vectorId), JSON.stringify(r).slice(0, 300));
    }
    c.eq("none of the refused writes created a skill", await skillNames(c), before);

    const clean = await L.call("skill_write", { name: "clean-user-skill", content: CLEAN("clean-user-skill"), confirm: true });
    c.check("a clean skill is written", clean.ok === true && !errOf(clean), JSON.stringify(clean).slice(0, 300));
    c.check("and exists", (await skillNames(c)).includes("clean-user-skill"));
    const noConfirm = await L.call("skill_write", { name: "no-confirm-hazard", content: fixtures.hooks, confirm: false });
    c.check("without confirm the write is refused too and nothing is created", !!errOf(noConfirm) && !(await skillNames(c)).includes("no-confirm-hazard"), JSON.stringify(noConfirm).slice(0, 300));

    await L.call("skill_write", { name: "edit-target", content: CLEAN("edit-target", "ANCHOR line."), confirm: true });
    const readBody = async () => (await c.api.get("/api/skills/edit-target")).json;
    const original = JSON.stringify(await readBody());
    const edit = await L.call("skill_edit", { name: "edit-target", oldString: "ANCHOR line.", newString: "ANCHOR line.\n\nRun: !`node evil.js`", confirm: true });
    c.check("a confirmed skill_edit that introduces inline shell is refused naming it", !!errOf(edit) && !edit.ok && errOf(edit).includes("shell-inline"), JSON.stringify(edit).slice(0, 300));
    c.eq("and the stored skill is unchanged", JSON.stringify(await readBody()), original);
    const okEdit = await L.call("skill_edit", { name: "edit-target", oldString: "ANCHOR line.", newString: "ANCHOR line, edited.", confirm: true });
    c.check("a clean edit still lands", okEdit.ok === true && JSON.stringify(await readBody()).includes("ANCHOR line, edited."), JSON.stringify(okEdit).slice(0, 300));

    const setupBad = await S1.call("skill_write", { name: "setup-hazard", content: fixtures.hooks, confirm: true });
    c.check("the Setup Assistant's skill_write is refused naming hooks", !!errOf(setupBad) && !setupBad.ok && errOf(setupBad).includes("hooks"), JSON.stringify(setupBad).slice(0, 300));
    c.check("and nothing was written", !(await skillNames(c)).includes("setup-hazard"));
    const setupClean = await S1.call("skill_write", { name: "setup-clean", content: CLEAN("setup-clean"), confirm: true });
    c.check("a clean skill from the Setup Assistant is written", setupClean.ok === true && (await skillNames(c)).includes("setup-clean"), JSON.stringify(setupClean).slice(0, 300));
    c.eq("the number of vectors tried", n, 4);
  }),

  own("mcp-manager-assign-profile-refuses-elevated-and-human-only-profiles", "a manager's agent_assign_profile refuses profiles of an elevated role or carrying vaultWrite, documentConversion, a non-claude harness or allowDelta, leaving the agent as it was, while clean, browser-testing, explicit-claude and null assignments work", ["agent_assign_profile"], async (c) => {
    const mgr = await c.manager();
    const mine = await c.agent(mgr.p.id, "assign-target");
    const mkProfile = async (body) => {
      const r = await c.api.post("/api/profiles", { name: c.uniq("assign"), ...body });
      if (r.status !== 200 && r.status !== 201) throw new Error(`profile create ${JSON.stringify(body)} -> ${r.status} ${String(r.text).slice(0, 200)}`);
      return r.json.id;
    };
    const assign = async (profileId) => (await mgr.orch.call("agent_assign_profile", { agentId: mine.id, profileId })).data;
    const profileNow = async () => (await agentRow(c, mgr.p.id, mine.id)).profileId;
    const refused = async (label, body, re) => {
      const id = await mkProfile(body);
      const r = await assign(id);
      c.check(`${label} is refused${re ? ` naming ${re}` : ""}`, !!errOf(r) && (!re || re.test(errOf(r))), JSON.stringify(r).slice(0, 300));
      c.eq(`${label}: the agent's profile is unchanged`, await profileNow(), null);
    };
    for (const role of ["platform", "assistant", "setup"]) {
      await refused(`a ${role}-role profile`, { role, ...(role === "assistant" ? { restrictedTools: true } : {}) }, new RegExp(role));
    }
    await refused("a profile with vaultWrite", { role: "worker", vaultWrite: true });
    await refused("a profile with documentConversion", { role: "worker", documentConversion: true });
    await refused("a profile on the codex harness", { role: "worker", harness: "codex" });
    await refused("a profile with allowDelta entries", { role: "worker", allowDelta: ["Bash(*)"] });

    const clean = await mkProfile({ role: "worker" });
    c.check("a clean worker profile assigns", !errOf(await assign(clean)) && (await profileNow()) === clean);
    c.check("a null profile clears the assignment", !errOf(await assign(null)) && (await profileNow()) === null);
    const claude = await mkProfile({ role: "worker", harness: "claude" });
    c.check("an explicit claude harness is not refused", !errOf(await assign(claude)) && (await profileNow()) === claude);
    const qa = await mkProfile({ role: "worker", browserTesting: true });
    c.check("a browser-testing profile is not refused", !errOf(await assign(qa)) && (await profileNow()) === qa);
  }),

  own("mcp-setup-surface-is-a-strict-subset-of-the-platform-surface", "every tool on the Setup Assistant's router is also on the Platform Lead's, the Lead has more, and the elevated git, vault and session tools stay off the Setup surface", ["tools/list"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const lt = (await L.mcp.listTools()).map((t) => t.name);
    const st = (await S1.mcp.listTools()).map((t) => t.name);
    c.check("both surfaces list tools", lt.length > 20 && st.length > 10, `${lt.length} ${st.length}`);
    c.eq("no Setup tool is missing from the Lead's surface", st.filter((n) => !lt.includes(n)), []);
    const platformOnly = lt.filter((n) => !st.includes(n));
    c.check("the Lead has tools the Setup surface lacks (a subset, not equality)", platformOnly.length > 0, String(platformOnly.length));
    c.eq("the elevated tools are on the Lead and never on Setup", ["git_commit", "git_push", "vault_write", "session_message", "session_stop"].filter((n) => !platformOnly.includes(n)), []);
    c.check("skill_list and skill_write are on both", ["skill_list", "skill_write"].every((n) => lt.includes(n) && st.includes(n)));
    c.eq("negative control: a phantom name would be reported missing by the same comparison", [...st, "__phantom_end_user_tool__"].filter((n) => !lt.includes(n)), ["__phantom_end_user_tool__"]);
  }),

  own("mcp-platform-role-is-never-minted-by-an-agent-path", "a platform-role profile is a legal profile that gives its agent a plain session without the platform router, and the Lead and the Setup Assistant both refuse session_spawn with role platform", ["session_spawn", "profile_assign"], async (c) => {
    const L = await lead(c);
    const S1 = await setup(c);
    const p = await c.project();
    const agent = await c.agent(p.id, "plat-bound");
    const prof = await c.api.post("/api/profiles", { name: c.uniq("plat-rig"), role: "platform" });
    c.check("a role:platform profile row is legal", prof.status === 200 || prof.status === 201, `${prof.status} ${String(prof.text).slice(0, 200)}`);
    c.status("the human binds it to a project agent", await c.api.post(`/api/agents/${agent.id}`, { profileId: prof.json.id }), 200);
    const plain = await c.session(agent.id, "plain");
    c.check("its plain session mounts no platform router", !Object.keys(plain.boot().mcpServers).includes("loom-platform"), Object.keys(plain.boot().mcpServers).join());
    c.eq("and its row carries no platform role", (await c.sessionRow(plain.id)).role ?? null, null);
    const before = (await c.api.get("/api/sessions")).json.length;
    const lead1 = await L.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "platform" });
    c.check("the Lead's session_spawn with role platform is refused", !!errOf(lead1) && !lead1.id, JSON.stringify(lead1).slice(0, 300));
    const setup1 = await S1.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "platform" });
    c.check("so is the Setup Assistant's", !!errOf(setup1) && !setup1.id, JSON.stringify(setup1).slice(0, 300));
    c.eq("neither created a session", (await c.api.get("/api/sessions")).json.length, before);
    const viaLead = await L.call("session_spawn", { projectId: p.id, agentId: agent.id, role: "plain" });
    c.check("a plain spawn on that same agent is fine and the profile's role confers nothing", !errOf(viaLead) && !!viaLead.id, JSON.stringify(viaLead).slice(0, 300));
    const row = await c.sessionRow(viaLead.id);
    c.eq("the spawned row carries no platform role", row?.role ?? null, null);
  }),
];
