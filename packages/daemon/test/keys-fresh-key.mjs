import "./_guard.mjs"; // prod-guard: arms the Db backstop (sets LOOM_TEST=1; see _guard.mjs)
// Card 6ad95cfe — encrypt refuses to CREATE the secret key while sealed rows exist; the human-only
// "start a fresh key" (Settings → Secret key) keeps every sealed row and derives "re-enter"; the key error
// messages carry no path; the Doctor + OAuth-callback remediation copy says "restore the original key" first.
// HERMETIC + CLAUDE-FREE + NETWORK-FREE: temp LOOM_HOME, buildServer + app.inject, in-memory MCP transports.
//
//   (A) the guard, per sealed table: no key file + ONE sealed row in that table → encrypt throws
//       SECRET_KEY_MISSING (operation "encrypt") and creates no file and no directory;
//   (B) no sealed rows (incl. a tokenless "" companion blob) → encrypt creates the key as before;
//   (C) key-file errors (wrong length, a directory at the path) name no path and keep a `.code`;
//   (D) REST: GET /api/secret-key (missing) — counts, canStartFresh, no path, no ciphertext; the routes that
//       encrypt answer 409 SECRET_KEY_MISSING and write nothing (credential request stays pending);
//   (E) POST /api/secret-key/fresh — 401 without the loopback bearer; 400 on a wrong phrase; success keeps
//       every row and derives reenter; a re-save clears it; a second POST is 409; logs name no path;
//   (F) the questions.secret_blob fold: listed once (as a delivered credential) only when no delivered row
//       was copied from it — never double-counted;
//   (G) unreadable / nothing-sealed refusals; (H) boot companion env bootstrap skips (no throw, no path);
//   (I) Doctor + OAuth callback copy; (J) Tier 0 + no MCP router registers a secret-key tool.
// Run: 1) pnpm build, 2) node test/keys-fresh-key.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { cleanupPathSync } from "./_tmp-fixture.mjs";

let failures = 0;
const check = (label, cond) => { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; };

const tmpHome = path.join(os.tmpdir(), `loom-fresh-key-${Date.now().toString(36)}-${process.pid}`);
fs.mkdirSync(path.join(tmpHome, "logs"), { recursive: true });
process.env.LOOM_HOME = tmpHome;
process.env.LOOM_PORT = String(47218 + (process.pid % 700));
const sandboxHome = path.join(tmpHome, "home");
fs.mkdirSync(sandboxHome, { recursive: true });
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
const repo = path.join(tmpHome, "repo");
fs.mkdirSync(repo, { recursive: true });

const { requireHermeticEnv } = await import("./_guard.mjs");
requireHermeticEnv();

const { Db } = await import("../dist/db.js");
const { buildServer } = await import("../dist/gateway/server.js");
const { routeTier } = await import("../dist/gateway/trust-tier.js");
const { SECRET_KEY_PATH } = await import("../dist/paths.js");
const { encryptSecret, decryptSecret, SecretKeyMissingError, SecretKeyFileError, secretKeyFileState } = await import("../dist/keys/envelope.js");
const { buildQuestionAsk } = await import("../dist/mcp/questionTool.js");
const { resolveAllCompanionConfigs } = await import("../dist/companion/store.js");
const { runDoctor } = await import("../dist/hosts/doctor.js");
const { createOAuthConnection } = await import("../dist/connections/store.js");

const now = new Date().toISOString();
const FAKE_BLOB = "v1:AAAAAAAAAAAAAAAA:AAAAAAAAAAAAAAAAAAAAAA==:QUJD"; // shaped like an envelope; only presence matters to the guard
const PHRASE = "start a fresh key";
const SECRET = "loopback-secret-for-test-6ad95cfe-0123456789";
const H = { host: `127.0.0.1:${process.env.LOOM_PORT}`, origin: `http://127.0.0.1:${process.env.LOOM_PORT}`, "content-type": "application/json" };
const AUTH = { ...H, authorization: `Bearer ${SECRET}` };
// Every spelling of the temp home a leak could use (Windows paths may surface with either separator).
const pathMarkers = [tmpHome, tmpHome.replace(/\\/g, "/"), path.basename(tmpHome), SECRET_KEY_PATH, SECRET_KEY_PATH.replace(/\\/g, "/")];
const hasPath = (text) => pathMarkers.some((m) => text.includes(m));

