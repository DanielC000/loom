// B1 pty round 16 (TS test platform-lead-resume-doc, section 3, L180-L201, card 2fed1663): every Platform Lead lineage gets its own resume doc, named in the first turn it is handed.
// The first lineage the install ever sees keeps the plain file and its recycle successors keep it; a Lead started later, as a fresh lineage, gets a file named after its own session and its successors keep that one.
// As in the TS test the two Leads are live at the same time: the one-live-Lead refusal sits inside `if (!isLoomDev())` (service.ts), so the scenario runs with LOOM_DEV=1 like b1-db-r3-spawn. Sections 1, 2 and 4 of the test are pure functions and are not reached.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const BASE = /PLATFORM-LEAD-RESUME\.md/;
const BLOCK = "## Where things live (your resume doc)";
const firstTurn = async (c, id) => { await waitFor(() => c.promptsOf(id).length >= 1, { what: `session ${id} first turn`, timeoutMs: 30000 }); return c.promptsOf(id)[0]; };
const lineageFile = (id) => new RegExp(`PLATFORM-LEAD-RESUME-${id}\\.md`);

export default [
  S("pty-platform-lead-lineages-each-get-their-own-resume-doc-in-their-first-turn-and-a-recycle-successor-keeps-it", "the first Platform Lead the install runs is told the plain resume doc file, as is its recycle successor; a Lead started afterwards as a new lineage is told a file named after its own session, as is its successor, and neither names the other's", ["POST /api/agents/:id/sessions", "recycle_me (platform)"], async (c) => {
    const home = (await c.api.get("/api/setup/home")).json;
    const agentId = home.agents[0].id;
    const recycle = async (lead, handoff) => {
      const r = (await lead.call("recycle_me", { continuationPrompt: handoff })).data;
      c.check("(setup) the Lead recycles", typeof r.newPlatformSessionId === "string", JSON.stringify(r).slice(0, 300));
      return r.newPlatformSessionId;
    };

    const a = await c.session(agentId, "platform");
    const aTurn = await firstTurn(c, a.id);
    c.eq("the first Lead is told the resume doc block and the plain file", [aTurn.includes(BLOCK), BASE.test(aTurn)], [true, true]);
    const leadA = c.mcp(a, "loom-platform");
    await leadA.init();
    const b = await c.session(agentId, "platform");
    c.eq("(setup) both Leads are live at once", [(await c.sessionRow(a.id))?.processState, (await c.sessionRow(b.id))?.processState], ["live", "live"]);
    const bTurn = await firstTurn(c, b.id);
    c.eq("a Lead of a new lineage, started while the first is live, is told a file named after its own session and not the plain file", [lineageFile(b.id).test(bTurn), BASE.test(bTurn)], [true, false]);
    c.eq("the two Leads' resume docs are distinct: the first turn of A does not name B's file", [lineageFile(b.id).test(aTurn)], [false]);
    const leadB = c.mcp(b, "loom-platform");
    await leadB.init();

    const a2 = await recycle(leadA, "HANDOFF A: first lineage continues");
    const a2Turn = await firstTurn(c, a2);
    c.eq("with the second Lead live, the first lineage's recycle successor is told the plain file and the handoff", [BASE.test(a2Turn), lineageFile(b.id).test(a2Turn), a2Turn.includes("HANDOFF A: first lineage continues"), a2Turn.includes("[loom:continuation]")], [true, false, true, true]);
    const b2 = await recycle(leadB, "HANDOFF B: second lineage continues");
    const b2Turn = await firstTurn(c, b2);
    c.eq("its recycle successor is told the same file, the handoff, and not the plain file", [lineageFile(b.id).test(b2Turn), b2Turn.includes("HANDOFF B: second lineage continues"), BASE.test(b2Turn)], [true, true, false]);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
