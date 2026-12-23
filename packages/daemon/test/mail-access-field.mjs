import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// loom-mail (card dd0f334b) — the `mailAccess` FIELD: Profile validation (shape, human-only, codex refusal), the
// profiles/sessions `mail_access` columns (round trip, NULL=none, malformed ⇒ fail closed, re-pin), the
// resolveProfile backstop, and the schema-upgrade guard against a SYNTHETIC pre-card DB (same discipline as
// codex-provider-migration.mjs: a migrate*()-added column must be tested against an OLD-shaped table, never only a
// fresh DB). Never opens or copies the real ~/.loom DB.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond, extra) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}${!cond && extra !== undefined ? `  :: ${JSON.stringify(extra).slice(0, 300)}` : ""}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-maf-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db, serializeMailAccess, parseMailAccessColumn } = await import("../dist/db.js");
const v = await import("../dist/profiles/validate.js");
const { codexIncompatibilities } = await import("../dist/profiles/codex-compat.js");
const shared = await import("@loom/shared");

const now = new Date().toISOString();
const A = { account: "imap:alice@imap.example.test", path: "INBOX" };
const B = { account: "imap:alice@imap.example.test", path: "INBOX/Receipts" };
const MAIL = { folders: [A, B] };

// ===================== validation =====================
const ok1 = v.validateProfile({ name: "mailer", role: "worker", mailAccess: MAIL });
check("a well-formed allowlist validates and is carried through", ok1.ok && JSON.stringify(ok1.value.mailAccess) === JSON.stringify(MAIL), ok1);
check("an EMPTY folder list normalizes to null (no access has ONE representation)", v.validateProfile({ name: "m", mailAccess: { folders: [] } }).value?.mailAccess === null);
check("null clears (reaches updateProfile as null, not undefined)", v.validateProfile({ name: "m", mailAccess: null }).value?.mailAccess === null);
check("absent normalizes to null", v.validateProfile({ name: "m" }).value?.mailAccess === null);
for (const bad of ["../Secret", "INBOX/../Secret", "a\\b", "/abs", "INBOX/", "", "a/./b", "x:y", "C:/Windows"]) {
  const r = v.validateProfile({ name: "m", mailAccess: { folders: [{ account: "imap:a@b", path: bad }] } });
  check(`a traversal-shaped folder path ${JSON.stringify(bad)} is rejected at save`, r.ok === false, r);
}
check("a duplicate folder is rejected", v.validateProfile({ name: "m", mailAccess: { folders: [A, A] } }).ok === false);
check("an unknown key inside a folder entry is rejected (strict)", v.validateProfile({ name: "m", mailAccess: { folders: [{ ...A, extra: 1 }] } }).ok === false);
const codex = v.validateProfile({ name: "m", role: "worker", harness: "codex", mailAccess: MAIL });
check("mailAccess on a harness:codex profile is REFUSED at save (v1: claude only)", codex.ok === false && /codex/.test(codex.error), codex);
check("a codex profile WITHOUT mail still validates (the refusal is specific)", v.validateProfile({ name: "m", role: "worker", harness: "codex" }).ok === true);
check("codexIncompatibilities names mailAccess (so a default-derived codex harness skips to claude)", codexIncompatibilities({ mailAccess: MAIL }).some((i) => i.id === "mailAccess") && !codexIncompatibilities({ mailAccess: null }).some((i) => i.id === "mailAccess"));

// ===================== human-only =====================
check("mailAccess is a member of AGENT_FORBIDDEN_PROFILE_KEYS", shared.AGENT_FORBIDDEN_PROFILE_KEYS.includes("mailAccess"));
const agentErr = v.agentProfileKeyError({ name: "m", mailAccess: MAIL });
check("an agent MCP profile write naming mailAccess is REJECTED", typeof agentErr === "string" && /mailAccess/.test(agentErr), agentErr);
check("agentProfileKeyError stays clean without it", v.agentProfileKeyError({ name: "m" }) === null);
const assignErr = v.agentAssignableProfileError({ role: "worker", vaultWrite: false, documentConversion: false, harness: undefined, allowDelta: [], mailAccess: MAIL });
check("an agent may not BIND a profile that carries mailAccess", typeof assignErr === "string" && /mailAccess/.test(assignErr), assignErr);
check("…but a profile without it binds normally", v.agentAssignableProfileError({ role: "worker", vaultWrite: false, documentConversion: false, harness: undefined, allowDelta: [], mailAccess: null }) === null);
const carry = v.roleChangeCapabilityCarryoverError("worker", "manager", { mailAccess: MAIL, allowDelta: [] });
check("an agent role-change on a profile carrying mailAccess is refused (carry-over)", typeof carry === "string" && /mailAccess/.test(carry), carry);
check("addedProfileGrants: ADDING a folder is a new grant; removing / re-saving is not", shared.addedProfileGrants({ mailAccess: { folders: [A] } }, { mailAccess: { folders: [A, B] } }).includes("mailAccess")
  && !shared.addedProfileGrants({ mailAccess: { folders: [A, B] } }, { mailAccess: { folders: [A] } }).includes("mailAccess")
  && !shared.addedProfileGrants({ mailAccess: { folders: [A] } }, { mailAccess: { folders: [A] } }).includes("mailAccess")
  && shared.addedProfileGrants({ mailAccess: null }, { mailAccess: { folders: [A] } }).includes("mailAccess"));

