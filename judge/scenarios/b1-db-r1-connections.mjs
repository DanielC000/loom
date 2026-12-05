// B1 DB round 1: the connections table opened in place after older releases (TS tests connections-api-key-header-migration, connections-oauth-migration, connections-plain-http-migration,
// connections-project-scope-migration, connections-ssh-migration). Pre-migration shape = the daemon's own schema minus the migrated columns (lib/legacy-db.mjs).
import { columnsOf, dropColumns, downgradeAndBoot, openRead } from "../lib/legacy-db.mjs";
import { own as S } from "../lib/runner.mjs";

const MIGRATED = ["provider", "client_id", "auth_url", "token_url", "scopes", "token_expires_at", "oauth_needs_reauth", "project_id", "ssh_port", "ssh_user", "ssh_host_key_fingerprint", "ssh_read_only", "ssh_shell_syntax", "ssh_command_allowlist", "ssh_risky_patterns", "allow_plain_http", "api_key_header"];
const blobs = (home) => { const db = openRead(home); try { return Object.fromEntries(db.prepare("SELECT id, secret_blob, host, name, provider, client_id, auth_url, token_url, scopes, token_expires_at, project_id, ssh_port, ssh_user, ssh_host_key_fingerprint, api_key_header, allow_plain_http, ssh_read_only, ssh_shell_syntax, ssh_command_allowlist, ssh_risky_patterns, oauth_needs_reauth FROM connections").all().map((r) => [r.id, r])); } finally { db.close(); } };
const listed = async (c, id) => (await c.api.get("/api/connections")).json.find((x) => x.id === id);

export default [
  S("db-legacy-connections-columns-migrate-in-place", "a connections table without its oauth, project scope, ssh, plain-http and api-key-header columns opens in place: the old row keeps its name, host and sealed secret bytes, reads as a global non-oauth non-ssh row, an http host is flagged and not rewritten, and new scoped, header and plain-http rows work", ["GET /api/connections", "POST /api/connections"], async (c) => {
    const p = await c.project();
    const gh = (await c.api.post("/api/connections", { name: c.uniq("gh"), host: "api.github.com", secret: "legacy-secret-1", authScheme: "bearer" })).json;
    const plex = (await c.api.post("/api/connections", { name: c.uniq("plex"), host: "plex.example.com", secret: "legacy-secret-2", authScheme: "api-key" })).json;
    c.check("(setup) both rows were created", !!gh.id && !!plex.id, JSON.stringify([gh, plex]).slice(0, 300));
    const PLEX_HOST = "http://192.168.178.136:32400";
    const sealed = {};
    await downgradeAndBoot(c, (db) => {
      for (const r of db.prepare("SELECT id, secret_blob FROM connections").all()) sealed[r.id] = r.secret_blob;
      db.prepare("UPDATE connections SET host = ? WHERE id = ?").run(PLEX_HOST, plex.id);
      dropColumns(db, "connections", MIGRATED);
    });
    const after = blobs(c.daemon.loomHome);
    const g = await listed(c, gh.id);
    const x = await listed(c, plex.id);
    c.check("both legacy rows are listed", !!g && !!x, JSON.stringify([!!g, !!x]));
    c.eq("the first row keeps its name, host and scheme, and reads as a global row", [g.name, g.host, g.authScheme, g.projectId], [gh.name, "api.github.com", "bearer", null]);
    c.check("a non-oauth, non-ssh row carries no oauth, ssh or header keys", ["provider", "connected", "needsReauth", "port", "user", "hostKeyFingerprint", "readOnly", "commandAllowlist", "apiKeyHeader", "allowPlainHttp"].every((k) => !(k in g)), Object.keys(g).join(","));
    c.check("(control) the stored secrets are sealed, not plaintext", sealed[gh.id]?.startsWith("v1:") && !sealed[gh.id].includes("legacy-secret-1"), String(sealed[gh.id]).slice(0, 12));
    c.eq("the sealed secret bytes of both rows and the http host text are exactly what was stored", [after[gh.id].secret_blob, after[plex.id].secret_blob, after[plex.id].host], [sealed[gh.id], sealed[plex.id], PLEX_HOST]);
    const nullish = (r) => [r.provider, r.client_id, r.auth_url, r.token_url, r.scopes, r.token_expires_at, r.project_id, r.ssh_port, r.ssh_user, r.ssh_host_key_fingerprint, r.api_key_header, r.allow_plain_http];
    c.eq("every oauth, scope, ssh-address and header column of the two old rows reads null and the plain-http flag reads 0", [nullish(after[gh.id]), nullish(after[plex.id])], [[null, null, null, null, null, null, null, null, null, null, null, 0], [null, null, null, null, null, null, null, null, null, null, null, 0]]);
    c.eq("the old api-key row's metadata carries no header name and no plain-http key", ["apiKeyHeader" in x, "allowPlainHttp" in x], [false, false]);
    c.eq("the raw backfills of the ssh and oauth columns on the old row are read-only on, shell syntax off, empty allow and risky lists, no reauth", [after[gh.id].ssh_read_only, after[gh.id].ssh_shell_syntax, after[gh.id].ssh_command_allowlist, after[gh.id].ssh_risky_patterns, after[gh.id].oauth_needs_reauth], [1, 0, "[]", "[]", 0]);
    c.eq("an http host on an https-only row is flagged for the owner and not rewritten", [x.invalidHost, x.host], [true, PLEX_HOST]);

    const scoped = (await c.api.post("/api/connections", { name: c.uniq("scoped"), host: "api.example.com", secret: "s3", authScheme: "bearer", projectId: p.id })).json;
    c.eq("a project-scoped connection created afterwards round-trips its scope and leaves the legacy row global", [(await listed(c, scoped.id)).projectId, (await listed(c, gh.id)).projectId], [p.id, null]);
    const hdr = (await c.api.post("/api/connections", { name: c.uniq("hdr"), host: "api.example.com", secret: "s4", authScheme: "api-key", apiKeyHeader: "X-Plex-Token" })).json;
    c.eq("a header name set afterwards is kept", (await listed(c, hdr.id)).apiKeyHeader, "X-Plex-Token");
    const plain = (await c.api.post("/api/connections", { name: c.uniq("plain"), host: "nas.lan:8080", secret: "s5", authScheme: "bearer", allowPlainHttp: true })).json;
    c.eq("a plain-http opt-in set afterwards is kept", (await listed(c, plain.id)).allowPlainHttp, true);

    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE connections SET api_key_header = 'X-Plex-Token' WHERE id = ?").run(plex.id); });
    c.eq("a header stored on the legacy api-key row itself survives the next boot", (await listed(c, plex.id)).apiKeyHeader, "X-Plex-Token");
    const cols = (() => { const db = openRead(c.daemon.loomHome); try { return columnsOf(db, "connections"); } finally { db.close(); } })();
    c.eq("a further boot leaves each migrated column present exactly once", MIGRATED.map((n) => cols.filter((y) => y === n).length), MIGRATED.map(() => 1));
    c.eq("and an explicit header and opt-in survive it", [(await listed(c, hdr.id)).apiKeyHeader, (await listed(c, plain.id)).allowPlainHttp], ["X-Plex-Token", true]);

    await downgradeAndBoot(c, (db) => { db.prepare("UPDATE connections SET allow_plain_http = 2 WHERE id = ?").run(plain.id); });
    c.eq("a stored opt-in that is not exactly 1 fails closed to https-only", (await listed(c, plain.id)).allowPlainHttp, undefined);
  }),
];
