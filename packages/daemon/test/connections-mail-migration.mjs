import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 20eee6b2 — boot-test of the `mail_config` column against a synthesized PRE-MIGRATION `connections` table
// (the six-column P1 shape, plus one row of each older scheme), per the schema-change doctrine: a fresh LOOM_HOME
// is blind to a SCHEMA statement that references a column a migration was supposed to add. Proves: (1) the
// constructor does not throw; (2) the column exists, nullable TEXT, no default; (3) every legacy row reads back
// with a NULL mail config and is otherwise byte-identical, with NO `mail` key in its metadata; (4) NO index in the
// base SCHEMA references the column (a source scan with a control that sees a real index); (5) a second boot is
// idempotent and keeps a stored mail row (config + encrypted secret) intact; (6) the legacy rows still resolve
// through their own seams (the migration changed nothing for them).
// Run: 1) build (turbo builds shared first), 2) node test/connections-mail-migration.mjs
import { mkdtempManaged, finishAndExit } from "./_tmp-fixture.mjs";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = mkdtempManaged("loom-mail-mig-");
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

// The envelope refuses to MINT a key while sealed rows exist (card 6ad95cfe), so create the key first and
// give the legacy rows REAL ciphertext, exactly as a real pre-migration install has.
const { encryptSecret } = await import("../dist/keys/envelope.js");
const noSealedRows = { hasSealedSecretRows: () => false };
const LEGACY_API_BLOB = encryptSecret("legacy-api-secret", noSealedRows);
const LEGACY_BEARER_BLOB = encryptSecret("legacy-bearer-secret", noSealedRows);

const dbFile = path.join(tmpHome, "pre.db");
{
  const raw = new Database(dbFile);
  raw.exec(`CREATE TABLE connections (id TEXT PRIMARY KEY, name TEXT NOT NULL, host TEXT NOT NULL, auth_scheme TEXT NOT NULL, secret_blob TEXT NOT NULL, created_at TEXT NOT NULL);`);
  const ins = raw.prepare("INSERT INTO connections (id, name, host, auth_scheme, secret_blob, created_at) VALUES (?, ?, ?, ?, ?, ?)");
  ins.run("legacy-api", "Plex", "192.168.1.136:32400", "api-key", LEGACY_API_BLOB, "2026-01-01T00:00:00.000Z");
  ins.run("legacy-bearer", "GitHub", "api.github.com", "bearer", LEGACY_BEARER_BLOB, "2026-01-02T00:00:00.000Z");
  check("(setup) the synthesized table has no mail_config column", !raw.prepare("PRAGMA table_info(connections)").all().some((c) => c.name === "mail_config"));
  raw.close();
}

const { Db } = await import("../dist/db.js");
const store = await import("../dist/connections/store.js");
let db = null; let err = null;
try { db = new Db(dbFile); } catch (e) { err = e; }
check("(1) constructing Db against the pre-migration table does not throw", err === null);
if (err) console.log(`    threw: ${err?.stack || err}`);

if (db) {
  const peek = new Database(dbFile, { readonly: true });
  const col = peek.prepare("PRAGMA table_info(connections)").all().find((c) => c.name === "mail_config");
  peek.close();
  check("(2) the column was added as nullable TEXT with no default", !!col && col.type === "TEXT" && col.notnull === 0 && col.dflt_value === null);

  for (const [id, name, host, scheme, blob] of [
    ["legacy-api", "Plex", "192.168.1.136:32400", "api-key", LEGACY_API_BLOB],
    ["legacy-bearer", "GitHub", "api.github.com", "bearer", LEGACY_BEARER_BLOB],
  ]) {
    const row = db.getConnection(id);
    check(`(3) legacy ${scheme} row: NULL mail config, otherwise untouched`, row.mailConfig === null && row.name === name && row.host === host && row.authScheme === scheme && row.secretBlob === blob);
    check(`(3) legacy ${scheme} row: metadata has no mail key`, !("mail" in store.getConnectionMetadata(db, id)));
  }

  const src = fs.readFileSync(new URL("../src/db.ts", import.meta.url), "utf8");
  const indexesOnIt = src.split("\n").filter((l) => /CREATE\s+(UNIQUE\s+)?INDEX/i.test(l) && /mail_config/.test(l));
  check("(4) no CREATE INDEX statement references mail_config", indexesOnIt.length === 0);
  check("(4) (negative control) the same scan DOES find real index lines in the schema source", src.split("\n").filter((l) => /CREATE\s+(UNIQUE\s+)?INDEX/i.test(l)).length > 10);
  check("(4) (negative control) the migration map DOES carry the column (the scan target exists)", /mail_config: "TEXT"/.test(src));

  // (5) a mail row written AFTER the migration survives a reboot with config + encrypted secret intact.
  const created = store.createMailConnection(db, {
    name: "Mail", host: "smtp.fixture.example", password: "pw-for-migration-test", smtpPort: 587, smtpSecurity: "starttls",
    user: "u@fixture.example", fromAddress: "u@fixture.example",
  });
  db.close();
  db = new Db(dbFile);
  const again = store.getConnectionMetadata(db, created.id);
  check("(5) a second boot is idempotent and keeps the mail row's config", again?.authScheme === "mail" && again.mail?.smtpPort === 587 && again.mail?.smtpSecurity === "starttls" && !("imapHost" in again.mail) && again.mail?.imapPort === 993);
  check("(5) ... and its encrypted password still decrypts", store.getMailPasswordForUse(db, created.id) === "pw-for-migration-test");
  check("(6) the legacy rows are unchanged after the second boot", db.getConnection("legacy-api").secretBlob === LEGACY_API_BLOB && db.getConnection("legacy-bearer").mailConfig === null);
  db.close();
}

await finishAndExit(failures);