let dbSeq = 0;
const newDb = () => new Db(path.join(tmpHome, `t${++dbSeq}.db`));
function seedProject(db, id = "p1") {
  db.insertProject({ id, name: `Proj-${id}`, repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null });
  db.insertAgent({ id: `${id}-a`, projectId: id, name: "A", startupPrompt: "x", position: 0, profileId: null });
  db.insertSession({
    id: `${id}-mgr`, projectId: id, agentId: `${id}-a`, engineSessionId: null, title: null, cwd: repo,
    processState: "live", resumability: "resumable", busy: false, createdAt: now, lastActivity: now, lastError: null, role: "manager",
  });
}
function askCredential(db, id, envVar, projectId = "p1") {
  const built = buildQuestionAsk({ type: "credential", title: "t", body: "b", envVar }, { sessionId: `${projectId}-mgr`, projectId, db, role: "manager" });
  if ("error" in built) throw new Error(built.error);
  db.insertQuestion({ ...built.question, id });
}
function answerCredential(db, id, blob) { db.answerCredentialQuestion(id, { secretBlob: blob, answeredAt: new Date().toISOString() }); }
const companionInput = (sessionId, blob) => ({ sessionId, botTokenBlob: blob, channel: "telegram", allowedChatId: "1", chatScope: "dm", heartbeatIntervalMinutes: 0, heartbeatPrompt: null, enabled: true });

const keyDir = path.join(tmpHome, "keys");
let keySeq = 0;
const freshKeyPath = () => path.join(keyDir, `k${++keySeq}`, "secret.key");
const captureLogs = () => {
  const lines = []; const o = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a) => { lines.push(a.join(" ")); }; console.error = (...a) => { lines.push(a.join(" ")); }; console.warn = (...a) => { lines.push(a.join(" ")); };
  return { lines, restore: () => { console.log = o.log; console.error = o.error; console.warn = o.warn; } };
};

