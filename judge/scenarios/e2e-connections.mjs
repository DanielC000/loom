// Connection REST the web e2e suite leans on: apiKeyHeader, host validation, plain-http opt-in, oauth scopes, and edits that move a host.
import { S } from "../lib/runner.mjs";
import { fingerprintOf, sshKey } from "./connections.mjs";

const rows = async (c) => (await c.api.get("/api/connections")).json;
const row = async (c, id) => (await rows(c)).find((r) => r.id === id);
const make = async (c, body) => c.api.post("/api/connections", { name: c.uniq("cn"), ...body });

export default [
  S("e2e-connections-api-key-header-and-host-rules", "apiKeyHeader is stored, validated and cleared on an api-key connection only; a URL-shaped host is refused naming the scheme; plain http is an explicit opt-in", ["POST /api/connections", "PATCH /api/connections/:id"], async (c) => {
    const k = await make(c, { host: "api.example.com", authScheme: "api-key", secret: "s" });
    c.status("create an api-key connection", k, 201);
    c.eq("no header until one is set", (await row(c, k.json.id)).apiKeyHeader, undefined);
    const bad = await c.api.patch(`/api/connections/${k.json.id}`, { apiKeyHeader: "bad header!" });
    c.status("an invalid header name", bad, 400);
    c.check("the refusal names the field and the allowed characters", /apiKeyHeader must be a valid HTTP header name/.test(bad.json?.error ?? ""), bad.text);
    c.eq("the refused write stored nothing", (await row(c, k.json.id)).apiKeyHeader, undefined);
    c.status("set a header", await c.api.patch(`/api/connections/${k.json.id}`, { apiKeyHeader: "X-Plex-Token" }), 200);
    c.eq("stored on the row", (await row(c, k.json.id)).apiKeyHeader, "X-Plex-Token");
    c.status("clear with an empty string", await c.api.patch(`/api/connections/${k.json.id}`, { apiKeyHeader: "" }), 200);
    c.eq("cleared: absent, not empty", (await row(c, k.json.id)).apiKeyHeader, undefined);
    const withHdr = await make(c, { host: "api.example.com", authScheme: "api-key", secret: "s", apiKeyHeader: "X-Api" });
    c.eq("a header may be supplied at create", [withHdr.status, (await row(c, withHdr.json.id)).apiKeyHeader], [201, "X-Api"]);
    const onBearer = await make(c, { host: "api.example.com", authScheme: "bearer", secret: "s", apiKeyHeader: "X-Api" });
    c.eq("a header on a bearer connection is refused", [onBearer.status, onBearer.json?.error], [400, "apiKeyHeader applies to an api-key connection only"]);
    c.check("and the secret never appears on any list row", !JSON.stringify(await rows(c)).includes('"secret"'), "secret field on a list row");

    const url = await make(c, { host: "http://192.168.178.136:32400", authScheme: "api-key", secret: "s" });
    c.status("a URL in host", url, 400);
    c.check("names the scheme and the plain-http opt-in", /remove the scheme/.test(url.json?.error ?? "") && /HTTPS by default.*Allow plain HTTP/.test(url.json?.error ?? ""), url.text);
    c.check("nothing was persisted by the refusal", !(await rows(c)).some((r) => r.host.startsWith("http")), JSON.stringify((await rows(c)).map((r) => r.host)));
    const lan = await make(c, { host: "192.168.178.136:32400", authScheme: "bearer", secret: "s" });
    c.eq("a LAN host by default is https-only: no allowPlainHttp stored", [lan.status, (await row(c, lan.json.id)).allowPlainHttp], [201, undefined]);
    c.status("opt the LAN connection into plain http", await c.api.patch(`/api/connections/${lan.json.id}`, { allowPlainHttp: true }), 200);
    c.eq("the opt-in is stored", (await row(c, lan.json.id)).allowPlainHttp, true);
    c.status("opt back out", await c.api.patch(`/api/connections/${lan.json.id}`, { allowPlainHttp: false }), 200);
    c.eq("absent again, not false", (await row(c, lan.json.id)).allowPlainHttp, undefined);
    const pubId = (await make(c, { host: "api.example.com", authScheme: "bearer", secret: "s" })).json.id;
    c.status("plain http on a public host: the daemon stores the opt-in (the public-address refusal is client-side)", await c.api.patch(`/api/connections/${pubId}`, { allowPlainHttp: true }), 200);
    c.eq("and it reads back set", (await row(c, pubId)).allowPlainHttp, true);
  }),

  S("e2e-connections-edit-and-oauth-scopes", "a bearer edit moving the host persists without leaking the secret; an oauth2 google connection stores exactly the ticked scopes; an ssh edit of only the user keeps the pin while a host move needs a new one", ["PATCH /api/connections/:id", "POST /api/connections/oauth", "POST /api/connections/ssh"], async (c) => {
    const b = await make(c, { host: "old.example.com", authScheme: "bearer", secret: "old-secret-value" });
    c.status("create a bearer connection", b, 201);
    c.status("move the host", await c.api.patch(`/api/connections/${b.json.id}`, { host: "new.example.com" }), 200);
    const after = await row(c, b.json.id);
    c.eq("the host moved and the scheme stayed", [after.host, after.authScheme], ["new.example.com", "bearer"]);
    c.check("no list read carries the secret value", !JSON.stringify(await rows(c)).includes("old-secret-value"), "secret leaked");
    c.status("an unknown connection is a 404", await c.api.patch("/api/connections/00000000-0000-4000-8000-000000000000", { host: "x.example.com" }), 404);

    const scopes = ["https://www.googleapis.com/auth/analytics.readonly", "https://www.googleapis.com/auth/webmasters.readonly"];
    const ga = await c.api.post("/api/connections/oauth", { name: c.uniq("ga"), host: "analyticsdata.googleapis.com", provider: "google", clientId: "cid", clientSecret: "cs", scopes });
    c.status("create the google oauth2 connection", ga, 201);
    const g = await row(c, ga.json.id);
    c.eq("authScheme, provider and exactly the ticked scopes are stored", [g.authScheme, g.provider, g.scopes], ["oauth2", "google", scopes]);
    c.eq("it starts unconnected", [g.connected, g.needsReauth], [false, false]);
    const pin = fingerprintOf("pin-a");
    const ssh = await c.api.post("/api/connections/ssh", { name: c.uniq("ssh"), host: "nas.example.invalid", port: 22, user: "loom", privateKey: sshKey(), hostKeyFingerprint: pin });
    c.status("create an ssh connection with a pin", ssh, 201);
    c.status("an edit of only the user", await c.api.put(`/api/connections/${ssh.json.id}/ssh`, { user: "deploy" }), 200);
    const edited = await row(c, ssh.json.id);
    c.eq("the user changed and the pin and address stayed", [edited.user, edited.hostKeyFingerprint, edited.host, edited.port], ["deploy", pin, "nas.example.invalid", 22]);
    const moved = await c.api.put(`/api/connections/${ssh.json.id}/ssh`, { host: "other.example.invalid" });
    c.status("moving the host without a new pin", moved, 400);
    c.eq("the refusal says the pin belongs to the old address", moved.json?.error, "changing the host or port requires a new hostKeyFingerprint in the same request (the pinned key belongs to the old address)");
    c.eq("and the address is unchanged", (await row(c, ssh.json.id)).host, "nas.example.invalid");
    const newPin = fingerprintOf("pin-b");
    c.status("moving the host with its new pin", await c.api.put(`/api/connections/${ssh.json.id}/ssh`, { host: "other.example.invalid", hostKeyFingerprint: newPin }), 200);
    c.eq("host and pin moved together", [(await row(c, ssh.json.id)).host, (await row(c, ssh.json.id)).hostKeyFingerprint], ["other.example.invalid", newPin]);
    c.check("the private key is never listed", !JSON.stringify(await rows(c)).includes("PRIVATE KEY"), "key material leaked");
    c.check("the client secret is never listed", !JSON.stringify(await rows(c)).includes('"cs"'), "client secret leaked");
  }),
];
