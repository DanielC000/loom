// B1 strengthening: connections (TS tests connections-ssh-repin, connections-store, connections-create-duplicate-name).
import { S } from "../lib/runner.mjs";
import { fingerprintOf, sshKey } from "./connections.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
const listed = async (c) => (await c.api.get("/api/connections")).json;
const find = async (c, id) => (await listed(c)).find((x) => x.id === id);
const repinEvents = async (c, id) => (await c.api.get("/api/orchestration/events?kinds=ssh_host_key_repinned")).json.filter((e) => e.detail?.connectionId === id);

export default [
  S("connections-ssh-repin-refusals-and-manual-edit-audit", "a refused re-pin leaves the pin and the audit log alone, a PUT that moves the pin at an unchanged address is audited as a manual-edit re-pin, and other PUTs file nothing", ["POST /api/connections/:id/ssh/repin-host-key", "PUT /api/connections/:id/ssh"], async (c) => {
    const key = sshKey();
    const OLD = fingerprintOf("old-pin");
    const OTHER = fingerprintOf("other-pin");
    const LIVE = fingerprintOf("live-pin");
    const made = await c.api.post("/api/connections/ssh", { name: c.uniq("pin"), host: "127.0.0.1", port: 1, user: "u", privateKey: key, hostKeyFingerprint: OLD });
    c.status("a connection with a pin", made, 201);
    const id = made.json.id;
    const pin = async () => (await find(c, id)).hostKeyFingerprint;
    const repin = (cid, body) => c.api.post(`/api/connections/${cid}/ssh/repin-host-key`, body);

    c.status("a stale previousFingerprint", await repin(id, { fingerprint: LIVE, previousFingerprint: OTHER }), 409);
    for (const [label, body] of [["a malformed fingerprint", { fingerprint: "garbage", previousFingerprint: OLD }], ["a non-string fingerprint", { fingerprint: 5, previousFingerprint: OLD }], ["a missing previousFingerprint", { fingerprint: LIVE }], ["an empty body", {}]]) {
      c.status(label, await repin(id, body), 400);
    }
    c.status("an unreachable host", await repin(id, { fingerprint: LIVE, previousFingerprint: OLD }), 502);
    c.status("an unknown id", await repin(UNKNOWN, { fingerprint: LIVE, previousFingerprint: OLD }), 404);
    const bearer = (await c.api.post("/api/connections", { name: c.uniq("b"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json;
    c.status("a non-ssh connection id", await repin(bearer.id, { fingerprint: LIVE, previousFingerprint: OLD }), 404);
    c.eq("every refusal left the pin", await pin(), OLD);
    c.eq("and filed no re-pin event", (await repinEvents(c, id)).length, 0);

    const put = (body) => c.api.put(`/api/connections/${id}/ssh`, body);
    c.status("a PUT moving the pin at the same address", await put({ hostKeyFingerprint: OTHER }), 200);
    c.eq("the pin moved", await pin(), OTHER);
    const ev = await repinEvents(c, id);
    c.eq("exactly one manual-edit re-pin event with previous and new fingerprints", ev.map((e) => [e.detail.via, e.detail.previousFingerprint, e.detail.fingerprint]), [["manual-edit", OLD, OTHER]]);
    c.eq("the event carries only those fields", Object.keys(ev[0].detail).sort(), ["connectionId", "fingerprint", "previousFingerprint", "via"]);
    await put({ name: c.uniq("renamed") });
    await put({ hostKeyFingerprint: OTHER });
    c.eq("a PUT that skips the pin and one repeating it file nothing", (await repinEvents(c, id)).length, 1);
    await put({ host: "localhost", hostKeyFingerprint: OLD });
    c.eq("a new address with a new pin files no re-pin event", [(await repinEvents(c, id)).length, await pin()], [1, OLD]);
  }),

  S("connections-api-key-limits-and-no-tool-surface", "an API-key create refuses missing and over-long fields without writing a row, and no MCP surface exposes a connection tool", ["POST /api/connections", "GET /api/connections"], async (c) => {
    const before = (await listed(c)).length;
    const ok = { name: c.uniq("lim"), host: "api.example.com", authScheme: "bearer", secret: "s" };
    const post = (over) => c.api.post("/api/connections", { ...ok, ...over });
    const gone = { name: undefined };
    c.status("missing name", await post(gone), 400);
    c.status("missing host", await post({ host: undefined }), 400);
    c.status("missing secret", await post({ secret: undefined }), 400);
    c.status("an authScheme outside api-key and bearer", await post({ authScheme: "oauth2" }), 400);
    c.status("a name over 200", await post({ name: "x".repeat(201) }), 400);
    c.status("a host over 300", await post({ host: "h".repeat(301) }), 400);
    c.status("a secret over 8192", await post({ secret: "x".repeat(8193) }), 400);
    c.eq("no refused create wrote a row", (await listed(c)).length, before);
    c.status("a name of exactly 200 is fine", await post({ name: "y".repeat(200) }), 201);

    const p = await c.project();
    const sess = await c.session((await c.agent(p.id)).id);
    const tasksMcp = c.mcp(sess);
    await tasksMcp.init();
    const mgr = await c.manager(p);
    for (const [server, client] of [["loom-tasks", tasksMcp], ["loom-orchestration", mgr.orch]]) {
      const names = (await client.listTools()).map((t) => t.name);
      c.check(`${server} lists real tools`, names.length > 5, names.join());
      c.check(`${server} exposes no connection tool`, !names.some((n) => /connection/i.test(n)), names.filter((n) => /connection/i.test(n)).join());
    }
  }),

  S("connections-create-name-collisions-across-kinds", "a connection name collides across api-key, ssh and oauth creates and after trimming, nothing is persisted by a refusal, and names are case-sensitive", ["POST /api/connections", "POST /api/connections/ssh", "POST /api/connections/oauth"], async (c) => {
    const key = sshKey();
    const fp = fingerprintOf("dup");
    const routes = [
      ["api-key", "/api/connections", (name) => ({ name, host: "api.example.com", authScheme: "api-key", secret: "sk-dup-test" })],
      ["ssh", "/api/connections/ssh", (name) => ({ name, host: "nas.home.lan", port: 22, user: "loom", privateKey: key, hostKeyFingerprint: fp })],
      ["oauth", "/api/connections/oauth", (name) => ({ name, host: "oauth.example.com", provider: "custom", clientId: "cid", clientSecret: "csecret", authUrl: "https://a.example/auth", tokenUrl: "https://a.example/token", scopes: ["read"] })],
    ];
    const tag = c.uniq("dup");
    for (const [kind, url, body] of routes) c.status(`${kind}: a fresh name is created`, await c.api.post(url, body(`${tag} ${kind}`)), 201);
    const count = async () => (await listed(c)).length;
    for (const [kind, url, body] of routes) {
      const base = await count();
      for (const target of [`${tag} api-key`, `${tag} ssh`, `${tag} oauth`, `  ${tag} api-key  `]) {
        const r = await c.api.post(url, body(target));
        c.check(`${kind}: ${JSON.stringify(target.trim())} is refused as already existing`, r.status === 409 && /already exists/.test(r.json?.error ?? ""), r.text.slice(0, 200));
      }
      c.eq(`${kind}: refusals persisted nothing`, await count(), base);
      c.status(`${kind}: a different-case name is not a collision`, await c.api.post(url, body(`${tag.toUpperCase()} ${kind}`)), 201);
    }
  }),
];