try {
  // ===================== (A) the guard, one sealed table at a time =====================
  const seeders = {
    connections: (db) => db.createConnection({ name: "c", host: "api.example.com", authScheme: "api-key", secretBlob: FAKE_BLOB }),
    webhook_endpoints: (db) => db.createWebhookEndpoint({ path: "p-" + crypto.randomUUID(), name: "w", sourceType: "generic", secretBlob: FAKE_BLOB, mode: "wake", targetSessionId: null, agentId: null }),
    companion_config: (db) => db.upsertCompanionConfig(companionInput("comp-1", FAKE_BLOB)),
    // answerCredentialQuestion also copies the blob into delivered_credentials; drop that copy so ONLY the
    // questions row holds ciphertext.
    questions: (db) => { seedProject(db); askCredential(db, "q-only", "Q_ONLY"); answerCredential(db, "q-only", FAKE_BLOB); db.db.prepare("DELETE FROM delivered_credentials").run(); },
    delivered_credentials: (db) => { seedProject(db); askCredential(db, "q-del", "Q_DEL"); answerCredential(db, "q-del", FAKE_BLOB); db.db.prepare("UPDATE questions SET secret_blob = NULL").run(); },
  };
  for (const [table, seed] of Object.entries(seeders)) {
    const db = newDb();
    seed(db);
    const kp = freshKeyPath();
    check(`(A) ${table}: the probe sees the one sealed row`, db.hasSealedSecretRows() === true);
    let err;
    try { encryptSecret("new-secret", db, kp); } catch (e) { err = e; }
    check(`(A) ${table}: encrypt with no key file REFUSES with SECRET_KEY_MISSING (operation encrypt)`, err instanceof SecretKeyMissingError && err.code === "SECRET_KEY_MISSING" && err.operation === "encrypt");
    check(`(A) ${table}: the refusal says restore the original secret.key and names no path`, /original secret\.key/.test(err?.message ?? "") && !hasPath(err?.message ?? "") && !(err?.message ?? "").includes(kp));
    check(`(A) ${table}: no key file and no key directory were created`, !fs.existsSync(kp) && !fs.existsSync(path.dirname(kp)));
    db.close();
  }
  {
    let threw = false;
    try { encryptSecret("x", undefined, freshKeyPath()); } catch (e) { threw = e instanceof TypeError; }
    check("(A) encrypt with NO probe fails closed (TypeError) rather than minting", threw);
  }

  // ===================== (B) nothing sealed → the key is created as before =====================
  {
    const db = newDb();
    db.upsertCompanionConfig(companionInput("comp-tokenless", "")); // tokenless companion: "" is not ciphertext
    check("(B) a tokenless companion (\"\" blob) is NOT a sealed row", db.hasSealedSecretRows() === false);
    const kp = freshKeyPath();
    const blob = encryptSecret("first-secret", db, kp);
    check("(B) encrypt with no key file and no sealed rows CREATES the key", fs.existsSync(kp) && fs.readFileSync(kp).length === 32);
    if (process.platform !== "win32") check("(B) the created key is 0600", (fs.statSync(kp).mode & 0o777) === 0o600);
    check("(B) round-trip under the created key", decryptSecret(blob, kp) === "first-secret");
    const before = fs.readFileSync(kp);
    db.createConnection({ name: "c", host: "api.example.com", authScheme: "api-key", secretBlob: blob });
    encryptSecret("second", db, kp);
    check("(B) with the key present, sealed rows don't matter: encrypt works and never rewrites the key", Buffer.compare(before, fs.readFileSync(kp)) === 0);
    db.close();
  }

  // ===================== (C) key-file errors carry no path =====================
  {
    const db = newDb();
    const kp = freshKeyPath();
    fs.mkdirSync(path.dirname(kp), { recursive: true });
    fs.writeFileSync(kp, Buffer.alloc(31, 7));
    for (const [label, fn] of [["encrypt", () => encryptSecret("x", db, kp)], ["decrypt", () => decryptSecret(FAKE_BLOB, kp)]]) {
      let err; try { fn(); } catch (e) { err = e; }
      check(`(C) wrong-length key: ${label} throws SecretKeyFileError code WRONG_LENGTH`, err instanceof SecretKeyFileError && err.code === "WRONG_LENGTH");
      check(`(C) wrong-length key: ${label} message has no path and names the original secret.key`, !hasPath(err?.message ?? "") && !(err?.message ?? "").includes(kp) && /wrong length/.test(err?.message ?? "") && /original secret\.key/.test(err?.message ?? ""));
    }
    const kd = freshKeyPath();
    fs.mkdirSync(kd, { recursive: true }); // a DIRECTORY where the key file should be → an I/O error on read
    let ioErr; try { decryptSecret(FAKE_BLOB, kd); } catch (e) { ioErr = e; }
    check("(C) I/O error (a directory at the key path): SecretKeyFileError with the fs code kept", ioErr instanceof SecretKeyFileError && typeof ioErr.code === "string" && ioErr.code.startsWith("E"));
    check("(C) I/O error message has no path", !hasPath(ioErr?.message ?? "") && !(ioErr?.message ?? "").includes(kd));
    const st = secretKeyFileState(kd);
    check("(C) secretKeyFileState reports the I/O case as unreadable, path-free", st.state === "unreadable" && !hasPath(st.message));
    // A key that can't be CREATED (a file sits where its directory should be) is "unwritable", not "unreadable".
    const kw = freshKeyPath();
    fs.mkdirSync(path.dirname(path.dirname(kw)), { recursive: true });
    fs.writeFileSync(path.dirname(kw), "not a directory");
    let wErr; try { encryptSecret("x", db, kw); } catch (e) { wErr = e; }
    check("(C) create-time write failure: SecretKeyFileError marked unwritable (→ SECRET_KEY_UNWRITABLE at REST)", wErr instanceof SecretKeyFileError && wErr.unwritable === true && /could not be written/.test(wErr.message));
    check("(C) create-time write failure message has no path", !hasPath(wErr?.message ?? "") && !(wErr?.message ?? "").includes(kw));
    check("(C) a READ failure is never marked unwritable", ioErr instanceof SecretKeyFileError && ioErr.unwritable === false);
    db.close();
  }

  // ===================== (D)-(G) the REST surface on the default key path =====================
  const db = newDb();
  seedProject(db, "p1");
  seedProject(db, "p2");
  const stub = {};
  const app = await buildServer({
    db, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub,
    setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub, loopbackSecret: SECRET,
  });
  const get = async () => { const r = await app.inject({ method: "GET", url: "/api/secret-key", headers: H }); return { r, body: JSON.parse(r.payload) }; };

  // Seed one row of every kind UNDER THE ORIGINAL KEY via the real REST writers (they create it).
  const mk = await app.inject({ method: "POST", url: "/api/connections", headers: AUTH, payload: { name: "forge-ci", host: "api.example.com", authScheme: "api-key", secret: "orig-conn-secret" } });
  check("(D) setup: connection created under the original key (201)", mk.statusCode === 201);
  const connId = JSON.parse(mk.payload).id;
  const wh = await app.inject({ method: "POST", url: "/api/webhook-endpoints", headers: AUTH, payload: { name: "deploy-hook", sourceType: "generic", secret: "orig-wh-secret", mode: "wake", targetSessionId: "p1-mgr" } });
  check("(D) setup: webhook created under the original key (201)", wh.statusCode === 201);
  db.upsertCompanionConfig(companionInput("comp-a", encryptSecret("orig-bot-token", db)));
  // Two credentials in p1: one answered normally (delivered row), plus an orphan question blob (no delivered row).
  askCredential(db, "q-a", "API_TOKEN", "p1");
  const ans = await app.inject({ method: "POST", url: "/api/questions/q-a/answer", headers: AUTH, payload: { secret: "orig-cred" } });
  check("(D) setup: credential answered under the original key", ans.statusCode === 200);
  askCredential(db, "q-orphan", "ORPHAN_TOKEN", "p2");
  answerCredential(db, "q-orphan", encryptSecret("orig-orphan", db));
  db.db.prepare("DELETE FROM delivered_credentials WHERE source_question_id = 'q-orphan'").run();
  // API_TOKEN ROTATED once: a second answer for the same env var → two delivered rows, only one EFFECTIVE.
  askCredential(db, "q-a2", "API_TOKEN", "p1");
  const ans2 = await app.inject({ method: "POST", url: "/api/questions/q-a2/answer", headers: AUTH, payload: { secret: "orig-cred-rotated" } });
  check("(D) setup: the credential rotated (second answer for API_TOKEN)", ans2.statusCode === 200);
  // A credential request whose env var was never recorded, sealed and never delivered: it must still get a label.
  askCredential(db, "q-noname", "NONAME_TOKEN", "p2");
  answerCredential(db, "q-noname", encryptSecret("orig-noname", db));
  db.db.prepare("DELETE FROM delivered_credentials WHERE source_question_id = 'q-noname'").run();
  db.db.prepare("UPDATE questions SET credential_env_var = NULL WHERE id = 'q-noname'").run();
  const effectiveApiToken = db.listDeliveredCredentials("p1").filter((d) => d.credentialEnvVar === "API_TOKEN" && d.effective);
  check("(D) setup: exactly one API_TOKEN delivered row is effective after the rotation", effectiveApiToken.length === 1);
  const effectiveApiTokenId = effectiveApiToken[0]?.id;
  const originalKey = fs.readFileSync(SECRET_KEY_PATH);

  // (F) the fold: q-a's blob also lives on its delivered row → listed ONCE; q-orphan has none → listed once.
  {
    const { body } = await get();
    const delivered = body.rows.filter((r) => r.kind === "delivered");
    check("(F) no double count: each answered request is listed once (its delivered row), never again for its question", delivered.filter((r) => r.name === "API_TOKEN").length === 2 && !body.rows.some((r) => r.id === "q-a" || r.id === "q-a2"));
    check("(F) an orphan question blob (no delivered row) is folded in as a delivered credential", delivered.some((r) => r.id === "q-orphan" && r.name === "ORPHAN_TOKEN" && r.projectName === "Proj-p2"));
    check("(F) a question blob with NO env var is listed with a readable label, never an empty name", delivered.some((r) => r.id === "q-noname" && r.name === "credential request q-noname"));
    check("(F) every kind is present exactly as seeded (1 connection, 1 webhook, 1 companion, 4 delivered)",
      body.rows.filter((r) => r.kind === "connection").length === 1 && body.rows.filter((r) => r.kind === "webhook").length === 1 &&
      body.rows.filter((r) => r.kind === "companion").length === 1 && delivered.length === 4);
    check("(F) reenterable = connection + webhook + companion + ONLY the effective API_TOKEN row (not the superseded one, not the question-only blobs)",
      JSON.stringify(body.rows.filter((r) => r.reenterable).map((r) => r.id).sort()) ===
        JSON.stringify([connId, JSON.parse(wh.payload).id, "comp-a", effectiveApiTokenId].sort()));
    check("(F) key present + everything readable → no row reads re-enter, no fresh key offered", body.state === "present" && body.rows.every((r) => !r.reenter) && body.canStartFresh === false);
  }

  // Lose the key (a host restored from a DB backup).
  let reenterableWhileMissing = [];
  fs.rmSync(SECRET_KEY_PATH);
  {
    const { r, body } = await get();
    check("(D) GET missing → state missing, canStartFresh true", r.statusCode === 200 && body.state === "missing" && body.canStartFresh === true);
    check("(D) GET names the file only as <LOOM_HOME>/secret.key", body.file === "<LOOM_HOME>/secret.key");
    check("(D) GET response carries NO resolved path", !hasPath(r.payload));
    check("(D) GET response carries no ciphertext", !r.payload.includes("v1:"));
    check("(D) GET while missing: nothing reads re-enter (that is only meaningful with a key)", body.rows.every((x) => !x.reenter));
    reenterableWhileMissing = body.rows.filter((x) => x.reenterable).map((x) => x.id).sort();
    check("(D) GET while missing: the 'will need re-entering' set is the 4 in-use rows (the rotated var counts ONCE)", reenterableWhileMissing.length === 4 &&
      body.rows.filter((x) => x.reenterable && x.name === "API_TOKEN").length === 1);
  }
  {
    const before = db.listSealedSecretRows().length;
    const c = await app.inject({ method: "POST", url: "/api/connections", headers: AUTH, payload: { name: "new-c", host: "api.example.com", authScheme: "api-key", secret: "s" } });
    check("(D) POST /api/connections while missing → 409 SECRET_KEY_MISSING", c.statusCode === 409 && JSON.parse(c.payload).code === "SECRET_KEY_MISSING");
    const w = await app.inject({ method: "POST", url: "/api/webhook-endpoints", headers: AUTH, payload: { name: "new-w", sourceType: "generic", secret: "s", mode: "wake", targetSessionId: "p1-mgr" } });
    check("(D) POST /api/webhook-endpoints while missing → 409 SECRET_KEY_MISSING", w.statusCode === 409 && JSON.parse(w.payload).code === "SECRET_KEY_MISSING");
    const p = await app.inject({ method: "PATCH", url: `/api/connections/${connId}`, headers: AUTH, payload: { secret: "rotated" } });
    check("(D) PATCH a connection's secret while missing → 409 SECRET_KEY_MISSING", p.statusCode === 409 && JSON.parse(p.payload).code === "SECRET_KEY_MISSING");
    askCredential(db, "q-b", "OTHER_TOKEN", "p1");
    const a = await app.inject({ method: "POST", url: "/api/questions/q-b/answer", headers: AUTH, payload: { secret: "v" } });
    check("(D) answering a credential while missing → 409 SECRET_KEY_MISSING", a.statusCode === 409 && JSON.parse(a.payload).code === "SECRET_KEY_MISSING");
    check("(D) …and the request stays pending", db.getQuestion("q-b")?.state === "pending");
    check("(D) none of those refused writes created a key file or a sealed row", !fs.existsSync(SECRET_KEY_PATH) && db.listSealedSecretRows().length === before);
    check("(D) none of the refusals carries a path", ![c, w, p, a].some((x) => hasPath(x.payload)));
  }

  // ===================== (E) the fresh-key action =====================
  {
    const noAuth = await app.inject({ method: "POST", url: "/api/secret-key/fresh", headers: H, payload: { confirm: PHRASE } });
    check("(E) POST /fresh WITHOUT the loopback bearer → 401 (human-only loopback write)", noAuth.statusCode === 401);
    check("(E) …and created no key", !fs.existsSync(SECRET_KEY_PATH));
    for (const bad of [undefined, "", "start a fresh key ", "Start a fresh key", "yes"]) {
      const r = await app.inject({ method: "POST", url: "/api/secret-key/fresh", headers: AUTH, payload: bad === undefined ? {} : { confirm: bad } });
      check(`(E) wrong phrase ${JSON.stringify(bad)} → 400 CONFIRM_MISMATCH, no key`, r.statusCode === 400 && JSON.parse(r.payload).code === "CONFIRM_MISMATCH" && !fs.existsSync(SECRET_KEY_PATH));
    }
    const sealedBefore = db.listSealedSecretRows().map((x) => `${x.kind}:${x.id}:${x.blob}`).sort();
    const logs = captureLogs();
    let ok;
    try { ok = await app.inject({ method: "POST", url: "/api/secret-key/fresh", headers: AUTH, payload: { confirm: PHRASE } }); } finally { logs.restore(); }
    const body = JSON.parse(ok.payload);
    check("(E) correct phrase → 200, the key now exists (32 bytes) and differs from the lost one", ok.statusCode === 200 && fs.readFileSync(SECRET_KEY_PATH).length === 32 && Buffer.compare(fs.readFileSync(SECRET_KEY_PATH), originalKey) !== 0);
    check("(E) NOTHING was deleted or rewritten: every sealed row and blob is byte-identical", JSON.stringify(db.listSealedSecretRows().map((x) => `${x.kind}:${x.id}:${x.blob}`).sort()) === JSON.stringify(sealedBefore));
    check("(E) connection / webhook / companion / effective delivered credential read re-enter",
      ["connection", "webhook", "companion"].every((k) => body.rows.filter((x) => x.kind === k).every((x) => x.reenter)) &&
      body.rows.find((x) => x.id === effectiveApiTokenId)?.reenter === true);
    check("(E) the superseded API_TOKEN row is NOT flagged (never delivered again)", body.rows.filter((x) => x.name === "API_TOKEN" && x.id !== effectiveApiTokenId).every((x) => !x.reenter && !x.reenterable));
    check("(E) the count the confirm showed == the re-enter count after the fresh key (same rows, MINOR-1)",
      JSON.stringify(body.rows.filter((x) => x.reenter).map((x) => x.id).sort()) === JSON.stringify(reenterableWhileMissing));
    check("(E) every re-enter row is reenterable (reenter ⊆ reenterable)", body.rows.every((x) => !x.reenter || x.reenterable));
    check("(E) the folded orphan question is listed but never flagged (nothing reads it again)", body.rows.find((x) => x.id === "q-orphan")?.reenter === false);
    check("(E) freshKeyStartedAt is stamped; canStartFresh is now false", typeof body.freshKeyStartedAt === "string" && body.canStartFresh === false);
    check("(E) the response carries no path and no ciphertext", !hasPath(ok.payload) && !ok.payload.includes("v1:"));
    check("(E) a log line was written, and no log line names a path", logs.lines.some((l) => l.includes("[secret-key]")) && logs.lines.every((l) => !hasPath(l)));
    const again = await app.inject({ method: "POST", url: "/api/secret-key/fresh", headers: AUTH, payload: { confirm: PHRASE } });
    check("(E) a second POST with the key present → 409 KEY_PRESENT, key unchanged", again.statusCode === 409 && JSON.parse(again.payload).code === "KEY_PRESENT");
    // Re-entering a connection's secret clears ITS flag (derived), and only its.
    const re = await app.inject({ method: "PATCH", url: `/api/connections/${connId}`, headers: AUTH, payload: { secret: "re-entered-secret" } });
    check("(E) re-entering the connection's secret succeeds under the fresh key", re.statusCode === 200);
    const { body: after } = await get();
    check("(E) …its re-enter flag clears by itself; the webhook is still flagged", after.rows.find((x) => x.id === connId)?.reenter === false && after.rows.find((x) => x.kind === "webhook")?.reenter === true);
    // The original key turns up again: derived flags follow the CURRENT key (old rows read, the re-entered one doesn't).
    const fresh = fs.readFileSync(SECRET_KEY_PATH);
    fs.writeFileSync(SECRET_KEY_PATH, originalKey);
    const { body: orig } = await get();
    check("(E) derived, never stored: put the original key back and the old rows stop reading re-enter", orig.rows.find((x) => x.kind === "webhook")?.reenter === false && orig.rows.find((x) => x.id === connId)?.reenter === true);
    fs.writeFileSync(SECRET_KEY_PATH, fresh);
  }

  // ===================== (G) unreadable / nothing-sealed refusals =====================
  {
    const good = fs.readFileSync(SECRET_KEY_PATH);
    fs.writeFileSync(SECRET_KEY_PATH, Buffer.alloc(5, 1));
    const { r, body } = await get();
    check("(G) wrong-length key → GET state unreadable, path-free reason, no fresh key offered", body.state === "unreadable" && /wrong length/.test(body.reason ?? "") && body.canStartFresh === false && !hasPath(r.payload));
    const f = await app.inject({ method: "POST", url: "/api/secret-key/fresh", headers: AUTH, payload: { confirm: PHRASE } });
    check("(G) POST /fresh over an unreadable key file → 409 KEY_UNREADABLE and the file is untouched", f.statusCode === 409 && JSON.parse(f.payload).code === "KEY_UNREADABLE" && fs.readFileSync(SECRET_KEY_PATH).length === 5);
    fs.writeFileSync(SECRET_KEY_PATH, good);
  }
  {
    const empty = newDb();
    const app2 = await buildServer({ db: empty, pty: stub, sessions: stub, mcp: stub, orchMcp: stub, platformMcp: stub, auditMcp: stub, userAuditMcp: stub, setupMcp: stub, runMcp: stub, control: stub, usageStatus: stub, loopbackSecret: SECRET });
    const saved = fs.readFileSync(SECRET_KEY_PATH);
    fs.rmSync(SECRET_KEY_PATH);
    const g = JSON.parse((await app2.inject({ method: "GET", url: "/api/secret-key", headers: H })).payload);
    check("(G) missing key with NO sealed rows → no fresh key offered (the next save creates it)", g.state === "missing" && g.canStartFresh === false && g.rows.length === 0);
    const f = await app2.inject({ method: "POST", url: "/api/secret-key/fresh", headers: AUTH, payload: { confirm: PHRASE } });
    check("(G) POST /fresh with nothing sealed → 409 NOTHING_SEALED, no key", f.statusCode === 409 && JSON.parse(f.payload).code === "NOTHING_SEALED" && !fs.existsSync(SECRET_KEY_PATH));
    fs.writeFileSync(SECRET_KEY_PATH, saved);
    await app2.close();
    empty.close();
  }

  // ===================== (H) the boot companion env bootstrap never fails on a missing key =====================
  {
    const bootDb = newDb();
    bootDb.createConnection({ name: "c", host: "api.example.com", authScheme: "api-key", secretBlob: FAKE_BLOB });
    const kp = freshKeyPath();
    const env = { LOOM_COMPANION_BOT_TOKEN: "123:boot-token", LOOM_COMPANION_CHAT_ID: "42", LOOM_COMPANION_SESSION_ID: "boot-sess" };
    const logs = captureLogs();
    let threw = null, out;
    try { out = resolveAllCompanionConfigs(bootDb, env, kp); } catch (e) { threw = e; } finally { logs.restore(); }
    check("(H) boot bootstrap with a missing key + sealed rows does NOT throw", threw === null && Array.isArray(out));
    check("(H) …skips the env write (no companion row) and creates no key", bootDb.getCompanionConfig("boot-sess") === undefined && !fs.existsSync(kp));
    check("(H) …logs the skip, and the log names no path", logs.lines.some((l) => /bootstrap .*skipped/.test(l)) && logs.lines.every((l) => !hasPath(l) && !l.includes(kp)));
    bootDb.close();
  }

  // ===================== (I) Doctor + OAuth callback remediation copy =====================
  {
    const ddb = newDb();
    const conn = ddb.createConnection({ name: "build-box", host: "10.0.0.20", authScheme: "ssh", secretBlob: FAKE_BLOB, sshPort: 22, sshUser: "ci", sshHostKeyFingerprint: "SHA256:" + "A".repeat(43) });
    const host = { id: "h1", connectionId: conn.id };
    const kp = freshKeyPath();
    const rep = await runDoctor(ddb, host, kp);
    const c = rep.checks.find((x) => x.id === "connection");
    check("(I) Doctor, key missing: FAIL says the secret key file is missing", c?.status === "FAIL" && /secret key file is missing/.test(c?.message ?? ""));
    check("(I) Doctor, key missing: the fix says put the original back — never 'Re-create the host.'", /original secret\.key/.test(c?.fix ?? "") && !/^Re-create the host\.$/.test(c?.fix ?? "") && /Don't re-create the host/.test(c?.fix ?? ""));
    check("(I) Doctor, key missing: no path in the report", !hasPath(JSON.stringify(rep)) && !JSON.stringify(rep).includes(kp));
    fs.mkdirSync(path.dirname(kp), { recursive: true });
    fs.writeFileSync(kp, Buffer.alloc(31, 2));
    const rep2 = await runDoctor(ddb, host, kp);
    const c2 = rep2.checks.find((x) => x.id === "connection");
    check("(I) Doctor, wrong-length key: path-free message, restore-first fix", c2?.status === "FAIL" && /wrong length/.test(c2?.message ?? "") && !JSON.stringify(rep2).includes(kp) && /original secret\.key/.test(c2?.fix ?? ""));
    ddb.close();
  }
  {
    // A real oauth2 connection under the CURRENT key, a real consent (pending state), then the key goes missing.
    const oc = createOAuthConnection(db, { name: "issue-tracker", host: "api.example.com", provider: "custom", clientId: "cid", clientSecret: "csecret", authUrl: "https://auth.example.com/authorize", tokenUrl: "https://auth.example.com/token", scopes: ["read"] });
    const consent = async () => {
      const r = await app.inject({ method: "POST", url: `/api/connections/${oc.id}/oauth/consent`, headers: AUTH, payload: {} });
      return new URL(JSON.parse(r.payload).authUrl).searchParams.get("state");
    };
    const callback = (state) => app.inject({ method: "GET", url: `/oauth/callback?state=${encodeURIComponent(state)}&code=abc`, headers: { host: H.host } });
    const st1 = await consent();
    const saved = fs.readFileSync(SECRET_KEY_PATH);
    fs.rmSync(SECRET_KEY_PATH);
    const cb1 = await callback(st1);
    check("(I) OAuth callback, key missing: says put the original secret.key back, don't revoke yet", /secret key file is missing/.test(cb1.payload) && /original secret\.key/.test(cb1.payload) && /Don(&#39;|')t revoke or re-register/.test(cb1.payload));
    check("(I) OAuth callback, key missing: no 'Revoke and re-register it' instruction, no path", !/Revoke and re-register it/.test(cb1.payload) && !hasPath(cb1.payload));
    check("(I) OAuth callback, key missing: no key was created", !fs.existsSync(SECRET_KEY_PATH));
    fs.writeFileSync(SECRET_KEY_PATH, saved);
    const st2 = await consent();
    db.updateConnectionTokens(oc.id, { secretBlob: FAKE_BLOB, tokenExpiresAt: null }); // a damaged value under a present key
    const cb2 = await callback(st2);
    check("(I) OAuth callback, damaged value: revoke-and-re-register copy (a different cause)", /damaged/.test(cb2.payload) && /Revoke and re-register it/.test(cb2.payload));
  }

  // ===================== (J) Tier 0 + no MCP router reaches these routes =====================
  check("(J) GET /api/secret-key is Tier 0 (loopback only)", routeTier("GET", "/api/secret-key") === 0);
  check("(J) POST /api/secret-key/fresh is Tier 0 (loopback only)", routeTier("POST", "/api/secret-key/fresh") === 0);
  {
    const PATTERN = /secret.?key|fresh.?key|start.?fresh|re.?key|rekey/i;
    check("(J) RED proof: the sweep pattern matches planted names", ["secret_key_fresh", "start_fresh_key", "secretkey_status", "rekey"].every((n) => PATTERN.test(n)));
    check("(J) GREEN proof: it does not match real unrelated names", ["tasks_list", "worker_report", "credential_request", "question_ask"].every((n) => !PATTERN.test(n)));
    const { OrchestrationMcpRouter } = await import("../dist/mcp/orchestration.js");
    const { PlatformMcpRouter } = await import("../dist/mcp/platform.js");
    const { SetupMcpRouter } = await import("../dist/mcp/setup.js");
    const { AuditMcpRouter } = await import("../dist/mcp/audit.js");
    const { WorkspaceAuditMcpRouter } = await import("../dist/mcp/user-audit.js");
    const { RunMcpRouter } = await import("../dist/mcp/run.js");
    const { TaskMcpRouter } = await import("../dist/mcp/server.js");
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const sdb = newDb();
    sdb.insertProject({ id: "sp", name: "SP", repoPath: repo, vaultPath: repo, config: {}, createdAt: now, archivedAt: null, reserved: false });
    sdb.insertAgent({ id: "sa", projectId: "sp", name: "A", startupPrompt: "x", position: 0, profileId: null });
    const roles = ["manager", "worker", "assistant", "platform", "setup", "auditor", "workspace-auditor", "run"];
    for (const role of roles) {
      sdb.insertSession({ id: `s-${role}`, projectId: "sp", agentId: "sa", engineSessionId: null, title: null, cwd: repo, processState: "live", resumability: "unknown", busy: false, createdAt: now, lastActivity: now, lastError: null, role, parentSessionId: null });
    }
    const listToolNames = async (server) => {
      const client = new Client({ name: "secret-key-surface-sweep", version: "0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(st), client.connect(ct)]);
      const names = (await client.listTools()).tools.map((t) => t.name);
      await client.close();
      return names;
    };
    const orch = new OrchestrationMcpRouter(sdb, {});
    const surfaces = [
      ["orchestration/manager", orch.buildServer("s-manager", "manager")],
      ["orchestration/worker", orch.buildServer("s-worker", "worker")],
      ["orchestration/assistant", orch.buildServer("s-assistant", "assistant")],
      ["orchestration/platform", orch.buildServer("s-platform", "platform")],
      ["platform", new PlatformMcpRouter(sdb, {}).buildServer("s-platform")],
      ["setup", new SetupMcpRouter(sdb, {}).buildServer("s-setup")],
      ["audit", new AuditMcpRouter(sdb, {}).buildServer("s-auditor")],
      ["workspace-audit", new WorkspaceAuditMcpRouter(sdb, {}).buildServer("s-workspace-auditor")],
      ["run", new RunMcpRouter(sdb, {}).buildServer("s-run")],
      ["tasks(core)/manager", new TaskMcpRouter(sdb, {}).buildServer("sp", "s-manager")],
      ["tasks(core)/worker", new TaskMcpRouter(sdb, {}).buildServer("sp", "s-worker")],
      ["tasks(core)/platform", new TaskMcpRouter(sdb, {}).buildServer("sp", "s-platform")],
    ];
    let total = 0;
    for (const [label, server] of surfaces) {
      const names = await listToolNames(server);
      total += names.length;
      check(`(J) ${label}: no tool name matches the secret-key sweep`, names.length > 0 && !names.some((n) => PATTERN.test(n)));
    }
    console.log(`  (swept ${total} tool registrations across ${surfaces.length} router/role surfaces)`);
    sdb.close();
  }

  await app.close();
  db.close();
} finally {
  cleanupPathSync(tmpHome);
}

console.log(failures === 0 ? "\n✅ ALL PASS — card 6ad95cfe." : `\n❌ ${failures} FAILURE(S).`);
process.exit(failures === 0 ? 0 : 1);