// ===================== resolveProfile backstop =====================
const agentLike = { startupPrompt: null };
check("resolveProfile: no profile ⇒ mailAccess null", shared.resolveProfile(agentLike, null).mailAccess === null);
check("resolveProfile: a profile's allowlist is carried", JSON.stringify(shared.resolveProfile(agentLike, { id: "p", name: "p", description: "", allowDelta: [], skills: null, mailAccess: MAIL }).mailAccess) === JSON.stringify(MAIL));
check("resolveProfile: an empty list resolves to null", shared.resolveProfile(agentLike, { id: "p", name: "p", description: "", allowDelta: [], skills: null, mailAccess: { folders: [] } }).mailAccess === null);

// ===================== column (de)serialization — fail closed =====================
check("serialize: absent/empty ⇒ NULL", serializeMailAccess(undefined) === null && serializeMailAccess(null) === null && serializeMailAccess({ folders: [] }) === null);
check("serialize→parse round trip", JSON.stringify(parseMailAccessColumn(serializeMailAccess(MAIL))) === JSON.stringify(MAIL));
for (const raw of ["not json", "{}", '{"folders":"x"}', '{"folders":[{"account":1}]}', '{"folders":[]}', "", null, 5]) {
  check(`parse FAILS CLOSED (no access) on ${JSON.stringify(raw)}`, parseMailAccessColumn(raw) === undefined);
}
check("parse drops structurally-invalid entries but keeps the valid ones", JSON.stringify(parseMailAccessColumn('{"folders":[{"account":"a","path":"b"},{"x":1}]}')) === JSON.stringify({ folders: [{ account: "a", path: "b" }] }));

// ===================== migration against a SYNTHETIC pre-card DB =====================
const refFile = path.join(tmpHome, "ref.db");
let projectsSql, agentsSql, profilesReal, sessionsReal;
{
  const refDb = new Db(refFile); refDb.close();
  const refRaw = new Database(refFile, { readonly: true });
  const sqlOf = (t) => refRaw.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(t).sql;
  projectsSql = sqlOf("projects"); agentsSql = sqlOf("agents"); profilesReal = sqlOf("profiles"); sessionsReal = sqlOf("sessions");
  refRaw.close();
  for (const ext of ["", "-wal", "-shm"]) { try { fs.rmSync(refFile + ext, { force: true }); } catch { /* ignore */ } }
}
const strip = (sql) => sql.replace(/[^\n]*mail_access[^\n]*\n/g, "").replace(/,((?:[ \t]*\r?\n)*(?:[ \t]*--[^\n]*\n)*[ \t]*\r?\n?[ \t]*)(?=[,)])/g, "$1");
const profilesLegacy = strip(profilesReal);
const sessionsLegacy = strip(sessionsReal);
check("(setup) the real schema HAS mail_access on both tables", profilesReal.includes("mail_access") && sessionsReal.includes("mail_access"));
check("(setup) the stripped SQL no longer mentions it", !profilesLegacy.includes("mail_access") && !sessionsLegacy.includes("mail_access"));
check("(setup) NEGATIVE CONTROL: stripping a bogus name removes nothing", profilesReal.replace(/[^\n]*zz_no_such_col[^\n]*\n/g, "") === profilesReal);

