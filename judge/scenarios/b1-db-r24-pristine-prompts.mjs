// B1 DB round 24, the pristine-only refresh of the seeded platform agents' prompts (TS test pristine-prompt-refresh, the platform half of sections 1-3 and its "outside the reserved home" case).
// A stored prompt that is byte-identical to ANY earlier shipped value moves to the current text on the next boot; an edited prompt, a from-scratch prompt and a same-named agent of another project are left alone.
// The earlier shipped texts are the byte-exact values of the TS reference (platform/seed.ts, PLATFORM_LEAD_PROMPT_PRIOR_VALUES and PLATFORM_AUDIT_PROMPT_PRIOR_VALUES), kept in judge/fixtures/platform-prompt-prior.json (first entry) and platform-prompt-later-priors.json (the rest); the current texts are platform-prompt-clean.json. The judge plants them (PLANTED: the daemon only ever stores the current text) on a stopped daemon's DB and boots over them.
// Not asserted: the setup home's three prompts (the Platform operator-Lead, the Workspace Auditor, the Companion), the helper's semantics on a synthetic spec, and the byte-exactness of each prior against the text git shipped at a fixed sha (a check on the TS source, not on the product).
import fs from "node:fs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { agentsOf } from "./b1-db-r9-homes.mjs";
import { own } from "../lib/runner.mjs";

const read = (name) => JSON.parse(fs.readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));
const first = read("platform-prompt-prior.json");
const later = read("platform-prompt-later-priors.json");
const clean = read("platform-prompt-clean.json");
const LEAD_PRIORS = [first.lead, ...later.lead];
const AUDITOR_PRIORS = [first.auditor, ...later.auditor];

const platformAgents = async (c) => {
  const pid = (await c.api.get("/api/platform/home")).json.project.id;
  const list = await agentsOf(c, pid);
  return { lead: list.find((a) => a.name === "Platform Lead"), auditor: list.find((a) => a.name === "Platform Auditor") };
};
const plant = (c, prompts, what) => (db) => {
  for (const [id, text] of Object.entries(prompts)) db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = ?").run(text, id);
  c.eq(`setup (PLANTED): ${what}`, Object.keys(prompts).map((id) => db.prepare("SELECT startup_prompt FROM agents WHERE id = ?").get(id)?.startup_prompt), Object.values(prompts));
};

export default [
  own("db-the-seeded-platform-prompts-refresh-to-the-current-text-from-every-earlier-shipped-value-and-an-edited-or-foreign-prompt-is-left-alone", "on a dev install an agent holding any earlier shipped Lead or Auditor prompt is refreshed to the current text on the next boot, while an edited prompt, a from-scratch prompt and a same-named agent of another project stay as they are", ["GET /api/platform/home", "GET /api/projects/:id/agents", "POST /api/projects/:id/agents"], async (c) => {
    const { lead, auditor } = await platformAgents(c);
    c.eq("(premise) the daemon seeds the current Lead and Auditor prompts (TS L124)", [lead.startupPrompt === clean.lead, auditor.startupPrompt === clean.auditor], [true, true]);
    c.eq("(premise) the fixtures hold three Lead and four Auditor earlier values, none of them the current text", [LEAD_PRIORS.length, AUDITOR_PRIORS.length, LEAD_PRIORS.includes(clean.lead), AUDITOR_PRIORS.includes(clean.auditor)], [3, 4, false, false]);
    const p = await c.project();
    const foreign = (await c.api.post(`/api/projects/${p.id}/agents`, { name: "Platform Lead", startupPrompt: LEAD_PRIORS[0] })).json;
    c.eq("(setup) a same-named agent of an ordinary project holds the first earlier Lead text", [foreign.name, foreign.startupPrompt === LEAD_PRIORS[0]], ["Platform Lead", true]);

    const editedLead = `${LEAD_PRIORS[0]}\n\nUser addition 0.`;
    const editedAuditor = `${clean.auditor}\n\nUser addition.`;
    await downgradeAndBoot(c, plant(c, { [lead.id]: editedLead, [auditor.id]: editedAuditor }, "the Lead holds an earlier text plus an edit and the Auditor the current text plus an edit"));
    const kept = await platformAgents(c);
    c.eq("(2) an earlier text plus an edit and a current text plus an edit are left untouched (TS L145)", [kept.lead.startupPrompt === editedLead, kept.auditor.startupPrompt === editedAuditor], [true, true]);
    const scratch = "A prompt the user wrote from scratch.";
    await downgradeAndBoot(c, plant(c, { [lead.id]: scratch }, "the Lead holds a prompt written from scratch"));
    c.eq("(2) a from-scratch prompt is left untouched (TS L149)", (await platformAgents(c)).lead.startupPrompt, scratch);

    for (let i = 0; i < AUDITOR_PRIORS.length; i += 1) {
      const leadText = LEAD_PRIORS[i % LEAD_PRIORS.length];
      await downgradeAndBoot(c, plant(c, { [lead.id]: leadText, [auditor.id]: AUDITOR_PRIORS[i] }, `the Lead holds earlier text ${i % LEAD_PRIORS.length} and the Auditor earlier text ${i}`));
      const now = await platformAgents(c);
      c.eq(`(1) earlier Lead text ${i % LEAD_PRIORS.length} and earlier Auditor text ${i} are both refreshed to the current texts (TS L156)`, [now.lead.startupPrompt === clean.lead, now.auditor.startupPrompt === clean.auditor], [true, true]);
    }
    const other = (await agentsOf(c, p.id)).find((a) => a.id === foreign.id);
    c.eq("(foreign) the same-named agent of the ordinary project still holds its earlier text after every boot (TS L194)", other?.startupPrompt === LEAD_PRIORS[0], true);
  }, { own: true, env: { LOOM_DEV: "1" } }),
];
