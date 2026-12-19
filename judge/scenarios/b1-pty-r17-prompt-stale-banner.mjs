// B1 pty round 17 (TS test prompt-stale-banner, card c8f855e1): a fresh kickoff whose brief claims a new project / empty board gets the advisory `[loom:prompt-stale]` banner when the live board holds more than 10 cards.
// Read from the fake engine's `prompt` log (the first turn of the session). The TS test's detector matrix is a pure function and its resume/fork skip has no wire route: a resume or fork reaches PtyHost.spawn with no startupPrompt, so the guard on opts.resumeId/opts.fork cannot change a prompt that is not there (host.ts spawn, `if (opts.startupPrompt && !opts.resumeId && !opts.fork ...)`).
import { waitFor } from "../lib/client.mjs";
import { S } from "../lib/runner.mjs";

const TAG = "[loom:prompt-stale]";
const bannerFor = (cards) => `${TAG} This brief claims a new project / empty board / first run, but the live board holds ${cards} cards. The live board and project memory are authoritative over any such claim in the brief; the brief itself is unchanged below.\n\n`;
const CLAIM = "This is a NEW project with an empty board.";
const firstTurn = async (c, id) => { await waitFor(() => c.promptsOf(id).length >= 1, { what: `session ${id} first turn`, timeoutMs: 30000 }); return c.promptsOf(id)[0]; };

export default [
  S("pty-kickoff-banner-warns-a-new-project-claim-only-on-a-board-of-more-than-ten-cards-and-never-on-a-conditional-or-quoted-claim-or-a-worker", "a plain session whose agent brief says this is a new project with an empty board starts with the prompt-stale banner naming the live card count when the board holds 11 cards; the same brief on a 10-card board, a conditional or code-quoted claim on the 11-card board, and a worker's kickoff carry no banner", ["POST /api/projects/:id/agents", "POST /api/projects/:id/tasks", "POST /api/agents/:id/sessions", "worker_spawn"], async (c) => {
    const board = async (n) => {
      const p = await c.project();
      for (let i = 0; i < n; i++) c.status(`(setup) card ${i + 1} of ${n}`, await c.api.post(`/api/projects/${p.id}/tasks`, { title: `feat(judge): stale banner card ${i + 1}`, body: "judge body" }), 201);
      return p;
    };
    const turnOf = async (p, brief) => {
      const agent = (await c.api.post(`/api/projects/${p.id}/agents`, { name: c.uniq("stale"), startupPrompt: brief })).json;
      const s = await c.session(agent.id, "plain");
      return firstTurn(c, s.id);
    };
    const big = await board(11);
    const fired = await turnOf(big, CLAIM);
    c.eq("on an 11-card board a brief claiming a new project starts with the banner naming 11 cards and keeps the brief below it", [fired.startsWith(bannerFor(11)), fired.slice(bannerFor(11).length).includes(CLAIM)], [true, true]);

    const small = await board(10);
    const boundary = await turnOf(small, CLAIM);
    c.eq("on a board of exactly 10 cards the same brief carries no banner and is still delivered", [boundary.includes(TAG), boundary.includes(CLAIM)], [false, true]);
    c.eq("the brief below the banner is byte-for-byte the turn the same brief gets with no banner", fired.slice(bannerFor(11).length), boundary);

    const CONDITIONAL = "If the board is empty, bootstrap it first.";
    const conditional = await turnOf(big, CONDITIONAL);
    c.eq("on the 11-card board a conditional claim carries no banner and is still delivered", [conditional.includes(TAG), conditional.includes(CONDITIONAL)], [false, true]);

    const QUOTED = "Docs may say `This is a new project` somewhere.";
    const quoted = await turnOf(big, QUOTED);
    c.eq("on the 11-card board a claim inside a code span carries no banner and is still delivered", [quoted.includes(TAG), quoted.includes(QUOTED)], [false, true]);

    const mgr = await c.manager(big);
    const w = await c.worker(mgr, { kickoffPrompt: CLAIM });
    const workerTurn = await firstTurn(c, w.id);
    c.eq("a worker whose kickoff makes the same claim on the 11-card board gets no banner and still gets the kickoff", [workerTurn.includes(TAG), workerTurn.includes(CLAIM)], [false, true]);
  }),
];
