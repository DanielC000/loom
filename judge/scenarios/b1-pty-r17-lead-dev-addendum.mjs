// B1 pty round 17 (TS test platform-lead-dev-addendum-spawn, section (d), card f437d4e9): the Platform Lead's dev addendum is appended at spawn time under LOOM_DEV=1 and never otherwise, at a fresh spawn and at a recycle.
// Read from the fake engine's `prompt` log (the first turn of each Lead session). Sections (a)-(c) of the test call the pure compose function and are not reached over the wire.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const ADDENDUM = "DEV ADDENDUM (this self-hosting install only — not part of the shared /platform-lead skill, which ships to every end user): you also own Loom's own self-hosting deploy. A daemon restart is itself a deploy and has the largest blast radius on this surface: it drops every live session across every project. You hold `daemon_restart` directly: confirm with the human first, then run it yourself rather than relaying through a project manager. Do NOT auto-drive Loom-product development — that is the owner's own flow. Field and triage escalations about Loom's roadmap, bugs and dev cards onto the board, but dispatch workers against Loom's own development only on an explicit owner directive. `skill_write`/`skill_edit` can also edit this repo's BUNDLED shipped doctrine skills on this install (not just your own workspace skill store) — before doing so on a bundled skill, read `gate_queue`; a `merge` entry for that repo's project means a commit to its mainline forfeits it.";
const BLOCK = "## Where things live (your resume doc)";
const count = (text, needle) => text.split(needle).length - 1;
const firstTurn = async (c, id) => { await waitFor(() => c.promptsOf(id).length >= 1, { what: `session ${id} first turn`, timeoutMs: 30000 }); return c.promptsOf(id)[0]; };

const run = (expected) => async (c) => {
  const agentId = (await c.api.get("/api/setup/home")).json.agents[0].id;
  const lead = await c.session(agentId, "platform");
  const turn = await firstTurn(c, lead.id);
  c.eq("the fresh Lead's first turn carries the resume doc block and the addendum the expected number of times", [turn.includes(BLOCK), count(turn, ADDENDUM)], [true, expected]);
  const mcp = c.mcp(lead, "loom-platform");
  await mcp.init();
  const r = (await mcp.call("recycle_me", { continuationPrompt: "HANDOFF: addendum lineage continues" })).data;
  c.check("(setup) the Lead recycles", typeof r.newPlatformSessionId === "string", JSON.stringify(r).slice(0, 300));
  const next = await firstTurn(c, r.newPlatformSessionId);
  c.eq("its recycle successor's first turn carries the resume doc block, the continuation tag, the handoff and the addendum the expected number of times", [next.includes(BLOCK), next.includes("[loom:continuation]"), next.includes("HANDOFF: addendum lineage continues"), count(next, ADDENDUM)], [true, true, true, expected]);
};

export default [
  S("pty-platform-lead-first-turn-carries-the-dev-addendum-exactly-once-under-loom-dev-at-spawn-and-at-recycle", "with LOOM_DEV=1 the first turn of a fresh Platform Lead and of its recycle successor each name the dev addendum once", ["POST /api/agents/:id/sessions", "recycle_me (platform)"], run(1), { own: true, env: { LOOM_DEV: "1" } }),
  S("pty-platform-lead-first-turn-carries-no-dev-addendum-without-loom-dev-at-spawn-and-at-recycle", "without LOOM_DEV the first turn of a fresh Platform Lead and of its recycle successor never name the dev addendum", ["POST /api/agents/:id/sessions", "recycle_me (platform)"], run(0), { own: true }),
];
