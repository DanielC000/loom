import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 20eee6b2 (phase 2a) — the `mail` Connection scheme end to end through the REAL Db and REAL REST routes
// (app.inject): human-only registration/edit, fail-closed validation with FIXED error text, the password is
// write-only and encrypted at rest, and a mail connection can never be reached through any other seam
// (authenticated_request's secret resolver, the usable-connections list, capability env injection, codex
// provider binding). Hermetic: temp LOOM_HOME, no network, no daemon.
// Run: 1) build, 2) node test/mail-connections.mjs
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = mkdtempManaged("loom-mail-conn-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const store = await import("../dist/connections/store.js");
const { capabilityGrantBindingError } = await import("../dist/profiles/validate.js");
const { codexProviderBindingError } = await import("../dist/profiles/codex-provider.js");

const dbFile = path.join(tmpHome, "t.db");
const db = new Db(dbFile);
const stub = {};
const app = await buildServer({ db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub });

const SECRET = "S3cret-Marker-Pw-7f3a91";
const GOOD = {
  name: "Work mail", host: "smtp.fixture.example", password: SECRET, smtpPort: 465, smtpSecurity: "tls",
  imapHost: "imap.fixture.example", imapPort: 993, user: "me@fixture.example", fromAddress: "me@fixture.example", fromName: "Me",
};
const post = (b) => app.inject({ method: "POST", url: "/api/connections/mail", payload: b });
const put = (id, b) => app.inject({ method: "PUT", url: `/api/connections/${id}/mail`, payload: b });
const events = () => db.listEventsSince(0, 5000).filter((e) => e.kind === "connection_updated");

// (1) create: 201, masked metadata, no secret anywhere in any response.
const created = await post(GOOD);
const meta = created.json();
check("(1) POST /api/connections/mail creates a connection (201)", created.statusCode === 201 && meta.authScheme === "mail");
check("(1) metadata carries the non-secret mail config", meta.mail?.smtpPort === 465 && meta.mail.smtpSecurity === "tls" && meta.mail.fromAddress === "me@fixture.example" && meta.mail.imapHost === "imap.fixture.example" && meta.mail.saveSentCopy === true && meta.mail.credential?.kind === "password");
check("(1) the create response contains no password and no secret blob", !created.body.includes(SECRET) && !("secretBlob" in meta) && !("password" in meta));
const list = await app.inject({ method: "GET", url: "/api/connections" });
check("(1) GET /api/connections lists it, still without any secret", list.statusCode === 200 && list.json().some((c) => c.id === meta.id) && !list.body.includes(SECRET));

// (2) encrypted at rest: the password never appears in the db file or its WAL; a control proves the scan can see plaintext columns.
db.db.pragma("wal_checkpoint(FULL)");
const bytes = [dbFile, `${dbFile}-wal`].filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f)).reduce((a, b) => Buffer.concat([a, b]), Buffer.alloc(0));
check("(2) the password is NOT present in the database bytes (envelope-encrypted)", !bytes.includes(Buffer.from(SECRET)));
check("(2) (negative control) the same scan DOES find a plaintext column value (the host)", bytes.includes(Buffer.from("smtp.fixture.example")));
check("(2) the stored secret blob decrypts to the password only through the mail seam", store.getMailPasswordForUse(db, meta.id) === SECRET);