const dbFile = path.join(tmpHome, "maf.db");
const legacySessionId = "legacy-maf-session";
const legacyProfileId = "legacy-maf-profile";
{
  const raw = new Database(dbFile);
  raw.pragma("foreign_keys = OFF");
  raw.exec(`${projectsSql};\n${agentsSql};\n${profilesLegacy};\n${sessionsLegacy}`);
  const has = (t, c) => raw.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c);
  check("(precondition) the legacy DB has NEITHER mail_access column", !has("profiles", "mail_access") && !has("sessions", "mail_access"));
  const fillRequired = (tableName, id, extra = {}) => {
    const reqCols = raw.prepare(`PRAGMA table_info(${tableName})`).all().filter((c) => c.notnull === 1 && c.dflt_value === null && c.name !== "id").map((c) => c.name);
    const vals = reqCols.map((c) => (c in extra ? extra[c] : /_at$/.test(c) ? now : `maf-${c}`));
    raw.prepare(`INSERT INTO ${tableName} (id, ${reqCols.join(",")}) VALUES (?, ${reqCols.map(() => "?").join(",")})`).run(id, ...vals);
  };
  fillRequired("projects", "maf");
  fillRequired("agents", "maf");
  fillRequired("profiles", legacyProfileId, { role: "worker" });
  fillRequired("sessions", legacySessionId, { project_id: "maf", agent_id: "maf", cwd: "/host/maf", role: "worker" });
  raw.close();
}
{
  let db; let threw = null;
  try { db = new Db(dbFile); } catch (e) { threw = e; }
  check("(1) opening a pre-migration DB does NOT throw", threw === null, threw?.message);
  const raw = new Database(dbFile, { readonly: true });
  const has = (t, c) => raw.prepare(`PRAGMA table_info(${t})`).all().some((x) => x.name === c);
  check("(2) profiles.mail_access and sessions.mail_access exist post-migration", has("profiles", "mail_access") && has("sessions", "mail_access"));
  raw.close();
  check("(2) the legacy profile + session read back with NO mailAccess", !db.getProfile(legacyProfileId)?.mailAccess && !db.getSession(legacySessionId)?.mailAccess);

  // round trips on the migrated DB
  db.insertProfile({ id: "fresh-maf", name: "fresh", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess: MAIL });
  check("(3) a fresh profile's mailAccess round-trips", JSON.stringify(db.getProfile("fresh-maf")?.mailAccess) === JSON.stringify(MAIL));
  db.updateProfile("fresh-maf", { mailAccess: { folders: [A] } });
  check("(3) updateProfile sets a new allowlist", JSON.stringify(db.getProfile("fresh-maf")?.mailAccess) === JSON.stringify({ folders: [A] }));
  db.updateProfile("fresh-maf", { name: "renamed" });
  check("(3) an unrelated patch leaves the allowlist untouched (undefined = leave)", JSON.stringify(db.getProfile("fresh-maf")?.mailAccess) === JSON.stringify({ folders: [A] }));
  db.updateProfile("fresh-maf", { mailAccess: null });
  check("(3) updateProfile(null) CLEARS it", !db.getProfile("fresh-maf")?.mailAccess);
  // Card 86102d1e: insertSession now clamps a row's pin to its agent's profile, so the agent is bound to a profile
  // carrying the grant before the round-trip below (the legacy agent has none, which would now clear the pin).
  db.insertProfile({ id: "maf-grant", name: "maf-grant", role: "worker", description: "", allowDelta: [], skills: null, model: null, icon: null, mailAccess: MAIL });
  db.updateAgent("maf", { profileId: "maf-grant" });
  db.insertSession({ id: "fresh-maf-s", projectId: "maf", agentId: "maf", engineSessionId: null, title: null, cwd: "/host/maf2", processState: "starting", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "worker", mailAccess: MAIL });
  check("(3) a fresh session's pinned mailAccess round-trips", JSON.stringify(db.getSession("fresh-maf-s")?.mailAccess) === JSON.stringify(MAIL));
  db.setSessionCapabilitySurface("fresh-maf-s", { mailAccess: { folders: [B] } });
  check("(3) the re-pin write replaces the pinned allowlist", JSON.stringify(db.getSession("fresh-maf-s")?.mailAccess) === JSON.stringify({ folders: [B] }));
  db.setSessionCapabilitySurface("fresh-maf-s", { skills: null });
  check("(3) a re-pin that does not name mailAccess leaves it alone", JSON.stringify(db.getSession("fresh-maf-s")?.mailAccess) === JSON.stringify({ folders: [B] }));
  db.setSessionCapabilitySurface("fresh-maf-s", { mailAccess: null });
  check("(3) a re-pin to null REVOKES the allowlist", !db.getSession("fresh-maf-s")?.mailAccess);
  db.close();
  // a hand-corrupted stored value reads as NO access, never as "all"
  const rw = new Database(dbFile);
  rw.prepare("UPDATE sessions SET mail_access = ? WHERE id = ?").run("{corrupt", "fresh-maf-s");
  rw.close();
  const db2 = new Db(dbFile);
  check("(4) a CORRUPT stored allowlist reads back as no access (fail closed)", !db2.getSession("fresh-maf-s")?.mailAccess);
  db2.close();
}
{
  const db3 = new Db(dbFile); db3.close();
  const raw = new Database(dbFile, { readonly: true });
  const count = (t) => raw.prepare(`PRAGMA table_info(${t})`).all().filter((c) => c.name === "mail_access").length;
  check("(5) a further re-open is idempotent; each column exists EXACTLY once", count("profiles") === 1 && count("sessions") === 1);
  raw.close();
}
{
  const dbTsPath = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "..", "src", "db.ts");
  const src = fs.readFileSync(dbTsPath, "utf8");
  const startIdx = src.indexOf("const SCHEMA = `");
  const schemaStart = startIdx + "const SCHEMA = `".length;
  const schemaEnd = src.indexOf("`;", schemaStart);
  const ddl = src.slice(schemaStart, schemaEnd).split(";").filter((s) => /CREATE\s+(UNIQUE\s+)?(INDEX|TRIGGER|VIEW)\b/i.test(s));
  check("(6) negative control: the scan finds real CREATE INDEX/TRIGGER/VIEW statements", startIdx !== -1 && ddl.length > 0);
  check("(6) NO CREATE INDEX/TRIGGER/VIEW statement in SCHEMA references mail_access", ddl.filter((s) => s.includes("mail_access")).length === 0);
}

cleanupPathSync(tmpHome);
console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
