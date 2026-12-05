// B1 REST round 4, connections: the edit-path host validation (TS test connections-edit-host-validation) and the SonarQube preset's pre-network host check and fail-closed consumer (TS test connections-sonarqube).
import http from "node:http";
import { downgradeAndBoot } from "../lib/legacy-db.mjs";
import { own } from "../lib/runner.mjs";
import { fingerprintOf, sshKey } from "./connections.mjs";

const TOKEN = "squ_DO-NOT-LEAK-this-token-9f8e7d6c5b4a";
const meta = async (c, id) => (await c.api.get("/api/connections")).json.find((x) => x.id === id);

export default [
  own("rest-connection-edit-validates-the-host-like-create-and-forgives-a-resent-legacy-host", "an api-key edit refuses a scheme, a path, whitespace and a :443 port and an ssh edit a port or a scheme with a 400 and the stored host unchanged, accepts a valid edit, lets a stored invalid host be resent unchanged while the rest of the form saves, and clears the flag once the host is fixed", ["PATCH /api/connections/:id", "PUT /api/connections/:id/ssh", "POST /api/connections", "POST /api/connections/ssh", "GET /api/connections"], async (c) => {
    const fp = fingerprintOf("edit-host");
    const api = (await c.api.post("/api/connections", { name: c.uniq("plex"), host: "plex.lan:32400", authScheme: "api-key", secret: "s" })).json;
    const ssh = (await c.api.post("/api/connections/ssh", { name: c.uniq("nas"), host: "nas.lan", port: 22, user: "loom", privateKey: sshKey(), hostKeyFingerprint: fp })).json;
    const legacy = (await c.api.post("/api/connections", { name: c.uniq("legacy"), host: "legacy.lan:32400", authScheme: "api-key", secret: "s" })).json;
    c.check("(setup) the api-key, ssh and legacy connections exist", !!api?.id && !!ssh?.id && !!legacy?.id, JSON.stringify([api, ssh, legacy]).slice(0, 300));
    const patch = (id, body) => c.api.patch(`/api/connections/${id}`, body);
    const refusals = [];
    for (const [label, host, expected] of [
      ["a scheme", "http://x", "remove the scheme"],
      ["a path", "plex.lan/path", "path"],
      ["whitespace", "plex lan", "whitespace"],
      ["a :443 port", "plex.lan:443", "drop ':443'"],
    ]) {
      const r = await patch(api.id, { host });
      refusals.push([label, r.status, (r.json?.error ?? "").includes(expected), (await meta(c, api.id)).host]);
    }
    c.eq("(1) each bad host edit is a 400 with a clear message and the stored host unchanged", refusals, [["a scheme", 400, true, "plex.lan:32400"], ["a path", 400, true, "plex.lan:32400"], ["whitespace", 400, true, "plex.lan:32400"], ["a :443 port", 400, true, "plex.lan:32400"]]);
    const okPatch = await patch(api.id, { host: "plex2.lan:8443" });
    c.eq("(1) a valid host:port edit is accepted and stored", [okPatch.status, (await meta(c, api.id)).host], [200, "plex2.lan:8443"]);

    const put = (body) => c.api.put(`/api/connections/${ssh.id}/ssh`, { hostKeyFingerprint: fp, ...body });
    const port = await put({ host: "nas.lan:22" });
    c.eq("(2) an ssh edit carrying a port is a 400 pointing at the port field", [port.status, /port field/.test(port.json?.error ?? "")], [400, true]);
    const scheme = await put({ host: "ssh://nas.lan" });
    c.eq("(2) an ssh edit with a scheme is a 400", [scheme.status, /remove the scheme/.test(scheme.json?.error ?? "")], [400, true]);
    c.eq("(2) the refusals leave the stored ssh host unchanged", (await meta(c, ssh.id)).host, "nas.lan");
    const sshOk = await put({ host: "nas2.lan" });
    c.eq("(2) a valid bare-host ssh edit is accepted and stored", [sshOk.status, (await meta(c, ssh.id)).host], [200, "nas2.lan"]);

    await downgradeAndBoot(c, (db) => db.prepare("UPDATE connections SET host = ? WHERE id = ?").run("http://192.168.178.136:32400", legacy.id));
    const legacyRow = await meta(c, legacy.id);
    c.eq("(setup) the planted legacy host reads back flagged invalid", [legacyRow.host, legacyRow.invalidHost], ["http://192.168.178.136:32400", true]);
    const resend = await patch(legacy.id, { name: "Legacy renamed", host: "http://192.168.178.136:32400" });
    const afterResend = await meta(c, legacy.id);
    c.eq("(3) resending the unchanged invalid host still saves the other fields and the row stays flagged", [resend.status, afterResend.name, afterResend.invalidHost], [200, "Legacy renamed", true]);
    const fixIt = await patch(legacy.id, { host: "192.168.178.136:32400" });
    const fixed = await meta(c, legacy.id);
    c.eq("(3) replacing it with a valid host:port clears the flag", [fixIt.status, fixed.host, fixed.invalidHost], [200, "192.168.178.136:32400", undefined]);
    const stillBad = await patch(legacy.id, { host: "https://192.168.178.136:32400" });
    c.eq("(3) changing it to ANOTHER invalid host is refused", stillBad.status, 400);
  }),

  own("rest-sonarqube-validate-checks-the-host-before-any-network-call-and-the-consumer-is-fail-closed", "the SonarQube validation route refuses a missing host or token and a host carrying a scheme or path with a 400 before dialling anyone, and a Bearer connection reaches the upstream with its token only for the session that was granted it", ["POST /api/connections/sonarqube/validate", "authenticated_request", "POST /api/connections", "POST /api/agents/:id"], async (c) => {
    const post = (body) => c.api.post("/api/connections/sonarqube/validate", body);
    const refused = [];
    for (const [label, body, expected] of [
      ["no host", { token: TOKEN }, "host must be a non-empty string"],
      ["a blank host", { host: "  ", token: TOKEN }, "host must be a non-empty string"],
      ["no token", { host: "sonarcloud.io" }, "token must be a non-empty string"],
      ["a host carrying a scheme and path", { host: "https://sonarcloud.io/", token: TOKEN }, 'host must be a bare hostname (e.g. "sonarcloud.io" or "sonarqube.example.com"), not a full URL or path'],
    ]) {
      const r = await post(body);
      refused.push([label, r.status, r.json?.error === expected]);
    }
    c.eq("(1) each malformed validation is a 400 with its own message", refused, [["no host", 400, true], ["a blank host", 400, true], ["no token", 400, true], ["a host carrying a scheme and path", 400, true]]);

    const seen = [];
    const srv = http.createServer((req, res) => { seen.push({ url: req.url, auth: req.headers.authorization }); res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ projectStatus: { status: "OK" } })); });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    c.onDone(() => new Promise((r) => srv.close(r)));
    const conn = (await c.api.post("/api/connections", { name: c.uniq("sonar"), host: `127.0.0.1:${srv.address().port}`, authScheme: "bearer", secret: TOKEN, allowPlainHttp: true })).json;
    const p = await c.project();
    const granted = await c.agent(p.id, c.uniq("granted"));
    const ungranted = await c.agent(p.id, c.uniq("ungranted"));
    c.status("(setup) one agent is granted the connection", await c.api.post(`/api/agents/${granted.id}`, { connections: [conn.id] }), 200);
    const path = "/api/qualitygates/project_status?projectKey=x";
    const open = async (agent) => { const m = c.mcp(await c.session(agent.id, "worker")); await m.init(); return m; };
    const closed = await open(ungranted);
    const tools = (await closed.listTools()).map((t) => t.name);
    const refusedCall = await closed.call("authenticated_request", { connection: conn.id, path });
    c.eq("(2) a session that was not granted any connection has no authenticated_request tool and calling it is an error", [tools.includes("authenticated_request"), tools.includes("memory_read"), refusedCall.data], [false, true, "MCP error -32602: Tool authenticated_request not found"]);
    c.eq("(2) and the upstream was never dialled", seen.length, 0);
    const okCall = (await (await open(granted)).call("authenticated_request", { connection: conn.id, path })).data;
    c.eq("(2) the granted session's request succeeds", [okCall.ok, okCall.status], [true, 200]);
    c.eq("(2) the upstream saw the path and the Bearer token", seen.map((s) => [s.url, s.auth]), [[path, `Bearer ${TOKEN}`]]);
    c.check("(2) the token never appears in the result the agent receives", !JSON.stringify(okCall).includes(TOKEN), JSON.stringify(okCall).slice(0, 300));
  }),
];
