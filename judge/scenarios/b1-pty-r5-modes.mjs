// B1 pty round 5: the permission mode a fresh and a resumed manager engine is started in, and the Shift+Tab presses typed into it (TS test resume-mode-cycles).
// The fake engine draws no mode footer, so a resume's footer feedback cannot be read; the argv, the settings file and the raw bytes the engine received are.
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const SHIFT_TAB = "\x1b[Z";
const flagValue = (argv, flag) => argv[argv.indexOf(flag) + 1];
const modes = (boot) => [flagValue(boot.argv, "--permission-mode"), boot.settings.permissions.defaultMode];
const pressesOf = (c, boot) => c.eventsOfBoot(boot).filter((e) => e.ev === "stdin-raw" && e.chunk.includes(SHIFT_TAB)).length;

export default [
  S("pty-resumed-manager-boots-in-the-mode-a-fresh-one-of-its-project-reaches-and-no-shift-tab-is-typed-into-either", "a manager of a project with the default two startup mode cycles boots in auto, with the settings file saying the same, one with a single cycle boots in plan and one with none in acceptEdits, a stopped manager resumed with its engine session id boots again in the very mode its fresh engine did, and neither the fresh nor the resumed engine is sent a Shift+Tab before the first line typed into it reaches it", ["POST /api/sessions/:id/resume", "POST /api/sessions/:id/stop", "PATCH /api/projects/:id/config"], async (c) => {
    const rows = [];
    for (const [label, cycles, mode] of [["default", null, "auto"], ["one cycle", 1, "plan"], ["no cycles", 0, "acceptEdits"]]) {
      const p = await c.project();
      if (cycles !== null) c.status(`(setup) the ${label} project's startup mode cycles are set`, await c.api.patch(`/api/projects/${p.id}/config`, { config: { permission: { startupModeCycles: cycles } } }), 200);
      const mgr = await c.manager(p);
      await c.idle(mgr.sess.id);
      const fresh = mgr.sess.boot();
      const probe = c.uniq("FRESHPROBE").toUpperCase();
      c.status("(setup) a line is typed into the fresh engine", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: probe }), 200);
      await waitFor(() => c.promptsOf(mgr.sess.id).some((t) => t.includes(probe)), { what: "the line reaching the fresh engine", timeoutMs: 40000 });
      const before = c.bootCount(mgr.sess.id);
      await c.api.post(`/api/sessions/${mgr.sess.id}/stop`, { mode: "hard" });
      await waitFor(async () => (await c.sessionRow(mgr.sess.id))?.processState !== "live", { what: `${label} manager stopped` });
      c.status("(setup) the stopped manager is resumed", await c.api.post(`/api/sessions/${mgr.sess.id}/resume`, {}), 200);
      const resumed = await c.bootAfter(mgr.sess.id, before);
      const after = c.uniq("RESUMEPROBE").toUpperCase();
      c.status("(setup) a line is typed into the resumed engine", await c.api.post(`/api/sessions/${mgr.sess.id}/input`, { text: after }), 200);
      await waitFor(() => c.eventsOfBoot(resumed).some((e) => e.ev === "prompt" && e.prompt.includes(after)), { what: "the line reaching the resumed engine", timeoutMs: 40000 });
      rows.push({ label, mode, fresh, resumed, freshPresses: pressesOf(c, fresh), resumedPresses: pressesOf(c, resumed), engine: (await c.sessionRow(mgr.sess.id)).engineSessionId });
    }
    c.eq("a fresh manager boots in auto, plan and acceptEdits for two, one and no startup cycles, the settings file naming the same mode", rows.map((r) => modes(r.fresh)), rows.map((r) => [r.mode, r.mode]));
    c.eq("the resumed manager boots in the same mode as its fresh engine in each project, the settings file naming it too", rows.map((r) => modes(r.resumed)), rows.map((r) => [r.mode, r.mode]));
    c.eq("each resumed engine is a resume of the engine session the fresh one had", rows.map((r) => r.resumed.resumeId), rows.map((r) => r.engine));
    c.eq("no Shift+Tab was typed into a fresh engine or a resumed one, in any of the three projects", rows.map((r) => [r.freshPresses, r.resumedPresses]), rows.map(() => [0, 0]));
  }),
];
