// B1 REST round 2, raw-socket WebSocket rows: a /ws/term viewer that stops reading (TS test ws-term-slow-viewer) and a revoked token's socket whose client ignores the close (gateway-token-socket-ignore-close).
import { waitFor, wsProtocols } from "../lib/client.mjs";
import { Feed } from "../lib/feed.mjs";
import { rawWs } from "../lib/raw-ws.mjs";
import { REMOTE_HOST, startRemote } from "../lib/remote.mjs";
import { own } from "../lib/runner.mjs";

const BIG = { perIpPerMin: 100000, perTokenPerMin: 100000, authFailLockout: { maxAttempts: 5, windowMs: 600000, lockoutMs: 900000 } };
const FLOOD_MB = 24;

export default [
  own("ws-term-closes-a-viewer-that-stops-reading-and-leaves-the-session-and-other-viewers-alone", "a /ws/term viewer whose client stops reading while the engine writes far more than the daemon will buffer is closed 1013, a healthy viewer on the same session under the same output is not closed and receives all of it, the engine is neither restarted nor disturbed, and later output still reaches the remaining viewer", ["WS /ws/term/:sessionId"], async (c) => {
    const p = await c.project();
    const s = await c.session((await c.agent(p.id)).id);
    const healthy = await new Feed(`${c.daemon.wsBase}/ws/term/${s.id}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => healthy.close());
    await healthy.next((x) => x?.type === "geometry", { what: "the healthy viewer's geometry frame" });
    const slow = await rawWs({ port: c.daemon.port, path: `/ws/term/${s.id}`, protocols: wsProtocols(c.daemon.token) });
    c.onDone(() => slow.destroy());
    await waitFor(() => slow.state.texts.some((t) => t.includes('"geometry"')), { what: "the slow viewer attached (its geometry frame)" });
    slow.pause();
    const bootsBefore = c.bootCount(s.id);

    const mark = healthy.mark();
    c.status("the engine is told to flood its terminal", await c.api.post(`/api/sessions/${s.id}/input`, { text: `FAKE:FLOOD ${FLOOD_MB} 1` }), 200);
    const end1 = await healthy.next((x) => typeof x?.binary === "string" && x.binary.includes("FLOOD-END-1"), { from: mark, timeoutMs: 60000, soft: true });
    c.check("(4) the healthy viewer receives the engine's flood through to its end marker", end1 !== undefined, "no end marker within 60 s");
    c.eq("(3) the healthy viewer under the same output was not closed", healthy.closed, null);
    const received = healthy.frames.slice(mark).reduce((n, x) => n + (typeof x?.binary === "string" ? x.binary.length : 0), 0);
    c.check(`(4) and it received the flood through to the end marker (${received} bytes after the mark, the engine wrote ${FLOOD_MB} MiB of lines; the terminal may re-encode them, so the count is a floor of half)`, received >= (FLOOD_MB / 2) * 1024 * 1024, String(received));

    slow.resume();
    const end = await Promise.race([slow.died, new Promise((r) => setTimeout(() => r("still-open"), 20000))]);
    c.check("(1) the viewer that stopped reading is torn down by the daemon: its connection ends once it reads again, instead of staying open behind the backlog", end !== "still-open", String(end));
    c.check("(1) any close frame that did reach it carries 1013 (try again later); the frame is queued behind the backlog and the daemon abandons a viewer that has not drained it within seconds, so its arrival is not asserted", slow.state.close === null || slow.state.close.code === 1013, JSON.stringify(slow.state.close));

    const row = await c.sessionRow(s.id);
    c.eq("(5) the engine was not restarted, stopped or disturbed by the drop: one boot, still live", [c.bootCount(s.id), row.processState], [bootsBefore, "live"]);
    const after = healthy.mark();
    c.status("later output is requested", await c.api.post(`/api/sessions/${s.id}/input`, { text: "FAKE:FLOOD 0 AFTER-DROP-1" }), 200);
    await healthy.expect(c, "(6) output after the drop still reaches the remaining viewer", (x) => typeof x?.binary === "string" && x.binary.includes("FLOOD-END-AFTER-DROP-1"), { from: after, timeoutMs: 20000 });
    c.eq("(3) and the healthy viewer is still open", healthy.closed, null);
  }),

  own("ws-term-resizes-a-host-shell-for-well-formed-sizes-only", "a /ws/term resize frame with whole positive columns and rows inside the bounds resizes a host shell terminal (read back from the shell itself), while a string, negative, zero, huge, fractional or null dimension leaves the size as it was and the socket open, and a valid resize after them still works", ["WS /ws/term/:sessionId", "POST /api/terminals"], async (c) => {
    const p = await c.project();
    const win = process.platform === "win32";
    const t = await c.api.post("/api/terminals", { projectId: p.id, label: "judge sizer", ...(win ? { command: "powershell.exe", args: ["-NoProfile", "-NoLogo"] } : { command: "/bin/sh", args: [] }) });
    c.status("a host shell terminal", t, 201);
    c.onDone(async () => { await c.api.del(`/api/terminals/${t.json.id}`); });
    const v = await new Feed(`${c.daemon.wsBase}/ws/term/${t.json.id}`, wsProtocols(c.daemon.token)).open();
    c.onDone(() => v.close());
    const geometry = await v.next((x) => x?.type === "geometry", { what: "the geometry frame" });
    const READ = win ? 'Write-Host ("SZ{0}x{1}" -f $Host.UI.RawUI.WindowSize.Width, $Host.UI.RawUI.WindowSize.Height)' : "printf 'SZ%sx%s\\n' $(stty size | awk '{print $2, $1}')";
    const size = async () => {
      const m = v.mark();
      v.send({ type: "stdin", data: `${READ}\r` });
      await v.next((x) => typeof x?.binary === "string" && /SZ\d+x\d+/.test(x.binary), { from: m, timeoutMs: 20000, soft: true });
      const m2 = /SZ(\d+)x(\d+)/.exec(v.frames.slice(m).map((x) => x.binary ?? "").join(""));
      return m2 ? [Number(m2[1]), Number(m2[2])] : null;
    };
    const resize = async (frame) => { v.send(frame); await new Promise((r) => setTimeout(r, 300)); };

    c.eq("the shell starts at the geometry the daemon announced", await size(), [geometry.cols, geometry.rows]);
    await resize({ type: "resize", cols: 100, rows: 30 });
    c.eq("a valid resize is applied to the shell, read back from the shell itself", await size(), [100, 30]);
    for (const [label, frame] of [
      ["null (a NaN) columns", { type: "resize", cols: null, rows: 40 }], ["string columns", { type: "resize", cols: "80", rows: 40 }], ["negative columns", { type: "resize", cols: -5, rows: 40 }],
      ["zero rows", { type: "resize", cols: 80, rows: 0 }], ["huge columns", { type: "resize", cols: 10_000_000, rows: 40 }], ["fractional columns", { type: "resize", cols: 80.5, rows: 40 }], ["null (an Infinity) rows", { type: "resize", cols: 80, rows: null }],
    ]) {
      await resize(frame);
      c.eq(`after ${label} the shell is still 100 by 30 and the socket is open`, [await size(), v.closed], [[100, 30], null]);
    }
    await resize({ type: "resize", cols: 90, rows: 25 });
    c.eq("a valid resize after the malformed ones is applied (the guard does not reject everything)", await size(), [90, 25]);
  }),

  own("ws-revoked-token-socket-that-ignores-the-close-is-torn-down-and-processes-nothing-more", "when a gateway token is revoked, a /ws/companion or /ws/fleet socket on it whose client ignores the close frame and keeps writing is torn down by the daemon, and a chat frame it writes after the revoke never reaches the companion", ["WS /ws/companion/:sessionId", "WS /ws/fleet", "POST /api/gateway-tokens/:id"], async (c) => {
    const r = await startRemote(c, { rateLimit: BIG });
    const mint = async (name) => { const m = await c.api.post("/api/gateway-tokens", { name }); return { id: m.json.token.id, secret: m.json.plaintext }; };
    const connect = (path, token) => rawWs({ port: r.port, path: `${path}?token=${token.secret}`, host: REMOTE_HOST });
    const revoke = (token) => c.api.post(`/api/gateway-tokens/${token.id}`, { status: "revoked" });

    const sid = (await c.api.post("/api/companion/provision", { name: c.uniq("comp") })).json.sessionId;
    const logged = async () => (await c.api.get(`/api/companion/messages/${sid}`)).json.messages.filter((m) => m.author === "user").map((m) => m.text);
    const comp = await mint("ignore-close-companion");
    const conn = await connect(`/ws/companion/${sid}`, comp);
    c.onDone(() => conn.destroy());
    conn.sendJson({ type: "chat", text: "before-revoke" });
    await waitFor(async () => (await logged()).includes("before-revoke"), { what: "the pre-revoke chat frame over the raw socket (positive control)" });
    c.eq("(companion) positive control: a pre-revoke chat frame over the raw socket is processed", (await logged()).includes("before-revoke"), true);
    c.status("the token is revoked", await revoke(comp), 200);
    conn.sendJson({ type: "chat", text: "after-revoke" });
    conn.sendJson({ type: "chat", text: "witness-companion" });
    const outcome = await Promise.race([
      conn.died.then(() => "died"),
      waitFor(async () => (await logged()).includes("witness-companion"), { what: "the witness frame", timeoutMs: 8000 }).then(() => "witness", () => "neither"),
    ]);
    c.eq("(companion) after the revoke the connection dies rather than the witness frame landing", outcome, "died");
    c.eq("(companion) neither the post-revoke frame nor the witness frame behind it was processed", (await logged()).filter((t) => t !== "before-revoke"), []);

    const fleetToken = await mint("ignore-close-fleet");
    const fleet = await connect("/ws/fleet", fleetToken);
    c.onDone(() => fleet.destroy());
    await waitFor(() => fleet.state.texts.some((t) => t === JSON.stringify({ t: "hello", v: 1 })), { what: "the fleet hello over the raw socket (positive control)" });
    c.status("the fleet token is revoked", await revoke(fleetToken), 200);
    fleet.sendJson({ t: "sub:events", managerId: "after-revoke", sinceSeq: 0 });
    const fleetOutcome = await Promise.race([fleet.died.then(() => "died"), new Promise((res) => setTimeout(() => res("hang"), 8000))]);
    c.eq("(fleet) after the revoke the connection dies although the client never answers the close frame", fleetOutcome, "died");
    c.eq("(fleet) the daemon asked it to close with policy-violation 1008 first (read, never answered)", fleet.state.close?.code, 1008);
  }),
];
