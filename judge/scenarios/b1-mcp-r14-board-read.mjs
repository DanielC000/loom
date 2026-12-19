// B1 MCP round 14: the Lead's list_all_tasks records the board-read anchor its idle nudge digests (TS test list-all-tasks-records-board-read).
// The digest is read only through the idle watchdog's nudge, so the daemon runs with the manager idle timer at its seam (LOOM_IDLE_NUDGE_MINUTES, LOOM_IDLE_WATCH_INTERVAL_MS) as the idle scenarios do.
// Only one Platform Lead may be live, so the cases run as phases of one Lead: each phase pauses every scope, acts, lifts the pause and reads the nudge the phase caused.
import { waitFor } from "../lib/client.mjs";
import { calm, wholeCopy } from "../lib/idle.mjs";
import { notesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";
import { lead } from "../lib/surfaces.mjs";

const ENV = { LOOM_IDLE_NUDGE_MINUTES: "0.04", LOOM_IDLE_WATCH_INTERVAL_MS: "5000" };
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/;
const NOT_COMPUTED = "[loom:board-delta] not computed — no prior board read recorded for this session yet.";
const digestIn = (nudge) => {
  const from = nudge.indexOf("[loom:board-delta]");
  if (from < 0) return "";
  const rest = nudge.slice(from);
  const cut = rest.slice(1).search(/\[loom:|\n---\n/);
  return (cut < 0 ? rest : rest.slice(0, cut + 1)).trimEnd();
};
const createdCopy = (id) => wholeCopy("[loom:board-delta] since your last board read (", ISO, `): 1 created (${id}).`);
const zeroCopy = wholeCopy("[loom:board-delta] 0 changes since your last board read (", ISO, ") — nothing new to re-check.");
const atOf = (digest) => /\((\d{4}-[^)]*)\)/.exec(digest)?.[1] ?? "";

export default [
  S("mcp-the-lead-list-all-tasks-records-a-per-project-board-read-its-idle-nudge-digests", "a Lead's idle nudge carries the home board's changes since its own last list_all_tasks: no read and a read narrowed to another project leave it not computed, an unfiltered read and a countsOnly read anchor it, and a countsOnly read after a card was made moves the anchor past that card", ["list_all_tasks", "IdleWatcher.tick"], async (c) => {
    const L = await lead(c);
    const id = L.sess.id;
    const home = L.homeProjectId;
    const other = await c.project();
    c.status("(setup) the home project lets a Lead go unanswered long enough for every phase", await c.api.patch(`/api/projects/${home}/config`, { config: { orchestration: { maxUnansweredNudges: 20 } } }), 200);
    const idleNotes = () => notesOf(c.promptsOf(id), "[loom:idle]");
    const pause = async () => { c.status("(setup) every scope is paused", await c.api.post("/api/orchestration/pause", { scope: "global" }), 200); await calm(c, id); };
    const make = async (title) => (await c.api.post(`/api/projects/${home}/tasks`, { title, body: "judge body" })).json;
    const read = async (args) => c.eq(`(setup) list_all_tasks ${JSON.stringify(args)} is accepted`, (await L.raw("list_all_tasks", args)).isError, false);
    const phase = async (act) => {
      await pause();
      const before = idleNotes().length;
      const out = await act();
      c.status("(setup) the pause is lifted", await c.api.post("/api/orchestration/resume", { scope: "global" }), 200);
      await waitFor(() => idleNotes().length > before, { what: "the Lead's next idle nudge", timeoutMs: 60000 });
      return { digest: digestIn(idleNotes()[before]), ...out };
    };

    const first = await waitFor(() => idleNotes()[0], { what: "the Lead's first idle nudge", timeoutMs: 60000 });
    c.eq("(1) a Lead that never read is told the delta was not computed, not a measured zero", digestIn(first), NOT_COMPUTED);

    const narrowed = await phase(async () => { await read({ projectId: other.id }); return {}; });
    c.eq("(2) after a read narrowed to another project the home board's delta is still not computed", narrowed.digest, NOT_COMPUTED);

    const unfiltered = await phase(async () => {
      const t0 = new Date().toISOString();
      await read({});
      const t1 = new Date().toISOString();
      return { t0, t1, card: await make("feat(judge): card made after the unfiltered read") };
    });
    c.check("(3) after an unfiltered read and a new card, the nudge names that card as the one created", createdCopy(unfiltered.card.id.slice(0, 8)).test(unfiltered.digest), unfiltered.digest);
    c.check("(3) the anchor's time is the time of that read", atOf(unfiltered.digest) >= unfiltered.t0 && atOf(unfiltered.digest) <= unfiltered.t1, unfiltered.digest);

    const counts = await phase(async () => {
      const t0 = new Date().toISOString();
      await read({ countsOnly: true });
      return { t0, t1: new Date().toISOString() };
    });
    c.check("(4) a countsOnly read moves the anchor past the card the earlier read did not see, so the delta is a measured zero", zeroCopy.test(counts.digest), counts.digest);
    c.check("(4) the anchor's time is the time of the countsOnly read", atOf(counts.digest) >= counts.t0 && atOf(counts.digest) <= counts.t1, counts.digest);

    const hazard = await phase(async () => {
      await read({ projectId: home });
      const between = await make("feat(judge): card made before the countsOnly read");
      await read({ projectId: home, countsOnly: true });
      const t0 = new Date().toISOString();
      const after = await make("feat(judge): card made after the countsOnly read");
      return { between, after, t0 };
    });
    c.check("(5) a card made after a countsOnly read is named as the one created", createdCopy(hazard.after.id.slice(0, 8)).test(hazard.digest), hazard.digest);
    c.check("(5) the card made before that countsOnly read is not named", !hazard.digest.includes(hazard.between.id.slice(0, 8)), hazard.digest);
    c.check("(5) the anchor is not later than the card made after it, so its time is the countsOnly read's", atOf(hazard.digest) <= hazard.t0, hazard.digest);
  }, { own: true, env: ENV }),
];
