// B1 pty round 17 (TS test pty-composer-dirty, the (b/esc), (mlpaste) and (arrow) arms, card 2521bf51 / cbb644e7): a message queued behind a human's unsent draft is not released by a lone Esc, an arrow key or a multi-line paste; only a clearing key (here Ctrl-C) releases it.
// The absence is ordered against engine events, never a wait: read by byte position in the engine's joined stdin (a Ctrl-C and the message can share one chunk, so a chunk index or a separate event is no order): the key, then the Ctrl-C byte, then the queued message, which the engine also logs as a ctrl-c-byte event. The (a), (b), (b/bksp) and clean-composer arms are pinned by pty-r13-human-race; the double-Esc arm depends on a timing window between two Esc bytes and is not built.
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { Feed } from "../lib/feed.mjs";
import { bareEscapes, rawArrivalIndex, rawInputOf } from "../lib/engine-events.mjs";
import { queueOf } from "../lib/idle.mjs";
import { occurrencesOf } from "../lib/notes.mjs";
import { S } from "../lib/runner.mjs";

const ENV = { LOOM_HUMAN_SUBMIT_CONFIRM_HOLD_MS: "300000", LOOM_RECONCILE_INTERVAL_MS: "5000" };
const indexOfEv = (events, ev) => events.findIndex((e) => e.ev === ev);

export default [
  S("pty-message-queued-behind-a-human-draft-is-not-released-by-a-lone-esc-an-arrow-key-or-a-multi-line-paste-only-by-ctrl-c", "a message queued while a human has an unsent draft reaches the engine only after the engine saw Ctrl-C, whether the draft was followed by a lone Esc or an arrow key or was a multi-line bracketed paste", ["worker_message", "WS /ws/term/:id stdin"], async (c) => {
    const mgr = await c.manager();
    await c.idle(mgr.sess.id);
    const arm = async (name, typed, keyNeedle, key) => {
      const w = await c.worker(mgr, { title: `feat(judge): composer draft ${name}` });
      await c.idle(w.id);
      c.status(`(setup) the ${name} worker is told to ignore Ctrl-C, so the engine outlives the byte`, await c.api.post(`/api/sessions/${w.id}/input`, { text: "FAKE:IGNORE_INT" }), 200);
      await waitFor(async () => c.promptsOf(w.id).includes("FAKE:IGNORE_INT") && (await c.sessionRow(w.id))?.busy === false, { what: `the ${name} worker armed and idle again`, timeoutMs: 30000 });
      const events = () => c.eventsOfBoot(c.bootOf(w.id));
      const feed = await new Feed(`${c.daemon.wsBase}/ws/term/${w.id}`, wsProtocols(c.daemon.token)).open();
      c.onDone(() => feed.close());
      await feed.next((x) => x?.type === "geometry", { what: `the viewer's geometry frame for ${name}` });
      const tag = c.uniq(`MSG${name.toUpperCase().replaceAll(/[^A-Z]/g, "")}`).toUpperCase();
      feed.send({ type: "stdin", data: typed });
      await waitFor(() => rawArrivalIndex(events(), keyNeedle ?? typed) >= 0, { what: `the ${name} draft reaching the engine`, timeoutMs: 20000 });
      const sent = (await mgr.orch.call("worker_message", { workerSessionId: w.id, text: tag })).data;
      c.eq(`${name}: a message sent behind the draft is not delivered at once and waits once in the worker queue`, [sent.delivered, (await queueOf(c, w.id)).filter((q) => q.text.includes(tag)).length], [false, 1]);
      const escBase = bareEscapes(events());
      const keySeen = (ev) => (key === "\x1b" ? bareEscapes(ev) > escBase : rawArrivalIndex(ev, key ?? keyNeedle ?? typed) >= 0);
      if (key) {
        feed.send({ type: "stdin", data: key });
        await waitFor(() => keySeen(events()), { what: `the ${name} key reaching the engine`, timeoutMs: 20000 });
      }
      feed.send({ type: "stdin", data: "\x03" });
      await waitFor(() => occurrencesOf(c.promptsOf(w.id), tag) > 0, { what: `the ${name} message reaching the worker after Ctrl-C`, timeoutMs: 60000 }).catch(() => null);
      const ev = events();
      const joined = rawInputOf(ev);
      const at = { key: key === "\x1b" ? joined.search(/\x1b(?!\[)/) : joined.indexOf(key ?? keyNeedle ?? typed), ctrlC: joined.indexOf("\x03"), msg: joined.indexOf(tag) };
      c.eq(`${name}: the engine got the key, then the Ctrl-C byte, and only then the message, delivered once`, [occurrencesOf(c.promptsOf(w.id), tag), indexOfEv(ev, "ctrl-c-byte") >= 0, at.key >= 0 && at.key < at.ctrlC, at.ctrlC >= 0 && at.ctrlC < at.msg], [1, true, true, true]);
    };
    await arm("esc", "half typed ESC DRAFT", "ESC DRAFT", "\x1b");
    await arm("arrow", "half typed ARROW DRAFT", "ARROW DRAFT", "\x1b[D");
    await arm("paste", "\x1b[200~first line\nsecond PASTED line\x1b[201~", "second PASTED line", null);
  }, { own: true, env: ENV }),
];
