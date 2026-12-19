// B1 REST round 1, WS rows: frame hardening, the frame-size cap and the /ws/fleet connection cap (TS tests ws-json-hardening, ws-field-type-hardening, ws-fleet, ws-max-payload,
// ws-fleet-connection-cap). A socket that survives a bad frame is proven by a later frame the daemon answers or acts on, never by a wait.
import { wsProtocols, waitFor } from "../lib/client.mjs";
import { Feed } from "../lib/feed.mjs";
import { own, S } from "../lib/runner.mjs";

const fleet = (c) => new Feed(`${c.daemon.wsBase}/ws/fleet`, wsProtocols(c.daemon.token));
const term = (c, id) => new Feed(`${c.daemon.wsBase}/ws/term/${id}`, wsProtocols(c.daemon.token));
const MAX_FRAME = 8 * 1024 * 1024;
const safe = (p) => p.catch((e) => ({ status: 0, text: String(e), json: undefined }));

export default [
  own("ws-fleet-ignores-malformed-and-unknown-frames-and-keeps-serving", "/ws/fleet greets with hello v1 and keeps the socket open and pushing after a bare null, number, string, array, an unknown type, and sub/unsub frames with wrong field types", ["WS /ws/fleet", "POST /api/orchestration/pause", "POST /api/orchestration/resume"], async (c) => {
    const f = await fleet(c).open();
    c.onDone(() => f.close());
    c.eq("the first frame is hello v1", await f.next((x) => x?.t === "hello"), { t: "hello", v: 1 });
    const frames = [
      ["a bare null", "null"], ["a bare number", "42"], ["a bare string", '"x"'], ["a bare array", "[]"], ["text that is not JSON", "{not json"],
      ["an unknown type", { t: "totally:unknown", foo: "bar" }], ["a sub with a numeric managerId", { t: "sub:events", managerId: 123, sinceSeq: 1 }],
      ["a sub with a non-numeric sinceSeq", { t: "sub:events", managerId: "mgr-2", sinceSeq: "not-a-number" }], ["an unsub with no managerId", { t: "unsub:events" }],
    ];
    let n = 0;
    for (const [label, frame] of frames) {
      const scope = c.uniq(`ws-scope${n++}`);
      f.send(frame);
      const m = f.mark();
      const paused = await safe(c.api.post("/api/orchestration/pause", { scope }));
      c.status(`after ${label}: a pause is accepted (the daemon is up)`, paused, 200);
      const st = await f.expect(c, `after ${label}: the socket still receives the status push for it`, (x) => x?.t === "status" && x.pausedScopes?.includes(scope), { from: m });
      c.check(`after ${label}: the socket was never closed`, f.closed === null && st?.t === "status", JSON.stringify(f.closed));
      await safe(c.api.post("/api/orchestration/resume", { scope }));
    }
    c.eq("a REST read still answers", (await safe(c.api.get("/api/version"))).status, 200);
  }),

  own("ws-companion-survives-malformed-frames", "a /ws/companion socket that sends a bare null, number, string or array keeps its socket, and the next chat frame is still recorded in the companion's log, as is a later one", ["WS /ws/companion/:sessionId", "GET /api/companion/messages/:sessionId"], async (c) => {
    const made = await c.api.post("/api/companion/provision", { name: c.uniq("comp") });
    c.status("a companion is provisioned", made, 201);
    const sid = made.json.sessionId;
    const sock = await new Feed(`${c.daemon.wsBase}/ws/companion/${sid}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => sock.close());
    const logged = async () => (await c.api.get(`/api/companion/messages/${sid}`)).json.messages.filter((m) => m.author === "user").map((m) => m.text);
    const frames = [["a bare null", "null"], ["a bare number", "42"], ["a bare string", '"x"'], ["a bare array", "[]"]];
    for (const [i, [label, raw]] of frames.entries()) {
      const canary = c.uniq(`canary-${i}`);
      sock.send(raw);
      sock.send({ type: "chat", text: canary });
      await waitFor(async () => sock.closed !== null || (await logged()).includes(canary), { what: `the chat frame after ${label}, or the socket closing` });
      c.check(`after ${label}: the socket is open and the next chat frame is recorded`, sock.closed === null && (await logged()).includes(canary), JSON.stringify(sock.closed));
    }
    const hello = c.uniq("hello");
    sock.send({ type: "chat", text: hello });
    await waitFor(async () => (await logged()).includes(hello), { what: "a valid chat frame after the malformed ones" });
    c.eq("a valid chat frame after the malformed ones is recorded, and only the chat frames were: nothing malformed reached the log", (await logged()).length, frames.length + 1);
    c.eq("and the daemon still answers REST", (await safe(c.api.get("/api/version"))).status, 200);
  }),

  own("ws-fleet-refuses-a-connection-past-the-cap", "the 65th simultaneous /ws/fleet connection is closed 1013 with 'too many fleet connections' and never receives hello, existing sockets keep working, and a freed slot admits a new one", ["WS /ws/fleet"], async (c) => {
    const CAP = 64;
    const open = [];
    c.onDone(() => open.forEach((f) => f.close()));
    for (let i = 0; i < CAP; i++) {
      const f = await fleet(c).open();
      open.push(f);
      await f.next((x) => x?.t === "hello", { what: `hello on connection ${i + 1}` });
    }
    c.eq(`${CAP} connections each got hello`, open.filter((f) => f.frames.some((x) => x?.t === "hello")).length, CAP);
    const over = fleet(c);
    await over.open().catch(() => {});
    c.eq("the connection past the cap is closed 1013 with the reason", await over.untilClosed(5000).catch(() => null), { code: 1013, reason: "too many fleet connections" });
    c.eq("and was never greeted", over.frames, []);
    const scope = c.uniq("cap-scope");
    const m = open[0].mark();
    c.status("a pause is accepted", await safe(c.api.post("/api/orchestration/pause", { scope })), 200);
    await open[0].expect(c, "an existing socket still receives pushes at the cap", (x) => x?.t === "status" && x.pausedScopes?.includes(scope), { from: m });
    await safe(c.api.post("/api/orchestration/resume", { scope }));

    open[1].close();
    await open[1].untilClosed();
    const again = await waitFor(async () => {
      const f = fleet(c);
      await f.open().catch(() => {});
      const hello = await f.next((x) => x?.t === "hello", { timeoutMs: 1000, soft: true });
      if (hello) { open.push(f); return f; }
      f.close();
      return null;
    }, { what: "a freed slot to admit a new connection" });
    c.eq("freeing a slot admits a new connection, which is greeted", again.frames[0], { t: "hello", v: 1 });
  }),

  own("ws-frame-size-cap-closes-an-oversized-frame-with-1009", "a /ws/fleet or /ws/term frame over 8 MiB is closed 1009 and its payload never acted on, a frame just under it is processed and the socket stays open, and the daemon serves a new socket afterwards", ["WS /ws/fleet", "WS /ws/term/:sessionId"], async (c) => {
    const p = await c.project();
    const s = await c.session((await c.agent(p.id)).id);
    const pad = (head, n) => head + "x".repeat(Math.max(0, n - head.length));

    const under = await fleet(c).open();
    c.onDone(() => under.close());
    await under.next((x) => x?.t === "hello");
    under.send(JSON.stringify({ t: "sub:events", managerId: "x".repeat(MAX_FRAME - 1024), sinceSeq: 0 }));
    const scope = c.uniq("under-cap");
    c.onDone(async () => { await c.api.post("/api/orchestration/resume", { scope }); });
    const um = under.mark();
    c.status("a pause is accepted", await safe(c.api.post("/api/orchestration/pause", { scope })), 200);
    await under.expect(c, "a frame just under the cap leaves the socket open and pushing", (x) => x?.t === "status" && x.pausedScopes?.includes(scope), { from: um });
    c.eq("and it was not closed", under.closed, null);

    const over = await term(c, s.id).open();
    await over.next((x) => x?.type === "geometry");
    const mark = c.uniq("over-cap");
    over.send(JSON.stringify({ type: "stdin", data: pad(mark, MAX_FRAME + 4096) + "\r" }));
    c.eq("an over-cap /ws/term frame is closed with 1009", (await over.untilClosed(10000).catch(() => null))?.code, 1009);
    const after = c.uniq("after-over");
    c.status("a composer turn after it is delivered", await c.api.post(`/api/sessions/${s.id}/input`, { text: after }), 200);
    await waitFor(() => c.promptsOf(s.id).some((t) => t.includes(after)), { what: "the later turn reaching the engine" });
    c.check("the over-cap payload never reached the engine", !c.promptsOf(s.id).some((t) => t.includes(mark)), "the over-cap stdin was delivered");

    const f = await fleet(c).open();
    c.onDone(() => f.close());
    await f.next((x) => x?.t === "hello");
    f.send(JSON.stringify({ t: "sub:events", managerId: "x".repeat(MAX_FRAME + 4096), sinceSeq: 0 }));
    c.eq("an over-cap /ws/fleet frame is closed with 1009", (await f.untilClosed(10000).catch(() => null))?.code, 1009);
    const fresh = await fleet(c).open();
    c.onDone(() => fresh.close());
    c.eq("a new fleet socket is greeted afterwards", await fresh.next((x) => x?.t === "hello"), { t: "hello", v: 1 });
    c.eq("and REST still answers", (await safe(c.api.get("/api/version"))).status, 200);
  }),

  S("ws-term-survives-malformed-and-mistyped-frames", "a /ws/term viewer that sends non-object JSON, stdin with a missing, null or non-string data field, or resize frames with bad dimensions keeps its socket and nothing malformed reaches the engine, while the next valid stdin frame does", ["WS /ws/term/:sessionId"], async (c) => {
    const p = await c.project();
    const s = await c.session((await c.agent(p.id)).id);
    const v = await term(c, s.id).open();
    c.onDone(() => v.close());
    await v.next((x) => x?.type === "geometry");
    const marked = (label) => ({ marker: c.uniq(label) });
    const bad = [
      ["a bare null", "null"], ["a bare number", "42"], ["a bare string", '"x"'], ["a bare array", "[]"],
      ["stdin with null data", { type: "stdin", data: null }], ["stdin with no data", { type: "stdin" }], ["stdin with numeric data", { type: "stdin", data: 42 }],
      ["stdin with boolean data", { type: "stdin", data: true }], ["stdin with object data", (m) => ({ type: "stdin", data: { nested: m } })], ["stdin with array data", (m) => ({ type: "stdin", data: [m, 2, 3] })],
      ["resize with NaN-like cols", { type: "resize", cols: "80", rows: 40 }], ["resize with negative cols", { type: "resize", cols: -5, rows: 40 }], ["resize with zero rows", { type: "resize", cols: 80, rows: 0 }],
      ["resize with huge cols", { type: "resize", cols: 10000000, rows: 40 }], ["resize with fractional cols", { type: "resize", cols: 80.5, rows: 40 }], ["resize with null cols", { type: "resize", cols: null, rows: 40 }],
    ];
    for (const [label, frame] of bad) {
      const { marker } = marked("bad");
      const before = c.promptsOf(s.id).length;
      v.send(typeof frame === "function" ? frame(marker) : frame);
      const canary = c.uniq("canary");
      v.send({ type: "stdin", data: `${canary}\r` });
      await waitFor(() => c.promptsOf(s.id).some((t) => t.includes(canary)), { what: `the canary after ${label}`, timeoutMs: 15000 });
      const got = c.promptsOf(s.id).slice(before);
      c.check(`after ${label}: the socket is open and the engine got exactly the canary`, v.closed === null && got.length === 1 && got[0].includes(canary) && !got[0].includes(marker), JSON.stringify({ closed: v.closed, got }));
    }
    c.eq("the geometry the viewers are told is still the pinned grid after the resize frames", ((await term(c, s.id).open().then(async (w) => { c.onDone(() => w.close()); return w.next((x) => x?.type === "geometry"); }))).cols, 80);
  }),
];
