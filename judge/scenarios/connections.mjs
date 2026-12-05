// Human-granted outbound credentials: API-key/bearer and SSH connections. REST only; nothing here dials out beyond a closed loopback port.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tempDir } from "../lib/daemon.mjs";
import { execFileSync } from "node:child_process";
import { S } from "../lib/runner.mjs";

const UNKNOWN = "00000000-0000-4000-8000-000000000000";
export const fingerprintOf = (seed) => `SHA256:${crypto.createHash("sha256").update(seed).digest("base64").replace(/=+$/, "")}`;
export const sshKey = () => {
  const dir = tempDir("sk-");
  try {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path.join(dir, "k")], { stdio: "ignore" });
    return fs.readFileSync(path.join(dir, "k"), "utf8");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

export default [
  S("connections-api-key-crud-and-validation", "a bearer connection is created, listed, edited and deleted with field validation, and the secret is never returned", ["POST /api/connections", "GET /api/connections", "PATCH /api/connections/:id", "DELETE /api/connections/:id"], async (c) => {
    const name = c.uniq("conn");
    c.eq("non-string fields are refused", (await c.api.post("/api/connections", { name: 1 })).json, { error: "name, host, and secret must be strings" });
    c.eq("an unknown scheme is refused", (await c.api.post("/api/connections", { name, host: "api.example.com", secret: "s", authScheme: "basic" })).json, { error: "authScheme must be 'api-key' or 'bearer'" });
    c.status("a URL is not a host", await c.api.post("/api/connections", { name, host: "https://api.example.com/x", secret: "s", authScheme: "bearer" }), 400);
    c.eq("a project scope must name a real project", (await c.api.post("/api/connections", { name, host: "api.example.com", secret: "s", authScheme: "bearer", projectId: "nope" })).json, { error: "projectId, when given, must be an existing project's id" });

    const secret = "judge-secret-AAA111";
    const made = await c.api.post("/api/connections", { name, host: "api.example.com", secret, authScheme: "bearer" });
    c.status("create", made, 201);
    c.eq("the row carries the public fields only", Object.keys(made.json).sort(), ["authScheme", "createdAt", "host", "id", "name", "projectId"]);
    c.check("the secret is not echoed", !made.text.includes(secret), made.text);
    const id = made.json.id;
    c.status("the same name again conflicts", await c.api.post("/api/connections", { name, host: "api.example.com", secret, authScheme: "bearer" }), 409);
    const listed = (await c.api.get("/api/connections")).json.find((x) => x.id === id);
    c.eq("the list shows it as not auto-provisioned", [listed?.name, listed?.autoProvisioned], [name, false]);
    c.check("the list never carries the secret", !(await c.api.get("/api/connections")).text.includes(secret));

    const renamed = await c.api.patch(`/api/connections/${id}`, { name: `${name}-b` });
    c.status("rename", renamed, 200);
    c.eq("the new name is stored", renamed.json.name, `${name}-b`);
    c.eq("an unknown scheme on edit is refused", (await c.api.patch(`/api/connections/${id}`, { authScheme: "ssh" })).json, { error: "authScheme must be 'api-key' or 'bearer'" });
    c.eq("an api-key header on a bearer connection is refused", (await c.api.patch(`/api/connections/${id}`, { apiKeyHeader: "X-Key" })).json, { error: "apiKeyHeader applies to an api-key connection only" });
    const rotated = await c.api.patch(`/api/connections/${id}`, { secret: "judge-secret-BBB222" });
    c.status("rotate the secret", rotated, 200);
    c.check("a rotation does not echo either secret", !rotated.text.includes("BBB222") && !rotated.text.includes("AAA111"), rotated.text);
    c.status("edit of an unknown connection", await c.api.patch(`/api/connections/${UNKNOWN}`, { name: "x" }), 404);

    c.eq("delete", (await c.api.del(`/api/connections/${id}`)).json, { ok: true });
    c.check("it leaves the list", !(await c.api.get("/api/connections")).json.some((x) => x.id === id));
    c.eq("delete is idempotent", (await c.api.del(`/api/connections/${id}`)).json, { ok: true });
  }),

  S("connections-oauth-create-and-consent-url", "an OAuth connection is validated and created, and its consent step answers a PKCE authorisation URL carrying a fresh state each time; the SonarQube validator checks its inputs", ["POST /api/connections/oauth", "POST /api/connections/:id/oauth/consent", "POST /api/connections/sonarqube/validate"], async (c) => {
    c.eq("name and host must be strings", (await c.api.post("/api/connections/oauth", {})).json, { error: "name and host must be strings" });
    c.eq("the provider is one of three", (await c.api.post("/api/connections/oauth", { name: "n", host: "h.example.com", provider: "x" })).json, { error: "provider must be 'google', 'github', or 'custom'" });
    c.eq("client id and secret must be strings", (await c.api.post("/api/connections/oauth", { name: "n", host: "h.example.com", provider: "custom" })).json, { error: "clientId and clientSecret must be strings" });
    c.eq("a custom provider needs both URLs", (await c.api.post("/api/connections/oauth", { name: "n", host: "h.example.com", provider: "custom", clientId: "i", clientSecret: "s" })).json, { error: "authUrl and tokenUrl are required for a custom provider" });
    c.eq("a plain-http provider URL is refused", (await c.api.post("/api/connections/oauth", { name: c.uniq("o"), host: "h.example.com", provider: "custom", clientId: "i", clientSecret: "s", authUrl: "http://h.example.com/auth", tokenUrl: "https://h.example.com/token" })).status, 400);

    const secret = "oauth-client-secret-777";
    const made = await c.api.post("/api/connections/oauth", { name: c.uniq("oauth"), host: "idp.example.com", provider: "custom", clientId: "judge-client", clientSecret: secret, authUrl: "https://idp.example.com/authorize", tokenUrl: "https://idp.example.com/token", scopes: ["read", "write"] });
    c.status("create", made, 201);
    c.eq("the row says oauth2 and never echoes the client secret", [made.json.authScheme, made.text.includes(secret)], ["oauth2", false]);
    const consent = (await c.api.post(`/api/connections/${made.json.id}/oauth/consent`, {})).json;
    const u = new URL(consent.authUrl);
    c.eq("the consent URL points at the provider's authorize endpoint", [u.origin, u.pathname], ["https://idp.example.com", "/authorize"]);
    const q = Object.fromEntries(u.searchParams);
    c.eq("it carries the client, the loopback redirect, the scopes and a PKCE S256 challenge", [q.client_id, q.response_type, q.scope, q.code_challenge_method, /^http:\/\/127\.0\.0\.1:\d+\/oauth\/callback$/.test(q.redirect_uri), q.code_challenge?.length > 30], ["judge-client", "code", "read write", "S256", true, true]);
    const again = new URL((await c.api.post(`/api/connections/${made.json.id}/oauth/consent`, {})).json.authUrl).searchParams;
    c.check("every consent mints a fresh state and challenge", again.get("state") !== q.state && again.get("code_challenge") !== q.code_challenge && q.state?.length > 10);
    c.eq("consent on a connection that is not oauth", (await c.api.post(`/api/connections/${(await c.api.post("/api/connections", { name: c.uniq("pl"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json.id}/oauth/consent`, {})).json, { error: "no oauth2 connection with that id" });
    c.status("consent on an unknown connection", await c.api.post(`/api/connections/${UNKNOWN}/oauth/consent`, {}), 404);

    c.eq("SonarQube validation needs a host", (await c.api.post("/api/connections/sonarqube/validate", {})).json, { error: "host must be a non-empty string" });
    c.eq("and a token", (await c.api.post("/api/connections/sonarqube/validate", { host: "sonar.example.com", token: " " })).json, { error: "token must be a non-empty string" });
  }),

  S("connections-ssh-create-edit-and-guards", "an SSH connection needs a parseable key and a pinned fingerprint, edits are validated, and a re-pin refuses a stale or unreadable fingerprint", ["POST /api/connections/ssh", "PUT /api/connections/:id/ssh", "POST /api/connections/:id/ssh/repin-host-key", "POST /api/connections/ssh/fingerprint"], async (c) => {
    const key = sshKey();
    const fp = fingerprintOf("judge-host-key");
    const base = { host: "ssh.example.com", user: "judge", privateKey: key, hostKeyFingerprint: fp };
    c.eq("missing fields are refused", (await c.api.post("/api/connections/ssh", { name: "s" })).json, { error: "name, host, user, privateKey, and hostKeyFingerprint must be strings" });
    c.status("a malformed fingerprint", await c.api.post("/api/connections/ssh", { name: c.uniq("s"), ...base, hostKeyFingerprint: "x" }), 400);
    const garbage = await c.api.post("/api/connections/ssh", { name: c.uniq("s"), ...base, privateKey: "not a key" });
    c.status("an unparseable private key", garbage, 400);
    c.check("says the key is invalid", /^invalid private key/.test(garbage.json.error), garbage.text);
    c.eq("a shell-syntax connection cannot be read-only", (await c.api.post("/api/connections/ssh", { name: c.uniq("s"), ...base, readOnly: true, shellSyntax: true })).json, { error: "shellSyntax requires a read-write connection (untick readOnly first, or set shellSyntax false)" });

    const name = c.uniq("ssh");
    const made = await c.api.post("/api/connections/ssh", { name, ...base });
    c.status("create", made, 201);
    c.eq("defaults: port 22, read-only, no shell syntax, no allowlist, a risky-command list", [made.json.port, made.json.readOnly, made.json.shellSyntax, made.json.commandAllowlist, made.json.riskyCommandPatterns.length > 0], [22, true, false, [], true]);
    c.eq("the row carries the pinned fingerprint and scheme", [made.json.authScheme, made.json.hostKeyFingerprint], ["ssh", fp]);
    c.check("no private key material in the response", !made.text.includes("PRIVATE KEY") && !made.text.includes(key.split("\n")[1]), made.text.slice(0, 300));
    const id = made.json.id;
    c.status("the same name conflicts", await c.api.post("/api/connections/ssh", { name, ...base }), 409);
    c.eq("it is listed with the ssh fields", (await c.api.get("/api/connections")).json.find((x) => x.id === id)?.user, "judge");
    c.eq("a plain PATCH points at the ssh route", (await c.api.patch(`/api/connections/${id}`, { name: "z" })).json, { error: "an ssh connection is edited through PUT /api/connections/:id/ssh" });

    const put = await c.api.put(`/api/connections/${id}/ssh`, { user: "root", port: 2222, hostKeyFingerprint: fingerprintOf("second") });
    c.status("edit user, port and pin together", put, 200);
    c.eq("the edit is stored", [put.json.user, put.json.port, put.json.hostKeyFingerprint], ["root", 2222, fingerprintOf("second")]);
    c.eq("a new host needs a new pin in the same request", (await c.api.put(`/api/connections/${id}/ssh`, { host: "other.example.com" })).json, { error: "changing the host or port requires a new hostKeyFingerprint in the same request (the pinned key belongs to the old address)" });
    c.eq("a port out of range", (await c.api.put(`/api/connections/${id}/ssh`, { port: 70000, hostKeyFingerprint: fp })).json, { error: "port must be an integer between 1 and 65535" });
    c.eq("a non-array allowlist", (await c.api.put(`/api/connections/${id}/ssh`, { commandAllowlist: "x" })).json, { error: "commandAllowlist must be an array of at most 100 rules" });
    const rule = await c.api.put(`/api/connections/${id}/ssh`, { commandAllowlist: [{ kind: "prefix", pattern: "ls" }] });
    c.eq("an allowlist rule is {kind, pattern}", [rule.status, rule.json.commandAllowlist], [200, [{ kind: "prefix", pattern: "ls" }]]);
    c.status("a regex rule that does not compile", await c.api.put(`/api/connections/${id}/ssh`, { commandAllowlist: [{ kind: "regex", pattern: "(" }] }), 400);
    c.eq("shell syntax on a read-only connection", (await c.api.put(`/api/connections/${id}/ssh`, { shellSyntax: true })).json, { error: "shellSyntax requires a read-write connection (untick readOnly first, or set shellSyntax false)" });
    const rw = await c.api.put(`/api/connections/${id}/ssh`, { readOnly: false, shellSyntax: true });
    c.eq("shell syntax is accepted once read-write", [rw.status, rw.json.readOnly, rw.json.shellSyntax], [200, false, true]);
    c.status("edit of an unknown ssh connection", await c.api.put(`/api/connections/${UNKNOWN}/ssh`, { user: "x" }), 400);
    c.status("a plain connection is not an ssh one", await c.api.put(`/api/connections/${(await c.api.post("/api/connections", { name: c.uniq("plain"), host: "api.example.com", secret: "s", authScheme: "bearer" })).json.id}/ssh`, { user: "x" }), 400);

    const repin = (cid, body) => c.api.post(`/api/connections/${cid}/ssh/repin-host-key`, body);
    c.status("re-pin of an unknown connection", await repin(UNKNOWN, { fingerprint: fp, previousFingerprint: fp }), 404);
    c.eq("re-pin needs both fingerprints", (await repin(id, {})).json, { error: "fingerprint and previousFingerprint must be strings" });
    c.eq("re-pin refuses when the pin moved since it was read", (await repin(id, { fingerprint: fp, previousFingerprint: fingerprintOf("stale") })).json, { error: "the pinned host key changed since this mismatch was read — re-check the connection and try again" });
    c.status("re-pin with a malformed new fingerprint", await repin(id, { fingerprint: "bad", previousFingerprint: fingerprintOf("second") }), 400);
    const closed = (await c.api.post("/api/connections/ssh", { name: c.uniq("closed"), host: "127.0.0.1", port: 1, user: "u", privateKey: key, hostKeyFingerprint: fp })).json;
    const unreachable = await repin(closed.id, { fingerprint: fp, previousFingerprint: fp });
    c.status("re-pin when the host cannot be reached", unreachable, 502);
    c.eq("and says nothing was confirmed", unreachable.json, { error: "could not read the host's key to confirm the re-pin" });

    c.eq("fingerprint lookup rejects a non-string host", (await c.api.post("/api/connections/ssh/fingerprint", { host: 5 })).json, { error: "host must be a non-empty string of at most 300 characters" });
    c.eq("and a bad port", (await c.api.post("/api/connections/ssh/fingerprint", { host: "127.0.0.1", port: 99999 })).json, { error: "port must be an integer between 1 and 65535" });
    c.eq("and an unreachable host is a 502", (await c.api.post("/api/connections/ssh/fingerprint", { host: "127.0.0.1", port: 1 })).json, { error: "failed to retrieve the host key" });
  }),
];
