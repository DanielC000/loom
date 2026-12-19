// B1 REST round 16, the remote TLS listener over real sockets (TS test remote-listener-real): a second server with its own port that speaks TLS, treats every request on it as remote class, forwards WebSocket upgrades and opens only when its preconditions hold, while the loopback listener stays plain HTTP.
import { wsProtocols } from "../lib/client.mjs";
import { tempDir } from "../lib/daemon.mjs";
import { REMOTE_BIND, freePort, refused, remoteReq, writeTlsPair, wssUpgradeStatus } from "../lib/remote-tls.mjs";
import { own } from "../lib/runner.mjs";

const TOKEN_REQUIRED = { error: "unauthorized", code: "gateway-token-required", hint: "This remote request needs a gateway token: send it as `Authorization: Bearer <token>`." };
const BAD_ORIGIN = { error: "cross-origin request refused" };
const FORBIDDEN = { error: "forbidden" };

async function configure(c, remoteAccess) {
  const set = await c.api.patch("/api/platform/config", { config: { remoteAccess } });
  if (set.status !== 200) throw new Error(`remoteAccess config ${set.status}: ${set.text}`);
  c.daemon.stdoutTail = ""; c.daemon.stderrTail = "";
  await c.daemon.restart();
}
const logged = (c) => c.daemon.stdoutTail + c.daemon.stderrTail;

export default [
  own("rest-remote-listener-is-a-separate-tls-server-whose-every-request-is-remote-class", "with remote access enabled on a loopback-range bind, a gateway token and a TLS pair, the daemon opens a second listener on its own port that speaks TLS only (the loopback listener stays plain HTTP), where a request without a token is refused with the token-required body even from a loopback peer, a write is Tier-0 forbidden even with a token, the browser origin must be the listener's own, and a WebSocket upgrade is forwarded", ["PATCH /api/platform/config", "POST /api/gateway-tokens", "GET /api/version", "WS /ws/fleet"], async (c) => {
    const made = await c.api.post("/api/gateway-tokens", { name: "judge" });
    c.status("a gateway token", made, 201);
    const token = made.json.plaintext;
    const port = await freePort();
    await configure(c, { enabled: true, bindHost: REMOTE_BIND, port, tls: writeTlsPair(tempDir("ljt-")) });
    c.check("the daemon logs the remote listener as https on that bind host and port", logged(c).includes(`[gateway] remote listener: https://${REMOTE_BIND}:${port} `), logged(c).slice(-400));

    const auth = { authorization: `Bearer ${token}` };
    c.eq("(A) the loopback listener is plain HTTP and serves the version", (await fetch(`${c.daemon.base}/api/version`)).status, 200);
    c.eq("(A) a TLS client to the loopback port gets no HTTP response (the app is not TLS)", (await remoteReq("https", "127.0.0.1", c.daemon.port, "GET", "/api/version")).status, 0);
    const viaTls = await remoteReq("https", REMOTE_BIND, port, "GET", "/api/version", auth);
    c.eq("(A) the remote listener serves a TLS GET carrying the gateway token", viaTls.status, 200);
    c.check("(A) and what it serves is the version document", typeof viaTls.json?.version === "string", viaTls.text?.slice(0, 200));
    c.check("(A) a plain-HTTP client to the remote port gets no application response", (await remoteReq("http", REMOTE_BIND, port, "GET", "/api/version", auth)).status !== 200);

    const none = await remoteReq("https", REMOTE_BIND, port, "GET", "/api/version");
    c.eq("(A) a loopback peer on the remote port without a token is refused with the token-required body", [none.status, none.json], [401, TOKEN_REQUIRED]);
    const write = await remoteReq("https", REMOTE_BIND, port, "POST", "/api/orchestration/pause", { ...auth, "content-type": "application/json" });
    c.eq("(A) a write over the remote port is Tier-0 forbidden even with a valid token", [write.status, write.json], [403, FORBIDDEN]);
    const secretWrite = await remoteReq("https", REMOTE_BIND, port, "POST", "/api/orchestration/pause", { authorization: `Bearer ${c.daemon.token}`, "content-type": "application/json" });
    c.eq("(A) a write over the remote port carrying the loopback secret is Tier-0 forbidden too", [secretWrite.status, secretWrite.json], [403, FORBIDDEN]);
    const ownOrigin = await remoteReq("https", REMOTE_BIND, port, "GET", "/api/version", { ...auth, origin: `https://${REMOTE_BIND}:${port}` });
    c.eq("(A) the listener's own origin with the token is served", ownOrigin.status, 200);
    const loopOrigin = await remoteReq("https", REMOTE_BIND, port, "GET", "/api/version", { ...auth, origin: "http://127.0.0.1:5317" });
    c.eq("(A) a loopback origin on the remote port is refused as cross-origin", [loopOrigin.status, loopOrigin.json], [403, BAD_ORIGIN]);

    c.eq("(A) a WebSocket upgrade to /ws/fleet on the remote port with the token switches protocols", await wssUpgradeStatus(REMOTE_BIND, port, "/ws/fleet", wsProtocols(token)), 101);
    c.eq("(A) the same upgrade without a token is refused 401", await wssUpgradeStatus(REMOTE_BIND, port, "/ws/fleet"), 401);
  }),

  own("rest-remote-listener-stays-closed-when-a-precondition-fails-and-loopback-stays-plain-http", "remote access enabled with a TLS pair but no gateway token, or a wildcard bind with a token and TLS but no allowedHosts, opens no remote listener: the port refuses connections, the daemon logs that it is not opening one and carries on as plain HTTP on loopback, and the same config with a token on a loopback-range bind does open it", ["PATCH /api/platform/config", "POST /api/gateway-tokens", "GET /api/version"], async (c) => {
    const pair = writeTlsPair(tempDir("ljt-"));
    const port = await freePort();

    await configure(c, { enabled: true, bindHost: REMOTE_BIND, port, tls: pair });
    c.eq("(C) the remote port refuses connections", await refused(REMOTE_BIND, port), true);
    c.eq("(C) loopback is still plain HTTP", (await fetch(`${c.daemon.base}/api/version`)).status, 200);
    c.eq("(C) and a TLS client to loopback gets no HTTP response", (await remoteReq("https", "127.0.0.1", c.daemon.port, "GET", "/api/version")).status, 0);
    c.check("(C) with no gateway token the daemon logs that it is not opening a remote listener and why", /NOT opening a remote listener/.test(logged(c)) && /no gateway token/.test(logged(c)), logged(c).slice(-400));

    const made = await c.api.post("/api/gateway-tokens", { name: "judge" });
    c.status("a gateway token", made, 201);
    const wild = await freePort();
    await configure(c, { enabled: true, bindHost: "0.0.0.0", port: wild, tls: pair });
    c.eq("(C) the wildcard port refuses connections", await refused("127.0.0.1", wild), true);
    c.check("(C) a wildcard bind without allowedHosts logs the refusal and names allowedHosts", /NOT opening a remote listener/.test(logged(c)) && /allowedHosts/.test(logged(c)), logged(c).slice(-400));

    const open = await freePort();
    await configure(c, { enabled: true, bindHost: REMOTE_BIND, port: open, tls: pair });
    c.eq("(control) the same config with a token on a loopback-range bind opens the listener", [await refused(REMOTE_BIND, open), (await remoteReq("https", REMOTE_BIND, open, "GET", "/api/version", { authorization: `Bearer ${made.json.plaintext}` })).status], [false, 200]);
  }),
];
