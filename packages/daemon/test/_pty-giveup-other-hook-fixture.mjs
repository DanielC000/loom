// Shared by the pty-giveup-other-hook-*.mjs tests (card 8ce9aece): real daemon modules on a fake pty, the
// give-up is the host's own.

process.env.LOOM_SUBMIT_ENTER_DELAY_MS = "20";
process.env.LOOM_SUBMIT_VERIFY_TIMEOUT_MS = "400";
process.env.LOOM_SUBMIT_MAX_ATTEMPTS = "2";
// A held copy is released by the test itself (`release`), so no row waits for the hold to run out.
process.env.LOOM_GIVE_UP_HOLD_MS = "600000";

const { makeWorld, check, exitCode, reach, spawnWorker, row, typedOn, waitUntil, logged, writes } =
  await import("./_first-prompt-silent.mjs");
export { check, exitCode, waitUntil, logged, writes };
const { PtyHost } = await import("../dist/pty/host.js");

const raw = []; // [host, sessionId, bytes]: what reached the pty
const ptyWrite = PtyHost.prototype.ptyWrite;
PtyHost.prototype.ptyWrite = function (id, live, data, ...rest) { raw.push([this, id, String(data)]); return ptyWrite.call(this, id, live, data, ...rest); };

export const NOTIFICATION = "<task-notification>\n<task-id>x</task-id>\n</task-notification>";
export const KICK = "KICKSENTINEL";
export const wrapped = (t) => `<pasted_content id="ab12">\n${t}\n</pasted_content id="ab12">`;

/** A session whose kickoff is typed and, with `confirmKickoff`, taken and finished. */
export async function start(tag, confirmKickoff = true) {
  const w = await makeWorld();
  const s = await spawnWorker(w, tag);
  const eng = await reach(w, s, { write: true, confirm: confirmKickoff, complete: confirmKickoff });
  const h = w.host;
  const live = h.live.get(s.id);
  const hook = (name, prompt) => h.deliverHook(s.id, { hook_event_name: name, session_id: eng, ...(prompt === undefined ? {} : { prompt }) });
  const x = {
    w, s, eng, h, live,
    ups: (prompt) => hook("UserPromptSubmit", prompt),
    stop: () => hook("Stop"),
    typed: (mark) => typedOn(h, s.id, mark),
    pastes: (mark) => raw.filter(([host, id]) => host === h && id === s.id).map((r) => r[2]).join("").split(mark).length - 1,
    copies: () => live.pending.filter((m) => m.giveUpGen !== undefined).map((m) => m.text),
    queued: (mark) => live.pending.filter((m) => m.text.includes(mark)).length,
    row: () => row(w, s.id)?.state ?? "NO ROW",
    send: {
      kickoff: () => {},
      direction: (mark) => w.svc.messageWorker("mgr-a", s.id, `${mark} do this now`),
      person: (mark) => h.enqueueStdin(s.id, `${mark} a line`, "human", undefined, undefined, "agent"),
      warning: (mark) => h.enqueueStdin(s.id, `${mark} a warning`, "system", undefined, undefined, "warning"),
    },
    givenUp: (mark) => waitUntil(() => live.pending.some((m) => m.giveUpGen !== undefined && m.text.includes(mark)), { label: `${tag} ${mark} re-queued`, timeoutMs: 20000 }),
    /** Every turn typed since `from` that holds no `mark` (Loom's own notices) is taken and finished. */
    takeOthers: (from, ...marks) => {
      for (let i = from; i < writes.length; i++) {
        const [host, id, text] = writes[i];
        if (host === h && id === s.id && !marks.some((m) => text.includes(m))) { hook("UserPromptSubmit", text); hook("Stop"); }
      }
    },
    /** End the hold and wait for the next typing of `mark`. Never throws and never skips a row's later checks:
     *  with no waiting copy there is nothing to wait for, and the checks that follow fail by themselves. */
    release: async (mark) => {
      if (x.queued(mark) === 0) return;
      const before = x.typed(mark).length;
      for (const m of live.pending) if (m.giveUpHeldUntil !== undefined) m.giveUpHeldUntil = 0;
      await waitUntil(() => { h.reconcile(); return x.typed(mark).length > before; }, { label: `${tag} ${mark} typed again`, timeoutMs: 20000 })
        .catch(() => {});
    },
    enters: () => raw.filter(([host, id, data]) => host === h && id === s.id && data === "\r").length,
    close: () => { h.live.clear(); w.db.close(); },
  };
  return x;
}
export const given = async (tag, kind, mark = kind === "kickoff" ? KICK : `${kind.toUpperCase()}SENTINEL`) => {
  const x = await start(tag, kind !== "kickoff");
  x.send[kind](mark);
  await x.givenUp(mark);
  x.mark = mark;
  return x;
};
