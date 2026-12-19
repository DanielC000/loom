// B1 pty round 17 (TS test worker-flush-composer, section (1), card 3e76ecad): worker_flush on a genuinely clean composer is a no-op that writes no Enter and no paste pair to the engine.
// The absence is read against an event: a worker_message sent after the flush arrives on the engine's stdin, and only that message's own opening may precede its text. A reassert-only write (host.ts flushComposer) is expected to reach the engine on Linux only; a Windows ConPTY may swallow an empty paste pair, so there that part of the check cannot fail. Sections (2) and (3) need a stranded composer after a genuine give-up, which the fake engine cannot produce (see b1-pty-round17.tsv).
import { waitFor } from "../lib/client.mjs";
import { rawArrivalIndex, rawInputOf } from "../lib/engine-events.mjs";
import { S } from "../lib/runner.mjs";

const ANCHOR = "FLUSH-ANCHOR-AFTER-CLEAN-FLUSH";

export default [
  S("pty-worker-flush-on-a-clean-composer-answers-composer-empty-and-writes-nothing-to-the-engine", "worker_flush on an idle worker with nothing stranded answers ok:false composer-empty and the engine receives no byte before the next message's own paste", ["worker_flush", "worker_message"], async (c) => {
    const mgr = await c.manager();
    const w = await c.worker(mgr);
    await c.idle(w.id);
    const boot = c.bootOf(w.id);
    const before = c.eventsOfBoot(boot).length;
    const flush = (await mgr.orch.call("worker_flush", { workerSessionId: w.id })).data;
    c.eq("the flush on the clean composer answers exactly composer-empty, resumable, with no earlier flush attributed", flush, { ok: false, reason: "composer-empty", resumability: "resumable", lastFlushAttribution: null });
    const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: ANCHOR })).data;
    c.check("(setup) the anchor message is accepted", !sent.error, JSON.stringify(sent).slice(0, 300));
    const after = await waitFor(() => { const ev = c.eventsOfBoot(boot).slice(before); return rawArrivalIndex(ev, ANCHOR) >= 0 ? ev : null; }, { what: "the anchor message on the worker's stdin" });
    const joined = rawInputOf(after);
    const pre = joined.slice(0, joined.indexOf(ANCHOR));
    c.check("before the anchor the engine got only the message's own opening: an optional paste start and plain text, no paste end, no second marker, no Enter", /^(?:\x1b\[200~)?[^\x1b\r]*$/.test(pre), JSON.stringify(pre));
  }),
];
