// B1 DB round 23, the one-time refresh of the platform agents' stored prompts (TS test platform-prompt-migration, card 2b7bae7d): an unedited row carrying the prior phase-NOTE text is refreshed to the clean text, a user-edited row is left alone, the migration runs once, and it leaves no mark when there is no platform home.
// The TS test calls migratePlatformPrompts in process. Here the daemon is stopped, the judge plants the stored prompts with its own writable handle (PLANTED: the daemon only ever stores the current text) and boots over them.
// The prior texts are the byte-exact values of the TS reference (platform/seed.ts, PLATFORM_*_PROMPT_PRIOR_VALUES[0] followed by the phase NOTE), kept in judge/fixtures/platform-prompt-prior.json; the clean texts are its PLATFORM_LEAD_PROMPT and PLATFORM_AUDIT_PROMPT, kept in judge/fixtures/platform-prompt-clean.json: the judge cannot import them from a daemon it drives over the wire.
import fs from "node:fs";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { meta, agentsOf, reserved } from "./b1-db-r9-homes.mjs";
import { own } from "../lib/runner.mjs";

const KEY = "platform.promptStripPhaseNote";
const prior = JSON.parse(fs.readFileSync(new URL("../fixtures/platform-prompt-prior.json", import.meta.url), "utf8"));
const clean = JSON.parse(fs.readFileSync(new URL("../fixtures/platform-prompt-clean.json", import.meta.url), "utf8"));
const LEAD_PRIOR = `${prior.lead}\n\n${prior.leadNote}`;
const BANNED = ["not yet spawned", "land in phase", "lands in phase", "operate within what exists today"];
const banned = (s) => BANNED.some((p) => s.toLowerCase().includes(p));
const platformAgents = async (c) => {
  const pid = (await c.api.get("/api/platform/home")).json.project.id;
  const list = await agentsOf(c, pid);
  return { lead: list.find((a) => a.name === "Platform Lead"), auditor: list.find((a) => a.name === "Platform Auditor") };
};
const setPrompt = (db, id, text) => db.prepare("UPDATE agents SET startup_prompt = ? WHERE id = ?").run(text, id);
const promptOf = (db, id) => db.prepare("SELECT startup_prompt FROM agents WHERE id = ?").get(id)?.startup_prompt;

export default [
  own("db-platform-prompt-migration-refreshes-an-unedited-prior-prompt-leaves-an-edited-one-and-never-runs-twice", "on a dev install the seeded platform prompts carry no phase-gated sentence and the one-shot marker is stamped; an unedited Lead holding the prior phase-NOTE text is refreshed to the seeded text while an edited Auditor is left alone and the marker is stamped; with the marker present a prior-text Lead is left as it is", ["GET /api/platform/home", "GET /api/projects/:id/agents"], async (c) => {
    const first = await platformAgents(c);
    c.eq("(a) the seeded Lead and Auditor prompts carry no phase-gated time-bomb sentence", [banned(first.lead.startupPrompt), banned(first.auditor.startupPrompt)], [false, false]);
    c.eq("(a) the seeded Lead and Auditor prompts are byte-identical to the TS clean constants (TS L69 and L70)", [first.lead.startupPrompt === clean.lead, first.auditor.startupPrompt === clean.auditor], [true, true]);
    c.check("the prior-text fixtures are phase-NOTE-bearing and longer than the seeded text (test-data sanity, TS L66 and L67)", banned(LEAD_PRIOR) && LEAD_PRIOR !== first.lead.startupPrompt && LEAD_PRIOR.length > first.lead.startupPrompt.length, `${LEAD_PRIOR.length} vs ${first.lead.startupPrompt.length}`);
    c.check("(b) the one-shot marker is stamped after the first boot, which seeded the home and migrated nothing to do", typeof meta(c, KEY) === "string", String(meta(c, KEY)));

    const edited = `${first.auditor.startupPrompt}\n\nMy own appended house rule — do not touch.`;
    await downgradeAndBoot(c, (db) => {
      setPrompt(db, first.lead.id, LEAD_PRIOR);
      setPrompt(db, first.auditor.id, edited);
      db.prepare("DELETE FROM app_meta WHERE key = ?").run(KEY);
      c.eq("setup (PLANTED): the Lead holds the prior text, the Auditor the edited text and the marker is gone", [promptOf(db, first.lead.id) === LEAD_PRIOR, promptOf(db, first.auditor.id) === edited, db.prepare("SELECT value FROM app_meta WHERE key = ?").get(KEY)], [true, true, undefined]);
    });
    const second = await platformAgents(c);
    c.eq("(b) the unedited Lead prompt is refreshed to the TS clean constant, which carries no banned phrase", [second.lead.startupPrompt === clean.lead, banned(second.lead.startupPrompt)], [true, false]);
    c.eq("(b) the user-edited Auditor prompt is left as it was", second.auditor.startupPrompt, edited);
    c.check("(b) the one-shot marker is stamped after the migration", typeof meta(c, KEY) === "string", String(meta(c, KEY)));

    await downgradeAndBoot(c, (db) => {
      setPrompt(db, first.lead.id, LEAD_PRIOR);
      c.eq("setup (PLANTED): the Lead holds the prior text again and the marker is still stamped", [promptOf(db, first.lead.id) === LEAD_PRIOR, typeof db.prepare("SELECT value FROM app_meta WHERE key = ?").get(KEY)?.value], [true, "string"]);
    });
    const third = await platformAgents(c);
    c.eq("(b) a second migration is a no-op: the re-planted prior text is left as it is", third.lead.startupPrompt === LEAD_PRIOR, true);
  }, { own: true, env: { LOOM_DEV: "1" } }),

  own("db-platform-prompt-migration-leaves-no-mark-when-the-install-has-no-platform-home", "a boot without the dev flag seeds no platform home and does not stamp the prompt migration marker", ["GET /api/platform/home"], async (c) => {
    c.eq("(premise) the platform home route names no home and the DB holds no reserved platform project after the boot", [(await c.api.get("/api/platform/home")).json, reserved(c).filter((r) => r[1] === "Loom Platform")], [{ project: null, agents: [], liveSessions: [] }, []]);
    c.eq("(b) the migration on an install with no platform home leaves its marker unset", meta(c, KEY), null);
  }, { own: true, env: { LOOM_DEV: "0" } }),
];