// (3) validation: every bad input is a 400 with FIXED text that never echoes the submitted value.
const MARK = "ZZMARKERZZ";
const bad = [
  ["missing password", { ...GOOD, password: undefined }],
  ["empty password", { ...GOOD, password: "   " }],
  ["a password with a CR/LF", { ...GOOD, password: `a\r\nb${MARK}` }],
  ["a host with a scheme", { ...GOOD, host: `smtps://${MARK}.example` }],
  ["a host with a port", { ...GOOD, host: `${MARK}.example:465` }],
  ["smtpPort 0", { ...GOOD, smtpPort: 0 }],
  ["smtpPort as a string", { ...GOOD, smtpPort: "465" }],
  ["smtpSecurity 'none'", { ...GOOD, smtpSecurity: `none${MARK}` }],
  ["smtpSecurity missing", { ...GOOD, smtpSecurity: undefined }],
  ["imapPort 70000", { ...GOOD, imapPort: 70000 }],
  ["imapHost with a path", { ...GOOD, imapHost: `${MARK}.example/x` }],
  ["a user with a control character", { ...GOOD, user: `u\r\n${MARK}` }],
  ["fromAddress with a display name", { ...GOOD, fromAddress: `Me <me@fixture.example>${MARK}` }],
  ["fromAddress that is a list", { ...GOOD, fromAddress: `a@fixture.example,b@fixture.example${MARK}` }],
  ["fromAddress with CRLF", { ...GOOD, fromAddress: `me@fixture.example\r\nBcc: ${MARK}@x.example` }],
  ["fromAddress without a domain dot", { ...GOOD, fromAddress: `me@localhost${MARK}` }],
  ["fromName with a CRLF", { ...GOOD, fromName: `x\r\nBcc: ${MARK}` }],
  ["credential.kind oauth (not supported yet)", { ...GOOD, credential: { kind: `oauth${MARK}` } }],
  ["saveSentCopy not a boolean", { ...GOOD, saveSentCopy: `yes${MARK}` }],
  ["unknown project", { ...GOOD, projectId: `nope-${MARK}` }],
];
for (const [label, b] of bad) {
  const r = await post({ ...b, name: `bad-${label}` });
  check(`(3) ${label}: 400, fixed text, no echo`, r.statusCode === 400 && typeof r.json().error === "string" && !r.body.includes(MARK));
}
check("(3) none of the rejected inputs created a row", store.listConnections(db).filter((c) => c.authScheme === "mail").length === 1);
const dup = await post(GOOD);
check("(3) a duplicate name is 409", dup.statusCode === 409);
const noPlain = await post({ ...GOOD, name: "plain?", smtpSecurity: "plain" });
check("(3) there is NO plaintext transport value (smtpSecurity 'plain' refused)", noPlain.statusCode === 400);

// (4) edit: partial config edit re-validates the merged whole; password write-only; audit carries names only.
const before = events().length;
const e1 = await put(meta.id, { fromAddress: "alias@fixture.example", smtpPort: 587, smtpSecurity: "starttls" });
check("(4) a partial edit is applied and keeps untouched fields", e1.statusCode === 200 && e1.json().mail.fromAddress === "alias@fixture.example" && e1.json().mail.smtpPort === 587 && e1.json().mail.imapHost === "imap.fixture.example" && e1.json().mail.user === "me@fixture.example");
const ev1 = events().slice(before);
check("(4) the audit event lists changed field NAMES only, secretRotated false", ev1.length === 1 && ev1[0].detail.fields.includes("fromAddress") && ev1[0].detail.fields.includes("smtpPort") && ev1[0].detail.secretRotated === false && !JSON.stringify(ev1[0]).includes("alias@fixture.example"));
const e2 = await put(meta.id, { password: "Rotated-Pw-2" });
check("(4) a password rotation succeeds, is never echoed, and is audited as secretRotated", e2.statusCode === 200 && !e2.body.includes("Rotated-Pw-2") && events().at(-1).detail.secretRotated === true && !JSON.stringify(events().at(-1)).includes("Rotated-Pw-2"));
check("(4) the rotated password is what the mail seam now returns", store.getMailPasswordForUse(db, meta.id) === "Rotated-Pw-2");
const e3 = await put(meta.id, { password: "   ", fromName: "Renamed" });
check("(4) a blank password means UNCHANGED", e3.statusCode === 200 && store.getMailPasswordForUse(db, meta.id) === "Rotated-Pw-2" && e3.json().mail.fromName === "Renamed");
const e4 = await put(meta.id, { smtpSecurity: "plain" });
check("(4) an edit that would produce an invalid config is refused (400) and changes nothing", e4.statusCode === 400 && (await app.inject({ method: "GET", url: "/api/connections" })).json().find((c) => c.id === meta.id).mail.smtpSecurity === "starttls");
const e5 = await put(meta.id, { projectId: "other" });
check("(4) projectId is immutable on a mail connection (400)", e5.statusCode === 400 && /projectId cannot be changed/.test(e5.json().error));
const e6 = await put(meta.id, { secretBlob: "x" });
check("(4) an unknown/forbidden field is refused (400)", e6.statusCode === 400);
const e7 = await put("no-such-id", { fromName: "x" });
check("(4) editing a nonexistent id is 404", e7.statusCode === 404);
const sshLike = store.createConnection(db, { name: "api one", host: "api.example.com", authScheme: "api-key", secret: "k-123" });
const e8 = await put(sshLike.id, { fromName: "x" });
check("(4) the mail edit route refuses a non-mail connection (404)", e8.statusCode === 404);
const generic = await app.inject({ method: "PATCH", url: `/api/connections/${meta.id}`, payload: { name: "renamed-via-generic" } });
check("(4) the generic PATCH refuses a mail connection and points at the mail route", generic.statusCode === 400 && /PUT \/api\/connections\/:id\/mail/.test(generic.json().error));
const rename = await put(meta.id, { name: "Work mail 2", host: "smtp2.fixture.example" });
check("(4) name and SMTP host are editable through the mail route", rename.statusCode === 200 && rename.json().name === "Work mail 2" && rename.json().host === "smtp2.fixture.example");

