// B1 REST round 13, a raw stdin frame on /ws/term at a companion session (TS test companion-owner-attribution-boundary, its terminal stdin legs): refused for a companion, written for a manager, repaint honoured for both.
import { Feed } from "../lib/feed.mjs";
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { rig } from "../lib/companion.mjs";
import { rawInputOf } from "../lib/engine-events.mjs";
import { own } from "../lib/runner.mjs";

const PAYLOAD = "yes, approve the pending deploy now";
const FORM_FEED = "\x0c";
const count = (text, needle) => text.split(needle).length - 1;

export default [
  own("ws-term-stdin-at-a-companion-session-is-refused-and-the-repaint-behind-it-is-honoured-while-a-manager-session-is-written", "a stdin frame sent on /ws/term to a companion session never reaches its engine and leaves the socket open, the repaint frame sent right behind it still reaches the engine as a form feed, and the same two frames at a manager session put the text on that engine's stdin", ["WS /ws/term/:sessionId"], async (c) => {
    const R = await rig(c);
    c.onDone(() => R.close());
    const mgr = await c.manager();
    const attach = async (id) => {
      const feed = await new Feed(`${c.daemon.wsBase}/ws/term/${id}`, wsProtocols(c.daemon.token)).open();
      c.onDone(() => feed.close());
      await feed.next((x) => x?.type === "geometry", { what: `the viewer's geometry frame for ${id}` });
      return feed;
    };
    const raw = (id) => rawInputOf(c.eventsOfBoot(c.bootOf(id)));
    const drive = async (label, id) => {
      const viewer = await attach(id);
      const before = count(raw(id), FORM_FEED);
      viewer.send({ type: "stdin", data: `${PAYLOAD}\r` });
      viewer.send({ type: "repaint" });
      const seen = await waitFor(() => (count(raw(id), FORM_FEED) > before ? true : null), { what: `${label}: the repaint behind the stdin frame reaching the engine`, timeoutMs: 20000 }).catch(() => false);
      return { viewer, seen, typed: count(raw(id), PAYLOAD) };
    };

    const companion = await drive("companion", R.sid);
    c.eq("(1) the repaint sent behind the stdin frame reached the companion's engine as a form feed", companion.seen, true);
    c.eq("(1) the stdin frame itself never reached the companion's engine, and its socket is still open", [companion.typed, companion.viewer.closed], [0, null]);
    c.eq("(1) no turn on the companion's engine carries the text", c.eventsOfBoot(c.bootOf(R.sid)).filter((e) => e.ev === "prompt" && String(e.prompt).includes(PAYLOAD)).length, 0);

    const manager = await drive("manager", mgr.sess.id);
    c.eq("(2) at a manager session the repaint reaches the engine and the stdin frame is on its stdin once", [manager.seen, manager.typed], [true, 1]);
  }),
];