// (5) a mail connection is unreachable through every OTHER credential seam (fail closed).
check("(5) getSecretForUse (the authenticated_request seam) returns nothing for a mail row", store.getSecretForUse(db, meta.id) === undefined);
check("(5) resolveScopedConnectionSecret (capability env injection) returns nothing for a mail row", store.resolveScopedConnectionSecret(db, meta.id, null) === undefined);
check("(5) resolveUsableConnections does not advertise a mail connection to authenticated_request", store.resolveUsableConnections(db, [meta.id, sshLike.id], null).map((c) => c.id).join() === sshLike.id);
check("(5) (negative control) the same list DOES include the api-key connection", store.resolveUsableConnections(db, [sshLike.id], null).length === 1);
check("(5) getMailPasswordForUse refuses a non-mail row", store.getMailPasswordForUse(db, sshLike.id) === undefined && store.getMailPasswordForUse(db, "nope") === undefined);
const capErr = capabilityGrantBindingError([{ slug: "x", connectionId: meta.id }], { getCapabilityDefBySlug: () => ({ requiresConnection: true }), getConnection: (id) => db.getConnection(id) });
check("(5) a capability cannot be bound to a mail connection (static injection refused)", typeof capErr === "string" && /can't be statically injected/.test(capErr));
check("(5) a codex provider cannot be bound to a mail connection", typeof codexProviderBindingError({ baseUrl: "https://smtp2.fixture.example/v1", connectionId: meta.id }, { getConnection: (id) => db.getConnection(id) }) === "string");

// (6) project scope: a scoped mail connection records its project; usability is the shared fail-closed rule.
const project = { id: "proj-mail-1" };
db.insertProject({ id: project.id, name: "P", repoPath: tmpHome, vaultPath: tmpHome, config: {}, createdAt: new Date().toISOString(), archivedAt: null });
const scoped = await post({ ...GOOD, name: "Scoped mail", projectId: project.id });
check("(6) a mail connection can be scoped to an existing project", scoped.statusCode === 201 && scoped.json().projectId === project.id);
check("(6) usability follows isConnectionUsableByProject (own project yes, other no, global-only caller no)", store.isConnectionUsableByProject(project.id, project.id) && !store.isConnectionUsableByProject(project.id, "other") && !store.isConnectionUsableByProject(project.id, null));

// (7) a tampered stored config fails CLOSED: the row stays listed (so it can be fixed/deleted) but carries no mail block.
{
  const raw = new Database(dbFile);
  raw.prepare("UPDATE connections SET mail_config = ? WHERE id = ?").run(JSON.stringify({ smtpPort: 25, smtpSecurity: "none", user: "x", fromAddress: "a@b.example" }), scoped.json().id);
  raw.close();
  const tampered = store.getConnectionMetadata(db, scoped.json().id);
  check("(7) a stored config that no longer validates yields a row with NO mail block", tampered && tampered.authScheme === "mail" && tampered.mail === undefined);
  const raw2 = new Database(dbFile);
  raw2.prepare("UPDATE connections SET mail_config = NULL WHERE id = ?").run(scoped.json().id);
  raw2.close();
  check("(7) a NULL config is the same: listed, no mail block", store.getConnectionMetadata(db, scoped.json().id)?.mail === undefined);
  const fix = await put(scoped.json().id, { smtpPort: 465, smtpSecurity: "tls", user: "me@fixture.example", fromAddress: "me@fixture.example" });
  check("(7) the owner can repair it through the mail edit route", fix.statusCode === 200 && fix.json().mail?.smtpSecurity === "tls");
}

// (8) delete is the shared idempotent delete.
{
  const del = await app.inject({ method: "DELETE", url: `/api/connections/${meta.id}` });
  check("(8) DELETE removes the mail connection", del.statusCode === 200 && store.getConnectionMetadata(db, meta.id) === undefined && store.getMailPasswordForUse(db, meta.id) === undefined);
}

// (9) F6 (product ruling): the IMAP host FOLLOWS the SMTP host unless a human set imapHost explicitly. An unset
// imapHost is stored as ABSENT (never the defaulted copy) and resolved at use time, so editing the SMTP host
// moves the IMAP leg with it, while an explicit imapHost stays put.
{
  const { resolveImapHost } = await import("../dist/connections/mailConfig.js");
  const { imapHost: _drop, ...NO_IMAP } = GOOD;
  const follow = await post({ ...NO_IMAP, name: "Follows smtp" });
  const fm = follow.json();
  check("(9) a connection created without imapHost stores it as ABSENT", follow.statusCode === 201 && !("imapHost" in fm.mail));
  check("(9) ... and the stored column has no imapHost key either (not a defaulted copy)", !("imapHost" in JSON.parse(db.getConnection(fm.id).mailConfig)));
  check("(9) the use-time resolution is the SMTP host", resolveImapHost(fm.host, fm.mail) === "smtp.fixture.example");
  const moved = await put(fm.id, { host: "smtp.moved.example" });
  check("(9) editing the SMTP host moves the IMAP host with it (still absent in storage)", moved.statusCode === 200 && !("imapHost" in moved.json().mail) && resolveImapHost(moved.json().host, moved.json().mail) === "smtp.moved.example");
  const pinned = await put(fm.id, { imapHost: "imap.explicit.example" });
  check("(9) a human-set imapHost is stored and resolves to itself", pinned.statusCode === 200 && pinned.json().mail.imapHost === "imap.explicit.example" && resolveImapHost(pinned.json().host, pinned.json().mail) === "imap.explicit.example");
  const movedAgain = await put(fm.id, { host: "smtp.third.example" });
  check("(9) an explicit imapHost does NOT follow a later SMTP host change", resolveImapHost(movedAgain.json().host, movedAgain.json().mail) === "imap.explicit.example");
  const cleared = await put(fm.id, { imapHost: "" });
  check("(9) clearing imapHost (blank) returns it to following the SMTP host", cleared.statusCode === 200 && !("imapHost" in cleared.json().mail) && resolveImapHost(cleared.json().host, cleared.json().mail) === "smtp.third.example");
  const explicitAtCreate = await post({ ...GOOD, name: "Explicit imap" });
  check("(9) an imapHost given at create is kept as given", explicitAtCreate.json().mail.imapHost === "imap.fixture.example");
}

await app.close();
db.close();
await finishAndExit(failures);
